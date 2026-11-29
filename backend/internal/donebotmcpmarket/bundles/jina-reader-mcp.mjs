#!/usr/bin/env node
// DoneBot Managed MCP Server: Jina Reader Web Markdown Extractor & Search
// Zero external dependencies; requires Node.js >= 20.
// Protocol: MCP JSON-RPC 2.0 over stdio (newline-delimited JSON).

import { isIP } from "node:net";
import { createInterface } from "node:readline";

const SERVER_NAME = "donebot-jina-reader-mcp";
const SERVER_VERSION = "1.0.0";
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const REQUEST_TIMEOUT_MS = 25_000;

const JINA_API_KEY = (process.env.JINA_API_KEY || "").trim();
const GENERIC_BASE_URL = (process.env.JINA_BASE_URL || "").trim().replace(/\/+$/, "");
const READER_BASE_URL = (
  process.env.JINA_READER_BASE_URL ||
  (GENERIC_BASE_URL ? `${GENERIC_BASE_URL}/r` : "https://r.jina.ai")
)
  .trim()
  .replace(/\/+$/, "");
const SEARCH_BASE_URL = (
  process.env.JINA_SEARCH_BASE_URL ||
  (GENERIC_BASE_URL ? `${GENERIC_BASE_URL}/s` : "https://s.jina.ai")
)
  .trim()
  .replace(/\/+$/, "");

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "host.docker.internal",
  "gateway.docker.internal",
]);

function sanitizeText(input) {
  let out = String(input ?? "");
  if (JINA_API_KEY && JINA_API_KEY.length >= 4) {
    out = out.split(JINA_API_KEY).join("[REDACTED]");
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, "Bearer [REDACTED]");
  out = out.replace(/\bjina_[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]");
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
  return {
    content: [{ type: "text", text }],
    isError: false,
  };
}

function toolError(err) {
  const msg = err instanceof Error ? err.message : String(err);
  return {
    content: [{ type: "text", text: sanitizeText(msg) }],
    isError: true,
  };
}

function parseIpv4Octets(ip) {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums;
}

function isBlockedIpv4(ip) {
  const octets = parseIpv4Octets(ip);
  if (!octets) return true;
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24, 192.0.2.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a >= 224) return true; // multicast & reserved 224.0.0.0/4 + 240.0.0.0/4
  return false;
}

function expandIpv6Groups(rawIp) {
  let addr = rawIp.toLowerCase();
  const zoneIdx = addr.indexOf("%");
  if (zoneIdx !== -1) addr = addr.slice(0, zoneIdx);

  // Convert trailing dotted-quad IPv4 (e.g. ::ffff:127.0.0.1) into two 16-bit hex groups.
  const lastColon = addr.lastIndexOf(":");
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes(".")) {
    const octets = parseIpv4Octets(addr.slice(lastColon + 1));
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const sides = addr.split("::");
  if (sides.length > 2) return null;
  const left = sides[0] ? sides[0].split(":") : [];
  const right = sides.length === 2 && sides[1] ? sides[1].split(":") : [];
  let full;
  if (sides.length === 2) {
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    full = [...left, ...Array(missing).fill("0"), ...right];
  } else {
    if (left.length !== 8) return null;
    full = left;
  }

  const groups = [];
  for (const g of full) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    groups.push(parseInt(g, 16));
  }
  return groups;
}

function isBlockedIpv6(ip) {
  const groups = expandIpv6Groups(ip);
  if (!groups) return true;

  const isZeroPrefix5 = groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0;
  // :: (unspecified) and ::1 (loopback)
  if (isZeroPrefix5 && groups[5] === 0 && groups[6] === 0 && (groups[7] === 0 || groups[7] === 1)) {
    return true;
  }
  // ::ffff:0:0/96 (IPv4-mapped IPv6) and ::ffff:0:0:0/96
  if (isZeroPrefix5 && groups[5] === 0xffff) {
    const v4 = `${(groups[6] >> 8) & 0xff}.${groups[6] & 0xff}.${(groups[7] >> 8) & 0xff}.${groups[7] & 0xff}`;
    return isBlockedIpv4(v4);
  }
  // 64:ff9b::/96 (NAT64 well-known prefix embedding IPv4)
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0) {
    const v4 = `${(groups[6] >> 8) & 0xff}.${groups[6] & 0xff}.${(groups[7] >> 8) & 0xff}.${groups[7] & 0xff}`;
    return isBlockedIpv4(v4);
  }
  // fc00::/7 (Unique Local Address)
  if ((groups[0] & 0xfe00) === 0xfc00) return true;
  // fe80::/10 (Link-Local) & fec0::/10 (Site-Local)
  if ((groups[0] & 0xffc0) === 0xfe80 || (groups[0] & 0xffc0) === 0xfec0) return true;
  // ff00::/8 (Multicast)
  if ((groups[0] & 0xff00) === 0xff00) return true;
  return false;
}

