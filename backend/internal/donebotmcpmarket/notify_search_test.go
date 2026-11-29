package donebotmcpmarket

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func extractToolText(t *testing.T, resp map[string]any) (text string, isErr bool) {
	t.Helper()
	require.Nil(t, resp["error"], "unexpected JSON-RPC error: %v", resp["error"])
	resMap, ok := resp["result"].(map[string]any)
	require.True(t, ok, "missing result map")
	isErr, _ = resMap["isError"].(bool)
	content, ok := resMap["content"].([]any)
	require.True(t, ok && len(content) > 0, "missing content array")
	first, ok := content[0].(map[string]any)
	require.True(t, ok, "missing first content item")
	text, _ = first["text"].(string)
	return text, isErr
}

func TestNotifySearchSeedSpecsValidity(t *testing.T) {
	specs := notifySearchSeedSpecs()
	require.Len(t, specs, 6)

	validCats := make(map[string]struct{}, len(builtinCategories))
	for _, c := range builtinCategories {
		validCats[c.Slug] = struct{}{}
	}

	expected := map[string]struct {
		category       string
		sortOrder      int
		thresholdLabel string
		supportsMulti  bool
		bundleFile     string
	}{
		"wechat-push":   {category: "life", sortOrder: 200, thresholdLabel: "10 秒微信扫码拿 Key", supportsMulti: false, bundleFile: "wechat-push-mcp.mjs"},
		"im-webhook":    {category: "office", sortOrder: 210, thresholdLabel: "10 秒复制群 Webhook", supportsMulti: true, bundleFile: "im-webhook-mcp.mjs"},
		"bocha-search":  {category: "media", sortOrder: 220, thresholdLabel: "个人注册拿 1 个 Key", supportsMulti: false, bundleFile: "bocha-search-mcp.mjs"},
		"cn-trends-hub": {category: "media", sortOrder: 230, thresholdLabel: "免 Key · 即开即用", supportsMulti: false, bundleFile: "cn-trends-hub-mcp.mjs"},
		"jina-reader":   {category: "media", sortOrder: 240, thresholdLabel: "免 Key · 可选填 Key 提速", supportsMulti: false, bundleFile: "jina-reader-mcp.mjs"},
		"tikhub-social": {category: "media", sortOrder: 250, thresholdLabel: "注册充值即用 · 0 审核", supportsMulti: false, bundleFile: "tikhub-social-mcp.mjs"},
	}

	seenIDs := map[string]struct{}{}
	seenSlugs := map[string]struct{}{}

	for _, item := range specs {
		require.True(t, validUUID(item.ID), "invalid UUID for %s", item.Slug)
		require.NotContains(t, seenIDs, item.ID)
		seenIDs[item.ID] = struct{}{}

		require.True(t, validSlug(item.Slug), "invalid slug %s", item.Slug)
		require.NotContains(t, seenSlugs, item.Slug)
		seenSlugs[item.Slug] = struct{}{}

		exp, ok := expected[item.Slug]
		require.True(t, ok, "unexpected slug %s", item.Slug)
		require.Contains(t, validCats, item.CategorySlug)
		require.Equal(t, exp.category, item.CategorySlug)
		require.Equal(t, exp.sortOrder, item.SortOrder)
		require.Equal(t, exp.thresholdLabel, item.ThresholdLabel)
		require.Equal(t, exp.supportsMulti, item.SupportsMulti)
		require.Equal(t, exp.bundleFile, item.BundleFile)

		require.True(t, validSourceType(item.SourceType))
		require.True(t, validThresholdLevel(item.ThresholdLevel))
		require.True(t, validRuntimeType(item.RuntimeType))
		require.True(t, validVersion(item.Version))
		require.True(t, validStatus(item.Status))
		require.Equal(t, StatusPublished, item.Status)
		require.NotEmpty(t, item.Name)
		require.NotEmpty(t, item.Tagline)
		require.NotEmpty(t, item.Description)
		require.NotEmpty(t, item.SetupSteps)

		modes, err := normalizeAndValidateModes(item.RuntimeType, item.Modes)
		require.NoError(t, err, "invalid modes for %s", item.Slug)
		require.NotEmpty(t, modes)

		tools, err := normalizeAndValidateTools(item.Tools)
		require.NoError(t, err, "invalid tools for %s", item.Slug)
		require.NotEmpty(t, tools)

		steps := normalizeAndValidateSetupSteps(item.SetupSteps)
		require.Len(t, steps, len(item.SetupSteps))

		code, err := readEmbeddedBundle(item.BundleFile)
		require.NoError(t, err, "missing embedded bundle %s", item.BundleFile)
		sha, size := ComputeBundleMeta(code)
		require.NotEmpty(t, sha)
		require.Greater(t, size, int64(500))
		require.LessOrEqual(t, size, int64(MaxBundleBytes))

		// Verify live Node.js bundle tools/list matches seed Tools 1-to-1
		client := startMCPBundleProcess(t, item.BundleFile, nil)
		initResp := client.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})
		require.Nil(t, initResp["error"], "default initialize failed for %s", item.Slug)
		client.notify(t, "notifications/initialized", nil)

		listResp := client.call(t, "tools/list", nil)
		require.Nil(t, listResp["error"])
		liveTools := listResp["result"].(map[string]any)["tools"].([]any)
		liveNames := make([]string, 0, len(liveTools))
		for _, lt := range liveTools {
			liveNames = append(liveNames, lt.(map[string]any)["name"].(string))
		}
		seedNames := make([]string, 0, len(item.Tools))
		for _, st := range item.Tools {
			seedNames = append(seedNames, st.Name)
		}
		require.Equal(t, seedNames, liveNames, "tool mismatch between seed and bundle for %s", item.Slug)
	}
}

