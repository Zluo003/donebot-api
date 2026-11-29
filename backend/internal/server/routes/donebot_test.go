package routes

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/Wei-Shaw/sub2api/internal/handler"
	"github.com/Wei-Shaw/sub2api/internal/handler/admin"
	"github.com/Wei-Shaw/sub2api/internal/server/middleware"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/require"
)

func TestDoneBotRoutesInheritAuthAndAdminRevokeStepUp(t *testing.T) {
	gin.SetMode(gin.TestMode)
	h := &handler.Handlers{DoneBot: &handler.DoneBotHandler{}, Admin: &handler.AdminHandlers{DoneBot: &admin.DoneBotHandler{}}}
	r := gin.New()
	user := r.Group("/api/v1")
	user.Use(func(c *gin.Context) { c.AbortWithStatus(http.StatusUnauthorized) })
	registerDoneBotUserRoutes(user, h)
	adminGroup := r.Group("/api/v1/admin")
	var auditCalls int
	adminGroup.Use(func(c *gin.Context) { auditCalls++; c.Next() })
	stepUp := middleware.StepUpAuthMiddleware(func(c *gin.Context) { c.AbortWithStatus(http.StatusForbidden) })
	registerDoneBotAdminRoutes(adminGroup, h, stepUp)
	for _, tc := range []struct {
		method, path string
		status       int
	}{
		{http.MethodPost, "/api/v1/donebot/installations/claim", http.StatusUnauthorized},
		{http.MethodGet, "/api/v1/donebot/devices", http.StatusUnauthorized},
		{http.MethodGet, "/api/v1/donebot/teams/team/devices", http.StatusUnauthorized},
		{http.MethodPut, "/api/v1/donebot/teams/team/devices", http.StatusUnauthorized},
		{http.MethodDelete, "/api/v1/donebot/teams/team/devices/device", http.StatusUnauthorized},
		{http.MethodPost, "/api/v1/donebot/teams/team/browser-launch", http.StatusUnauthorized},
		{http.MethodPost, "/api/v1/donebot/teams/team/desktop-launch", http.StatusUnauthorized},
		{http.MethodPut, "/api/v1/donebot/mobile/session", http.StatusUnauthorized},
		{http.MethodGet, "/api/v1/donebot/mobile/workspaces", http.StatusUnauthorized},
		{http.MethodDelete, "/api/v1/donebot/mobile/workspaces/host", http.StatusUnauthorized},
		{http.MethodPost, "/api/v1/donebot/mobile/workspaces/host/connection", http.StatusUnauthorized},
		{http.MethodPut, "/api/v1/donebot/mobile/push/subscription", http.StatusUnauthorized},
		{http.MethodDelete, "/api/v1/donebot/mobile/session", http.StatusUnauthorized},
		{http.MethodGet, "/api/v1/donebot/mobile/voice/models", http.StatusUnauthorized},
		{http.MethodPost, "/api/v1/donebot/mobile/voice/speech", http.StatusUnauthorized},
		{http.MethodPost, "/api/v1/donebot/mobile/voice/asr-ticket", http.StatusUnauthorized},
		{http.MethodGet, "/api/v1/donebot/installations", http.StatusUnauthorized},
		{http.MethodGet, "/api/v1/donebot/models", http.StatusUnauthorized},
		{http.MethodGet, "/api/v1/donebot/templates", http.StatusUnauthorized},
		{http.MethodGet, "/api/v1/donebot/templates/example/1.0.0", http.StatusUnauthorized},
		{http.MethodGet, "/api/v1/donebot/market/categories", http.StatusUnauthorized},
		{http.MethodGet, "/api/v1/donebot/market/bots", http.StatusUnauthorized},
		{http.MethodPost, "/api/v1/donebot/market/bots", http.StatusUnauthorized},
		{http.MethodPost, "/api/v1/donebot/market/bots/123/install", http.StatusUnauthorized},
		{http.MethodGet, "/api/v1/donebot/market/creator/wallet", http.StatusUnauthorized},
		{http.MethodPost, "/api/v1/donebot/market/creator/transfer", http.StatusUnauthorized},
		{http.MethodPost, "/api/v1/donebot/market/creator/withdrawals", http.StatusUnauthorized},
		{http.MethodGet, "/api/v1/donebot/mcp-market/categories", http.StatusUnauthorized},
		{http.MethodGet, "/api/v1/donebot/mcp-market/items", http.StatusUnauthorized},
		{http.MethodGet, "/api/v1/donebot/mcp-market/items/amap-maps", http.StatusUnauthorized},
		{http.MethodGet, "/api/v1/donebot/mcp-market/items/feishu/bundle", http.StatusUnauthorized},
		{http.MethodPost, "/api/v1/donebot/mcp-market/items/feishu/events", http.StatusUnauthorized},
		{http.MethodPut, "/api/v1/admin/donebot/market/settings", http.StatusForbidden},
		{http.MethodPost, "/api/v1/admin/donebot/market/categories", http.StatusForbidden},
		{http.MethodPost, "/api/v1/admin/donebot/market/bots/123/review", http.StatusForbidden},
		{http.MethodPatch, "/api/v1/admin/donebot/market/bots/123/category", http.StatusForbidden},
		{http.MethodDelete, "/api/v1/admin/donebot/market/bots/123", http.StatusForbidden},
		{http.MethodPost, "/api/v1/admin/donebot/market/withdrawals/123/process", http.StatusForbidden},
		{http.MethodPost, "/api/v1/admin/donebot/mcp-market/categories", http.StatusForbidden},
		{http.MethodPut, "/api/v1/admin/donebot/mcp-market/categories/1", http.StatusForbidden},
		{http.MethodDelete, "/api/v1/admin/donebot/mcp-market/categories/1", http.StatusForbidden},
		{http.MethodPost, "/api/v1/admin/donebot/mcp-market/items", http.StatusForbidden},
		{http.MethodPut, "/api/v1/admin/donebot/mcp-market/items/123", http.StatusForbidden},
		{http.MethodPut, "/api/v1/admin/donebot/mcp-market/items/123/status", http.StatusForbidden},
		{http.MethodPost, "/api/v1/admin/donebot/mcp-market/items/123/bundle", http.StatusForbidden},
		{http.MethodDelete, "/api/v1/admin/donebot/mcp-market/items/123", http.StatusForbidden},
		{http.MethodPost, "/api/v1/admin/donebot/templates", http.StatusForbidden},
		{http.MethodPut, "/api/v1/admin/donebot/relay/nodes/relay1", http.StatusForbidden},
		{http.MethodPut, "/api/v1/admin/donebot/mobile/settings", http.StatusForbidden},
		{http.MethodPost, "/api/v1/admin/donebot/relay/nodes/relay1/credential", http.StatusForbidden},
		{http.MethodPatch, "/api/v1/admin/donebot/templates/example/1.0.0", http.StatusForbidden},
		{http.MethodGet, "/api/v1/donebot/account", http.StatusUnauthorized},
		{http.MethodGet, "/api/v1/donebot/receipts/receipt", http.StatusUnauthorized},
		{http.MethodPost, "/api/v1/donebot/installations/a35372c0-39ba-41c3-b6b3-632032ba7b04/rotate", http.StatusUnauthorized},
		{http.MethodDelete, "/api/v1/donebot/installations/a35372c0-39ba-41c3-b6b3-632032ba7b04", http.StatusUnauthorized},
		{http.MethodDelete, "/api/v1/admin/donebot/installs/12", http.StatusForbidden},
	} {
		w := httptest.NewRecorder()
		r.ServeHTTP(w, httptest.NewRequest(tc.method, tc.path, nil))
		require.Equal(t, tc.status, w.Code)
	}
	require.Equal(t, 20, auditCalls)
	var listPresent bool
	for _, route := range r.Routes() {
		if route.Method == http.MethodGet && route.Path == "/api/v1/admin/donebot/installs" {
			listPresent = true
		}
	}
	require.True(t, listPresent)
}
