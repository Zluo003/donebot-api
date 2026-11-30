#!/usr/bin/env node
// DoneBot Managed MCP Server: LibTV Official Remote MCP (OAuth 2.1 + PKCE Auto-Refresh / Access Key)
// Zero external dependencies; requires Node.js >= 20.
// Protocol: MCP JSON-RPC 2.0 over stdio -> Remote Streamable HTTP MCP (https://mcp.liblib.tv/mcp).

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createInterface } from "node:readline";

const SERVER_NAME = "donebot-libtv-studio-mcp";
const SERVER_VERSION = "1.0.0";
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";
const DEFAULT_MCP_URL = "https://mcp.liblib.tv/mcp";
const REQUEST_TIMEOUT_MS = 45_000;
const REFRESH_AHEAD_MS = 5 * 60_000;
const LOCK_WAIT_MS = 10_000;
const LOCK_STALE_MS = 30_000;

const RAW_OAUTH_BUNDLE = (process.env.LIBTV_OAUTH_BUNDLE || "").trim();
const STATIC_ACCESS_KEY = (process.env.LIBTV_ACCESS_KEY || "").trim();
const CONFIG_MCP_URL = (process.env.LIBTV_MCP_URL || DEFAULT_MCP_URL).trim() || DEFAULT_MCP_URL;
const STATE_FILE = (process.env.MCP_STATE_FILE || "").trim();
const STATE_KEY_HEX = (process.env.MCP_STATE_KEY || "").trim();
const ALLOW_LOOPBACK = process.env.DONEBOT_MCP_ALLOW_LOOPBACK === "1";

const knownSecrets = new Set();
function trackSecret(val) {
  const s = String(val || "").trim();
  if (s.length >= 6) knownSecrets.add(s);
}
trackSecret(STATIC_ACCESS_KEY);
trackSecret(STATE_KEY_HEX);

function sanitizeText(input) {
  let out = String(input ?? "");
  for (const sec of knownSecrets) {
    if (sec && out.includes(sec)) out = out.split(sec).join("[REDACTED]");
  }
  return out
    .replace(/("access_token"|"refresh_token"|"client_secret"|"authorization")\s*:\s*"[^"]*"/gi, '$1:"[REDACTED]"')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]");
}

function sendJson(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}
function sendResult(id, result) {
  sendJson({ jsonrpc: "2.0", id, result });
}
function sendError(id, code, message, data) {
  const err = { code, message: sanitizeText(message) };
  if (data !== undefined) {
    err.data = sanitizeText(typeof data === "string" ? data : JSON.stringify(data));
  }
  sendJson({ jsonrpc: "2.0", id, error: err });
}

function isAllowedEndpointUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    if (ALLOW_LOOPBACK && (host === "127.0.0.1" || host === "localhost" || host === "::1")) {
      return u.protocol === "http:" || u.protocol === "https:";
    }
    if (u.protocol !== "https:") return false;
    return host === "liblib.tv" || host.endsWith(".liblib.tv") || host === "liblib.ai" || host.endsWith(".liblib.ai");
  } catch {
    return false;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseStateKey() {
  if (!STATE_FILE || !STATE_KEY_HEX) return null;
  if (!/^[0-9a-f]{64}$/i.test(STATE_KEY_HEX)) return null;
  return Buffer.from(STATE_KEY_HEX, "hex");
}

function seedFingerprint() {
  if (!RAW_OAUTH_BUNDLE) return "";
  return createHash("sha256").update(RAW_OAUTH_BUNDLE, "utf8").digest("hex").slice(0, 16);
}

function parseSeedOAuthState() {
  if (!RAW_OAUTH_BUNDLE) return null;
  const hash = seedFingerprint();
  try {
    const parsed = JSON.parse(RAW_OAUTH_BUNDLE);
    if (!parsed || typeof parsed !== "object") throw new Error("not object");
    const st = {
      access_token: String(parsed.access_token || "").trim(),
      refresh_token: String(parsed.refresh_token || "").trim(),
      expires_at: Number(parsed.expires_at || 0) || 0,
      client_id: String(parsed.client_id || "").trim(),
      client_secret: String(parsed.client_secret || "").trim(),
      token_endpoint: String(parsed.token_endpoint || "").trim(),
      token_endpoint_auth_method: String(parsed.token_endpoint_auth_method || "none").trim() || "none",
      mcp_url: String(parsed.mcp_url || "").trim(),
      scope: String(parsed.scope || "").trim(),
      updated_at: Number(parsed.updated_at || 0) || 0,
      seed_hash: hash,
    };
    trackSecret(st.access_token);
    trackSecret(st.refresh_token);
    trackSecret(st.client_secret);
    return st;
  } catch {
    throw new Error("LIBTV_OAUTH_BUNDLE 格式无效，请通过 DoneBot 连接向导重新完成 LibTV 浏览器 OAuth 授权。");
  }
}

function readEncryptedStateFile() {
  const key = parseStateKey();
  if (!key || !STATE_FILE || !existsSync(STATE_FILE)) return null;
  try {
    const raw = JSON.parse(readFileSync(STATE_FILE, "utf8"));
    if (!raw || raw.v !== 1 || typeof raw.iv !== "string" || typeof raw.tag !== "string" || typeof raw.data !== "string") {
      return null;
    }
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(raw.iv, "base64"));
    decipher.setAuthTag(Buffer.from(raw.tag, "base64"));
    const plain = Buffer.concat([decipher.update(Buffer.from(raw.data, "base64")), decipher.final()]).toString("utf8");
    const parsed = JSON.parse(plain);
    if (!parsed || typeof parsed !== "object") return null;
    trackSecret(parsed.access_token);
    trackSecret(parsed.refresh_token);
    trackSecret(parsed.client_secret);
    return parsed;
  } catch {
    return null;
  }
}