func TestWechatPushManagedBundleLiveMock(t *testing.T) {
	const (
		turboKey    = "SCT12345TsecretTurboKey99"
		sc3Key      = "sctp9527tSecretSc3Key88"
		pushplusKey = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4"
	)

	var totalHits atomic.Int32
	var turboHits atomic.Int32
	var sc3Hits atomic.Int32
	var pushplusHits atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		totalHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		require.Equal(t, http.MethodPost, r.Method)
		var body map[string]any
		require.NoError(t, json.NewDecoder(r.Body).Decode(&body))

		switch r.URL.Path {
		case "/" + turboKey + ".send":
			turboHits.Add(1)
			if body["title"] == "trigger-err" {
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"code":    40001,
					"message": "invalid key " + turboKey,
				})
				return
			}
			require.NotEmpty(t, body["title"])
			require.NotEmpty(t, body["desp"])
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code":    0,
				"message": "",
				"data":    map[string]any{"pushid": "turbo-001"},
			})

		case "/send/" + sc3Key + ".send":
			sc3Hits.Add(1)
			require.NotEmpty(t, body["title"])
			require.NotEmpty(t, body["desp"])
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code":    0,
				"message": "ok",
				"data":    map[string]any{"pushid": "sc3-002"},
			})

		case "/send":
			pushplusHits.Add(1)
			require.Equal(t, pushplusKey, body["token"])
			require.Equal(t, "markdown", body["template"])
			require.Equal(t, "wechat", body["channel"])
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 200,
				"msg":  "请求成功",
				"data": "pp-receipt-003",
			})

		default:
			w.WriteHeader(http.StatusNotFound)
			_ = json.NewEncoder(w).Encode(map[string]any{"code": 404, "message": "unexpected path " + r.URL.Path})
		}
	}))
	defer srv.Close()

	// 1. DONEBOT_MCP_VERIFY_ON_INIT=1 MUST reject bad key locally & NEVER hit HTTP
	badClient := startMCPBundleProcess(t, "wechat-push-mcp.mjs", []string{
		"WECHAT_PUSH_KEY=bad",
		"WECHAT_PUSH_BASE_URL=" + srv.URL,
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})
	badInit := badClient.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})
	require.NotNil(t, badInit["error"])
	require.Equal(t, int32(0), totalHits.Load(), "init probe must NEVER send spam push")

	// 2. ServerChan Turbo auto-route + verify on init (0 HTTP calls on init!)
	turboClient := startMCPBundleProcess(t, "wechat-push-mcp.mjs", []string{
		"WECHAT_PUSH_KEY=" + turboKey,
		"WECHAT_PUSH_BASE_URL=" + srv.URL,
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})
	require.Nil(t, turboClient.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})["error"])
	require.Equal(t, int32(0), totalHits.Load(), "valid init probe must NEVER send live push")

	msgResp := turboClient.call(t, "tools/call", map[string]any{
		"name":      "wechat_send_message",
		"arguments": map[string]any{"title": "服务恢复通知", "content": "**一切正常**"},
	})
	txt, isErr := extractToolText(t, msgResp)
	require.False(t, isErr)
	require.Contains(t, txt, "serverchan_turbo")
	require.Contains(t, txt, "turbo-001")
	require.NotContains(t, txt, turboKey)

	// Error redaction check
	errResp := turboClient.call(t, "tools/call", map[string]any{
		"name":      "wechat_send_message",
		"arguments": map[string]any{"title": "trigger-err", "content": "body"},
	})
	errTxt, isErr := extractToolText(t, errResp)
	require.True(t, isErr)
	require.NotContains(t, errTxt, turboKey)
	require.Contains(t, errTxt, "[REDACTED]")

	// 3. ServerChan3 (sctp<uid>t...) auto-route + briefing formatter
	sc3Client := startMCPBundleProcess(t, "wechat-push-mcp.mjs", []string{
		"WECHAT_PUSH_KEY=" + sc3Key,
		"WECHAT_PUSH_BASE_URL=" + srv.URL,
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})
	require.Nil(t, sc3Client.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})["error"])
	briefResp := sc3Client.call(t, "tools/call", map[string]any{
		"name": "wechat_send_briefing",
		"arguments": map[string]any{
			"title":   "今日 AI 早报",
			"summary": "3 条核心动态",
			"tags":    "早报|AI",
			"items": []any{
				map[string]any{"heading": "模型发布", "detail": "性能大幅提升", "level": "info", "link": "https://example.com/1"},
				"简洁要点二",
			},
			"footer": "由 DoneBot 自动生成",
		},
	})
	bTxt, isErr := extractToolText(t, briefResp)
	require.False(t, isErr)
	require.Contains(t, bTxt, "serverchan3")
	require.Contains(t, bTxt, `"uid": "9527"`)
	require.NotContains(t, bTxt, sc3Key)

	// 4. PushPlus auto-route
	ppClient := startMCPBundleProcess(t, "wechat-push-mcp.mjs", []string{
		"WECHAT_PUSH_KEY=" + pushplusKey,
		"WECHAT_PUSH_BASE_URL=" + srv.URL,
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})
	require.Nil(t, ppClient.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})["error"])
	ppResp := ppClient.call(t, "tools/call", map[string]any{
		"name":      "wechat_send_message",
		"arguments": map[string]any{"title": "订单提醒", "content": "收到 5 笔新订单"},
	})
	ppTxt, isErr := extractToolText(t, ppResp)
	require.False(t, isErr)
	require.Contains(t, ppTxt, "pushplus")
	require.Contains(t, ppTxt, "pp-receipt-003")

	require.Equal(t, int32(2), turboHits.Load())
	require.Equal(t, int32(1), sc3Hits.Load())
	require.Equal(t, int32(1), pushplusHits.Load())
}

