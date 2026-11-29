package donebotmcpmarket

import (
	"bufio"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Wei-Shaw/sub2api/migrations"
	"github.com/stretchr/testify/require"
	_ "modernc.org/sqlite"
)

func openTestSQLiteDB(t *testing.T) *sql.DB {
	t.Helper()
	dsn := fmt.Sprintf("file:mcp_market_%d?mode=memory&cache=shared", time.Now().UnixNano())
	db, err := sql.Open("sqlite", dsn)
	require.NoError(t, err)
	db.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = db.Close() })

	schema := `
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
	);`
	_, err = db.Exec(schema)
	require.NoError(t, err)
	return db
}

func TestMigration292ExistsAndIsIdempotent(t *testing.T) {
	raw, err := migrations.FS.ReadFile("292_donebot_mcp_market.sql")
	require.NoError(t, err)
	sqlText := string(raw)
	require.Contains(t, sqlText, "CREATE TABLE IF NOT EXISTS donebot_mcp_market_categories")
	require.Contains(t, sqlText, "CREATE TABLE IF NOT EXISTS donebot_mcp_market_items")
	require.Contains(t, sqlText, "CREATE TABLE IF NOT EXISTS donebot_mcp_market_events")
	for _, slug := range []string{"'travel'", "'office'", "'ecommerce'", "'life'", "'learning'", "'media'", "'finance'", "'devops'"} {
		require.Contains(t, sqlText, slug)
	}
	require.Contains(t, sqlText, "ON CONFLICT (slug) DO NOTHING")
}

