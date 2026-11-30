package donebotmcpmarket

import (
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func TestCreativeStudioSeedMetadata(t *testing.T) {
	db := openTestSQLiteDB(t)
	svc := New(db, true)
	ctx := context.Background()
	require.NoError(t, svc.EnsureSeedData(ctx))

	for _, tc := range []struct {
		slug      string
		source    string
		threshold string
		minTools  int
	}{
		{"dreamina-canvas", SourceDoneBot, ThresholdL2OAuth, 20},
		{"libtv-studio", SourceOfficial, ThresholdL2OAuth, 3},
		{"tapnow-studio", SourceOfficial, ThresholdL2OAuth, 3},
		{"jianying-draft", SourceDoneBot, ThresholdL1Free, 10},
		{"davinci-resolve", SourceOfficial, ThresholdL1Free, 13},
		{"blender-3d", SourceDoneBot, ThresholdL1Free, 8},
	} {
		item, err := svc.GetPublishedItemBySlug(ctx, tc.slug)
		require.NoError(t, err, tc.slug)
		require.Equal(t, "creative", item.CategorySlug, tc.slug)
		require.Equal(t, tc.source, item.SourceType, tc.slug)
		require.Equal(t, tc.threshold, item.ThresholdLevel, tc.slug)
		require.True(t, item.HasBundle, tc.slug)
		require.GreaterOrEqual(t, len(item.Tools), tc.minTools, tc.slug)
	}
}

func TestLibTVAndTapNowOAuthRefreshAndStreamableHTTPProxy(t *testing.T) {
	for _, tc := range []struct {
		name      string
		bundle    string
		bundleEnv string
		urlEnv    string
	}{
		{"libtv", "libtv-studio-mcp.mjs", "LIBTV_OAUTH_BUNDLE", "LIBTV_MCP_URL"},
		{"tapnow", "tapnow-studio-mcp.mjs", "TAPNOW_OAUTH_BUNDLE", "TAPNOW_MCP_URL"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var refreshCalls atomic.Int32
			var toolCalls atomic.Int32

			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/token":
					require.Equal(t, http.MethodPost, r.Method)
					require.NoError(t, r.ParseForm())
					require.Equal(t, "refresh_token", r.Form.Get("grant_type"))
					require.Equal(t, "rt_seed_001", r.Form.Get("refresh_token"))
					require.Equal(t, "cid_donebot_01", r.Form.Get("client_id"))
					refreshCalls.Add(1)
					w.Header().Set("Content-Type", "application/json")
					_ = json.NewEncoder(w).Encode(map[string]any{
						"access_token":  "at_fresh_002",
						"refresh_token": "rt_rotated_002",
						"expires_in":    3600,
						"token_type":    "Bearer",
					})
				case "/mcp":
					auth := r.Header.Get("Authorization")
					if auth == "Bearer at_expired_001" {
						w.WriteHeader(http.StatusUnauthorized)
						_, _ = w.Write([]byte(`{"error":"invalid_token"}`))
						return
					}
					require.Equal(t, "Bearer at_fresh_002", auth)
					var req map[string]any
					require.NoError(t, json.NewDecoder(r.Body).Decode(&req))
					method, _ := req["method"].(string)
					switch method {
					case "initialize":
						w.Header().Set("Mcp-Session-Id", "sess-live-99")
						w.Header().Set("Content-Type", "application/json")
						_ = json.NewEncoder(w).Encode(map[string]any{
							"jsonrpc": "2.0",
							"id":      req["id"],
							"result": map[string]any{
								"protocolVersion": "2025-06-18",
								"capabilities":    map[string]any{"tools": map[string]any{}},
								"serverInfo":      map[string]any{"name": tc.name + "-remote", "version": "1.0.0"},
							},
						})
					case "notifications/initialized":
						w.WriteHeader(http.StatusAccepted)
					case "tools/list":
						require.Equal(t, "sess-live-99", r.Header.Get("Mcp-Session-Id"))
						// Exercise SSE framing path as well as JSON path
						w.Header().Set("Content-Type", "text/event-stream")
						payload, _ := json.Marshal(map[string]any{
							"jsonrpc": "2.0",
							"id":      req["id"],
							"result": map[string]any{
								"tools": []map[string]any{
									{"name": tc.name + "_generate_video", "description": "Generate video on canvas"},
								},
							},
						})
						_, _ = w.Write([]byte("event: message\ndata: " + string(payload) + "\n\n"))
					case "tools/call":
						toolCalls.Add(1)
						require.Equal(t, "sess-live-99", r.Header.Get("Mcp-Session-Id"))
						w.Header().Set("Content-Type", "application/json")
						_ = json.NewEncoder(w).Encode(map[string]any{
							"jsonrpc": "2.0",
							"id":      req["id"],
							"result": map[string]any{
								"content": []map[string]any{{"type": "text", "text": `{"ok":true,"job_id":"job_88"}`}},
								"isError": false,
							},
						})
					default:
						w.WriteHeader(http.StatusBadRequest)
					}
				default:
					w.WriteHeader(http.StatusNotFound)
				}
			}))
			defer srv.Close()

			stateFile := filepath.Join(t.TempDir(), tc.name+".enc")
			stateKey := strings.Repeat("ab", 32)
			seedBundle, _ := json.Marshal(map[string]any{
				"access_token":   "at_expired_001",
				"refresh_token":  "rt_seed_001",
				"expires_at":     time.Now().Add(20 * time.Minute).UnixMilli(), // forces 401 reactive refresh
				"client_id":      "cid_donebot_01",
				"token_endpoint": srv.URL + "/token",
				"mcp_url":        srv.URL + "/mcp",
			})

			env := []string{
				"DONEBOT_MCP_ALLOW_LOOPBACK=1",
				"MCP_STATE_FILE=" + stateFile,
				"MCP_STATE_KEY=" + stateKey,
				tc.bundleEnv + "=" + string(seedBundle),
				tc.urlEnv + "=" + srv.URL + "/mcp",
			}

			client := startMCPBundleProcess(t, tc.bundle, env)
			initResp := client.call(t, "initialize", map[string]any{
				"protocolVersion": "2025-06-18",
				"capabilities":    map[string]any{},
				"clientInfo":      map[string]any{"name": "test", "version": "1.0"},
			})
			require.Nil(t, initResp["error"])
			require.Equal(t, int32(1), refreshCalls.Load(), "401 must trigger automatic OAuth refresh")

			listResp := client.call(t, "tools/list", map[string]any{})
			tools := listResp["result"].(map[string]any)["tools"].([]any)
			require.Len(t, tools, 1)
			require.Equal(t, tc.name+"_generate_video", tools[0].(map[string]any)["name"])

			callResp := client.call(t, "tools/call", map[string]any{
				"name":      tc.name + "_generate_video",
				"arguments": map[string]any{"prompt": "cat"},
			})
			parsed := parseToolJSONText(t, callResp)
			require.Equal(t, "job_88", parsed["job_id"])
			require.Equal(t, int32(1), toolCalls.Load())

			// Encrypted state file must exist on disk and NEVER contain plaintext tokens
			rawEnc, err := os.ReadFile(stateFile)
			require.NoError(t, err)
			require.NotContains(t, string(rawEnc), "at_fresh_002")
			require.NotContains(t, string(rawEnc), "rt_rotated_002")

			// Second process starts with same seed -> loads persisted fresh token directly without re-refreshing!
			client2 := startMCPBundleProcess(t, tc.bundle, env)
			init2 := client2.call(t, "initialize", map[string]any{
				"protocolVersion": "2025-06-18",
				"capabilities":    map[string]any{},
				"clientInfo":      map[string]any{"name": "test2", "version": "1.0"},
			})
			require.Nil(t, init2["error"])
			require.Equal(t, int32(1), refreshCalls.Load(), "second process must reuse persisted refreshed token")
		})
	}
}

