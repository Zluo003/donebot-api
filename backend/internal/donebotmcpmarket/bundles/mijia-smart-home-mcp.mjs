#!/usr/bin/env node
// DoneBot Managed MCP Server: Xiaomi Mi Home (MIoT Cloud + RC4-drop1024 + miot-spec)
// Zero external dependencies; requires Node.js >= 20.
// Security invariant: ALL write / control / action / scene operations targeting smart door locks
// are hard-blocked (fail-closed). Read-only status queries for locks remain allowed.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createInterface } from "node:readline";

const SERVER_NAME = "donebot-mijia-smart-home-mcp";
const SERVER_VERSION = "1.0.0";
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const REQUEST_TIMEOUT_MS = 20_000;
const LOCK_WAIT_MS = 10_000;
const LOCK_STALE_MS = 30_000;
const DEVICE_CACHE_TTL_MS = 60_000;
const XIAOMI_JSON_PREFIX = "&&&START&&&";
const MIJIA_UA = "Android-7.1.1-1.0.0-ONEPLUS A3010-136-1234567890123456 APP/xiaomi.smarthome APPV/62830";

const REGION_HOSTS = {
  cn: "https://api.io.mi.com",
  sg: "https://sg.api.io.mi.com",
  us: "https://us.api.io.mi.com",
  de: "https://de.api.io.mi.com",
  ru: "https://ru.api.io.mi.com",
  i2: "https://i2.api.io.mi.com",
};

const RAW_AUTH_JSON = (process.env.MIJIA_AUTH_JSON || "").trim();
const REGION = (process.env.MIJIA_REGION || "cn").trim().toLowerCase() || "cn";
const API_BASE_URL = ((process.env.MIJIA_API_BASE_URL || REGION_HOSTS[REGION] || REGION_HOSTS.cn).trim()).replace(/\/+$/, "");
const ACCOUNT_BASE_URL = ((process.env.MIJIA_ACCOUNT_BASE_URL || "https://account.xiaomi.com").trim()).replace(/\/+$/, "");
const SPEC_BASE_URL = ((process.env.MIJIA_SPEC_BASE_URL || "https://miot-spec.org").trim()).replace(/\/+$/, "");
const ALLOW_LOOPBACK_REDIRECTS = Boolean(process.env.MIJIA_ACCOUNT_BASE_URL || process.env.MIJIA_API_BASE_URL);
const STATE_FILE = (process.env.MCP_STATE_FILE || "").trim();
const STATE_KEY_HEX = (process.env.MCP_STATE_KEY || "").trim();

const knownSecrets = new Set();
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
  out = out.replace(/("passToken"|"serviceToken"|"ssecurity"|"YetAnotherServiceToken")\s*:\s*"[^"]*"/gi, '$1:"[REDACTED]"');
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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function stripXiaomiPrefix(text) {
  const trimmed = String(text || "").trim();
  return trimmed.startsWith(XIAOMI_JSON_PREFIX) ? trimmed.slice(XIAOMI_JSON_PREFIX.length).trim() : trimmed;
}

function isAllowedXiaomiUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "https:" && !(ALLOW_LOOPBACK_REDIRECTS && u.protocol === "http:")) return false;
    const host = u.hostname.toLowerCase();
    if (ALLOW_LOOPBACK_REDIRECTS && (host === "127.0.0.1" || host === "localhost" || host === "::1")) return true;
    return host === "mi.com" || host.endsWith(".mi.com") || host === "xiaomi.com" || host.endsWith(".xiaomi.com");
  } catch {
    return false;
  }
}

function extractSetCookieValue(headers, cookieName) {
  const list = typeof headers.getSetCookie === "function"
    ? headers.getSetCookie()
    : (headers.get("set-cookie") ? [headers.get("set-cookie")] : []);
  const prefix = `${cookieName}=`;
  for (const entry of list) {
    const parts = String(entry).split(/,(?=\s*[A-Za-z0-9_.-]+=)/);
    for (const part of parts) {
      const seg = part.trim().split(";")[0]?.trim() || "";
      if (seg.startsWith(prefix)) {
        const val = seg.slice(prefix.length).trim();
        if (val) return val;
      }
    }
  }
  return "";
}

// --- Encrypted Runtime State (AES-256-GCM) ---

function parseStateKey() {
  if (!STATE_FILE || !STATE_KEY_HEX) return null;
  if (!/^[0-9a-f]{64}$/i.test(STATE_KEY_HEX)) return null;
  return Buffer.from(STATE_KEY_HEX, "hex");
}

function seedFingerprint() {
  if (!RAW_AUTH_JSON) return "";
  return createHash("sha256").update(RAW_AUTH_JSON, "utf8").digest("hex").slice(0, 16);
}