func TestSeedDataIdempotencyAndEmbeddedBundles(t *testing.T) {
	db := openTestSQLiteDB(t)
	svc := New(db, true)
	ctx := context.Background()

	require.NoError(t, svc.EnsureSeedData(ctx))

	cats, err := svc.ListCategories(ctx, false)
	require.NoError(t, err)
	require.Len(t, cats, 8)

	items, total, err := svc.ListItems(ctx, ItemFilter{Page: 1, PageSize: 20}, false)
	require.NoError(t, err)
	require.Equal(t, int64(3), total)
	require.Len(t, items, 3)

	// Verify Amap
	amap, err := svc.GetPublishedItemBySlug(ctx, "amap-maps")
	require.NoError(t, err)
	require.Equal(t, SourceOfficial, amap.SourceType)
	require.Equal(t, ThresholdL1Free, amap.ThresholdLevel)
	require.Equal(t, RuntimeRemoteHTTP, amap.RuntimeType)
	require.False(t, amap.HasBundle)
	require.Len(t, amap.SetupSteps, 3)
	require.Len(t, amap.Modes, 1)
	require.Equal(t, "official-http", amap.Modes[0].ID)
	require.NotNil(t, amap.Modes[0].RemoteConfig)
	require.Equal(t, "https://mcp.amap.com/mcp?key={{AMAP_KEY}}", amap.Modes[0].RemoteConfig.URLTemplate)
	require.Equal(t, RiskL0Read, amap.MaxRiskLevel)
	require.False(t, amap.HasHighRiskTools)
	_, err = svc.GetPublishedBundle(ctx, "amap-maps", "")
	require.Error(t, err)

	// Verify Feishu
	feishu, err := svc.GetPublishedItemBySlug(ctx, "feishu")
	require.NoError(t, err)
	require.Equal(t, SourceDoneBot, feishu.SourceType)
	require.Equal(t, ThresholdL2OAuth, feishu.ThresholdLevel)
	require.Equal(t, RuntimeManagedBundle, feishu.RuntimeType)
	require.Equal(t, "1.0.1", feishu.Version)
	require.True(t, feishu.HasBundle)
	require.Len(t, feishu.Modes, 1)
	require.Equal(t, "self-built", feishu.Modes[0].ID)
	require.Len(t, feishu.Tools, 9)

	feishuBundle, err := svc.GetPublishedBundle(ctx, "feishu", "1.0.1")
	require.NoError(t, err)
	expectedSHA, expectedSize := ComputeBundleMeta(feishuBundle.Code)
	require.Equal(t, expectedSHA, feishuBundle.SHA256)
	require.Equal(t, expectedSize, feishuBundle.Size)
	require.Equal(t, feishu.BundleSHA256, feishuBundle.SHA256)

	// Simulate an untouched v1.0.0 dual-mode feishu row and verify EnsureSeedData upgrades it to single-mode v1.0.1.
	_, err = db.ExecContext(ctx, `
		UPDATE donebot_mcp_market_items
		SET version = '1.0.0', runtime_type = 'dual', bundle_sha256 = $1
		WHERE slug = 'feishu'`,
		legacyBuiltinBundleSHA256["feishu"]["1.0.0"],
	)
	require.NoError(t, err)
	require.NoError(t, svc.EnsureSeedData(ctx))
	upgradedFeishu, err := svc.GetPublishedItemBySlug(ctx, "feishu")
	require.NoError(t, err)
	require.Equal(t, "1.0.1", upgradedFeishu.Version)
	require.Equal(t, RuntimeManagedBundle, upgradedFeishu.RuntimeType)
	require.Len(t, upgradedFeishu.Modes, 1)

	// Wrong version must 404
	_, err = svc.GetPublishedBundle(ctx, "feishu", "9.9.9")
	require.Error(t, err)

	// Verify Miaoshou ERP
	miaoshou, err := svc.GetPublishedItemBySlug(ctx, "miaoshou-erp")
	require.NoError(t, err)
	require.Equal(t, ThresholdL3Business, miaoshou.ThresholdLevel)
	require.Equal(t, RuntimeManagedBundle, miaoshou.RuntimeType)
	require.Equal(t, "1.1.0", miaoshou.Version)
	require.True(t, miaoshou.SupportsMulti)
	require.False(t, miaoshou.RequiresIPWhitelist)
	require.Contains(t, miaoshou.IPWhitelistHint, "白名单")
	require.True(t, miaoshou.HasHighRiskTools)
	require.Equal(t, 3, miaoshou.HighRiskToolCount)
	require.Equal(t, RiskL2Funds, miaoshou.MaxRiskLevel)
	require.Len(t, miaoshou.Tools, 17)

	// Simulate an untouched v1.0.0 seed row from v0.4.90 and verify EnsureSeedData upgrades it to 1.1.0.
	_, err = db.ExecContext(ctx, `
		UPDATE donebot_mcp_market_items
		SET version = '1.0.0', requires_ip_whitelist = 1, bundle_sha256 = $1
		WHERE slug = 'miaoshou-erp'`,
		legacyBuiltinBundleSHA256["miaoshou-erp"]["1.0.0"],
	)
	require.NoError(t, err)
	require.NoError(t, svc.EnsureSeedData(ctx))
	upgraded, err := svc.GetPublishedItemBySlug(ctx, "miaoshou-erp")
	require.NoError(t, err)
	require.Equal(t, "1.1.0", upgraded.Version)
	require.False(t, upgraded.RequiresIPWhitelist)
	require.Len(t, upgraded.Tools, 17)

	// Admin publishes a hotfix version; re-running EnsureSeedData must NOT overwrite it.
	hotfixCode := "console.error('hotfix');"
	pubRes, err := svc.PublishBundle(ctx, miaoshou.ID, BundlePublishInput{
		Version:    "1.1.1",
		BundleCode: hotfixCode,
	})
	require.NoError(t, err)
	require.Equal(t, "1.1.1", pubRes.Version)

	require.NoError(t, svc.EnsureSeedData(ctx))
	afterReseed, err := svc.GetPublishedItemBySlug(ctx, "miaoshou-erp")
	require.NoError(t, err)
	require.Equal(t, "1.1.1", afterReseed.Version)
	require.Equal(t, pubRes.BundleSHA256, afterReseed.BundleSHA256)
}