func TestDreaminaCanvasCLIBundleMock(t *testing.T) {
	mockCLI := filepath.Join(t.TempDir(), "mock-dreamina.mjs")
	err := os.WriteFile(mockCLI, []byte(`
const args = process.argv.slice(2);
const stripped = [];
for (let i = 0; i < args.length; i++) {
  if (["--format", "--profile", "--region"].includes(args[i])) { i++; continue; }
  if (args[i] === "--non-interactive") continue;
  stripped.push(args[i]);
}
const key = stripped.slice(0, 2).join(" ");
if (key === "auth status") {
  console.log(JSON.stringify({ ok: true, data: { authenticated: true, profile: "default" } }));
} else if (key === "auth account") {
  console.log(JSON.stringify({ ok: true, data: { nickname: "测试创作者", uid: "u_9001" } }));
} else if (stripped[0] === "version") {
  console.log(JSON.stringify({ ok: true, data: { version: "1.1.1" } }));
} else if (key === "canvas create") {
  console.log(JSON.stringify({ ok: true, data: { projectId: "proj_101", name: stripped[2], webUrl: "https://jimeng.jianying.com/canvas/proj_101" } }));
} else if (key === "node quote") {
  console.log(JSON.stringify({ ok: true, data: { credits: 12, ceiling: 15, args: stripped } }));
} else if (key === "node confirm") {
  console.log(JSON.stringify({ ok: true, data: { creditToken: "ctok_777", args: stripped } }));
} else {
  console.log(JSON.stringify({ ok: true, echo: stripped }));
}
`), 0o700)
	require.NoError(t, err)

	client := startMCPBundleProcess(t, "dreamina-canvas-mcp.mjs", []string{
		"DREAMINA_CLI_PATH=" + mockCLI,
		"DREAMINA_PROFILE=default",
		"DREAMINA_REGION=cn",
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})
	initResp := client.call(t, "initialize", map[string]any{
		"protocolVersion": "2024-11-05",
		"capabilities":    map[string]any{},
		"clientInfo":      map[string]any{"name": "test", "version": "1.0"},
	})
	require.Nil(t, initResp["error"])

	authOut := parseToolJSONText(t, client.call(t, "tools/call", map[string]any{
		"name":      "dreamina_auth_status",
		"arguments": map[string]any{},
	}))
	require.Equal(t, "default", authOut["profile"])

	canvasOut := parseToolJSONText(t, client.call(t, "tools/call", map[string]any{
		"name":      "dreamina_create_canvas",
		"arguments": map[string]any{"name": "新品爆款分镜"},
	}))
	require.Equal(t, "proj_101", canvasOut["data"].(map[string]any)["projectId"])

	quoteOut := parseToolJSONText(t, client.call(t, "tools/call", map[string]any{
		"name":      "dreamina_quote_node",
		"arguments": map[string]any{"node_ids": []string{"node_a"}},
	}))
	require.Equal(t, float64(12), quoteOut["data"].(map[string]any)["credits"])

	confirmOut := parseToolJSONText(t, client.call(t, "tools/call", map[string]any{
		"name":      "dreamina_confirm_credits",
		"arguments": map[string]any{"node_ids": []string{"node_a"}, "credit_ceiling": 15},
	}))
	require.Equal(t, "ctok_777", confirmOut["data"].(map[string]any)["creditToken"])
}

