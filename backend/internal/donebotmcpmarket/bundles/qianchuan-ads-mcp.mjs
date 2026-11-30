#!/usr/bin/env node
// DoneBot Managed MCP Server: OceanEngine Qianchuan Ads OpenAPI v1.0
// Zero external dependencies; requires Node.js >= 20.
// Protocol: MCP JSON-RPC 2.0 over stdio (newline-delimited JSON).

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createInterface } from "node:readline";

const SERVER_NAME = "donebot-qianchuan-ads-mcp";
const SERVER_VERSION = "1.0.0";
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const REQUEST_TIMEOUT_MS = 25_000;
const REFRESH_AHEAD_MS = 5 * 60_000;
const LOCK_WAIT_MS = 10_000;
const LOCK_STALE_MS = 30_000;

const APP_ID = (process.env.QIANCHUAN_APP_ID || "").trim();
const APP_SECRET = (process.env.QIANCHUAN_APP_SECRET || "").trim();
const RAW_TOKEN_BUNDLE = (process.env.QIANCHUAN_TOKEN_BUNDLE || "").trim();
const DEFAULT_ADVERTISER_ID = (process.env.QIANCHUAN_ADVERTISER_ID || "").trim();
const BASE_URL = ((process.env.QIANCHUAN_BASE_URL || "https://api.oceanengine.com").trim() || "https://api.oceanengine.com").replace(/\/+$/, "");
const STATE_FILE = (process.env.MCP_STATE_FILE || "").trim();
const STATE_KEY_HEX = (process.env.MCP_STATE_KEY || "").trim();

const TOKEN_EXPIRED_CODES = new Set([40102, 40105, 40108, 40109]);

const ERROR_CODE_HINTS = {
  40001: "请求参数格式或取值不符合千川接口规范，请核对日期范围、计划 ID 或字段名。",
  40002: "当前应用或广告主暂无该接口权限，请在巨量开放平台补充开通对应千川 API 权限并重新授权。",
  40007: "千川接口调用频率超限，请稍后重试。",
  40102: "Access Token 已过期或失效，系统已尝试自动刷新；若持续报错说明 Refresh Token 已失效，请在 MCP 市场重新授权。",
  40105: "Access Token 无效或已被撤销，请在 MCP 市场重新完成千川 OAuth 授权。",
  40107: "Refresh Token 已过期或被其他端刷新作废，请在 MCP 市场重新完成千川 OAuth 授权。",
  40108: "Refresh Token 无效，请在 MCP 市场重新完成千川 OAuth 授权。",
  40110: "应用尚未获得该广告主授权，请先调用 qianchuan_list_advertisers 核对已授权广告主 ID。",
};

const knownSecrets = new Set();
if (APP_SECRET.length >= 4) knownSecrets.add(APP_SECRET);
if (STATE_KEY_HEX.length >= 4) knownSecrets.add(STATE_KEY_HEX);

function trackSecret(val) {
  const s = String(val || "").trim();
  if (s.length >= 6) knownSecrets.add(s);
}

function sanitizeText(input) {
  let out = String(input ?? "");
  for (const sec of knownSecrets) {
    if (sec && out.includes(sec)) {
      out = out.split(sec).join("[REDACTED]");
    }
  }
  out = out
    .replace(/("secret"|"app_secret"|"access_token"|"refresh_token")\s*:\s*"[^"]*"/gi, '$1:"[REDACTED]"')
    .replace(/([?&](?:secret|access_token|refresh_token)=)[^&\s]+/gi, "$1[REDACTED]");
  return out;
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

function toolSuccess(payload) {
  const text = typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
  return { content: [{ type: "text", text }], isError: false };
}

function toolError(err) {
  const msg = err instanceof Error ? err.message : String(err);
  return { content: [{ type: "text", text: sanitizeText(msg) }], isError: true };
}

function parseIdValue(raw) {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  const s = String(raw ?? "").trim();
  if (!s) return "";
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    if (Number.isSafeInteger(n)) return n;
  }
  return s;
}

function resolveAdvertiserId(argVal) {
  const raw = argVal !== undefined && argVal !== null && String(argVal).trim() !== ""
    ? String(argVal).trim()
    : DEFAULT_ADVERTISER_ID;
  if (!raw) {
    throw new Error("未提供 advertiser_id，且未配置默认广告主 QIANCHUAN_ADVERTISER_ID。可先调用 qianchuan_list_advertisers 查看已授权广告主。");
  }
  return parseIdValue(raw);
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
  if (!RAW_TOKEN_BUNDLE) return "";
  return createHash("sha256").update(RAW_TOKEN_BUNDLE, "utf8").digest("hex").slice(0, 16);
}