func TestFilteringEventsAndAdminCRUD(t *testing.T) {
	db := openTestSQLiteDB(t)
	svc := New(db, true)
	ctx := context.Background()
	require.NoError(t, svc.EnsureSeedData(ctx))

	// Filter by category slug, threshold, source, query
	items, total, err := svc.ListItems(ctx, ItemFilter{Category: "ecommerce", Threshold: ThresholdL3Business, Source: SourceDoneBot, Query: "订单"}, false)
	require.NoError(t, err)
	require.Equal(t, int64(1), total)
	require.Equal(t, "miaoshou-erp", items[0].Slug)

	// Record events & verify summary
	require.NoError(t, svc.RecordEvent(ctx, "amap-maps", 42, EventInput{EventType: EventInstall, Version: "1.0.0"}))
	require.NoError(t, svc.RecordEvent(ctx, "amap-maps", 42, EventInput{EventType: EventProbeOK}))
	require.NoError(t, svc.RecordEvent(ctx, "amap-maps", 42, EventInput{EventType: EventProbeOK}))
	require.NoError(t, svc.RecordEvent(ctx, "amap-maps", 42, EventInput{EventType: EventProbeFail, ErrorCode: "INVALID_USER_KEY"}))
	require.NoError(t, svc.RecordEvent(ctx, "amap-maps", 42, EventInput{EventType: EventUninstall}))
	require.Error(t, svc.RecordEvent(ctx, "amap-maps", 42, EventInput{EventType: "bogus"}))

	summary, err := svc.AdminSummary(ctx)
	require.NoError(t, err)
	require.Equal(t, int64(3), summary.TotalItems)
	require.Equal(t, int64(3), summary.PublishedItems)
	require.Equal(t, int64(8), summary.TotalCategories)
	require.Equal(t, int64(1), summary.TotalInstalls)
	require.Equal(t, int64(2), summary.TotalProbeOK)
	require.Equal(t, int64(1), summary.TotalProbeFail)
	require.InDelta(t, 66.67, summary.ProbeSuccessRate, 0.01)

	// Category CRUD & in-use delete protection
	newCat, err := svc.SaveCategory(ctx, SaveCategoryInput{
		Slug:        "crm",
		Name:        "客户与销售",
		Description: "CRM 线索与客户跟进",
		IconKey:     "users",
		SortOrder:   90,
	})
	require.NoError(t, err)
	require.Greater(t, newCat.ID, int64(0))

	// Duplicate slug fails
	_, err = svc.SaveCategory(ctx, SaveCategoryInput{Slug: "crm", Name: "重复"})
	require.Error(t, err)

	// Update category
	updatedCat, err := svc.SaveCategory(ctx, SaveCategoryInput{
		ID:        newCat.ID,
		Slug:      "crm",
		Name:      "客户管理 CRM",
		IconKey:   "users",
		SortOrder: 95,
	})
	require.NoError(t, err)
	require.Equal(t, "客户管理 CRM", updatedCat.Name)

	// Create draft managed item without bundle (allowed in draft, rejected on publish)
	created, err := svc.CreateItem(ctx, SaveItemInput{
		Slug:           "custom-crm",
		CategoryID:     newCat.ID,
		Name:           "自定义 CRM",
		Tagline:        "同步客户线索",
		SourceType:     SourceDoneBot,
		ThresholdLevel: ThresholdL2OAuth,
		RuntimeType:    RuntimeManagedBundle,
		Version:        "1.0.0",
		Status:         StatusDraft,
		Modes: []Mode{
			{
				ID:          "default",
				Label:       "默认模式",
				RuntimeType: RuntimeManagedBundle,
				Fields: []Field{
					{Key: "CRM_TOKEN", Label: "CRM Token", Required: true, Secret: true},
				},
			},
		},
		Tools: []Tool{
			{Name: "crm_list_leads", Description: "查询线索", RiskLevel: RiskL0Read},
		},
	})
	require.NoError(t, err)
	require.Equal(t, StatusDraft, created.Status)

	// Category in-use cannot be deleted
	require.Error(t, svc.DeleteCategory(ctx, newCat.ID))

	// Publishing without bundle must fail
	_, err = svc.UpdateItemStatus(ctx, created.ID, StatusPublished)
	require.Error(t, err)

	// Bundle > 2MB must fail
	oversized := strings.Repeat("a", MaxBundleBytes+1)
	_, err = svc.PublishBundle(ctx, created.ID, BundlePublishInput{Version: "1.0.1", BundleCode: oversized})
	require.Error(t, err)

	// Upload valid bundle, then publish succeeds
	_, err = svc.PublishBundle(ctx, created.ID, BundlePublishInput{Version: "1.0.1", BundleCode: "export const ok = true;\n"})
	require.NoError(t, err)

	pubItem, err := svc.UpdateItemStatus(ctx, created.ID, StatusPublished)
	require.NoError(t, err)
	require.Equal(t, StatusPublished, pubItem.Status)

	// Update item metadata omitting bundle_code must preserve existing bundle
	updatedItem, err := svc.UpdateItem(ctx, created.ID, SaveItemInput{
		Slug:           "custom-crm",
		CategoryID:     newCat.ID,
		Name:           "自定义 CRM 升级版",
		Tagline:        "同步客户线索与商机",
		SourceType:     SourceDoneBot,
		ThresholdLevel: ThresholdL2OAuth,
		RuntimeType:    RuntimeManagedBundle,
		Version:        "1.0.1",
		Status:         StatusPublished,
		Modes:          created.Modes,
		Tools:          created.Tools,
	})
	require.NoError(t, err)
	require.Equal(t, "自定义 CRM 升级版", updatedItem.Name)
	require.True(t, updatedItem.HasBundle)
	require.NotEmpty(t, updatedItem.BundleCode)

	// Delete item, then delete unused category succeeds
	require.NoError(t, svc.DeleteItem(ctx, created.ID))
	require.NoError(t, svc.DeleteCategory(ctx, newCat.ID))
}

