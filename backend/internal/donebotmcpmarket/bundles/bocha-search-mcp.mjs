#!/usr/bin/env node
// DoneBot Managed MCP Server: Bocha AI Chinese Web & AI Search
// Zero external dependencies; requires Node.js >= 20.
// Protocol: MCP JSON-RPC 2.0 over stdio (newline-delimited JSON).

import { createInterface } from "node:readline";

const SERVER_NAME = "donebot-bocha-search-mcp";
const SERVER_VERSION = "1.0.0";
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const REQUEST_TIMEOUT_MS = 20_000;

const API_KEY = (process.env.BOCHA_API_KEY || "").trim();
const BASE_URL = ((process.env.BOCHA_BASE_URL || "https://api.bochaai.com").trim() || "https://api.bochaai.com").replace(/\/+$/, "");

const VALID_FRESHNESS = new Set(["noLimit", "oneDay", "oneWeek", "oneMonth", "oneYear"]);
const DATE_RANGE_RE = /^\d{4}-\d{2}-\d{2}(\.\.\d{4}-\d{2}-\d{2})?$/;

function sanitizeText(input) {
  let out = String(input ?? "");
  if (API_KEY && API_KEY.length >= 4) {
    out = out.split(API_KEY).join("[REDACTED]");
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, "Bearer [REDACTED]");
  out = out.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]");
  out = out.replace(/("api_key"|"apiKey"|"authorization")\s*:\s*"[^"]*"/gi, '$1:"[REDACTED]"');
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

function validateConfig() {
  if (!API_KEY) {
    throw new Error("未配置 BOCHA_API_KEY，请先前往博查开放平台（open.bochaai.com）获取并填写 API Key。");
  }
  if (/[\s\r\n]/.test(API_KEY)) {
    throw new Error("BOCHA_API_KEY 包含空白或换行符，请重新复制完整的 API Key。");
  }
  let parsed;
  try {
    parsed = new URL(BASE_URL);
  } catch {
    throw new Error("BOCHA_BASE_URL 不是合法的 URL 地址。");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("BOCHA_BASE_URL 仅支持 http:// 或 https:// 协议。");
  }
}

function normalizeFreshness(raw) {
  if (raw === undefined || raw === null || raw === "") return "noLimit";
  const s = String(raw).trim();
  if (VALID_FRESHNESS.has(s) || DATE_RANGE_RE.test(s)) {
    return s;
  }
  throw new Error(
    "freshness 参数无效，可选 oneDay / oneWeek / oneMonth / oneYear / noLimit，或 YYYY-MM-DD / YYYY-MM-DD..YYYY-MM-DD。",
  );
}

function clampCount(raw, fallback = 10) {
  if (raw === undefined || raw === null) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(50, Math.floor(n)));
}

async function callBochaApi(path, body) {
  validateConfig();
  const url = `${BASE_URL}${path}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${API_KEY}`,
        "Content-Type": "application/json; charset=utf-8",
        Accept: "application/json",
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const rawText = await res.text();
    let parsed = null;
    if (rawText) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = { raw: rawText };
      }
    }
    const data = parsed && typeof parsed === "object" ? parsed : {};
    const bizCode = data.code !== undefined && data.code !== null ? Number(data.code) : NaN;

    if (res.status === 401 || res.status === 403 || bizCode === 401 || bizCode === 403) {
      const msg = data.msg || data.message || rawText || "身份鉴权失败";
      throw new Error(
        `博查 API 鉴权失败（HTTP ${res.status}${Number.isFinite(bizCode) ? ` / code=${bizCode}` : ""}）：${sanitizeText(msg)}。请核对 BOCHA_API_KEY 是否正确、未过期且账户有可用额度。`,
      );
    }
    if (res.status === 429 || bizCode === 429) {
      throw new Error("博查 API 请求频率超限（429），请稍后重试。");
    }
    if (!res.ok || (Number.isFinite(bizCode) && bizCode !== 200 && bizCode !== 0)) {
      const codeLabel = Number.isFinite(bizCode) ? `code=${bizCode}` : `http=${res.status}`;
      const msg = data.msg || data.message || rawText || "博查搜索接口调用失败";
      throw new Error(`博查搜索返回错误（${codeLabel}）：${sanitizeText(msg)}`);
    }
    return data;
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new Error(`博查搜索请求超时（>${REQUEST_TIMEOUT_MS / 1000}s），请稍后重试。`);
    }
    throw err instanceof Error ? err : new Error(String(err));
  } finally {
    clearTimeout(timer);
  }
}

function normalizeWebSearchResult(resp, query) {
  const payload = resp?.data && typeof resp.data === "object" ? resp.data : resp || {};
  const pages = Array.isArray(payload?.webPages?.value) ? payload.webPages.value : [];
  const items = pages.map((p, idx) => ({
    rank: idx + 1,
    title: p.name || p.title || "",
    url: p.url || "",
    site_name: p.siteName || "",
    published_at: p.datePublished || p.dateLastCrawled || "",
    snippet: p.snippet || "",
    summary: p.summary || "",
  }));
  return {
    query,
    total_estimated: payload?.webPages?.totalEstimatedMatches ?? items.length,
    count: items.length,
    results: items,
  };
}

