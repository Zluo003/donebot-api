#!/usr/bin/env node
// DoneBot Managed MCP Server: China A-Share / ETF / Fund / Gold Realtime Quote
// Zero external dependencies; requires Node.js >= 20.
// Protocol: MCP JSON-RPC 2.0 over stdio (newline-delimited JSON).

import { createInterface } from "node:readline";

const SERVER_NAME = "donebot-cn-market-quote-mcp";
const SERVER_VERSION = "1.0.0";
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const REQUEST_TIMEOUT_MS = 15_000;

const CUSTOM_QUOTE_BASE = (process.env.MARKET_QUOTE_BASE_URL || "").trim().replace(/\/+$/, "");
const QUOTE_BASE_URL = CUSTOM_QUOTE_BASE || "https://push2.eastmoney.com";
const HIS_BASE_URL = (process.env.MARKET_HIS_BASE_URL || "").trim().replace(/\/+$/, "")
  || CUSTOM_QUOTE_BASE
  || "https://push2his.eastmoney.com";
const FUND_BASE_URL = ((process.env.FUND_BASE_URL || "https://fundgz.1234567.com.cn").trim() || "https://fundgz.1234567.com.cn").replace(/\/+$/, "");

const DEFAULT_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) DoneBot-MCP/1.0",
  Referer: "https://quote.eastmoney.com/",
  Accept: "application/json, text/plain, */*",
};

const ALIAS_SECID_MAP = new Map([
  ["上证指数", "1.000001"],
  ["上证", "1.000001"],
  ["沪指", "1.000001"],
  ["SH000001", "1.000001"],
  ["000001.SH", "1.000001"],
  ["深证成指", "0.399001"],
  ["深成指", "0.399001"],
  ["SZ399001", "0.399001"],
  ["399001.SZ", "0.399001"],
  ["创业板指", "0.399006"],
  ["创业板", "0.399006"],
  ["SZ399006", "0.399006"],
  ["399006.SZ", "0.399006"],
  ["沪深300", "1.000300"],
  ["SH000300", "1.000300"],
  ["000300.SH", "1.000300"],
  ["科创50", "1.000688"],
  ["SH000688", "1.000688"],
  ["000688.SH", "1.000688"],
  ["上证50", "1.000016"],
  ["SH000016", "1.000016"],
  ["000016.SH", "1.000016"],
  ["中证500", "1.000905"],
  ["SH000905", "1.000905"],
  ["000905.SH", "1.000905"],
  ["中证1000", "1.000852"],
  ["SH000852", "1.000852"],
  ["北证50", "0.899050"],
  ["BJ899050", "0.899050"],
  ["899050.BJ", "0.899050"],
  ["恒生指数", "100.HSI"],
  ["HSI", "100.HSI"],
  ["恒生科技", "124.HSTECH"],
  ["黄金9999", "118.AU9999"],
  ["AU9999", "118.AU9999"],
  ["黄金TD", "118.AUTD"],
  ["黄金T+D", "118.AUTD"],
  ["AUTD", "118.AUTD"],
  ["沪金主力", "113.aum"],
  ["现货黄金", "122.XAU"],
  ["伦敦金", "122.XAU"],
  ["XAU", "122.XAU"],
  ["COMEX黄金", "101.GC00Y"],
  ["纽约金", "101.GC00Y"],
  ["GC00Y", "101.GC00Y"],
]);

const DEFAULT_MAJOR_INDICES = [
  "1.000001", // 上证指数
  "0.399001", // 深证成指
  "0.399006", // 创业板指
  "1.000300", // 沪深300
  "1.000688", // 科创50
  "0.899050", // 北证50
  "1.000905", // 中证500
];

const GOLD_INSTRUMENTS = [
  { secid: "118.AU9999", scope: "domestic", label: "上海金交所 黄金9999现货", unit: "元/克" },
  { secid: "118.AUTD", scope: "domestic", label: "上海金交所 黄金T+D", unit: "元/克" },
  { secid: "113.aum", scope: "domestic", label: "上期所 沪金主力", unit: "元/克" },
  { secid: "1.518880", scope: "domestic", label: "华安黄金ETF", unit: "元/份" },
  { secid: "122.XAU", scope: "international", label: "国际现货黄金（伦敦金）", unit: "美元/盎司" },
  { secid: "101.GC00Y", scope: "international", label: "COMEX 黄金主力", unit: "美元/盎司" },
];