// --- Real Node.js MCP Stdio Integration Tests for Embedded Bundles ---

type mcpTestClient struct {
	cmd    *exec.Cmd
	stdin  io.WriteCloser
	stdout *bufio.Reader
	stderr *strings.Builder
	nextID int
}

func startMCPBundleProcess(t *testing.T, scriptName string, extraEnv []string) *mcpTestClient {
	t.Helper()
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not found in PATH")
	}
	scriptBytes, err := readEmbeddedBundle(scriptName)
	require.NoError(t, err)

	tmpDir := t.TempDir()
	scriptPath := filepath.Join(tmpDir, scriptName)
	require.NoError(t, os.WriteFile(scriptPath, []byte(scriptBytes), 0o600))

	cmd := exec.Command(nodeBin, scriptPath)
	cmd.Env = append(os.Environ(), extraEnv...)
	stdin, err := cmd.StdinPipe()
	require.NoError(t, err)
	stdoutPipe, err := cmd.StdoutPipe()
	require.NoError(t, err)
	stderrBuf := &strings.Builder{}
	cmd.Stderr = stderrBuf

	require.NoError(t, cmd.Start())
	t.Cleanup(func() {
		_ = stdin.Close()
		done := make(chan error, 1)
		go func() { done <- cmd.Wait() }()
		select {
		case <-done:
		case <-time.After(3 * time.Second):
			_ = cmd.Process.Kill()
		}
	})

	return &mcpTestClient{
		cmd:    cmd,
		stdin:  stdin,
		stdout: bufio.NewReader(stdoutPipe),
		stderr: stderrBuf,
	}
}

func (c *mcpTestClient) call(t *testing.T, method string, params any) map[string]any {
	t.Helper()
	c.nextID++
	req := map[string]any{
		"jsonrpc": "2.0",
		"id":      c.nextID,
		"method":  method,
	}
	if params != nil {
		req["params"] = params
	}
	raw, err := json.Marshal(req)
	require.NoError(t, err)
	_, err = c.stdin.Write(append(raw, '\n'))
	require.NoError(t, err)

	line, err := c.stdout.ReadString('\n')
	require.NoError(t, err, "stderr: %s", c.stderr.String())
	var resp map[string]any
	require.NoError(t, json.Unmarshal([]byte(line), &resp))
	require.Equal(t, float64(c.nextID), resp["id"])
	return resp
}

func (c *mcpTestClient) notify(t *testing.T, method string, params any) {
	t.Helper()
	req := map[string]any{
		"jsonrpc": "2.0",
		"method":  method,
	}
	if params != nil {
		req["params"] = params
	}
	raw, err := json.Marshal(req)
	require.NoError(t, err)
	_, err = c.stdin.Write(append(raw, '\n'))
	require.NoError(t, err)
}

