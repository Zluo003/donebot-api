package handler

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"

	"github.com/Wei-Shaw/sub2api/internal/config"
	infraerrors "github.com/Wei-Shaw/sub2api/internal/pkg/errors"
	"github.com/Wei-Shaw/sub2api/internal/server/middleware"
	"github.com/Wei-Shaw/sub2api/internal/service"
	"github.com/gin-gonic/gin"
)

type assetHandlerService interface {
	Upload(context.Context, int64, string, string, []byte, string) (*service.GatewayAsset, error)
	Get(context.Context, int64, string, string) (*service.GatewayAsset, error)
	Delete(context.Context, int64, string) error
	Download(context.Context, string, string) (*service.GatewayAsset, io.ReadCloser, error)
}

type directUploadAssetHandlerService interface {
	PrepareDirectUpload(context.Context, int64, service.DirectUploadPrepareInput, string) (*service.DirectUploadPrepareResult, error)
	CompleteDirectUpload(context.Context, int64, string, string) (*service.GatewayAsset, error)
}

type doneBotMediaArtifactOpener interface {
	Open(context.Context, string, string) (*service.GatewayAsset, io.ReadCloser, error)
}

type AssetHandler struct {
	assets    assetHandlerService
	artifacts doneBotMediaArtifactOpener
	cfg       *config.Config
}

func NewAssetHandler(assets *service.AssetService, cfg *config.Config) *AssetHandler {
	return &AssetHandler{assets: assets, cfg: cfg}
}