func TestIMWebhookManagedBundleLiveMockAndSignatures(t *testing.T) {
	const (
		wecomKey     = "wecom_key_secret_1111"
		dingToken    = "ding_tok_secret_2222"
		dingSecret   = "SEC_ding_hmac_secret_3333"
		feishuHookID = "feishu_hook_secret_4444"
		feishuSecret = "feishu_hmac_secret_5555"
	)

	var totalHits atomic.Int32
	var wecomHits atomic.Int32
	var dingHits atomic.Int32
	var feishuHits atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		totalHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		require.Equal(t, http.MethodPost, r.Method)
		rawBody, err := io.ReadAll(r.Body)
		require.NoError(t, err)
		var body map[string]any
		require.NoError(t, json.Unmarshal(rawBody, &body))

		switch {
		case r.URL.Path == "/cgi-bin/webhook/send":
			wecomHits.Add(1)
			require.Equal(t, wecomKey, r.URL.Query().Get("key"))
			msgType := body["msgtype"].(string)
			require.Contains(t, []string{"text", "markdown"}, msgType)
			_ = json.NewEncoder(w).Encode(map[string]any{"errcode": 0, "errmsg": "ok"})

		case r.URL.Path == "/robot/send":
			dingHits.Add(1)
			require.Equal(t, dingToken, r.URL.Query().Get("access_token"))
			ts := r.URL.Query().Get("timestamp")
			gotSign := r.URL.Query().Get("sign")
			require.NotEmpty(t, ts)
			require.NotEmpty(t, gotSign)
			tsMs, err := strconv.ParseInt(ts, 10, 64)
			require.NoError(t, err)
			require.InDelta(t, time.Now().UnixMilli(), tsMs, 30_000)

			// Cryptographically verify DingTalk HMAC-SHA256 signature
			mac := hmac.New(sha256.New, []byte(dingSecret))
			_, _ = mac.Write([]byte(ts + "\n" + dingSecret))
			expectedSign := base64.StdEncoding.EncodeToString(mac.Sum(nil))
			require.Equal(t, expectedSign, gotSign, "DingTalk HMAC-SHA256 sign mismatch")

			require.Equal(t, "markdown", body["msgtype"])
			atMap := body["at"].(map[string]any)
			require.Equal(t, []any{"13800138000"}, atMap["atMobiles"])
			_ = json.NewEncoder(w).Encode(map[string]any{"errcode": 0, "errmsg": "ok"})

		case r.URL.Path == "/open-apis/bot/v2/hook/"+feishuHookID:
			feishuHits.Add(1)
			ts := body["timestamp"].(string)
			gotSign := body["sign"].(string)
			require.NotEmpty(t, ts)
			require.NotEmpty(t, gotSign)
			tsSec, err := strconv.ParseInt(ts, 10, 64)
			require.NoError(t, err)
			require.InDelta(t, time.Now().Unix(), tsSec, 30)

			// Cryptographically verify Feishu HMAC-SHA256(key = timestamp + "\n" + secret, msg = "")
			mac := hmac.New(sha256.New, []byte(ts+"\n"+feishuSecret))
			_, _ = mac.Write([]byte(""))
			expectedSign := base64.StdEncoding.EncodeToString(mac.Sum(nil))
			require.Equal(t, expectedSign, gotSign, "Feishu HMAC-SHA256 sign mismatch")

			if body["msg_type"] == "text" {
				// Simulate upstream error echoing secrets to test redaction
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"code": 19021,
					"msg":  fmt.Sprintf("sign invalid for %s and %s", feishuSecret, feishuHookID),
				})
				return
			}
			require.Equal(t, "interactive", body["msg_type"])
			card := body["card"].(map[string]any)
			require.NotNil(t, card["header"])
			_ = json.NewEncoder(w).Encode(map[string]any{"code": 0, "msg": "success"})

		default:
			w.WriteHeader(http.StatusNotFound)
			_ = json.NewEncoder(w).Encode(map[string]any{"errcode": 404, "errmsg": "unexpected " + r.URL.Path})
		}
	}))
	defer srv.Close()

	// 1. SSRF whitelist & protocol rejection on init (0 HTTP requests!)
	ssrfCases := []string{
		"https://evil.example.com/robot/send?access_token=1234567890",
		"http://127.0.0.1:8080/robot/send?access_token=1234567890",
		"http://169.254.169.254/latest/meta-data/",
		"http://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=1234567890",
		"https://qyapi.weixin.qq.com/cgi-bin/webhook/send",
	}
	for _, badURL := range ssrfCases {
		c := startMCPBundleProcess(t, "im-webhook-mcp.mjs", []string{
			"IM_WEBHOOK_URL=" + badURL,
			"DONEBOT_MCP_VERIFY_ON_INIT=1",
		})
		resp := c.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})
		require.NotNil(t, resp["error"], "expected SSRF/validation failure for %s", badURL)
	}
	require.Equal(t, int32(0), totalHits.Load(), "init checks must never send HTTP messages")

	// 2. WeCom text & markdown
	wecomClient := startMCPBundleProcess(t, "im-webhook-mcp.mjs", []string{
		"IM_WEBHOOK_URL=https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=" + wecomKey,
		"IM_WEBHOOK_BASE_URL=" + srv.URL,
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})
	require.Nil(t, wecomClient.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})["error"])
	require.Equal(t, int32(0), totalHits.Load(), "valid init must not spam group")

	wTxtResp := wecomClient.call(t, "tools/call", map[string]any{
		"name":      "webhook_send_text",
		"arguments": map[string]any{"content": "发布成功", "at_mobiles": []string{"13800138000"}},
	})
	txt, isErr := extractToolText(t, wTxtResp)
	require.False(t, isErr)
	require.Contains(t, txt, `"platform": "wecom"`)

	wMdResp := wecomClient.call(t, "tools/call", map[string]any{
		"name":      "webhook_send_markdown",
		"arguments": map[string]any{"title": "每日巡检", "content": "> 服务状态：<font color=\"info\">正常</font>"},
	})
	txt, isErr = extractToolText(t, wMdResp)
	require.False(t, isErr)
	require.Contains(t, txt, `"msg_type": "markdown"`)

	// 3. DingTalk signed markdown
	dingClient := startMCPBundleProcess(t, "im-webhook-mcp.mjs", []string{
		"IM_WEBHOOK_URL=https://oapi.dingtalk.com/robot/send?access_token=" + dingToken,
		"IM_WEBHOOK_SECRET=" + dingSecret,
		"IM_WEBHOOK_BASE_URL=" + srv.URL,
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})
	require.Nil(t, dingClient.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})["error"])
	dResp := dingClient.call(t, "tools/call", map[string]any{
		"name": "webhook_send_markdown",
		"arguments": map[string]any{
			"title":      "钉钉告警",
			"content":    "### 延迟上升\n请尽快排查",
			"at_mobiles": []string{"13800138000"},
		},
	})
	txt, isErr = extractToolText(t, dResp)
	require.False(t, isErr)
	require.Contains(t, txt, `"platform": "dingtalk"`)
	require.Contains(t, txt, `"signed": true`)

	// 4. Feishu signed interactive card + secret redaction on error
	feishuClient := startMCPBundleProcess(t, "im-webhook-mcp.mjs", []string{
		"IM_WEBHOOK_URL=https://open.feishu.cn/open-apis/bot/v2/hook/" + feishuHookID,
		"IM_WEBHOOK_SECRET=" + feishuSecret,
		"IM_WEBHOOK_BASE_URL=" + srv.URL,
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})
	require.Nil(t, feishuClient.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})["error"])
	fResp := feishuClient.call(t, "tools/call", map[string]any{
		"name":      "webhook_send_markdown",
		"arguments": map[string]any{"title": "飞书战报", "content": "**今日 GMV 突破目标**"},
	})
	txt, isErr = extractToolText(t, fResp)
	require.False(t, isErr)
	require.Contains(t, txt, `"platform": "feishu"`)
	require.Contains(t, txt, `"msg_type": "interactive"`)
	require.Contains(t, txt, `"signed": true`)

	fErrResp := feishuClient.call(t, "tools/call", map[string]any{
		"name":      "webhook_send_text",
		"arguments": map[string]any{"content": "trigger error redaction"},
	})
	errTxt, isErr := extractToolText(t, fErrResp)
	require.True(t, isErr)
	require.NotContains(t, errTxt, feishuSecret)
	require.NotContains(t, errTxt, feishuHookID)
	require.Contains(t, errTxt, "[REDACTED]")

	require.Equal(t, int32(2), wecomHits.Load())
	require.Equal(t, int32(1), dingHits.Load())
	require.Equal(t, int32(2), feishuHits.Load())
}