func TestFeishuManagedBundleLiveMock(t *testing.T) {
	const (
		testAppID     = "cli_test_app_001"
		testAppSecret = "sec_super_secret_feishu_999"
		testUserToken = "u-personal-secret-token-777"
	)

	var tokenCalls atomic.Int32
	var chatCalls atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/open-apis/auth/v3/tenant_access_token/internal":
			n := tokenCalls.Add(1)
			var body map[string]string
			_ = json.NewDecoder(r.Body).Decode(&body)
			require.Equal(t, testAppID, body["app_id"])
			require.Equal(t, testAppSecret, body["app_secret"])
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code":                0,
				"msg":                 "ok",
				"tenant_access_token": fmt.Sprintf("t-token-%d", n),
				"expire":              7200,
			})

		case r.Method == http.MethodGet && r.URL.Path == "/open-apis/im/v1/chats":
			callNum := chatCalls.Add(1)
			auth := r.Header.Get("Authorization")
			// Simulate token expiry on 3rd call to verify automatic refresh + retry
			if callNum == 3 && auth == "Bearer t-token-1" {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"code": 99991663,
					"msg":  "Invalid access token",
				})
				return
			}
			require.True(t, strings.HasPrefix(auth, "Bearer t-token-"))
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"items": []map[string]string{{"chat_id": "oc_123", "name": "研发群"}},
				},
			})

		case r.Method == http.MethodGet && r.URL.Path == "/open-apis/docx/v1/documents/docxyz999/raw_content":
			// When FEISHU_USER_ACCESS_TOKEN is set, docx tools default to user token
			require.Equal(t, "Bearer "+testUserToken, r.Header.Get("Authorization"))
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{"content": "飞书云文档正文"},
			})

		case r.Method == http.MethodPost && r.URL.Path == "/open-apis/im/v1/messages":
			// Echo secret in upstream error to verify redaction!
			if r.URL.Query().Get("receive_id_type") == "email" {
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"code": 230001,
					"msg":  fmt.Sprintf("failed with %s and Bearer t-token-2", testAppSecret),
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"code": 0, "data": map[string]any{"message_id": "om_1"}})

		default:
			w.WriteHeader(http.StatusNotFound)
			_ = json.NewEncoder(w).Encode(map[string]any{"code": 404, "msg": "not found: " + r.URL.Path})
		}
	}))
	defer srv.Close()

	client := startMCPBundleProcess(t, "feishu-mcp.mjs", []string{
		"FEISHU_APP_ID=" + testAppID,
		"FEISHU_APP_SECRET=" + testAppSecret,
		"FEISHU_USER_ACCESS_TOKEN=" + testUserToken,
		"FEISHU_BASE_URL=" + srv.URL,
	})

	// 1. initialize + notifications/initialized + ping
	initResp := client.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})
	require.Nil(t, initResp["error"])
	resMap := initResp["result"].(map[string]any)
	require.Equal(t, "2024-11-05", resMap["protocolVersion"])
	client.notify(t, "notifications/initialized", nil)

	pingResp := client.call(t, "ping", nil)
	require.Nil(t, pingResp["error"])

	// 2. tools/list has all 9 required tools
	listResp := client.call(t, "tools/list", nil)
	tools := listResp["result"].(map[string]any)["tools"].([]any)
	require.Len(t, tools, 9)

	// 3. Call feishu_list_chats twice -> token fetched once (cached!)
	chatResp1 := client.call(t, "tools/call", map[string]any{"name": "feishu_list_chats", "arguments": map[string]any{"page_size": 10}})
	require.False(t, chatResp1["result"].(map[string]any)["isError"].(bool))
	chatResp2 := client.call(t, "tools/call", map[string]any{"name": "feishu_list_chats", "arguments": map[string]any{}})
	require.False(t, chatResp2["result"].(map[string]any)["isError"].(bool))
	require.Equal(t, int32(1), tokenCalls.Load(), "tenant_access_token should be cached across calls")

	// 4. 3rd call triggers 99991663 -> auto refreshes token & retries cleanly
	chatResp3 := client.call(t, "tools/call", map[string]any{"name": "feishu_list_chats", "arguments": map[string]any{}})
	require.False(t, chatResp3["result"].(map[string]any)["isError"].(bool))
	require.Equal(t, int32(2), tokenCalls.Load(), "expired token should trigger refresh once")

	// 5. Docx content uses URL extraction + user token
	docResp := client.call(t, "tools/call", map[string]any{
		"name":      "feishu_get_doc_content",
		"arguments": map[string]any{"document_id": "https://example.feishu.cn/docx/docxyz999?from=test"},
	})
	docResult := docResp["result"].(map[string]any)
	require.False(t, docResult["isError"].(bool))
	require.Contains(t, docResult["content"].([]any)[0].(map[string]any)["text"].(string), "飞书云文档正文")

	// 6. Secret redaction on error response
	errResp := client.call(t, "tools/call", map[string]any{
		"name": "feishu_send_message",
		"arguments": map[string]any{
			"receive_id":      "user@example.com",
			"receive_id_type": "email",
			"content":         "hello",
		},
	})
	errResult := errResp["result"].(map[string]any)
	require.True(t, errResult["isError"].(bool))
	errText := errResult["content"].([]any)[0].(map[string]any)["text"].(string)
	require.NotContains(t, errText, testAppSecret)
	require.NotContains(t, errText, "t-token-2")
	require.Contains(t, errText, "[REDACTED]")
}

