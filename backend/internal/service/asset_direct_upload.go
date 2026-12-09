package service

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"mime"
	"path"
	"strconv"
	"strings"
	"time"

	"github.com/Wei-Shaw/sub2api/internal/config"
	infraerrors "github.com/Wei-Shaw/sub2api/internal/pkg/errors"
	"github.com/google/uuid"
)

const (
	directUploadPresignTTL = 15 * time.Minute
	directUploadTokenScope = "asset-direct-v1\n"
)

type DirectUploadPrepareInput struct {
	SHA256     string `json:"sha256"`
	ContentMD5 string `json:"content_md5"`
	Size       int64  `json:"size"`
	MIME       string `json:"mime"`
	Filename   string `json:"filename,omitempty"`
}

type DirectUploadPrepareResult struct {
	Mode        string            `json:"mode"`
	Asset       *GatewayAsset     `json:"asset,omitempty"`
	UploadToken string            `json:"upload_token,omitempty"`
	Method      string            `json:"method,omitempty"`
	UploadURL   string            `json:"upload_url,omitempty"`
	Headers     map[string]string `json:"headers,omitempty"`
}

type directUploadTokenClaims struct {
	OwnerKeyID int64  `json:"owner"`
	Driver     string `json:"driver"`
	ObjectKey  string `json:"key"`
	ScopedHash string `json:"scoped_sha"`
	MIME       string `json:"mime"`
	Size       int64  `json:"size"`
	ContentMD5 string `json:"md5"`
	IssuedAt   int64  `json:"iat"`
	ExpiresAt  int64  `json:"exp"`
}

// assetExtensionForMIME maps verified MIME types to safe extensions without
// trusting user-supplied filenames.
func assetExtensionForMIME(contentType string) string {
	switch strings.ToLower(strings.TrimSpace(contentType)) {
	case "image/png":
		return ".png"
	case "image/jpeg":
		return ".jpg"
	case "image/webp":
		return ".webp"
	case "image/gif":
		return ".gif"
	case "image/bmp":
		return ".bmp"
	case "image/tiff":
		return ".tiff"
	case "image/heic":
		return ".heic"
	case "image/heif":
		return ".heif"
	case "video/mp4":
		return ".mp4"
	case "video/quicktime":
		return ".mov"
	case "video/webm":
		return ".webm"
	case "audio/mpeg", "audio/mp3":
		return ".mp3"
	case "audio/wav", "audio/x-wav", "audio/wave":
		return ".wav"
	case "audio/ogg":
		return ".ogg"
	case "audio/flac":
		return ".flac"
	case "audio/aac":
		return ".aac"
	case "application/pdf":
		return ".pdf"
	case "text/plain":
		return ".txt"
	default:
		return ""
	}
}

func isDirectUploadMediaMIME(contentType string) bool {
	return strings.HasPrefix(contentType, "image/") ||
		strings.HasPrefix(contentType, "video/") ||
		strings.HasPrefix(contentType, "audio/")
}

func normalizeDirectUploadSHA256(raw string) (string, error) {
	trimmed := strings.ToLower(strings.TrimSpace(raw))
	if len(trimmed) != 64 {
		return "", infraerrors.BadRequest("ASSET_INVALID_UPLOAD", "sha256 must be a 64-character hex digest")
	}
	if _, err := hex.DecodeString(trimmed); err != nil {
		return "", infraerrors.BadRequest("ASSET_INVALID_UPLOAD", "sha256 must be a valid hex digest")
	}
	return trimmed, nil
}

func normalizeDirectUploadMD5(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	decoded, err := base64.StdEncoding.DecodeString(trimmed)
	if err != nil || len(decoded) != 16 {
		return "", infraerrors.BadRequest("ASSET_INVALID_UPLOAD", "content_md5 must be a base64-encoded 16-byte MD5 digest")
	}
	return base64.StdEncoding.EncodeToString(decoded), nil
}

