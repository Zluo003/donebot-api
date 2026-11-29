package donebotmcpmarket

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"github.com/stretchr/testify/require"
)

func parseToolJSONText(t *testing.T, resp map[string]any) map[string]any {
	t.Helper()
	require.Nil(t, resp["error"], "unexpected jsonrpc error: %v", resp["error"])
	res, ok := resp["result"].(map[string]any)
	require.True(t, ok, "result should be object")
	require.False(t, res["isError"].(bool), "tool returned error: %v", res["content"])
	content := res["content"].([]any)
	require.NotEmpty(t, content)
	text := content[0].(map[string]any)["text"].(string)
	var out map[string]any
	require.NoError(t, json.Unmarshal([]byte(text), &out), "raw tool text: %s", text)
	return out
}

func TestTravelLifeSeedSpecsValidation(t *testing.T) {
	specs := travelLifeSeedSpecs()
	require.Len(t, specs, 6)

	db := openTestSQLiteDB(t)
	svc := New(db, true)
	ctx := context.Background()
	require.NoError(t, svc.EnsureSeedData(ctx))

	cats, err := svc.ListCategories(ctx, true)
	require.NoError(t, err)
	catIDBySlug := make(map[string]int64, len(cats))
	for _, c := range cats {
		catIDBySlug[c.Slug] = c.ID
	}

	expectedSlugs := []string{
		"fliggy-flyai",
		"rollinggo-travel",
		"kuaidi100",
		"train-12306",
		"how-to-cook",
		"cn-calendar-fx",
	}
	expectedSorts := []int{100, 110, 120, 130, 140, 150}

	seenIDs := make(map[string]struct{}, len(specs))
	for i, spec := range specs {
		require.Equal(t, expectedSlugs[i], spec.Slug)
		require.Equal(t, expectedSorts[i], spec.SortOrder)
		require.True(t, validUUID(spec.ID), "invalid uuid for %s", spec.Slug)
		_, dupID := seenIDs[spec.ID]
		require.False(t, dupID, "duplicate id for %s", spec.Slug)
		seenIDs[spec.ID] = struct{}{}

		catID, ok := catIDBySlug[spec.CategorySlug]
		require.True(t, ok, "unknown category %q for %s", spec.CategorySlug, spec.Slug)
		require.Equal(t, ThresholdL1Free, spec.ThresholdLevel)
		require.Equal(t, StatusPublished, spec.Status)
		require.NotEmpty(t, spec.Tools)
		for _, tool := range spec.Tools {
			require.Equal(t, RiskL0Read, tool.RiskLevel, "expected L0_READ tool %s in %s", tool.Name, spec.Slug)
		}

		var bundlePtr *string
		if spec.BundleFile != "" {
			code, err := readEmbeddedBundle(spec.BundleFile)
			require.NoError(t, err, "missing embedded bundle %s", spec.BundleFile)
			require.NotEmpty(t, code)
			require.LessOrEqual(t, len([]byte(code)), MaxBundleBytes)
			sha, size := ComputeBundleMeta(code)
			require.Len(t, sha, 64)
			require.Greater(t, size, int64(0))
			bundlePtr = &code

			// All three managed bundles in this group are key-free with empty fields slice
			require.Equal(t, "免 Key · 即开即用", spec.ThresholdLabel)
			require.Len(t, spec.Modes, 1)
			require.Empty(t, spec.Modes[0].Fields)
		} else {
			require.Equal(t, RuntimeRemoteHTTP, spec.RuntimeType)
			require.NotEmpty(t, spec.Modes)
			for _, m := range spec.Modes {
				require.Equal(t, RuntimeRemoteHTTP, m.RuntimeType)
				require.NotNil(t, m.RemoteConfig)
				require.Equal(t, "http", m.RemoteConfig.Transport)
				require.NotEmpty(t, m.RemoteConfig.URLTemplate)
				require.NotEmpty(t, m.Fields)
			}
		}

		in := SaveItemInput{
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
			BundleCode:          bundlePtr,
			SortOrder:           spec.SortOrder,
			Status:              spec.Status,
		}

		validated, err := svc.validateSaveItemInput(ctx, in, "")
		require.NoError(t, err, "validateSaveItemInput failed for %s", spec.Slug)
		require.Equal(t, spec.Slug, validated.slug)

		seeded, err := svc.GetAdminItem(ctx, spec.Slug)
		require.NoError(t, err, "GetAdminItem failed for seeded %s", spec.Slug)
		require.Equal(t, spec.ID, seeded.ID)
		require.Equal(t, spec.Slug, seeded.Slug)
		require.Equal(t, StatusPublished, seeded.Status)
		require.Equal(t, RiskL0Read, seeded.MaxRiskLevel)
		require.False(t, seeded.HasHighRiskTools)
	}

	// Verify exact remote_http configuration details
	fliggy, err := svc.GetPublishedItemBySlug(ctx, "fliggy-flyai")
	require.NoError(t, err)
	require.Equal(t, "https://flyai.open.fliggy.com/mcp", fliggy.Modes[0].RemoteConfig.URLTemplate)
	require.Equal(t, "Bearer {{FLIGGY_API_KEY}}", fliggy.Modes[0].RemoteConfig.HeadersTemplate["Authorization"])

	rollinggo, err := svc.GetPublishedItemBySlug(ctx, "rollinggo-travel")
	require.NoError(t, err)
	require.Len(t, rollinggo.Modes, 2)
	require.Equal(t, "https://mcp.rollinggo.cn/mcp", rollinggo.Modes[0].RemoteConfig.URLTemplate)
	require.Equal(t, "Bearer {{ROLLINGGO_API_KEY}}", rollinggo.Modes[0].RemoteConfig.HeadersTemplate["Authorization"])
	require.Equal(t, "https://mcp.rollinggo.cn/mcp/flight", rollinggo.Modes[1].RemoteConfig.URLTemplate)

	kuaidi, err := svc.GetPublishedItemBySlug(ctx, "kuaidi100")
	require.NoError(t, err)
	require.Equal(t, "https://api.kuaidi100.com/mcp/streamable?key={{KUAIDI100_KEY}}", kuaidi.Modes[0].RemoteConfig.URLTemplate)
	require.Len(t, kuaidi.Tools, 5)

	// Verify 1:1 tool name parity between seed metadata and runtime tools/list for every managed bundle
	for _, spec := range specs {
		if spec.BundleFile == "" {
			continue
		}
		client := startMCPBundleProcess(t, spec.BundleFile, []string{"DONEBOT_MCP_VERIFY_ON_INIT=1"})
		initResp := client.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})
		require.Nil(t, initResp["error"], "init failed for %s", spec.BundleFile)
		listResp := client.call(t, "tools/list", nil)
		runtimeTools := listResp["result"].(map[string]any)["tools"].([]any)
		runtimeNames := make([]string, 0, len(runtimeTools))
		for _, rt := range runtimeTools {
			runtimeNames = append(runtimeNames, rt.(map[string]any)["name"].(string))
		}
		seedNames := make([]string, 0, len(spec.Tools))
		for _, st := range spec.Tools {
			seedNames = append(seedNames, st.Name)
		}
		require.Equal(t, seedNames, runtimeNames, "seed tools must match runtime tools/list 1:1 for %s", spec.Slug)
	}
}

