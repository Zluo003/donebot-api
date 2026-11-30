#!/usr/bin/env node
// DoneBot Managed MCP Server: DaVinci Resolve Studio 21.1+ Official Native ResolveMCP Bridge
// Zero external dependencies; requires Node.js >= 20.
// Discovers Blackmagic's official ResolveMCP binary across macOS / Windows / Linux and proxies
// standard MCP JSON-RPC 2.0 frames 1:1, with optional gating of `run_script_unsafe`.

import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const CUSTOM_BINARY = (process.env.RESOLVE_MCP_PATH || "").trim();
const ALLOW_UNSAFE_SCRIPT = /^(1|true|yes|on)$/i.test((process.env.RESOLVE_ALLOW_UNSAFE_SCRIPT || "").trim());

function candidateBinaryPaths() {
  const list = [];
  if (CUSTOM_BINARY) list.push(CUSTOM_BINARY);
  if (process.platform === "darwin") {
    list.push("/Applications/DaVinci Resolve/DaVinci Resolve.app/Contents/Applications/ResolveMCP");
  } else if (process.platform === "win32") {
    const pf = process.env.PROGRAMFILES || "C:\\Program Files";
    const pf86 = process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
    list.push(join(pf, "Blackmagic Design", "DaVinci Resolve", "ResolveMCP.exe"));
    list.push(join(pf86, "Blackmagic Design", "DaVinci Resolve", "ResolveMCP.exe"));
  } else {
    list.push("/opt/resolve/bin/ResolveMCP", "/opt/resolve/ResolveMCP");
  }
  return list;
}

function resolveNativeBinary() {
  for (const candidate of candidateBinaryPaths()) {
    try {
      if (candidate && existsSync(candidate) && statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {}
  }
  return null;
}

function sendJson(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}
function sendError(id, code, message) {
  sendJson({ jsonrpc: "2.0", id, error: { code, message } });
}

const binaryPath = resolveNativeBinary();
let child = null;
let childReady = false;
let childExitedMsg = "";
const pendingToolsListIds = new Set();

function missingBinaryHint() {
  if (CUSTOM_BINARY) {
    return `未找到指定的 DaVinci Resolve 官方 MCP 程序：${CUSTOM_BINARY}。请核对 RESOLVE_MCP_PATH 路径，或升级至 DaVinci Resolve Studio 21.1+。`;
  }
  const expected = process.platform === "win32"
    ? "C:\\Program Files\\Blackmagic Design\\DaVinci Resolve\\ResolveMCP.exe"
    : "/Applications/DaVinci Resolve/DaVinci Resolve.app/Contents/Applications/ResolveMCP";
  return `未在本机检测到 DaVinci Resolve Studio 21.1+ 官方内置 MCP 程序（预期路径：${expected}）。请确认已安装 DaVinci Resolve Studio 21.1 或更高版本（免费版不包含官方 MCP 与外部脚本接口），并在「偏好设置 → 系统 → 常规」将外部脚本设为「本地」。`;
}

function ensureChild() {
  if (child && !child.killed && child.exitCode === null) return child;
  if (!binaryPath) return null;

  const isJsScript = /\.(?:m?js|cjs)$/i.test(binaryPath);
  const cmd = isJsScript ? process.execPath : binaryPath;
  const args = isJsScript ? [binaryPath] : [];

  child = spawn(cmd, args, {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  childReady = true;
  childExitedMsg = "";

  let stderrTail = "";
  child.stderr.on("data", (chunk) => {
    stderrTail = (stderrTail + chunk.toString("utf8")).slice(-1024);
  });

  const outRl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  outRl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let frame;
    try {
      frame = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!ALLOW_UNSAFE_SCRIPT && frame && typeof frame === "object" && pendingToolsListIds.has(frame.id)) {
      pendingToolsListIds.delete(frame.id);
      if (frame.result && Array.isArray(frame.result.tools)) {
        frame.result.tools = frame.result.tools.filter((t) => t && t.name !== "run_script_unsafe");
      }
    }
    sendJson(frame);
  });

  child.once("error", (err) => {
    childReady = false;
    childExitedMsg = `启动 DaVinci Resolve 官方 ResolveMCP 失败：${err.message}`;
  });
  child.once("exit", (code, signal) => {
    childReady = false;
    if (!childExitedMsg) {
      const detail = stderrTail.trim();
      childExitedMsg = `DaVinci Resolve 官方 ResolveMCP 已退出（code=${code ?? "null"}, signal=${signal ?? "null"}）${detail ? `：${detail}` : ""}`;
    }
  });
  return child;
}

const inRl = createInterface({ input: process.stdin, crlfDelay: Infinity });
inRl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    sendError(null, -32700, "Parse error");
    return;
  }
  if (!parsed || typeof parsed !== "object") return;

  if (!binaryPath) {
    if (parsed.id !== undefined) {
      sendError(parsed.id, -32000, missingBinaryHint());
    }
    return;
  }

  if (
    !ALLOW_UNSAFE_SCRIPT
    && parsed.method === "tools/call"
    && parsed.params
    && parsed.params.name === "run_script_unsafe"
  ) {
    sendJson({
      jsonrpc: "2.0",
      id: parsed.id,
      result: {
        content: [
          {
            type: "text",
            text: "已拦截高危工具 run_script_unsafe（具备完整本机文件/网络/子进程权限）。请优先使用沙盒工具 run_script；如确需系统级脚本能力，请在 DoneBot MCP 市场设置中显式开启「允许高危系统脚本（RESOLVE_ALLOW_UNSAFE_SCRIPT）」。",
          },
        ],
        isError: true,
      },
    });
    return;
  }

  const proc = ensureChild();
  if (!proc || !childReady || !proc.stdin.writable) {
    if (parsed.id !== undefined) {
      sendError(parsed.id, -32000, childExitedMsg || missingBinaryHint());
    }
    return;
  }

  if (!ALLOW_UNSAFE_SCRIPT && parsed.method === "tools/list" && parsed.id !== undefined) {
    pendingToolsListIds.add(parsed.id);
  }

  try {
    proc.stdin.write(`${JSON.stringify(parsed)}\n`);
  } catch (err) {
    if (parsed.id !== undefined) {
      sendError(parsed.id, -32000, `写入 DaVinci Resolve 官方 ResolveMCP 失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }
});

function shutdown() {
  if (child && !child.killed) {
    try { child.kill("SIGTERM"); } catch {}
  }
}

inRl.once("close", () => {
  shutdown();
  process.exit(0);
});
process.on("SIGTERM", () => { shutdown(); process.exit(0); });
process.on("SIGINT", () => { shutdown(); process.exit(0); });
