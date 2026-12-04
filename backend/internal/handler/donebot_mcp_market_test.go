package handler_test

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/Wei-Shaw/sub2api/internal/donebotmcpmarket"
	"github.com/Wei-Shaw/sub2api/internal/handler"
	"github.com/Wei-Shaw/sub2api/internal/handler/admin"
	"github.com/Wei-Shaw/sub2api/internal/server/middleware"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/require"
	_ "modernc.org/sqlite"
)

func setupMcpMarketHTTPFixture(t *testing.T) (*gin.Engine, *donebotmcpmarket.Service) {
	t.Helper()
	gin.SetMode(gin.TestMode)

	dsn := fmt.Sprintf("file:mcp_market_http_%d?mode=memory&cache=shared", time.Now().UnixNano())
	db, err := sql.Open("sqlite", dsn)
	require.NoError(t, err)
	db.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = db.Close() })

	_, err = db.Exec(`
	PRAGMA foreign_keys = ON;
	CREATE TABLE donebot_mcp_market_categories (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		slug TEXT NOT NULL UNIQUE,
		name TEXT NOT NULL,
		description TEXT NOT NULL DEFAULT '',
		icon_key TEXT NOT NULL DEFAULT '',
		sort_order INTEGER NOT NULL DEFAULT 0,
		enabled BOOLEAN NOT NULL DEFAULT 1,
		created_at TIMESTAMP NOT NULL,
		updated_at TIMESTAMP NOT NULL
	);
	CREATE TABLE donebot_mcp_market_items (
		id TEXT PRIMARY KEY,
		slug TEXT NOT NULL UNIQUE,
		category_id INTEGER NOT NULL REFERENCES donebot_mcp_market_categories(id),
		name TEXT NOT NULL,
		tagline TEXT NOT NULL DEFAULT '',
		description TEXT NOT NULL DEFAULT '',
		icon_key TEXT NOT NULL DEFAULT '',
		icon_url TEXT NOT NULL DEFAULT '',
		source_type TEXT NOT NULL DEFAULT 'donebot',
		threshold_level TEXT NOT NULL DEFAULT 'L1_FREE',
		threshold_label TEXT NOT NULL DEFAULT '',
		runtime_type TEXT NOT NULL DEFAULT 'remote_http',
		version TEXT NOT NULL DEFAULT '1.0.0',
		min_client_version TEXT NOT NULL DEFAULT '',
		supports_multi_instance BOOLEAN NOT NULL DEFAULT 0,
		requires_ip_whitelist BOOLEAN NOT NULL DEFAULT 0,
		ip_whitelist_hint TEXT NOT NULL DEFAULT '',
		console_url TEXT NOT NULL DEFAULT '',
		docs_url TEXT NOT NULL DEFAULT '',
		setup_steps_json TEXT NOT NULL DEFAULT '[]',
		modes_json TEXT NOT NULL DEFAULT '[]',
		tools_json TEXT NOT NULL DEFAULT '[]',
		tags_json TEXT NOT NULL DEFAULT '[]',
		recommended_bot_slugs_json TEXT NOT NULL DEFAULT '[]',
		bundle_code TEXT NOT NULL DEFAULT '',
		bundle_sha256 TEXT NOT NULL DEFAULT '',
		bundle_size INTEGER NOT NULL DEFAULT 0,
		sort_order INTEGER NOT NULL DEFAULT 0,
		status TEXT NOT NULL DEFAULT 'draft',
		install_count INTEGER NOT NULL DEFAULT 0,
		probe_ok_count INTEGER NOT NULL DEFAULT 0,
		probe_fail_count INTEGER NOT NULL DEFAULT 0,
		created_at TIMESTAMP NOT NULL,
		updated_at TIMESTAMP NOT NULL
	);
	CREATE TABLE donebot_mcp_market_events (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		item_id TEXT NOT NULL REFERENCES donebot_mcp_market_items(id) ON DELETE CASCADE,
		user_id INTEGER NOT NULL DEFAULT 0,
		event_type TEXT NOT NULL,
		version TEXT NOT NULL DEFAULT '',
		error_code TEXT NOT NULL DEFAULT '',
		created_at TIMESTAMP NOT NULL
	);`)
	require.NoError(t, err)

	svc := donebotmcpmarket.New(db, true)
	require.NoError(t, svc.EnsureSeedData(context.Background()))

	userH := &handler.DoneBotHandler{}
	userH.SetMcpMarketService(svc)
	adminH := &admin.DoneBotHandler{}
	adminH.SetMcpMarketService(svc)

	r := gin.New()
	authUser := func(c *gin.Context) {
		c.Set(string(middleware.ContextKeyUser), middleware.AuthSubject{UserID: 101})
		c.Next()
	}

	u := r.Group("/api/v1/donebot/mcp-market", authUser)
	u.GET("/categories", userH.McpMarketCategories)
	u.GET("/items", userH.McpMarketItems)
	u.GET("/items/:slug", userH.McpMarketItemDetail)
	u.GET("/items/:slug/bundle", userH.McpMarketItemBundle)
	u.POST("/items/:slug/events", userH.McpMarketItemEvent)

	a := r.Group("/api/v1/admin/donebot/mcp-market", authUser)
	a.GET("/summary", adminH.McpMarketSummary)
	a.GET("/categories", adminH.McpMarketCategories)
	a.POST("/categories", adminH.SaveMcpMarketCategory)
	a.DELETE("/categories/:id", adminH.DeleteMcpMarketCategory)
	a.GET("/items", adminH.McpMarketItems)
	a.GET("/items/:id", adminH.McpMarketItemDetail)
	a.POST("/items", adminH.CreateMcpMarketItem)
	a.PUT("/items/:id", adminH.UpdateMcpMarketItem)
	a.PUT("/items/:id/status", adminH.UpdateMcpMarketItemStatus)
	a.POST("/items/:id/bundle", adminH.PublishMcpMarketBundle)
	a.DELETE("/items/:id", adminH.DeleteMcpMarketItem)

	return r, svc
}