func TestBochaSearchManagedBundleLiveMock(t *testing.T) {
	const validKey = "sk-bocha-valid-secret-key-999"
	const invalidKey = "sk-bocha-bad-secret-key-000"

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		require.Equal(t, http.MethodPost, r.Method)
		auth := r.Header.Get("Authorization")
		if auth != "Bearer "+validKey {
			w.WriteHeader(http.StatusUnauthorized)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code":    401,
				"message": "invalid api key: " + invalidKey,
			})
			return
		}
		var body map[string]any
		require.NoError(t, json.NewDecoder(r.Body).Decode(&body))

		switch r.URL.Path {
		case "/v1/web-search":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 200,
				"msg":  "success",
				"data": map[string]any{
					"webPages": map[string]any{
						"totalEstimatedMatches": 120,
						"value": []map[string]any{
							{
								"name":          "DoneBot 2026 发布说明",
								"url":           "https://donebot.cn/release",
								"siteName":      "DoneBot",
								"snippet":       "全新 MCP 市场上线",
								"summary":       "详细摘要内容",
								"datePublished": "2026-11-29T08:00:00+08:00",
							},
						},
					},
				},
			})
		case "/v1/ai-search":
			require.Equal(t, false, body["stream"])
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 200,
				"messages": []map[string]any{
					{
						"type":         "source",
						"content_type": "webpage",
						"content":      `{"value":[{"name":"杭州天气预报","url":"https://weather.example.com","snippet":"晴 18°C"}]}`,
					},
					{
						"type":         "source",
						"content_type": "weather_china",
						"content":      `{"city":"杭州","temp":"18°C","condition":"晴"}`,
					},
					{
						"type":    "answer",
						"content": "杭州今日天气晴朗，气温约 18°C。",
					},
				},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	// 1. Invalid key must fail init with 401 and redact the key
	badClient := startMCPBundleProcess(t, "bocha-search-mcp.mjs", []string{
		"BOCHA_API_KEY=" + invalidKey,
		"BOCHA_BASE_URL=" + srv.URL,
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})
	badInit := badClient.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})
	require.NotNil(t, badInit["error"])
	badMsg := badInit["error"].(map[string]any)["message"].(string)
	require.Contains(t, badMsg, "401")
	require.NotContains(t, badMsg, invalidKey)
	require.Contains(t, badMsg, "[REDACTED]")

	// 2. Valid key init + web search + ai search
	client := startMCPBundleProcess(t, "bocha-search-mcp.mjs", []string{
		"BOCHA_API_KEY=" + validKey,
		"BOCHA_BASE_URL=" + srv.URL,
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})
	require.Nil(t, client.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})["error"])

	wsResp := client.call(t, "tools/call", map[string]any{
		"name":      "bocha_web_search",
		"arguments": map[string]any{"query": "DoneBot MCP", "freshness": "oneWeek", "summary": true, "count": 5},
	})
	wsTxt, isErr := extractToolText(t, wsResp)
	require.False(t, isErr)
	require.Contains(t, wsTxt, "DoneBot 2026 发布说明")

	aiResp := client.call(t, "tools/call", map[string]any{
		"name":      "bocha_ai_search",
		"arguments": map[string]any{"query": "杭州今天天气", "count": 3},
	})
	aiTxt, isErr := extractToolText(t, aiResp)
	require.False(t, isErr)
	require.Contains(t, aiTxt, "weather_china")
	require.Contains(t, aiTxt, "杭州今日天气晴朗")
}

