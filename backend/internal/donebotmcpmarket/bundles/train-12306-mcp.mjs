#!/usr/bin/env node
// DoneBot Managed MCP Server: 12306 China Railway Query (Key-Free)
// Zero external dependencies; requires Node.js >= 20.
// Protocol: MCP JSON-RPC 2.0 over stdio (newline-delimited JSON).

import { createInterface } from "node:readline";

const SERVER_NAME = "donebot-train-12306-mcp";
const SERVER_VERSION = "1.0.0";
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const REQUEST_TIMEOUT_MS = 18_000;
const STATION_CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const COOKIE_CACHE_TTL_MS = 10 * 60 * 1000;

const DEFAULT_BASE_URL = "https://kyfw.12306.cn";
const RAW_BASE_URL = (process.env.TRAIN_12306_BASE_URL || DEFAULT_BASE_URL).trim() || DEFAULT_BASE_URL;
const BASE_URL = RAW_BASE_URL.replace(/\/+$/, "");
const RAW_SEARCH_URL = (process.env.TRAIN_12306_SEARCH_URL || "").trim();
const SEARCH_URL = (RAW_SEARCH_URL || (BASE_URL === DEFAULT_BASE_URL ? "https://search.12306.cn" : BASE_URL)).replace(/\/+$/, "");

const BROWSER_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