function normalizeAiSearchResult(resp, query) {
  const payload = resp?.data && typeof resp.data === "object" ? resp.data : resp || {};
  const messages = Array.isArray(resp?.messages)
    ? resp.messages
    : Array.isArray(payload?.messages)
      ? payload.messages
      : [];

  let answer = typeof payload.answer === "string" ? payload.answer : "";
  const webPages = [];
  const modalCards = [];
  const followUps = Array.isArray(payload.relatedQueries) ? [...payload.relatedQueries] : [];

  if (Array.isArray(payload?.webPages?.value)) {
    for (const p of payload.webPages.value) {
      webPages.push({
        title: p.name || p.title || "",
        url: p.url || "",
        site_name: p.siteName || "",
        published_at: p.datePublished || "",
        snippet: p.snippet || "",
        summary: p.summary || "",
      });
    }
  }
  if (Array.isArray(payload?.cards)) {
    modalCards.push(...payload.cards);
  } else if (payload?.card && typeof payload.card === "object") {
    modalCards.push(payload.card);
  }

  for (const m of messages) {
    if (!m || typeof m !== "object") continue;
    if (m.type === "answer" && typeof m.content === "string") {
      answer = answer ? `${answer}\n${m.content}` : m.content;
    } else if (m.type === "follow_up" && typeof m.content === "string") {
      followUps.push(m.content);
    } else if (m.type === "source") {
      let parsedContent = m.content;
      if (typeof m.content === "string") {
        try {
          parsedContent = JSON.parse(m.content);
        } catch {
          parsedContent = m.content;
        }
      }
      if (m.content_type === "webpage" && parsedContent && Array.isArray(parsedContent.value)) {
        for (const p of parsedContent.value) {
          webPages.push({
            title: p.name || p.title || "",
            url: p.url || "",
            site_name: p.siteName || "",
            published_at: p.datePublished || "",
            snippet: p.snippet || "",
            summary: p.summary || "",
          });
        }
      } else {
        modalCards.push({
          content_type: m.content_type || "modal_card",
          content: parsedContent,
        });
      }
    }
  }

  return {
    query,
    answer: answer || undefined,
    web_pages: webPages,
    modal_cards: modalCards,
    follow_ups: followUps.length > 0 ? followUps : undefined,
  };
}

async function verifyOnInit() {
  await callBochaApi("/v1/web-search", {
    query: "DoneBot",
    freshness: "noLimit",
    summary: false,
    count: 1,
  });
}

const TOOLS = [
  {
    name: "bocha_web_search",
    description: "调用博查官方 Web Search API 进行中文全网实时搜索，支持时效过滤与正文摘要（L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string", description: "搜索关键词或自然语言查询" },
        freshness: {
          type: "string",
          description: "时效范围：noLimit（不限，默认）/ oneDay / oneWeek / oneMonth / oneYear，或 YYYY-MM-DD..YYYY-MM-DD",
        },
        summary: { type: "boolean", description: "是否返回网页正文详细摘要，默认 true" },
        count: { type: "integer", description: "返回条数（1-50，默认 10）", minimum: 1, maximum: 50 },
        include: { type: "string", description: "可选：限定搜索域名，多个用 | 分隔（如 zhihu.com|36kr.com）" },
        exclude: { type: "string", description: "可选：排除搜索域名，多个用 | 分隔" },
      },
    },
  },
  {
    name: "bocha_ai_search",
    description: "调用博查 AI Search API，返回结构化网页引用、垂类模态卡片（天气/百科/财经等）与 AI 总结（L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string", description: "搜索问题或关键词" },
        freshness: {
          type: "string",
          description: "时效范围：noLimit（默认）/ oneDay / oneWeek / oneMonth / oneYear",
        },
        count: { type: "integer", description: "参考网页条数（1-50，默认 10）", minimum: 1, maximum: 50 },
        answer: { type: "boolean", description: "是否附带大模型总结回答，默认 true" },
      },
    },
  },
];

async function handleToolCall(name, args = {}) {
  switch (name) {
    case "bocha_web_search": {
      const query = String(args.query || "").trim();
      if (!query) throw new Error("query（搜索关键词）不能为空。");
      const body = {
        query,
        freshness: normalizeFreshness(args.freshness),
        summary: args.summary !== undefined ? Boolean(args.summary) : true,
        count: clampCount(args.count, 10),
      };
      if (args.include && String(args.include).trim()) body.include = String(args.include).trim();
      if (args.exclude && String(args.exclude).trim()) body.exclude = String(args.exclude).trim();
      const resp = await callBochaApi("/v1/web-search", body);
      return toolSuccess(normalizeWebSearchResult(resp, query));
    }

    case "bocha_ai_search": {
      const query = String(args.query || "").trim();
      if (!query) throw new Error("query（搜索问题）不能为空。");
      const body = {
        query,
        freshness: normalizeFreshness(args.freshness),
        count: clampCount(args.count, 10),
        answer: args.answer !== undefined ? Boolean(args.answer) : true,
        stream: false,
      };
      const resp = await callBochaApi("/v1/ai-search", body);
      return toolSuccess(normalizeAiSearchResult(resp, query));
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
        await verifyOnInit();
      } catch (err) {
        sendError(id, -32001, err instanceof Error ? err.message : String(err));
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