func doJSONReq(t *testing.T, r *gin.Engine, method, path string, body any) (*httptest.ResponseRecorder, map[string]any) {
	t.Helper()
	var reader *bytes.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		require.NoError(t, err)
		reader = bytes.NewReader(raw)
	} else {
		reader = bytes.NewReader(nil)
	}
	req := httptest.NewRequest(method, path, reader)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)
	var out map[string]any
	if w.Body.Len() > 0 {
		_ = json.Unmarshal(w.Body.Bytes(), &out)
	}
	return w, out
}

func TestMcpMarketUserAndAdminHTTPEndpoints(t *testing.T) {
	r, _ := setupMcpMarketHTTPFixture(t)

	// 1. User categories
	w, resp := doJSONReq(t, r, http.MethodGet, "/api/v1/donebot/mcp-market/categories", nil)
	require.Equal(t, http.StatusOK, w.Code)
	require.Equal(t, float64(0), resp["code"])
	cats := resp["data"].(map[string]any)["categories"].([]any)
	require.Len(t, cats, 9)

	// 2. User items pagination + category filter + detail
	w, resp = doJSONReq(t, r, http.MethodGet, "/api/v1/donebot/mcp-market/items", nil)
	require.Equal(t, http.StatusOK, w.Code)
	allData := resp["data"].(map[string]any)
	require.Equal(t, float64(34), allData["total"])
	require.Equal(t, float64(1), allData["page"])
	require.Equal(t, float64(20), allData["page_size"])
	require.Len(t, allData["items"].([]any), 20)

	w, resp = doJSONReq(t, r, http.MethodGet, "/api/v1/donebot/mcp-market/items?page=2&page_size=20", nil)
	require.Equal(t, http.StatusOK, w.Code)
	page2Data := resp["data"].(map[string]any)
	require.Equal(t, float64(34), page2Data["total"])
	require.Len(t, page2Data["items"].([]any), 14)

	w, resp = doJSONReq(t, r, http.MethodGet, "/api/v1/donebot/mcp-market/items?page=1&page_size=100", nil)
	require.Equal(t, http.StatusOK, w.Code)
	fullData := resp["data"].(map[string]any)
	require.Equal(t, float64(34), fullData["total"])
	require.Len(t, fullData["items"].([]any), 34)

	w, resp = doJSONReq(t, r, http.MethodGet, "/api/v1/donebot/mcp-market/items?page=3&page_size=12", nil)
	require.Equal(t, http.StatusOK, w.Code)
	clientPage3 := resp["data"].(map[string]any)
	require.Equal(t, float64(34), clientPage3["total"])
	require.Len(t, clientPage3["items"].([]any), 10)

	w, resp = doJSONReq(t, r, http.MethodGet, "/api/v1/donebot/mcp-market/items?category=office", nil)
	require.Equal(t, http.StatusOK, w.Code)
	data := resp["data"].(map[string]any)
	require.Equal(t, float64(3), data["total"])
	items := data["items"].([]any)
	require.Len(t, items, 3)
	require.Equal(t, "feishu", items[0].(map[string]any)["slug"])

	w, resp = doJSONReq(t, r, http.MethodGet, "/api/v1/donebot/mcp-market/items/feishu", nil)
	require.Equal(t, http.StatusOK, w.Code)
	item := resp["data"].(map[string]any)["item"].(map[string]any)
	require.Equal(t, "feishu", item["slug"])
	require.Len(t, item["modes"].([]any), 1)
	_, hasBundleCode := item["bundle_code"]
	require.False(t, hasBundleCode, "user detail must not inline bundle_code")

	// 3. Bundle download + ETag 304
	req := httptest.NewRequest(http.MethodGet, "/api/v1/donebot/mcp-market/items/feishu/bundle", nil)
	bw := httptest.NewRecorder()
	r.ServeHTTP(bw, req)
	require.Equal(t, http.StatusOK, bw.Code)
	require.Contains(t, bw.Header().Get("Content-Type"), "application/javascript")
	sha := bw.Header().Get("X-Bundle-Sha256")
	require.Len(t, sha, 64)
	require.Equal(t, "1.0.1", bw.Header().Get("X-Bundle-Version"))
	etag := bw.Header().Get("ETag")
	require.NotEmpty(t, etag)

	req304 := httptest.NewRequest(http.MethodGet, "/api/v1/donebot/mcp-market/items/feishu/bundle", nil)
	req304.Header.Set("If-None-Match", etag)
	bw304 := httptest.NewRecorder()
	r.ServeHTTP(bw304, req304)
	require.Equal(t, http.StatusNotModified, bw304.Code)

	// 4. Event reporting reflects in admin summary
	w, _ = doJSONReq(t, r, http.MethodPost, "/api/v1/donebot/mcp-market/items/feishu/events", map[string]any{
		"event_type": "install",
		"version":    "1.0.0",
	})
	require.Equal(t, http.StatusOK, w.Code)
	w, _ = doJSONReq(t, r, http.MethodPost, "/api/v1/donebot/mcp-market/items/feishu/events", map[string]any{
		"event_type": "probe_ok",
	})
	require.Equal(t, http.StatusOK, w.Code)

	w, resp = doJSONReq(t, r, http.MethodGet, "/api/v1/admin/donebot/mcp-market/summary", nil)
	require.Equal(t, http.StatusOK, w.Code)
	summary := resp["data"].(map[string]any)
	require.Equal(t, float64(34), summary["total_items"])
	require.Equal(t, float64(1), summary["total_installs"])
	require.Equal(t, float64(100), summary["probe_success_rate"])

	// 5. Admin bundle hot-publish
	feishuID := item["id"].(string)
	w, resp = doJSONReq(t, r, http.MethodPost, "/api/v1/admin/donebot/mcp-market/items/"+feishuID+"/bundle", map[string]any{
		"version":     "1.1.0",
		"bundle_code": "console.error('feishu-v1.1.0');\n",
	})
	require.Equal(t, http.StatusOK, w.Code)
	pubData := resp["data"].(map[string]any)
	require.Equal(t, "1.1.0", pubData["version"])
	require.Len(t, pubData["bundle_sha256"].(string), 64)

	// Admin detail includes bundle_code
	w, resp = doJSONReq(t, r, http.MethodGet, "/api/v1/admin/donebot/mcp-market/items/"+feishuID, nil)
	require.Equal(t, http.StatusOK, w.Code)
	adminItem := resp["data"].(map[string]any)["item"].(map[string]any)
	require.Equal(t, "console.error('feishu-v1.1.0');\n", adminItem["bundle_code"])
}
