package donebotmcpmarket

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/stretchr/testify/require"
)

func financeKBExtractToolText(t *testing.T, resp map[string]any) (string, bool) {
	t.Helper()
	require.Nil(t, resp["error"], "unexpected jsonrpc error: %v", resp["error"])
	result, ok := resp["result"].(map[string]any)
	require.True(t, ok, "missing result map: %v", resp)
	isErr, _ := result["isError"].(bool)
	content, ok := result["content"].([]any)
	require.True(t, ok && len(content) > 0, "missing tool content: %v", result)
	text, _ := content[0].(map[string]any)["text"].(string)
	return text, isErr
}

func TestFinanceKBSeedSpecsValidation(t *testing.T) {
	specs := financeKBSeedSpecs()
	require.Len(t, specs, 6)

	expected := []struct {
		slug          string
		category      string
		sortOrder     int
		thresholdLbl  string
		supportsMulti bool
		toolCount     int
	}{
		{"cn-market-quote", "finance", 300, "免 Key · 即开即用", false, 5},
		{"tushare-finance", "finance", 310, "注册即得 1 个 Token", false, 5},
		{"yuque-notes", "learning", 320, "10 秒生成 1 个 Token", false, 7},
		{"flomo-notes", "learning", 330, "5 秒复制专属 API 链接", false, 2},
		{"siyuan-notes", "learning", 340, "软件设置里复制 1 个 Token", false, 5},
		{"obsidian-vault", "learning", 350, "免 Key · 填本地笔记目录", true, 5},
	}

	db := openTestSQLiteDB(t)
	svc := New(db, true)
	ctx := context.Background()
	require.NoError(t, svc.EnsureSeedData(ctx))

	cats, err := svc.ListCategories(ctx, false)
	require.NoError(t, err)
	catBySlug := make(map[string]int64, len(cats))
	for _, c := range cats {
		catBySlug[c.Slug] = c.ID
	}

	seenSlugs := make(map[string]struct{}, len(specs))
	seenIDs := make(map[string]struct{}, len(specs))

	for i, spec := range specs {
		exp := expected[i]
		require.Equal(t, exp.slug, spec.Slug)
		require.Equal(t, exp.category, spec.CategorySlug)
		require.Equal(t, exp.sortOrder, spec.SortOrder)
		require.Equal(t, exp.thresholdLbl, spec.ThresholdLabel)
		require.Equal(t, exp.supportsMulti, spec.SupportsMulti)
		require.Len(t, spec.Tools, exp.toolCount)

		require.True(t, validUUID(spec.ID), "invalid UUID for %s", spec.Slug)
		require.True(t, validSlug(spec.Slug))
		require.True(t, validVersion(spec.Version))
		require.True(t, validSourceType(spec.SourceType))
		require.True(t, validThresholdLevel(spec.ThresholdLevel))
		require.True(t, validRuntimeType(spec.RuntimeType))
		require.True(t, validStatus(spec.Status))
		require.Equal(t, StatusPublished, spec.Status)
		require.Equal(t, RuntimeManagedBundle, spec.RuntimeType)

		_, dupSlug := seenSlugs[spec.Slug]
		require.False(t, dupSlug, "duplicate slug %s", spec.Slug)
		seenSlugs[spec.Slug] = struct{}{}
		_, dupID := seenIDs[spec.ID]
		require.False(t, dupID, "duplicate id %s", spec.ID)
		seenIDs[spec.ID] = struct{}{}

		_, err := normalizeAndValidateModes(spec.RuntimeType, spec.Modes)
		require.NoError(t, err, "modes invalid for %s", spec.Slug)
		_, err = normalizeAndValidateTools(spec.Tools)
		require.NoError(t, err, "tools invalid for %s", spec.Slug)

		bundleCode, err := readEmbeddedBundle(spec.BundleFile)
		require.NoError(t, err, "embedded bundle missing for %s", spec.Slug)
		sha, size := ComputeBundleMeta(bundleCode)
		require.NotEmpty(t, sha)
		require.Greater(t, size, int64(0))
		require.LessOrEqual(t, size, int64(MaxBundleBytes))

		// Verify full validation & seeded persistence
		catID, ok := catBySlug[spec.CategorySlug]
		require.True(t, ok, "category %s not found", spec.CategorySlug)
		_, err = svc.validateSaveItemInput(ctx, SaveItemInput{
			Slug:                spec.Slug,
			CategoryID:          catID,
			Name:                spec.Name,
			Tagline:             spec.Tagline,
			Description:         spec.Description,
			IconKey:             spec.IconKey,
			SourceType:          spec.SourceType,
			ThresholdLevel:      spec.ThresholdLevel,
			ThresholdLabel:      spec.ThresholdLabel,
			RuntimeType:         spec.RuntimeType,
			Version:             spec.Version,
			MinClientVersion:    spec.MinClientVersion,
			SupportsMulti:       spec.SupportsMulti,
			RequiresIPWhitelist: spec.RequiresIPWhitelist,
			IPWhitelistHint:     spec.IPWhitelistHint,
			ConsoleURL:          spec.ConsoleURL,
			DocsURL:             spec.DocsURL,
			SetupSteps:          spec.SetupSteps,
			Modes:               spec.Modes,
			Tools:               spec.Tools,
			Tags:                spec.Tags,
			RecommendedBotSlugs: spec.RecommendedBotSlugs,
			BundleCode:          &bundleCode,
			SortOrder:           spec.SortOrder,
			Status:              spec.Status,
		}, "")
		require.NoError(t, err, "validateSaveItemInput failed for %s", spec.Slug)

		seeded, err := svc.GetAdminItem(ctx, spec.Slug)
		require.NoError(t, err, "GetAdminItem failed for seeded %s", spec.Slug)
		require.Equal(t, spec.ID, seeded.ID)
		require.Equal(t, spec.Slug, seeded.Slug)
		require.Equal(t, StatusPublished, seeded.Status)
		require.True(t, seeded.HasBundle)
		require.Equal(t, sha, seeded.BundleSHA256)

		// Verify live Node.js bundle tools/list matches spec.Tools 1:1
		client := startMCPBundleProcess(t, spec.BundleFile, nil)
		initResp := client.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})
		require.Nil(t, initResp["error"])
		listResp := client.call(t, "tools/list", nil)
		require.Nil(t, listResp["error"])
		rawTools := listResp["result"].(map[string]any)["tools"].([]any)
		var actualNames []string
		for _, rt := range rawTools {
			actualNames = append(actualNames, rt.(map[string]any)["name"].(string))
		}
		var expectedNames []string
		for _, tool := range spec.Tools {
			expectedNames = append(expectedNames, tool.Name)
		}
		require.Equal(t, expectedNames, actualNames, "tool list mismatch for %s", spec.Slug)
	}
}

