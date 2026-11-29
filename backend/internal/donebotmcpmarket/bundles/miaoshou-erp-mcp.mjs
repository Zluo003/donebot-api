#!/usr/bin/env node
// DoneBot Managed MCP Server: Miaoshou ERP OpenAPI (HMAC-SHA256)
// Zero external dependencies; requires Node.js >= 20.
// Protocol: MCP JSON-RPC 2.0 over stdio (newline-delimited JSON).

import { createHmac } from "node:crypto";
import { createInterface } from "node:readline";

const SERVER_NAME = "donebot-miaoshou-erp-mcp";
const SERVER_VERSION = "1.0.0";
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const REQUEST_TIMEOUT_MS = 20_000;

const APP_KEY = (process.env.MIAOSHOU_APP_KEY || "").trim();
const APP_SECRET = (process.env.MIAOSHOU_APP_SECRET || "").trim();
const BASE_URL = ((process.env.MIAOSHOU_BASE_URL || "https://openapi-erp.91miaoshou.com").trim() || "https://openapi-erp.91miaoshou.com").replace(/\/+$/, "");

function sanitizeText(input) {
  let out = String(input ?? "");
  if (APP_SECRET && APP_SECRET.length >= 4) {
    out = out.split(APP_SECRET).join("[REDACTED]");
  }
  out = out.replace(/("app_secret"|"appSecret")\s*:\s*"[^"]*"/gi, '$1:"[REDACTED]"');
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

function computeMiaoshouSign({ appKey, appSecret, path, timestamp, bodyJson }) {
  const payload = `${appSecret}${path}${timestamp}${appKey}${bodyJson}${appSecret}`;
  return createHmac("sha256", appSecret).update(payload, "utf8").digest("hex").toLowerCase();
}

function validateApiPath(rawPath) {
  const trimmed = String(rawPath || "").trim();
  if (!trimmed) throw new Error("API path 不能为空。");
  if (trimmed.includes("://") || trimmed.includes("..") || trimmed.includes("@") || /\s/.test(trimmed)) {
    throw new Error("API path 包含非法字符，已拒绝请求。");
  }
  const [pathname, rawQuery = ""] = trimmed.split("?");
  if (!pathname.startsWith("/open/v1/")) {
    throw new Error("妙手开放平台接口路径必须以 /open/v1/ 开头。");
  }
  return { pathname, rawQuery };
}

function buildQuery(rawQuery, extraQuery) {
  const sp = new URLSearchParams(rawQuery || "");
  if (extraQuery && typeof extraQuery === "object") {
    for (const [k, v] of Object.entries(extraQuery)) {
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
  }
  const qs = sp.toString();
  return qs ? `?${qs}` : "";
}

function cleanObject(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined && v !== null && v !== "") {
      out[k] = v;
    }
  }
  return out;
}

async function callMiaoshouApi({ method = "POST", path, query, body }) {
  if (!APP_KEY || !APP_SECRET) {
    throw new Error("未配置 MIAOSHOU_APP_KEY 或 MIAOSHOU_APP_SECRET，请先在 MCP 市场填写妙手 ERP 开放平台凭据。");
  }
  const upperMethod = String(method || "POST").toUpperCase();
  if (!["GET", "POST"].includes(upperMethod)) {
    throw new Error(`妙手 ERP 接口仅支持 GET 或 POST，收到：${upperMethod}`);
  }
  const { pathname, rawQuery } = validateApiPath(path);
  const qs = buildQuery(rawQuery, query);
  const url = `${BASE_URL}${pathname}${qs}`;

  let bodyJson = "";
  if (upperMethod !== "GET" && body !== undefined && body !== null) {
    bodyJson = typeof body === "string" ? body : JSON.stringify(body);
  }

  const timestamp = String(Math.floor(Date.now() / 1000));
  const sign = computeMiaoshouSign({
    appKey: APP_KEY,
    appSecret: APP_SECRET,
    path: pathname,
    timestamp,
    bodyJson,
  });

  const headers = {
    "Content-Type": "application/json",
    "x-app-key": APP_KEY,
    "x-timestamp": timestamp,
    "x-sign": sign,
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const fetchOpts = { method: upperMethod, headers, signal: controller.signal };
    if (upperMethod !== "GET" && bodyJson !== "") {
      fetchOpts.body = bodyJson;
    }
    const res = await fetch(url, fetchOpts);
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
    const hasBusinessErr =
      (typeof data.success === "boolean" && !data.success) ||
      (data.code !== undefined && data.code !== 0 && data.code !== "0" && data.code !== 200 && data.code !== "200" && data.code !== "SUCCESS");
    if (!res.ok || hasBusinessErr) {
      const code = data.code !== undefined ? `code=${data.code}` : `http=${res.status}`;
      const msg = data.message || data.msg || data.error || rawText || "妙手 ERP 接口调用失败";
      throw new Error(`妙手 ERP 返回错误（${code}）：${sanitizeText(msg)}`);
    }
    return data.data !== undefined ? data.data : data;
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new Error(`妙手 ERP 接口请求超时（>${REQUEST_TIMEOUT_MS / 1000}s），请检查网络或白名单设置。`);
    }
    throw err instanceof Error ? err : new Error(String(err));
  } finally {
    clearTimeout(timer);
  }
}