// Built-in core Chinese railway stations so lookups stay resilient even when 12306 CDN is throttled.
// Format: [name, code, pinyin, abbr, city]
const FALLBACK_STATION_ROWS = [
  ["北京", "BJP", "beijing", "bj", "北京"],
  ["北京南", "VNP", "beijingnan", "bjn", "北京"],
  ["北京西", "BXP", "beijingxi", "bjx", "北京"],
  ["北京北", "VAP", "beijingbei", "bjb", "北京"],
  ["北京东", "BOP", "beijingdong", "bjd", "北京"],
  ["北京朝阳", "IFP", "beijingchaoyang", "bjcy", "北京"],
  ["北京丰台", "FTP", "beijingfengtai", "bjft", "北京"],
  ["北京大兴", "IPP", "beijingdaxing", "bjdx", "北京"],
  ["清河", "QIP", "qinghe", "qh", "北京"],
  ["上海", "SHH", "shanghai", "sh", "上海"],
  ["上海虹桥", "AOH", "shanghaihongqiao", "shhq", "上海"],
  ["上海南", "SNH", "shanghainan", "shn", "上海"],
  ["上海西", "SXH", "shanghaixi", "shx", "上海"],
  ["上海松江", "IMH", "shanghaisongjiang", "shsj", "上海"],
  ["广州", "GZQ", "guangzhou", "gz", "广州"],
  ["广州南", "IZQ", "guangzhounan", "gzn", "广州"],
  ["广州东", "GGQ", "guangzhoudong", "gzd", "广州"],
  ["广州北", "GBQ", "guangzhoubei", "gzb", "广州"],
  ["广州白云", "GBA", "guangzhoubaiyun", "gzby", "广州"],
  ["深圳", "SZQ", "shenzhen", "sz", "深圳"],
  ["深圳北", "IOQ", "shenzhenbei", "szb", "深圳"],
  ["深圳东", "BJQ", "shenzhendong", "szd", "深圳"],
  ["福田", "NZQ", "futian", "ft", "深圳"],
  ["杭州", "HZH", "hangzhou", "hz", "杭州"],
  ["杭州东", "HGH", "hangzhoudong", "hzd", "杭州"],
  ["杭州西", "HXU", "hangzhouxi", "hzx", "杭州"],
  ["杭州南", "XHH", "hangzhounan", "hzn", "杭州"],
  ["南京", "NJH", "nanjing", "nj", "南京"],
  ["南京南", "NKH", "nanjingnan", "njn", "南京"],
  ["成都", "CDW", "chengdu", "cd", "成都"],
  ["成都东", "ICW", "chengdudong", "cdd", "成都"],
  ["成都南", "CNW", "chengdunan", "cdn", "成都"],
  ["成都西", "CMW", "chengduxi", "cdx", "成都"],
  ["重庆", "CQW", "chongqing", "cq", "重庆"],
  ["重庆北", "CUW", "chongqingbei", "cqb", "重庆"],
  ["重庆西", "CXW", "chongqingxi", "cqx", "重庆"],
  ["沙坪坝", "CYW", "shapingba", "spb", "重庆"],
  ["武汉", "WHN", "wuhan", "wh", "武汉"],
  ["汉口", "HKN", "hankou", "hk", "武汉"],
  ["武昌", "WCN", "wuchang", "wc", "武汉"],
  ["西安", "XAY", "xian", "xa", "西安"],
  ["西安北", "EAY", "xianbei", "xab", "西安"],
  ["长沙", "CSQ", "changsha", "cs", "长沙"],
  ["长沙南", "CWQ", "changshanan", "csn", "长沙"],
  ["郑州", "ZZF", "zhengzhou", "zz", "郑州"],
  ["郑州东", "ZAF", "zhengzhoudong", "zzd", "郑州"],
  ["天津", "TJP", "tianjin", "tj", "天津"],
  ["天津西", "TXP", "tianjinxi", "tjx", "天津"],
  ["天津南", "TIP", "tianjinnan", "tjn", "天津"],
  ["苏州", "SZH", "suzhou", "sz", "苏州"],
  ["苏州北", "OHH", "suzhoubei", "szb", "苏州"],
  ["无锡", "WXH", "wuxi", "wx", "无锡"],
  ["无锡东", "WGH", "wuxidong", "wxd", "无锡"],
  ["常州", "CZH", "changzhou", "cz", "常州"],
  ["常州北", "ESH", "changzhoubei", "czb", "常州"],
  ["宁波", "NGH", "ningbo", "nb", "宁波"],
  ["温州南", "VRH", "wenzhounan", "wzn", "温州"],
  ["合肥", "HFH", "hefei", "hf", "合肥"],
  ["合肥南", "ENH", "hefeinan", "hfn", "合肥"],
  ["福州", "FZS", "fuzhou", "fz", "福州"],
  ["福州南", "FYS", "fuzhounan", "fzn", "福州"],
  ["厦门", "XMS", "xiamen", "xm", "厦门"],
  ["厦门北", "XKS", "xiamenbei", "xmb", "厦门"],
  ["济南", "JNK", "jinan", "jn", "济南"],
  ["济南西", "JGK", "jinanxi", "jnx", "济南"],
  ["济南东", "MDK", "jinandong", "jnd", "济南"],
  ["青岛", "QDK", "qingdao", "qd", "青岛"],
  ["青岛北", "QHK", "qingdaobei", "qdb", "青岛"],
  ["烟台", "YAK", "yantai", "yt", "烟台"],
  ["沈阳", "SYT", "shenyang", "sy", "沈阳"],
  ["沈阳北", "SBT", "shenyangbei", "syb", "沈阳"],
  ["大连", "DLT", "dalian", "dl", "大连"],
  ["大连北", "DFT", "dalianbei", "dlb", "大连"],
  ["哈尔滨", "HBB", "haerbin", "heb", "哈尔滨"],
  ["哈尔滨西", "VAB", "haerbinxi", "hebx", "哈尔滨"],
  ["长春", "CCT", "changchun", "cc", "长春"],
  ["长春西", "CRT", "changchunxi", "ccx", "长春"],
  ["石家庄", "SJP", "shijiazhuang", "sjz", "石家庄"],
  ["太原", "TYV", "taiyuan", "ty", "太原"],
  ["太原南", "TNV", "taiyuannan", "tyn", "太原"],
  ["呼和浩特", "HHC", "huhehaote", "hhht", "呼和浩特"],
  ["呼和浩特东", "NDC", "huhehaotedong", "hhhtd", "呼和浩特"],
  ["兰州", "LZJ", "lanzhou", "lz", "兰州"],
  ["兰州西", "LAJ", "lanzhouxi", "lzx", "兰州"],
  ["银川", "YIJ", "yinchuan", "yc", "银川"],
  ["西宁", "XNO", "xining", "xn", "西宁"],
  ["乌鲁木齐", "WAR", "wulumuqi", "wlmq", "乌鲁木齐"],
  ["昆明", "KMM", "kunming", "km", "昆明"],
  ["昆明南", "KOM", "kunmingnan", "kmn", "昆明"],
  ["大理", "DKM", "dali", "dl", "大理"],
  ["丽江", "LHM", "lijiang", "lj", "丽江"],
  ["贵阳", "GIW", "guiyang", "gy", "贵阳"],
  ["贵阳北", "KQW", "guiyangbei", "gyb", "贵阳"],
  ["南宁", "NNZ", "nanning", "nn", "南宁"],
  ["南宁东", "NFZ", "nanningdong", "nnd", "南宁"],
  ["桂林北", "GBZ", "guilinbei", "glb", "桂林"],
  ["海口东", "HMQ", "haikoudong", "hkd", "海口"],
  ["三亚", "SEQ", "sanya", "sy", "三亚"],
  ["拉萨", "LSO", "lasa", "ls", "拉萨"],
  ["南昌", "NCG", "nanchang", "nc", "南昌"],
  ["南昌西", "NXG", "nanchangxi", "ncx", "南昌"],
  ["徐州东", "UUH", "xuzhoudong", "xzd", "徐州"],
  ["洛阳龙门", "LLF", "luoyanglongmen", "lylm", "洛阳"],
  ["黄山北", "NYH", "huangshanbei", "hsb", "黄山"],
  ["张家界西", "JXA", "zhangjiajiexi", "zjjx", "张家界"],
  ["珠海", "ZHQ", "zhuhai", "zh", "珠海"],
  ["香港西九龙", "XJA", "xianggangxijiulong", "xgxjl", "香港"],
  ["嘉兴南", "EPH", "jiaxingnan", "jxn", "嘉兴"],
  ["绍兴北", "SLH", "shaoxingbei", "sxb", "绍兴"],
  ["义乌", "YWH", "yiwu", "yw", "义乌"],
  ["金华", "JBH", "jinhua", "jh", "金华"],
  ["泉州", "QYS", "quanzhou", "qz", "泉州"],
  ["东莞", "RTQ", "dongguan", "dg", "东莞"],
  ["佛山西", "FOQ", "foshanxi", "fsx", "佛山"],
  ["中山", "ZSQ", "zhongshan", "zs", "中山"],
  ["惠州南", "KNQ", "huizhounan", "hzn", "惠州"],
  ["汕头", "OTQ", "shantou", "st", "汕头"],
  ["绵阳", "MYW", "mianyang", "my", "绵阳"],
  ["宜昌东", "HAN", "yichangdong", "ycd", "宜昌"],
  ["襄阳东", "XWN", "xiangyangdong", "xyd", "襄阳"],
  ["秦皇岛", "QTP", "qinhuangdao", "qhd", "秦皇岛"],
  ["保定东", "BMP", "baodingdong", "bdd", "保定"],
  ["唐山", "TSP", "tangshan", "ts", "唐山"],
  ["沧州西", "CBP", "cangzhouxi", "czx", "沧州"],
  ["德州东", "DIP", "dezhoudong", "dzd", "德州"],
  ["泰安", "TMK", "taian", "ta", "泰安"],
  ["曲阜东", "QAK", "qufudong", "qfd", "曲阜"],
  ["蚌埠南", "BMH", "bengbunan", "bbn", "蚌埠"],
  ["扬州东", "YGH", "yangzhoudong", "yzd", "扬州"],
  ["南通", "NUH", "nantong", "nt", "南通"],
];