const KLINE_PERIOD_MAP = {
  "5m": 5,
  "15m": 15,
  "30m": 30,
  "60m": 60,
  daily: 101,
  day: 101,
  "1d": 101,
  "101": 101,
  weekly: 102,
  week: 102,
  "1w": 102,
  "102": 102,
  monthly: 103,
  month: 103,
  "1m": 103,
  "103": 103,
};

const ADJUST_MAP = {
  none: 0,
  "0": 0,
  qfq: 1,
  forward: 1,
  "1": 1,
  hfq: 2,
  backward: 2,
  "2": 2,
};

function sanitizeText(input) {
  let out = String(input ?? "");
  out = out.replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, "Bearer [REDACTED]");
  out = out.replace(/([?&](?:token|key|secret|apikey)=)[^&\s]+/gi, "$1[REDACTED]");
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

function parseNumber(val) {
  if (val === undefined || val === null || val === "" || val === "-") return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function round(val, digits = 2) {
  if (val === null || val === undefined || !Number.isFinite(val)) return null;
  const factor = 10 ** digits;
  return Math.round(val * factor) / factor;
}

function normalizeSecid(rawCode) {
  const trimmed = String(rawCode || "").trim();
  if (!trimmed) {
    throw new Error("证券代码不能为空。");
  }
  const upper = trimmed.toUpperCase();
  if (ALIAS_SECID_MAP.has(trimmed)) return ALIAS_SECID_MAP.get(trimmed);
  if (ALIAS_SECID_MAP.has(upper)) return ALIAS_SECID_MAP.get(upper);

  if (/^\d+\.[A-Za-z0-9._-]+$/.test(trimmed)) {
    return trimmed;
  }

  const prefixMatch = upper.match(/^(SH|SZ|BJ)(\d{6})$/);
  if (prefixMatch) {
    const [, ex, num] = prefixMatch;
    return `${ex === "SH" ? "1" : "0"}.${num}`;
  }

  const suffixMatch = upper.match(/^(\d{6})\.(SH|SZ|BJ)$/);
  if (suffixMatch) {
    const [, num, ex] = suffixMatch;
    return `${ex === "SH" ? "1" : "0"}.${num}`;
  }

  if (/^\d{6}$/.test(trimmed)) {
    // 6/5 -> Shanghai (1.xxxxxx); 92/4/8 -> Beijing (0.xxxxxx); 0/3/1/2 -> Shenzhen (0.xxxxxx); 900 -> Shanghai B
    if (trimmed.startsWith("6") || trimmed.startsWith("5") || trimmed.startsWith("90")) {
      return `1.${trimmed}`;
    }
    if (
      trimmed.startsWith("0")
      || trimmed.startsWith("3")
      || trimmed.startsWith("1")
      || trimmed.startsWith("4")
      || trimmed.startsWith("8")
      || trimmed.startsWith("92")
      || trimmed.startsWith("2")
    ) {
      return `0.${trimmed}`;
    }
    throw new Error(`无法自动识别 6 位代码归属市场：${trimmed}，请使用带市场前缀格式（如 1.600519 或 0.000001）。`);
  }

  throw new Error(`不支持的证券代码或指数名称：${trimmed}。请提供 6 位 A 股/ETF 代码、主流指数名称或东方财富 secid（如 1.600519）。`);
}

function detectMarketName(marketCode, code) {
  const m = Number(marketCode);
  const c = String(code || "");
  if (m === 1) return "沪市 (SH)";
  if (m === 0) {
    if (c.startsWith("4") || c.startsWith("8") || c.startsWith("92")) return "北交所 (BJ)";
    return "深市 (SZ)";
  }
  if (m === 118) return "上海黄金交易所 (SGE)";
  if (m === 113) return "上海期货交易所 (SHFE)";
  if (m === 122) return "国际现货";
  if (m === 101) return "COMEX";
  if (m === 100 || m === 124) return "港股/海外指数";
  return `市场(${marketCode})`;
}

async function fetchTextWithTimeout(url, headers = DEFAULT_HEADERS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, { method: "GET", headers, signal: controller.signal });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`行情接口返回 HTTP ${res.status}：${sanitizeText(text.slice(0, 200))}`);
    }
    return text;
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new Error(`行情接口请求超时（>${REQUEST_TIMEOUT_MS / 1000}s），请稍后重试。`);
    }
    throw new Error(`行情接口请求失败：${sanitizeText(err instanceof Error ? err.message : String(err))}`);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchEastmoneyBatchQuotes(secids) {
  if (!Array.isArray(secids) || secids.length === 0) {
    throw new Error("secids 不能为空。");
  }
  const fields = "f1,f2,f3,f4,f5,f6,f7,f8,f9,f10,f12,f13,f14,f15,f16,f17,f18,f20,f21,f23";
  const sp = new URLSearchParams({
    fltt: "2",
    invt: "2",
    fields,
    secids: secids.join(","),
  });
  const url = `${QUOTE_BASE_URL}/api/qt/ulist.np/get?${sp.toString()}`;
  const rawText = await fetchTextWithTimeout(url);
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error(`东方财富行情返回非 JSON 数据：${sanitizeText(rawText.slice(0, 160))}`);
  }
  const rawDiff = parsed?.data?.diff;
  const diff = Array.isArray(rawDiff)
    ? rawDiff
    : (rawDiff && typeof rawDiff === "object" ? Object.values(rawDiff) : []);
  if (diff.length === 0) {
    return [];
  }
  return diff.map((item) => {
    const amount = parseNumber(item.f6);
    const totalCap = parseNumber(item.f20);
    const floatCap = parseNumber(item.f21);
    const market = item.f13;
    const code = String(item.f12 ?? "");
    return {
      secid: market !== undefined && code ? `${market}.${code}` : code,
      code,
      name: String(item.f14 ?? ""),
      market: detectMarketName(market, code),
      price: parseNumber(item.f2),
      change_pct: parseNumber(item.f3),
      change_amount: parseNumber(item.f4),
      open: parseNumber(item.f17),
      high: parseNumber(item.f15),
      low: parseNumber(item.f16),
      prev_close: parseNumber(item.f18),
      amplitude_pct: parseNumber(item.f7),
      volume_lots: parseNumber(item.f5),
      amount_yuan: amount,
      amount_yi: amount !== null ? round(amount / 1e8, 2) : null,
      turnover_rate_pct: parseNumber(item.f8),
      volume_ratio: parseNumber(item.f10),
      pe_dynamic: parseNumber(item.f9),
      pb: parseNumber(item.f23),
      total_market_cap_yi: totalCap !== null ? round(totalCap / 1e8, 2) : null,
      float_market_cap_yi: floatCap !== null ? round(floatCap / 1e8, 2) : null,
    };
  });
}

