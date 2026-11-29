#!/usr/bin/env node
// DoneBot Managed MCP Server: Feishu / Lark OpenAPI
// Zero external dependencies; requires Node.js >= 20.
// Protocol: MCP JSON-RPC 2.0 over stdio (newline-delimited JSON).

import { createInterface } from "node:readline";

const SERVER_NAME = "donebot-feishu-mcp";
const SERVER_VERSION = "1.0.1";
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const REQUEST_TIMEOUT_MS = 20_000;

const APP_ID = (process.env.FEISHU_APP_ID || "").trim();
const APP_SECRET = (process.env.FEISHU_APP_SECRET || "").trim();
const USER_ACCESS_TOKEN = (process.env.FEISHU_USER_ACCESS_TOKEN || "").trim();
const BASE_URL = ((process.env.FEISHU_BASE_URL || "https://open.feishu.cn").trim() || "https://open.feishu.cn").replace(/\/+$/, "");

let cachedTenantToken = "";
let cachedTenantExpireAt = 0;
let tokenRefreshPromise = null;

function sanitizeText(input) {
  let out = String(input ?? "");
  const secrets = [APP_SECRET, USER_ACCESS_TOKEN, cachedTenantToken].filter((s) => s && s.length >= 4);
  for (const secret of secrets) {
    out = out.split(secret).join("[REDACTED]");
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, "Bearer [REDACTED]");
  out = out.replace(/("app_secret"\s*:\s*")[^"]*(")/gi, "$1[REDACTED]$2");
  out = out.replace(/("tenant_access_token"\s*:\s*")[^"]*(")/gi, "$1[REDACTED]$2");
  out = out.replace(/("user_access_token"\s*:\s*")[^"]*(")/gi, "$1[REDACTED]$2");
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
    return { status: res.status, ok: res.ok, body: parsed, rawText };
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new Error(`飞书接口请求超时（>${REQUEST_TIMEOUT_MS / 1000}s），请检查网络连接。`);
    }
    throw new Error(`飞书接口网络请求失败：${sanitizeText(err instanceof Error ? err.message : String(err))}`);
  } finally {
    clearTimeout(timer);
  }
}

async function getTenantAccessToken(forceRefresh = false) {
  if (!APP_ID || !APP_SECRET) {
    throw new Error("未配置 FEISHU_APP_ID 或 FEISHU_APP_SECRET，请先在 MCP 市场填写飞书应用凭据。");
  }
  const now = Date.now();
  if (!forceRefresh && cachedTenantToken && now < cachedTenantExpireAt) {
    return cachedTenantToken;
  }
  if (tokenRefreshPromise && !forceRefresh) {
    return tokenRefreshPromise;
  }
  tokenRefreshPromise = (async () => {
    const url = `${BASE_URL}/open-apis/auth/v3/tenant_access_token/internal`;
    const res = await fetchJsonWithTimeout(url, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ app_id: APP_ID, app_secret: APP_SECRET }),
    });
    const data = res.body && typeof res.body === "object" ? res.body : {};
    if (!res.ok || data.code !== 0 || !data.tenant_access_token) {
      const code = data.code !== undefined ? `code=${data.code}` : `http=${res.status}`;
      const msg = data.msg || data.message || "获取 tenant_access_token 失败";
      throw new Error(`飞书鉴权失败（${code}）：${sanitizeText(msg)}。请核对 App ID、App Secret 以及应用是否已发布启用。`);
    }
    const expireSec = Number(data.expire) > 0 ? Number(data.expire) : 7200;
    cachedTenantToken = String(data.tenant_access_token);
    cachedTenantExpireAt = Date.now() + Math.max(60, expireSec - 300) * 1000;
    return cachedTenantToken;
  })();
  try {
    return await tokenRefreshPromise;
  } finally {
    tokenRefreshPromise = null;
  }
}

function buildQuery(params) {
  if (!params || typeof params !== "object") return "";
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === "") continue;
    if (Array.isArray(v)) {
      for (const item of v) {
        if (item !== undefined && item !== null && item !== "") {
          sp.append(k, String(item));
        }
      }
    } else {
      sp.set(k, String(v));
    }
  }
  const qs = sp.toString();
  return qs ? `?${qs}` : "";
}

function validateOpenApiPath(path) {
  const p = String(path || "").trim();
  if (!p.startsWith("/open-apis/")) {
    throw new Error("path 必须以 /open-apis/ 开头。");
  }
  if (p.includes("://") || p.includes("..") || p.includes("@") || /\s/.test(p)) {
    throw new Error("path 包含非法字符，已拒绝请求。");
  }
  return p;
}

