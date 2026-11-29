#!/usr/bin/env node
// DoneBot Managed MCP Server: Miaoshou ERP OpenAPI (HMAC-SHA256)
// Zero external dependencies; requires Node.js >= 20.
// Protocol: MCP JSON-RPC 2.0 over stdio (newline-delimited JSON).

import { createHmac } from "node:crypto";
import { createInterface } from "node:readline";

const SERVER_NAME = "donebot-miaoshou-erp-mcp";
const SERVER_VERSION = "1.1.0";
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const REQUEST_TIMEOUT_MS = 20_000;

const APP_KEY = (process.env.MIAOSHOU_APP_KEY || "").trim();
const APP_SECRET = (process.env.MIAOSHOU_APP_SECRET || "").trim();
const BASE_URL = ((process.env.MIAOSHOU_BASE_URL || "https://openapi-erp.91miaoshou.com").trim() || "https://openapi-erp.91miaoshou.com").replace(/\/+$/, "");

const PROBE_ENDPOINTS = [
  { path: "/open/v1/ewm/supplier/fetch/get_supplier_platform_list", body: {} },
  { path: "/open/v1/order/package/fetch/search_package_list", body: { page: 1, pageSize: 1 } },
  { path: "/open/v1/product/common_collect_box/common_collect_box/get_common_collect_box_list", body: { pageNo: 1, pageSize: 1 } },
];

const ERROR_CODE_HINTS = {
  appNotFound: "应用不存在、已禁用，或应用仍在审核中尚未变为「可用」状态，请核对 App ID (x-app-key) 与审核状态。",
  signMissing: "缺少签名请求头参数（x-app-key / x-timestamp / x-sign）。",
  signExpired: "请求时间戳已过期（与服务器时间偏差超过 300 秒），请同步本机系统时间后重试。",
  signInvalid: "签名验证不通过，请核对 App Secret 是否正确且无多余空格。",
  appNoPermission: "该应用暂未开通此接口权限，请在妙手后台「系统管理 → 开放平台」为应用补充勾选接口权限。",
  ipNotInWhitelist: "当前出口 IP 不在妙手账户白名单中，请前往妙手后台「系统管理 → 开放平台」添加白名单或关闭白名单限制。",
  routeNotFound: "接口路径不存在，请检查 path 是否与妙手开放平台文档一致。",
};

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

class MiaoshouApiError extends Error {
  constructor(message, { apiCode = "", httpStatus = 0 } = {}) {
    super(message);
    this.name = "MiaoshouApiError";
    this.apiCode = apiCode;
    this.httpStatus = httpStatus;
  }
}

function isSuccessBusinessResponse(data) {
  if (!data || typeof data !== "object") return true;
  if (typeof data.result === "string") {
    const r = data.result.toLowerCase();
    if (r === "fail" || r === "error" || r === "false") return false;
  }
  if (typeof data.success === "boolean" && !data.success) {
    return false;
  }
  if (data.code !== undefined && data.code !== null && data.code !== "") {
    const codeStr = String(data.code).toLowerCase();
    if (codeStr !== "success" && codeStr !== "0" && codeStr !== "200") {
      return false;
    }
  }
  return true;
}

async function callMiaoshouApi({ path, query, body }) {
  if (!APP_KEY || !APP_SECRET) {
    throw new Error("未配置 MIAOSHOU_APP_KEY 或 MIAOSHOU_APP_SECRET，请先在 MCP 市场填写妙手 ERP 开放平台凭据。");
  }
  const { pathname, rawQuery } = validateApiPath(path);
  const qs = buildQuery(rawQuery, query);
  const url = `${BASE_URL}${pathname}${qs}`;

  let bodyJson = "";
  if (body !== undefined && body !== null) {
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
    const fetchOpts = { method: "POST", headers, signal: controller.signal };
    if (bodyJson !== "") {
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
    const ok = res.ok && isSuccessBusinessResponse(data);
    if (!ok) {
      const apiCode = data.code !== undefined && data.code !== null ? String(data.code) : "";
      const codeLabel = apiCode ? `code=${apiCode}` : `http=${res.status}`;
      const rawMsg = data.message || data.msg || data.reason || data.error || rawText || "妙手 ERP 接口调用失败";
      const hint = ERROR_CODE_HINTS[apiCode]
        ? `（${ERROR_CODE_HINTS[apiCode]}）`
        : /RateLimit$/i.test(apiCode)
          ? "（请求频率超限，请稍后重试。）"
          : "";
      throw new MiaoshouApiError(
        `妙手 ERP 返回错误（${codeLabel}）：${sanitizeText(rawMsg)}${hint}`,
        { apiCode, httpStatus: res.status },
      );
    }
    return data.data !== undefined ? data.data : data;
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new Error(`妙手 ERP 接口请求超时（>${REQUEST_TIMEOUT_MS / 1000}s），请检查网络连接。`);
    }
    throw err instanceof Error ? err : new Error(String(err));
  } finally {
    clearTimeout(timer);
  }
}