function parseSeedTokenState() {
  if (!RAW_TOKEN_BUNDLE) {
    return { access_token: "", access_token_expires_at: 0, refresh_token: "", refresh_token_expires_at: 0, updated_at: 0, seed_hash: "" };
  }
  const hash = seedFingerprint();
  if (RAW_TOKEN_BUNDLE.startsWith("{")) {
    try {
      const parsed = JSON.parse(RAW_TOKEN_BUNDLE);
      if (parsed && typeof parsed === "object") {
        const st = {
          access_token: String(parsed.access_token || "").trim(),
          access_token_expires_at: Number(parsed.access_token_expires_at || 0) || 0,
          refresh_token: String(parsed.refresh_token || "").trim(),
          refresh_token_expires_at: Number(parsed.refresh_token_expires_at || 0) || 0,
          updated_at: Number(parsed.updated_at || 0) || 0,
          seed_hash: hash,
        };
        trackSecret(st.access_token);
        trackSecret(st.refresh_token);
        return st;
      }
    } catch {
      throw new Error("QIANCHUAN_TOKEN_BUNDLE 格式无效（JSON 解析失败），请重新通过 OAuth 换取或粘贴有效 Refresh Token。");
    }
  }
  // Plain refresh_token string fallback
  trackSecret(RAW_TOKEN_BUNDLE);
  return {
    access_token: "",
    access_token_expires_at: 0,
    refresh_token: RAW_TOKEN_BUNDLE,
    refresh_token_expires_at: 0,
    updated_at: 0,
    seed_hash: hash,
  };
}

function readEncryptedState() {
  const key = parseStateKey();
  if (!key || !STATE_FILE || !existsSync(STATE_FILE)) return null;
  try {
    const raw = readFileSync(STATE_FILE, "utf8");
    const env = JSON.parse(raw);
    if (!env || env.v !== 1 || typeof env.iv !== "string" || typeof env.tag !== "string" || typeof env.data !== "string") {
      return null;
    }
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(env.iv, "base64"));
    decipher.setAuthTag(Buffer.from(env.tag, "base64"));
    const plain = Buffer.concat([decipher.update(Buffer.from(env.data, "base64")), decipher.final()]).toString("utf8");
    const parsed = JSON.parse(plain);
    if (!parsed || typeof parsed !== "object") return null;
    trackSecret(parsed.access_token);
    trackSecret(parsed.refresh_token);
    return parsed;
  } catch {
    return null;
  }
}

function writeEncryptedState(stateObj) {
  const key = parseStateKey();
  if (!key || !STATE_FILE) return;
  mkdirSync(dirname(STATE_FILE), { recursive: true, mode: 0o700 });
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const plain = Buffer.from(JSON.stringify(stateObj), "utf8");
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  const payload = JSON.stringify({
    v: 1,
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    data: encrypted.toString("base64"),
  });
  const tmpPath = `${STATE_FILE}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(tmpPath, payload, { mode: 0o600 });
    renameSync(tmpPath, STATE_FILE);
  } catch (err) {
    try { rmSync(tmpPath, { force: true }); } catch {}
    throw err;
  }
}

async function withStateFileLock(fn) {
  if (!STATE_FILE || !parseStateKey()) {
    return fn();
  }
  mkdirSync(dirname(STATE_FILE), { recursive: true, mode: 0o700 });
  const lockPath = `${STATE_FILE}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  let acquired = false;

  while (!acquired) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      writeFileSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }));
      closeSync(fd);
      acquired = true;
    } catch (err) {
      if (!err || err.code !== "EEXIST") {
        throw err;
      }
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {}
      if (Date.now() >= deadline) {
        try { unlinkSync(lockPath); } catch {}
        throw new Error("等待千川 Token 刷新锁超时，请稍后重试。");
      }
      await sleep(60);
    }
  }

  try {
    return await fn();
  } finally {
    try { unlinkSync(lockPath); } catch {}
  }
}

let memoryState = null;
let inFlightRefresh = null;

function loadLatestTokenState() {
  const seed = parseSeedTokenState();
  const persisted = readEncryptedState();
  if (persisted && persisted.seed_hash === seed.seed_hash && persisted.refresh_token) {
    memoryState = persisted;
    return persisted;
  }
  if (memoryState && memoryState.seed_hash === seed.seed_hash && memoryState.refresh_token) {
    return memoryState;
  }
  memoryState = seed;
  return seed;
}

function isAccessTokenUsable(state, nowMs = Date.now()) {
  if (!state || !state.access_token) return false;
  if (!state.access_token_expires_at) return true;
  return state.access_token_expires_at - REFRESH_AHEAD_MS > nowMs;
}

class QianchuanApiError extends Error {
  constructor(message, { apiCode = 0, httpStatus = 0 } = {}) {
    super(message);
    this.name = "QianchuanApiError";
    this.apiCode = apiCode;
    this.httpStatus = httpStatus;
  }
}