const TOKEN_EXPIRED_CODES = new Set([99991661, 99991663, 99991664, 99991671]);

async function callFeishuApi({ method = "GET", path, query, body, preferUserToken = false }) {
  const cleanPath = validateOpenApiPath(path);
  const useUser = Boolean(preferUserToken && USER_ACCESS_TOKEN);
  const upperMethod = String(method || "GET").toUpperCase();
  if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(upperMethod)) {
    throw new Error(`不支持的 HTTP 方法：${upperMethod}`);
  }
  const url = `${BASE_URL}${cleanPath}${buildQuery(query)}`;

  const execute = async (forceRefresh) => {
    const token = useUser ? USER_ACCESS_TOKEN : await getTenantAccessToken(forceRefresh);
    const headers = {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json; charset=utf-8",
    };
    const fetchOptions = { method: upperMethod, headers };
    if (body !== undefined && body !== null && upperMethod !== "GET") {
      fetchOptions.body = typeof body === "string" ? body : JSON.stringify(body);
    }
    return fetchJsonWithTimeout(url, fetchOptions);
  };

  let res = await execute(false);
  const firstCode = res.body && typeof res.body === "object" ? Number(res.body.code) : NaN;
  if (!useUser && (res.status === 401 || TOKEN_EXPIRED_CODES.has(firstCode))) {
    cachedTenantToken = "";
    cachedTenantExpireAt = 0;
    res = await execute(true);
  }

  const data = res.body && typeof res.body === "object" ? res.body : {};
  if (!res.ok || (data.code !== undefined && data.code !== 0)) {
    const code = data.code !== undefined ? `code=${data.code}` : `http=${res.status}`;
    const msg = data.msg || data.message || res.rawText || "飞书接口调用失败";
    throw new Error(`飞书接口返回错误（${code}）：${sanitizeText(msg)}`);
  }
  return data.data !== undefined ? data.data : data;
}

function normalizeDocId(raw) {
  const s = String(raw || "").trim();
  if (!s) throw new Error("document_id 不能为空。");
  const match = s.match(/\/docx\/([A-Za-z0-9]+)/);
  return match ? match[1] : s;
}

function toUnixSecondsString(value) {
  if (value === undefined || value === null || value === "") return undefined;
  const s = String(value).trim();
  if (/^\d{10}$/.test(s)) return s;
  if (/^\d{13}$/.test(s)) return String(Math.floor(Number(s) / 1000));
  const ms = Date.parse(s);
  if (!Number.isNaN(ms)) return String(Math.floor(ms / 1000));
  return s;
}