func ProvideAssetHandler(assets *service.AssetService, cfg *config.Config, artifacts *service.DoneBotMediaArtifactService) *AssetHandler {
	handler := NewAssetHandler(assets, cfg)
	handler.artifacts = artifacts
	return handler
}
func assetError(c *gin.Context, err error) {
	status := infraerrors.Code(err)
	message := infraerrors.Message(err)
	if status >= 500 {
		message = "asset storage is unavailable"
	}
	c.JSON(status, gin.H{"error": gin.H{"type": "invalid_request_error", "code": infraerrors.Reason(err), "message": message}})
}
func (h *AssetHandler) owner(c *gin.Context) (int64, bool) {
	key, ok := middleware.GetAPIKeyFromContext(c)
	if !ok || key == nil || key.ID <= 0 {
		c.JSON(http.StatusUnauthorized, gin.H{"error": gin.H{"type": "authentication_error", "message": "API key required"}})
		return 0, false
	}
	return key.ID, true
}
func (h *AssetHandler) baseURL(c *gin.Context) string {
	return (&DoneBotHandler{cfg: h.cfg}).gatewayURL(c)
}
func (h *AssetHandler) Upload(c *gin.Context) {
	owner, ok := h.owner(c)
	if !ok {
		return
	}
	limit := h.cfg.AssetStorage.MaxBytes
	if dynamic, ok := h.assets.(interface {
		UploadLimit(context.Context) (int64, error)
	}); ok {
		var err error
		limit, err = dynamic.UploadLimit(c.Request.Context())
		if err != nil {
			assetError(c, err)
			return
		}
	}
	if limit <= 0 {
		limit = config.DefaultAssetMaxBytes
	}
	requestLimit := limit + (1 << 20)
	if max := h.cfg.Gateway.MaxBodySize; max > 0 && max < requestLimit {
		requestLimit = max
	}
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, requestLimit)
	reader, err := c.Request.MultipartReader()
	if err != nil {
		assetError(c, infraerrors.BadRequest("ASSET_INVALID_UPLOAD", "multipart file is required"))
		return
	}
	var data []byte
	filename, contentType := "", ""
	files := 0
	for {
		part, e := reader.NextPart()
		if e == io.EOF {
			break
		}
		if e != nil {
			var max *http.MaxBytesError
			if errors.As(e, &max) {
				assetError(c, service.ErrAssetTooLarge)
			} else {
				assetError(c, infraerrors.BadRequest("ASSET_INVALID_UPLOAD", "invalid multipart upload"))
			}
			return
		}
		if part.FormName() != "file" || part.FileName() == "" {
			_, e = io.Copy(io.Discard, io.LimitReader(part, 4097))
			_ = part.Close()
			if e != nil {
				assetError(c, service.ErrAssetTooLarge)
				return
			}
			continue
		}
		files++
		if files > 1 {
			_ = part.Close()
			assetError(c, infraerrors.BadRequest("ASSET_INVALID_UPLOAD", "exactly one file is required"))
			return
		}
		filename = part.FileName()
		contentType = part.Header.Get("Content-Type")
		data, e = io.ReadAll(io.LimitReader(part, limit+1))
		_ = part.Close()
		if e != nil || int64(len(data)) > limit {
			assetError(c, service.ErrAssetTooLarge)
			return
		}
	}
	if files != 1 {
		assetError(c, infraerrors.BadRequest("ASSET_INVALID_UPLOAD", "file is required"))
		return
	}
	result, err := h.assets.Upload(c.Request.Context(), owner, filename, contentType, data, h.baseURL(c))
	if err != nil {
		assetError(c, err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, result)
}
func (h *AssetHandler) PrepareDirectUpload(c *gin.Context) {
	owner, ok := h.owner(c)
	if !ok {
		return
	}
	direct, ok := h.assets.(directUploadAssetHandlerService)
	if !ok {
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, service.DirectUploadPrepareResult{Mode: "gateway"})
		return
	}
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 16<<10)
	var in service.DirectUploadPrepareInput
	dec := json.NewDecoder(c.Request.Body)
	if err := dec.Decode(&in); err != nil {
		assetError(c, infraerrors.BadRequest("ASSET_INVALID_UPLOAD", "invalid direct upload request"))
		return
	}
	result, err := direct.PrepareDirectUpload(c.Request.Context(), owner, in, h.baseURL(c))
	if err != nil {
		assetError(c, err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, result)
}
func (h *AssetHandler) CompleteDirectUpload(c *gin.Context) {
	owner, ok := h.owner(c)
	if !ok {
		return
	}
	direct, ok := h.assets.(directUploadAssetHandlerService)
	if !ok {
		assetError(c, service.ErrAssetStorageUnavailable)
		return
	}
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 16<<10)
	var in struct {
		UploadToken string `json:"upload_token"`
	}
	dec := json.NewDecoder(c.Request.Body)
	if err := dec.Decode(&in); err != nil || in.UploadToken == "" {
		assetError(c, infraerrors.BadRequest("ASSET_INVALID_UPLOAD", "upload_token is required"))
		return
	}
	result, err := direct.CompleteDirectUpload(c.Request.Context(), owner, in.UploadToken, h.baseURL(c))
	if err != nil {
		assetError(c, err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, result)
}
func (h *AssetHandler) Get(c *gin.Context) {
	owner, ok := h.owner(c)
	if !ok {
		return
	}
	result, err := h.assets.Get(c.Request.Context(), owner, c.Param("id"), h.baseURL(c))
	if err != nil {
		assetError(c, err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, result)
}
func (h *AssetHandler) Delete(c *gin.Context) {
	owner, ok := h.owner(c)
	if !ok {
		return
	}
	if err := h.assets.Delete(c.Request.Context(), owner, c.Param("id")); err != nil {
		assetError(c, err)
		return
	}
	c.Status(http.StatusNoContent)
}
func (h *AssetHandler) Download(c *gin.Context) {
	a, reader, err := h.assets.Download(c.Request.Context(), c.Param("id"), c.Query("token"))
	if err != nil {
		assetError(c, err)
		return
	}
	defer func() { _ = reader.Close() }()
	c.Header("Cache-Control", "private, no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	if a.MIME != "image/png" && a.MIME != "image/jpeg" && a.MIME != "image/webp" && a.MIME != "image/gif" {
		c.Header("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": a.ID}))
	}
	c.DataFromReader(http.StatusOK, a.Size, a.MIME, reader, nil)
}

func (h *AssetHandler) DownloadDoneBotArtifact(c *gin.Context) {
	if c.Request.URL.RawQuery != "" {
		c.JSON(http.StatusBadRequest, gin.H{"error": gin.H{"type": "invalid_request_error", "message": "media artifact URLs do not accept query parameters"}})
		return
	}
	if h.artifacts == nil {
		assetError(c, service.ErrAssetStorageUnavailable)
		return
	}
	a, reader, err := h.artifacts.Open(c.Request.Context(), c.Param("job_id"), c.Param("artifact_id"))
	if err != nil {
		assetError(c, err)
		return
	}
	defer func() { _ = reader.Close() }()
	c.Header("Cache-Control", "private, no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	c.Header("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": a.ID}))
	c.DataFromReader(http.StatusOK, a.Size, a.MIME, reader, nil)
}