func TestTrain12306ManagedBundleLiveMock(t *testing.T) {
	var initHits atomic.Int32
	var queryRedirectHits atomic.Int32
	var queryGHits atomic.Int32
	var stopsHits atomic.Int32

	// Build a realistic 12306 leftTicket pipe-delimited string matching live kyfw.12306.cn format
	makeRow := func(trainNo, code, fromCode, toCode, depart, arrive, duration, ze, zy, swz, wz, ypInfo string) string {
		parts := make([]string, 58)
		parts[0] = "mockSecretStr"
		parts[1] = "预订"
		parts[2] = trainNo
		parts[3] = code
		parts[4] = fromCode
		parts[5] = toCode
		parts[6] = fromCode
		parts[7] = toCode
		parts[8] = depart
		parts[9] = arrive
		parts[10] = duration
		parts[11] = "Y"
		parts[13] = "20261201"
		parts[26] = wz
		parts[30] = ze
		parts[31] = zy
		parts[32] = swz
		parts[37] = "1"
		parts[39] = ypInfo
		out := ""
		for i, v := range parts {
			if i > 0 {
				out += "|"
			}
			out += v
		}
		return out
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/otn/resources/js/framework/station_name.js":
			w.Header().Set("Content-Type", "application/javascript;charset=UTF-8")
			_, _ = w.Write([]byte("var station_names ='@bjn|北京南|VNP|beijingnan|bjn|3|0357|北京|||@shhq|上海虹桥|AOH|shanghaihongqiao|shhq|4|0713|上海|||@hzx|杭州西|HXU|hangzhouxi|hzx|5|0571|杭州|||';"))

		case "/otn/leftTicket/init":
			initHits.Add(1)
			http.SetCookie(w, &http.Cookie{Name: "JSESSIONID", Value: "SECRET_SESSION_TOKEN_999", Path: "/"})
			w.Header().Set("Content-Type", "text/html;charset=UTF-8")
			// Intentionally omit CLeftTicketUrl on first init to test runtime c_url redirect handling
			_, _ = w.Write([]byte("<html><body>12306 init ok</body></html>"))

		case "/otn/leftTicket/query":
			queryRedirectHits.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"c_url":  "leftTicket/queryG",
				"c_name": "CLeftTicketUrl",
				"status": false,
			})

		case "/otn/leftTicket/queryG":
			queryGHits.Add(1)
			require.Contains(t, r.Header.Get("Cookie"), "JSESSIONID=SECRET_SESSION_TOKEN_999")
			require.Equal(t, "2026-12-01", r.URL.Query().Get("leftTicketDTO.train_date"))
			require.Equal(t, "VNP", r.URL.Query().Get("leftTicketDTO.from_station"))
			require.Equal(t, "AOH", r.URL.Query().Get("leftTicketDTO.to_station"))
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status": true,
				"data": map[string]any{
					"map": map[string]string{
						"VNP": "北京南",
						"AOH": "上海虹桥",
					},
					"result": []string{
						makeRow("240000G54700", "G547", "VNP", "AOH", "06:18", "12:11", "05:53", "有", "有", "20", "无", "9199500020M092900021O055300021O055303000"),
						makeRow("240000D32100", "D321", "VNP", "AOH", "20:00", "08:30", "12:30", "无", "无", "", "无", "O031000000"),
					},
				},
			})

		case "/search/v1/train/search":
			require.Equal(t, "G547", r.URL.Query().Get("keyword"))
			require.Equal(t, "20261201", r.URL.Query().Get("date"))
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": []map[string]string{
					{
						"date":               "20261201",
						"from_station":       "北京南",
						"to_station":         "上海虹桥",
						"station_train_code": "G547",
						"train_no":           "240000G54700",
					},
				},
			})

		case "/otn/czxx/queryByTrainNo":
			stopsHits.Add(1)
			require.Equal(t, "240000G54700", r.URL.Query().Get("train_no"))
			require.Equal(t, "VNP", r.URL.Query().Get("from_station_telecode"))
			require.Equal(t, "AOH", r.URL.Query().Get("to_station_telecode"))
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status": true,
				"data": map[string]any{
					"data": []map[string]any{
						{"station_no": "01", "station_name": "北京南", "start_station_name": "北京南", "end_station_name": "上海虹桥", "station_train_code": "G547", "train_class_name": "高速", "arrive_time": "----", "start_time": "06:18", "stopover_time": "----"},
						{"station_no": "02", "station_name": "济南西", "arrive_time": "07:59", "start_time": "08:01", "stopover_time": "2分钟"},
						{"station_no": "03", "station_name": "上海虹桥", "arrive_time": "12:11", "start_time": "----", "stopover_time": "----"},
					},
				},
			})

		default:
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte("not found"))
		}
	}))
	defer srv.Close()

	// 1. Verify lightweight init fails on bad URL
	badInitClient := startMCPBundleProcess(t, "train-12306-mcp.mjs", []string{
		"TRAIN_12306_BASE_URL=ftp://invalid-scheme",
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})
	badInitResp := badInitClient.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})
	require.NotNil(t, badInitResp["error"])

	// 2. Verify lightweight init succeeds without blocking network requests
	client := startMCPBundleProcess(t, "train-12306-mcp.mjs", []string{
		"TRAIN_12306_BASE_URL=" + srv.URL,
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})
	initResp := client.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})
	require.Nil(t, initResp["error"])
	require.Equal(t, int32(0), initHits.Load(), "init verification must be lightweight offline without blocking 12306")
	client.notify(t, "notifications/initialized", nil)

	pingResp := client.call(t, "ping", nil)
	require.Nil(t, pingResp["error"])

	// 3. tools/list parity with seed spec
	listResp := client.call(t, "tools/list", nil)
	tools := listResp["result"].(map[string]any)["tools"].([]any)
	require.Len(t, tools, 3)

	// 4. train_search_stations
	stData := parseToolJSONText(t, client.call(t, "tools/call", map[string]any{
		"name":      "train_search_stations",
		"arguments": map[string]any{"query": "杭州西"},
	}))
	require.Equal(t, "12306_live", stData["source"])
	stList := stData["stations"].([]any)
	require.NotEmpty(t, stList)
	require.Equal(t, "HXU", stList[0].(map[string]any)["code"])

	// 5. train_query_tickets (including dynamic c_url redirect, cookie jar, price parsing, and filters)
	tkData := parseToolJSONText(t, client.call(t, "tools/call", map[string]any{
		"name": "train_query_tickets",
		"arguments": map[string]any{
			"from_station":   "北京南",
			"to_station":     "上海虹桥",
			"train_date":     "2026-12-01",
			"train_types":    []string{"G"},
			"only_available": true,
		},
	}))
	require.Equal(t, float64(2), tkData["total_trains"])
	require.Equal(t, float64(1), tkData["matched_trains"])
	trains := tkData["trains"].([]any)
	require.Len(t, trains, 1)
	g547 := trains[0].(map[string]any)
	require.Equal(t, "G547", g547["train_code"])
	require.Equal(t, "240000G54700", g547["train_no"])
	require.Equal(t, "05:53", g547["duration"])
	prices := g547["price_hints"].(map[string]any)
	require.Equal(t, "¥553", prices["二等座"])
	require.Equal(t, "¥929", prices["一等座"])
	require.Equal(t, "¥1995", prices["商务座"])
	require.Equal(t, int32(1), initHits.Load())
	require.Equal(t, int32(1), queryRedirectHits.Load())
	require.Equal(t, int32(1), queryGHits.Load())

	// 6. train_query_stops via train_code auto-lookup (no train_no needed!)
	stopsData := parseToolJSONText(t, client.call(t, "tools/call", map[string]any{
		"name": "train_query_stops",
		"arguments": map[string]any{
			"train_code":  "G547",
			"depart_date": "2026-12-01",
		},
	}))
	require.Equal(t, "G547", stopsData["train_code"])
	require.Equal(t, float64(3), stopsData["stop_count"])
	stops := stopsData["stops"].([]any)
	require.Equal(t, "济南西", stops[1].(map[string]any)["station_name"])
	require.Equal(t, int32(1), stopsHits.Load())
}