func writeSampleWav(t *testing.T, filePath string, seconds int) {
	t.Helper()
	sampleRate := uint32(16000)
	dataSize := sampleRate * 2 * uint32(seconds)
	buf := make([]byte, 44+dataSize)
	copy(buf[0:4], "RIFF")
	binary.LittleEndian.PutUint32(buf[4:8], 36+dataSize)
	copy(buf[8:12], "WAVE")
	copy(buf[12:16], "fmt ")
	binary.LittleEndian.PutUint32(buf[16:20], 16)
	binary.LittleEndian.PutUint16(buf[20:22], 1)
	binary.LittleEndian.PutUint16(buf[22:24], 1)
	binary.LittleEndian.PutUint32(buf[24:28], sampleRate)
	binary.LittleEndian.PutUint32(buf[28:32], sampleRate*2)
	binary.LittleEndian.PutUint16(buf[32:34], 2)
	binary.LittleEndian.PutUint16(buf[34:36], 16)
	copy(buf[36:40], "data")
	binary.LittleEndian.PutUint32(buf[40:44], dataSize)
	require.NoError(t, os.WriteFile(filePath, buf, 0o600))
}

func TestJianyingDraftManagedBundleEndToEnd(t *testing.T) {
	draftRoot := t.TempDir()
	mediaDir := t.TempDir()

	// Create 1x1 valid PNG and 2-second WAV fixture
	pngBytes, _ := base64.StdEncoding.DecodeString("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=")
	imgPath := filepath.Join(mediaDir, "cover.png")
	require.NoError(t, os.WriteFile(imgPath, pngBytes, 0o600))
	wavPath := filepath.Join(mediaDir, "voice.wav")
	writeSampleWav(t, wavPath, 2)

	// Simulate an encrypted JianyingPro 6+ draft to ensure graceful read-only detection
	encDir := filepath.Join(draftRoot, "已加密旧工程")
	require.NoError(t, os.MkdirAll(encDir, 0o700))
	require.NoError(t, os.WriteFile(filepath.Join(encDir, "draft_info.json"), []byte("gB8JDwBcFeBLwuIrdmEG2ADbZn3VPmAE"), 0o600))

	client := startMCPBundleProcess(t, "jianying-draft-mcp.mjs", []string{
		"JIANYING_DRAFT_ROOT=" + draftRoot,
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})
	initResp := client.call(t, "initialize", map[string]any{
		"protocolVersion": "2024-11-05",
		"capabilities":    map[string]any{},
		"clientInfo":      map[string]any{"name": "test", "version": "1.0"},
	})
	require.Nil(t, initResp["error"])

	built := parseToolJSONText(t, client.call(t, "tools/call", map[string]any{
		"name": "jianying_build_from_storyboard",
		"arguments": map[string]any{
			"draft_name": "电商种草01",
			"width":      1080,
			"height":     1920,
			"fps":        30,
			"videos":     []map[string]any{{"file_path": imgPath, "duration_sec": 3.5}},
			"audios":     []map[string]any{{"file_path": wavPath, "volume": 0.9, "fade_in_sec": 0.2}},
			"srt_content": "1\n00:00:00,000 --> 00:00:01,500\n第一句字幕\n\n2\n00:00:01,500 --> 00:00:03,000\n第二句字幕\n",
		},
	}))
	require.Equal(t, true, built["ok"])
	require.Equal(t, float64(1), built["video_clips"])
	require.Equal(t, float64(1), built["audio_clips"])
	require.Equal(t, float64(2), built["subtitle_clips"])
	require.Equal(t, 3.5, built["total_duration_sec"])

	// Verify both Windows draft_content.json and macOS draft_info.json + draft_meta_info.json exist
	for _, fn := range []string{"draft_content.json", "draft_info.json", "draft_meta_info.json"} {
		_, err := os.Stat(filepath.Join(draftRoot, "电商种草01", fn))
		require.NoError(t, err, fn)
	}

	listed := parseToolJSONText(t, client.call(t, "tools/call", map[string]any{
		"name":      "jianying_list_drafts",
		"arguments": map[string]any{},
	}))
	require.Equal(t, float64(2), listed["total"])
	var sawEncrypted, sawReadable bool
	for _, raw := range listed["drafts"].([]any) {
		d := raw.(map[string]any)
		if d["draft_name"] == "已加密旧工程" && d["encrypted"] == true {
			sawEncrypted = true
		}
		if d["draft_name"] == "电商种草01" && d["readable"] == true {
			sawReadable = true
		}
	}
	require.True(t, sawEncrypted)
	require.True(t, sawReadable)

	// Path traversal must be rejected
	bad := client.call(t, "tools/call", map[string]any{
		"name":      "jianying_delete_draft",
		"arguments": map[string]any{"draft_name": "../escape"},
	})
	require.Equal(t, true, bad["result"].(map[string]any)["isError"])
}