const SEAT_PRICE_CODE_NAMES = {
  "9": "商务座",
  P: "特等座",
  M: "一等座",
  O: "二等座",
  "6": "高级软卧",
  "4": "软卧/一等卧",
  F: "动卧",
  A: "高级动卧",
  "3": "硬卧/二等卧",
  "2": "软座",
  "1": "硬座",
  W: "无座",
};

const cookieJar = new Map();
let cookieExpireAt = 0;
let leftTicketPath = "leftTicket/query";

let cachedStations = null;
let stationCacheExpireAt = 0;
let stationSource = "builtin";

function sanitizeText(input) {
  let out = String(input ?? "");
  out = out.replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, "Bearer [REDACTED]");
  out = out.replace(/(Cookie|Set-Cookie|Authorization)\s*[:=]\s*[^\r\n;]+/gi, "$1: [REDACTED]");
  out = out.replace(/(JSESSIONID|RAIL_EXPIRATION|RAIL_DEVICEID)=[^;\s]+/gi, "$1=[REDACTED]");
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

function buildFallbackStations() {
  return FALLBACK_STATION_ROWS.map(([name, code, pinyin, abbr, city]) => ({
    name,
    code,
    pinyin,
    abbr,
    city,
  }));
}

function getCookieHeader() {
  if (cookieJar.size === 0) return "";
  return Array.from(cookieJar.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

function captureSetCookies(res) {
  const headers = res.headers;
  let list = [];
  if (typeof headers.getSetCookie === "function") {
    list = headers.getSetCookie();
  } else {
    const single = headers.get("set-cookie");
    if (single) list = [single];
  }
  for (const raw of list) {
    const first = String(raw || "").split(";")[0].trim();
    const eq = first.indexOf("=");
    if (eq > 0) {
      const k = first.slice(0, eq).trim();
      const v = first.slice(eq + 1).trim();
      if (k && v) {
        cookieJar.set(k, v);
      }
    }
  }
}

async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const headers = {
      "User-Agent": BROWSER_UA,
      Accept: "application/json, text/javascript, */*; q=0.01",
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
      Referer: `${BASE_URL}/otn/leftTicket/init`,
      ...(options.headers || {}),
    };
    const ck = getCookieHeader();
    if (ck && !headers.Cookie) {
      headers.Cookie = ck;
    }
    const res = await fetch(url, {
      ...options,
      headers,
      redirect: "manual",
      signal: controller.signal,
    });
    captureSetCookies(res);
    const text = await res.text();
    return { status: res.status, ok: res.ok, headers: res.headers, text };
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new Error(`12306 接口请求超时（>${REQUEST_TIMEOUT_MS / 1000}s），请稍后重试或检查网络连通性。`);
    }
    throw new Error(`12306 网络请求失败：${sanitizeText(err instanceof Error ? err.message : String(err))}`);
  } finally {
    clearTimeout(timer);
  }
}