func TestHowToCookManagedBundleStdio(t *testing.T) {
	client := startMCPBundleProcess(t, "how-to-cook-mcp.mjs", []string{
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})

	// 1. initialize + ping + tools/list
	initResp := client.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})
	require.Nil(t, initResp["error"])
	client.notify(t, "notifications/initialized", nil)
	require.Nil(t, client.call(t, "ping", nil)["error"])

	listResp := client.call(t, "tools/list", nil)
	tools := listResp["result"].(map[string]any)["tools"].([]any)
	require.Len(t, tools, 4)

	// 2. cook_search_recipes: verify 50+ curated dishes & filtering
	searchAll := parseToolJSONText(t, client.call(t, "tools/call", map[string]any{
		"name":      "cook_search_recipes",
		"arguments": map[string]any{"limit": 60},
	}))
	require.GreaterOrEqual(t, int(searchAll["total_recipes_in_library"].(float64)), 50)

	vegQuick := parseToolJSONText(t, client.call(t, "tools/call", map[string]any{
		"name": "cook_search_recipes",
		"arguments": map[string]any{
			"category":         "素菜",
			"max_time_minutes": 15,
			"avoid":            []string{"不吃辣"},
		},
	}))
	require.Greater(t, int(vegQuick["matched_count"].(float64)), 0)
	for _, raw := range vegQuick["recipes"].([]any) {
		rec := raw.(map[string]any)
		require.Equal(t, "素菜", rec["category"])
		require.LessOrEqual(t, rec["time_minutes"].(float64), float64(15))
	}

	// 3. cook_match_ingredients with synonym ("西红柿" -> "番茄")
	matchData := parseToolJSONText(t, client.call(t, "tools/call", map[string]any{
		"name": "cook_match_ingredients",
		"arguments": map[string]any{
			"ingredients": []string{"西红柿", "鸡蛋", "土豆"},
			"limit":       5,
		},
	}))
	recs := matchData["recommendations"].([]any)
	require.NotEmpty(t, recs)
	foundTomatoEgg := false
	for _, raw := range recs {
		rec := raw.(map[string]any)
		if rec["id"] == "tomato-scrambled-eggs" {
			foundTomatoEgg = true
			require.True(t, rec["ready_to_cook"].(bool))
			require.Equal(t, "100%", rec["match_rate"])
		}
	}
	require.True(t, foundTomatoEgg, "expected 番茄炒蛋 to match 西红柿+鸡蛋")

	// 4. cook_get_recipe with alias + servings scaling (2 -> 4)
	detail := parseToolJSONText(t, client.call(t, "tools/call", map[string]any{
		"name": "cook_get_recipe",
		"arguments": map[string]any{
			"recipe":   "西红柿炒鸡蛋",
			"servings": 4,
		},
	}))
	require.Equal(t, "番茄炒蛋", detail["name"])
	require.Equal(t, float64(4), detail["servings"])
	ings := detail["ingredients"].([]any)
	require.Equal(t, float64(4), ings[0].(map[string]any)["amount"]) // 2 tomatoes * 2
	require.Equal(t, float64(6), ings[1].(map[string]any)["amount"]) // 3 eggs * 2
	require.NotEmpty(t, detail["steps"])

	// 5. cook_plan_weekly_menu with dietary restrictions & shopping list
	plan := parseToolJSONText(t, client.call(t, "tools/call", map[string]any{
		"name": "cook_plan_weekly_menu",
		"arguments": map[string]any{
			"people":            3,
			"days":              7,
			"budget":            "均衡",
			"dishes_per_day":    3,
			"include_breakfast": true,
			"avoid":             []string{"不吃辣", "海鲜"},
		},
	}))
	daily := plan["daily_menu"].([]any)
	require.Len(t, daily, 7)
	firstDay := daily[0].(map[string]any)
	require.Len(t, firstDay["dishes"].([]any), 3)
	require.NotNil(t, firstDay["breakfast"])
	shopping := plan["shopping_list"].(map[string]any)
	require.NotEmpty(t, shopping["蔬菜"])
	require.Nil(t, shopping["海鲜"], "seafood must be excluded from shopping list when avoided")
}