func TestCnTrendsHubManagedBundleLiveMock(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/zhihu":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": []map[string]any{
					{
						"detail_text": "1234 万热度",
						"target": map[string]any{
							"id":      10001,
							"type":    "question",
							"title":   "如何看待国产 AI Agent 工具生态爆发？",
							"excerpt": "讨论非常热烈",
						},
					},
				},
			})
		case "/36kr":
			w.Header().Set("Content-Type", "application/xml; charset=utf-8")
			_, _ = w.Write([]byte(`<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
  <item>
    <title><![CDATA[36氪快讯：国产开源工具链 &amp; 算力新突破]]></title>
    <link>https://36kr.com/newsflashes/999</link>
    <pubDate>Mon, 30 Nov 2026 02:00:00 +0800</pubDate>
    <description><![CDATA[<p>详细快讯正文</p>]]></description>
  </item>
</channel></rss>`))
		case "/weibo":
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte("upstream down"))
		case "/baidu":
			// Exceed TRENDS_TIMEOUT_MS=250 to verify per-source timeout isolation
			time.Sleep(600 * time.Millisecond)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":{"cards":[]}}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	client := startMCPBundleProcess(t, "cn-trends-hub-mcp.mjs", []string{
		"TRENDS_BASE_URL=" + srv.URL,
		"TRENDS_TIMEOUT_MS=250",
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})
	require.Nil(t, client.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})["error"])

	// 1. list sources
	srcResp := client.call(t, "tools/call", map[string]any{"name": "trends_list_sources", "arguments": map[string]any{}})
	srcTxt, isErr := extractToolText(t, srcResp)
	require.False(t, isErr)
	require.Contains(t, srcTxt, `"count": 8`)
	require.Contains(t, srcTxt, "zhihu")
	require.Contains(t, srcTxt, "36kr")
	require.Contains(t, srcTxt, "sspai")

	// 2. single JSON source & single RSS source
	zhResp := client.call(t, "tools/call", map[string]any{
		"name":      "trends_get_hot_list",
		"arguments": map[string]any{"source": "zhihu", "limit": 5},
	})
	zhTxt, isErr := extractToolText(t, zhResp)
	require.False(t, isErr)
	require.Contains(t, zhTxt, "AI Agent 工具生态爆发")
	require.Contains(t, zhTxt, "https://www.zhihu.com/question/10001")

	krResp := client.call(t, "tools/call", map[string]any{
		"name":      "trends_get_hot_list",
		"arguments": map[string]any{"source": "36kr", "limit": 5},
	})
	krTxt, isErr := extractToolText(t, krResp)
	require.False(t, isErr)
	require.Contains(t, krTxt, "国产开源工具链 & 算力新突破")
	require.Contains(t, krTxt, "https://36kr.com/newsflashes/999")

	// 3. cross-platform digest with 2 healthy + 1 HTTP 500 + 1 timeout -> graceful partial degradation
	digestResp := client.call(t, "tools/call", map[string]any{
		"name": "trends_daily_digest",
		"arguments": map[string]any{
			"sources":          []string{"zhihu", "36kr", "weibo", "baidu"},
			"per_source_limit": 3,
		},
	})
	digestTxt, isErr := extractToolText(t, digestResp)
	require.False(t, isErr)
	var digestObj map[string]any
	require.NoError(t, json.Unmarshal([]byte(digestTxt), &digestObj))
	require.Equal(t, float64(2), digestObj["succeeded_count"])
	require.Equal(t, float64(2), digestObj["failed_count"])
	require.Contains(t, digestObj["markdown"].(string), "知乎热榜")
	require.Contains(t, digestObj["markdown"].(string), "36氪快讯")
	require.Contains(t, digestObj["markdown"].(string), "降级跳过的数据源")
}

