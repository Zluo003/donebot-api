#!/usr/bin/env node
// DoneBot Managed MCP Server: SiYuan Notes Local Kernel API
// Zero external dependencies; requires Node.js >= 20.
// Protocol: MCP JSON-RPC 2.0 over stdio (newline-delimited JSON).

import { createInterface } from "node:readline";

const SERVER_NAME = "donebot-siyuan-notes-mcp";
const SERVER_VERSION = "1.0.0";
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const REQUEST_TIMEOUT_MS = 15_000;

const SIYUAN_API_TOKEN = (process.env.SIYUAN_API_TOKEN || "").trim();
const SIYUAN_BASE_URL = ((process.env.SIYUAN_BASE_URL || "http://127.0.0.1:6806").trim() || "http://127.0.0.1:6806").replace(/\/+$/, "");

const FORBIDDEN_SQL_KEYWORDS = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|ATTACH|DETACH|PRAGMA|VACUUM|REINDEX|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|TRIGGER|EXEC|EXECUTE|LOAD_EXTENSION|MERGE|TRUNCATE|GRANT|REVOKE)\b/i;

function sanitizeText(input) {
  let out = String(input ?? "");
  if (SIYUAN_API_TOKEN && SIYUAN_API_TOKEN.length >= 4) {
    out = out.split(SIYUAN_API_TOKEN).join("[REDACTED]");
  }
  out = out.replace(/Token\s+[A-Za-z0-9._\-+/=]+/gi, "Token [REDACTED]");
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

function stripSqlCommentsAndLiterals(sql) {
  let out = "";
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i];
    const next = i + 1 < n ? sql[i + 1] : "";

    // Single-line comment --
    if (ch === "-" && next === "-") {
      i += 2;
      while (i < n && sql[i] !== "\n") i++;
      out += " ";
      continue;
    }

    // Block comment /* ... */
    if (ch === "/" && next === "*") {
      i += 2;
      let closed = false;
      while (i + 1 < n) {
        if (sql[i] === "*" && sql[i + 1] === "/") {
          i += 2;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) {
        throw new Error("SQL 语句包含未闭合的块注释，已拒绝执行。");
      }
      out += " ";
      continue;
    }

    // Single-quoted string literal
    if (ch === "'") {
      i++;
      let closed = false;
      while (i < n) {
        if (sql[i] === "'") {
          if (i + 1 < n && sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) {
        throw new Error("SQL 语句包含未闭合的字符串字面量，已拒绝执行。");
      }
      out += " '' ";
      continue;
    }

    // Double-quoted identifier
    if (ch === '"') {
      i++;
      let closed = false;
      while (i < n) {
        if (sql[i] === '"') {
          if (i + 1 < n && sql[i + 1] === '"') {
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) {
        throw new Error("SQL 语句包含未闭合的双引号标识符，已拒绝执行。");
      }
      out += ' "" ';
      continue;
    }

    out += ch;
    i++;
  }
  return out;
}

function validateReadOnlySelectSql(rawStmt) {
  const trimmed = String(rawStmt || "").trim();
  if (!trimmed) {
    throw new Error("stmt（SQL 查询语句）不能为空。");
  }
  const stripped = stripSqlCommentsAndLiterals(trimmed).trim();
  const withoutTrailingSemicolon = stripped.replace(/;\s*$/, "").trim();
  if (!withoutTrailingSemicolon) {
    throw new Error("SQL 查询语句不能为空。");
  }
  if (withoutTrailingSemicolon.includes(";")) {
    throw new Error("安全拦截：禁止执行包含多条语句（分号分隔）的 SQL。");
  }
  if (!/^SELECT\b/i.test(withoutTrailingSemicolon)) {
    throw new Error("安全拦截：siyuan_search_sql 仅允许执行只读 SELECT 查询语句，已拒绝非 SELECT 语句。");
  }
  if (FORBIDDEN_SQL_KEYWORDS.test(withoutTrailingSemicolon)) {
    throw new Error("安全拦截：SQL 包含禁止的写入或管理关键字，仅允许只读 SELECT 查询。");
  }
  if (/\bINTO\s+(OUTFILE|DUMPFILE)\b/i.test(withoutTrailingSemicolon)) {
    throw new Error("安全拦截：禁止 SQL 文件导出语句。");
  }
  return trimmed.replace(/;\s*$/, "");
}

function normalizeSiYuanDocPath(rawPath) {
  const s = String(rawPath || "").trim().replace(/\\/g, "/");
  if (!s) {
    throw new Error("path（文档路径）不能为空，例如 /周报/2026-11。");
  }
  if (s.includes("..") || s.includes("\0")) {
    throw new Error("文档路径包含非法字符（.. 或空字节）。");
  }
  return s.startsWith("/") ? s : `/${s}`;
}

async function callSiYuanApi(endpoint, body = {}) {
  if (!SIYUAN_API_TOKEN) {
    throw new Error("未配置 SIYUAN_API_TOKEN，请在思源笔记「设置 → 关于 → API Token」复制并填写。");
  }
  const url = `${SIYUAN_BASE_URL}${endpoint}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Token ${SIYUAN_API_TOKEN}`,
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
    const obj = parsed && typeof parsed === "object" ? parsed : {};
    if (!res.ok || (obj.code !== undefined && obj.code !== 0)) {
      const code = obj.code !== undefined ? `code=${obj.code}` : `http=${res.status}`;
      const msg = obj.msg || obj.message || rawText || "思源内核接口调用失败";
      const hint = res.status === 401 || res.status === 403 || obj.code === 401
        ? "（API Token 校验失败，请在思源笔记「设置 → 关于 → API Token」核对。）"
        : "";
      throw new Error(`思源笔记返回错误（${code}）：${sanitizeText(msg)}${hint}`);
    }
    return obj.data;
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new Error(`连接思源笔记内核超时（>${REQUEST_TIMEOUT_MS / 1000}s），请检查思源服务状态。`);
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    if (/ECONNREFUSED|fetch failed/i.test(rawMsg) && !rawMsg.includes("思源笔记返回错误")) {
      throw new Error(`无法连接到思源笔记内核（${sanitizeText(SIYUAN_BASE_URL)}），请先启动思源笔记桌面端或确认内核服务端口已开启。`);
    }
    throw new Error(sanitizeText(rawMsg));
  } finally {
    clearTimeout(timer);
  }
}

async function verifyOnInit() {
  await callSiYuanApi("/api/notebook/lsNotebooks", {});
}

const TOOLS = [
  {
    name: "siyuan_list_notebooks",
    description: "列出思源笔记全部笔记本的名称、ID、排序与关闭状态（L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        include_closed: { type: "boolean", description: "是否包含已关闭的笔记本，默认 true" },
      },
    },
  },
  {
    name: "siyuan_search_sql",
    description: "使用只读 SELECT SQL 检索思源 blocks/spans/refs 等数据表（严格拦截非 SELECT 与写操作语句，L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["stmt"],
      properties: {
        stmt: {
          type: "string",
          description: "只读 SQL 查询语句，必须以 SELECT 开头（例如 SELECT id, content, hpath FROM blocks WHERE content LIKE '%会议%' LIMIT 20）",
        },
        limit: {
          type: "integer",
          description: "最大返回行数（1-200，默认 50，防止上下文过大）",
          minimum: 1,
          maximum: 200,
        },
      },
    },
  },
  {
    name: "siyuan_get_doc_markdown",
    description: "按文档或块 ID 导出思源文档的完整 Markdown 正文与路径（L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "文档或根块 ID（如 20261129120000-abcdefg）" },
      },
    },
  },
  {
    name: "siyuan_create_doc",
    description: "在指定思源笔记本的路径下创建新的 Markdown 文档（L1 写入）。",
    inputSchema: {
      type: "object",
      required: ["notebook", "path", "markdown"],
      properties: {
        notebook: { type: "string", description: "目标笔记本 ID（可先通过 siyuan_list_notebooks 获取）" },
        path: { type: "string", description: "文档人类可读路径，以 / 开头（如 /周报/2026-W48）" },
        markdown: { type: "string", description: "Markdown 文档正文内容" },
      },
    },
  },
  {
    name: "siyuan_append_block",
    description: "向指定思源文档或父块末尾追加新的 Markdown 内容块（L1 写入）。",
    inputSchema: {
      type: "object",
      required: ["parent_id", "markdown"],
      properties: {
        parent_id: { type: "string", description: "目标文档 ID 或父块 ID" },
        markdown: { type: "string", description: "要追加的 Markdown 内容" },
        data_type: { type: "string", enum: ["markdown", "dom"], description: "数据格式，默认 markdown" },
      },
    },
  },
];