function assertSafePublicHttpUrl(rawUrl) {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) {
    throw new Error("url 不能为空。");
  }
  if (/[\r\n]/.test(trimmed)) {
    throw new Error("url 不能包含换行符。");
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("url 不是合法的网页链接，请提供以 http:// 或 https:// 开头的完整地址。");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`不允许访问 ${parsed.protocol} 协议，仅支持 http:// 或 https:// 公网网页。`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("出于安全防护，拒绝包含内嵌用户名或密码的 URL。");
  }

  let host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  if (!host) {
    throw new Error("url 缺少有效主机名。");
  }

  if (
    BLOCKED_HOSTNAMES.has(host) ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa")
  ) {
    throw new Error(`安全拦截：禁止抓取本机或内网域名（${host}）。`);
  }

  const ipVer = isIP(host);
  if (ipVer === 4) {
    if (isBlockedIpv4(host)) {
      throw new Error(`安全拦截：禁止抓取回环、内网或保留 IPv4 地址（${host}）。`);
    }
  } else if (ipVer === 6) {
    if (isBlockedIpv6(host)) {
      throw new Error(`安全拦截：禁止抓取回环、内网或保留 IPv6 地址（${host}）。`);
    }
  } else if (!host.includes(".")) {
    throw new Error(`安全拦截：禁止抓取无公网后缀的内网主机名（${host}）。`);
  }

  return parsed.toString();
}

function clampInt(val, fallback, min, max) {
  if (val === undefined || val === null) return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function truncateText(text, maxChars) {
  const s = String(text ?? "");
  if (s.length <= maxChars) {
    return { content: s, truncated: false, total_chars: s.length };
  }
  return {
    content: `${s.slice(0, maxChars)}\n\n...[内容已截断，原长 ${s.length} 字符，如需更多请调大 max_chars]`,
    truncated: true,
    total_chars: s.length,
  };
}

function buildJinaHeaders(extra = {}) {
  const headers = {
    Accept: "application/json",
    "User-Agent": "DoneBot-Jina-Reader-MCP/1.0",
    ...extra,
  };
  if (JINA_API_KEY) {
    headers.Authorization = `Bearer ${JINA_API_KEY}`;
  }
  return headers;
}

async function fetchJina(url, headers, label) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: "GET",
      headers,
      signal: controller.signal,
    });
    const rawText = await res.text();
    let parsed = null;
    if (rawText.trim().startsWith("{") || rawText.trim().startsWith("[")) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = null;
      }
    }
    if (res.status === 401 || res.status === 403) {
      const msg = parsed?.message || parsed?.detail || rawText || "API Key 鉴权失败";
      throw new Error(`${label}鉴权失败（HTTP ${res.status}）：${sanitizeText(msg)}。请检查 JINA_API_KEY 是否有效或留空改用免费模式。`);
    }
    if (res.status === 429) {
      throw new Error(`${label}请求频率受限（HTTP 429），建议稍后重试或在设置中填写 JINA_API_KEY 提升配额。`);
    }
    if (!res.ok) {
      const msg = parsed?.message || parsed?.detail || rawText || "上游请求失败";
      throw new Error(`${label}返回错误（HTTP ${res.status}）：${sanitizeText(msg)}`);
    }
    return { body: parsed, rawText };
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new Error(`${label}请求超时（>${REQUEST_TIMEOUT_MS / 1000}s），目标网页可能加载过慢。`);
    }
    throw err instanceof Error ? err : new Error(String(err));
  } finally {
    clearTimeout(timer);
  }
}

const TOOLS = [
  {
    name: "reader_fetch_markdown",
    description: "通过 Jina Reader 提取任意公网网页/文章为干净的 Markdown 正文与标题，内置内网 SSRF 防护与截断控制（L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["url"],
      properties: {
        url: { type: "string", description: "要提取正文的公网网页 URL（必须以 http:// 或 https:// 开头）" },
        max_chars: {
          type: "integer",
          description: "返回正文的最大字符数（500-100000，默认 12000）",
          minimum: 500,
          maximum: 100000,
        },
        return_format: {
          type: "string",
          enum: ["markdown", "text"],
          description: "返回格式：markdown（默认）或 text",
        },
        target_selector: {
          type: "string",
          description: "可选：CSS 选择器，仅提取页面指定区域（如 article / #main）",
        },
        no_cache: {
          type: "boolean",
          description: "可选：是否绕过缓存强制实时抓取，默认 false",
        },
      },
    },
  },
  {
    name: "reader_search_web",
    description: "通过 Jina Search（s.jina.ai）执行全网搜索并直接返回结构化标题、链接与 Markdown 正文摘要（L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string", description: "搜索关键词或问题" },
        max_results: {
          type: "integer",
          description: "返回结果条数（1-10，默认 5）",
          minimum: 1,
          maximum: 10,
        },
        max_chars_per_result: {
          type: "integer",
          description: "每条结果正文截断字数（200-10000，默认 2000）",
          minimum: 200,
          maximum: 10000,
        },
        no_content: {
          type: "boolean",
          description: "可选：仅返回标题与摘要片段，不拉取完整正文（更快），默认 false",
        },
      },
    },
  },
];