// Scope direct-upload digests to the authenticated API key and MIME so an
// unverified client-claimed digest can never collide with or poison another
// key's assets or gateway-verified content hashes.
func directUploadScopedDigest(owner int64, contentType, clientSHA256 string) string {
	sum := sha256.Sum256([]byte("direct-v1:" + strconv.FormatInt(owner, 10) + ":" + contentType + ":" + clientSHA256))
	return hex.EncodeToString(sum[:])
}

func (s *AssetService) resolveDirectUploadTarget(ctx context.Context) (*DoneBotStoragePolicy, int64, DirectUploadAssetStorage, error) {
	if s.storageSettings != nil {
		policy, err := s.storageSettings.Policy(ctx, AssetPurposeUpload)
		if err != nil {
			return nil, 0, nil, err
		}
		if !policy.Enabled {
			return nil, 0, nil, ErrAssetStorageUnavailable
		}
		limit := policy.MaxFileBytes
		if limit <= 0 {
			limit = config.DefaultAssetMaxBytes
		}
		if policy.Driver != "oss" && policy.Driver != "s3" {
			return &policy, limit, nil, nil
		}
		storage, err := s.storageSettings.storage(ctx, policy)
		if err != nil {
			return &policy, limit, nil, err
		}
		direct, ok := storage.(DirectUploadAssetStorage)
		if !ok {
			return &policy, limit, nil, nil
		}
		return &policy, limit, direct, nil
	}
	limit := int64(0)
	if s.cfg != nil {
		limit = s.cfg.AssetStorage.MaxBytes
	}
	if limit <= 0 {
		limit = config.DefaultAssetMaxBytes
	}
	direct, ok := s.storage.(DirectUploadAssetStorage)
	if !ok {
		return nil, limit, nil, nil
	}
	return nil, limit, direct, nil
}

func (s *AssetService) signDirectUploadToken(claims directUploadTokenClaims) (string, error) {
	if s.cfg == nil || s.cfg.JWT.Secret == "" {
		return "", ErrAssetTokenInvalid
	}
	raw, err := json.Marshal(claims)
	if err != nil {
		return "", err
	}
	encoded := base64.RawURLEncoding.EncodeToString(raw)
	mac := hmac.New(sha256.New, []byte(s.cfg.JWT.Secret))
	_, _ = mac.Write([]byte(directUploadTokenScope + encoded))
	return encoded + "." + hex.EncodeToString(mac.Sum(nil)), nil
}

func (s *AssetService) verifyDirectUploadToken(token string) (*directUploadTokenClaims, error) {
	parts := strings.Split(strings.TrimSpace(token), ".")
	if len(parts) != 2 || parts[0] == "" || parts[1] == "" || s.cfg == nil || s.cfg.JWT.Secret == "" {
		return nil, ErrAssetTokenInvalid
	}
	mac := hmac.New(sha256.New, []byte(s.cfg.JWT.Secret))
	_, _ = mac.Write([]byte(directUploadTokenScope + parts[0]))
	expected := hex.EncodeToString(mac.Sum(nil))
	if !hmac.Equal([]byte(expected), []byte(parts[1])) {
		return nil, ErrAssetTokenInvalid
	}
	raw, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return nil, ErrAssetTokenInvalid
	}
	var claims directUploadTokenClaims
	if err := json.Unmarshal(raw, &claims); err != nil {
		return nil, ErrAssetTokenInvalid
	}
	if claims.OwnerKeyID <= 0 || claims.Size <= 0 || claims.ObjectKey == "" || claims.ScopedHash == "" || claims.MIME == "" || claims.ContentMD5 == "" {
		return nil, ErrAssetTokenInvalid
	}
	if claims.ExpiresAt <= s.now().Unix() {
		return nil, ErrAssetTokenInvalid
	}
	return &claims, nil
}