func TestCNMarketQuoteBundleLiveMock(t *testing.T) {
	var lastQuoteSecids atomic.Value
	var lastKlineQuery atomic.Value

	quoteSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/qt/ulist.np/get":
			secids := r.URL.Query().Get("secids")
			lastQuoteSecids.Store(secids)
			parts := strings.Split(secids, ",")
			diff := make([]map[string]any, 0, len(parts))
			for i, s := range parts {
				seg := strings.SplitN(s, ".", 2)
				market := 0
				code := s
				if len(seg) == 2 {
					_, _ = fmt.Sscanf(seg[0], "%d", &market)
					code = seg[1]
				}
				var pe any = 24.5
				if code == "510300" {
					pe = "-"
				}
				diff = append(diff, map[string]any{
					"f2":  100.5 + float64(i),
					"f3":  1.25,
					"f4":  1.24,
					"f5":  123456,
					"f6":  3500000000.0,
					"f7":  2.1,
					"f8":  0.68,
					"f9":  pe,
					"f10": 1.15,
					"f12": code,
					"f13": market,
					"f14": "标的-" + code,
					"f15": 102.0,
					"f16": 99.0,
					"f17": 99.5,
					"f18": 99.26,
					"f20": 1900000000000.0,
					"f21": 1850000000000.0,
					"f23": 7.8,
				})
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"rc":   0,
				"data": map[string]any{"total": len(diff), "diff": diff},
			})

		case "/api/qt/stock/kline/get":
			lastKlineQuery.Store(r.URL.RawQuery)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"rc": 0,
				"data": map[string]any{
					"code": "600519",
					"name": "贵州茅台",
					"klines": []string{
						"2026-11-21,1500.00,1520.50,1530.00,1495.00,32100,4870000000,2.33,1.37,20.50,0.25",
						"2026-11-28,1521.00,1550.00,1560.00,1518.00,38900,5980000000,2.76,1.94,29.50,0.31",
					},
				},
			})

		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer quoteSrv.Close()

	fundSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/javascript; charset=utf-8")
		switch r.URL.Path {
		case "/js/110011.js":
			_, _ = w.Write([]byte(`jsonpgz({"fundcode":"110011","name":"易方达中小盘混合","jzrq":"2026-11-27","dwjz":"4.8200","gsz":"4.8912","gszzl":"1.48","gztime":"2026-11-28 14:55"});`))
		case "/js/999999.js":
			_, _ = w.Write([]byte(`jsonpgz();`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer fundSrv.Close()

	client := startMCPBundleProcess(t, "cn-market-quote-mcp.mjs", []string{
		"MARKET_QUOTE_BASE_URL=" + quoteSrv.URL,
		"FUND_BASE_URL=" + fundSrv.URL,
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})

	// 1. initialize with VERIFY_ON_INIT=1
	initResp := client.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})
	require.Nil(t, initResp["error"])
	client.notify(t, "notifications/initialized", nil)

	// 2. market_indices default major indices
	idxText, isErr := financeKBExtractToolText(t, client.call(t, "tools/call", map[string]any{
		"name":      "market_indices",
		"arguments": map[string]any{},
	}))
	require.False(t, isErr)
	require.Contains(t, lastQuoteSecids.Load().(string), "1.000001")
	require.Contains(t, lastQuoteSecids.Load().(string), "0.399001")
	require.Contains(t, lastQuoteSecids.Load().(string), "0.399006")
	require.Contains(t, lastQuoteSecids.Load().(string), "1.000300")
	require.Contains(t, idxText, `"amount_yi": 35`)

	// 3. stock_quote auto-detection across SH (6/5), SZ (0/3/1), BJ (4/8/92)
	stockText, isErr := financeKBExtractToolText(t, client.call(t, "tools/call", map[string]any{
		"name": "stock_quote",
		"arguments": map[string]any{
			"codes": []string{"600519", "510300", "000001", "300750", "159915", "430047", "830799", "920001"},
		},
	}))
	require.False(t, isErr)
	require.Equal(t,
		"1.600519,1.510300,0.000001,0.300750,0.159915,0.430047,0.830799,0.920001",
		lastQuoteSecids.Load().(string),
	)
	var stockPayload map[string]any
	require.NoError(t, json.Unmarshal([]byte(stockText), &stockPayload))
	quotes := stockPayload["quotes"].([]any)
	require.Len(t, quotes, 8)
	// ETF 510300 had "-" for PE -> must decode safely as null
	require.Nil(t, quotes[1].(map[string]any)["pe_dynamic"])
	// Beijing stock 920001 market label
	require.Equal(t, "北交所 (BJ)", quotes[7].(map[string]any)["market"])

	// 4. stock_kline
	klineText, isErr := financeKBExtractToolText(t, client.call(t, "tools/call", map[string]any{
		"name":      "stock_kline",
		"arguments": map[string]any{"code": "600519", "period": "weekly", "limit": 2},
	}))
	require.False(t, isErr)
	require.Contains(t, lastKlineQuery.Load().(string), "secid=1.600519")
	require.Contains(t, lastKlineQuery.Load().(string), "klt=102")
	require.Contains(t, klineText, `"name": "贵州茅台"`)
	require.Contains(t, klineText, `"close": 1550`)

	// 5. fund_estimate valid + empty JSONP error handling
	fundText, isErr := financeKBExtractToolText(t, client.call(t, "tools/call", map[string]any{
		"name":      "fund_estimate",
		"arguments": map[string]any{"codes": "110011"},
	}))
	require.False(t, isErr)
	require.Contains(t, fundText, "易方达中小盘混合")
	require.Contains(t, fundText, `"estimated_net_value": 4.8912`)
	require.Contains(t, fundText, `"estimated_change_pct": 1.48`)

	fundErrText, isErr := financeKBExtractToolText(t, client.call(t, "tools/call", map[string]any{
		"name":      "fund_estimate",
		"arguments": map[string]any{"codes": "999999"},
	}))
	require.True(t, isErr)
	require.Contains(t, fundErrText, "999999")

	// 6. gold_quote
	goldText, isErr := financeKBExtractToolText(t, client.call(t, "tools/call", map[string]any{
		"name":      "gold_quote",
		"arguments": map[string]any{"scope": "all"},
	}))
	require.False(t, isErr)
	require.Contains(t, goldText, "118.AU9999")
	require.Contains(t, goldText, "122.XAU")
	require.Contains(t, goldText, "元/克")
	require.Contains(t, goldText, "美元/盎司")
}

