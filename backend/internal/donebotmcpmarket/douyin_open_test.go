package donebotmcpmarket

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

func runDouyinBundleRequests(t *testing.T, extraEnv []string, requests []map[string]any) []map[string]any {
	t.Helper()
	nodePath, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not installed")
	}
	bundleSrc, err := readEmbeddedBundle("douyin-open-mcp.mjs")
	require.NoError(t, err)

	tmp := t.TempDir()
	bundleDir := filepath.Join(tmp, "donebot", "mcp-bundles", "douyin-open", "1.0.0")
	require.NoError(t, os.MkdirAll(bundleDir, 0o700))
	bundlePath := filepath.Join(bundleDir, "index.mjs")
	require.NoError(t, os.WriteFile(bundlePath, []byte(bundleSrc), 0o600))

	cmd := exec.Command(nodePath, bundlePath)
	cmd.Env = append(os.Environ(), extraEnv...)
	stdin, err := cmd.StdinPipe()
	require.NoError(t, err)
	stdout, err := cmd.StdoutPipe()
	require.NoError(t, err)
	stderr, err := cmd.StderrPipe()
	require.NoError(t, err)
	require.NoError(t, cmd.Start())

	var responses []map[string]any
	reader := bufio.NewReader(stdout)
	for _, req := range requests {
		line, err := json.Marshal(req)
		require.NoError(t, err)
		_, err = stdin.Write(append(line, '\n'))
		require.NoError(t, err)
		if _, hasID := req["id"]; !hasID {
			continue
		}
		respLine, err := reader.ReadBytes('\n')
		if err != nil {
			errBytes, _ := io.ReadAll(stderr)
			t.Fatalf("failed reading MCP response: %v (stderr: %s)", err, string(errBytes))
		}
		var parsed map[string]any
		require.NoError(t, json.Unmarshal(respLine, &parsed))
		responses = append(responses, parsed)
	}
	_ = stdin.Close()
	_ = cmd.Wait()
	return responses
}

func TestDouyinOpenSeedMetadata(t *testing.T) {
	db := openTestSQLiteDB(t)
	svc := New(db, true)
	ctx := context.Background()
	require.NoError(t, svc.EnsureSeedData(ctx))

	item, err := svc.GetPublishedItemBySlug(ctx, "douyin-open")
	require.NoError(t, err)
	require.Equal(t, "media", item.CategorySlug)
	require.Equal(t, SourceOfficial, item.SourceType)
	require.Equal(t, ThresholdL2OAuth, item.ThresholdLevel)
	require.Equal(t, RuntimeManagedBundle, item.RuntimeType)
	require.True(t, item.SupportsMulti)
	require.True(t, item.HasBundle)
	require.Len(t, item.SetupSteps, 3)
	require.Len(t, item.Modes, 1)
	require.Equal(t, "official-cli", item.Modes[0].ID)
	require.Len(t, item.Modes[0].Fields, 2)
	require.Len(t, item.Tools, 4)

	toolNames := make([]string, 0, len(item.Tools))
	for _, tool := range item.Tools {
		toolNames = append(toolNames, tool.Name)
	}
	require.Equal(t, []string{"douyin_guide", "douyin_status", "douyin_auth", "douyin_cli"}, toolNames)
}