async function fetchStockKline({ secid, period, adjust, limit, startDate, endDate }) {
  const klt = KLINE_PERIOD_MAP[String(period || "daily").toLowerCase().trim()];
  if (!klt) {
    throw new Error(`不支持的 K 线周期：${period}，可选 daily / weekly / monthly / 5m / 15m / 30m / 60m。`);
  }
  const fqt = ADJUST_MAP[String(adjust ?? "qfq").toLowerCase().trim()];
  if (fqt === undefined) {
    throw new Error(`不支持的复权方式：${adjust}，可选 qfq(前复权) / hfq(后复权) / none(不复权)。`);
  }
  const lmt = Math.min(250, Math.max(1, Number.isInteger(limit) ? limit : 30));
  const cleanBeg = startDate ? String(startDate).replace(/-/g, "").trim() : "0";
  const cleanEnd = endDate ? String(endDate).replace(/-/g, "").trim() : "20500101";
  if (cleanBeg !== "0" && !/^\d{8}$/.test(cleanBeg)) {
    throw new Error("start_date 格式应为 YYYYMMDD 或 YYYY-MM-DD。");
  }
  if (!/^\d{8}$/.test(cleanEnd)) {
    throw new Error("end_date 格式应为 YYYYMMDD 或 YYYY-MM-DD。");
  }

  const sp = new URLSearchParams({
    secid,
    klt: String(klt),
    fqt: String(fqt),
    lmt: String(lmt),
    beg: cleanBeg,
    end: cleanEnd,
    fields1: "f1,f2,f3,f4,f5,f6",
    fields2: "f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61",
  });
  const url = `${HIS_BASE_URL}/api/qt/stock/kline/get?${sp.toString()}`;
  const rawText = await fetchTextWithTimeout(url);
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error(`东方财富 K 线接口返回非 JSON 数据：${sanitizeText(rawText.slice(0, 160))}`);
  }
  const data = parsed?.data;
  if (!data || !Array.isArray(data.klines)) {
    throw new Error(`未查询到 ${secid} 的 K 线数据，请确认证券代码是否正确。`);
  }
  const klines = data.klines.map((line) => {
    const cols = String(line).split(",");
    return {
      date: cols[0] || "",
      open: parseNumber(cols[1]),
      close: parseNumber(cols[2]),
      high: parseNumber(cols[3]),
      low: parseNumber(cols[4]),
      volume_lots: parseNumber(cols[5]),
      amount_yuan: parseNumber(cols[6]),
      amplitude_pct: parseNumber(cols[7]),
      change_pct: parseNumber(cols[8]),
      change_amount: parseNumber(cols[9]),
      turnover_rate_pct: parseNumber(cols[10]),
    };
  });
  return {
    secid,
    code: data.code || secid.split(".")[1] || "",
    name: data.name || "",
    period: String(period || "daily"),
    adjust: String(adjust ?? "qfq"),
    count: klines.length,
    klines,
  };
}