async function fetchJsonWithTimeout(url, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    const rawText = await res.text();
    let parsed = null;
    if (rawText) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = { raw: rawText };
      }
    }
    return { status: res.status, ok: res.ok, rawText, data: parsed && typeof parsed === "object" ? parsed : {} };
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new Error(`巨量千川接口请求超时（>${REQUEST_TIMEOUT_MS / 1000}s），请检查网络连接。`);
    }
    throw err instanceof Error ? err : new Error(String(err));
  } finally {
    clearTimeout(timer);
  }
}

async function refreshAccessTokenLocked(previousAccessToken) {
  if (!APP_ID || !APP_SECRET) {
    throw new Error("未配置 QIANCHUAN_APP_ID 或 QIANCHUAN_APP_SECRET，请先在 MCP 市场填写巨量千川应用凭据。");
  }
  return withStateFileLock(async () => {
    const latest = loadLatestTokenState();
    // Another concurrent process already refreshed the token; reuse it without invalidating its refresh_token.
    if (latest.access_token && latest.access_token !== previousAccessToken && isAccessTokenUsable(latest)) {
      memoryState = latest;
      return latest;
    }
    if (!latest.refresh_token) {
      throw new Error("缺少千川 refresh_token，请在 MCP 市场完成 OAuth 授权后重试。");
    }

    const res = await fetchJsonWithTimeout(`${BASE_URL}/open_api/oauth2/refresh_token/`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        app_id: parseIdValue(APP_ID),
        secret: APP_SECRET,
        refresh_token: latest.refresh_token,
      }),
    });
    const apiCode = Number(res.data?.code ?? -1);
    if (!res.ok || apiCode !== 0 || !res.data?.data?.access_token) {
      const hint = ERROR_CODE_HINTS[apiCode] ? `（${ERROR_CODE_HINTS[apiCode]}）` : "";
      const msg = res.data?.message || res.rawText || `HTTP ${res.status}`;
      throw new QianchuanApiError(
        `千川刷新 Token 失败（code=${apiCode}）：${sanitizeText(msg)}${hint}`,
        { apiCode, httpStatus: res.status },
      );
    }

    const d = res.data.data;
    const nowMs = Date.now();
    const accessExpiresIn = Number(d.expires_in ?? 86_400) || 86_400;
    const refreshExpiresIn = Number(d.refresh_token_expires_in ?? 2_592_000) || 2_592_000;
    const nextState = {
      access_token: String(d.access_token).trim(),
      access_token_expires_at: nowMs + accessExpiresIn * 1000,
      refresh_token: String(d.refresh_token || latest.refresh_token).trim(),
      refresh_token_expires_at: nowMs + refreshExpiresIn * 1000,
      updated_at: nowMs,
      seed_hash: latest.seed_hash || seedFingerprint(),
    };
    trackSecret(nextState.access_token);
    trackSecret(nextState.refresh_token);
    writeEncryptedState(nextState);
    memoryState = nextState;
    return nextState;
  });
}

async function ensureAccessToken(forceRefresh = false, previousAccessToken = "") {
  const current = loadLatestTokenState();
  if (!forceRefresh && isAccessTokenUsable(current)) {
    return current.access_token;
  }
  if (!inFlightRefresh) {
    inFlightRefresh = refreshAccessTokenLocked(previousAccessToken || (forceRefresh ? current.access_token : "")).finally(() => {
      inFlightRefresh = null;
    });
  }
  const updated = await inFlightRefresh;
  return updated.access_token;
}

function buildQueryString(params) {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null || v === "") continue;
    if (typeof v === "object") {
      sp.set(k, JSON.stringify(v));
    } else {
      sp.set(k, String(v));
    }
  }
  const qs = sp.toString();
  return qs ? `?${qs}` : "";
}

async function callQianchuanApi({ method = "GET", path, query, body, authMode = "header" }) {
  if (!APP_ID || !APP_SECRET || !RAW_TOKEN_BUNDLE) {
    throw new Error("未完整配置巨量千川凭据（QIANCHUAN_APP_ID / QIANCHUAN_APP_SECRET / QIANCHUAN_TOKEN_BUNDLE）。");
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await ensureAccessToken(false);
    const headers = { "Content-Type": "application/json" };
    const effectiveQuery = { ...(query || {}) };
    if (authMode === "oauth_query") {
      effectiveQuery.app_id = APP_ID;
      effectiveQuery.secret = APP_SECRET;
      effectiveQuery.access_token = token;
    } else {
      headers["Access-Token"] = token;
    }

    const qs = buildQueryString(effectiveQuery);
    const url = `${BASE_URL}${path}${qs}`;
    const fetchOpts = { method, headers };
    if (method !== "GET" && body !== undefined) {
      fetchOpts.body = JSON.stringify(body);
    }

    const res = await fetchJsonWithTimeout(url, fetchOpts);
    const apiCode = Number(res.data?.code ?? (res.ok ? 0 : -1));
    if (attempt === 0 && (res.status === 401 || TOKEN_EXPIRED_CODES.has(apiCode))) {
      await ensureAccessToken(true, token);
      continue;
    }
    if (!res.ok || apiCode !== 0) {
      const hint = ERROR_CODE_HINTS[apiCode] ? `（${ERROR_CODE_HINTS[apiCode]}）` : "";
      const msg = res.data?.message || res.rawText || `HTTP ${res.status}`;
      throw new QianchuanApiError(
        `巨量千川返回错误（code=${apiCode}）：${sanitizeText(msg)}${hint}`,
        { apiCode, httpStatus: res.status },
      );
    }
    return res.data?.data !== undefined ? res.data.data : res.data;
  }
  throw new Error("巨量千川接口重试后仍失败。");
}