function parseStationNamesScript(rawScript) {
  const stations = [];
  const seen = new Set();
  const match = rawScript.match(/station_names\s*=\s*['"]([^'"]+)['"]/);
  const body = match ? match[1] : rawScript;
  const segments = body.split("@");
  for (const seg of segments) {
    if (!seg) continue;
    const parts = seg.split("|");
    // Format: abbr0 | name | code | pinyin | abbr | idx | cityCode | city | ...
    if (parts.length < 5) continue;
    const name = (parts[1] || "").trim();
    const code = (parts[2] || "").trim().toUpperCase();
    const pinyin = (parts[3] || "").trim().toLowerCase();
    const abbr = (parts[4] || parts[0] || "").trim().toLowerCase();
    const city = (parts[7] || "").trim() || name.replace(/(东|南|西|北|虹桥|白云|朝阳|丰台|大兴|龙门|西九龙)$/, "");
    if (!name || !code || seen.has(code)) continue;
    seen.add(code);
    stations.push({ name, code, pinyin, abbr, city });
  }
  return stations;
}

async function loadStations(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedStations && now < stationCacheExpireAt) {
    return { stations: cachedStations, source: stationSource };
  }
  const url = `${BASE_URL}/otn/resources/js/framework/station_name.js?station_version=1.9300`;
  try {
    const res = await fetchWithTimeout(url, { method: "GET" });
    if (res.ok && res.text && res.text.includes("|")) {
      const parsed = parseStationNamesScript(res.text);
      if (parsed.length > 0) {
        cachedStations = parsed;
        stationCacheExpireAt = now + STATION_CACHE_TTL_MS;
        stationSource = "12306_live";
        return { stations: cachedStations, source: stationSource };
      }
    }
  } catch {
    // Gracefully fall back to built-in core station table.
  }
  const fallback = buildFallbackStations();
  cachedStations = fallback;
  stationCacheExpireAt = now + 5 * 60 * 1000;
  stationSource = "builtin_fallback";
  return { stations: fallback, source: stationSource };
}

function searchStationsInList(stations, rawQuery, limit = 15) {
  const q = String(rawQuery || "").trim();
  if (!q) return [];
  const qLower = q.toLowerCase();
  const qUpper = q.toUpperCase();
  const stripped = q.replace(/站$/, "");

  const scored = [];
  for (const st of stations) {
    let score = 0;
    if (st.code === qUpper || st.name === q || st.name === stripped) {
      score = 100;
    } else if (st.city === q || st.city === stripped) {
      score = 85;
    } else if (st.name.startsWith(stripped) || st.pinyin === qLower || st.abbr === qLower) {
      score = 75;
    } else if (st.pinyin.startsWith(qLower) || st.abbr.startsWith(qLower)) {
      score = 60;
    } else if (st.name.includes(stripped) || st.city.includes(stripped) || st.pinyin.includes(qLower)) {
      score = 40;
    }
    if (score > 0) {
      scored.push({ score, station: st });
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.station.name.length - b.station.name.length;
  });
  return scored.slice(0, limit).map((x) => x.station);
}

async function resolveStation(input) {
  const q = String(input || "").trim();
  if (!q) {
    throw new Error("车站名称或电报码不能为空。");
  }
  const { stations } = await loadStations(false);
  if (/^[A-Za-z]{3}$/.test(q)) {
    const upper = q.toUpperCase();
    const byCode = stations.find((s) => s.code === upper);
    if (byCode) return byCode;
    return { name: upper, code: upper, pinyin: "", abbr: "", city: upper };
  }
  const matches = searchStationsInList(stations, q, 5);
  if (matches.length === 0) {
    throw new Error(`未找到车站「${q}」，请使用 train_search_stations 确认准确站名或电报码。`);
  }
  return matches[0];
}