function parseSeedAuthState() {
  if (!RAW_AUTH_JSON) {
    throw new Error("未配置米家登录凭据（MIJIA_AUTH_JSON），请先在 MCP 市场点击生成二维码并使用米家 App 扫码授权。");
  }
  let parsed;
  try {
    parsed = JSON.parse(RAW_AUTH_JSON);
  } catch {
    throw new Error("MIJIA_AUTH_JSON 格式无效，请重新通过米家 App 扫码授权。");
  }
  const st = {
    userId: String(parsed?.userId ?? "").trim(),
    cUserId: String(parsed?.cUserId ?? "").trim(),
    passToken: String(parsed?.passToken ?? "").trim(),
    ssecurity: String(parsed?.ssecurity ?? "").trim(),
    serviceToken: String(parsed?.serviceToken ?? "").trim(),
    deviceId: String(parsed?.deviceId ?? "DONEBOTMIJIA0001").trim(),
    updatedAt: Number(parsed?.updatedAt ?? 0) || 0,
    seed_hash: seedFingerprint(),
  };
  if (!st.userId || !st.ssecurity || !st.serviceToken) {
    throw new Error("米家登录凭据缺少 userId / ssecurity / serviceToken，请重新扫码授权。");
  }
  trackSecret(st.passToken);
  trackSecret(st.ssecurity);
  trackSecret(st.serviceToken);
  return st;
}

function readEncryptedState() {
  const key = parseStateKey();
  if (!key || !STATE_FILE || !existsSync(STATE_FILE)) return null;
  try {
    const env = JSON.parse(readFileSync(STATE_FILE, "utf8"));
    if (!env || env.v !== 1 || typeof env.iv !== "string" || typeof env.tag !== "string" || typeof env.data !== "string") {
      return null;
    }
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(env.iv, "base64"));
    decipher.setAuthTag(Buffer.from(env.tag, "base64"));
    const plain = Buffer.concat([decipher.update(Buffer.from(env.data, "base64")), decipher.final()]).toString("utf8");
    const parsed = JSON.parse(plain);
    if (!parsed || typeof parsed !== "object") return null;
    trackSecret(parsed.passToken);
    trackSecret(parsed.ssecurity);
    trackSecret(parsed.serviceToken);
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
  const encrypted = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(stateObj), "utf8")), cipher.final()]);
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
  if (!STATE_FILE || !parseStateKey()) return fn();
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
      if (!err || err.code !== "EEXIST") throw err;
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {}
      if (Date.now() >= deadline) {
        try { unlinkSync(lockPath); } catch {}
        throw new Error("等待米家会话刷新锁超时，请稍后重试。");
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

let memoryAuth = null;
let inFlightRefresh = null;

function loadLatestAuth() {
  const seed = parseSeedAuthState();
  const persisted = readEncryptedState();
  if (persisted && persisted.seed_hash === seed.seed_hash && persisted.serviceToken && persisted.ssecurity) {
    memoryAuth = persisted;
    return persisted;
  }
  if (memoryAuth && memoryAuth.seed_hash === seed.seed_hash && memoryAuth.serviceToken && memoryAuth.ssecurity) {
    return memoryAuth;
  }
  memoryAuth = seed;
  return seed;
}

// --- MIoT Cloud RC4-drop1024 + Signed Nonce Protocol ---

function rc4Drop1024(keyBuf, dataBuf) {
  const s = new Uint8Array(256);
  for (let i = 0; i < 256; i++) s[i] = i;
  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j + s[i] + keyBuf[i % keyBuf.length]) & 255;
    const tmp = s[i];
    s[i] = s[j];
    s[j] = tmp;
  }
  let i = 0;
  j = 0;
  // Drop first 1024 bytes of keystream
  for (let k = 0; k < 1024; k++) {
    i = (i + 1) & 255;
    j = (j + s[i]) & 255;
    const tmp = s[i];
    s[i] = s[j];
    s[j] = tmp;
  }
  const out = Buffer.allocUnsafe(dataBuf.length);
  for (let idx = 0; idx < dataBuf.length; idx++) {
    i = (i + 1) & 255;
    j = (j + s[i]) & 255;
    const tmp = s[i];
    s[i] = s[j];
    s[j] = tmp;
    out[idx] = dataBuf[idx] ^ s[(s[i] + s[j]) & 255];
  }
  return out;
}

function generateNonce() {
  const rand8 = randomBytes(8);
  const ts4 = Buffer.alloc(4);
  ts4.writeUInt32BE(Math.floor(Date.now() / 60_000) >>> 0, 0);
  return Buffer.concat([rand8, ts4]).toString("base64");
}

function generateSignedNonce(ssecurityBase64, nonceBase64) {
  return createHash("sha256")
    .update(Buffer.from(ssecurityBase64, "base64"))
    .update(Buffer.from(nonceBase64, "base64"))
    .digest("base64");
}

function generateEncSignature(uriPath, method, signedNonce, paramsObj) {
  const sigPath = uriPath.startsWith("/app/") ? uriPath.slice(4) : uriPath;
  const parts = [method.toUpperCase(), sigPath];
  const keys = Object.keys(paramsObj).sort();
  for (const k of keys) {
    parts.push(`${k}=${paramsObj[k]}`);
  }
  parts.push(signedNonce);
  return createHash("sha1").update(parts.join("&"), "utf8").digest("base64");
}

function buildEncryptedFormBody(uriPath, ssecurity, payloadObj) {
  const nonce = generateNonce();
  const signedNonce = generateSignedNonce(ssecurity, nonce);
  const keyBuf = Buffer.from(signedNonce, "base64");
  const jsonStr = JSON.stringify(payloadObj);

  const plainParams = { data: jsonStr };
  const rc4HashPlain = generateEncSignature(uriPath, "POST", signedNonce, plainParams);

  const encData = rc4Drop1024(keyBuf, Buffer.from(jsonStr, "utf8")).toString("base64");
  const encHash = rc4Drop1024(keyBuf, Buffer.from(rc4HashPlain, "utf8")).toString("base64");
  const encParams = { data: encData, rc4_hash__: encHash };
  const signature = generateEncSignature(uriPath, "POST", signedNonce, encParams);

  const form = new URLSearchParams();
  form.set("data", encData);
  form.set("rc4_hash__", encHash);
  form.set("signature", signature);
  form.set("ssecurity", ssecurity);
  form.set("_nonce", nonce);
  return { formBody: form.toString(), keyBuf };
}