func TestBlender3DManagedBundleSocketAndScreenshot(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	defer ln.Close()

	pngBytes, _ := base64.StdEncoding.DecodeString("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=")

	go func() {
		for {
			conn, acceptErr := ln.Accept()
			if acceptErr != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				var req map[string]any
				if err := json.NewDecoder(c).Decode(&req); err != nil {
					return
				}
				cmdType, _ := req["type"].(string)
				params, _ := req["params"].(map[string]any)
				var resp map[string]any
				switch cmdType {
				case "get_scene_info":
					resp = map[string]any{"status": "success", "result": map[string]any{"name": "Scene", "object_count": 3, "objects": []string{"Cube", "Camera", "Light"}}}
				case "execute_code":
					resp = map[string]any{"status": "success", "result": map[string]any{"executed": true, "code_len": len(params["code"].(string))}}
				case "get_viewport_screenshot":
					fp, _ := params["filepath"].(string)
					_ = os.WriteFile(fp, pngBytes, 0o600)
					resp = map[string]any{"status": "success", "result": map[string]any{"width": 1, "height": 1}}
				default:
					resp = map[string]any{"status": "error", "message": "unknown"}
				}
				_ = json.NewEncoder(c).Encode(resp)
			}(conn)
		}
	}()

	host, port, err := net.SplitHostPort(ln.Addr().String())
	require.NoError(t, err)

	client := startMCPBundleProcess(t, "blender-3d-mcp.mjs", []string{
		"BLENDER_HOST=" + host,
		"BLENDER_PORT=" + port,
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})
	initResp := client.call(t, "initialize", map[string]any{
		"protocolVersion": "2024-11-05",
		"capabilities":    map[string]any{},
		"clientInfo":      map[string]any{"name": "test", "version": "1.0"},
	})
	require.Nil(t, initResp["error"])

	scene := parseToolJSONText(t, client.call(t, "tools/call", map[string]any{
		"name":      "blender_get_scene_info",
		"arguments": map[string]any{},
	}))
	require.Equal(t, "Scene", scene["name"])

	created := parseToolJSONText(t, client.call(t, "tools/call", map[string]any{
		"name": "blender_create_primitive",
		"arguments": map[string]any{
			"kind":      "sphere",
			"name":      "HeroBall",
			"location":  []float64{0, 0, 1.5},
			"color_hex": "#3B82F6",
		},
	}))
	require.Equal(t, true, created["executed"])

	shotResp := client.call(t, "tools/call", map[string]any{
		"name":      "blender_get_viewport_screenshot",
		"arguments": map[string]any{"max_size": 512},
	})
	content := shotResp["result"].(map[string]any)["content"].([]any)
	require.Len(t, content, 2)
	require.Equal(t, "image", content[1].(map[string]any)["type"])
	require.Equal(t, "image/png", content[1].(map[string]any)["mimeType"])
}