async function ensureSessionCookies(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cookieJar.size > 0 && now < cookieExpireAt) {
    return;
  }
  if (forceRefresh) {
    cookieJar.clear();
  }
  try {
    const res = await fetchWithTimeout(`${BASE_URL}/otn/leftTicket/init?linktypeid=dc`, {
      method: "GET",
      headers: {
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      },
    });
    if (res.text) {
      const m = res.text.match(/CLeftTicketUrl\s*=\s*['"]([^'"]+)['"]/);
      if (m && m[1] && /^leftTicket\/[A-Za-z0-9_-]+$/.test(m[1])) {
        leftTicketPath = m[1];
      }
    }
    cookieExpireAt = now + COOKIE_CACHE_TTL_MS;
  } catch {
    // Allow subsequent query attempt even if init endpoint isn't mocked or transiently slow.
  }
}

function getBeijingTomorrowISO() {
  const nowBjt = new Date(Date.now() + 8 * 3600 * 1000 + 24 * 3600 * 1000);
  const y = nowBjt.getUTCFullYear();
  const m = String(nowBjt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(nowBjt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function normalizeTrainDate(raw) {
  const s = String(raw || "").trim();
  if (!s) return getBeijingTomorrowISO();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    throw new Error("日期格式无效，请使用 YYYY-MM-DD 格式（例如 2026-05-01）。");
  }
  const [y, m, d] = s.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() + 1 !== m || dt.getUTCDate() !== d) {
    throw new Error(`无效日期：${s}`);
  }
  return s;
}

function parseYpInfoPrices(ypInfoNew) {
  const prices = {};
  const raw = String(ypInfoNew || "").trim();
  if (!raw || raw.length < 10) return prices;
  for (let i = 0; i + 10 <= raw.length; i += 10) {
    const chunk = raw.slice(i, i + 10);
    const code = chunk[0];
    const priceRaw = Number(chunk.slice(1, 6));
    const countRaw = Number(chunk.slice(6, 10));
    if (!Number.isFinite(priceRaw) || priceRaw <= 0) continue;
    const yuan = (priceRaw / 10).toFixed(1).replace(/\.0$/, "");
    let label = SEAT_PRICE_CODE_NAMES[code] || `席别(${code})`;
    if (Number.isFinite(countRaw) && countRaw >= 3000) {
      label = "无座";
    }
    if (!prices[label]) {
      prices[label] = `¥${yuan}`;
    }
  }
  return prices;
}

function parseTicketRow(rowStr, stationMap = {}, stationCodeToName = new Map()) {
  const p = String(rowStr || "").split("|");
  if (p.length < 35) return null;

  const resolveCodeName = (code) => {
    if (!code) return "";
    return stationMap[code] || stationCodeToName.get(code) || code;
  };

  const seats = {};
  const addSeat = (label, val) => {
    const v = String(val || "").trim();
    if (v && v !== "--") {
      seats[label] = v;
    }
  };

  addSeat("商务座", p[32] || p[25]);
  addSeat("一等座", p[31]);
  addSeat("二等座", p[30]);
  addSeat("高级软卧", p[21]);
  addSeat("软卧/一等卧", p[23]);
  addSeat("动卧", p[33]);
  addSeat("硬卧/二等卧", p[28]);
  addSeat("软座", p[24]);
  addSeat("硬座", p[29]);
  addSeat("无座", p[26]);

  const hasAvailableSeat = Object.values(seats).some((v) => v === "有" || (/^\d+$/.test(v) && Number(v) > 0));
  const priceHints = parseYpInfoPrices(p[39]);

  return {
    train_code: p[3] || "",
    train_no: p[2] || "",
    train_type: (p[3] || "").charAt(0).toUpperCase() || "OTHER",
    from_station: resolveCodeName(p[6]),
    from_station_code: p[6] || "",
    to_station: resolveCodeName(p[7]),
    to_station_code: p[7] || "",
    start_station: resolveCodeName(p[4]),
    end_station: resolveCodeName(p[5]),
    depart_time: p[8] || "",
    arrive_time: p[9] || "",
    duration: p[10] || "",
    can_buy: p[11] === "Y",
    status_text: p[1] || "",
    houbu_supported: p[37] === "1",
    has_available_seat: hasAvailableSeat,
    seats,
    price_hints: priceHints,
  };
}

function normalizeTrainTypesFilter(raw) {
  if (!raw) return null;
  const tokens = Array.isArray(raw)
    ? raw.flatMap((x) => String(x || "").split(/[,\s]+/))
    : String(raw).split(/[,\s]+/);
  const set = new Set();
  for (const t of tokens) {
    const clean = t.trim().toUpperCase();
    if (!clean) continue;
    if (clean.length > 1 && /^[GDCZTKYL]+$/.test(clean)) {
      for (const ch of clean) set.add(ch);
    } else {
      set.add(clean);
    }
  }
  return set.size > 0 ? set : null;
}

function parseTimeRangeFilter(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  const m = s.match(/^(\d{2}:\d{2})\s*[-~至]\s*(\d{2}:\d{2})$/);
  if (!m) {
    throw new Error("depart_time_range 格式无效，应为 HH:MM-HH:MM（例如 08:00-14:00）。");
  }
  return { start: m[1], end: m[2] };
}

async function queryLeftTicketRaw({ trainDate, fromCode, toCode, purposeCodes }) {
  await ensureSessionCookies(false);

  const attemptQuery = async (pathSegment) => {
    const sp = new URLSearchParams({
      "leftTicketDTO.train_date": trainDate,
      "leftTicketDTO.from_station": fromCode,
      "leftTicketDTO.to_station": toCode,
      purpose_codes: purposeCodes,
    });
    const url = `${BASE_URL}/otn/${pathSegment}?${sp.toString()}`;
    return fetchWithTimeout(url, {
      method: "GET",
      headers: { "X-Requested-With": "XMLHttpRequest" },
    });
  };

  let res = await attemptQuery(leftTicketPath);
  let parsed = null;
  try {
    parsed = JSON.parse(res.text);
  } catch {
    parsed = null;
  }

  // Handle 12306 dynamic CLeftTicketUrl redirection: {"c_url":"leftTicket/queryG","status":false}
  if (parsed && parsed.status === false && typeof parsed.c_url === "string" && /^leftTicket\/[A-Za-z0-9_-]+$/.test(parsed.c_url)) {
    leftTicketPath = parsed.c_url;
    res = await attemptQuery(leftTicketPath);
    try {
      parsed = JSON.parse(res.text);
    } catch {
      parsed = null;
    }
  }

  // Retry once with fresh cookies if 12306 returned HTML/302/403 anti-bot response
  if (!parsed || !res.ok || (res.status >= 300 && res.status < 400)) {
    await ensureSessionCookies(true);
    res = await attemptQuery(leftTicketPath);
    try {
      parsed = JSON.parse(res.text);
    } catch {
      parsed = null;
    }
    if (parsed && parsed.status === false && typeof parsed.c_url === "string" && /^leftTicket\/[A-Za-z0-9_-]+$/.test(parsed.c_url)) {
      leftTicketPath = parsed.c_url;
      res = await attemptQuery(leftTicketPath);
      try {
        parsed = JSON.parse(res.text);
      } catch {
        parsed = null;
      }
    }
  }

  if (!parsed || typeof parsed !== "object") {
    throw new Error(
      `12306 暂未返回有效余票数据（HTTP ${res.status}）。可能处于 12306 夜间维护窗口（23:30-05:00）或触发了临时频控，建议稍后重试。`,
    );
  }
  if (parsed.status === false) {
    const msgs = Array.isArray(parsed.messages) && parsed.messages.length ? parsed.messages.join("；") : "余票查询被上游拒绝或日期超出预售期（通常为 15 天内）。";
    throw new Error(`12306 余票查询未成功：${sanitizeText(msgs)}`);
  }
  return parsed;
}

async function resolveTrainNoForStops({ trainNo, trainCode, fromStation, toStation, departDate }) {
  if (trainNo) {
    let fromCode = "";
    let toCode = "";
    if (fromStation) fromCode = (await resolveStation(fromStation)).code;
    if (toStation) toCode = (await resolveStation(toStation)).code;
    return { trainNo, fromCode, toCode, trainCode: trainCode || "" };
  }

  const codeUpper = String(trainCode || "").trim().toUpperCase();
  if (!codeUpper) {
    throw new Error("请提供 train_no（可从 train_query_tickets 返回中获取）或 train_code（如 G547）。");
  }

  // Path 1: if from/to stations are supplied, match directly via leftTicket
  if (fromStation && toStation) {
    const fromSt = await resolveStation(fromStation);
    const toSt = await resolveStation(toStation);
    const raw = await queryLeftTicketRaw({
      trainDate: departDate,
      fromCode: fromSt.code,
      toCode: toSt.code,
      purposeCodes: "ADULT",
    });
    const rows = Array.isArray(raw?.data?.result) ? raw.data.result : [];
    for (const row of rows) {
      const p = String(row || "").split("|");
      if (p.length >= 8 && String(p[3] || "").toUpperCase() === codeUpper) {
        return {
          trainNo: p[2],
          fromCode: p[6] || fromSt.code,
          toCode: p[7] || toSt.code,
          trainCode: codeUpper,
        };
      }
    }
  }

  // Path 2: use 12306 public train search API
  const ymd = departDate.replace(/-/g, "");
  const searchUrl = `${SEARCH_URL}/search/v1/train/search?keyword=${encodeURIComponent(codeUpper)}&date=${encodeURIComponent(ymd)}`;
  const res = await fetchWithTimeout(searchUrl, { method: "GET" });
  let parsed = null;
  try {
    parsed = JSON.parse(res.text);
  } catch {
    parsed = null;
  }
  const items = Array.isArray(parsed?.data) ? parsed.data : [];
  const exact = items.find((item) => String(item?.station_train_code || "").toUpperCase() === codeUpper) || items[0];
  if (!exact || !exact.train_no) {
    throw new Error(`未在 ${departDate} 查到车次 ${codeUpper} 的内部编号，请核对车次号与日期，或先调用 train_query_tickets 获取 train_no。`);
  }
  const fromSt = fromStation ? await resolveStation(fromStation) : await resolveStation(exact.from_station);
  const toSt = toStation ? await resolveStation(toStation) : await resolveStation(exact.to_station);
  return {
    trainNo: String(exact.train_no),
    fromCode: fromSt.code,
    toCode: toSt.code,
    trainCode: String(exact.station_train_code || codeUpper),
  };
}

const TOOLS = [
  {
    name: "train_search_stations",
    description: "查询中国铁路 12306 车站名称与电报码（如北京南 → VNP、上海虹桥 → AOH），支持按中文站名、城市名、全拼、简拼或电报码搜索（L0 只读，免 Key）。",
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string", description: "站名、城市名、拼音、简拼或 3 位电报码（例如：北京、虹桥、shanghai、VNP）" },
        limit: { type: "integer", description: "最多返回条数（1-50，默认 15）", minimum: 1, maximum: 50 },
      },
    },
  },
  {
    name: "train_query_tickets",
    description: "查询 12306 两地指定日期的列车车次、发到时刻、历时、各席别余票、候补标识与参考票价（L0 只读，免 Key）。",
    inputSchema: {
      type: "object",
      required: ["from_station", "to_station"],
      properties: {
        from_station: { type: "string", description: "出发站名、城市名或电报码（例如：北京、北京南、VNP）" },
        to_station: { type: "string", description: "到达站名、城市名或电报码（例如：上海、上海虹桥、AOH）" },
        train_date: { type: "string", description: "出发日期 YYYY-MM-DD（默认北京时间明天，通常支持 15 天预售期内）" },
        purpose_codes: {
          type: "string",
          enum: ["ADULT", "0X00"],
          description: "票种：ADULT（成人票，默认）或 0X00（学生票）",
        },
        train_types: {
          type: "array",
          items: { type: "string" },
          description: "可选车型过滤，如 [\"G\", \"D\", \"C\"]（高铁/动车/城际）或 [\"Z\", \"T\", \"K\"]（直达/特快/快速）",
        },
        depart_time_range: { type: "string", description: "可选出发时间段筛选，如 08:00-14:00" },
        only_available: { type: "boolean", description: "是否仅返回当前有余票的车次，默认 false" },
        limit: { type: "integer", description: "最多返回车次数（1-100，默认 30）", minimum: 1, maximum: 100 },
      },
    },
  },
  {
    name: "train_query_stops",
    description: "查询指定车次沿途所有经停站、到站时间、发车时间与停留时长（L0 只读，免 Key）。",
    inputSchema: {
      type: "object",
      properties: {
        train_no: { type: "string", description: "12306 内部车次编号（由 train_query_tickets 返回，如 240000G54700）；与 train_code 二选一" },
        train_code: { type: "string", description: "车次号（如 G547、D321）；未传 train_no 时自动解析" },
        from_station: { type: "string", description: "出发站名或电报码（传 train_no 时必填，传 train_code 时可选）" },
        to_station: { type: "string", description: "到达站名或电报码（传 train_no 时必填，传 train_code 时可选）" },
        depart_date: { type: "string", description: "乘车日期 YYYY-MM-DD（默认北京时间明天）" },
      },
    },
  },
];