async function verifyCredentialsOnInit() {
  let permissionDeniedOnly = false;
  for (const probe of PROBE_ENDPOINTS) {
    try {
      await callMiaoshouApi({ path: probe.path, body: probe.body });
      return;
    } catch (err) {
      if (err instanceof MiaoshouApiError && err.apiCode === "appNoPermission") {
        // Key, HMAC signature, and IP whitelist all succeeded; only this module wasn't checked in app scopes.
        permissionDeniedOnly = true;
        continue;
      }
      throw err;
    }
  }
  if (!permissionDeniedOnly) {
    throw new Error("妙手 ERP 凭据校验未通过。");
  }
}

const TOOLS = [
  {
    name: "miaoshou_list_shops",
    description: "按电商平台和站点查询妙手 ERP 已授权店铺列表（/open/v1/product/shop/shop/get_shop_list，L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["platform", "site"],
      properties: {
        platform: {
          type: "string",
          description: "电商平台枚举：tiktok / tiktokGlobal / pddkj / pddkjChoice / shopee / shopeeGlobal / mercadolibre / ozon / shein / sheinChoice",
        },
        site: {
          type: "string",
          description: "站点代码（如 US / ID / MY / TH / PDDKJ / PDDKJCHOICE / SHOPEEGLOBAL / OZON 等）",
        },
        pageNo: { type: "integer", description: "页码，默认 1", minimum: 1 },
        pageSize: { type: "integer", description: "每页数量，默认 50，最大 100", minimum: 1, maximum: 100 },
        extra: { type: "object", description: "透传附加参数（可选）" },
      },
    },
  },
  {
    name: "miaoshou_list_packages",
    description: "分页查询妙手 ERP 订单包裹列表，包含订单金额、收件人、商品明细与物流单号（/open/v1/order/package/fetch/search_package_list，L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        page: { type: "integer", description: "页码，默认 1", minimum: 1 },
        pageSize: { type: "integer", description: "每页数量，默认 20", minimum: 1, maximum: 200 },
        platform: { type: "string", description: "电商平台筛选（可选）" },
        shopIds: { type: "integer", description: "店铺 ID（可选）" },
        appPackageStatus: { type: "string", description: "妙手包裹状态（可选）" },
        appPackageTab: { type: "string", description: "包裹状态标签页（可选）" },
        platformOrderSns: { type: "string", description: "平台订单号，多个用英文逗号分隔（可选）" },
        gmtCreateFrom: { type: "string", description: "创建时间起（可选）" },
        gmtCreateTo: { type: "string", description: "创建时间止（可选）" },
        gmtModifiedFrom: { type: "string", description: "修改时间起（可选）" },
        gmtModifiedTo: { type: "string", description: "修改时间止（可选）" },
        extra: { type: "object", description: "透传附加筛选字段（可选）" },
      },
    },
  },
  {
    name: "miaoshou_get_package_detail",
    description: "根据妙手包裹 ID 查询单个订单包裹完整详情（/open/v1/order/package/fetch/get_package_info，L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["opOrderPackageId"],
      properties: {
        opOrderPackageId: { type: "integer", description: "妙手包裹 ID（opOrderPackageId）" },
        extra: { type: "object", description: "透传附加参数（可选）" },
      },
    },
  },
  {
    name: "miaoshou_get_package_tracking",
    description: "查询指定包裹的物流轨迹列表（/open/v1/order/package/logistics/tracking/get_tracking_list，L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["opOrderPackageId"],
      properties: {
        opOrderPackageId: { type: "integer", description: "妙手包裹 ID（opOrderPackageId）" },
      },
    },
  },
  {
    name: "miaoshou_list_after_sales",
    description: "分页查询退货退款售后单列表（/open/v1/order/after_sales/fetch/order_return_list，L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        page: { type: "integer", description: "页码，默认 1", minimum: 1 },
        pageSize: { type: "integer", description: "每页数量，默认 20", minimum: 1, maximum: 200 },
        platform: { type: "string", description: "平台筛选（可选）" },
        platformOrderSns: { type: "string", description: "平台订单号，多个逗号分隔（可选）" },
        platformReturnSns: { type: "string", description: "平台退货单号，多个逗号分隔（可选）" },
        gmtStartFrom: { type: "string", description: "售后发起时间起（可选）" },
        gmtStartTo: { type: "string", description: "售后发起时间止（可选）" },
        extra: { type: "object", description: "透传附加参数（可选）" },
      },
    },
  },
  {
    name: "miaoshou_list_collect_box",
    description: "分页查询妙手公共采集箱商品列表（/open/v1/product/common_collect_box/common_collect_box/get_common_collect_box_list，L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        pageNo: { type: "integer", description: "页码，默认 1", minimum: 1 },
        pageSize: { type: "integer", description: "每页数量，默认 20", minimum: 1, maximum: 100 },
        tabPaneName: { type: "string", description: "状态页签（如 all / noClaimed / claimed，可选）" },
        sourceItemIdKeyword: { type: "string", description: "来源商品 ID 或关键字（可选）" },
        extra: { type: "object", description: "透传附加参数（可选）" },
      },
    },
  },
  {
    name: "miaoshou_list_warehouses",
    description: "分页查询自营仓仓库列表（/open/v1/ewm/warehouse/fetch/search_warehouse_page，L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        page: { type: "integer", description: "页码，默认 1", minimum: 1 },
        pageSize: { type: "integer", description: "每页数量，默认 20", minimum: 1, maximum: 200 },
      },
    },
  },
  {
    name: "miaoshou_list_goods_stock",
    description: "分页查询自营仓商品 SKU 库存、可用库存、锁定与在途数量（/open/v1/ewm/storage/warehouse/fetch/search_goods_sku_warehouse_page，L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        page: { type: "integer", description: "页码，默认 1", minimum: 1 },
        pageSize: { type: "integer", description: "每页数量，默认 20", minimum: 1, maximum: 200 },
        warehouseIds: { type: "array", items: { type: "integer" }, description: "仓库 ID 列表（可选）" },
        goodsSkuOuterIds: { type: "array", items: { type: "string" }, description: "SKU 编码列表（可选）" },
        warehouseShelfCellCode: { type: "string", description: "货位编码（可选）" },
        extra: { type: "object", description: "透传附加参数（可选）" },
      },
    },
  },
  {
    name: "miaoshou_list_purchases",
    description: "查询妙手 ERP 采购单列表（/open/v1/ewm/goods_purchase_order/goods_purchase_order/fetch/search_goods_purchase_order_page，L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        page: { type: "integer", description: "页码，默认 1", minimum: 1 },
        pageSize: { type: "integer", description: "每页数量，默认 20", minimum: 1, maximum: 200 },
        extra: { type: "object", description: "透传附加筛选字段（可选）" },
      },
    },
  },
  {
    name: "miaoshou_get_1688_skus",
    description: "根据 1688 货源链接获取商品全部 SKU、规格与批发采购价（/open/v1/ewm/supplier/fetch/get_ali1688_item_by_source_url，L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["sourceUrl"],
      properties: {
        sourceUrl: { type: "string", description: "1688 货源商品链接" },
      },
    },
  },
  {
    name: "miaoshou_collect_from_links",
    description: "通过货源链接批量采集商品到妙手公共采集箱（/open/v1/product/common_collect_box/common_collect_box/fetch_item，L1 写入）。",
    inputSchema: {
      type: "object",
      required: ["collectLinks"],
      properties: {
        collectLinks: {
          type: "array",
          items: { type: "string" },
          description: "经校验真实有效的货源链接列表（如 1688/淘宝/拼多多商品链接）",
          minItems: 1,
        },
      },
    },
  },
  {
    name: "miaoshou_claim_to_platform",
    description: "将公共采集箱商品认领到目标跨境平台采集箱（/open/v1/product/common_collect_box/common_collect_box/claimed，L1 写入）。",
    inputSchema: {
      type: "object",
      required: ["detailSerialNumberPlatformList"],
      properties: {
        detailSerialNumberPlatformList: {
          type: "array",
          description: "认领条目列表，每项包含 detailId(公共采集箱商品ID)、platform(目标平台如 tiktok/pddkj/pddkjChoice/shopee/ozon/shein)、serialNumber(默认 1)",
          items: {
            type: "object",
            required: ["detailId", "platform"],
            properties: {
              detailId: { type: "integer" },
              platform: { type: "string" },
              serialNumber: { type: "integer", default: 1 },
            },
          },
          minItems: 1,
        },
      },
    },
  },
  {
    name: "miaoshou_apply_tracking_no",
    description: "为单个订单包裹申请物流运单号（/open/v1/order/package/logistics/tracking_no/apply，L1 写入）。",
    inputSchema: {
      type: "object",
      required: ["opOrderPackageId"],
      properties: {
        opOrderPackageId: { type: "integer", description: "妙手包裹 ID（opOrderPackageId）" },
      },
    },
  },
  {
    name: "miaoshou_ship_packages",
    description: "执行包裹发货操作（/open/v1/order/package/ship_package/ship_packages，L1 写入）。会直接变更订单履约与平台发货状态。",
    inputSchema: {
      type: "object",
      required: ["opOrderPackageIds", "isVirtualShipment", "tiktokLocalShopShipType"],
      properties: {
        opOrderPackageIds: { type: "array", items: { type: "integer" }, description: "妙手包裹 ID 列表", minItems: 1 },
        isVirtualShipment: { type: "integer", description: "是否虚拟发货：0 否 / 1 是" },
        tiktokLocalShopShipType: { type: "string", description: "TikTok 本土店发货方式：1=pick-up / 2=drop-off" },
        extra: { type: "object", description: "透传附加参数（可选）" },
      },
    },
  },
  {
    name: "miaoshou_create_1688_purchase",
    description: "创建 1688 采购/代发单（/open/v1/ewm/goods_purchase_order/goods_purchase_order/operate/batch_add1688_goods_purchase_order，L2 涉及资金）。执行前请核对货源账号、收件人、SKU 与单价。",
    inputSchema: {
      type: "object",
      required: ["goodsPurchaseOrderList"],
      properties: {
        goodsPurchaseOrderList: {
          type: "array",
          description: "1688 采购单列表（每项包含 resellerAccountId、supplierId、warehouseId、warehouseType、goodsShareFeeType、flow、consigneeInfo、goodsSkuList 等官方字段）",
          items: { type: "object" },
          minItems: 1,
        },
      },
    },
  },
  {
    name: "miaoshou_order_1688",
    description: "按已有妙手采购单 ID 向 1688 正式下单（/open/v1/ewm/goods_purchase_order/goods_purchase_order/operate/batch_add1688_goods_purchase_order_by_goods_purchase_order_ids，L2 涉及资金）。",
    inputSchema: {
      type: "object",
      required: ["goodsPurchaseOrderIds"],
      properties: {
        goodsPurchaseOrderIds: {
          type: "array",
          items: { type: "integer" },
          description: "待向 1688 下单的采购单 ID 列表",
          minItems: 1,
        },
      },
    },
  },
  {
    name: "miaoshou_call_api",
    description: "通用妙手 ERP 开放平台 POST 接口调用器（自动生成 x-timestamp 与 HMAC-SHA256 签名，L2 高危）。可调用文档内其余全部 /open/v1/* 接口（如 AI 白底图、翻译、各平台采集箱发布、出入库、货源账号等）。",
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: {
        path: { type: "string", description: "妙手接口路径，必须以 /open/v1/ 开头（不含域名与 query）" },
        query: { type: "object", description: "可选 URL query 参数（不参与签名）" },
        body: { type: "object", description: "POST JSON 请求体" },
      },
    },
  },
];