func TestTushareFinanceBundleLiveMockAndRedaction(t *testing.T) {
	const (
		validToken   = "ts_valid_secret_token_9876543210"
		invalidToken = "ts_bad_secret_token_1122334455"
	)

	var tradeCalVerified atomic.Bool

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		require.Equal(t, http.MethodPost, r.Method)
		var req struct {
			APIName string         `json:"api_name"`
			Token   string         `json:"token"`
			Params  map[string]any `json:"params"`
			Fields  string         `json:"fields"`
		}
		require.NoError(t, json.NewDecoder(r.Body).Decode(&req))

		if req.Token != validToken {
			// Echo raw token in upstream error to verify strict redaction!
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 40101,
				"msg":  fmt.Sprintf("抱歉，您输入的TOKEN无效: %s", req.Token),
				"data": nil,
			})
			return
		}

		switch req.APIName {
		case "trade_cal":
			tradeCalVerified.Store(true)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"fields": []string{"exchange", "cal_date", "is_open"},
					"items":  [][]any{{"SSE", "20250102", 1}},
				},
			})

		case "daily":
			require.Equal(t, "600519.SH", req.Params["ts_code"])
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"fields": []string{"ts_code", "trade_date", "open", "close", "pct_chg"},
					"items": [][]any{
						{"600519.SH", "20261128", 1520.0, 1550.0, 1.97},
						{"600519.SH", "20261127", 1500.0, 1520.0, 1.33},
						{"600519.SH", "20261126", 1490.0, 1500.0, 0.67},
					},
				},
			})

		case "stock_basic":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"fields": []string{"ts_code", "symbol", "name", "industry"},
					"items": [][]any{
						{"600519.SH", "600519", "贵州茅台", "白酒"},
						{"000001.SZ", "000001", "平安银行", "银行"},
					},
				},
			})

		case "fina_indicator":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"fields": []string{"ts_code", "end_date", "roe", "grossprofit_margin", "netprofit_yoy"},
					"items":  [][]any{{"600519.SH", "20251231", 34.2, 91.8, 15.6}},
				},
			})

		case "top_list":
			require.Equal(t, "20261128", req.Params["trade_date"])
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"fields": []string{"trade_date", "ts_code", "name", "net_amount", "reason"},
					"items":  [][]any{{"20261128", "300750.SZ", "宁德时代", 520000000.0, "日涨幅偏离值达7%"}},
				},
			})

		case "daily_basic":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"fields": []string{"ts_code", "pe_ttm", "pb"},
					"items":  [][]any{{"600519.SH", 23.8, 8.1}},
				},
			})

		case "trigger_token_leak":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 40203,
				"msg":  fmt.Sprintf("权限不足 token=%s", req.Token),
				"data": nil,
			})

		default:
			_ = json.NewEncoder(w).Encode(map[string]any{"code": -1, "msg": "unknown api"})
		}
	}))
	defer srv.Close()

	// 1. Invalid token fails DONEBOT_MCP_VERIFY_ON_INIT=1 and NEVER leaks token
	badClient := startMCPBundleProcess(t, "tushare-finance-mcp.mjs", []string{
		"TUSHARE_TOKEN=" + invalidToken,
		"TUSHARE_API_URL=" + srv.URL,
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})
	badInit := badClient.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})
	require.NotNil(t, badInit["error"])
	badMsg := badInit["error"].(map[string]any)["message"].(string)
	require.Contains(t, badMsg, "40101")
	require.NotContains(t, badMsg, invalidToken)
	require.Contains(t, badMsg, "[REDACTED]")

	// 2. Valid token verifies via trade_cal
	client := startMCPBundleProcess(t, "tushare-finance-mcp.mjs", []string{
		"TUSHARE_TOKEN=" + validToken,
		"TUSHARE_API_URL=" + srv.URL,
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})
	okInit := client.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})
	require.Nil(t, okInit["error"])
	require.True(t, tradeCalVerified.Load())

	// 3. tushare_daily with limit truncation & object array conversion
	dailyText, isErr := financeKBExtractToolText(t, client.call(t, "tools/call", map[string]any{
		"name":      "tushare_daily",
		"arguments": map[string]any{"ts_code": "600519", "limit": 2},
	}))
	require.False(t, isErr)
	var dailyPayload map[string]any
	require.NoError(t, json.Unmarshal([]byte(dailyText), &dailyPayload))
	require.Equal(t, float64(3), dailyPayload["total_rows"])
	require.Equal(t, float64(2), dailyPayload["returned_rows"])
	require.True(t, dailyPayload["truncated"].(bool))
	records := dailyPayload["records"].([]any)
	require.Len(t, records, 2)
	require.Equal(t, float64(1550), records[0].(map[string]any)["close"])

	// 4. tushare_stock_basic with keyword filter
	basicText, isErr := financeKBExtractToolText(t, client.call(t, "tools/call", map[string]any{
		"name":      "tushare_stock_basic",
		"arguments": map[string]any{"keyword": "茅台"},
	}))
	require.False(t, isErr)
	require.Contains(t, basicText, "贵州茅台")
	require.NotContains(t, basicText, "平安银行")

	// 5. tushare_fina_indicator
	finaText, isErr := financeKBExtractToolText(t, client.call(t, "tools/call", map[string]any{
		"name":      "tushare_fina_indicator",
		"arguments": map[string]any{"ts_code": "600519"},
	}))
	require.False(t, isErr)
	require.Contains(t, finaText, `"roe": 34.2`)
	require.Contains(t, finaText, `"grossprofit_margin": 91.8`)

	// 6. tushare_top_list
	topText, isErr := financeKBExtractToolText(t, client.call(t, "tools/call", map[string]any{
		"name":      "tushare_top_list",
		"arguments": map[string]any{"trade_date": "2026-11-28"},
	}))
	require.False(t, isErr)
	require.Contains(t, topText, "宁德时代")

	// 7. tushare_query generic + error token redaction
	queryText, isErr := financeKBExtractToolText(t, client.call(t, "tools/call", map[string]any{
		"name":      "tushare_query",
		"arguments": map[string]any{"api_name": "daily_basic", "params": map[string]any{"ts_code": "600519.SH"}},
	}))
	require.False(t, isErr)
	require.Contains(t, queryText, `"pe_ttm": 23.8`)

	leakText, isErr := financeKBExtractToolText(t, client.call(t, "tools/call", map[string]any{
		"name":      "tushare_query",
		"arguments": map[string]any{"api_name": "trigger_token_leak"},
	}))
	require.True(t, isErr)
	require.NotContains(t, leakText, validToken)
	require.Contains(t, leakText, "[REDACTED]")
}

