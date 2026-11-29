#!/usr/bin/env node
// DoneBot Managed MCP Server: Yuque Knowledge Base (OpenAPI v2)
// Zero external dependencies; requires Node.js >= 20.
// Protocol: MCP JSON-RPC 2.0 over stdio (newline-delimited JSON).

import { createInterface } from "node:readline";

const SERVER_NAME = "donebot-yuque-notes-mcp";
const SERVER_VERSION = "1.0.0";
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const REQUEST_TIMEOUT_MS = 20_000;

const YUQUE_TOKEN = (process.env.YUQUE_TOKEN || "").trim();
const YUQUE_BASE_URL = ((process.env.YUQUE_BASE_URL || "https://www.yuque.com/api/v2").trim() || "https://www.yuque.com/api/v2").replace(/\/+$/, "");

let cachedUserLogin = "";

function sanitizeText(input) {
  let out = String(input ?? "");
  if (YUQUE_TOKEN && YUQUE_TOKEN.length >= 4) {
    out = out.split(YUQUE_TOKEN).join("[REDACTED]");
  }
  out = out.replace(/X-Auth-Token\s*:\s*[^\s,;"]+/gi, "X-Auth-Token: [REDACTED]");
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

function buildQuery(params) {
  if (!params || typeof params !== "object") return "";
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === "") continue;
    sp.set(k, String(v));
  }
  const qs = sp.toString();
  return qs ? `?${qs}` : "";
}

function encodeNamespace(raw) {
  const trimmed = String(raw || "").trim().replace(/^\/+|\/+$/g, "");
  if (!trimmed) {
    throw new Error("namespace（知识库路径或 ID）不能为空。");
  }
  if (trimmed.includes("://") || trimmed.includes("..") || trimmed.includes("@") || /\s/.test(trimmed)) {
    throw new Error("namespace 包含非法字符。");
  }
  const segments = trimmed.split("/").filter(Boolean);
  if (segments.length === 0 || segments.length > 2) {
    throw new Error("namespace 应为知识库 ID 或 login/repo_slug 格式。");
  }
  return segments.map((seg) => encodeURIComponent(seg)).join("/");
}

function encodeSegment(raw, label) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) {
    throw new Error(`${label} 不能为空。`);
  }
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("..") || /\s/.test(trimmed)) {
    throw new Error(`${label} 包含非法字符。`);
  }
  return encodeURIComponent(trimmed);
}

async function callYuqueApi({ method = "GET", path, query, body }) {
  if (!YUQUE_TOKEN) {
    throw new Error("未配置 YUQUE_TOKEN，请先在 MCP 市场填写语雀个人 Token。");
  }
  const url = `${YUQUE_BASE_URL}${path}${buildQuery(query)}`;
  const headers = {
    "X-Auth-Token": YUQUE_TOKEN,
    "User-Agent": "DoneBot-Yuque-MCP/1.0",
    Accept: "application/json",
  };
  const fetchOptions = { method, headers };
  if (body !== undefined && body !== null && method !== "GET") {
    headers["Content-Type"] = "application/json; charset=utf-8";
    fetchOptions.body = JSON.stringify(body);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...fetchOptions, signal: controller.signal });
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
    if (!res.ok) {
      const msg = obj.message || obj.error || rawText || "语雀接口调用失败";
      const hint = res.status === 401
        ? "（Token 无效或已过期，请前往语雀「账户设置 → Token」重新生成。）"
        : res.status === 403
          ? "（当前 Token 缺少对应知识库或文档的读写权限。）"
          : res.status === 404
            ? "（知识库或文档不存在，请核对 namespace 与 slug/doc_id。）"
            : "";
      throw new Error(`语雀接口返回错误（http=${res.status}）：${sanitizeText(msg)}${hint}`);
    }
    return obj.data !== undefined ? obj.data : obj;
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new Error(`语雀接口请求超时（>${REQUEST_TIMEOUT_MS / 1000}s），请稍后重试。`);
    }
    throw err instanceof Error ? new Error(sanitizeText(err.message)) : new Error(sanitizeText(String(err)));
  } finally {
    clearTimeout(timer);
  }
}

async function getCurrentUser() {
  const user = await callYuqueApi({ method: "GET", path: "/user" });
  if (user && typeof user.login === "string" && user.login.trim()) {
    cachedUserLogin = user.login.trim();
  }
  return user;
}

async function verifyOnInit() {
  const user = await getCurrentUser();
  if (!user || (!user.id && !user.login)) {
    throw new Error("语雀 Token 校验未返回有效用户信息。");
  }
}

