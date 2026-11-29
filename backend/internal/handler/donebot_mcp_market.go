package handler

import (
	"fmt"
	"net/http"
	"strings"

	"github.com/Wei-Shaw/sub2api/internal/donebotmcpmarket"
	"github.com/Wei-Shaw/sub2api/internal/pkg/response"
	"github.com/Wei-Shaw/sub2api/internal/server/middleware"
	"github.com/gin-gonic/gin"
)

func (h *DoneBotHandler) SetMcpMarketService(svc *donebotmcpmarket.Service) {
	if h != nil {
		h.mcpMarket = svc
	}
}

func (h *DoneBotHandler) mcpMarketActor(c *gin.Context) (*donebotmcpmarket.Service, int64, bool) {
	if h == nil || h.mcpMarket == nil || !h.mcpMarket.Enabled() {
		response.Error(c, http.StatusServiceUnavailable, "MCP 市场服务暂未启用。")
		return nil, 0, false
	}
	subject, ok := middleware.GetAuthSubjectFromContext(c)
	if !ok || subject.UserID <= 0 {
		response.Unauthorized(c, "请先登录 DoneBot 账号。")
		return nil, 0, false
	}
	return h.mcpMarket, subject.UserID, true
}

func (h *DoneBotHandler) McpMarketCategories(c *gin.Context) {
	svc, _, ok := h.mcpMarketActor(c)
	if !ok {
		return
	}
	categories, err := svc.ListCategories(c.Request.Context(), false)
	if response.ErrorFrom(c, err) {
		return
	}
	response.Success(c, gin.H{"categories": categories})
}

func (h *DoneBotHandler) McpMarketItems(c *gin.Context) {
	svc, _, ok := h.mcpMarketActor(c)
	if !ok {
		return
	}
	page, pageSize := response.ParsePagination(c)
	items, total, err := svc.ListItems(c.Request.Context(), donebotmcpmarket.ItemFilter{
		Category:  c.Query("category"),
		Threshold: c.Query("threshold"),
		Source:    c.Query("source"),
		Query:     c.Query("q"),
		Page:      page,
		PageSize:  pageSize,
	}, false)
	if response.ErrorFrom(c, err) {
		return
	}
	response.Success(c, gin.H{
		"items":     items,
		"total":     total,
		"page":      page,
		"page_size": pageSize,
	})
}

func (h *DoneBotHandler) McpMarketItemDetail(c *gin.Context) {
	svc, _, ok := h.mcpMarketActor(c)
	if !ok {
		return
	}
	item, err := svc.GetPublishedItemBySlug(c.Request.Context(), c.Param("slug"))
	if response.ErrorFrom(c, err) {
		return
	}
	response.Success(c, gin.H{"item": item})
}

func (h *DoneBotHandler) McpMarketItemBundle(c *gin.Context) {
	svc, _, ok := h.mcpMarketActor(c)
	if !ok {
		return
	}
	bundle, err := svc.GetPublishedBundle(c.Request.Context(), c.Param("slug"), c.Query("version"))
	if response.ErrorFrom(c, err) {
		return
	}
	etag := fmt.Sprintf(`"%s"`, bundle.SHA256)
	c.Header("X-Bundle-Sha256", bundle.SHA256)
	c.Header("X-Bundle-Version", bundle.Version)
	c.Header("ETag", etag)
	c.Header("Cache-Control", "private, max-age=300")
	c.Header("X-Content-Type-Options", "nosniff")

	for _, tag := range strings.Split(c.GetHeader("If-None-Match"), ",") {
		cleaned := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(tag), "W/"))
		if cleaned == etag || cleaned == bundle.SHA256 || cleaned == "*" {
			c.Status(http.StatusNotModified)
			return
		}
	}
	c.Data(http.StatusOK, "application/javascript; charset=utf-8", []byte(bundle.Code))
}

func (h *DoneBotHandler) McpMarketItemEvent(c *gin.Context) {
	svc, userID, ok := h.mcpMarketActor(c)
	if !ok {
		return
	}
	var in donebotmcpmarket.EventInput
	if err := c.ShouldBindJSON(&in); err != nil {
		response.BadRequest(c, "事件参数格式无效："+err.Error())
		return
	}
	if response.ErrorFrom(c, svc.RecordEvent(c.Request.Context(), c.Param("slug"), userID, in)) {
		return
	}
	response.Success(c, gin.H{"ok": true})
}