func TestYuqueNotesBundleLiveMockCRUD(t *testing.T) {
	const testToken = "yq_secret_token_alpha_445566"

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		require.Equal(t, "DoneBot-Yuque-MCP/1.0", r.Header.Get("User-Agent"))
		if r.Header.Get("X-Auth-Token") != testToken {
			w.WriteHeader(http.StatusUnauthorized)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status":  401,
				"message": "Invalid X-Auth-Token: " + r.Header.Get("X-Auth-Token"),
			})
			return
		}

		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v2/user":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": map[string]any{"id": 1001, "login": "alice", "name": "爱丽丝", "books_count": 3},
			})

		case r.Method == http.MethodGet && r.URL.Path == "/api/v2/users/alice/repos":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": []map[string]any{
					{"id": 2001, "slug": "notes", "namespace": "alice/notes", "name": "个人知识库", "items_count": 12},
				},
			})

		case r.Method == http.MethodGet && r.URL.Path == "/api/v2/repos/alice/notes/docs":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": []map[string]any{
					{"id": 3001, "slug": "weekly-plan", "title": "周计划", "format": "markdown"},
				},
			})

		case r.Method == http.MethodGet && r.URL.Path == "/api/v2/repos/alice/notes/docs/weekly-plan":
			require.Equal(t, "1", r.URL.Query().Get("raw"))
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": map[string]any{
					"id":     3001,
					"slug":   "weekly-plan",
					"title":  "周计划",
					"format": "markdown",
					"body":   "# 本周目标\n- 完成 MCP 集成测试",
				},
			})

		case r.Method == http.MethodGet && r.URL.Path == "/api/v2/search":
			require.Equal(t, "MCP", r.URL.Query().Get("q"))
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": []map[string]any{{"id": 3001, "title": "周计划", "summary": "完成 MCP 集成测试"}},
			})

		case r.Method == http.MethodPost && r.URL.Path == "/api/v2/repos/alice/notes/docs":
			var body map[string]any
			require.NoError(t, json.NewDecoder(r.Body).Decode(&body))
			require.Equal(t, "新建调研报告", body["title"])
			require.Equal(t, "markdown", body["format"])
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": map[string]any{"id": 3002, "slug": "research-report", "title": body["title"], "format": "markdown"},
			})

		case r.Method == http.MethodPut && r.URL.Path == "/api/v2/repos/alice/notes/docs/3002":
			var body map[string]any
			require.NoError(t, json.NewDecoder(r.Body).Decode(&body))
			require.Equal(t, "调研报告（终稿）", body["title"])
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": map[string]any{"id": 3002, "slug": "research-report", "title": body["title"], "format": "markdown"},
			})

		default:
			w.WriteHeader(http.StatusNotFound)
			_ = json.NewEncoder(w).Encode(map[string]any{"message": "not found: " + r.URL.Path})
		}
	}))
	defer srv.Close()

	// 1. Invalid token fails init and redacts token
	badTok := "yq_wrong_secret_999999"
	badClient := startMCPBundleProcess(t, "yuque-notes-mcp.mjs", []string{
		"YUQUE_TOKEN=" + badTok,
		"YUQUE_BASE_URL=" + srv.URL + "/api/v2",
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})
	badInit := badClient.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})
	require.NotNil(t, badInit["error"])
	badErrMsg := badInit["error"].(map[string]any)["message"].(string)
	require.NotContains(t, badErrMsg, badTok)
	require.Contains(t, badErrMsg, "[REDACTED]")

	// 2. Valid token CRUD flow
	client := startMCPBundleProcess(t, "yuque-notes-mcp.mjs", []string{
		"YUQUE_TOKEN=" + testToken,
		"YUQUE_BASE_URL=" + srv.URL + "/api/v2",
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})
	initResp := client.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})
	require.Nil(t, initResp["error"])

	userText, isErr := financeKBExtractToolText(t, client.call(t, "tools/call", map[string]any{"name": "yuque_get_user"}))
	require.False(t, isErr)
	require.Contains(t, userText, `"login": "alice"`)

	reposText, isErr := financeKBExtractToolText(t, client.call(t, "tools/call", map[string]any{"name": "yuque_list_repos"}))
	require.False(t, isErr)
	require.Contains(t, reposText, "alice/notes")

	docsText, isErr := financeKBExtractToolText(t, client.call(t, "tools/call", map[string]any{
		"name":      "yuque_list_docs",
		"arguments": map[string]any{"namespace": "alice/notes"},
	}))
	require.False(t, isErr)
	require.Contains(t, docsText, "weekly-plan")

	docText, isErr := financeKBExtractToolText(t, client.call(t, "tools/call", map[string]any{
		"name":      "yuque_get_doc",
		"arguments": map[string]any{"namespace": "alice/notes", "slug": "weekly-plan"},
	}))
	require.False(t, isErr)
	require.Contains(t, docText, "完成 MCP 集成测试")

	searchText, isErr := financeKBExtractToolText(t, client.call(t, "tools/call", map[string]any{
		"name":      "yuque_search_docs",
		"arguments": map[string]any{"query": "MCP"},
	}))
	require.False(t, isErr)
	require.Contains(t, searchText, "周计划")

	createText, isErr := financeKBExtractToolText(t, client.call(t, "tools/call", map[string]any{
		"name": "yuque_create_doc",
		"arguments": map[string]any{
			"namespace": "alice/notes",
			"title":     "新建调研报告",
			"body":      "# 调研正文",
		},
	}))
	require.False(t, isErr)
	require.Contains(t, createText, `"id": 3002`)

	updateText, isErr := financeKBExtractToolText(t, client.call(t, "tools/call", map[string]any{
		"name": "yuque_update_doc",
		"arguments": map[string]any{
			"namespace": "alice/notes",
			"doc_id":    "3002",
			"title":     "调研报告（终稿）",
			"body":      "# 终稿内容",
		},
	}))
	require.False(t, isErr)
	require.Contains(t, updateText, "调研报告（终稿）")
}