const TOOLS = [
  {
    name: "yuque_get_user",
    description: "获取当前语雀 Token 对应的账号信息（login、昵称、知识库数，L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "yuque_list_repos",
    description: "列出个人或团队的语雀知识库列表（L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        login: { type: "string", description: "用户或团队 login（留空自动查询当前登录用户）" },
        owner_type: { type: "string", enum: ["user", "group"], description: "归属类型：user 个人（默认）/ group 团队" },
        type: { type: "string", enum: ["Book", "Design", "all"], description: "知识库类型筛选，默认 Book" },
        offset: { type: "integer", description: "分页偏移量，默认 0", minimum: 0 },
        limit: { type: "integer", description: "每页数量（1-100，默认 50）", minimum: 1, maximum: 100 },
      },
    },
  },
  {
    name: "yuque_list_docs",
    description: "列出指定语雀知识库下的文档目录列表（L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["namespace"],
      properties: {
        namespace: { type: "string", description: "知识库 namespace（如 alice/notes）或知识库数字 ID" },
        offset: { type: "integer", description: "分页偏移量，默认 0", minimum: 0 },
        limit: { type: "integer", description: "每页数量（1-100，默认 50）", minimum: 1, maximum: 100 },
      },
    },
  },
  {
    name: "yuque_get_doc",
    description: "读取指定语雀文档的完整 Markdown 正文与元信息（L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["namespace", "slug"],
      properties: {
        namespace: { type: "string", description: "知识库 namespace（如 alice/notes）或知识库 ID" },
        slug: { type: "string", description: "文档 slug 或文档 ID" },
      },
    },
  },
  {
    name: "yuque_search_docs",
    description: "按关键词搜索语雀文档或知识库（L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string", description: "搜索关键词" },
        type: { type: "string", enum: ["doc", "repo"], description: "搜索类型：doc 文档（默认）/ repo 知识库" },
        scope: { type: "string", description: "可选限定范围（如团队 login 或知识库 namespace）" },
        page: { type: "integer", description: "页码，默认 1", minimum: 1 },
      },
    },
  },
  {
    name: "yuque_create_doc",
    description: "在指定语雀知识库中新建 Markdown 文档（L1 写入）。",
    inputSchema: {
      type: "object",
      required: ["namespace", "title", "body"],
      properties: {
        namespace: { type: "string", description: "目标知识库 namespace（如 alice/notes）或知识库 ID" },
        title: { type: "string", description: "文档标题" },
        body: { type: "string", description: "Markdown 文档正文" },
        slug: { type: "string", description: "可选自定义文档 URL slug" },
        public: { type: "integer", enum: [0, 1, 2], description: "可见性：0 私密（默认）/ 1 互联网公开 / 2 空间内公开" },
        format: { type: "string", enum: ["markdown", "html", "lake"], description: "正文格式，默认 markdown" },
      },
    },
  },
  {
    name: "yuque_update_doc",
    description: "更新已有语雀文档的标题、正文或可见性（L1 写入）。",
    inputSchema: {
      type: "object",
      required: ["namespace", "doc_id"],
      properties: {
        namespace: { type: "string", description: "知识库 namespace（如 alice/notes）或知识库 ID" },
        doc_id: { type: "string", description: "要更新的文档 ID 或 slug" },
        title: { type: "string", description: "新标题（可选）" },
        body: { type: "string", description: "新 Markdown 正文（可选）" },
        slug: { type: "string", description: "新 slug（可选）" },
        public: { type: "integer", enum: [0, 1, 2], description: "新可见性（可选）" },
        format: { type: "string", enum: ["markdown", "html", "lake"], description: "正文格式，默认 markdown" },
      },
    },
  },
];