func TestJinaReaderManagedBundleLiveMockAndSSRF(t *testing.T) {
	const testKey = "jina_secret_token_abc123456"
	var upstreamHits atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		require.Equal(t, "Bearer "+testKey, r.Header.Get("Authorization"))

		switch {
		case strings.HasPrefix(r.URL.Path, "/r/"):
			if strings.Contains(r.URL.Path, "auth-err") {
				w.WriteHeader(http.StatusUnauthorized)
				_ = json.NewEncoder(w).Encode(map[string]any{"message": "bad key " + testKey})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 200,
				"data": map[string]any{
					"title":       "深度技术文章标题",
					"url":         "https://example.com/article",
					"description": "文章简介",
					"content":     strings.Repeat("这是一段高质量正文内容。", 80),
				},
			})

		case strings.HasPrefix(r.URL.Path, "/s/"):
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 200,
				"data": []map[string]any{
					{
						"title":       "搜索命中结果一",
						"url":         "https://example.com/hit1",
						"description": "摘要一",
						"content":     "正文详情一",
					},
				},
			})

		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	// Free mode (empty key) init must pass
	freeClient := startMCPBundleProcess(t, "jina-reader-mcp.mjs", []string{
		"JINA_BASE_URL=" + srv.URL,
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})
	require.Nil(t, freeClient.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})["error"])

	client := startMCPBundleProcess(t, "jina-reader-mcp.mjs", []string{
		"JINA_API_KEY=" + testKey,
		"JINA_BASE_URL=" + srv.URL,
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})
	require.Nil(t, client.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})["error"])

	// 1. Comprehensive SSRF guard checks — NONE may reach upstream!
	blockedURLs := []string{
		"http://localhost:8080/admin",
		"http://sub.localhost/test",
		"http://127.0.0.1/secret",
		"http://127.2.3.4:9000/",
		"http://10.0.0.1/internal",
		"http://172.16.0.1/internal",
		"http://172.31.255.254/internal",
		"http://192.168.1.1/router",
		"http://169.254.169.254/latest/meta-data/",
		"http://[::1]:8080/secret",
		"http://[::ffff:127.0.0.1]/secret",
		"http://[fd12:3456::1]/secret",
		"http://[fe80::1]/secret",
		"http://2130706433/",
		"http://metadata.google.internal/",
		"file:///etc/passwd",
		"ftp://example.com/a.txt",
		"https://user:pass@example.com/private",
	}
	for _, u := range blockedURLs {
		resp := client.call(t, "tools/call", map[string]any{
			"name":      "reader_fetch_markdown",
			"arguments": map[string]any{"url": u},
		})
		txt, isErr := extractToolText(t, resp)
		require.True(t, isErr, "SSRF URL must be rejected: %s (got: %s)", u, txt)
	}
	require.Equal(t, int32(0), upstreamHits.Load(), "blocked SSRF URLs must NEVER hit upstream")

	// 2. Public URL extraction + truncation control
	fetchResp := client.call(t, "tools/call", map[string]any{
		"name":      "reader_fetch_markdown",
		"arguments": map[string]any{"url": "https://example.com/article", "max_chars": 500},
	})
	fTxt, isErr := extractToolText(t, fetchResp)
	require.False(t, isErr)
	var fObj map[string]any
	require.NoError(t, json.Unmarshal([]byte(fTxt), &fObj))
	require.Equal(t, "深度技术文章标题", fObj["title"])
	require.Equal(t, true, fObj["truncated"])

	// 3. Search web
	searchResp := client.call(t, "tools/call", map[string]any{
		"name":      "reader_search_web",
		"arguments": map[string]any{"query": "MCP 协议", "max_results": 3},
	})
	sTxt, isErr := extractToolText(t, searchResp)
	require.False(t, isErr)
	require.Contains(t, sTxt, "搜索命中结果一")

	// 4. Secret redaction on 401
	errResp := client.call(t, "tools/call", map[string]any{
		"name":      "reader_fetch_markdown",
		"arguments": map[string]any{"url": "https://example.com/auth-err"},
	})
	eTxt, isErr := extractToolText(t, errResp)
	require.True(t, isErr)
	require.NotContains(t, eTxt, testKey)
	require.Contains(t, eTxt, "[REDACTED]")
}

