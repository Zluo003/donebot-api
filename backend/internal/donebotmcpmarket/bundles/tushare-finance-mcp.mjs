#!/usr/bin/env node
// DoneBot Managed MCP Server: Tushare Pro Financial Data
// Zero external dependencies; requires Node.js >= 20.
// Protocol: MCP JSON-RPC 2.0 over stdio (newline-delimited JSON).

import { createInterface } from "node:readline";

const SERVER_NAME = "donebot-tushare-finance-mcp";
const SERVER_VERSION = "1.0.0";
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const REQUEST_TIMEOUT_MS = 20_000;

const TUSHARE_TOKEN = (process.env.TUSHARE_TOKEN || "").trim();
const TUSHARE_API_URL = ((process.env.TUSHARE_API_URL || "https://api.tushare.pro").trim() || "https://api.tushare.pro").replace(/\/+$/, "");

const DEFAULT_FINA_FIELDS = [
  "ts_code",
  "ann_date",
  "end_date",
  "eps",
  "roe",
  "roe_dt",
  "roa",
  "grossprofit_margin",
  "netprofit_margin",
  "debt_to_assets",
  "or_yoy",
  "netprofit_yoy",
  "q_sales_yoy",
  "q_profit_yoy",
].join(",");

function sanitizeText(input) {
  let out = String(input ?? "");
  if (TUSHARE_TOKEN && TUSHARE_TOKEN.length >= 4) {
    out = out.split(TUSHARE_TOKEN).join("[REDACTED]");
  }
  out = out.replace(/("token"\s*:\s*")[^"]*(")/gi, "$1[REDACTED]$2");
  out = out.replace(/(token\s*=\s*)[A-Za-z0-9._\-+/]+/gi, "$1[REDACTED]");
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

function cleanParams(obj) {
  const out = {};
  if (!obj || typeof obj !== "object") return out;
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined && v !== null && v !== "") {
      out[k] = v;
    }
  }
  return out;
}

function normalizeDate(val) {
  if (val === undefined || val === null || val === "") return undefined;
  const s = String(val).replace(/-/g, "").trim();
  if (!/^\d{8}$/.test(s)) {
    throw new Error(`日期格式无效（应为 YYYYMMDD 或 YYYY-MM-DD）：${val}`);
  }
  return s;
}

function normalizeTsCode(raw) {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const parts = String(raw)
    .split(/[\s,，]+/)
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean)
    .map((code) => {
      if (/^\d{6}\.(SH|SZ|BJ)$/.test(code) || /^[A-Z0-9]+\.[A-Z]+$/.test(code)) {
        return code;
      }
      if (/^\d{6}$/.test(code)) {
        if (code.startsWith("6") || code.startsWith("5") || code.startsWith("90")) return `${code}.SH`;
        if (code.startsWith("4") || code.startsWith("8") || code.startsWith("92")) return `${code}.BJ`;
        return `${code}.SZ`;
      }
      return code;
    });
  return parts.join(",");
}

function clampLimit(val, fallback = 50, max = 500) {
  if (!Number.isInteger(val)) return fallback;
  return Math.min(max, Math.max(1, val));
}

function convertTabularToObjects(fields, items, limit) {
  const safeFields = Array.isArray(fields) ? fields.map((f) => String(f)) : [];
  const safeItems = Array.isArray(items) ? items : [];
  const totalRows = safeItems.length;
  const sliced = typeof limit === "number" && limit > 0 ? safeItems.slice(0, limit) : safeItems;
  const records = sliced.map((row) => {
    const obj = {};
    if (Array.isArray(row)) {
      for (let i = 0; i < safeFields.length; i++) {
        obj[safeFields[i]] = row[i] !== undefined ? row[i] : null;
      }
    }
    return obj;
  });
  return {
    fields: safeFields,
    total_rows: totalRows,
    returned_rows: records.length,
    truncated: totalRows > records.length,
    records,
  };
}

