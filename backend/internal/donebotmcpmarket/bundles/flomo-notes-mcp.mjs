#!/usr/bin/env node
// DoneBot Managed MCP Server: Flomo Notes (Incoming Webhook API)
// Zero external dependencies; requires Node.js >= 20.
// Protocol: MCP JSON-RPC 2.0 over stdio (newline-delimited JSON).

import { createInterface } from "node:readline";

const SERVER_NAME = "donebot-flomo-notes-mcp";
const SERVER_VERSION = "1.0.0";
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const REQUEST_TIMEOUT_MS = 15_000;

const FLOMO_API_URL = (process.env.FLOMO_API_URL || "").trim();
const ALLOW_LOCAL_TEST = process.env.FLOMO_ALLOW_LOCAL_TEST === "1";

const FLOMO_SECRET_FRAGMENTS = (() => {
  const fragments = [];
  if (FLOMO_API_URL && FLOMO_API_URL.length >= 8) {
    fragments.push(FLOMO_API_URL);
  }
  try {
    const parsed = new URL(FLOMO_API_URL);
    if (parsed.pathname && parsed.pathname.startsWith("/iwh/")) {
      fragments.push(parsed.pathname);
      const segments = parsed.pathname.split("/").filter(Boolean).slice(1);
      for (const seg of segments) {
        if (seg.length >= 4) fragments.push(seg);
      }
    }
  } catch {
    // Ignore unparseable URL during module init; validated explicitly on init/call.
  }
  return fragments.sort((a, b) => b.length - a.length);
})();