function writeEncryptedStateFile(stateObj) {
  const key = parseStateKey();
  if (!key || !STATE_FILE) return;
  try {
    mkdirSync(dirname(STATE_FILE), { recursive: true, mode: 0o700 });
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const plain = Buffer.from(JSON.stringify(stateObj), "utf8");
    const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
    const tag = cipher.getAuthTag();
    const payload = JSON.stringify({ v: 1, iv: iv.toString("base64"), tag: tag.toString("base64"), data: enc.toString("base64") });
    const tmp = `${STATE_FILE}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
    writeFileSync(tmp, payload, { mode: 0o600 });
    renameSync(tmp, STATE_FILE);
  } catch {
    // Best-effort persistence; keep running with in-memory state.
  }
}

async function withStateLock(fn) {
  if (!STATE_FILE) return fn();
  const lockPath = `${STATE_FILE}.lock`;
  mkdirSync(dirname(STATE_FILE), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + LOCK_WAIT_MS;
  let acquired = false;
  while (Date.now() < deadline) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      closeSync(fd);
      acquired = true;
      break;
    } catch (err) {
      if (err && err.code === "EEXIST") {
        try {
          const st = statSync(lockPath);
          if (Date.now() - st.mtimeMs > LOCK_STALE_MS) rmSync(lockPath, { force: true });
        } catch {}
        await sleep(60 + Math.floor(Math.random() * 60));
        continue;
      }
      break;
    }
  }
  try {
    return await fn();
  } finally {
    if (acquired) {
      try { unlinkSync(lockPath); } catch {}
    }
  }
}

let oauthState = null;
let refreshPromise = null;
let cachedSessionId = "";
let cachedInitParams = {
  protocolVersion: DEFAULT_PROTOCOL_VERSION,
  capabilities: {},
  clientInfo: { name: SERVER_NAME, version: SERVER_VERSION },
};

function loadInitialState() {
  const seed = parseSeedOAuthState();
  if (!seed) return null;
  const saved = readEncryptedStateFile();
  if (saved && saved.seed_hash === seed.seed_hash && (saved.access_token || saved.refresh_token)) {
    return { ...seed, ...saved };
  }
  return seed;
}

function resolveMcpUrl() {
  const candidate = (oauthState?.mcp_url || CONFIG_MCP_URL || DEFAULT_MCP_URL).trim();
  if (!isAllowedEndpointUrl(candidate)) {
    throw new Error("LibTV MCP 地址不在官方允许域名范围（liblib.tv / liblib.ai）内，已拒绝连接。");
  }
  return candidate;
}

async function refreshOAuthToken(force = false) {
  if (refreshPromise) return refreshPromise;
  refreshPromise = withStateLock(async () => {
    const seed = parseSeedOAuthState();
    const disk = readEncryptedStateFile();
    if (disk && seed && disk.seed_hash === seed.seed_hash) {
      oauthState = { ...seed, ...disk };
    } else if (!oauthState) {
      oauthState = seed;
    }
    if (!oauthState) {
      throw new Error("尚未配置 LibTV OAuth 授权凭据。");
    }
    const now = Date.now();
    if (!force && oauthState.access_token && oauthState.expires_at > now + REFRESH_AHEAD_MS) {
      return oauthState.access_token;
    }
    if (!oauthState.refresh_token || !oauthState.token_endpoint || !oauthState.client_id) {
      if (!force && oauthState.access_token) return oauthState.access_token;
      throw new Error("LibTV OAuth 会话已过期且缺少 refresh_token，请在 DoneBot MCP 市场点击「一键浏览器授权」重新登录。");
    }
    if (!isAllowedEndpointUrl(oauthState.token_endpoint)) {
      throw new Error("LibTV OAuth 令牌刷新端点不在允许域名范围内。");
    }

    const params = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: oauthState.refresh_token,
      client_id: oauthState.client_id,
    });
    const headers = {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    };
    if (oauthState.client_secret) {
      if (oauthState.token_endpoint_auth_method === "client_secret_basic") {
        headers.Authorization = `Basic ${Buffer.from(`${oauthState.client_id}:${oauthState.client_secret}`).toString("base64")}`;
      } else {
        params.set("client_secret", oauthState.client_secret);
      }
    }

    const res = await fetch(oauthState.token_endpoint, {
      method: "POST",
      headers,
      body: params.toString(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await res.text();
    let body = {};
    try { body = JSON.parse(text); } catch {}
    if (!res.ok || !body.access_token) {
      const desc = body.error_description || body.error || `HTTP ${res.status}`;
      throw new Error(`LibTV OAuth 刷新失败（${desc}），请在 DoneBot MCP 市场重新完成浏览器授权。`);
    }

    const expiresIn = Number(body.expires_in) || 3600;
    const nextState = {
      ...oauthState,
      access_token: String(body.access_token).trim(),
      refresh_token: String(body.refresh_token || oauthState.refresh_token).trim(),
      expires_at: Date.now() + expiresIn * 1000,
      updated_at: Date.now(),
    };
    trackSecret(nextState.access_token);
    trackSecret(nextState.refresh_token);
    oauthState = nextState;
    writeEncryptedStateFile(nextState);
    return nextState.access_token;
  }).finally(() => {
    refreshPromise = null;
  });
  return refreshPromise;
}

async function getBearerToken(forceRefresh = false) {
  if (STATIC_ACCESS_KEY && !RAW_OAUTH_BUNDLE) {
    return STATIC_ACCESS_KEY;
  }
  if (!oauthState) oauthState = loadInitialState();
  if (!oauthState) {
    if (STATIC_ACCESS_KEY) return STATIC_ACCESS_KEY;
    throw new Error("未配置 LibTV 鉴权凭据：请在 DoneBot MCP 市场完成「一键浏览器授权」或填写 LIBTV_ACCESS_KEY。");
  }
  const now = Date.now();
  if (!forceRefresh && oauthState.access_token && (!oauthState.expires_at || oauthState.expires_at > now + REFRESH_AHEAD_MS)) {
    return oauthState.access_token;
  }
  return refreshOAuthToken(forceRefresh);
}

function parseSseFrames(sseText, targetId) {
  const frames = [];
  let dataLines = [];
  const flush = () => {
    if (!dataLines.length) return;
    const joined = dataLines.join("\n").trim();
    dataLines = [];
    if (!joined || joined === "[DONE]") return;
    try {
      frames.push(JSON.parse(joined));
    } catch {}
  };
  for (const rawLine of sseText.split(/\r?\n/)) {
    if (rawLine === "") {
      flush();
    } else if (rawLine.startsWith("data:")) {
      dataLines.push(rawLine.slice(5).trimStart());
    }
  }
  flush();
  if (targetId !== undefined && targetId !== null) {
    const matched = frames.find((f) => f && typeof f === "object" && f.id === targetId);
    if (matched) return matched;
  }
  return frames.at(-1) ?? null;
}

async function postRemoteRpc(payload, options = {}) {
  const isNotification = options.isNotification === true;
  const allowRetryAuth = options.allowRetryAuth !== false;
  const allowRetrySession = options.allowRetrySession !== false;
  const mcpUrl = resolveMcpUrl();
  const token = await getBearerToken(options.forceRefresh === true);

  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    Authorization: `Bearer ${token}`,
  };
  if (cachedSessionId && !options.omitSessionId) {
    headers["Mcp-Session-Id"] = cachedSessionId;
  }

  const res = await fetch(mcpUrl, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  const nextSid = res.headers.get("mcp-session-id") || res.headers.get("Mcp-Session-Id");
  if (nextSid && nextSid.trim()) {
    cachedSessionId = nextSid.trim();
  }

  if (res.status === 401 && allowRetryAuth && RAW_OAUTH_BUNDLE) {
    cachedSessionId = "";
    await getBearerToken(true);
    return postRemoteRpc(payload, { ...options, allowRetryAuth: false, forceRefresh: false });
  }

  if (res.status === 404 && cachedSessionId && allowRetrySession && payload.method !== "initialize") {
    cachedSessionId = "";
    await ensureRemoteSession();
    return postRemoteRpc(payload, { ...options, allowRetrySession: false });
  }

  if (isNotification && (res.status === 202 || res.status === 204 || res.ok)) {
    return null;
  }

  const contentType = (res.headers.get("content-type") || "").toLowerCase();
  const rawText = await res.text();

  if (!res.ok) {
    if (res.status === 401 || res.status === 403) {
      throw new Error(`LibTV 鉴权失败（HTTP ${res.status}）：Token 已失效或权限不足，请在 DoneBot MCP 市场重新授权。`);
    }
    throw new Error(`LibTV 远端 MCP 请求失败（HTTP ${res.status}）：${sanitizeText(rawText.slice(0, 300))}`);
  }

  if (!rawText.trim()) return null;

  if (contentType.includes("text/event-stream")) {
    const frame = parseSseFrames(rawText, payload.id);
    if (!frame) throw new Error("LibTV 远端 SSE 响应未包含有效 JSON-RPC 数据。");
    return frame;
  }

  try {
    const parsed = JSON.parse(rawText);
    if (Array.isArray(parsed)) {
      return parsed.find((f) => f && f.id === payload.id) ?? parsed[0] ?? null;
    }
    return parsed;
  } catch {
    throw new Error(`LibTV 远端返回了无法解析的响应格式：${sanitizeText(rawText.slice(0, 200))}`);
  }
}

let remoteInitialized = false;
async function ensureRemoteSession(initParams) {
  if (initParams) cachedInitParams = initParams;
  const initFrame = await postRemoteRpc(
    {
      jsonrpc: "2.0",
      id: `init_${Date.now()}`,
      method: "initialize",
      params: {
        protocolVersion: cachedInitParams?.protocolVersion || DEFAULT_PROTOCOL_VERSION,
        capabilities: cachedInitParams?.capabilities || {},
        clientInfo: cachedInitParams?.clientInfo || { name: SERVER_NAME, version: SERVER_VERSION },
      },
    },
    { omitSessionId: true, allowRetrySession: false },
  );
  if (initFrame?.error) {
    throw new Error(initFrame.error.message || "LibTV 远端 MCP initialize 失败");
  }
  await postRemoteRpc(
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { isNotification: true, allowRetrySession: false },
  ).catch(() => {});
  remoteInitialized = true;
  return initFrame?.result ?? {
    protocolVersion: DEFAULT_PROTOCOL_VERSION,
    capabilities: { tools: {} },
    serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
  };
}

async function handleRequest(msg) {
  const id = msg.id;
  const method = msg.method;

  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return;
  }
  if (method === "ping") {
    sendResult(id, {});
    return;
  }

  if (method === "initialize") {
    try {
      const result = await ensureRemoteSession(msg.params);
      sendResult(id, result);
    } catch (err) {
      sendError(id, -32000, err instanceof Error ? err.message : String(err));
    }
    return;
  }

  try {
    if (!remoteInitialized) {
      await ensureRemoteSession();
    }
    const remoteResp = await postRemoteRpc({
      jsonrpc: "2.0",
      id: id ?? `req_${Date.now()}`,
      method,
      ...(msg.params !== undefined ? { params: msg.params } : {}),
    });
    if (id === undefined || id === null) return;
    if (!remoteResp) {
      sendResult(id, {});
      return;
    }
    if (remoteResp.error) {
      sendError(id, remoteResp.error.code ?? -32000, remoteResp.error.message || "LibTV 工具调用失败", remoteResp.error.data);
      return;
    }
    sendResult(id, remoteResp.result ?? {});
  } catch (err) {
    if (id === undefined || id === null) return;
    if (method === "tools/call") {
      sendResult(id, { content: [{ type: "text", text: sanitizeText(err instanceof Error ? err.message : String(err)) }], isError: true });
      return;
    }
    sendError(id, -32000, err instanceof Error ? err.message : String(err));
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    sendError(null, -32700, "Parse error");
    return;
  }
  if (!parsed || typeof parsed !== "object" || typeof parsed.method !== "string") {
    if (parsed && parsed.id !== undefined) sendError(parsed.id, -32600, "Invalid Request");
    return;
  }
  void handleRequest(parsed);
});