async function callTushare({ apiName, params = {}, fields = "", limit = 50 }) {
  if (!TUSHARE_TOKEN) {
    throw new Error("未配置 TUSHARE_TOKEN，请先在 MCP 市场填写 Tushare 接口 Token。");
  }
  const cleanApiName = String(apiName || "").trim();
  if (!/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(cleanApiName)) {
    throw new Error(`无效的 Tushare api_name：${cleanApiName}`);
  }

  const payload = {
    api_name: cleanApiName,
    token: TUSHARE_TOKEN,
    params: cleanParams(params),
    fields: typeof fields === "string" ? fields.trim() : "",
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(TUSHARE_API_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        Accept: "application/json",
      },
      body: JSON.stringify(payload),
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
    if (!res.ok || (data.code !== undefined && data.code !== 0)) {
      const code = data.code !== undefined ? `code=${data.code}` : `http=${res.status}`;
      const rawMsg = data.msg || data.message || rawText || "Tushare 接口调用失败";
      const safeMsg = sanitizeText(rawMsg);
      const isAuthErr = data.code === 40101 || data.code === -2001 || /token/i.test(safeMsg);
      const hint = isAuthErr
        ? "（请前往 Tushare 个人主页核对 Token 是否正确或已重置。）"
        : data.code === 40203
          ? "（当前账号积分或接口权限不足，或触发频率限制。）"
          : "";
      throw new Error(`Tushare 接口返回错误（${code}）：${safeMsg}${hint}`);
    }

    const table = data.data && typeof data.data === "object" ? data.data : {};
    const converted = convertTabularToObjects(table.fields, table.items, limit);
    return {
      api_name: cleanApiName,
      ...converted,
    };
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new Error(`Tushare 接口请求超时（>${REQUEST_TIMEOUT_MS / 1000}s），请检查网络后重试。`);
    }
    throw err instanceof Error ? new Error(sanitizeText(err.message)) : new Error(sanitizeText(String(err)));
  } finally {
    clearTimeout(timer);
  }
}

async function verifyOnInit() {
  await callTushare({
    apiName: "trade_cal",
    params: { exchange: "SSE", start_date: "20250102", end_date: "20250102" },
    fields: "exchange,cal_date,is_open",
    limit: 1,
  });
}

const TOOLS = [
  {
    name: "tushare_daily",
    description: "查询 A 股日线行情（开高低收、涨跌幅、成交量、成交额，L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        ts_code: { type: "string", description: "股票代码（如 600519.SH 或 600519，支持逗号分隔多只）" },
        trade_date: { type: "string", description: "交易日期（YYYYMMDD 或 YYYY-MM-DD）" },
        start_date: { type: "string", description: "开始日期（YYYYMMDD 或 YYYY-MM-DD）" },
        end_date: { type: "string", description: "结束日期（YYYYMMDD 或 YYYY-MM-DD）" },
        fields: { type: "string", description: "可选返回字段列表（逗号分隔），留空返回全部默认字段" },
        limit: { type: "integer", description: "最多返回条数（1-500，默认 60）", minimum: 1, maximum: 500 },
      },
    },
  },
  {
    name: "tushare_stock_basic",
    description: "查询与搜索 A 股股票代码、简称、行业、上市状态与板块基本信息（L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        keyword: { type: "string", description: "可选模糊搜索关键字（按股票名称/代码/行业过滤）" },
        ts_code: { type: "string", description: "指定股票代码（如 000001.SZ 或 000001）" },
        name: { type: "string", description: "精确股票名称" },
        exchange: { type: "string", enum: ["SSE", "SZSE", "BSE"], description: "交易所代码（可选）" },
        list_status: { type: "string", enum: ["L", "D", "P"], description: "上市状态：L 上市（默认）/ D 退市 / P 暂停上市" },
        fields: { type: "string", description: "可选返回字段，默认 ts_code,symbol,name,area,industry,market,list_date" },
        limit: { type: "integer", description: "最多返回条数（1-500，默认 50）", minimum: 1, maximum: 500 },
      },
    },
  },
  {
    name: "tushare_fina_indicator",
    description: "查询上市公司财报核心财务指标（ROE、毛利率、净利率、资产负债率、营收与净利同比增速，L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["ts_code"],
      properties: {
        ts_code: { type: "string", description: "股票代码（如 600519.SH 或 600519）" },
        period: { type: "string", description: "报告期（如 20251231、20260331，可选）" },
        start_date: { type: "string", description: "公告/报告期开始日期（YYYYMMDD，可选）" },
        end_date: { type: "string", description: "公告/报告期结束日期（YYYYMMDD，可选）" },
        fields: { type: "string", description: "可选返回字段（传 * 返回全部字段，留空返回核心 14 项指标）" },
        limit: { type: "integer", description: "最多返回条数（1-200，默认 20）", minimum: 1, maximum: 200 },
      },
    },
  },
  {
    name: "tushare_top_list",
    description: "查询指定交易日 A 股每日龙虎榜上榜明细、净买入额与上榜理由（L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["trade_date"],
      properties: {
        trade_date: { type: "string", description: "交易日期（YYYYMMDD 或 YYYY-MM-DD，必填）" },
        ts_code: { type: "string", description: "可选筛选单只股票代码" },
        fields: { type: "string", description: "可选返回字段列表" },
        limit: { type: "integer", description: "最多返回条数（1-500，默认 50）", minimum: 1, maximum: 500 },
      },
    },
  },
  {
    name: "tushare_query",
    description: "通用 Tushare Pro 数据接口查询器，支持调用任意官方 api_name 并将表格自动转为 JSON 对象数组（L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["api_name"],
      properties: {
        api_name: { type: "string", description: "Tushare 官方接口名（如 daily_basic、income、balancesheet、index_daily、fund_nav）" },
        params: { type: "object", description: "接口查询参数对象（可选）" },
        fields: { type: "string", description: "逗号分隔的返回字段列表（可选）" },
        limit: { type: "integer", description: "最多返回条数（1-500，默认 50，防止上下文过大）", minimum: 1, maximum: 500 },
      },
    },
  },
];