async function handleToolCall(name, args = {}) {
  switch (name) {
    case "yuque_get_user": {
      const user = await getCurrentUser();
      return toolSuccess({
        id: user.id,
        login: user.login,
        name: user.name,
        description: user.description || "",
        books_count: user.books_count,
        public_books_count: user.public_books_count,
      });
    }

    case "yuque_list_repos": {
      const ownerType = String(args.owner_type || "user").toLowerCase().trim();
      if (ownerType !== "user" && ownerType !== "group") {
        throw new Error("owner_type 仅支持 user 或 group。");
      }
      let login = String(args.login || "").trim();
      if (!login) {
        if (!cachedUserLogin) {
          await getCurrentUser();
        }
        login = cachedUserLogin;
      }
      const cleanLogin = encodeSegment(login, "login");
      const prefix = ownerType === "group" ? "groups" : "users";
      const data = await callYuqueApi({
        method: "GET",
        path: `/${prefix}/${cleanLogin}/repos`,
        query: {
          type: args.type || "Book",
          offset: Number.isInteger(args.offset) ? args.offset : 0,
          limit: Number.isInteger(args.limit) ? Math.min(100, Math.max(1, args.limit)) : 50,
        },
      });
      const repos = Array.isArray(data) ? data.map((r) => ({
        id: r.id,
        slug: r.slug,
        namespace: r.namespace,
        name: r.name,
        description: r.description || "",
        items_count: r.items_count,
        public: r.public,
        updated_at: r.updated_at,
      })) : data;
      return toolSuccess({ owner_type: ownerType, login, count: Array.isArray(repos) ? repos.length : 0, repos });
    }

    case "yuque_list_docs": {
      const repoPath = encodeNamespace(args.namespace);
      const data = await callYuqueApi({
        method: "GET",
        path: `/repos/${repoPath}/docs`,
        query: {
          offset: Number.isInteger(args.offset) ? args.offset : 0,
          limit: Number.isInteger(args.limit) ? Math.min(100, Math.max(1, args.limit)) : 50,
        },
      });
      const docs = Array.isArray(data) ? data.map((d) => ({
        id: d.id,
        slug: d.slug,
        title: d.title,
        format: d.format,
        public: d.public,
        word_count: d.word_count,
        updated_at: d.updated_at,
      })) : data;
      return toolSuccess({ namespace: args.namespace, count: Array.isArray(docs) ? docs.length : 0, docs });
    }

    case "yuque_get_doc": {
      const repoPath = encodeNamespace(args.namespace);
      const docSlug = encodeSegment(args.slug, "slug");
      const doc = await callYuqueApi({
        method: "GET",
        path: `/repos/${repoPath}/docs/${docSlug}`,
        query: { raw: 1 },
      });
      return toolSuccess({
        id: doc.id,
        slug: doc.slug,
        title: doc.title,
        format: doc.format,
        public: doc.public,
        word_count: doc.word_count,
        updated_at: doc.updated_at,
        body: doc.body ?? "",
      });
    }

    case "yuque_search_docs": {
      const q = String(args.query || "").trim();
      if (!q) {
        throw new Error("query 不能为空。");
      }
      const data = await callYuqueApi({
        method: "GET",
        path: "/search",
        query: {
          q,
          type: args.type || "doc",
          scope: args.scope ? String(args.scope).trim() : undefined,
          page: Number.isInteger(args.page) ? args.page : 1,
        },
      });
      const items = Array.isArray(data) ? data : [];
      return toolSuccess({ query: q, type: args.type || "doc", count: items.length, results: items });
    }

    case "yuque_create_doc": {
      const repoPath = encodeNamespace(args.namespace);
      const title = String(args.title || "").trim();
      if (!title) throw new Error("title 不能为空。");
      if (typeof args.body !== "string") throw new Error("body 必须为字符串。");
      const payload = {
        title,
        body: args.body,
        format: args.format || "markdown",
        public: Number.isInteger(args.public) ? args.public : 0,
      };
      if (args.slug) payload.slug = String(args.slug).trim();
      const created = await callYuqueApi({
        method: "POST",
        path: `/repos/${repoPath}/docs`,
        body: payload,
      });
      return toolSuccess({
        id: created.id,
        slug: created.slug,
        title: created.title,
        format: created.format,
        public: created.public,
        updated_at: created.updated_at,
      });
    }

    case "yuque_update_doc": {
      const repoPath = encodeNamespace(args.namespace);
      const docId = encodeSegment(args.doc_id, "doc_id");
      const payload = {};
      if (args.title !== undefined) payload.title = String(args.title);
      if (args.body !== undefined) payload.body = String(args.body);
      if (args.slug !== undefined) payload.slug = String(args.slug).trim();
      if (Number.isInteger(args.public)) payload.public = args.public;
      if (args.format !== undefined) payload.format = String(args.format);
      if (Object.keys(payload).length === 0) {
        throw new Error("请至少提供 title、body、slug 或 public 之一进行更新。");
      }
      const updated = await callYuqueApi({
        method: "PUT",
        path: `/repos/${repoPath}/docs/${docId}`,
        body: payload,
      });
      return toolSuccess({
        id: updated.id,
        slug: updated.slug,
        title: updated.title,
        format: updated.format,
        public: updated.public,
        updated_at: updated.updated_at,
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
      try {
        await verifyOnInit();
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