func TestTikHubSocialManagedBundleLiveMock(t *testing.T) {
	const (
		validKey   = "th_live_super_secret_token_777"
		invalidKey = "th_bad_secret_token_000"
	)

	var xhsImageCalls atomic.Int32
	var xhsVideoCalls atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		require.Equal(t, http.MethodGet, r.Method, "TikHub tools must be read-only GET")
		auth := r.Header.Get("Authorization")
		if auth != "Bearer "+validKey {
			w.WriteHeader(http.StatusUnauthorized)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code":   401,
				"detail": "unauthorized token: " + invalidKey,
			})
			return
		}

		switch r.URL.Path {
		case "/api/v1/tikhub/user/get_user_info":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 200,
				"user_data": map[string]any{
					"email":            "demo@donebot.cn",
					"balance":          12.5,
					"free_credit":      0.2,
					"account_disabled": false,
				},
			})

		case "/api/v1/douyin/app/v3/fetch_one_video":
			require.Equal(t, "7350810998023949599", r.URL.Query().Get("aweme_id"))
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 200,
				"data": map[string]any{"aweme_detail": map[string]any{"desc": "抖音爆款文案", "statistics": map[string]any{"digg_count": 88888}}},
			})

		case "/api/v1/hybrid/video_data":
			require.Contains(t, r.URL.Query().Get("url"), "v.douyin.com")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 200,
				"data": map[string]any{"platform": "douyin", "desc": "短链解析成功"},
			})

		case "/api/v1/douyin/app/v3/fetch_video_comments":
			require.Equal(t, "7350810998023949599", r.URL.Query().Get("aweme_id"))
			require.Equal(t, "0", r.URL.Query().Get("cursor"))
			require.Equal(t, "10", r.URL.Query().Get("count"))
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 200,
				"data": map[string]any{"comments": []map[string]any{{"text": "这个太实用了", "digg_count": 320}}},
			})

		case "/api/v1/tiktok/app/v3/fetch_one_video":
			require.Equal(t, "7400000000000000001", r.URL.Query().Get("aweme_id"))
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 200,
				"data": map[string]any{"aweme_detail": map[string]any{"desc": "TikTok viral clip"}},
			})

		case "/api/v1/xiaohongshu/app_v2/get_image_note_detail":
			xhsImageCalls.Add(1)
			// Return 404 for video note so auto-mode verifies fallback to video endpoint
			w.WriteHeader(http.StatusNotFound)
			_ = json.NewEncoder(w).Encode(map[string]any{"code": 404, "message": "not an image note"})

		case "/api/v1/xiaohongshu/app_v2/get_video_note_detail":
			xhsVideoCalls.Add(1)
			require.Equal(t, "66112233445566778899aabb", r.URL.Query().Get("note_id"))
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 200,
				"data": map[string]any{"title": "小红书视频笔记解析成功"},
			})

		case "/api/v1/bilibili/web/fetch_one_video":
			require.Equal(t, "BV1xx411c7XD", r.URL.Query().Get("bv_id"))
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 200,
				"data": map[string]any{"title": "B站热门视频", "stat": map[string]any{"view": 990000}},
			})

		case "/api/v1/douyin/web/fetch_hot_search_list":
			if r.URL.Query().Get("leak") == "1" {
				w.WriteHeader(http.StatusBadGateway)
				_ = json.NewEncoder(w).Encode(map[string]any{"code": 502, "detail": "upstream leak " + validKey + " Bearer " + validKey})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"code": 200, "data": map[string]any{"word_list": []string{"热点1"}}})

		default:
			w.WriteHeader(http.StatusNotFound)
			_ = json.NewEncoder(w).Encode(map[string]any{"code": 404, "detail": "unknown path " + r.URL.Path})
		}
	}))
	defer srv.Close()

	// 1. Invalid key init must fail and redact key
	badClient := startMCPBundleProcess(t, "tikhub-social-mcp.mjs", []string{
		"TIKHUB_API_KEY=" + invalidKey,
		"TIKHUB_BASE_URL=" + srv.URL,
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})
	badInit := badClient.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})
	require.NotNil(t, badInit["error"])
	badMsg := badInit["error"].(map[string]any)["message"].(string)
	require.Contains(t, badMsg, "401")
	require.NotContains(t, badMsg, invalidKey)
	require.Contains(t, badMsg, "[REDACTED]")

	// 2. Valid key init + all 7 tools
	client := startMCPBundleProcess(t, "tikhub-social-mcp.mjs", []string{
		"TIKHUB_API_KEY=" + validKey,
		"TIKHUB_BASE_URL=" + srv.URL,
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})
	require.Nil(t, client.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})["error"])

	// tikhub_user_info
	txt, isErr := extractToolText(t, client.call(t, "tools/call", map[string]any{"name": "tikhub_user_info", "arguments": map[string]any{}}))
	require.False(t, isErr)
	require.Contains(t, txt, "demo@donebot.cn")

	// tikhub_douyin_video (ID + short share_url)
	txt, isErr = extractToolText(t, client.call(t, "tools/call", map[string]any{
		"name":      "tikhub_douyin_video",
		"arguments": map[string]any{"aweme_id": "https://www.douyin.com/video/7350810998023949599"},
	}))
	require.False(t, isErr)
	require.Contains(t, txt, "抖音爆款文案")

	txt, isErr = extractToolText(t, client.call(t, "tools/call", map[string]any{
		"name":      "tikhub_douyin_video",
		"arguments": map[string]any{"share_url": "复制此链接 https://v.douyin.com/iRNBho6u/ 打开抖音"},
	}))
	require.False(t, isErr)
	require.Contains(t, txt, "短链解析成功")

	// tikhub_douyin_comments
	txt, isErr = extractToolText(t, client.call(t, "tools/call", map[string]any{
		"name":      "tikhub_douyin_comments",
		"arguments": map[string]any{"aweme_id": "7350810998023949599", "cursor": 0, "count": 10},
	}))
	require.False(t, isErr)
	require.Contains(t, txt, "这个太实用了")

	// tikhub_tiktok_video
	txt, isErr = extractToolText(t, client.call(t, "tools/call", map[string]any{
		"name":      "tikhub_tiktok_video",
		"arguments": map[string]any{"aweme_id": "7400000000000000001"},
	}))
	require.False(t, isErr)
	require.Contains(t, txt, "TikTok viral clip")

	// tikhub_xhs_note (auto fallback image -> video)
	txt, isErr = extractToolText(t, client.call(t, "tools/call", map[string]any{
		"name":      "tikhub_xhs_note",
		"arguments": map[string]any{"note_id": "https://www.xiaohongshu.com/explore/66112233445566778899aabb"},
	}))
	require.False(t, isErr)
	require.Contains(t, txt, "小红书视频笔记解析成功")
	require.Equal(t, int32(1), xhsImageCalls.Load())
	require.Equal(t, int32(1), xhsVideoCalls.Load())

	// tikhub_bilibili_video
	txt, isErr = extractToolText(t, client.call(t, "tools/call", map[string]any{
		"name":      "tikhub_bilibili_video",
		"arguments": map[string]any{"bv_id": "https://www.bilibili.com/video/BV1xx411c7XD/?spm_id_from=333"},
	}))
	require.False(t, isErr)
	require.Contains(t, txt, "B站热门视频")

	// tikhub_call_api valid + path guard + secret redaction
	txt, isErr = extractToolText(t, client.call(t, "tools/call", map[string]any{
		"name":      "tikhub_call_api",
		"arguments": map[string]any{"path": "/api/v1/douyin/web/fetch_hot_search_list"},
	}))
	require.False(t, isErr)
	require.Contains(t, txt, "热点1")

	_, isErr = extractToolText(t, client.call(t, "tools/call", map[string]any{
		"name":      "tikhub_call_api",
		"arguments": map[string]any{"path": "/etc/passwd"},
	}))
	require.True(t, isErr)

	errTxt, isErr := extractToolText(t, client.call(t, "tools/call", map[string]any{
		"name":      "tikhub_call_api",
		"arguments": map[string]any{"path": "/api/v1/douyin/web/fetch_hot_search_list", "query": map[string]any{"leak": "1"}},
	}))
	require.True(t, isErr)
	require.NotContains(t, errTxt, validKey)
	require.Contains(t, errTxt, "[REDACTED]")
}