func (s *AssetService) refreshObjectURL(ctx context.Context, asset *GatewayAsset) *GatewayAsset {
	if asset == nil || (asset.Storage != "oss" && asset.Storage != "s3") {
		return asset
	}
	storage, err := s.storageForAsset(ctx, asset)
	if err != nil {
		return asset
	}
	direct, ok := storage.(DirectUploadAssetStorage)
	if !ok {
		return asset
	}
	refreshed, err := direct.ObjectURL(ctx, asset.ObjectKey)
	if err != nil || refreshed == "" {
		return asset
	}
	copyAsset := *asset
	copyAsset.URL = refreshed
	return &copyAsset
}

func (s *AssetService) PrepareDirectUpload(ctx context.Context, owner int64, in DirectUploadPrepareInput, baseURL string) (*DirectUploadPrepareResult, error) {
	if s.cfg == nil || !s.cfg.DoneBot.Enabled {
		return nil, infraerrors.NotFound("ASSET_DISABLED", "assets are unavailable")
	}
	if owner <= 0 {
		return nil, ErrAssetNotFound
	}
	clientSHA, err := normalizeDirectUploadSHA256(in.SHA256)
	if err != nil {
		return nil, err
	}
	contentMD5, err := normalizeDirectUploadMD5(in.ContentMD5)
	if err != nil {
		return nil, err
	}
	parsedMIME, _, err := mime.ParseMediaType(strings.TrimSpace(in.MIME))
	if err != nil {
		return nil, infraerrors.BadRequest("ASSET_INVALID_UPLOAD", "valid media MIME type is required")
	}
	parsedMIME = strings.ToLower(strings.TrimSpace(parsedMIME))
	if !isDirectUploadMediaMIME(parsedMIME) {
		return nil, infraerrors.BadRequest("ASSET_INVALID_UPLOAD", "direct upload supports image, video or audio media only")
	}
	policy, limit, directStorage, err := s.resolveDirectUploadTarget(ctx)
	if err != nil {
		return nil, err
	}
	if in.Size <= 0 {
		return nil, infraerrors.BadRequest("ASSET_EMPTY", "asset is empty")
	}
	if in.Size > limit {
		return nil, ErrAssetTooLarge
	}
	if directStorage == nil || s.cfg.JWT.Secret == "" {
		return &DirectUploadPrepareResult{Mode: "gateway"}, nil
	}

	scopedDigest := directUploadScopedDigest(owner, parsedMIME, clientSHA)
	var existing *GatewayAsset
	if r, ok := s.repo.(AssetRetentionRepository); ok {
		existing, err = r.GetByPurposeSHA256(ctx, AssetPurposeUpload, scopedDigest)
	} else {
		existing, err = s.repo.GetBySHA256(ctx, scopedDigest)
	}
	if err == nil && existing != nil && existing.ExpiresAt.After(s.now()) {
		owned, ownErr := s.repo.HasOwner(ctx, existing.ID, owner)
		if ownErr != nil {
			return nil, ownErr
		}
		if owned {
			if _, storageErr := s.storageForAsset(ctx, existing); storageErr == nil {
				ready := *s.withURL(s.refreshObjectURL(ctx, existing), baseURL)
				ready.Deduplicated = true
				return &DirectUploadPrepareResult{Mode: "ready", Asset: &ready}, nil
			}
		}
	} else if err != nil && !errors.Is(err, ErrAssetNotFound) {
		return nil, err
	}

	if policy != nil {
		if err = s.withPurposeLock(ctx, AssetPurposeUpload, func(tx context.Context) error {
			return s.ensureStorageCapacity(tx, AssetPurposeUpload, *policy, in.Size)
		}); err != nil {
			return nil, err
		}
	}

	objectKey := path.Join(AssetPurposeUpload, "direct", scopedDigest[:2], scopedDigest+assetExtensionForMIME(parsedMIME))
	if policy != nil && (policy.Driver == "s3" || policy.Driver == "oss") {
		objectKey = path.Join(policy.objectStorage().Prefix, objectKey)
	}

	presigned, err := directStorage.PresignPut(ctx, objectKey, parsedMIME, contentMD5, directUploadPresignTTL)
	if err != nil {
		return nil, err
	}
	now := s.now().UTC()
	token, err := s.signDirectUploadToken(directUploadTokenClaims{
		OwnerKeyID: owner,
		Driver:     directStorage.Kind(),
		ObjectKey:  objectKey,
		ScopedHash: scopedDigest,
		MIME:       parsedMIME,
		Size:       in.Size,
		ContentMD5: contentMD5,
		IssuedAt:   now.Unix(),
		ExpiresAt:  now.Add(directUploadPresignTTL).Unix(),
	})
	if err != nil {
		return nil, err
	}
	return &DirectUploadPrepareResult{
		Mode:        "direct",
		UploadToken: token,
		Method:      presigned.Method,
		UploadURL:   presigned.URL,
		Headers:     presigned.Headers,
	}, nil
}