async function fetchWithTimeout(url, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new Error(`米家云端接口请求超时（>${REQUEST_TIMEOUT_MS / 1000}s），请检查网络连接。`);
    }
    throw err instanceof Error ? err : new Error(String(err));
  } finally {
    clearTimeout(timer);
  }
}

async function refreshServiceTokenLocked(previousServiceToken) {
  return withStateFileLock(async () => {
    const latest = loadLatestAuth();
    if (latest.serviceToken && latest.serviceToken !== previousServiceToken) {
      memoryAuth = latest;
      return latest;
    }
    if (!latest.passToken) {
      throw new Error("米家登录会话已过期且缺少 passToken，请在 MCP 市场重新扫码授权。");
    }
    const resp = await fetchWithTimeout(`${ACCOUNT_BASE_URL}/pass/serviceLogin?sid=xiaomiio&_json=true`, {
      method: "GET",
      headers: {
        "User-Agent": MIJIA_UA,
        Accept: "application/json, text/plain, */*",
        Cookie: `passToken=${latest.passToken}; userId=${latest.userId}; deviceId=${latest.deviceId}`,
      },
    });
    if (!resp.ok) {
      throw new Error(`米家静默续期失败（HTTP ${resp.status}），请在 MCP 市场重新扫码授权。`);
    }
    const parsed = JSON.parse(stripXiaomiPrefix(await resp.text()));
    if (Number(parsed?.code ?? -1) !== 0 || !parsed?.ssecurity || !parsed?.location) {
      throw new Error("米家登录态已失效，请在 MCP 市场重新使用米家 App 扫码授权。");
    }
    const location = String(parsed.location).trim();
    if (!isAllowedXiaomiUrl(location)) {
      throw new Error("米家静默续期返回了异常鉴权域名，已拒绝跳转。");
    }
    const stsResp = await fetchWithTimeout(location, {
      method: "GET",
      headers: { "User-Agent": MIJIA_UA },
      redirect: "manual",
    });
    const nextServiceToken = extractSetCookieValue(stsResp.headers, "serviceToken");
    if (!nextServiceToken) {
      throw new Error("米家静默续期未能获取新的 serviceToken，请重新扫码授权。");
    }

    const updated = {
      ...latest,
      passToken: String(parsed.passToken || latest.passToken).trim(),
      ssecurity: String(parsed.ssecurity).trim(),
      serviceToken: nextServiceToken,
      updatedAt: Date.now(),
    };
    trackSecret(updated.passToken);
    trackSecret(updated.ssecurity);
    trackSecret(updated.serviceToken);
    writeEncryptedState(updated);
    memoryAuth = updated;
    return updated;
  });
}

async function refreshServiceToken(previousServiceToken) {
  if (!inFlightRefresh) {
    inFlightRefresh = refreshServiceTokenLocked(previousServiceToken).finally(() => {
      inFlightRefresh = null;
    });
  }
  return inFlightRefresh;
}