func TestFlomoNotesBundleValidationNoJunkOnInitAndWrite(t *testing.T) {
	var httpHits atomic.Int32
	var lastMemo atomic.Value

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		httpHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		require.Equal(t, http.MethodPost, r.Method)
		require.True(t, strings.HasPrefix(r.URL.Path, "/iwh/"))
		var body map[string]string
		require.NoError(t, json.NewDecoder(r.Body).Decode(&body))
		lastMemo.Store(body["content"])
		if strings.Contains(body["content"], "TRIGGER_ERROR") {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code":    -1,
				"message": "webhook failed for " + r.Host + r.URL.Path,
			})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"code":    0,
			"message": "已记录",
			"memo":    map[string]any{"slug": "memo_abc123", "created_at": "2026-11-29 20:00:00"},
		})
	}))
	defer srv.Close()

	// 1. Official URL passes VERIFY_ON_INIT=1 with zero HTTP traffic
	officialClient := startMCPBundleProcess(t, "flomo-notes-mcp.mjs", []string{
		"FLOMO_API_URL=https://flomoapp.com/iwh/MjE0NTY=/a1b2c3d4e5f6/",
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})
	offInit := officialClient.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})
	require.Nil(t, offInit["error"])

	// 2. SSRF / invalid URLs are strictly rejected on VERIFY_ON_INIT=1
	badCases := []struct {
		name  string
		url   string
		local bool
	}{
		{"evil domain", "https://evil.example.com/iwh/123/456/", false},
		{"evil domain even with local test flag", "https://evil.example.com/iwh/123/456/", true},
		{"http flomo domain", "http://flomoapp.com/iwh/123/456/", false},
		{"wrong path prefix", "https://flomoapp.com/api/v1/memo", false},
		{"localhost without local test flag", srv.URL + "/iwh/testuser/secrettok/", false},
	}
	for _, tc := range badCases {
		t.Run(tc.name, func(t *testing.T) {
			env := []string{
				"FLOMO_API_URL=" + tc.url,
				"DONEBOT_MCP_VERIFY_ON_INIT=1",
			}
			if tc.local {
				env = append(env, "FLOMO_ALLOW_LOCAL_TEST=1")
			}
			c := startMCPBundleProcess(t, "flomo-notes-mcp.mjs", env)
			resp := c.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})
			require.NotNil(t, resp["error"], "expected rejection for %s", tc.url)
		})
	}

	// 3. Local mock with FLOMO_ALLOW_LOCAL_TEST=1: VERIFY_ON_INIT MUST NOT send any POST!
	mockURL := srv.URL + "/iwh/testuser/super_secret_hook_7788/"
	client := startMCPBundleProcess(t, "flomo-notes-mcp.mjs", []string{
		"FLOMO_API_URL=" + mockURL,
		"FLOMO_ALLOW_LOCAL_TEST=1",
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})
	initResp := client.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})
	require.Nil(t, initResp["error"])
	require.Equal(t, int32(0), httpHits.Load(), "VERIFY_ON_INIT must never write a test memo to Flomo")

	// 4. flomo_create_memo appends normalized #tags
	memoText, isErr := financeKBExtractToolText(t, client.call(t, "tools/call", map[string]any{
		"name": "flomo_create_memo",
		"arguments": map[string]any{
			"content": "复利是世界第八大奇迹",
			"tags":    []string{"投资", "#读书/笔记", "投资"},
		},
	}))
	require.False(t, isErr)
	require.Contains(t, memoText, "memo_abc123")
	require.Equal(t, "复利是世界第八大奇迹\n\n#投资 #读书/笔记", lastMemo.Load().(string))

	// 5. flomo_save_summary formats structured card
	sumText, isErr := financeKBExtractToolText(t, client.call(t, "tools/call", map[string]any{
		"name": "flomo_save_summary",
		"arguments": map[string]any{
			"title":       "价值投资要点",
			"points":      []string{"安全边际", "能力圈原则"},
			"comment":     "坚持长期持有优质资产",
			"source_name": "年报研读",
			"source_url":  "https://example.com/report",
			"tags":        []string{"摘要", "投资"},
		},
	}))
	require.False(t, isErr)
	require.Contains(t, sumText, `"point_count": 2`)
	saved := lastMemo.Load().(string)
	require.Contains(t, saved, "【价值投资要点】")
	require.Contains(t, saved, "- 安全边际\n- 能力圈原则")
	require.Contains(t, saved, "思考：坚持长期持有优质资产")
	require.Contains(t, saved, "来源：年报研读 https://example.com/report")
	require.Contains(t, saved, "#摘要 #投资")

	// 6. Error redacts secret webhook URL
	errText, isErr := financeKBExtractToolText(t, client.call(t, "tools/call", map[string]any{
		"name":      "flomo_create_memo",
		"arguments": map[string]any{"content": "TRIGGER_ERROR"},
	}))
	require.True(t, isErr)
	require.NotContains(t, errText, "super_secret_hook_7788")
	require.Equal(t, int32(3), httpHits.Load())
}