func TestCnCalendarFxManagedBundleLiveMock(t *testing.T) {
	var erApiHits atomic.Int32
	var frankfurterHits atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/v6/latest/USD":
			erApiHits.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result":               "success",
				"time_last_update_utc": "Sun, 29 Nov 2026 00:00:00 +0000",
				"base_code":            "USD",
				"rates": map[string]float64{
					"USD": 1,
					"CNY": 7.12,
					"EUR": 0.92,
					"JPY": 155.5,
					"HKD": 7.78,
					"GBP": 0.78,
					"SGD": 1.32,
					"THB": 34.5,
					"VND": 25300,
					"MYR": 4.42,
					"RUB": 98.5,
				},
			})

		case r.URL.Path == "/v6/latest/EUR":
			// Simulate primary source outage to verify dual-source fallback to Frankfurter!
			erApiHits.Add(1)
			w.WriteHeader(http.StatusBadGateway)
			_, _ = w.Write([]byte(`{"result":"error","error-type":"upstream_down"}`))

		case r.URL.Path == "/latest" && r.URL.Query().Get("from") == "EUR":
			frankfurterHits.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"amount": 1.0,
				"base":   "EUR",
				"date":   "2026-11-27",
				"rates": map[string]float64{
					"CNY": 7.75,
					"USD": 1.09,
				},
			})

		default:
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":"not found"}`))
		}
	}))
	defer srv.Close()

	// 1. Verify init validation rejects bad FX_BASE_URL
	badClient := startMCPBundleProcess(t, "cn-calendar-fx-mcp.mjs", []string{
		"FX_BASE_URL=not-a-url",
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})
	require.NotNil(t, badClient.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})["error"])

	// 2. Start valid client
	client := startMCPBundleProcess(t, "cn-calendar-fx-mcp.mjs", []string{
		"FX_BASE_URL=" + srv.URL,
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})
	initResp := client.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})
	require.Nil(t, initResp["error"])
	client.notify(t, "notifications/initialized", nil)
	require.Nil(t, client.call(t, "ping", nil)["error"])

	listResp := client.call(t, "tools/list", nil)
	tools := listResp["result"].(map[string]any)["tools"].([]any)
	require.Len(t, tools, 4)

	// 3. cn_date_info: leap month, Spring Festival, makeup workday, solar term, 2027 Chuxi/CNY
	leapDay := parseToolJSONText(t, client.call(t, "tools/call", map[string]any{
		"name":      "cn_date_info",
		"arguments": map[string]any{"date": "2025-07-25"},
	}))
	leapLunar := leapDay["lunar"].(map[string]any)
	require.True(t, leapLunar["is_leap"].(bool))
	require.Equal(t, "闰六月", leapLunar["month_text"])
	require.Equal(t, "初一", leapLunar["day_text"])
	require.Equal(t, "蛇", leapLunar["zodiac"])

	cny2026 := parseToolJSONText(t, client.call(t, "tools/call", map[string]any{
		"name":      "cn_date_info",
		"arguments": map[string]any{"date": "2026-02-17"},
	}))
	require.Equal(t, "法定节假日", cny2026["day_type"])
	require.Equal(t, "春节", cny2026["holiday_name"])
	require.True(t, cny2026["is_off_day"].(bool))
	require.Equal(t, "马", cny2026["lunar"].(map[string]any)["zodiac"])
	require.Contains(t, cny2026["festivals"], "春节")

	makeup2026 := parseToolJSONText(t, client.call(t, "tools/call", map[string]any{
		"name":      "cn_date_info",
		"arguments": map[string]any{"date": "2026-02-14"},
	}))
	require.Equal(t, "调休补班", makeup2026["day_type"])
	require.True(t, makeup2026["is_workday"].(bool))

	qingming2026 := parseToolJSONText(t, client.call(t, "tools/call", map[string]any{
		"name":      "cn_date_info",
		"arguments": map[string]any{"date": "2026-04-05"},
	}))
	require.Equal(t, "清明", qingming2026["solar_term"])
	require.Equal(t, "法定节假日", qingming2026["day_type"])

	chuxi2027 := parseToolJSONText(t, client.call(t, "tools/call", map[string]any{
		"name":      "cn_date_info",
		"arguments": map[string]any{"date": "2027-02-05"},
	}))
	require.Equal(t, "法定节假日", chuxi2027["day_type"])
	require.Contains(t, chuxi2027["festivals"], "除夕")

	cny2027 := parseToolJSONText(t, client.call(t, "tools/call", map[string]any{
		"name":      "cn_date_info",
		"arguments": map[string]any{"date": "2027-02-06"},
	}))
	require.Equal(t, "羊", cny2027["lunar"].(map[string]any)["zodiac"])
	require.Contains(t, cny2027["festivals"], "春节")

	// 4. cn_year_holidays for 2025, 2026, 2027
	for _, year := range []int{2025, 2026, 2027} {
		yh := parseToolJSONText(t, client.call(t, "tools/call", map[string]any{
			"name":      "cn_year_holidays",
			"arguments": map[string]any{"year": year},
		}))
		require.True(t, yh["official"].(bool), fmt.Sprintf("year %d should have official data", year))
		require.NotEmpty(t, yh["holidays"])
	}

	// 5. cn_countdown: 2026-09-20 (makeup Sunday) -> 2026-09-25 (Mid-Autumn) = 5 days, ALL 5 are workdays!
	cd := parseToolJSONText(t, client.call(t, "tools/call", map[string]any{
		"name":      "cn_countdown",
		"arguments": map[string]any{"from_date": "2026-09-20"},
	}))
	require.Equal(t, "2026-09-25", cd["target_date"])
	require.Equal(t, float64(5), cd["days_remaining"])
	require.Equal(t, float64(5), cd["workdays_remaining"])

	// 6. fx_convert: primary source + Chinese currency aliases + cache hit
	fx1 := parseToolJSONText(t, client.call(t, "tools/call", map[string]any{
		"name": "fx_convert",
		"arguments": map[string]any{
			"from":   "美元",
			"to":     []string{"人民币", "JPY", "THB", "VND", "MYR", "RUB"},
			"amount": 100,
		},
	}))
	require.Equal(t, "USD", fx1["from"])
	require.False(t, fx1["cached"].(bool))
	convs := fx1["conversions"].([]any)
	require.Len(t, convs, 6)
	require.Equal(t, "CNY", convs[0].(map[string]any)["to"])
	require.InDelta(t, 712.0, convs[0].(map[string]any)["converted_amount"].(float64), 0.01)

	// Second USD call must hit cache (no extra HTTP call)
	fx2 := parseToolJSONText(t, client.call(t, "tools/call", map[string]any{
		"name":      "fx_convert",
		"arguments": map[string]any{"from": "USD", "to": "HKD", "amount": 10},
	}))
	require.True(t, fx2["cached"].(bool))
	require.Equal(t, int32(1), erApiHits.Load())

	// 7. fx_convert dual-source failover (EUR primary 502 -> Frankfurter fallback succeeds)
	fxFallback := parseToolJSONText(t, client.call(t, "tools/call", map[string]any{
		"name":      "fx_convert",
		"arguments": map[string]any{"from": "EUR", "to": "CNY", "amount": 50},
	}))
	require.Equal(t, "custom-frankfurter", fxFallback["provider"])
	fbConvs := fxFallback["conversions"].([]any)
	require.InDelta(t, 387.5, fbConvs[0].(map[string]any)["converted_amount"].(float64), 0.01)
	require.Equal(t, int32(1), frankfurterHits.Load())
}