async function handleToolCall(name, args) {
  switch (name) {
    case "miaoshou_list_shops": {
      const platform = String(args.platform || "").trim();
      const site = String(args.site || "").trim();
      if (!platform || !site) throw new Error("platform 与 site 均为必填参数。");
      const body = cleanObject({
        platform,
        site,
        pageNo: Number.isInteger(args.pageNo) ? args.pageNo : 1,
        pageSize: Number.isInteger(args.pageSize) ? args.pageSize : 50,
        ...(args.extra && typeof args.extra === "object" ? args.extra : {}),
      });
      return toolSuccess(await callMiaoshouApi({ path: "/open/v1/product/shop/shop/get_shop_list", body }));
    }

    case "miaoshou_list_packages": {
      const body = cleanObject({
        page: Number.isInteger(args.page) ? args.page : 1,
        pageSize: Number.isInteger(args.pageSize) ? args.pageSize : 20,
        platform: args.platform,
        shopIds: args.shopIds,
        appPackageStatus: args.appPackageStatus,
        appPackageTab: args.appPackageTab,
        platformOrderSns: args.platformOrderSns,
        gmtCreateFrom: args.gmtCreateFrom,
        gmtCreateTo: args.gmtCreateTo,
        gmtModifiedFrom: args.gmtModifiedFrom,
        gmtModifiedTo: args.gmtModifiedTo,
        ...(args.extra && typeof args.extra === "object" ? args.extra : {}),
      });
      return toolSuccess(await callMiaoshouApi({ path: "/open/v1/order/package/fetch/search_package_list", body }));
    }

    case "miaoshou_get_package_detail": {
      if (!Number.isInteger(args.opOrderPackageId)) throw new Error("opOrderPackageId 必须为整数。");
      const body = cleanObject({
        opOrderPackageId: args.opOrderPackageId,
        ...(args.extra && typeof args.extra === "object" ? args.extra : {}),
      });
      return toolSuccess(await callMiaoshouApi({ path: "/open/v1/order/package/fetch/get_package_info", body }));
    }

    case "miaoshou_get_package_tracking": {
      if (!Number.isInteger(args.opOrderPackageId)) throw new Error("opOrderPackageId 必须为整数。");
      return toolSuccess(
        await callMiaoshouApi({
          path: "/open/v1/order/package/logistics/tracking/get_tracking_list",
          body: { opOrderPackageId: args.opOrderPackageId },
        }),
      );
    }

    case "miaoshou_list_after_sales": {
      const body = cleanObject({
        page: Number.isInteger(args.page) ? args.page : 1,
        pageSize: Number.isInteger(args.pageSize) ? args.pageSize : 20,
        platform: args.platform,
        platformOrderSns: args.platformOrderSns,
        platformReturnSns: args.platformReturnSns,
        gmtStartFrom: args.gmtStartFrom,
        gmtStartTo: args.gmtStartTo,
        ...(args.extra && typeof args.extra === "object" ? args.extra : {}),
      });
      return toolSuccess(await callMiaoshouApi({ path: "/open/v1/order/after_sales/fetch/order_return_list", body }));
    }

    case "miaoshou_list_collect_box": {
      const filter = cleanObject({
        tabPaneName: args.tabPaneName,
        sourceItemIdKeyword: args.sourceItemIdKeyword,
      });
      const body = cleanObject({
        pageNo: Number.isInteger(args.pageNo) ? args.pageNo : 1,
        pageSize: Number.isInteger(args.pageSize) ? args.pageSize : 20,
        ...(Object.keys(filter).length > 0 ? { filter } : {}),
        ...(args.extra && typeof args.extra === "object" ? args.extra : {}),
      });
      return toolSuccess(
        await callMiaoshouApi({
          path: "/open/v1/product/common_collect_box/common_collect_box/get_common_collect_box_list",
          body,
        }),
      );
    }

    case "miaoshou_list_warehouses": {
      const body = {
        page: Number.isInteger(args.page) ? args.page : 1,
        pageSize: Number.isInteger(args.pageSize) ? args.pageSize : 20,
      };
      return toolSuccess(await callMiaoshouApi({ path: "/open/v1/ewm/warehouse/fetch/search_warehouse_page", body }));
    }

    case "miaoshou_list_goods_stock": {
      const body = cleanObject({
        page: Number.isInteger(args.page) ? args.page : 1,
        pageSize: Number.isInteger(args.pageSize) ? args.pageSize : 20,
        warehouseIds: Array.isArray(args.warehouseIds) && args.warehouseIds.length ? args.warehouseIds : undefined,
        goodsSkuOuterIds: Array.isArray(args.goodsSkuOuterIds) && args.goodsSkuOuterIds.length ? args.goodsSkuOuterIds : undefined,
        warehouseShelfCellCode: args.warehouseShelfCellCode,
        ...(args.extra && typeof args.extra === "object" ? args.extra : {}),
      });
      return toolSuccess(
        await callMiaoshouApi({
          path: "/open/v1/ewm/storage/warehouse/fetch/search_goods_sku_warehouse_page",
          body,
        }),
      );
    }

    case "miaoshou_list_purchases": {
      const body = cleanObject({
        page: Number.isInteger(args.page) ? args.page : 1,
        pageSize: Number.isInteger(args.pageSize) ? args.pageSize : 20,
        ...(args.extra && typeof args.extra === "object" ? args.extra : {}),
      });
      return toolSuccess(
        await callMiaoshouApi({
          path: "/open/v1/ewm/goods_purchase_order/goods_purchase_order/fetch/search_goods_purchase_order_page",
          body,
        }),
      );
    }

    case "miaoshou_get_1688_skus": {
      const sourceUrl = String(args.sourceUrl || "").trim();
      if (!sourceUrl) throw new Error("sourceUrl 不能为空。");
      return toolSuccess(
        await callMiaoshouApi({
          path: "/open/v1/ewm/supplier/fetch/get_ali1688_item_by_source_url",
          body: { sourceUrl },
        }),
      );
    }

    case "miaoshou_collect_from_links": {
      if (!Array.isArray(args.collectLinks) || args.collectLinks.length === 0) {
        throw new Error("collectLinks 不能为空数组。");
      }
      return toolSuccess(
        await callMiaoshouApi({
          path: "/open/v1/product/common_collect_box/common_collect_box/fetch_item",
          body: { collectLinks: args.collectLinks },
        }),
      );
    }

    case "miaoshou_claim_to_platform": {
      if (!Array.isArray(args.detailSerialNumberPlatformList) || args.detailSerialNumberPlatformList.length === 0) {
        throw new Error("detailSerialNumberPlatformList 不能为空数组。");
      }
      const list = args.detailSerialNumberPlatformList.map((entry) => ({
        detailId: entry.detailId,
        platform: entry.platform,
        serialNumber: Number.isInteger(entry.serialNumber) ? entry.serialNumber : 1,
      }));
      return toolSuccess(
        await callMiaoshouApi({
          path: "/open/v1/product/common_collect_box/common_collect_box/claimed",
          body: { detailSerialNumberPlatformList: list },
        }),
      );
    }

    case "miaoshou_apply_tracking_no": {
      if (!Number.isInteger(args.opOrderPackageId)) throw new Error("opOrderPackageId 必须为整数。");
      return toolSuccess(
        await callMiaoshouApi({
          path: "/open/v1/order/package/logistics/tracking_no/apply",
          body: { opOrderPackageId: args.opOrderPackageId },
        }),
      );
    }

    case "miaoshou_ship_packages": {
      if (!Array.isArray(args.opOrderPackageIds) || args.opOrderPackageIds.length === 0) {
        throw new Error("opOrderPackageIds 不能为空数组。");
      }
      if (!Number.isInteger(args.isVirtualShipment)) {
        throw new Error("isVirtualShipment 必须为整数（0 或 1）。");
      }
      const shipType = String(args.tiktokLocalShopShipType || "").trim();
      if (!shipType) throw new Error("tiktokLocalShopShipType 不能为空（1=pick-up / 2=drop-off）。");
      const body = cleanObject({
        opOrderPackageIds: args.opOrderPackageIds,
        isVirtualShipment: args.isVirtualShipment,
        tiktokLocalShopShipType: shipType,
        ...(args.extra && typeof args.extra === "object" ? args.extra : {}),
      });
      return toolSuccess(await callMiaoshouApi({ path: "/open/v1/order/package/ship_package/ship_packages", body }));
    }

    case "miaoshou_create_1688_purchase": {
      if (!Array.isArray(args.goodsPurchaseOrderList) || args.goodsPurchaseOrderList.length === 0) {
        throw new Error("goodsPurchaseOrderList 不能为空数组。");
      }
      return toolSuccess(
        await callMiaoshouApi({
          path: "/open/v1/ewm/goods_purchase_order/goods_purchase_order/operate/batch_add1688_goods_purchase_order",
          body: { goodsPurchaseOrderList: args.goodsPurchaseOrderList },
        }),
      );
    }

    case "miaoshou_order_1688": {
      if (!Array.isArray(args.goodsPurchaseOrderIds) || args.goodsPurchaseOrderIds.length === 0) {
        throw new Error("goodsPurchaseOrderIds 不能为空数组。");
      }
      return toolSuccess(
        await callMiaoshouApi({
          path: "/open/v1/ewm/goods_purchase_order/goods_purchase_order/operate/batch_add1688_goods_purchase_order_by_goods_purchase_order_ids",
          body: { goodsPurchaseOrderIds: args.goodsPurchaseOrderIds },
        }),
      );
    }

    case "miaoshou_call_api": {
      return toolSuccess(
        await callMiaoshouApi({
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