async function handleToolCall(name, args = {}) {
  switch (name) {
    case "reader_fetch_markdown": {
      const safeUrl = assertSafePublicHttpUrl(args.url);
      const maxChars = clampInt(args.max_chars, 12_000, 500, 100_000);
      const returnFormat = args.return_format === "text" ? "text" : "markdown";

      const extraHeaders = {
        "X-Return-Format": returnFormat,
      };
      if (args.target_selector && String(args.target_selector).trim()) {
        extraHeaders["X-Target-Selector"] = String(args.target_selector).trim();
      }
      if (args.no_cache) {
        extraHeaders["X-No-Cache"] = "true";
      }

      const targetEndpoint = `${READER_BASE_URL}/${safeUrl}`;
      const { body, rawText } = await fetchJina(targetEndpoint, buildJinaHeaders(extraHeaders), "Jina Reader");

      let title = "";
      let resolvedUrl = safeUrl;
      let description = "";
      let contentText = "";

      if (body && typeof body === "object") {
        const d = body.data && typeof body.data === "object" ? body.data : body;
        title = String(d.title || "").trim();
        resolvedUrl = String(d.url || safeUrl).trim();
        description = String(d.description || "").trim();
        contentText = String(d.content || d.text || "").trim();
      } else {
        contentText = rawText.trim();
        const titleMatch = contentText.match(/^Title:\s*(.+)$/m);
        if (titleMatch) title = titleMatch[1].trim();
      }

      const cut = truncateText(contentText, maxChars);
      return toolSuccess({
        url: resolvedUrl,
        title: title || undefined,
        description: description || undefined,
        return_format: returnFormat,
        truncated: cut.truncated,
        total_chars: cut.total_chars,
        content: cut.content,
      });
    }

    case "reader_search_web": {
      const query = String(args.query || "").trim();
      if (!query) throw new Error("query（搜索关键词）不能为空。");
      const maxResults = clampInt(args.max_results, 5, 1, 10);
      const maxCharsPerResult = clampInt(args.max_chars_per_result, 2_000, 200, 10_000);

      const extraHeaders = {};
      if (args.no_content) {
        extraHeaders["X-Respond-With"] = "no-content";
      }

      const targetEndpoint = `${SEARCH_BASE_URL}/${encodeURIComponent(query)}`;
      const { body, rawText } = await fetchJina(targetEndpoint, buildJinaHeaders(extraHeaders), "Jina Search");

      if (body && typeof body === "object") {
        const list = Array.isArray(body.data)
          ? body.data
          : Array.isArray(body.results)
            ? body.results
            : [];
        const items = list.slice(0, maxResults).map((entry, idx) => {
          const cut = truncateText(entry.content || entry.description || "", maxCharsPerResult);
          return {
            rank: idx + 1,
            title: String(entry.title || "").trim(),
            url: String(entry.url || "").trim(),
            description: entry.description ? String(entry.description).trim() : undefined,
            content: cut.content,
            truncated: cut.truncated,
          };
        });
        return toolSuccess({
          query,
          count: items.length,
          results: items,
        });
      }

      const cut = truncateText(rawText.trim(), maxResults * maxCharsPerResult);
      return toolSuccess({
        query,
        truncated: cut.truncated,
        total_chars: cut.total_chars,
        markdown: cut.content,
      });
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
      if (JINA_API_KEY && (/[\s\r\n]/.test(JINA_API_KEY) || JINA_API_KEY.length < 6)) {
        sendError(id, -32001, "JINA_API_KEY 格式无效（不能包含空白符且长度须至少 6 位）；如使用免费模式请留空。");
        return;
      }
    }
    const clientProtocol =
      params && typeof params.protocolVersion === "string" && params.protocolVersion.trim()
        ? params.protocolVersion.trim()
        : DEFAULT_PROTOCOL_VERSION;
    sendResult(id, {
      protocolVersion: clientProtocol,
      capabilities: {
        tools: { listChanged: false },
      },
      serverInfo: {
        name: SERVER_NAME,
        version: SERVER_VERSION,
      },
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