func TestDouyinOpenMcpBundleToolsAndGuardrails(t *testing.T) {
	tmp := t.TempDir()
	fakeCli := filepath.Join(tmp, "fake-douyin-cli.mjs")
	skillDir := filepath.Join(tmp, "skills")
	require.NoError(t, os.MkdirAll(filepath.Join(skillDir, "references"), 0o700))

	require.NoError(t, os.WriteFile(filepath.Join(skillDir, "SKILL.md"), []byte("# Douyin Open CLI\n- video list\n- avatar create\n"), 0o600))
	longAvatar := "# AI 分身\n## 能力全景\n" + strings.Repeat("官方托管与自建代码说明。", 1400) + "\n## 命令参考\n### avatar create\n创建分身命令参数：--async-generate-profile=false\n### high-code-avatar get\n拉取 Node.js 模板代码包。\n"
	require.NoError(t, os.WriteFile(filepath.Join(skillDir, "references", "avatar.md"), []byte(longAvatar), 0o600))

	fakeCliCode := `#!/usr/bin/env node
import { readFileSync } from "node:fs";
const args = process.argv.slice(2);
const authDir = process.env.DOUYIN_OPEN_CLI_AUTH_DIR || "";
const loggedIn = process.env.FAKE_LOGGED_IN === "1";

if (args[0] === "--version") {
  console.log("douyin-open-cli 1.0.6");
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "status") {
  console.log(JSON.stringify({ ok: true, data: { logged_in: loggedIn, credential_status: loggedIn ? "valid" : "missing", access_token: "secret_should_redact", expires_at: "2026-12-05T12:00:00Z" }, authDir }));
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "login" && args.includes("--begin")) {
  console.log(JSON.stringify({ ok: true, data: { status: "pending", qr_image_path: "/tmp/fake-qr.png", expires_at: "2026-12-04T18:05:00Z", retry_after_seconds: 3 } }));
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "login" && args.includes("--complete")) {
  console.log(JSON.stringify({ ok: true, data: { status: "success", logged_in: true } }));
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "logout") {
  console.log(JSON.stringify({ ok: true, data: { logged_out: true } }));
  process.exit(0);
}
if (args[0] === "user" && args[1] === "profile") {
  console.log(JSON.stringify({ ok: true, data: { nickname: "测试创作者" } }));
  process.exit(0);
}
if (args[0] === "self" && args[1] === "update" && args.includes("--check")) {
  console.log(JSON.stringify({ ok: true, data: { current: "1.0.6", latest: "1.0.6", update_available: false } }));
  process.exit(0);
}
let dataPayload = null;
let dataHasBom = false;
const dataIdx = args.indexOf("--data");
if (dataIdx >= 0 && args[dataIdx + 1]?.startsWith("@")) {
  const buf = readFileSync(args[dataIdx + 1].slice(1));
  dataHasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  dataPayload = JSON.parse(buf.toString("utf8"));
}
console.log(JSON.stringify({ ok: true, args, authDir, dataPayload, dataHasBom }));
`
	require.NoError(t, os.WriteFile(fakeCli, []byte(fakeCliCode), 0o700))

	donebotRoot := filepath.Join(tmp, "donebot-root")
	baseEnv := []string{
		"DOUYIN_CLI_PATH=" + fakeCli,
		"DOUYIN_SKILL_DIR=" + skillDir,
		"DOUYIN_DONEBOT_ROOT=" + donebotRoot,
		"DOUYIN_PROFILE=shop2",
	}

	// 1. VERIFY_ON_INIT fails cleanly when not logged in
	unauthRes := runDouyinBundleRequests(t, append(baseEnv, "DONEBOT_MCP_VERIFY_ON_INIT=1", "FAKE_LOGGED_IN=0"), []map[string]any{
		{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": map[string]any{"protocolVersion": "2024-11-05"}},
	})
	require.Len(t, unauthRes, 1)
	errObj, ok := unauthRes[0]["error"].(map[string]any)
	require.True(t, ok, "expected JSON-RPC error when unauthenticated")
	require.Contains(t, errObj["message"], "尚未完成扫码登录")

	// 2. Authenticated flow: tools/list, guide (index + long outline + section), status (scrubs token + nickname), auth, cli guardrails
	res := runDouyinBundleRequests(t, append(baseEnv, "DONEBOT_MCP_VERIFY_ON_INIT=1", "FAKE_LOGGED_IN=1"), []map[string]any{
		{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": map[string]any{"protocolVersion": "2024-11-05"}},
		{"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
		{"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": map[string]any{"name": "douyin_guide", "arguments": map[string]any{"topic": "avatar"}}},
		{"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": map[string]any{"name": "douyin_guide", "arguments": map[string]any{"topic": "avatar", "section": "avatar create"}}},
		{"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": map[string]any{"name": "douyin_status", "arguments": map[string]any{"check_update": true}}},
		{"jsonrpc": "2.0", "id": 6, "method": "tools/call", "params": map[string]any{"name": "douyin_auth", "arguments": map[string]any{"action": "begin"}}},
		{"jsonrpc": "2.0", "id": 7, "method": "tools/call", "params": map[string]any{"name": "douyin_auth", "arguments": map[string]any{"action": "complete"}}},
		// Blocked: interactive auth login via douyin_cli
		{"jsonrpc": "2.0", "id": 8, "method": "tools/call", "params": map[string]any{"name": "douyin_cli", "arguments": map[string]any{"command": []string{"auth", "login"}}}},
		// Blocked: --debug-unsafe
		{"jsonrpc": "2.0", "id": 9, "method": "tools/call", "params": map[string]any{"name": "douyin_cli", "arguments": map[string]any{"command": []string{"video", "list"}, "flags": map[string]any{"debug-unsafe": true}}}},
		// Blocked: im_group_chat
		{"jsonrpc": "2.0", "id": 10, "method": "tools/call", "params": map[string]any{"name": "douyin_cli", "arguments": map[string]any{"command": []string{"avatar", "biz", "activate"}, "confirm_write": true, "data": map[string]any{"BizId": "im_group_chat"}}}},
		// Blocked: write without confirm_write (even if flags sneaks yes: true)
		{"jsonrpc": "2.0", "id": 11, "method": "tools/call", "params": map[string]any{"name": "douyin_cli", "arguments": map[string]any{"command": []string{"video", "publish"}, "flags": map[string]any{"yes": true}}}},
		// Allowed: write with dry_run: true (no --yes)
		{"jsonrpc": "2.0", "id": 12, "method": "tools/call", "params": map[string]any{"name": "douyin_cli", "arguments": map[string]any{"command": []string{"video", "publish"}, "dry_run": true, "data": map[string]any{"text": "测试投稿"}}}},
		// Allowed: write with confirm_write: true (appends --yes and BOM-free @file)
		{"jsonrpc": "2.0", "id": 13, "method": "tools/call", "params": map[string]any{"name": "douyin_cli", "arguments": map[string]any{"command": []string{"comment", "create"}, "confirm_write": true, "flags": map[string]any{"async-generate-profile": false}, "data": map[string]any{"text": "你好"}}}},
		// Allowed: read command with isolated auth dir
		{"jsonrpc": "2.0", "id": 14, "method": "tools/call", "params": map[string]any{"name": "douyin_cli", "arguments": map[string]any{"command": []string{"video", "list"}, "flags": map[string]any{"count": 10}}}},
	})
	require.Len(t, res, 14)

	textOf := func(idx int) (string, bool) {
		result := res[idx]["result"].(map[string]any)
		isErr, _ := result["isError"].(bool)
		content := result["content"].([]any)
		return content[0].(map[string]any)["text"].(string), isErr
	}

	// id 2: 4 tools
	tools := res[1]["result"].(map[string]any)["tools"].([]any)
	require.Len(t, tools, 4)

	// id 3: long avatar.md returns truncated outline + hint
	txt, isErr := textOf(2)
	require.False(t, isErr)
	var guideOverview map[string]any
	require.NoError(t, json.Unmarshal([]byte(txt), &guideOverview))
	require.Equal(t, true, guideOverview["truncated"])
	require.Contains(t, guideOverview["outline"], "avatar create")

	// id 4: section extraction
	txt, isErr = textOf(3)
	require.False(t, isErr)
	require.Contains(t, txt, "--async-generate-profile=false")

	// id 5: status scrubs access_token & extracts nickname
	txt, isErr = textOf(4)
	require.False(t, isErr)
	require.NotContains(t, txt, "secret_should_redact")
	require.Contains(t, txt, "[REDACTED]")
	require.Contains(t, txt, "测试创作者")
	require.Contains(t, txt, "update_available")

	// id 6: begin returns pending + official notice URL
	txt, isErr = textOf(5)
	require.False(t, isErr)
	require.Contains(t, txt, "86028a46-aa98-44d8-96eb-7b6add11cbe9.html")

	// id 7: complete returns confirmed + nickname
	txt, isErr = textOf(6)
	require.False(t, isErr)
	require.Contains(t, txt, `"confirmed": true`)
	require.Contains(t, txt, "测试创作者")

	// id 8..11: blocked
	for _, tc := range []struct {
		idx  int
		want string
	}{
		{7, "douyin_auth"},
		{8, "debug-unsafe"},
		{9, "im_group_chat"},
		{10, "WRITE_CONFIRMATION_REQUIRED"},
	} {
		msg, flagged := textOf(tc.idx)
		require.True(t, flagged, "case idx=%d should be error", tc.idx)
		require.Contains(t, msg, tc.want)
	}

	// id 12: dry_run has --dry-run and NOT --yes
	txt, isErr = textOf(11)
	require.False(t, isErr)
	var dryOut map[string]any
	require.NoError(t, json.Unmarshal([]byte(txt), &dryOut))
	require.Contains(t, dryOut["args"], "--dry-run")
	require.NotContains(t, dryOut["args"], "--yes")
	require.Equal(t, false, dryOut["dataHasBom"])

	// id 13: confirm_write has --yes and --output json and false flag formatted as =false
	txt, isErr = textOf(12)
	require.False(t, isErr)
	var writeOut map[string]any
	require.NoError(t, json.Unmarshal([]byte(txt), &writeOut))
	require.Contains(t, writeOut["args"], "--yes")
	require.Contains(t, writeOut["args"], "--output")
	require.Contains(t, writeOut["args"], "--async-generate-profile=false")
	require.Equal(t, false, writeOut["dataHasBom"])

	// id 14: isolated authDir ends with douyin-auth/shop2
	txt, isErr = textOf(13)
	require.False(t, isErr)
	var readOut map[string]any
	require.NoError(t, json.Unmarshal([]byte(txt), &readOut))
	require.Equal(t, filepath.Join(donebotRoot, "douyin-auth", "shop2"), readOut["authDir"])
}