const TOOLS = [
  {
    name: "feishu_list_chats",
    description: "获取机器人所在飞书群聊列表（L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        page_size: { type: "integer", description: "每页数量（1-100，默认 20）", minimum: 1, maximum: 100 },
        page_token: { type: "string", description: "分页游标" },
        sort_type: { type: "string", description: "排序方式（如 ByCreateTimeAsc / ByActiveTimeDesc）" },
      },
    },
  },
  {
    name: "feishu_send_message",
    description: "向指定飞书群聊或用户发送文本或富文本消息（L1 写入）。",
    inputSchema: {
      type: "object",
      required: ["receive_id", "content"],
      properties: {
        receive_id: { type: "string", description: "接收方 ID（群 chat_id、用户 open_id / user_id / email）" },
        receive_id_type: {
          type: "string",
          enum: ["chat_id", "open_id", "user_id", "union_id", "email"],
          description: "接收方 ID 类型，默认 chat_id",
        },
        msg_type: {
          type: "string",
          enum: ["text", "post", "interactive"],
          description: "消息类型，默认 text",
        },
        content: {
          description: "消息内容：text 模式可直接传纯文本或 JSON 字符串；post/interactive 传对象或 JSON 字符串",
        },
      },
    },
  },
  {
    name: "feishu_get_doc_content",
    description: "读取飞书新版云文档（docx）的纯文本内容（L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["document_id"],
      properties: {
        document_id: { type: "string", description: "飞书文档 ID 或完整 docx 链接" },
        lang: { type: "integer", description: "语言：0 中文，1 英文，2 日文" },
        use_user_token: { type: "boolean", description: "是否优先使用 FEISHU_USER_ACCESS_TOKEN（默认当已配置时自动启用）" },
      },
    },
  },
  {
    name: "feishu_create_doc",
    description: "创建飞书云文档（docx），并可选写入初始纯文本段落（L1 写入）。",
    inputSchema: {
      type: "object",
      required: ["title"],
      properties: {
        title: { type: "string", description: "文档标题" },
        folder_token: { type: "string", description: "目标云空间文件夹 token（可选）" },
        content: { type: "string", description: "可选初始正文，按换行自动分段写入" },
        use_user_token: { type: "boolean", description: "是否优先使用 FEISHU_USER_ACCESS_TOKEN（默认当已配置时自动启用）" },
      },
    },
  },
  {
    name: "feishu_bitable_list_records",
    description: "查询飞书多维表格数据表记录（L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["app_token", "table_id"],
      properties: {
        app_token: { type: "string", description: "多维表格 app_token" },
        table_id: { type: "string", description: "数据表 table_id" },
        view_id: { type: "string", description: "视图 view_id（可选）" },
        filter: { type: "string", description: "筛选公式（可选）" },
        page_size: { type: "integer", description: "每页数量（1-500，默认 20）", minimum: 1, maximum: 500 },
        page_token: { type: "string", description: "分页游标" },
      },
    },
  },
  {
    name: "feishu_bitable_create_record",
    description: "向飞书多维表格新增一条记录（L1 写入）。",
    inputSchema: {
      type: "object",
      required: ["app_token", "table_id", "fields"],
      properties: {
        app_token: { type: "string", description: "多维表格 app_token" },
        table_id: { type: "string", description: "数据表 table_id" },
        fields: { type: "object", description: "字段名到字段值的映射对象" },
      },
    },
  },
  {
    name: "feishu_bitable_update_record",
    description: "更新飞书多维表格指定记录（L1 写入）。",
    inputSchema: {
      type: "object",
      required: ["app_token", "table_id", "record_id", "fields"],
      properties: {
        app_token: { type: "string", description: "多维表格 app_token" },
        table_id: { type: "string", description: "数据表 table_id" },
        record_id: { type: "string", description: "记录 record_id" },
        fields: { type: "object", description: "要更新的字段键值对" },
      },
    },
  },
  {
    name: "feishu_list_calendar_events",
    description: "查询飞书日历日程列表（L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        calendar_id: { type: "string", description: "日历 ID，默认 primary" },
        start_time: { type: "string", description: "开始时间（秒级时间戳或 ISO 时间字符串）" },
        end_time: { type: "string", description: "结束时间（秒级时间戳或 ISO 时间字符串）" },
        page_size: { type: "integer", description: "每页数量（默认 50，最大 500）", minimum: 1, maximum: 500 },
        page_token: { type: "string", description: "分页游标" },
      },
    },
  },
  {
    name: "feishu_call_openapi",
    description: "调用任意飞书 OpenAPI 路径（自动携带有效 Bearer Token，L1 写入）。",
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: {
        method: { type: "string", enum: ["GET", "POST", "PUT", "PATCH", "DELETE"], description: "HTTP 方法，默认 GET" },
        path: { type: "string", description: "以 /open-apis/ 开头的路径" },
        query: { type: "object", description: "URL 查询参数对象（可选）" },
        body: { type: "object", description: "JSON 请求体（可选）" },
        use_user_token: { type: "boolean", description: "是否使用 FEISHU_USER_ACCESS_TOKEN（默认 false）" },
      },
    },
  },
];