function sanitizeText(input) {
  let out = String(input ?? "");
  for (const frag of FLOMO_SECRET_FRAGMENTS) {
    out = out.split(frag).join("[REDACTED]");
  }
  out = out.replace(/https?:\/\/[^/\s]+\/iwh\/[^\s"'`)]+/gi, "https://flomoapp.com/iwh/[REDACTED]");
  out = out.replace(/\/iwh\/[^\s"'`)]+/gi, "/iwh/[REDACTED]");
  out = out.replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, "Bearer [REDACTED]");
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

function validateFlomoUrl(rawUrl) {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) {
    throw new Error("未配置 FLOMO_API_URL，请先在 Flomo 网页版「设置 → API」复制专属 Webhook 链接。");
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("FLOMO_API_URL 格式无效，须为完整的 https://flomoapp.com/iwh/... 专属 API 链接。");
  }
  if (parsed.username || parsed.password) {
    throw new Error("FLOMO_API_URL 不允许包含账号凭据信息。");
  }
  if (parsed.pathname.includes("..")) {
    throw new Error("FLOMO_API_URL 路径非法，已拒绝请求。");
  }

  const host = parsed.hostname.toLowerCase();
  const isOfficial = parsed.protocol === "https:" && host === "flomoapp.com" && parsed.port === "";
  const isLocalTest = ALLOW_LOCAL_TEST
    && parsed.protocol === "http:"
    && (host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]");

  if (!isOfficial && !isLocalTest) {
    throw new Error("FLOMO_API_URL 安全校验未通过：仅允许 https://flomoapp.com/iwh/... 官方域名链接（防 SSRF）。");
  }

  if (!/^\/iwh\/[A-Za-z0-9_=+-]+(?:\/[A-Za-z0-9_=+-]+)*\/?$/.test(parsed.pathname)) {
    throw new Error("FLOMO_API_URL 路径格式无效，必须以 /iwh/ 开头并包含专属 Webhook 路径段。");
  }

  return parsed.toString();
}

function normalizeTags(rawTags) {
  if (!rawTags) return [];
  let list = [];
  if (Array.isArray(rawTags)) {
    list = rawTags.map((t) => String(t || "").trim());
  } else if (typeof rawTags === "string") {
    list = rawTags.split(/[\s,，、;；]+/).map((t) => t.trim());
  }
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!item) continue;
    const clean = item.replace(/^#+/, "").trim();
    if (!clean) continue;
    const tag = `#${clean}`;
    if (!seen.has(tag)) {
      seen.add(tag);
      out.push(tag);
    }
  }
  return out;
}

function appendTagsToContent(content, tags) {
  const base = String(content || "").trim();
  const missingTags = tags.filter((tag) => !base.includes(tag));
  if (missingTags.length === 0) return base;
  return `${base}\n\n${missingTags.join(" ")}`;
}

async function postFlomoMemo(content) {
  const validUrl = validateFlomoUrl(FLOMO_API_URL);
  const text = String(content || "").trim();
  if (!text) {
    throw new Error("笔记内容不能为空。");
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(validUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        Accept: "application/json",
      },
      body: JSON.stringify({ content: text }),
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
    const obj = parsed && typeof parsed === "object" ? parsed : {};
    if (!res.ok || (obj.code !== undefined && obj.code !== 0)) {
      const code = obj.code !== undefined ? `code=${obj.code}` : `http=${res.status}`;
      const msg = obj.message || obj.msg || rawText || "Flomo 写入失败";
      throw new Error(`Flomo 写入失败（${code}）：${sanitizeText(msg)}`);
    }
    return {
      ok: true,
      message: obj.message || "已记录",
      memo_slug: obj.memo?.slug || "",
      created_at: obj.memo?.created_at || "",
      content_preview: text.length > 200 ? `${text.slice(0, 200)}...` : text,
    };
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new Error(`Flomo 接口请求超时（>${REQUEST_TIMEOUT_MS / 1000}s），请检查网络连接。`);
    }
    throw err instanceof Error ? new Error(sanitizeText(err.message)) : new Error(sanitizeText(String(err)));
  } finally {
    clearTimeout(timer);
  }
}

// Iron rule: DONEBOT_MCP_VERIFY_ON_INIT=1 only validates FLOMO_API_URL format and
// NEVER sends an HTTP POST or writes a junk test memo into the user's Flomo.
function verifyOnInit() {
  validateFlomoUrl(FLOMO_API_URL);
}

const TOOLS = [
  {
    name: "flomo_create_memo",
    description: "向 Flomo 浮墨写入一条卡片笔记，支持自动规范并附加 #标签（L1 写入）。",
    inputSchema: {
      type: "object",
      required: ["content"],
      properties: {
        content: { type: "string", description: "笔记正文内容" },
        tags: {
          oneOf: [
            { type: "array", items: { type: "string" } },
            { type: "string" },
          ],
          description: "可选标签列表（如 [\"读书/笔记\", \"灵感\"]，自动补全 # 前缀并附加到末尾）",
        },
      },
    },
  },
  {
    name: "flomo_save_summary",
    description: "将文章/对话的标题、核心要点、个人想法与来源链接排版成结构化卡片笔记并写入 Flomo（L1 写入）。",
    inputSchema: {
      type: "object",
      required: ["title", "points"],
      properties: {
        title: { type: "string", description: "摘要卡片标题" },
        points: {
          oneOf: [
            { type: "array", items: { type: "string" } },
            { type: "string" },
          ],
          description: "核心要点列表（数组或换行分隔文本）",
        },
        source_url: { type: "string", description: "可选来源链接 URL" },
        source_name: { type: "string", description: "可选来源名称或作者" },
        comment: { type: "string", description: "可选个人思考或行动项" },
        tags: {
          oneOf: [
            { type: "array", items: { type: "string" } },
            { type: "string" },
          ],
          description: "可选标签列表（如 [\"摘要\", \"阅读\"]）",
        },
      },
    },
  },
];

async function handleToolCall(name, args = {}) {
  switch (name) {
    case "flomo_create_memo": {
      const content = String(args.content || "").trim();
      if (!content) throw new Error("content 不能为空。");
      const tags = normalizeTags(args.tags);
      const finalContent = appendTagsToContent(content, tags);
      const res = await postFlomoMemo(finalContent);
      return toolSuccess({ ...res, tags });
    }

    case "flomo_save_summary": {
      const title = String(args.title || "").trim();
      if (!title) throw new Error("title 不能为空。");
      let points = [];
      if (Array.isArray(args.points)) {
        points = args.points.map((p) => String(p || "").trim()).filter(Boolean);
      } else if (typeof args.points === "string") {
        points = args.points
          .split(/\r?\n/)
          .map((p) => p.replace(/^[-*•\d.\s]+/, "").trim())
          .filter(Boolean);
      }
      if (points.length === 0) {
        throw new Error("points 至少需要包含 1 条要点。");
      }

      const sections = [`【${title}】`, points.map((p) => `- ${p}`).join("\n")];
      const comment = String(args.comment || "").trim();
      if (comment) {
        sections.push(`思考：${comment}`);
      }
      const sourceName = String(args.source_name || "").trim();
      const sourceUrl = String(args.source_url || "").trim();
      if (sourceName || sourceUrl) {
        sections.push(`来源：${[sourceName, sourceUrl].filter(Boolean).join(" ")}`);
      }
      const tags = normalizeTags(args.tags);
      const finalContent = appendTagsToContent(sections.join("\n\n"), tags);
      const res = await postFlomoMemo(finalContent);
      return toolSuccess({ ...res, title, point_count: points.length, tags });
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
        verifyOnInit();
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