const TOOLS = [
  {
    name: "miaoshou_list_shops",
    description: "查询妙手 ERP 中已授权的店铺列表（/open/v1/shop/list，L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        platform: { type: "string", description: "电商平台筛选（可选，如 shopee / tiktok / temu / ozon 等）" },
        page_no: { type: "integer", description: "页码，默认 1", minimum: 1 },
        page_size: { type: "integer", description: "每页数量，默认 50", minimum: 1, maximum: 200 },
        extra: { type: "object", description: "透传给妙手接口的附加字段（可选）" },
      },
    },
  },
  {
    name: "miaoshou_list_orders",
    description: "按时间、状态或店铺分页拉取妙手 ERP 订单列表（/open/v1/order/list，L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        shop_ids: { type: "array", items: { type: "string" }, description: "店铺 ID 列表（可选）" },
        order_status: { type: "string", description: "订单状态筛选（可选）" },
        start_time: { type: "string", description: "开始时间（如 2026-01-01 00:00:00 或时间戳，可选）" },
        end_time: { type: "string", description: "结束时间（可选）" },
        page_no: { type: "integer", description: "页码，默认 1", minimum: 1 },
        page_size: { type: "integer", description: "每页数量，默认 20", minimum: 1, maximum: 200 },
        extra: { type: "object", description: "透传给妙手接口的附加字段（可选）" },
      },
    },
  },
  {
    name: "miaoshou_get_order_detail",
    description: "查询单个妙手 ERP 订单的完整详情（/open/v1/order/detail，L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["order_id"],
      properties: {
        order_id: { type: "string", description: "妙手订单号或平台订单号" },
        extra: { type: "object", description: "透传给妙手接口的附加字段（可选）" },
      },
    },
  },
  {
    name: "miaoshou_list_products",
    description: "查询妙手 ERP 商品或采集箱列表（/open/v1/product/list，L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        shop_id: { type: "string", description: "店铺 ID（可选）" },
        keyword: { type: "string", description: "商品标题/SKU 关键字（可选）" },
        status: { type: "string", description: "商品状态（可选）" },
        page_no: { type: "integer", description: "页码，默认 1", minimum: 1 },
        page_size: { type: "integer", description: "每页数量，默认 20", minimum: 1, maximum: 200 },
        extra: { type: "object", description: "透传给妙手接口的附加字段（可选）" },
      },
    },
  },
  {
    name: "miaoshou_list_purchases",
    description: "查询妙手 ERP 采购单列表（/open/v1/purchase/list，L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", description: "采购单状态（可选）" },
        start_time: { type: "string", description: "开始时间（可选）" },
        end_time: { type: "string", description: "结束时间（可选）" },
        page_no: { type: "integer", description: "页码，默认 1", minimum: 1 },
        page_size: { type: "integer", description: "每页数量，默认 20", minimum: 1, maximum: 200 },
        extra: { type: "object", description: "透传给妙手接口的附加字段（可选）" },
      },
    },
  },
  {
    name: "miaoshou_create_purchase",
    description: "在妙手 ERP 创建采购单或代发单（/open/v1/purchase/create，L2 涉及资金，请确认采购明细与金额后再执行）。",
    inputSchema: {
      type: "object",
      required: ["items"],
      properties: {
        supplier_id: { type: "string", description: "供应商 ID（可选）" },
        warehouse_id: { type: "string", description: "收货仓库 ID（可选）" },
        items: {
          type: "array",
          description: "采购商品明细数组",
          items: { type: "object" },
        },
        remark: { type: "string", description: "采购备注（可选）" },
        extra: { type: "object", description: "透传给妙手接口的附加字段（可选）" },
      },
    },
  },
  {
    name: "miaoshou_ship_order",
    description: "向妙手 ERP 订单回填快递单号并发货（/open/v1/order/ship，L1 写入）。",
    inputSchema: {
      type: "object",
      required: ["order_id", "logistics_company", "tracking_number"],
      properties: {
        order_id: { type: "string", description: "订单号" },
        logistics_company: { type: "string", description: "物流商/快递公司编码或名称" },
        tracking_number: { type: "string", description: "快递运单号" },
        extra: { type: "object", description: "透传给妙手接口的附加字段（可选）" },
      },
    },
  },
  {
    name: "miaoshou_call_api",
    description: "通用妙手 ERP /open/v1/* 接口调用器，自动完成 HMAC-SHA256 签名（L2 涉及资金/写操作风险）。",
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: {
        path: { type: "string", description: "以 /open/v1/ 开头的妙手开放平台接口路径" },
        method: { type: "string", enum: ["POST", "GET"], description: "HTTP 方法，默认 POST" },
        query: { type: "object", description: "URL 查询参数（可选）" },
        body: { type: "object", description: "JSON 请求体（可选；不传则按空字符串参与签名）" },
      },
    },
  },
];