async function handleToolCall(name, args = {}) {
  switch (name) {
    case "tushare_daily": {
      const tsCode = normalizeTsCode(args.ts_code);
      const tradeDate = normalizeDate(args.trade_date);
      const startDate = normalizeDate(args.start_date);
      const endDate = normalizeDate(args.end_date);
      if (!tsCode && !tradeDate) {
        throw new Error("请至少提供 ts_code 或 trade_date 之一。");
      }
      const res = await callTushare({
        apiName: "daily",
        params: {
          ts_code: tsCode,
          trade_date: tradeDate,
          start_date: startDate,
          end_date: endDate,
        },
        fields: args.fields || "",
        limit: clampLimit(args.limit, 60, 500),
      });
      return toolSuccess(res);
    }

    case "tushare_stock_basic": {
      const keyword = String(args.keyword || "").trim().toLowerCase();
      const limit = clampLimit(args.limit, 50, 500);
      const raw = await callTushare({
        apiName: "stock_basic",
        params: {
          ts_code: normalizeTsCode(args.ts_code),
          name: args.name ? String(args.name).trim() : undefined,
          exchange: args.exchange ? String(args.exchange).trim().toUpperCase() : undefined,
          list_status: args.list_status ? String(args.list_status).trim().toUpperCase() : "L",
        },
        fields: args.fields || "ts_code,symbol,name,area,industry,market,list_date",
        limit: keyword ? 10_000 : limit,
      });
      if (!keyword) {
        return toolSuccess(raw);
      }
      const matched = raw.records.filter((rec) => {
        const hay = [rec.ts_code, rec.symbol, rec.name, rec.industry, rec.area, rec.market]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        return hay.includes(keyword);
      });
      const sliced = matched.slice(0, limit);
      return toolSuccess({
        api_name: raw.api_name,
        keyword,
        fields: raw.fields,
        total_rows: matched.length,
        returned_rows: sliced.length,
        truncated: matched.length > sliced.length,
        records: sliced,
      });
    }

    case "tushare_fina_indicator": {
      const tsCode = normalizeTsCode(args.ts_code);
      if (!tsCode) {
        throw new Error("ts_code 不能为空（例如 600519.SH 或 600519）。");
      }
      const requestedFields = args.fields === "*" ? "" : (args.fields || DEFAULT_FINA_FIELDS);
      const res = await callTushare({
        apiName: "fina_indicator",
        params: {
          ts_code: tsCode,
          period: normalizeDate(args.period),
          start_date: normalizeDate(args.start_date),
          end_date: normalizeDate(args.end_date),
        },
        fields: requestedFields,
        limit: clampLimit(args.limit, 20, 200),
      });
      return toolSuccess(res);
    }

    case "tushare_top_list": {
      const tradeDate = normalizeDate(args.trade_date);
      if (!tradeDate) {
        throw new Error("trade_date 不能为空（例如 20261128）。");
      }
      const res = await callTushare({
        apiName: "top_list",
        params: {
          trade_date: tradeDate,
          ts_code: normalizeTsCode(args.ts_code),
        },
        fields: args.fields || "",
        limit: clampLimit(args.limit, 50, 500),
      });
      return toolSuccess(res);
    }

    case "tushare_query": {
      const apiName = String(args.api_name || "").trim();
      if (!apiName) {
        throw new Error("api_name 不能为空。");
      }
      const res = await callTushare({
        apiName,
        params: args.params && typeof args.params === "object" ? args.params : {},
        fields: typeof args.fields === "string" ? args.fields : "",
        limit: clampLimit(args.limit, 50, 500),
      });
      return toolSuccess(res);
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