func TestSiYuanNotesBundleLiveMockAndSQLGuard(t *testing.T) {
	const testToken = "sy_secret_kernel_token_554433"

	var sqlHits atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		require.Equal(t, http.MethodPost, r.Method)
		if r.Header.Get("Authorization") != "Token "+testToken {
			w.WriteHeader(http.StatusUnauthorized)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 401,
				"msg":  "unauthorized " + r.Header.Get("Authorization"),
				"data": nil,
			})
			return
		}

		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)

		switch r.URL.Path {
		case "/api/notebook/lsNotebooks":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"msg":  "",
				"data": map[string]any{
					"notebooks": []map[string]any{
						{"id": "20261101-nb1", "name": "工作笔记", "closed": false, "sort": 1},
						{"id": "20261101-nb2", "name": "归档", "closed": true, "sort": 2},
					},
				},
			})

		case "/api/query/sql":
			sqlHits.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"msg":  "",
				"data": []map[string]any{
					{"id": "20261129-blk1", "content": "季度复盘与 delete 关键词讨论", "hpath": "/复盘/Q4"},
				},
			})

		case "/api/export/exportMdContent":
			require.Equal(t, "20261129-doc1", body["id"])
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"msg":  "",
				"data": map[string]any{"hPath": "/复盘/Q4", "content": "# Q4 复盘\n核心结论"},
			})

		case "/api/filetree/createDocWithMd":
			require.Equal(t, "20261101-nb1", body["notebook"])
			require.Equal(t, "/周报/2026-W48", body["path"])
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"msg":  "",
				"data": "20261129-newdoc",
			})

		case "/api/block/appendBlock":
			require.Equal(t, "markdown", body["dataType"])
			require.Equal(t, "20261129-newdoc", body["parentID"])
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"msg":  "",
				"data": []map[string]any{{"doOperations": []map[string]any{{"id": "20261129-newblk"}}}},
			})

		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	// 1. Invalid token fails init and redacts token
	badTok := "sy_bad_secret_000111"
	badClient := startMCPBundleProcess(t, "siyuan-notes-mcp.mjs", []string{
		"SIYUAN_API_TOKEN=" + badTok,
		"SIYUAN_BASE_URL=" + srv.URL,
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})
	badInit := badClient.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})
	require.NotNil(t, badInit["error"])
	badMsg := badInit["error"].(map[string]any)["message"].(string)
	require.NotContains(t, badMsg, badTok)
	require.Contains(t, badMsg, "[REDACTED]")

	// 2. Valid token init + tools
	client := startMCPBundleProcess(t, "siyuan-notes-mcp.mjs", []string{
		"SIYUAN_API_TOKEN=" + testToken,
		"SIYUAN_BASE_URL=" + srv.URL,
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})
	require.Nil(t, client.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})["error"])

	nbText, isErr := financeKBExtractToolText(t, client.call(t, "tools/call", map[string]any{
		"name":      "siyuan_list_notebooks",
		"arguments": map[string]any{"include_closed": false},
	}))
	require.False(t, isErr)
	require.Contains(t, nbText, "工作笔记")
	require.NotContains(t, nbText, "归档")

	// 3. Valid SELECT containing 'delete' inside a string literal must SUCCEED
	sqlText, isErr := financeKBExtractToolText(t, client.call(t, "tools/call", map[string]any{
		"name":      "siyuan_search_sql",
		"arguments": map[string]any{"stmt": "SELECT id, content, hpath FROM blocks WHERE content LIKE '%delete%' LIMIT 10;"},
	}))
	require.False(t, isErr)
	require.Contains(t, sqlText, "20261129-blk1")
	require.Equal(t, int32(1), sqlHits.Load())

	// 4. Non-SELECT and injection SQL statements MUST be blocked locally without hitting server
	blockedQueries := []string{
		"DELETE FROM blocks",
		"UPDATE blocks SET content = 'hacked'",
		"INSERT INTO blocks(id) VALUES ('1')",
		"DROP TABLE blocks",
		"PRAGMA user_version",
		"SELECT * FROM blocks; DROP TABLE blocks",
		"/* sneaky */ DELETE FROM blocks",
		"-- comment\nUPDATE blocks SET content = 'x'",
		"WITH cte AS (SELECT 1) DELETE FROM blocks",
	}
	for _, stmt := range blockedQueries {
		errText, errFlag := financeKBExtractToolText(t, client.call(t, "tools/call", map[string]any{
			"name":      "siyuan_search_sql",
			"arguments": map[string]any{"stmt": stmt},
		}))
		require.True(t, errFlag, "expected SQL guard to reject: %s", stmt)
		require.Contains(t, errText, "安全拦截", "unexpected error for %s: %s", stmt, errText)
	}
	require.Equal(t, int32(1), sqlHits.Load(), "blocked SQL must never reach SiYuan kernel")

	// 5. Export markdown, create doc, append block
	mdText, isErr := financeKBExtractToolText(t, client.call(t, "tools/call", map[string]any{
		"name":      "siyuan_get_doc_markdown",
		"arguments": map[string]any{"id": "20261129-doc1"},
	}))
	require.False(t, isErr)
	require.Contains(t, mdText, "核心结论")

	createText, isErr := financeKBExtractToolText(t, client.call(t, "tools/call", map[string]any{
		"name": "siyuan_create_doc",
		"arguments": map[string]any{
			"notebook": "20261101-nb1",
			"path":     "周报/2026-W48",
			"markdown": "# 本周进展",
		},
	}))
	require.False(t, isErr)
	require.Contains(t, createText, "20261129-newdoc")

	appendText, isErr := financeKBExtractToolText(t, client.call(t, "tools/call", map[string]any{
		"name": "siyuan_append_block",
		"arguments": map[string]any{
			"parent_id": "20261129-newdoc",
			"markdown":  "- 补充行动项",
		},
	}))
	require.False(t, isErr)
	require.Contains(t, appendText, "20261129-newblk")
}