async function handleToolCall(name, args = {}) {
  const extra = args.extra && typeof args.extra === "object" ? args.extra : {};

  switch (name) {
    case "miaoshou_list_shops": {
      const payload = {
        ...extra,
        ...cleanObject({
          platform: args.platform,
          pageNo: args.page_no ?? 1,
          pageSize: args.page_size ?? 50,
        }),
      };
      return toolSuccess(await callMiaoshouApi({ method: "POST", path: "/open/v1/shop/list", body: payload }));
    }

    case "miaoshou_list_orders": {
      const payload = {
        ...extra,
        ...cleanObject({
          shopIds: Array.isArray(args.shop_ids) && args.shop_ids.length > 0 ? args.shop_ids : undefined,
          orderStatus: args.order_status,
          startTime: args.start_time,
          endTime: args.end_time,
          pageNo: args.page_no ?? 1,
          pageSize: args.page_size ?? 20,
        }),
      };
      return toolSuccess(await callMiaoshouApi({ method: "POST", path: "/open/v1/order/list", body: payload }));
    }

    case "miaoshou_get_order_detail": {
      const orderId = String(args.order_id || "").trim();
      if (!orderId) throw new Error("order_id 不能为空。");
      const payload = { ...extra, orderId };
      return toolSuccess(await callMiaoshouApi({ method: "POST", path: "/open/v1/order/detail", body: payload }));
    }

    case "miaoshou_list_products": {
      const payload = {
        ...extra,
        ...cleanObject({
          shopId: args.shop_id,
          keyword: args.keyword,
          status: args.status,
          pageNo: args.page_no ?? 1,
          pageSize: args.page_size ?? 20,
        }),
      };
      return toolSuccess(await callMiaoshouApi({ method: "POST", path: "/open/v1/product/list", body: payload }));
    }

    case "miaoshou_list_purchases": {
      const payload = {
        ...extra,
        ...cleanObject({
          status: args.status,
          startTime: args.start_time,
          endTime: args.end_time,
          pageNo: args.page_no ?? 1,
          pageSize: args.page_size ?? 20,
        }),
      };
      return toolSuccess(await callMiaoshouApi({ method: "POST", path: "/open/v1/purchase/list", body: payload }));
    }

    case "miaoshou_create_purchase": {
      if (!Array.isArray(args.items) || args.items.length === 0) {
        throw new Error("items 必须为非空数组。");
      }
      const payload = {
        ...extra,
        ...cleanObject({
          supplierId: args.supplier_id,
          warehouseId: args.warehouse_id,
          remark: args.remark,
        }),
        items: args.items,
      };
      return toolSuccess(await callMiaoshouApi({ method: "POST", path: "/open/v1/purchase/create", body: payload }));
    }

    case "miaoshou_ship_order": {
      const orderId = String(args.order_id || "").trim();
      const logisticsCompany = String(args.logistics_company || "").trim();
      const trackingNumber = String(args.tracking_number || "").trim();
      if (!orderId || !logisticsCompany || !trackingNumber) {
        throw new Error("order_id、logistics_company、tracking_number 均为必填项。");
      }
      const payload = {
        ...extra,
        orderId,
        logisticsCompany,
        trackingNumber,
      };
      return toolSuccess(await callMiaoshouApi({ method: "POST", path: "/open/v1/order/ship", body: payload }));
    }

    case "miaoshou_call_api": {
      return toolSuccess(
        await callMiaoshouApi({
          method: args.method || "POST",
          path: args.path,
          query: args.query,
          body: args.body,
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
        await callMiaoshouApi({ method: "POST", path: "/open/v1/shop/list", body: { pageNo: 1, pageSize: 1 } });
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