func TestMiaoshouERPManagedBundleLiveMockAndHMACSign(t *testing.T) {
	const (
		testAppKey    = "ak_test_app_888"
		testAppSecret = "as_super_secret_hmac_key_666"
	)

	var verifiedCalls atomic.Int32
	var probeMode atomic.Int32 // 0: supplier ok, 1: supplier appNoPermission -> fallback package ok, 2: appNotFound

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		require.Equal(t, http.MethodPost, r.Method, "Miaoshou OpenAPI only supports POST")
		rawBody, err := io.ReadAll(r.Body)
		require.NoError(t, err)

		gotKey := r.Header.Get("x-app-key")
		gotTS := r.Header.Get("x-timestamp")
		gotSign := r.Header.Get("x-sign")
		gotCT := r.Header.Get("Content-Type")

		require.Equal(t, "application/json", gotCT)
		require.Equal(t, testAppKey, gotKey)
		tsInt, err := strconv.ParseInt(gotTS, 10, 64)
		require.NoError(t, err)
		require.InDelta(t, time.Now().Unix(), tsInt, 30)

		// Official Miaoshou ERP signature formula:
		// HMAC-SHA256(appSecret, appSecret + path + timestamp + appKey + bodyJson + appSecret) -> lowercase hex
		// where path is ONLY the pathname without domain or query!
		payload := testAppSecret + r.URL.Path + gotTS + testAppKey + string(rawBody) + testAppSecret
		mac := hmac.New(sha256.New, []byte(testAppSecret))
		_, _ = mac.Write([]byte(payload))
		expectedSign := strings.ToLower(hex.EncodeToString(mac.Sum(nil)))
		require.Equal(t, expectedSign, gotSign, "x-sign mismatch for path=%s body=%q", r.URL.Path, string(rawBody))

		verifiedCalls.Add(1)

		switch r.URL.Path {
		case "/open/v1/ewm/supplier/fetch/get_supplier_platform_list":
			switch probeMode.Load() {
			case 1:
				_ = json.NewEncoder(w).Encode(map[string]any{
					"result":  "fail",
					"code":    "appNoPermission",
					"message": "应用无权限访问该接口",
					"data":    nil,
				})
				return
			case 2:
				_ = json.NewEncoder(w).Encode(map[string]any{
					"result":  "fail",
					"code":    "appNotFound",
					"message": "应用不存在或已禁用",
					"data":    nil,
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result":  "success",
				"code":    "success",
				"message": "success",
				"data":    map[string]any{"supplierPlatformOptions": []map[string]string{{"label": "1688", "value": "1688"}}},
			})
		case "/open/v1/product/shop/shop/get_shop_list":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result":  "success",
				"code":    "success",
				"message": "success",
				"data":    map[string]any{"shopList": []map[string]any{{"shopId": 1001, "platformShopName": "女装总店"}}},
			})
		case "/open/v1/order/package/fetch/search_package_list":
			if r.URL.Query().Get("simulate_err") == "1" {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"result":  "fail",
					"code":    "ipNotInWhitelist",
					"message": "IP 不在白名单中; secret=" + testAppSecret,
					"data":    nil,
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result":  "success",
				"code":    "success",
				"message": "success",
				"data":    map[string]any{"orderPackageList": []map[string]any{{"opOrderPackageId": 9001, "appPackageNo": "PKG-2026001"}}},
			})
		case "/open/v1/custom/ping":
			// Empty body POST with query string -> verifies path excludes query and empty body is ""
			require.Empty(t, string(rawBody))
			require.Equal(t, "1", r.URL.Query().Get("check"))
			_ = json.NewEncoder(w).Encode(map[string]any{"result": "success", "code": "success", "message": "success", "data": map[string]any{"pong": true}})
		default:
			w.WriteHeader(http.StatusNotFound)
			_ = json.NewEncoder(w).Encode(map[string]any{"result": "fail", "code": "routeNotFound", "message": "路由不存在", "data": nil})
		}
	}))
	defer srv.Close()

	// 1. Verify init probe with DONEBOT_MCP_VERIFY_ON_INIT=1 (including appNoPermission fallback & appNotFound failure)
	probeMode.Store(1)
	probeClient := startMCPBundleProcess(t, "miaoshou-erp-mcp.mjs", []string{
		"MIAOSHOU_APP_KEY=" + testAppKey,
		"MIAOSHOU_APP_SECRET=" + testAppSecret,
		"MIAOSHOU_BASE_URL=" + srv.URL,
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})
	probeInit := probeClient.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})
	require.Nil(t, probeInit["error"], "appNoPermission on supplier probe should fall back to package probe")

	probeMode.Store(2)
	failProbeClient := startMCPBundleProcess(t, "miaoshou-erp-mcp.mjs", []string{
		"MIAOSHOU_APP_KEY=" + testAppKey,
		"MIAOSHOU_APP_SECRET=" + testAppSecret,
		"MIAOSHOU_BASE_URL=" + srv.URL,
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})
	failInit := failProbeClient.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})
	require.NotNil(t, failInit["error"])
	require.Contains(t, failInit["error"].(map[string]any)["message"].(string), "appNotFound")

	probeMode.Store(0)
	client := startMCPBundleProcess(t, "miaoshou-erp-mcp.mjs", []string{
		"MIAOSHOU_APP_KEY=" + testAppKey,
		"MIAOSHOU_APP_SECRET=" + testAppSecret,
		"MIAOSHOU_BASE_URL=" + srv.URL,
	})

	// 2. initialize + tools/list (all 17 tools)
	initResp := client.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})
	require.Nil(t, initResp["error"])
	client.notify(t, "notifications/initialized", nil)

	listResp := client.call(t, "tools/list", nil)
	tools := listResp["result"].(map[string]any)["tools"].([]any)
	require.Len(t, tools, 17)

	// 3. miaoshou_list_shops (official lowercase code:"success" + result:"success")
	shopResp := client.call(t, "tools/call", map[string]any{
		"name":      "miaoshou_list_shops",
		"arguments": map[string]any{"platform": "shopee", "site": "MY", "pageNo": 1, "pageSize": 10},
	})
	shopRes := shopResp["result"].(map[string]any)
	require.False(t, shopRes["isError"].(bool))
	require.Contains(t, shopRes["content"].([]any)[0].(map[string]any)["text"].(string), "女装总店")

	// 4. miaoshou_list_packages
	pkgResp := client.call(t, "tools/call", map[string]any{
		"name":      "miaoshou_list_packages",
		"arguments": map[string]any{"page": 1, "pageSize": 10},
	})
	pkgRes := pkgResp["result"].(map[string]any)
	require.False(t, pkgRes["isError"].(bool))
	require.Contains(t, pkgRes["content"].([]any)[0].(map[string]any)["text"].(string), "PKG-2026001")

	// 5. miaoshou_call_api with query string + empty body -> verifies path excludes query and empty body is ""
	pingResp := client.call(t, "tools/call", map[string]any{
		"name": "miaoshou_call_api",
		"arguments": map[string]any{
			"path": "/open/v1/custom/ping?check=1",
		},
	})
	pingRes := pingResp["result"].(map[string]any)
	require.False(t, pingRes["isError"].(bool))
	require.Contains(t, pingRes["content"].([]any)[0].(map[string]any)["text"].(string), `"pong": true`)

	// 6. Error response MUST redact appSecret
	errResp := client.call(t, "tools/call", map[string]any{
		"name": "miaoshou_call_api",
		"arguments": map[string]any{
			"path": "/open/v1/order/package/fetch/search_package_list?simulate_err=1",
			"body": map[string]any{"page": 1, "pageSize": 1},
		},
	})
	errRes := errResp["result"].(map[string]any)
	require.True(t, errRes["isError"].(bool))
	errText := errRes["content"].([]any)[0].(map[string]any)["text"].(string)
	require.Contains(t, errText, "ipNotInWhitelist")
	require.NotContains(t, errText, testAppSecret)
	require.Contains(t, errText, "[REDACTED]")

	// 7. SSRF guard rejects non-/open/v1/ paths
	ssrfResp := client.call(t, "tools/call", map[string]any{
		"name":      "miaoshou_call_api",
		"arguments": map[string]any{"path": "/etc/passwd"},
	})
	require.True(t, ssrfResp["result"].(map[string]any)["isError"].(bool))

	require.Equal(t, int32(7), verifiedCalls.Load())
}