async function verifyCredentialsOnInit() {
  const data = await callQianchuanApi({
    method: "GET",
    path: "/open_api/oauth2/advertiser/get/",
    authMode: "oauth_query",
  });
  const list = Array.isArray(data?.list) ? data.list : [];
  if (DEFAULT_ADVERTISER_ID && list.length > 0) {
    const matched = list.some((item) => String(item?.advertiser_id ?? "") === DEFAULT_ADVERTISER_ID);
    if (!matched) {
      throw new Error(`默认广告主 ID（${DEFAULT_ADVERTISER_ID}）不在当前 OAuth 已授权广告主列表中，请核对广告主 ID 或重新勾选授权。`);
    }
  }
}

function cleanObject(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (v !== undefined && v !== null && v !== "") out[k] = v;
  }
  return out;
}

function assertAllowedOptStatus(optStatus) {
  const normalized = String(optStatus || "").trim().toUpperCase();
  if (normalized === "DELETE") {
    throw new Error("安全策略禁止通过 MCP 删除巨量千川推广计划（仅允许 ENABLE 开启或 DISABLE 暂停）。");
  }
  if (normalized !== "ENABLE" && normalized !== "DISABLE") {
    throw new Error(`无效的状态指令 "${optStatus}"，仅支持 ENABLE（开启）或 DISABLE（暂停）。`);
  }
  return normalized;
}

const DEFAULT_REPORT_FIELDS = [
  "stat_cost",
  "show_cnt",
  "click_cnt",
  "ctr",
  "cpc_platform",
  "pay_order_count",
  "pay_order_amount",
  "prepay_and_pay_order_roi",
];

const DEFAULT_UNI_REPORT_FIELDS = [
  "stat_cost",
  "total_pay_order_count_for_roi2",
  "total_pay_order_gmv_for_roi2",
  "total_prepay_and_pay_order_roi2",
];