async function handleToolCall(name, args = {}) {
  switch (name) {
    case "feishu_list_chats": {
      const data = await callFeishuApi({
        method: "GET",
        path: "/open-apis/im/v1/chats",
        query: {
          page_size: args.page_size ?? 20,
          page_token: args.page_token,
          sort_type: args.sort_type,
        },
      });
      return toolSuccess(data);
    }

    case "feishu_send_message": {
      const receiveId = String(args.receive_id || "").trim();
      if (!receiveId) throw new Error("receive_id 不能为空。");
      const receiveIdType = String(args.receive_id_type || "chat_id").trim();
      const msgType = String(args.msg_type || "text").trim();
      let serializedContent;
      if (typeof args.content === "string") {
        const trimmed = args.content.trim();
        if (msgType === "text" && !trimmed.startsWith("{")) {
          serializedContent = JSON.stringify({ text: args.content });
        } else {
          serializedContent = args.content;
        }
      } else if (args.content && typeof args.content === "object") {
        serializedContent = JSON.stringify(args.content);
      } else {
        throw new Error("content 不能为空。");
      }
      const data = await callFeishuApi({
        method: "POST",
        path: "/open-apis/im/v1/messages",
        query: { receive_id_type: receiveIdType },
        body: {
          receive_id: receiveId,
          msg_type: msgType,
          content: serializedContent,
        },
      });
      return toolSuccess(data);
    }

    case "feishu_get_doc_content": {
      const docId = normalizeDocId(args.document_id);
      const preferUser = args.use_user_token !== undefined ? Boolean(args.use_user_token) : Boolean(USER_ACCESS_TOKEN);
      const data = await callFeishuApi({
        method: "GET",
        path: `/open-apis/docx/v1/documents/${encodeURIComponent(docId)}/raw_content`,
        query: args.lang !== undefined ? { lang: args.lang } : undefined,
        preferUserToken: preferUser,
      });
      return toolSuccess(data);
    }

    case "feishu_create_doc": {
      const title = String(args.title || "").trim();
      if (!title) throw new Error("title 不能为空。");
      const preferUser = args.use_user_token !== undefined ? Boolean(args.use_user_token) : Boolean(USER_ACCESS_TOKEN);
      const createBody = { title };
      if (args.folder_token) createBody.folder_token = String(args.folder_token).trim();
      const created = await callFeishuApi({
        method: "POST",
        path: "/open-apis/docx/v1/documents",
        body: createBody,
        preferUserToken: preferUser,
      });
      const docId = created?.document?.document_id;
      const content = typeof args.content === "string" ? args.content : "";
      let blocksWritten = 0;
      if (docId && content.trim()) {
        const lines = content.split(/\r?\n/).filter((line) => line.length > 0);
        for (let i = 0; i < lines.length; i += 50) {
          const chunk = lines.slice(i, i + 50).map((line) => ({
            block_type: 2,
            text: {
              elements: [{ text_run: { content: line } }],
            },
          }));
          await callFeishuApi({
            method: "POST",
            path: `/open-apis/docx/v1/documents/${encodeURIComponent(docId)}/blocks/${encodeURIComponent(docId)}/children`,
            body: { children: chunk },
            preferUserToken: preferUser,
          });
          blocksWritten += chunk.length;
        }
      }
      return toolSuccess({ document: created?.document ?? created, blocks_written: blocksWritten });
    }

    case "feishu_bitable_list_records": {
      const appToken = String(args.app_token || "").trim();
      const tableId = String(args.table_id || "").trim();
      if (!appToken || !tableId) throw new Error("app_token 与 table_id 不能为空。");
      const data = await callFeishuApi({
        method: "GET",
        path: `/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/records`,
        query: {
          view_id: args.view_id,
          filter: args.filter,
          page_size: args.page_size ?? 20,
          page_token: args.page_token,
        },
      });
      return toolSuccess(data);
    }

    case "feishu_bitable_create_record": {
      const appToken = String(args.app_token || "").trim();
      const tableId = String(args.table_id || "").trim();
      if (!appToken || !tableId) throw new Error("app_token 与 table_id 不能为空。");
      if (!args.fields || typeof args.fields !== "object") throw new Error("fields 必须为对象。");
      const data = await callFeishuApi({
        method: "POST",
        path: `/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/records`,
        body: { fields: args.fields },
      });
      return toolSuccess(data);
    }

    case "feishu_bitable_update_record": {
      const appToken = String(args.app_token || "").trim();
      const tableId = String(args.table_id || "").trim();
      const recordId = String(args.record_id || "").trim();
      if (!appToken || !tableId || !recordId) throw new Error("app_token、table_id、record_id 不能为空。");
      if (!args.fields || typeof args.fields !== "object") throw new Error("fields 必须为对象。");
      const data = await callFeishuApi({
        method: "PUT",
        path: `/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/records/${encodeURIComponent(recordId)}`,
        body: { fields: args.fields },
      });
      return toolSuccess(data);
    }

    case "feishu_list_calendar_events": {
      const calendarId = String(args.calendar_id || "primary").trim() || "primary";
      const data = await callFeishuApi({
        method: "GET",
        path: `/open-apis/calendar/v4/calendars/${encodeURIComponent(calendarId)}/events`,
        query: {
          start_time: toUnixSecondsString(args.start_time),
          end_time: toUnixSecondsString(args.end_time),
          page_size: args.page_size ?? 50,
          page_token: args.page_token,
        },
        preferUserToken: Boolean(USER_ACCESS_TOKEN),
      });
      return toolSuccess(data);
    }

    case "feishu_call_openapi": {
      const data = await callFeishuApi({
        method: args.method || "GET",
        path: args.path,
        query: args.query,
        body: args.body,
        preferUserToken: Boolean(args.use_user_token),
      });
      return toolSuccess(data);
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
        await getTenantAccessToken(true);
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