func (s *AssetService) CompleteDirectUpload(ctx context.Context, owner int64, uploadToken, baseURL string) (*GatewayAsset, error) {
	if s.cfg == nil || !s.cfg.DoneBot.Enabled {
		return nil, infraerrors.NotFound("ASSET_DISABLED", "assets are unavailable")
	}
	if owner <= 0 {
		return nil, ErrAssetNotFound
	}
	claims, err := s.verifyDirectUploadToken(uploadToken)
	if err != nil {
		return nil, err
	}
	if claims.OwnerKeyID != owner {
		return nil, ErrAssetTokenInvalid
	}
	if strings.Contains(claims.ObjectKey, "..") || strings.ContainsAny(claims.ObjectKey, "\r\n\x00") ||
		!strings.Contains(claims.ObjectKey, AssetPurposeUpload+"/direct/") {
		return nil, ErrAssetTokenInvalid
	}

	policy, limit, directStorage, err := s.resolveDirectUploadTarget(ctx)
	if err != nil {
		return nil, err
	}
	if directStorage == nil || directStorage.Kind() != claims.Driver {
		return nil, ErrAssetStorageUnavailable
	}
	if policy != nil && (policy.Driver == "s3" || policy.Driver == "oss") {
		expectedPrefix := path.Join(policy.objectStorage().Prefix, AssetPurposeUpload, "direct") + "/"
		if !strings.HasPrefix(claims.ObjectKey, expectedPrefix) {
			return nil, ErrAssetTokenInvalid
		}
	}
	if claims.Size <= 0 || claims.Size > limit {
		return nil, ErrAssetTooLarge
	}

	var out *GatewayAsset
	run := func(lockCtx context.Context) error {
		return s.repo.WithHashLock(lockCtx, AssetPurposeUpload+":"+claims.ScopedHash, func(tx context.Context) error {
			var existing *GatewayAsset
			var lookupErr error
			if r, ok := s.repo.(AssetRetentionRepository); ok {
				existing, lookupErr = r.GetByPurposeSHA256(tx, AssetPurposeUpload, claims.ScopedHash)
			} else {
				existing, lookupErr = s.repo.GetBySHA256(tx, claims.ScopedHash)
			}
			if lookupErr == nil && existing != nil && !existing.ExpiresAt.After(s.now()) {
				deleteCtx := tx
				if outer, _ := lockCtx.Value(assetCleanupContextKey{}).(context.Context); outer != nil {
					deleteCtx = outer
				}
				// Preserve the freshly uploaded object if the expired entry reused the same object key.
				if existing.ObjectKey != claims.ObjectKey {
					if oldStorage, storageErr := s.storageForAsset(deleteCtx, existing); storageErr == nil {
						_ = oldStorage.Delete(deleteCtx, existing.ObjectKey)
					}
				}
				if delErr := s.repo.Delete(deleteCtx, existing.ID); delErr != nil {
					return delErr
				}
				existing = nil
				lookupErr = ErrAssetNotFound
			}
			if lookupErr == nil && existing != nil {
				owned, ownErr := s.repo.HasOwner(tx, existing.ID, owner)
				if ownErr != nil {
					return ownErr
				}
				if owned {
					copyAsset := *s.refreshObjectURL(tx, existing)
					copyAsset.Deduplicated = true
					out = &copyAsset
					return nil
				}
				return ErrAssetTokenInvalid
			}
			if lookupErr != nil && !errors.Is(lookupErr, ErrAssetNotFound) {
				return lookupErr
			}

			meta, statErr := directStorage.StatObject(tx, claims.ObjectKey)
			if errors.Is(statErr, ErrAssetNotFound) {
				return infraerrors.BadRequest("ASSET_UPLOAD_INCOMPLETE", "direct upload object not found")
			}
			if statErr != nil {
				return statErr
			}
			if meta.Size > limit {
				_ = directStorage.Delete(context.WithoutCancel(tx), claims.ObjectKey)
				return ErrAssetTooLarge
			}
			if meta.Size <= 0 || meta.Size != claims.Size {
				_ = directStorage.Delete(context.WithoutCancel(tx), claims.ObjectKey)
				return infraerrors.BadRequest("ASSET_UPLOAD_MISMATCH", "uploaded object size does not match declared size")
			}
			if meta.ContentMD5 != "" && meta.ContentMD5 != claims.ContentMD5 {
				_ = directStorage.Delete(context.WithoutCancel(tx), claims.ObjectKey)
				return infraerrors.BadRequest("ASSET_UPLOAD_MISMATCH", "uploaded object MD5 does not match declared digest")
			}

			var snapshot json.RawMessage
			if policy != nil {
				cleanupCtx, _ := lockCtx.Value(assetCleanupContextKey{}).(context.Context)
				if cleanupCtx == nil {
					cleanupCtx = lockCtx
				}
				if capErr := s.ensureStorageCapacity(cleanupCtx, AssetPurposeUpload, *policy, meta.Size); capErr != nil {
					return capErr
				}
				var snapErr error
				snapshot, snapErr = s.storageSettings.snapshot(*policy)
				if snapErr != nil {
					return snapErr
				}
			}

			storedURL, urlErr := directStorage.ObjectURL(tx, claims.ObjectKey)
			if urlErr != nil {
				return urlErr
			}
			ttl := s.cfg.AssetStorage.TTLHours
			if policy != nil {
				ttl = policy.TTLHours
			}
			if ttl <= 0 {
				ttl = 168
			}
			now := s.now().UTC()
			expiresAt := now.Add(time.Duration(ttl) * time.Hour)
			created := &GatewayAsset{
				ID:            "ast_" + strings.ReplaceAll(uuid.NewString(), "-", ""),
				SHA256:        claims.ScopedHash,
				MIME:          claims.MIME,
				Size:          meta.Size,
				Storage:       directStorage.Kind(),
				Purpose:       AssetPurposeUpload,
				StorageConfig: snapshot,
				ObjectKey:     claims.ObjectKey,
				URL:           storedURL,
				OwnerKeyID:    owner,
				CreatedAt:     now,
				ExpiresAt:     expiresAt,
			}
			if createErr := s.repo.Create(tx, created); createErr != nil {
				_ = directStorage.Delete(context.WithoutCancel(tx), claims.ObjectKey)
				return createErr
			}
			if ownErr := s.repo.AddOwner(tx, created.ID, owner); ownErr != nil {
				_ = s.repo.Delete(context.WithoutCancel(tx), created.ID)
				_ = directStorage.Delete(context.WithoutCancel(tx), claims.ObjectKey)
				return ownErr
			}
			out = created
			return nil
		})
	}

	if s.storageSettings != nil {
		err = s.withPurposeLock(ctx, AssetPurposeUpload, func(tx context.Context) error {
			return run(context.WithValue(tx, assetCleanupContextKey{}, tx))
		})
	} else {
		err = run(ctx)
	}
	if err != nil {
		return nil, err
	}
	return s.withURL(out, baseURL), nil
}