const TOOLS = [
  {
    name: "qianchuan_list_advertisers",
    description: "查询当前 OAuth 已授权的巨量千川广告主账户列表与有效状态（L0 只读）。",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "qianchuan_get_wallet",
    description: "查询千川广告主资金钱包余额、通用/竞价/品牌余额与今日消耗（L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        advertiser_id: { type: "string", description: "千川广告主 ID（留空使用默认广告主）" },
      },
    },
  },
  {
    name: "qianchuan_get_account_budget",
    description: "查询千川广告主账户级日预算设置与预算模式（L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        advertiser_id: { type: "string", description: "千川广告主 ID（留空使用默认广告主）" },
      },
    },
  },
  {
    name: "qianchuan_get_advertiser_report",
    description: "查询千川账户级投放效果报表（消耗、展示、点击、成交订单、成交 GMV、支付 ROI 等，L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["start_date", "end_date"],
      properties: {
        advertiser_id: { type: "string", description: "千川广告主 ID（留空使用默认广告主）" },
        start_date: { type: "string", description: "开始日期，格式 YYYY-MM-DD" },
        end_date: { type: "string", description: "结束日期，格式 YYYY-MM-DD" },
        fields: { type: "array", items: { type: "string" }, description: "查询指标字段列表，留空返回核心消耗/点击/GMV/ROI 指标" },
        filtering: { type: "object", description: "可选筛选条件对象（如 marketing_goal、order_platform 等）" },
      },
    },
  },
  {
    name: "qianchuan_list_uni_promotions",
    description: "查询千川全域推广（直播全域 / 商品全域）计划列表与状态（L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        advertiser_id: { type: "string", description: "千川广告主 ID（留空使用默认广告主）" },
        marketing_goal: { type: "string", description: "营销目标：LIVE_PROM_GOODS（直播全域，默认）或 VIDEO_PROM_GOODS（商品全域）" },
        start_time: { type: "string", description: "开始时间，格式 YYYY-MM-DD HH:MM:SS（可选）" },
        end_time: { type: "string", description: "结束时间，格式 YYYY-MM-DD HH:MM:SS（可选）" },
        filtering: { type: "object", description: "筛选条件对象（如 status、search_keyword 等，可选）" },
        page: { type: "integer", minimum: 1, description: "页码，默认 1" },
        page_size: { type: "integer", minimum: 1, maximum: 100, description: "每页数量，默认 20" },
      },
    },
  },
  {
    name: "qianchuan_get_uni_promotion_detail",
    description: "查询单个全域推广计划的详细配置、预算、ROI 目标与关联抖音号/商品（L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["ad_id"],
      properties: {
        advertiser_id: { type: "string", description: "千川广告主 ID（留空使用默认广告主）" },
        ad_id: { type: "string", description: "全域推广计划 ID" },
      },
    },
  },
  {
    name: "qianchuan_get_uni_promotion_report",
    description: "查询全域推广投放数据报表（整体消耗、整体支付 GMV、整体支付 ROI、成交单数，L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["start_date", "end_date"],
      properties: {
        advertiser_id: { type: "string", description: "千川广告主 ID（留空使用默认广告主）" },
        start_date: { type: "string", description: "开始日期，格式 YYYY-MM-DD" },
        end_date: { type: "string", description: "结束日期，格式 YYYY-MM-DD" },
        marketing_goal: { type: "string", description: "营销目标：LIVE_PROM_GOODS（默认）或 VIDEO_PROM_GOODS" },
        lab_ad_type: { type: "string", description: "托管类型（可选，如 LAB_AD_TYPE_ALL）" },
        fields: { type: "array", items: { type: "string" }, description: "查询指标列表（留空返回整体消耗/订单/GMV/ROI2）" },
        filtering: { type: "object", description: "筛选条件（可选）" },
      },
    },
  },
  {
    name: "qianchuan_list_ads",
    description: "查询千川标准推广计划列表、预算、出价与投放状态（L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        advertiser_id: { type: "string", description: "千川广告主 ID（留空使用默认广告主）" },
        filtering: { type: "object", description: "筛选条件对象（如 status、marketing_goal、ad_name、ids 等）" },
        page: { type: "integer", minimum: 1, description: "页码，默认 1" },
        page_size: { type: "integer", minimum: 1, maximum: 100, description: "每页数量，默认 20" },
      },
    },
  },
  {
    name: "qianchuan_get_ad_report",
    description: "查询标准推广计划级投放数据报表（L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["start_date", "end_date"],
      properties: {
        advertiser_id: { type: "string", description: "千川广告主 ID（留空使用默认广告主）" },
        start_date: { type: "string", description: "开始日期，格式 YYYY-MM-DD" },
        end_date: { type: "string", description: "结束日期，格式 YYYY-MM-DD" },
        fields: { type: "array", items: { type: "string" }, description: "指标列表（留空返回核心指标）" },
        filtering: { type: "object", description: "筛选条件（如 ad_ids、marketing_goal 等）" },
        order_field: { type: "string", description: "排序指标（如 stat_cost，可选）" },
        order_type: { type: "string", description: "排序方向：DESC 或 ASC（可选）" },
        page: { type: "integer", minimum: 1, description: "页码，默认 1" },
        page_size: { type: "integer", minimum: 1, maximum: 100, description: "每页条数，默认 20" },
      },
    },
  },
  {
    name: "qianchuan_get_creative_report",
    description: "查询千川广告创意/短视频素材效果报表，辅助排查高转化素材与衰减素材（L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["start_date", "end_date"],
      properties: {
        advertiser_id: { type: "string", description: "千川广告主 ID（留空使用默认广告主）" },
        start_date: { type: "string", description: "开始日期，格式 YYYY-MM-DD" },
        end_date: { type: "string", description: "结束日期，格式 YYYY-MM-DD" },
        fields: { type: "array", items: { type: "string" }, description: "指标列表（留空返回核心指标）" },
        filtering: { type: "object", description: "筛选条件（如 creative_ids、ad_ids 等）" },
        order_field: { type: "string", description: "排序指标（可选）" },
        order_type: { type: "string", description: "排序方向：DESC 或 ASC（可选）" },
        page: { type: "integer", minimum: 1, description: "页码，默认 1" },
        page_size: { type: "integer", minimum: 1, maximum: 100, description: "每页条数，默认 20" },
      },
    },
  },
  {
    name: "qianchuan_update_ad_status",
    description: "开启或暂停千川标准推广计划（仅支持 ENABLE / DISABLE，严禁删除计划，L1 写入）。",
    inputSchema: {
      type: "object",
      required: ["ad_ids", "opt_status"],
      properties: {
        advertiser_id: { type: "string", description: "千川广告主 ID（留空使用默认广告主）" },
        ad_ids: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 10, description: "标准计划 ID 列表（最多 10 个）" },
        opt_status: { type: "string", enum: ["ENABLE", "DISABLE"], description: "ENABLE=开启投放 / DISABLE=暂停投放" },
      },
    },
  },
  {
    name: "qianchuan_update_uni_promotion_status",
    description: "开启或暂停千川全域推广计划（仅支持 ENABLE / DISABLE，严禁删除计划，L1 写入）。",
    inputSchema: {
      type: "object",
      required: ["ad_ids", "opt_status"],
      properties: {
        advertiser_id: { type: "string", description: "千川广告主 ID（留空使用默认广告主）" },
        ad_ids: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 10, description: "全域推广计划 ID 列表（最多 10 个）" },
        opt_status: { type: "string", enum: ["ENABLE", "DISABLE"], description: "ENABLE=开启投放 / DISABLE=暂停投放" },
      },
    },
  },
  {
    name: "qianchuan_update_ad_budget",
    description: "修改千川标准推广计划预算金额（单位：元，L2 涉及资金消耗）。执行前请核对计划 ID 与新预算。",
    inputSchema: {
      type: "object",
      required: ["updates"],
      properties: {
        advertiser_id: { type: "string", description: "千川广告主 ID（留空使用默认广告主）" },
        updates: {
          type: "array",
          minItems: 1,
          maxItems: 10,
          description: "待调整预算的计划列表",
          items: {
            type: "object",
            required: ["ad_id", "budget"],
            properties: {
              ad_id: { type: "string", description: "标准计划 ID" },
              budget: { type: "number", minimum: 100, description: "调整后的预算（元，千川通常要求 >= 100 或 >= 300）" },
            },
          },
        },
      },
    },
  },
  {
    name: "qianchuan_update_uni_roi_goal",
    description: "修改千川全域推广计划的整体支付 ROI 目标（L2 涉及真实投放消耗与出价）。执行前请人工核对目标值。",
    inputSchema: {
      type: "object",
      required: ["updates"],
      properties: {
        advertiser_id: { type: "string", description: "千川广告主 ID（留空使用默认广告主）" },
        updates: {
          type: "array",
          minItems: 1,
          maxItems: 10,
          description: "待修改 ROI 目标的全域计划列表",
          items: {
            type: "object",
            required: ["ad_id", "roi2_goal"],
            properties: {
              ad_id: { type: "string", description: "全域推广计划 ID" },
              roi2_goal: { type: "number", minimum: 0.01, maximum: 100, description: "新的整体支付 ROI 目标（如 2.5 表示 ROI 2.5）" },
            },
          },
        },
      },
    },
  },
];