function parseJsonpFundPayload(rawText, code) {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) {
    throw new Error(`未查到基金 ${code} 的估值信息。`);
  }
  let jsonStr = trimmed;
  const match = trimmed.match(/^jsonpgz\s*\(([\s\S]*)\)\s*;?$/);
  if (match) {
    jsonStr = match[1].trim();
  }
  if (!jsonStr) {
    throw new Error(`未查到基金 ${code} 的盘中实时估值（可能为非公开估值型基金或代码有误）。`);
  }
  let obj;
  try {
    obj = JSON.parse(jsonStr);
  } catch {
    throw new Error(`基金 ${code} 估值响应解析失败。`);
  }
  return {
    fund_code: String(obj.fundcode || code),
    name: String(obj.name || ""),
    net_value_date: String(obj.jzrq || ""),
    unit_net_value: parseNumber(obj.dwjz),
    estimated_net_value: parseNumber(obj.gsz),
    estimated_change_pct: parseNumber(obj.gszzl),
    estimate_time: String(obj.gztime || ""),
  };
}

async function fetchFundEstimate(code) {
  const clean = String(code || "").trim();
  if (!/^\d{6}$/.test(clean)) {
    throw new Error(`基金代码格式无效（需为 6 位数字）：${clean}`);
  }
  const url = `${FUND_BASE_URL}/js/${clean}.js?rt=${Date.now()}`;
  const rawText = await fetchTextWithTimeout(url, {
    ...DEFAULT_HEADERS,
    Referer: "https://fund.eastmoney.com/",
  });
  return parseJsonpFundPayload(rawText, clean);
}

function normalizeCodeList(input, fallbackSingle) {
  const raw = input !== undefined && input !== null ? input : fallbackSingle;
  if (Array.isArray(raw)) {
    return raw.map((item) => String(item || "").trim()).filter(Boolean);
  }
  if (typeof raw === "string") {
    return raw
      .split(/[\s,，、;；]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

async function verifyOnInit() {
  const quotes = await fetchEastmoneyBatchQuotes(["1.000001"]);
  if (!Array.isArray(quotes)) {
    throw new Error("行情服务连通检查返回异常结构。");
  }
}

const TOOLS = [
  {
    name: "market_indices",
    description: "查询 A 股大盘主要指数实时点位、涨跌幅与成交额（默认含上证指数、深证成指、创业板指、沪深300、科创50、北证50、中证500，L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        indices: {
          type: "array",
          items: { type: "string" },
          description: "可选自定义指数名称或 secid 列表（如 [\"上证指数\", \"恒生指数\", \"1.000300\"]），不传则返回国内 7 大核心指数",
        },
      },
    },
  },
  {
    name: "stock_quote",
    description: "批量查询 A 股与场内 ETF 实时股价、涨跌幅、换手率、市盈率 PE、市净率 PB 与成交额，自动识别沪深京 6 位代码（L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["codes"],
      properties: {
        codes: {
          oneOf: [
            { type: "array", items: { type: "string" } },
            { type: "string" },
          ],
          description: "6 位 A 股/ETF 代码或列表（如 [\"600519\", \"000001\", \"510300\", \"430047\"] 或逗号分隔字符串），自动识别沪/深/京市场",
        },
      },
    },
  },
  {
    name: "stock_kline",
    description: "查询个股、ETF 或指数最近 N 根日线/周线/月线/分钟 K 线数据（L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["code"],
      properties: {
        code: { type: "string", description: "6 位股票/ETF 代码、指数名称或 secid（如 600519、300750、上证指数）" },
        period: {
          type: "string",
          enum: ["daily", "weekly", "monthly", "5m", "15m", "30m", "60m"],
          description: "K 线周期，默认 daily（日线）",
        },
        adjust: {
          type: "string",
          enum: ["qfq", "hfq", "none"],
          description: "复权方式：qfq 前复权（默认）/ hfq 后复权 / none 不复权",
        },
        limit: {
          type: "integer",
          description: "返回最近 K 线条数（1-250，默认 30）",
          minimum: 1,
          maximum: 250,
        },
        start_date: { type: "string", description: "可选起始日期（YYYYMMDD 或 YYYY-MM-DD）" },
        end_date: { type: "string", description: "可选结束日期（YYYYMMDD 或 YYYY-MM-DD）" },
      },
    },
  },
  {
    name: "fund_estimate",
    description: "查询场外公募基金盘中实时估值与估算涨跌幅（支持单个或批量 6 位基金代码，L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["codes"],
      properties: {
        codes: {
          oneOf: [
            { type: "array", items: { type: "string" } },
            { type: "string" },
          ],
          description: "6 位公募基金代码或列表（如 \"110011\" 或 [\"110011\", \"161725\"]，单次最多 20 只）",
        },
      },
    },
  },
  {
    name: "gold_quote",
    description: "查询国内与国际黄金实时行情（含上海金交所黄金9999、黄金T+D、沪金主力、黄金ETF、伦敦金现货、COMEX黄金，L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        scope: {
          type: "string",
          enum: ["all", "domestic", "international"],
          description: "查询范围：all 全部（默认）/ domestic 国内黄金 / international 国际黄金",
        },
      },
    },
  },
];