func TestObsidianVaultBundleRealFSAndPathSandbox(t *testing.T) {
	baseDir := t.TempDir()
	vaultDir := filepath.Join(baseDir, "vault")
	outsideDir := filepath.Join(baseDir, "outside")
	require.NoError(t, os.MkdirAll(filepath.Join(vaultDir, "Daily"), 0o755))
	require.NoError(t, os.MkdirAll(filepath.Join(vaultDir, "Projects"), 0o755))
	require.NoError(t, os.MkdirAll(filepath.Join(vaultDir, ".obsidian"), 0o755))
	require.NoError(t, os.MkdirAll(filepath.Join(vaultDir, ".git"), 0o755))
	require.NoError(t, os.MkdirAll(filepath.Join(vaultDir, ".trash"), 0o755))
	require.NoError(t, os.MkdirAll(outsideDir, 0o755))

	dailyContent := "---\ntitle: 今日复盘\ntags:\n  - journal\n  - work\n---\n今天完成了核心架构评审 #复盘\n"
	projectContent := "# Alpha 项目\n聚焦高性能检索 #研发/架构\n"
	outsideSecret := "TOP_SECRET_OUTSIDE_VAULT"

	require.NoError(t, os.WriteFile(filepath.Join(vaultDir, "Daily", "2026-11-29.md"), []byte(dailyContent), 0o600))
	require.NoError(t, os.WriteFile(filepath.Join(vaultDir, "Projects", "Alpha.md"), []byte(projectContent), 0o600))
	require.NoError(t, os.WriteFile(filepath.Join(vaultDir, ".obsidian", "hidden.md"), []byte("internal config"), 0o600))
	require.NoError(t, os.WriteFile(filepath.Join(vaultDir, ".git", "secret.md"), []byte("git internal"), 0o600))
	require.NoError(t, os.WriteFile(filepath.Join(vaultDir, ".trash", "deleted.md"), []byte("deleted note"), 0o600))
	require.NoError(t, os.WriteFile(filepath.Join(outsideDir, "secret.md"), []byte(outsideSecret), 0o600))

	// Create symlinks attempting to escape the vault
	require.NoError(t, os.Symlink(filepath.Join(outsideDir, "secret.md"), filepath.Join(vaultDir, "escape_file.md")))
	require.NoError(t, os.Symlink(outsideDir, filepath.Join(vaultDir, "escape_dir")))
	require.NoError(t, os.Symlink(filepath.Join(outsideDir, "new_pwn.md"), filepath.Join(vaultDir, "dangling_escape.md")))

	// 1. Missing vault fails VERIFY_ON_INIT=1
	badClient := startMCPBundleProcess(t, "obsidian-vault-mcp.mjs", []string{
		"OBSIDIAN_VAULT_PATH=" + filepath.Join(baseDir, "does-not-exist"),
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})
	badInit := badClient.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})
	require.NotNil(t, badInit["error"])

	// 2. Valid vault passes VERIFY_ON_INIT=1
	client := startMCPBundleProcess(t, "obsidian-vault-mcp.mjs", []string{
		"OBSIDIAN_VAULT_PATH=" + vaultDir,
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})
	require.Nil(t, client.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})["error"])

	// 3. obsidian_list_notes ignores .obsidian/.git/.trash and outside symlinks
	listText, isErr := financeKBExtractToolText(t, client.call(t, "tools/call", map[string]any{
		"name":      "obsidian_list_notes",
		"arguments": map[string]any{"sort_by": "name"},
	}))
	require.False(t, isErr)
	var listPayload map[string]any
	require.NoError(t, json.Unmarshal([]byte(listText), &listPayload))
	require.Equal(t, float64(2), listPayload["total_notes"])
	require.Contains(t, listText, "Daily/2026-11-29.md")
	require.Contains(t, listText, "Projects/Alpha.md")
	require.NotContains(t, listText, ".obsidian")
	require.NotContains(t, listText, ".git")
	require.NotContains(t, listText, ".trash")
	require.NotContains(t, listText, "escape_file")
	require.NotContains(t, listText, "escape_dir")

	// 4. obsidian_search_notes by keyword and by #tag
	searchTagText, isErr := financeKBExtractToolText(t, client.call(t, "tools/call", map[string]any{
		"name":      "obsidian_search_notes",
		"arguments": map[string]any{"tag": "#复盘"},
	}))
	require.False(t, isErr)
	require.Contains(t, searchTagText, "Daily/2026-11-29.md")
	require.NotContains(t, searchTagText, "Projects/Alpha.md")

	searchKwText, isErr := financeKBExtractToolText(t, client.call(t, "tools/call", map[string]any{
		"name":      "obsidian_search_notes",
		"arguments": map[string]any{"query": "高性能检索", "tag": "研发"},
	}))
	require.False(t, isErr)
	require.Contains(t, searchKwText, "Projects/Alpha.md")

	// 5. obsidian_read_note parses frontmatter and tags
	readText, isErr := financeKBExtractToolText(t, client.call(t, "tools/call", map[string]any{
		"name":      "obsidian_read_note",
		"arguments": map[string]any{"path": "Daily/2026-11-29.md"},
	}))
	require.False(t, isErr)
	require.Contains(t, readText, `"title": "今日复盘"`)
	require.Contains(t, readText, `"journal"`)
	require.Contains(t, readText, `"复盘"`)

	// 6. obsidian_write_note + overwrite=false guard + obsidian_append_note
	writeText, isErr := financeKBExtractToolText(t, client.call(t, "tools/call", map[string]any{
		"name": "obsidian_write_note",
		"arguments": map[string]any{
			"path":    "Inbox/NewIdea",
			"content": "# 新想法\n初始草稿",
		},
	}))
	require.False(t, isErr)
	require.Contains(t, writeText, `"path": "Inbox/NewIdea.md"`)
	require.Contains(t, writeText, `"created": true`)

	noOverwriteText, isErr := financeKBExtractToolText(t, client.call(t, "tools/call", map[string]any{
		"name": "obsidian_write_note",
		"arguments": map[string]any{
			"path":      "Inbox/NewIdea.md",
			"content":   "blocked",
			"overwrite": false,
		},
	}))
	require.True(t, isErr)
	require.Contains(t, noOverwriteText, "overwrite=false")

	appendText, isErr := financeKBExtractToolText(t, client.call(t, "tools/call", map[string]any{
		"name": "obsidian_append_note",
		"arguments": map[string]any{
			"path":    "Inbox/NewIdea.md",
			"content": "## 补充记录\n第二段内容",
		},
	}))
	require.False(t, isErr)
	require.Contains(t, appendText, `"created": false`)

	finalBytes, err := os.ReadFile(filepath.Join(vaultDir, "Inbox", "NewIdea.md"))
	require.NoError(t, err)
	require.Equal(t, "# 新想法\n初始草稿\n\n## 补充记录\n第二段内容", string(finalBytes))

	// 7. Strict Path Traversal, Protected Dir & Symlink Escape Interception
	readAttacks := []string{
		"../outside/secret.md",
		"Daily/../../outside/secret.md",
		filepath.Join(outsideDir, "secret.md"),
		".obsidian/hidden.md",
		".git/secret.md",
		".trash/deleted.md",
		"escape_file.md",
		"escape_dir/secret.md",
	}
	for _, atk := range readAttacks {
		errText, errFlag := financeKBExtractToolText(t, client.call(t, "tools/call", map[string]any{
			"name":      "obsidian_read_note",
			"arguments": map[string]any{"path": atk},
		}))
		require.True(t, errFlag, "expected read attack to be blocked: %s", atk)
		require.NotContains(t, errText, outsideSecret)
	}

	writeAttacks := []string{
		"../outside/pwn.md",
		"escape_dir/nested/pwn.md",
		"dangling_escape.md",
		".obsidian/pwn.md",
	}
	for _, atk := range writeAttacks {
		_, errFlag := financeKBExtractToolText(t, client.call(t, "tools/call", map[string]any{
			"name":      "obsidian_write_note",
			"arguments": map[string]any{"path": atk, "content": "pwned"},
		}))
		require.True(t, errFlag, "expected write attack to be blocked: %s", atk)
	}

	_, errFlag := financeKBExtractToolText(t, client.call(t, "tools/call", map[string]any{
		"name":      "obsidian_append_note",
		"arguments": map[string]any{"path": "escape_file.md", "content": "pwned"},
	}))
	require.True(t, errFlag, "expected append via escape symlink to be blocked")

	// Confirm outside directory remained untouched
	_, err = os.Stat(filepath.Join(outsideDir, "pwn.md"))
	require.True(t, os.IsNotExist(err))
	_, err = os.Stat(filepath.Join(outsideDir, "nested", "pwn.md"))
	require.True(t, os.IsNotExist(err))
	_, err = os.Stat(filepath.Join(outsideDir, "new_pwn.md"))
	require.True(t, os.IsNotExist(err))
	secretBytes, err := os.ReadFile(filepath.Join(outsideDir, "secret.md"))
	require.NoError(t, err)
	require.Equal(t, outsideSecret, string(secretBytes))
}