async function handleToolCall(name, args) {
  switch (name) {
    case "qianchuan_list_advertisers": {
      return toolSuccess(
        await callQianchuanApi({
          method: "GET",
          path: "/open_api/oauth2/advertiser/get/",
          authMode: "oauth_query",
        }),
      );
    }

    case "qianchuan_get_wallet": {
      const advertiser_id = resolveAdvertiserId(args.advertiser_id);
      return toolSuccess(
        await callQianchuanApi({
          method: "GET",
          path: "/open_api/v1.0/qianchuan/finance/wallet/get/",
          query: { advertiser_id },
        }),
      );
    }

    case "qianchuan_get_account_budget": {
      const advertiser_id = resolveAdvertiserId(args.advertiser_id);
      return toolSuccess(
        await callQianchuanApi({
          method: "GET",
          path: "/open_api/v1.0/qianchuan/account/budget/get/",
          query: { advertiser_id },
        }),
      );
    }

    case "qianchuan_get_advertiser_report": {
      const advertiser_id = resolveAdvertiserId(args.advertiser_id);
      const start_date = String(args.start_date || "").trim();
      const end_date = String(args.end_date || "").trim();
      if (!start_date || !end_date) throw new Error("start_date 与 end_date 均为必填项（YYYY-MM-DD）。");
      const fields = Array.isArray(args.fields) && args.fields.length > 0 ? args.fields : DEFAULT_REPORT_FIELDS;
      return toolSuccess(
        await callQianchuanApi({
          method: "GET",
          path: "/open_api/v1.0/qianchuan/report/advertiser/get/",
          query: cleanObject({
            advertiser_id,
            start_date,
            end_date,
            fields,
            filtering: args.filtering && typeof args.filtering === "object" ? args.filtering : undefined,
          }),
        }),
      );
    }

    case "qianchuan_list_uni_promotions": {
      const advertiser_id = resolveAdvertiserId(args.advertiser_id);
      const marketing_goal = String(args.marketing_goal || "LIVE_PROM_GOODS").trim();
      return toolSuccess(
        await callQianchuanApi({
          method: "GET",
          path: "/open_api/v1.0/qianchuan/uni_promotion/list/",
          query: cleanObject({
            advertiser_id,
            marketing_goal,
            start_time: args.start_time,
            end_time: args.end_time,
            filtering: args.filtering && typeof args.filtering === "object" ? args.filtering : undefined,
            page: Number.isInteger(args.page) ? args.page : 1,
            page_size: Number.isInteger(args.page_size) ? args.page_size : 20,
          }),
        }),
      );
    }

    case "qianchuan_get_uni_promotion_detail": {
      const advertiser_id = resolveAdvertiserId(args.advertiser_id);
      const ad_id = parseIdValue(args.ad_id);
      if (!ad_id) throw new Error("ad_id 不能为空。");
      return toolSuccess(
        await callQianchuanApi({
          method: "GET",
          path: "/open_api/v1.0/qianchuan/uni_promotion/ad/detail/",
          query: { advertiser_id, ad_id },
        }),
      );
    }

    case "qianchuan_get_uni_promotion_report": {
      const advertiser_id = resolveAdvertiserId(args.advertiser_id);
      const start_date = String(args.start_date || "").trim();
      const end_date = String(args.end_date || "").trim();
      if (!start_date || !end_date) throw new Error("start_date 与 end_date 均为必填项（YYYY-MM-DD）。");
      const fields = Array.isArray(args.fields) && args.fields.length > 0 ? args.fields : DEFAULT_UNI_REPORT_FIELDS;
      return toolSuccess(
        await callQianchuanApi({
          method: "GET",
          path: "/open_api/v1.0/qianchuan/report/uni_promotion/get/",
          query: cleanObject({
            advertiser_id,
            start_date,
            end_date,
            marketing_goal: String(args.marketing_goal || "LIVE_PROM_GOODS").trim(),
            lab_ad_type: args.lab_ad_type,
            fields,
            filtering: args.filtering && typeof args.filtering === "object" ? args.filtering : undefined,
          }),
        }),
      );
    }

    case "qianchuan_list_ads": {
      const advertiser_id = resolveAdvertiserId(args.advertiser_id);
      const filtering = args.filtering && typeof args.filtering === "object"
        ? args.filtering
        : { marketing_goal: "VIDEO_PROM_GOODS" };
      return toolSuccess(
        await callQianchuanApi({
          method: "GET",
          path: "/open_api/v1.0/qianchuan/ad/list/",
          query: cleanObject({
            advertiser_id,
            filtering,
            page: Number.isInteger(args.page) ? args.page : 1,
            page_size: Number.isInteger(args.page_size) ? args.page_size : 20,
          }),
        }),
      );
    }

    case "qianchuan_get_ad_report": {
      const advertiser_id = resolveAdvertiserId(args.advertiser_id);
      const start_date = String(args.start_date || "").trim();
      const end_date = String(args.end_date || "").trim();
      if (!start_date || !end_date) throw new Error("start_date 与 end_date 均为必填项（YYYY-MM-DD）。");
      const fields = Array.isArray(args.fields) && args.fields.length > 0 ? args.fields : DEFAULT_REPORT_FIELDS;
      return toolSuccess(
        await callQianchuanApi({
          method: "GET",
          path: "/open_api/v1.0/qianchuan/report/ad/get/",
          query: cleanObject({
            advertiser_id,
            start_date,
            end_date,
            fields,
            filtering: args.filtering && typeof args.filtering === "object" ? args.filtering : undefined,
            order_field: args.order_field,
            order_type: args.order_type,
            page: Number.isInteger(args.page) ? args.page : 1,
            page_size: Number.isInteger(args.page_size) ? args.page_size : 20,
          }),
        }),
      );
    }

    case "qianchuan_get_creative_report": {
      const advertiser_id = resolveAdvertiserId(args.advertiser_id);
      const start_date = String(args.start_date || "").trim();
      const end_date = String(args.end_date || "").trim();
      if (!start_date || !end_date) throw new Error("start_date 与 end_date 均为必填项（YYYY-MM-DD）。");
      const fields = Array.isArray(args.fields) && args.fields.length > 0 ? args.fields : DEFAULT_REPORT_FIELDS;
      return toolSuccess(
        await callQianchuanApi({
          method: "GET",
          path: "/open_api/v1.0/qianchuan/report/creative/get/",
          query: cleanObject({
            advertiser_id,
            start_date,
            end_date,
            fields,
            filtering: args.filtering && typeof args.filtering === "object" ? args.filtering : undefined,
            order_field: args.order_field,
            order_type: args.order_type,
            page: Number.isInteger(args.page) ? args.page : 1,
            page_size: Number.isInteger(args.page_size) ? args.page_size : 20,
          }),
        }),
      );
    }

    case "qianchuan_update_ad_status": {
      const advertiser_id = resolveAdvertiserId(args.advertiser_id);
      if (!Array.isArray(args.ad_ids) || args.ad_ids.length === 0) {
        throw new Error("ad_ids 不能为空数组。");
      }
      const opt_status = assertAllowedOptStatus(args.opt_status);
      const ad_ids = args.ad_ids.map(parseIdValue).filter(Boolean);
      return toolSuccess(
        await callQianchuanApi({
          method: "POST",
          path: "/open_api/v1.0/qianchuan/ad/status/update/",
          body: { advertiser_id, ad_ids, opt_status },
        }),
      );
    }

    case "qianchuan_update_uni_promotion_status": {
      const advertiser_id = resolveAdvertiserId(args.advertiser_id);
      if (!Array.isArray(args.ad_ids) || args.ad_ids.length === 0) {
        throw new Error("ad_ids 不能为空数组。");
      }
      const opt_status = assertAllowedOptStatus(args.opt_status);
      const ad_ids = args.ad_ids.map(parseIdValue).filter(Boolean);
      return toolSuccess(
        await callQianchuanApi({
          method: "POST",
          path: "/open_api/v1.0/qianchuan/uni_promotion/ad/status/update/",
          body: { advertiser_id, ad_ids, opt_status },
        }),
      );
    }

    case "qianchuan_update_ad_budget": {
      const advertiser_id = resolveAdvertiserId(args.advertiser_id);
      if (!Array.isArray(args.updates) || args.updates.length === 0) {
        throw new Error("updates 不能为空数组。");
      }
      const data = args.updates.map((entry) => {
        const ad_id = parseIdValue(entry?.ad_id);
        const budget = Number(entry?.budget);
        if (!ad_id) throw new Error("updates 每项必须包含有效 ad_id。");
        if (!Number.isFinite(budget) || budget <= 0) throw new Error("budget 必须为大于 0 的数字（元）。");
        return { ad_id, budget };
      });
      return toolSuccess(
        await callQianchuanApi({
          method: "POST",
          path: "/open_api/v1.0/qianchuan/ad/budget/update/",
          body: { advertiser_id, data },
        }),
      );
    }

    case "qianchuan_update_uni_roi_goal": {
      const advertiser_id = resolveAdvertiserId(args.advertiser_id);
      if (!Array.isArray(args.updates) || args.updates.length === 0) {
        throw new Error("updates 不能为空数组。");
      }
      const roi2_goal_updates = args.updates.map((entry) => {
        const ad_id = parseIdValue(entry?.ad_id);
        const roi2_goal = Number(entry?.roi2_goal);
        if (!ad_id) throw new Error("updates 每项必须包含有效 ad_id。");
        if (!Number.isFinite(roi2_goal) || roi2_goal <= 0) throw new Error("roi2_goal 必须为大于 0 的数字。");
        return { ad_id, roi2_goal };
      });
      return toolSuccess(
        await callQianchuanApi({
          method: "POST",
          path: "/open_api/v1.0/qianchuan/uni_promotion/ad/roi2_goal/update/",
          body: { advertiser_id, roi2_goal_updates },
        }),
      );
    }

    default:
      return null;
  }
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    if (msg && msg.id !== undefined) {
      sendError(msg.id, -32600, "Invalid Request");
    }
    return;
  }

  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  if (method === "notifications/initialized" || method.startsWith("notifications/")) {
    return;
  }

  if (method === "initialize") {
    if (process.env.DONEBOT_MCP_VERIFY_ON_INIT === "1") {
      try {
        await verifyCredentialsOnInit();
      } catch (err) {
        sendError(id, -32001, err instanceof Error ? err.message : String(err));
        return;
      }
    }
    const clientProtocol = params && typeof params.protocolVersion === "string" && params.protocolVersion.trim()
      ? params.protocolVersion.trim()
      : DEFAULT_PROTOCOL_VERSION;
    sendResult(id, {
      protocolVersion: clientProtocol,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
    });
    return;
  }

  if (method === "ping") {
    if (!isNotification) sendResult(id, {});
    return;
  }

  if (method === "tools/list") {
    if (!isNotification) sendResult(id, { tools: TOOLS });
    return;
  }

  if (method === "tools/call") {
    if (isNotification) return;
    const toolName = params && typeof params.name === "string" ? params.name : "";
    const toolArgs = params && params.arguments && typeof params.arguments === "object" ? params.arguments : {};
    if (!toolName) {
      sendError(id, -32602, "Missing tool name");
      return;
    }
    try {
      const result = await handleToolCall(toolName, toolArgs);
      if (result === null) {
        sendError(id, -32602, `Unknown tool: ${toolName}`);
        return;
      }
      sendResult(id, result);
    } catch (err) {
      sendResult(id, toolError(err));
    }
    return;
  }

  if (!isNotification) {
    sendError(id, -32601, `Method not found: ${method}`);
  }
}

const rl = createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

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
  handleMessage(parsed).catch((err) => {
    if (parsed && parsed.id !== undefined && parsed.id !== null) {
      sendError(parsed.id, -32603, err instanceof Error ? err.message : String(err));
    } else {
      process.stderr.write(`[${SERVER_NAME}] ${sanitizeText(err instanceof Error ? err.message : String(err))}\n`);
    }
  });
});

process.stdin.resume();