async function handleToolCall(name, args = {}) {
  switch (name) {
    case "market_indices": {
      const inputList = normalizeCodeList(args.indices);
      const secids = inputList.length > 0
        ? inputList.slice(0, 30).map(normalizeSecid)
        : DEFAULT_MAJOR_INDICES;
      const quotes = await fetchEastmoneyBatchQuotes(secids);
      return toolSuccess({
        source: "东方财富行情",
        queried_at: new Date().toISOString(),
        count: quotes.length,
        indices: quotes,
      });
    }

    case "stock_quote": {
      const list = normalizeCodeList(args.codes, args.code);
      if (list.length === 0) {
        throw new Error("请至少提供一个股票或 ETF 代码（codes）。");
      }
      if (list.length > 50) {
        throw new Error("单次最多查询 50 只标的，请分批查询。");
      }
      const secids = list.map(normalizeSecid);
      const quotes = await fetchEastmoneyBatchQuotes(secids);
      return toolSuccess({
        source: "东方财富行情",
        queried_at: new Date().toISOString(),
        requested_secids: secids,
        count: quotes.length,
        quotes,
      });
    }

    case "stock_kline": {
      const secid = normalizeSecid(args.code);
      const result = await fetchStockKline({
        secid,
        period: args.period || "daily",
        adjust: args.adjust || "qfq",
        limit: args.limit ?? 30,
        startDate: args.start_date,
        endDate: args.end_date,
      });
      return toolSuccess({
        source: "东方财富历史 K 线",
        ...result,
      });
    }

    case "fund_estimate": {
      const list = normalizeCodeList(args.codes, args.fund_code ?? args.code);
      if (list.length === 0) {
        throw new Error("请至少提供一个 6 位基金代码（codes）。");
      }
      if (list.length > 20) {
        throw new Error("单次最多查询 20 只基金估值。");
      }
      const results = [];
      const errors = [];
      for (const code of list) {
        try {
          results.push(await fetchFundEstimate(code));
        } catch (err) {
          errors.push({ fund_code: code, error: err instanceof Error ? err.message : String(err) });
        }
      }
      if (results.length === 0 && errors.length > 0) {
        throw new Error(errors.map((e) => e.error).join("；"));
      }
      return toolSuccess({
        source: "天天基金盘中估值（仅供参考，以基金公司晚间公布净值为准）",
        queried_at: new Date().toISOString(),
        count: results.length,
        funds: results,
        ...(errors.length > 0 ? { errors } : {}),
      });
    }

    case "gold_quote": {
      const scope = String(args.scope || "all").toLowerCase().trim();
      if (!["all", "domestic", "international"].includes(scope)) {
        throw new Error("scope 仅支持 all / domestic / international。");
      }
      const targets = scope === "all"
        ? GOLD_INSTRUMENTS
        : GOLD_INSTRUMENTS.filter((item) => item.scope === scope);
      const quotes = await fetchEastmoneyBatchQuotes(targets.map((item) => item.secid));
      const metaMap = new Map(targets.map((item) => [item.secid.toUpperCase(), item]));
      const enriched = quotes.map((q) => {
        const meta = metaMap.get(q.secid.toUpperCase());
        return {
          ...q,
          label: meta ? meta.label : q.name,
          scope: meta ? meta.scope : scope,
          unit: meta ? meta.unit : "",
        };
      });
      return toolSuccess({
        source: "东方财富黄金行情",
        queried_at: new Date().toISOString(),
        scope,
        count: enriched.length,
        gold: enriched,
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