async function handleToolCall(name, args = {}) {
  switch (name) {
    case "siyuan_list_notebooks": {
      const data = await callSiYuanApi("/api/notebook/lsNotebooks", {});
      const includeClosed = args.include_closed !== false;
      const list = Array.isArray(data?.notebooks) ? data.notebooks : [];
      const filtered = includeClosed ? list : list.filter((nb) => !nb.closed);
      return toolSuccess({
        count: filtered.length,
        notebooks: filtered.map((nb) => ({
          id: nb.id,
          name: nb.name,
          icon: nb.icon || "",
          sort: nb.sort ?? 0,
          closed: Boolean(nb.closed),
        })),
      });
    }

    case "siyuan_search_sql": {
      const cleanStmt = validateReadOnlySelectSql(args.stmt);
      const maxRows = Number.isInteger(args.limit) ? Math.min(200, Math.max(1, args.limit)) : 50;
      const data = await callSiYuanApi("/api/query/sql", { stmt: cleanStmt });
      const rows = Array.isArray(data) ? data : [];
      const sliced = rows.slice(0, maxRows);
      return toolSuccess({
        stmt: cleanStmt,
        total_rows: rows.length,
        returned_rows: sliced.length,
        truncated: rows.length > sliced.length,
        rows: sliced,
      });
    }

    case "siyuan_get_doc_markdown": {
      const id = String(args.id || "").trim();
      if (!id) throw new Error("id 不能为空。");
      const data = await callSiYuanApi("/api/export/exportMdContent", { id });
      return toolSuccess({
        id,
        hPath: data?.hPath || "",
        content: data?.content ?? "",
      });
    }

    case "siyuan_create_doc": {
      const notebook = String(args.notebook || "").trim();
      if (!notebook) throw new Error("notebook（笔记本 ID）不能为空。");
      const docPath = normalizeSiYuanDocPath(args.path);
      if (typeof args.markdown !== "string") throw new Error("markdown 必须为字符串。");
      const docId = await callSiYuanApi("/api/filetree/createDocWithMd", {
        notebook,
        path: docPath,
        markdown: args.markdown,
      });
      return toolSuccess({
        notebook,
        path: docPath,
        doc_id: docId,
      });
    }

    case "siyuan_append_block": {
      const parentID = String(args.parent_id || "").trim();
      if (!parentID) throw new Error("parent_id 不能为空。");
      const content = typeof args.markdown === "string" ? args.markdown : "";
      if (!content.trim()) throw new Error("markdown 内容不能为空。");
      const dataType = args.data_type === "dom" ? "dom" : "markdown";
      const result = await callSiYuanApi("/api/block/appendBlock", {
        dataType,
        data: content,
        parentID,
      });
      return toolSuccess({
        parent_id: parentID,
        data_type: dataType,
        result,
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