async function callMiotApi(uriPath, payloadObj) {
  const normalizedPath = uriPath.startsWith("/") ? uriPath : `/${uriPath}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const auth = loadLatestAuth();
    const { formBody, keyBuf } = buildEncryptedFormBody(normalizedPath, auth.ssecurity, payloadObj);
    const cookie = [
      `userId=${auth.userId}`,
      auth.cUserId ? `cUserId=${auth.cUserId}` : "",
      `serviceToken=${auth.serviceToken}`,
      `YetAnotherServiceToken=${auth.serviceToken}`,
      "locale=zh_CN",
      "timezone=GMT+08:00",
      "is_daylight=0",
      "dst_offset=0",
      "channel=MI_APP_STORE",
    ].filter(Boolean).join("; ");

    const resp = await fetchWithTimeout(`${API_BASE_URL}${normalizedPath}`, {
      method: "POST",
      headers: {
        "User-Agent": MIJIA_UA,
        "x-xiaomi-protocal-flag-cli": "PROTOCAL-HTTP2",
        "MIOT-ENCRYPT-ALGORITHM": "ENCRYPT-RC4",
        "Accept-Encoding": "identity",
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: cookie,
      },
      body: formBody,
    });

    const rawText = (await resp.text()).trim();
    if (resp.status === 401) {
      if (attempt === 0) {
        await refreshServiceToken(auth.serviceToken);
        continue;
      }
      throw new Error("米家登录会话已失效（HTTP 401），请在 MCP 市场重新使用米家 App 扫码授权。");
    }

    let decodedText = rawText;
    if (rawText && !rawText.startsWith("{") && !rawText.startsWith("[")) {
      try {
        decodedText = rc4Drop1024(keyBuf, Buffer.from(rawText, "base64")).toString("utf8");
      } catch {
        throw new Error(`米家接口响应解密失败（HTTP ${resp.status}），可能是会话密钥失效，请重新扫码授权。`);
      }
    }

    let parsed;
    try {
      parsed = decodedText ? JSON.parse(decodedText) : {};
    } catch {
      throw new Error(`米家接口返回非 JSON 数据（HTTP ${resp.status}）。`);
    }

    const code = Number(parsed?.code ?? 0);
    const msg = String(parsed?.message || parsed?.desc || "");
    if (attempt === 0 && (code === -3 || code === 401 || /auth fail|unauthorized|token expired/i.test(msg))) {
      await refreshServiceToken(auth.serviceToken);
      continue;
    }
    if (!resp.ok || code !== 0) {
      throw new Error(`米家云端返回错误（code=${code}）：${sanitizeText(msg || `HTTP ${resp.status}`)}`);
    }
    return parsed?.result !== undefined ? parsed.result : parsed;
  }
  throw new Error("米家云端请求重试后仍失败。");
}

// --- Hard Security Policy: Door Lock Write Ban (Fail-Closed) ---

const LOCK_MODEL_PATTERN = /(^|[._-])(smart)?lock([._-]|$)|loock\./i;
const LOCK_NAME_PATTERN = /(门锁|智能锁|指纹锁|密码锁|人脸锁|防盗锁|door[\s_-]?lock|smart[\s_-]?lock)/i;
const LOCK_SCENE_NAME_PATTERN = /(开锁|解锁|开门|门锁|智能锁|unlock|open[\s_-]?door|door[\s_-]?lock)/i;
const LOCK_SPEC_DEVICE_PATTERN = /:device:(smart-?|door-?)?lock:/i;
const LOCK_SPEC_SERVICE_PATTERN = /:service:(smart-?|door-?)?lock:/i;
const LOCK_ACTION_PROP_PATTERN = /(^|:)(unlock|open-door|remote-unlock|ble-unlock|lock-door|one-time-password)(:|$)/i;

function isDoorLockDevice(device) {
  if (!device || typeof device !== "object") return false;
  const specType = String(device.spec_type || device.specType || "");
  const model = String(device.model || "");
  const name = String(device.name || "");
  const type = String(device.type || "");
  if (LOCK_SPEC_DEVICE_PATTERN.test(specType) || LOCK_SPEC_DEVICE_PATTERN.test(type)) return true;
  if (LOCK_MODEL_PATTERN.test(model)) return true;
  if (LOCK_NAME_PATTERN.test(name)) return true;
  return false;
}

function isLockRelatedSpec(spec) {
  if (!spec || typeof spec !== "object") return false;
  const urn = String(spec.type || "");
  if (LOCK_SPEC_DEVICE_PATTERN.test(urn)) return true;
  return false;
}

function isLockRelatedSpecTarget(spec, siid, { piid, aiid } = {}) {
  if (!spec || typeof spec !== "object") return false;
  if (isLockRelatedSpec(spec)) return true;
  const services = Array.isArray(spec.services) ? spec.services : [];
  const svc = services.find((s) => Number(s.iid) === Number(siid));
  if (!svc) return false;
  if (LOCK_SPEC_SERVICE_PATTERN.test(String(svc.type || ""))) return true;
  if (piid !== undefined) {
    const prop = (svc.properties || []).find((p) => Number(p.iid) === Number(piid));
    if (prop && LOCK_ACTION_PROP_PATTERN.test(String(prop.type || ""))) return true;
  }
  if (aiid !== undefined) {
    const act = (svc.actions || []).find((a) => Number(a.iid) === Number(aiid));
    if (act && LOCK_ACTION_PROP_PATTERN.test(String(act.type || ""))) return true;
  }
  return false;
}

function collectStringsDeep(value, bucket, depth = 0) {
  if (depth > 8 || value === null || value === undefined) return;
  if (typeof value === "string") {
    bucket.push(value);
    return;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    bucket.push(String(value));
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStringsDeep(item, bucket, depth + 1);
    return;
  }
  if (typeof value === "object") {
    for (const v of Object.values(value)) collectStringsDeep(v, bucket, depth + 1);
  }
}

function isLockRelatedScene(scene, deviceMap) {
  if (!scene || typeof scene !== "object") return true; // fail-closed
  const name = String(scene.name || "");
  if (LOCK_SCENE_NAME_PATTERN.test(name)) return true;

  const tokens = [];
  collectStringsDeep(scene, tokens);
  for (const tok of tokens) {
    const dev = deviceMap.get(tok);
    if (dev && isDoorLockDevice(dev)) return true;
    if (LOCK_MODEL_PATTERN.test(tok) || LOCK_SPEC_DEVICE_PATTERN.test(tok) || LOCK_SPEC_SERVICE_PATTERN.test(tok)) {
      return true;
    }
  }
  return false;
}

// --- Homes, Devices, Scenes & miot-spec Caches ---

let homesCache = null;
let devicesCache = { loadedAt: 0, list: [], byDid: new Map() };
let specInstancesIndex = null;
const specByUrnCache = new Map();

async function fetchHomes(force = false) {
  if (!force && homesCache) return homesCache;
  const result = await callMiotApi("/app/v2/homeroom/gethome", {
    fg: true,
    fetch_share: true,
    fetch_share_dev: true,
    limit: 300,
    app_ver: 7,
  });
  const homelist = Array.isArray(result?.homelist) ? result.homelist : [];
  homesCache = homelist.map((h) => ({
    id: String(h.id ?? ""),
    name: String(h.name ?? ""),
    uid: String(h.uid ?? ""),
    dids: Array.isArray(h.dids) ? h.dids.map(String) : [],
    rooms: Array.isArray(h.roomlist)
      ? h.roomlist.map((r) => ({
        id: String(r.id ?? ""),
        name: String(r.name ?? ""),
        dids: Array.isArray(r.dids) ? r.dids.map(String) : [],
      }))
      : [],
  }));
  return homesCache;
}

function attachHomeRoomMetadata(rawDevices, homes) {
  const roomByDid = new Map();
  const homeByDid = new Map();
  for (const h of homes) {
    for (const did of h.dids) homeByDid.set(did, { home_id: h.id, home_name: h.name });
    for (const r of h.rooms) {
      for (const did of r.dids) {
        homeByDid.set(did, { home_id: h.id, home_name: h.name });
        roomByDid.set(did, { room_id: r.id, room_name: r.name });
      }
    }
  }
  const seen = new Map();
  for (const d of rawDevices) {
    const did = String(d?.did ?? "").trim();
    if (!did || seen.has(did)) continue;
    const hInfo = homeByDid.get(did);
    const rInfo = roomByDid.get(did);
    const normalized = {
      did,
      name: String(d.name ?? ""),
      model: String(d.model ?? ""),
      spec_type: String(d.spec_type ?? ""),
      isOnline: Boolean(d.isOnline),
      home_id: hInfo?.home_id || String(d.home_id || ""),
      home_name: hInfo?.home_name || "",
      room_id: rInfo?.room_id || "",
      room_name: rInfo?.room_name || "",
      security_policy: isDoorLockDevice(d) ? "read_only_lock" : "normal",
    };
    seen.set(did, normalized);
  }
  return Array.from(seen.values());
}

async function fetchAllDevices(force = false) {
  if (!force && devicesCache.loadedAt > 0 && Date.now() - devicesCache.loadedAt < DEVICE_CACHE_TTL_MS) {
    return devicesCache;
  }
  const homes = await fetchHomes(force);
  const rawDevices = [];
  for (const h of homes) {
    let startDid = "";
    for (let page = 0; page < 10; page++) {
      const res = await callMiotApi("/app/v2/home/device_list_page", {
        home_owner: Number(h.uid) || h.uid,
        home_id: Number(h.id) || h.id,
        limit: 200,
        start_did: startDid,
        get_split_device: true,
        support_smart_home: true,
        accessKey: "IOS00026747c5acafc2",
        filter_id: "",
      });
      const list = Array.isArray(res?.list) ? res.list : [];
      for (const item of list) {
        rawDevices.push({ ...item, home_id: h.id });
      }
      if (!res?.has_more || !res?.next_start_did) break;
      startDid = String(res.next_start_did);
    }
  }
  // Fallback to legacy /app/home/device_list if homes had no devices
  if (rawDevices.length === 0) {
    try {
      const res = await callMiotApi("/app/home/device_list", { getVirtualModel: false, getHuamiDevices: 0 });
      if (Array.isArray(res?.list)) rawDevices.push(...res.list);
    } catch {}
  }
  const list = attachHomeRoomMetadata(rawDevices, homes);
  const byDid = new Map(list.map((d) => [d.did, d]));
  devicesCache = { loadedAt: Date.now(), list, byDid };
  return devicesCache;
}

async function resolveDeviceForWrite(did) {
  const cleanDid = String(did || "").trim();
  if (!cleanDid) throw new Error("did 不能为空。");
  let cache = await fetchAllDevices(false);
  let device = cache.byDid.get(cleanDid);
  if (!device) {
    cache = await fetchAllDevices(true);
    device = cache.byDid.get(cleanDid);
  }
  if (!device) {
    throw new Error(`未在当前米家账号的设备列表中找到 did="${cleanDid}"；为遵循门锁安全防护策略，拒绝向未知设备执行写入操作，请先调用 mijia_list_devices 确认设备。`);
  }
  if (isDoorLockDevice(device)) {
    throw new Error(`安全策略禁止对智能门锁「${device.name || device.model}」执行任何写入、控制或开锁操作（仅允许通过 mijia_get_properties 只读查询状态与电量）。`);
  }
  return device;
}

async function fetchSpecUrnForModel(model) {
  const cleanModel = String(model || "").trim();
  if (!cleanModel) return "";
  if (!specInstancesIndex) {
    const resp = await fetchWithTimeout(`${SPEC_BASE_URL}/miot-spec-v2/instances?status=all`, {
      method: "GET",
      headers: { Accept: "application/json" },
    });
    if (!resp.ok) throw new Error(`查询 miot-spec 模型索引失败（HTTP ${resp.status}）。`);
    const parsed = await resp.json();
    const map = new Map();
    for (const item of Array.isArray(parsed?.instances) ? parsed.instances : []) {
      const m = String(item?.model || "").trim();
      const t = String(item?.type || "").trim();
      if (!m || !t) continue;
      const existing = map.get(m);
      if (!existing || (item.status === "released" && existing.status !== "released")) {
        map.set(m, { type: t, status: item.status || "" });
      }
    }
    specInstancesIndex = map;
  }
  return specInstancesIndex.get(cleanModel)?.type || "";
}

async function fetchDeviceSpec(deviceOrModel) {
  let urn = typeof deviceOrModel === "object" ? String(deviceOrModel.spec_type || "").trim() : "";
  const model = typeof deviceOrModel === "object" ? String(deviceOrModel.model || "").trim() : String(deviceOrModel || "").trim();
  if (!urn && model) {
    urn = await fetchSpecUrnForModel(model);
  }
  if (!urn) {
    throw new Error(`未能找到设备型号 "${model}" 的 MIoT 物模型定义。`);
  }
  if (specByUrnCache.has(urn)) return specByUrnCache.get(urn);

  const resp = await fetchWithTimeout(`${SPEC_BASE_URL}/miot-spec-v2/instance?type=${encodeURIComponent(urn)}`, {
    method: "GET",
    headers: { Accept: "application/json" },
  });
  if (!resp.ok) {
    throw new Error(`获取 MIoT 物模型详情失败（HTTP ${resp.status}）。`);
  }
  const spec = await resp.json();
  specByUrnCache.set(urn, spec);
  return spec;
}

function summarizeSpec(spec) {
  const services = Array.isArray(spec?.services) ? spec.services : [];
  return {
    type: spec?.type || "",
    description: spec?.description || "",
    is_lock_device: isLockRelatedSpec(spec),
    services: services
      .filter((s) => !String(s.type || "").includes(":service:device-information:"))
      .map((s) => ({
        siid: s.iid,
        type: s.type,
        description: s.description,
        properties: (s.properties || []).map((p) => ({
          piid: p.iid,
          type: p.type,
          description: p.description,
          format: p.format,
          access: p.access,
          ...(p.unit ? { unit: p.unit } : {}),
          ...(p["value-range"] ? { value_range: p["value-range"] } : {}),
          ...(p["value-list"] ? { value_list: p["value-list"] } : {}),
        })),
        actions: (s.actions || []).map((a) => ({
          aiid: a.iid,
          type: a.type,
          description: a.description,
          in: a.in || [],
          out: a.out || [],
        })),
      })),
  };
}

function findWritableProp(spec, propKeywords) {
  const services = Array.isArray(spec?.services) ? spec.services : [];
  for (const svc of services) {
    if (String(svc.type || "").includes(":service:device-information:")) continue;
    for (const prop of svc.properties || []) {
      const access = Array.isArray(prop.access) ? prop.access : [];
      if (!access.includes("write")) continue;
      const pType = String(prop.type || "").toLowerCase();
      for (const kw of propKeywords) {
        if (pType.includes(`:property:${kw}:`)) {
          return { siid: svc.iid, piid: prop.iid, prop, svc };
        }
      }
    }
  }
  return null;
}

async function assertSpecAllowsWrite(device, siid, target) {
  try {
    const spec = await fetchDeviceSpec(device);
    if (isLockRelatedSpecTarget(spec, siid, target)) {
      throw new Error(`安全策略禁止对门锁相关物模型服务/动作执行写操作（did=${device.did}, siid=${siid}）。`);
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("安全策略禁止")) throw err;
    // If spec fetch fails (e.g. offline miot-spec.org), device-level lock check already passed.
  }
}

async function fetchAllScenes(homeIdFilter) {
  const homes = await fetchHomes(false);
  const targets = homeIdFilter ? homes.filter((h) => h.id === String(homeIdFilter)) : homes;
  const { byDid } = await fetchAllDevices(false);
  const out = [];
  for (const h of targets) {
    const res = await callMiotApi("/app/appgateway/miot/appsceneservice/AppSceneService/GetSceneList", {
      home_id: String(h.id),
    });
    const list = Array.isArray(res?.scene_info_list) ? res.scene_info_list : (Array.isArray(res?.list) ? res.list : []);
    for (const s of list) {
      const restricted = isLockRelatedScene(s, byDid);
      out.push({
        scene_id: String(s.scene_id ?? s.us_id ?? ""),
        name: String(s.name ?? ""),
        home_id: h.id,
        home_name: h.name,
        enable: s.enable !== false,
        restricted_lock_scene: restricted,
        raw: s,
      });
    }
  }
  return out;
}

async function verifyCredentialsOnInit() {
  const homes = await fetchHomes(true);
  if (!Array.isArray(homes)) {
    throw new Error("米家账号连接校验失败，未能读取家庭列表。");
  }
}

// --- Tool Definitions ---

const TOOLS = [
  {
    name: "mijia_list_homes",
    description: "获取当前米家账号下的全部家庭与房间列表（L0 只读）。",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "mijia_list_devices",
    description: "获取米家智能家居全屋设备列表（包含 did、名称、型号、在线状态、房间与安全策略标记，智能门锁自动标记为 read_only_lock，L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        home_id: { type: "string", description: "按家庭 ID 筛选（可选）" },
        room_name: { type: "string", description: "按房间名称模糊筛选（可选，如 客厅/卧室）" },
        keyword: { type: "string", description: "按设备名称或型号关键词筛选（可选，如 空调/灯/摄像头）" },
        only_online: { type: "boolean", description: "仅返回在线设备（可选）" },
      },
    },
  },
  {
    name: "mijia_get_device_spec",
    description: "查询指定设备的 MIoT 物模型定义（支持的 siid/piid 属性、可写性、取值范围与 aiid 动作，L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        did: { type: "string", description: "设备 did（与 model 二选一）" },
        model: { type: "string", description: "设备型号（如 yeelink.light.ceiling1，与 did 二选一）" },
      },
    },
  },
  {
    name: "mijia_get_properties",
    description: "批量读取米家设备的实时属性状态（如开关、温湿度、空气质量、摄像头状态，也支持只读查询智能门锁状态与电量，L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["properties"],
      properties: {
        properties: {
          type: "array",
          minItems: 1,
          maxItems: 30,
          description: "待查询属性列表",
          items: {
            type: "object",
            required: ["did", "siid", "piid"],
            properties: {
              did: { type: "string", description: "设备 did" },
              siid: { type: "integer", description: "MIoT Service ID" },
              piid: { type: "integer", description: "MIoT Property ID" },
            },
          },
        },
      },
    },
  },
  {
    name: "mijia_list_scenes",
    description: "获取米家家庭下的手动场景列表（涉及门锁或开锁的场景会自动标记 restricted_lock_scene=true 且禁止执行，L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        home_id: { type: "string", description: "按家庭 ID 筛选（可选）" },
      },
    },
  },
  {
    name: "mijia_control_device",
    description: "快捷控制常规智能家居设备（开关、亮度、色温、目标温度、空调模式、窗帘位置、摄像头隐私休眠等），自动匹配 MIoT 物模型属性。严禁对智能门锁执行写操作（L1 写入）。",
    inputSchema: {
      type: "object",
      required: ["did"],
      properties: {
        did: { type: "string", description: "目标设备 did（先从 mijia_list_devices 获取）" },
        on: { type: "boolean", description: "开关状态：true=打开 / false=关闭（可选）" },
        brightness: { type: "integer", minimum: 1, maximum: 100, description: "灯光亮度 1-100（可选）" },
        color_temperature: { type: "integer", minimum: 1000, maximum: 10000, description: "灯光色温 K，如 2700-6500（可选）" },
        target_temperature: { type: "number", minimum: 16, maximum: 32, description: "空调/暖气目标温度 ℃（可选）" },
        mode: { type: "integer", description: "设备运行模式枚举值（需结合 mijia_get_device_spec 确认，可选）" },
        target_position: { type: "integer", minimum: 0, maximum: 100, description: "窗帘目标开合百分比 0-100（可选）" },
      },
    },
  },
  {
    name: "mijia_set_properties",
    description: "按 MIoT 物模型精确设置一个或多个常规设备属性（did + siid + piid + value）。硬编码禁止对任何智能门锁执行写入（L1 写入）。",
    inputSchema: {
      type: "object",
      required: ["properties"],
      properties: {
        properties: {
          type: "array",
          minItems: 1,
          maxItems: 20,
          items: {
            type: "object",
            required: ["did", "siid", "piid", "value"],
            properties: {
              did: { type: "string", description: "目标设备 did" },
              siid: { type: "integer", description: "Service ID" },
              piid: { type: "integer", description: "Property ID" },
              value: { description: "要设置的属性值（布尔/数字/字符串）" },
            },
          },
        },
      },
    },
  },
  {
    name: "mijia_call_action",
    description: "调用常规设备的 MIoT 动作（如扫地机清扫/回充、小爱音箱播报文字、摄像头云台动作）。硬编码禁止对任何智能门锁执行动作或开锁（L1 写入）。",
    inputSchema: {
      type: "object",
      required: ["did", "siid", "aiid"],
      properties: {
        did: { type: "string", description: "目标设备 did" },
        siid: { type: "integer", description: "Service ID" },
        aiid: { type: "integer", description: "Action ID" },
        in: { type: "array", description: "动作输入参数列表（可选，默认 []）" },
      },
    },
  },
  {
    name: "mijia_run_scene",
    description: "执行指定的米家手动场景（如回家亮灯、观影模式、睡眠模式）。硬编码禁止触发任何关联智能门锁或包含开锁动作的场景（L1 写入）。",
    inputSchema: {
      type: "object",
      required: ["scene_id"],
      properties: {
        scene_id: { type: "string", description: "场景 ID（从 mijia_list_scenes 获取）" },
      },
    },
  },
];

async function handleToolCall(name, args) {
  switch (name) {
    case "mijia_list_homes": {
      const homes = await fetchHomes(true);
      return toolSuccess({ count: homes.length, homes });
    }

    case "mijia_list_devices": {
      const { list } = await fetchAllDevices(true);
      const homeId = String(args.home_id || "").trim();
      const roomName = String(args.room_name || "").trim().toLowerCase();
      const keyword = String(args.keyword || "").trim().toLowerCase();
      const onlyOnline = Boolean(args.only_online);

      const filtered = list.filter((d) => {
        if (homeId && d.home_id !== homeId) return false;
        if (roomName && !d.room_name.toLowerCase().includes(roomName)) return false;
        if (keyword && !d.name.toLowerCase().includes(keyword) && !d.model.toLowerCase().includes(keyword)) return false;
        if (onlyOnline && !d.isOnline) return false;
        return true;
      });
      return toolSuccess({ count: filtered.length, devices: filtered });
    }

    case "mijia_get_device_spec": {
      let target = null;
      if (args.did) {
        const { byDid } = await fetchAllDevices(false);
        target = byDid.get(String(args.did).trim());
        if (!target) {
          const refreshed = await fetchAllDevices(true);
          target = refreshed.byDid.get(String(args.did).trim());
        }
        if (!target) throw new Error(`未找到 did="${args.did}" 对应的设备。`);
      } else if (args.model) {
        target = String(args.model).trim();
      } else {
        throw new Error("请提供 did 或 model。");
      }
      const spec = await fetchDeviceSpec(target);
      return toolSuccess(summarizeSpec(spec));
    }

    case "mijia_get_properties": {
      if (!Array.isArray(args.properties) || args.properties.length === 0) {
        throw new Error("properties 不能为空数组。");
      }
      const params = args.properties.map((p) => {
        const did = String(p?.did || "").trim();
        const siid = Number(p?.siid);
        const piid = Number(p?.piid);
        if (!did || !Number.isInteger(siid) || !Number.isInteger(piid)) {
          throw new Error("每项属性必须包含有效的 did、整数 siid 与整数 piid。");
        }
        return { did, siid, piid };
      });
      return toolSuccess(await callMiotApi("/app/miotspec/prop/get", { params }));
    }

    case "mijia_list_scenes": {
      const scenes = await fetchAllScenes(args.home_id);
      return toolSuccess({
        count: scenes.length,
        scenes: scenes.map(({ raw: _raw, ...pub }) => pub),
      });
    }

    case "mijia_control_device": {
      const device = await resolveDeviceForWrite(args.did);
      const spec = await fetchDeviceSpec(device);
      if (isLockRelatedSpec(spec)) {
        throw new Error(`安全策略禁止对智能门锁「${device.name || device.model}」执行写入或开锁操作。`);
      }

      const propMutations = [];
      const mapping = [
        { argKey: "on", keywords: ["on", "switch-status"] },
        { argKey: "brightness", keywords: ["brightness"] },
        { argKey: "color_temperature", keywords: ["color-temperature"] },
        { argKey: "target_temperature", keywords: ["target-temperature"] },
        { argKey: "mode", keywords: ["mode"] },
        { argKey: "target_position", keywords: ["target-position"] },
      ];
      for (const item of mapping) {
        if (args[item.argKey] === undefined) continue;
        const found = findWritableProp(spec, item.keywords);
        if (!found) {
          throw new Error(`设备「${device.name}」的物模型未找到可写属性 ${item.argKey}，请先用 mijia_get_device_spec 查看精确的 siid/piid 后使用 mijia_set_properties。`);
        }
        if (isLockRelatedSpecTarget(spec, found.siid, { piid: found.piid })) {
          throw new Error("安全策略禁止修改门锁相关属性。");
        }
        propMutations.push({ did: device.did, siid: found.siid, piid: found.piid, value: args[item.argKey] });
      }
      if (propMutations.length === 0) {
        throw new Error("请至少提供一个要控制的参数（如 on、brightness、color_temperature、target_temperature、mode 或 target_position）。");
      }
      const res = await callMiotApi("/app/miotspec/prop/set", { params: propMutations });
      return toolSuccess({ device: { did: device.did, name: device.name, model: device.model }, applied: propMutations, result: res });
    }

    case "mijia_set_properties": {
      if (!Array.isArray(args.properties) || args.properties.length === 0) {
        throw new Error("properties 不能为空数组。");
      }
      const params = [];
      for (const p of args.properties) {
        const device = await resolveDeviceForWrite(p?.did);
        const siid = Number(p?.siid);
        const piid = Number(p?.piid);
        if (!Number.isInteger(siid) || !Number.isInteger(piid) || p?.value === undefined) {
          throw new Error("每项属性必须包含有效的 did、整数 siid、整数 piid 与 value。");
        }
        await assertSpecAllowsWrite(device, siid, { piid });
        params.push({ did: device.did, siid, piid, value: p.value });
      }
      return toolSuccess(await callMiotApi("/app/miotspec/prop/set", { params }));
    }

    case "mijia_call_action": {
      const device = await resolveDeviceForWrite(args.did);
      const siid = Number(args.siid);
      const aiid = Number(args.aiid);
      if (!Number.isInteger(siid) || !Number.isInteger(aiid)) {
        throw new Error("siid 与 aiid 必须为整数。");
      }
      await assertSpecAllowsWrite(device, siid, { aiid });
      const inParams = Array.isArray(args.in) ? args.in : [];
      return toolSuccess(
        await callMiotApi("/app/miotspec/action", {
          params: { did: device.did, siid, aiid, in: inParams },
        }),
      );
    }

    case "mijia_run_scene": {
      const sceneId = String(args.scene_id || "").trim();
      if (!sceneId) throw new Error("scene_id 不能为空。");
      const scenes = await fetchAllScenes();
      const target = scenes.find((s) => s.scene_id === sceneId);
      if (!target) {
        throw new Error(`未找到 scene_id="${sceneId}" 对应的米家场景；为防止触发受限门锁场景，已拒绝执行，请先调用 mijia_list_scenes 核对。`);
      }
      if (target.restricted_lock_scene) {
        throw new Error(`安全策略禁止执行涉及智能门锁或开锁动作的米家场景「${target.name || sceneId}」。`);
      }
      return toolSuccess(
        await callMiotApi("/app/appgateway/miot/appsceneservice/AppSceneService/RunScene", {
          scene_id: sceneId,
          trigger_key: "user.click",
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