async function handleToolCall(name, args = {}) {
  switch (name) {
    case "train_search_stations": {
      const query = String(args.query || "").trim();
      if (!query) throw new Error("query 不能为空。");
      const limit = Number.isInteger(args.limit) ? Math.min(Math.max(args.limit, 1), 50) : 15;
      const { stations, source } = await loadStations(false);
      const matches = searchStationsInList(stations, query, limit);
      return toolSuccess({
        query,
        source,
        total_loaded_stations: stations.length,
        count: matches.length,
        stations: matches,
      });
    }

    case "train_query_tickets": {
      const fromSt = await resolveStation(args.from_station);
      const toSt = await resolveStation(args.to_station);
      const trainDate = normalizeTrainDate(args.train_date);
      const purposeCodes = args.purpose_codes === "0X00" ? "0X00" : "ADULT";
      const typeFilter = normalizeTrainTypesFilter(args.train_types);
      const timeRange = parseTimeRangeFilter(args.depart_time_range);
      const onlyAvailable = Boolean(args.only_available);
      const limit = Number.isInteger(args.limit) ? Math.min(Math.max(args.limit, 1), 100) : 30;

      const { stations } = await loadStations(false);
      const codeToName = new Map(stations.map((s) => [s.code, s.name]));

      const raw = await queryLeftTicketRaw({
        trainDate,
        fromCode: fromSt.code,
        toCode: toSt.code,
        purposeCodes,
      });

      const resultRows = Array.isArray(raw?.data?.result) ? raw.data.result : [];
      const stationMap = raw?.data?.map && typeof raw.data.map === "object" ? raw.data.map : {};

      let trains = resultRows
        .map((r) => parseTicketRow(r, stationMap, codeToName))
        .filter(Boolean);

      const totalBeforeFilter = trains.length;
      if (typeFilter) {
        trains = trains.filter((t) => typeFilter.has(t.train_type));
      }
      if (timeRange) {
        trains = trains.filter((t) => t.depart_time >= timeRange.start && t.depart_time <= timeRange.end);
      }
      if (onlyAvailable) {
        trains = trains.filter((t) => t.has_available_seat);
      }

      const totalMatched = trains.length;
      const sliced = trains.slice(0, limit);

      return toolSuccess({
        query: {
          from_station: fromSt.name,
          from_station_code: fromSt.code,
          to_station: toSt.name,
          to_station_code: toSt.code,
          train_date: trainDate,
          purpose_codes: purposeCodes,
        },
        total_trains: totalBeforeFilter,
        matched_trains: totalMatched,
        returned_trains: sliced.length,
        note: "参考票价基于 12306 余票编码解析（动车组实行浮动票价，实际以 12306 下单页为准）。",
        trains: sliced,
      });
    }

    case "train_query_stops": {
      const departDate = normalizeTrainDate(args.depart_date);
      const resolved = await resolveTrainNoForStops({
        trainNo: String(args.train_no || "").trim(),
        trainCode: String(args.train_code || "").trim(),
        fromStation: args.from_station,
        toStation: args.to_station,
        departDate,
      });

      if (!resolved.fromCode || !resolved.toCode) {
        throw new Error("查询经停站需要同时提供 from_station 与 to_station（或改传 train_code 以便自动补全起终站）。");
      }

      await ensureSessionCookies(false);
      const sp = new URLSearchParams({
        train_no: resolved.trainNo,
        from_station_telecode: resolved.fromCode,
        to_station_telecode: resolved.toCode,
        depart_date: departDate,
      });
      const url = `${BASE_URL}/otn/czxx/queryByTrainNo?${sp.toString()}`;
      const res = await fetchWithTimeout(url, {
        method: "GET",
        headers: { "X-Requested-With": "XMLHttpRequest" },
      });
      let parsed = null;
      try {
        parsed = JSON.parse(res.text);
      } catch {
        parsed = null;
      }
      if (!res.ok || !parsed || parsed.status === false) {
        throw new Error(`12306 经停站查询失败（HTTP ${res.status}），请确认车次号、起终站与日期是否正确。`);
      }

      const rawStops = Array.isArray(parsed?.data?.data) ? parsed.data.data : [];
      if (rawStops.length === 0) {
        throw new Error(`未查询到 ${resolved.trainCode || resolved.trainNo} 在 ${departDate} 的经停站信息。`);
      }
      const first = rawStops[0] || {};
      const stops = rawStops.map((s, idx) => ({
        station_no: s.station_no || String(idx + 1).padStart(2, "0"),
        station_name: s.station_name || "",
        arrive_time: s.arrive_time || "----",
        start_time: s.start_time || "----",
        stopover_time: s.stopover_time || "----",
        is_origin: idx === 0,
        is_terminal: idx === rawStops.length - 1,
      }));

      return toolSuccess({
        train_code: first.station_train_code || resolved.trainCode,
        train_no: resolved.trainNo,
        train_class: first.train_class_name || "",
        start_station: first.start_station_name || stops[0]?.station_name || "",
        end_station: first.end_station_name || stops[stops.length - 1]?.station_name || "",
        depart_date: departDate,
        stop_count: stops.length,
        stops,
      });
    }

    default:
      return null;
  }
}

function verifyOnInitLightweight() {
  let parsed;
  try {
    parsed = new URL(BASE_URL);
  } catch {
    throw new Error(`TRAIN_12306_BASE_URL 格式无效：${BASE_URL}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("TRAIN_12306_BASE_URL 仅支持 http 或 https 协议。");
  }
  if (FALLBACK_STATION_ROWS.length === 0) {
    throw new Error("内置车站索引异常，无法启动。");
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
        verifyOnInitLightweight();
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