func TestDaVinciResolveManagedBundleProxyAndUnsafeGating(t *testing.T) {
	mockResolve := filepath.Join(t.TempDir(), "mock-resolve-mcp.mjs")
	err := os.WriteFile(mockResolve, []byte(`
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "davinci_resolve", version: "21.1" } } }) + "\n");
  } else if (m.method === "tools/list") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools: [
      { name: "get_resolve_status", description: "status", inputSchema: { type: "object", properties: {} } },
      { name: "run_script", description: "sandbox", inputSchema: { type: "object", properties: {} } },
      { name: "run_script_unsafe", description: "unsafe", inputSchema: { type: "object", properties: {} } },
    ] } }) + "\n");
  } else if (m.method === "tools/call") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "ran:" + m.params.name }], isError: false } }) + "\n");
  }
});
`), 0o700)
	require.NoError(t, err)

	// 1. Default safe mode strips & blocks run_script_unsafe
	safeClient := startMCPBundleProcess(t, "davinci-resolve-mcp.mjs", []string{
		"RESOLVE_MCP_PATH=" + mockResolve,
	})
	initSafe := safeClient.call(t, "initialize", map[string]any{
		"protocolVersion": "2024-11-05",
		"capabilities":    map[string]any{},
		"clientInfo":      map[string]any{"name": "test", "version": "1.0"},
	})
	require.Equal(t, "davinci_resolve", initSafe["result"].(map[string]any)["serverInfo"].(map[string]any)["name"])

	safeList := safeClient.call(t, "tools/list", map[string]any{})
	safeTools := safeList["result"].(map[string]any)["tools"].([]any)
	require.Len(t, safeTools, 2)
	for _, raw := range safeTools {
		require.NotEqual(t, "run_script_unsafe", raw.(map[string]any)["name"])
	}

	blocked := safeClient.call(t, "tools/call", map[string]any{
		"name":      "run_script_unsafe",
		"arguments": map[string]any{"code": "import os"},
	})
	require.Equal(t, true, blocked["result"].(map[string]any)["isError"])
	require.Contains(t, blocked["result"].(map[string]any)["content"].([]any)[0].(map[string]any)["text"], "已拦截高危工具 run_script_unsafe")

	// 2. Explicit opt-in allows run_script_unsafe
	optInClient := startMCPBundleProcess(t, "davinci-resolve-mcp.mjs", []string{
		"RESOLVE_MCP_PATH=" + mockResolve,
		"RESOLVE_ALLOW_UNSAFE_SCRIPT=true",
	})
	_ = optInClient.call(t, "initialize", map[string]any{
		"protocolVersion": "2024-11-05",
		"capabilities":    map[string]any{},
		"clientInfo":      map[string]any{"name": "test", "version": "1.0"},
	})
	optList := optInClient.call(t, "tools/list", map[string]any{})
	require.Len(t, optList["result"].(map[string]any)["tools"].([]any), 3)
	allowed := optInClient.call(t, "tools/call", map[string]any{
		"name":      "run_script_unsafe",
		"arguments": map[string]any{"code": "print(1)"},
	})
	require.Equal(t, false, allowed["result"].(map[string]any)["isError"])
	require.Equal(t, "ran:run_script_unsafe", allowed["result"].(map[string]any)["content"].([]any)[0].(map[string]any)["text"])
}
