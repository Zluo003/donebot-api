package admin

import (
	"net/http"
	"strconv"

	"github.com/Wei-Shaw/sub2api/internal/donebotmcpmarket"
	"github.com/Wei-Shaw/sub2api/internal/pkg/response"
	"github.com/gin-gonic/gin"
)

func (h *DoneBotHandler) SetMcpMarketService(svc *donebotmcpmarket.Service) {
	if h != nil {
		h.mcpMarket = svc
	}
}

func (h *DoneBotHandler) mcpMarketService(c *gin.Context) (*donebotmcpmarket.Service, bool) {
	if h == nil || h.mcpMarket == nil || !h.mcpMarket.Enabled() {
		response.Error(c, http.StatusServiceUnavailable, "MCP 市场服务暂不可用。")
		return nil, false
	}
	return h.mcpMarket, true
}

func (h *DoneBotHandler) McpMarketSummary(c *gin.Context) {
	svc, ok := h.mcpMarketService(c)
	if !ok {
		return
	}
	summary, err := svc.AdminSummary(c.Request.Context())
	if !response.ErrorFrom(c, err) {
		response.Success(c, summary)
	}
}

func (h *DoneBotHandler) McpMarketCategories(c *gin.Context) {
	svc, ok := h.mcpMarketService(c)
	if !ok {
		return
	}
	categories, err := svc.ListCategories(c.Request.Context(), true)
	if !response.ErrorFrom(c, err) {
		response.Success(c, gin.H{"categories": categories})
	}
}

func (h *DoneBotHandler) SaveMcpMarketCategory(c *gin.Context) {
	svc, ok := h.mcpMarketService(c)
	if !ok {
		return
	}
	var in donebotmcpmarket.SaveCategoryInput
	if err := c.ShouldBindJSON(&in); err != nil {
		response.BadRequest(c, "分类参数格式无效："+err.Error())
		return
	}
	if rawID := c.Param("id"); rawID != "" {
		if id, err := strconv.ParseInt(rawID, 10, 64); err == nil && id > 0 {
			in.ID = id
		}
	}
	category, err := svc.SaveCategory(c.Request.Context(), in)
	if !response.ErrorFrom(c, err) {
		response.Success(c, gin.H{"category": category})
	}
}

func (h *DoneBotHandler) DeleteMcpMarketCategory(c *gin.Context) {
	svc, ok := h.mcpMarketService(c)
	if !ok {
		return
	}
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil || id <= 0 {
		response.BadRequest(c, "无效的分类 ID。")
		return
	}
	if !response.ErrorFrom(c, svc.DeleteCategory(c.Request.Context(), id)) {
		response.Success(c, gin.H{"ok": true})
	}
}

func (h *DoneBotHandler) McpMarketItems(c *gin.Context) {
	svc, ok := h.mcpMarketService(c)
	if !ok {
		return
	}
	page, pageSize := response.ParsePagination(c)
	items, total, err := svc.ListItems(c.Request.Context(), donebotmcpmarket.ItemFilter{
		Category:  c.Query("category"),
		Threshold: c.Query("threshold"),
		Source:    c.Query("source"),
		Status:    c.Query("status"),
		Query:     c.Query("q"),
		Page:      page,
		PageSize:  pageSize,
	}, true)
	if !response.ErrorFrom(c, err) {
		response.Success(c, gin.H{
			"items":     items,
			"total":     total,
			"page":      page,
			"page_size": pageSize,
		})
	}
}

func (h *DoneBotHandler) McpMarketItemDetail(c *gin.Context) {
	svc, ok := h.mcpMarketService(c)
	if !ok {
		return
	}
	item, err := svc.GetAdminItem(c.Request.Context(), c.Param("id"))
	if !response.ErrorFrom(c, err) {
		response.Success(c, gin.H{"item": item})
	}
}

func (h *DoneBotHandler) CreateMcpMarketItem(c *gin.Context) {
	svc, ok := h.mcpMarketService(c)
	if !ok {
		return
	}
	var in donebotmcpmarket.SaveItemInput
	if err := c.ShouldBindJSON(&in); err != nil {
		response.BadRequest(c, "MCP 条目参数格式无效："+err.Error())
		return
	}
	item, err := svc.CreateItem(c.Request.Context(), in)
	if !response.ErrorFrom(c, err) {
		response.Success(c, gin.H{"item": item})
	}
}

func (h *DoneBotHandler) UpdateMcpMarketItem(c *gin.Context) {
	svc, ok := h.mcpMarketService(c)
	if !ok {
		return
	}
	var in donebotmcpmarket.SaveItemInput
	if err := c.ShouldBindJSON(&in); err != nil {
		response.BadRequest(c, "MCP 条目参数格式无效："+err.Error())
		return
	}
	item, err := svc.UpdateItem(c.Request.Context(), c.Param("id"), in)
	if !response.ErrorFrom(c, err) {
		response.Success(c, gin.H{"item": item})
	}
}

func (h *DoneBotHandler) UpdateMcpMarketItemStatus(c *gin.Context) {
	svc, ok := h.mcpMarketService(c)
	if !ok {
		return
	}
	var in struct {
		Status string `json:"status"`
	}
	if err := c.ShouldBindJSON(&in); err != nil {
		response.BadRequest(c, "状态参数格式无效："+err.Error())
		return
	}
	item, err := svc.UpdateItemStatus(c.Request.Context(), c.Param("id"), in.Status)
	if !response.ErrorFrom(c, err) {
		response.Success(c, gin.H{"item": item})
	}
}

func (h *DoneBotHandler) PublishMcpMarketBundle(c *gin.Context) {
	svc, ok := h.mcpMarketService(c)
	if !ok {
		return
	}
	var in donebotmcpmarket.BundlePublishInput
	if err := c.ShouldBindJSON(&in); err != nil {
		response.BadRequest(c, "脚本包发布参数格式无效："+err.Error())
		return
	}
	result, err := svc.PublishBundle(c.Request.Context(), c.Param("id"), in)
	if !response.ErrorFrom(c, err) {
		response.Success(c, result)
	}
}

func (h *DoneBotHandler) DeleteMcpMarketItem(c *gin.Context) {
	svc, ok := h.mcpMarketService(c)
	if !ok {
		return
	}
	if !response.ErrorFrom(c, svc.DeleteItem(c.Request.Context(), c.Param("id"))) {
		response.Success(c, gin.H{"ok": true})
	}
}
