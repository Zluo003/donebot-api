#!/usr/bin/env node
// DoneBot Managed MCP Server: Chinese Perpetual Calendar, Statutory Holidays (2025-2027) & Live FX (Key-Free)
// Zero external dependencies; requires Node.js >= 20.
// Protocol: MCP JSON-RPC 2.0 over stdio (newline-delimited JSON).

import { createInterface } from "node:readline";

const SERVER_NAME = "donebot-cn-calendar-fx-mcp";
const SERVER_VERSION = "1.0.0";
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const REQUEST_TIMEOUT_MS = 15_000;
const FX_CACHE_TTL_MS = 15 * 60 * 1000;

const CUSTOM_FX_BASE_URL = (process.env.FX_BASE_URL || "").trim().replace(/\/+$/, "");

// Official 1900-2100 Chinese Lunar Calendar bitmask table (GB/T 33661-2017 / Purple Mountain Observatory).
// Bit 16 (0x10000): leap month has 30 days (1) or 29 days (0);
// Bits 15..4: lunar months 1..12 days (1 = 30 days, 0 = 29 days);
// Bits 3..0: leap month index (1..12, 0 = no leap month).
const LUNAR_INFO = [
  0x04bd8, 0x04ae0, 0x0a570, 0x054d5, 0x0d260, 0x0d950, 0x16554, 0x056a0, 0x09ad0, 0x055d2,
  0x04ae0, 0x0a5b6, 0x0a4d0, 0x0d250, 0x1d255, 0x0b540, 0x0d6a0, 0x0ada2, 0x095b0, 0x14977,
  0x04970, 0x0a4b0, 0x0b4b5, 0x06a50, 0x06d40, 0x1ab54, 0x02b60, 0x09570, 0x052f2, 0x04970,
  0x06566, 0x0d4a0, 0x0ea50, 0x06e95, 0x05ad0, 0x02b60, 0x186e3, 0x092e0, 0x1c8d7, 0x0c950,
  0x0d4a0, 0x1d8a6, 0x0b550, 0x056a0, 0x1a5b4, 0x025d0, 0x092d0, 0x0d2b2, 0x0a950, 0x0b557,
  0x06ca0, 0x0b550, 0x15355, 0x04da0, 0x0a5b0, 0x14573, 0x052b0, 0x0a9a8, 0x0e950, 0x06aa0,
  0x0aea6, 0x0ab50, 0x04b60, 0x0aae4, 0x0a570, 0x05260, 0x0f263, 0x0d950, 0x05b57, 0x056a0,
  0x096d0, 0x04dd5, 0x04ad0, 0x0a4d0, 0x0d4d4, 0x0d250, 0x0d558, 0x0b540, 0x0b6a0, 0x195a6,
  0x095b0, 0x049b0, 0x0a974, 0x0a4b0, 0x0b27a, 0x06a50, 0x06d40, 0x0af46, 0x0ab60, 0x09570,
  0x04af5, 0x04970, 0x064b0, 0x074a3, 0x0ea50, 0x06b58, 0x055c0, 0x0ab60, 0x096d5, 0x092e0,
  0x0c960, 0x0d954, 0x0d4a0, 0x0da50, 0x07552, 0x056a0, 0x0abb7, 0x025d0, 0x092d0, 0x0cab5,
  0x0a950, 0x0b4a0, 0x0baa4, 0x0ad50, 0x055d9, 0x04ba0, 0x0a5b0, 0x15176, 0x052b0, 0x0a930,
  0x07954, 0x06aa0, 0x0ad50, 0x05b52, 0x04b60, 0x0a6e6, 0x0a4e0, 0x0d260, 0x0ea65, 0x0d530,
  0x05aa0, 0x076a3, 0x096d0, 0x04afb, 0x04ad0, 0x0a4d0, 0x1d0b6, 0x0d250, 0x0d520, 0x0dd45,
  0x0b5a0, 0x056d0, 0x055b2, 0x049b0, 0x0a577, 0x0a4b0, 0x0aa50, 0x1b255, 0x06d20, 0x0ada0,
  0x14b63, 0x09370, 0x049f8, 0x04970, 0x064b0, 0x168a6, 0x0ea50, 0x06b20, 0x1a6c4, 0x0aae0,
  0x0a2e0, 0x0d2e3, 0x0c960, 0x0d557, 0x0d4a0, 0x0da50, 0x05d55, 0x056a0, 0x0a6d0, 0x055d4,
  0x052d0, 0x0a9b8, 0x0a950, 0x0b4a0, 0x0b6a6, 0x0ad50, 0x055a0, 0x0aba4, 0x0a5b0, 0x052b0,
  0x0b273, 0x06930, 0x07337, 0x06aa0, 0x0ad50, 0x14b55, 0x04b60, 0x0a570, 0x054e4, 0x0d160,
  0x0e968, 0x0d520, 0x0daa0, 0x16aa6, 0x056d0, 0x04ae0, 0x0a9d4, 0x0a2d0, 0x0d150, 0x0f252,
  0x0d520,
];

const HEAVENLY_STEMS = ["甲", "乙", "丙", "丁", "戊", "己", "庚", "辛", "壬", "癸"];
const EARTHLY_BRANCHES = ["子", "丑", "寅", "卯", "辰", "巳", "午", "未", "申", "酉", "戌", "亥"];
const ZODIAC_ANIMALS = ["鼠", "牛", "虎", "兔", "龙", "蛇", "马", "羊", "猴", "鸡", "狗", "猪"];
const WEEKDAY_NAMES = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];
const LUNAR_MONTH_NAMES = ["正", "二", "三", "四", "五", "六", "七", "八", "九", "十", "冬", "腊"];
const LUNAR_DAY_NAMES = [
  "", "初一", "初二", "初三", "初四", "初五", "初六", "初七", "初八", "初九", "初十",
  "十一", "十二", "十三", "十四", "十五", "十六", "十七", "十八", "十九", "二十",
  "廿一", "廿二", "廿三", "廿四", "廿五", "廿六", "廿七", "廿八", "廿九", "三十",
];
const SOLAR_TERMS = [
  "小寒", "大寒", "立春", "雨水", "惊蛰", "春分",
  "清明", "谷雨", "立夏", "小满", "芒种", "夏至",
  "小暑", "大暑", "立秋", "处暑", "白露", "秋分",
  "寒露", "霜降", "立冬", "小雪", "大雪", "冬至",
];

// Official Chinese State Council holiday schedules for 2025-2027 (including statutory holiday ranges & makeup workdays).
const HOLIDAY_SCHEDULES = {
  2025: {
    notice: "国务院办公厅关于2025年部分节假日安排的通知（国办发明电〔2024〕12号）",
    holidays: [
      {
        name: "元旦",
        start: "2025-01-01",
        end: "2025-01-01",
        days: 1,
        makeup_workdays: [],
        leave_tip: "1月2日-3日请 2 天年假，可拼 1月1日-5日 5 天连休。",
      },
      {
        name: "春节",
        start: "2025-01-28",
        end: "2025-02-04",
        days: 8,
        makeup_workdays: ["2025-01-26", "2025-02-08"],
        leave_tip: "1月26日-27日或2月5日-8日请假，可拼 11~12 天超长春假。",
      },
      {
        name: "清明节",
        start: "2025-04-04",
        end: "2025-04-06",
        days: 3,
        makeup_workdays: [],
        leave_tip: "3月31日-4月3日请 4 天年假，可拼 9 天春游假。",
      },
      {
        name: "劳动节",
        start: "2025-05-01",
        end: "2025-05-05",
        days: 5,
        makeup_workdays: ["2025-04-27"],
        leave_tip: "4月27日-30日请 4 天年假，可拼 4月26日-5月5日 10 天假期。",
      },
      {
        name: "端午节",
        start: "2025-05-31",
        end: "2025-06-02",
        days: 3,
        makeup_workdays: [],
        leave_tip: "6月3日-6日请 4 天年假，可拼 5月31日-6月8日 9 天连休。",
      },
      {
        name: "国庆节、中秋节",
        start: "2025-10-01",
        end: "2025-10-08",
        days: 8,
        makeup_workdays: ["2025-09-28", "2025-10-11"],
        leave_tip: "10月9日-11日请 3 天年假，可拼 10月1日-12日 12 天长假。",
      },
    ],
  },
  2026: {
    notice: "国务院办公厅关于2026年部分节假日安排的通知（国办发明电〔2025〕7号）",
    holidays: [
      {
        name: "元旦",
        start: "2026-01-01",
        end: "2026-01-03",
        days: 3,
        makeup_workdays: ["2026-01-04"],
        leave_tip: "1月4日请 1 天假，可连休 1月1日-4日 4 天；或12月29日-31日请 3 天拼 8 天。",
      },
      {
        name: "春节",
        start: "2026-02-15",
        end: "2026-02-23",
        days: 9,
        makeup_workdays: ["2026-02-14", "2026-02-28"],
        leave_tip: "本身已连休 9 天（腊月廿八至正月初七）；2月24日-28日请 5 天可拼 15 天超长假。",
      },
      {
        name: "清明节",
        start: "2026-04-04",
        end: "2026-04-06",
        days: 3,
        makeup_workdays: [],
        leave_tip: "4月7日-10日请 4 天年假，可拼 4月4日-12日 9 天春游假。",
      },
      {
        name: "劳动节",
        start: "2026-05-01",
        end: "2026-05-05",
        days: 5,
        makeup_workdays: ["2026-05-09"],
        leave_tip: "4月27日-30日请 4 天年假，可拼 4月25日-5月5日 11 天连休。",
      },
      {
        name: "端午节",
        start: "2026-06-19",
        end: "2026-06-21",
        days: 3,
        makeup_workdays: [],
        leave_tip: "6月15日-18日请 4 天年假，可拼 6月13日-21日 9 天假期。",
      },
      {
        name: "中秋节",
        start: "2026-09-25",
        end: "2026-09-27",
        days: 3,
        makeup_workdays: [],
        leave_tip: "9月28日-30日请 3 天年假，直接打通中秋与国庆拼出 9月25日-10月7日 13 天超级长假！",
      },
      {
        name: "国庆节",
        start: "2026-10-01",
        end: "2026-10-07",
        days: 7,
        makeup_workdays: ["2026-09-20", "2026-10-10"],
        leave_tip: "9月28日-30日请 3 天年假串联中秋，可连休 13 天；或10月8日-10日请 3 天拼 11 天。",
      },
    ],
  },
  2027: {
    notice: "国务院办公厅关于2027年部分节假日安排的通知",
    holidays: [
      {
        name: "元旦",
        start: "2027-01-01",
        end: "2027-01-03",
        days: 3,
        makeup_workdays: [],
        leave_tip: "与周末自然连休无需调休；1月4日-8日请 5 天可拼 10 天。",
      },
      {
        name: "春节",
        start: "2027-02-05",
        end: "2027-02-13",
        days: 9,
        makeup_workdays: ["2027-01-31", "2027-02-14"],
        leave_tip: "除夕至正月初八连休 9 天；2月1日-4日请 4 天可拼 13 天长假。",
      },
      {
        name: "清明节",
        start: "2027-04-03",
        end: "2027-04-05",
        days: 3,
        makeup_workdays: [],
        leave_tip: "4月6日-9日请 4 天年假，可拼 4月3日-11日 9 天连休。",
      },
      {
        name: "劳动节",
        start: "2027-05-01",
        end: "2027-05-05",
        days: 5,
        makeup_workdays: ["2027-05-08"],
        leave_tip: "5月6日-8日请 3 天年假，可拼 5月1日-9日 9 天连休。",
      },
      {
        name: "端午节",
        start: "2027-06-09",
        end: "2027-06-09",
        days: 1,
        makeup_workdays: [],
        leave_tip: "6月7日-8日或6月10日-11日请 2 天年假，可拼 5 天小长假。",
      },
      {
        name: "中秋节",
        start: "2027-09-15",
        end: "2027-09-15",
        days: 1,
        makeup_workdays: [],
        leave_tip: "9月13日-14日或9月16日-17日请 2 天年假，可拼 5 天中秋假。",
      },
      {
        name: "国庆节",
        start: "2027-10-01",
        end: "2027-10-07",
        days: 7,
        makeup_workdays: ["2027-09-26", "2027-10-09"],
        leave_tip: "10月8日-9日请 2 天年假，可拼 10月1日-10日 10 天黄金周。",
      },
    ],
  },
};

const SOLAR_FESTIVALS = {
  "01-01": "元旦",
  "02-14": "情人节",
  "03-08": "国际妇女节",
  "03-12": "植树节",
  "04-01": "愚人节",
  "05-01": "国际劳动节",
  "05-04": "五四青年节",
  "06-01": "国际儿童节",
  "07-01": "建党节",
  "08-01": "建军节",
  "09-10": "教师节",
  "10-01": "国庆节",
  "12-25": "圣诞节",
};

const LUNAR_FESTIVALS = {
  "1-1": "春节",
  "1-15": "元宵节",
  "2-2": "龙抬头",
  "5-5": "端午节",
  "7-7": "七夕节",
  "7-15": "中元节",
  "8-15": "中秋节",
  "9-9": "重阳节",
  "12-8": "腊八节",
  "12-23": "北方小年",
  "12-24": "南方小年",
};

const CURRENCY_META = {
  CNY: { name: "人民币", symbol: "¥" },
  USD: { name: "美元", symbol: "$" },
  EUR: { name: "欧元", symbol: "€" },
  JPY: { name: "日元", symbol: "¥" },
  HKD: { name: "港币", symbol: "HK$" },
  GBP: { name: "英镑", symbol: "£" },
  SGD: { name: "新加坡元", symbol: "S$" },
  THB: { name: "泰铢", symbol: "฿" },
  VND: { name: "越南盾", symbol: "₫" },
  MYR: { name: "马来西亚林吉特", symbol: "RM" },
  RUB: { name: "俄罗斯卢布", symbol: "₽" },
  KRW: { name: "韩元", symbol: "₩" },
  AUD: { name: "澳大利亚元", symbol: "A$" },
  CAD: { name: "加拿大元", symbol: "C$" },
  TWD: { name: "新台币", symbol: "NT$" },
  MOP: { name: "澳门元", symbol: "MOP$" },
  CHF: { name: "瑞士法郎", symbol: "CHF" },
  NZD: { name: "新西兰元", symbol: "NZ$" },
  IDR: { name: "印尼盾", symbol: "Rp" },
  PHP: { name: "菲律宾比索", symbol: "₱" },
  INR: { name: "印度卢比", symbol: "₹" },
  AED: { name: "阿联酋迪拉姆", symbol: "AED" },
};

const CURRENCY_ALIASES = {
  人民币: "CNY", RMB: "CNY", 元: "CNY", 块: "CNY",
  美元: "USD", 美金: "USD", 美刀: "USD",
  欧元: "EUR",
  日元: "JPY", 日币: "JPY",
  港币: "HKD", 港元: "HKD",
  英镑: "GBP",
  新加坡元: "SGD", 新币: "SGD", 坡币: "SGD",
  泰铢: "THB",
  越南盾: "VND",
  林吉特: "MYR", 马来西亚林吉特: "MYR", 马币: "MYR",
  卢布: "RUB", 俄罗斯卢布: "RUB",
  韩元: "KRW", 韩币: "KRW",
  澳元: "AUD", 澳币: "AUD",
  加元: "CAD", 加币: "CAD",
  台币: "TWD", 新台币: "TWD",
  澳门元: "MOP", 澳门币: "MOP",
  瑞郎: "CHF", 瑞士法郎: "CHF",
  纽币: "NZD", 新西兰元: "NZD",
  印尼盾: "IDR",
  比索: "PHP", 菲律宾比索: "PHP",
  卢比: "INR", 印度卢比: "INR",
  迪拉姆: "AED",
};

// Build fast lookup maps for 2025-2027 holiday/makeup dates
const DATE_HOLIDAY_MAP = new Map();
const DATE_MAKEUP_MAP = new Map();

function formatISOFromUTC(dt) {
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function parseISODateStrict(raw) {
  const s = String(raw || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    throw new Error(`日期格式无效「${s}」，请使用 YYYY-MM-DD 格式（例如 2026-10-01）。`);
  }
  const [y, m, d] = s.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() + 1 !== m || dt.getUTCDate() !== d) {
    throw new Error(`无效公历日期：${s}`);
  }
  return { y, m, d, utcMs: dt.getTime(), iso: s };
}

function getBeijingTodayISO() {
  const bjt = new Date(Date.now() + 8 * 3600 * 1000);
  return formatISOFromUTC(bjt);
}

for (const [yearStr, schedule] of Object.entries(HOLIDAY_SCHEDULES)) {
  const yearNum = Number(yearStr);
  for (const h of schedule.holidays) {
    const start = parseISODateStrict(h.start);
    const end = parseISODateStrict(h.end);
    for (let ms = start.utcMs; ms <= end.utcMs; ms += 86400000) {
      const iso = formatISOFromUTC(new Date(ms));
      DATE_HOLIDAY_MAP.set(iso, { year: yearNum, name: h.name, start: h.start, end: h.end, days: h.days });
    }
    for (const workIso of h.makeup_workdays) {
      DATE_MAKEUP_MAP.set(workIso, { year: yearNum, name: h.name });
    }
  }
}

// --- Lunar Calendar Helpers (1900-2100) ---

function leapMonth(y) {
  return LUNAR_INFO[y - 1900] & 0xf;
}

function leapDays(y) {
  return leapMonth(y) ? ((LUNAR_INFO[y - 1900] & 0x10000) ? 30 : 29) : 0;
}

function monthDays(y, m) {
  return (LUNAR_INFO[y - 1900] & (0x10000 >> m)) ? 30 : 29;
}

function yearDays(y) {
  let sum = 348;
  for (let i = 0x8000; i > 0x8; i >>= 1) {
    sum += (LUNAR_INFO[y - 1900] & i) ? 1 : 0;
  }
  return sum + leapDays(y);
}

function ganZhiFromIndex(idx) {
  const norm = ((idx % 60) + 60) % 60;
  return HEAVENLY_STEMS[norm % 10] + EARTHLY_BRANCHES[norm % 12];
}

function solarToLunar(y, m, d) {
  if (y < 1900 || y > 2100) {
    return null;
  }
  const baseMs = Date.UTC(1900, 0, 31);
  const targetMs = Date.UTC(y, m - 1, d);
  let offset = Math.round((targetMs - baseMs) / 86400000);
  if (offset < 0) return null;

  let ly = 1900;
  for (; ly < 2101 && offset > 0; ly++) {
    const temp = yearDays(ly);
    if (offset < temp) break;
    offset -= temp;
  }
  const leap = leapMonth(ly);
  let isLeap = false;
  let lm = 1;
  for (; lm < 13 && offset > 0; lm++) {
    let temp;
    if (leap > 0 && lm === leap + 1 && !isLeap) {
      --lm;
      isLeap = true;
      temp = leapDays(ly);
    } else {
      temp = monthDays(ly, lm);
    }
    if (offset < temp) break;
    offset -= temp;
    if (isLeap && lm === leap + 1) {
      isLeap = false;
    }
  }
  if (offset === 0 && leap > 0 && lm === leap + 1) {
    if (isLeap) {
      isLeap = false;
    } else {
      isLeap = true;
      --lm;
    }
  }
  const ld = offset + 1;

  const yearGzIdx = ly - 1864; // 1864 = 甲子
  const ganzhiYear = ganZhiFromIndex(yearGzIdx);
  const zodiac = ZODIAC_ANIMALS[((ly - 1900) % 12 + 12) % 12];

  // Day GanZhi: 1900-01-01 was 甲戌 (index 10)
  const daysFrom19000101 = Math.round((targetMs - Date.UTC(1900, 0, 1)) / 86400000);
  const ganzhiDay = ganZhiFromIndex(daysFrom19000101 + 10);

  // Month GanZhi (five-tiger rule from lunar year stem & lunar month)
  const yearStemIdx = ((yearGzIdx % 10) + 10) % 10;
  const firstMonthStemIdx = (yearStemIdx % 5) * 2 + 2; // 甲己之年丙作首 (丙=2)
  const monthStem = HEAVENLY_STEMS[(firstMonthStemIdx + (lm - 1)) % 10];
  const monthBranch = EARTHLY_BRANCHES[(lm + 1) % 12]; // 正月建寅 (寅=2)
  const ganzhiMonth = monthStem + monthBranch;

  const monthText = `${isLeap ? "闰" : ""}${LUNAR_MONTH_NAMES[lm - 1]}月`;
  const dayText = LUNAR_DAY_NAMES[ld] || `${ld}日`;
  const isLastDayOfLunarYear = !isLeap && lm === 12 && ld === monthDays(ly, 12);

  return {
    year: ly,
    month: lm,
    day: ld,
    is_leap: isLeap,
    month_text: monthText,
    day_text: dayText,
    text: `${ganzhiYear}年${monthText}${dayText}`,
    ganzhi_year: `${ganzhiYear}年`,
    ganzhi_month: `${ganzhiMonth}月`,
    ganzhi_day: `${ganzhiDay}日`,
    zodiac,
    is_chuxi: isLastDayOfLunarYear,
  };
}

// --- 24 Solar Terms (Jean Meeus Apparent Solar Ecliptic Longitude, UTC+8 Beijing Time) ---

const RAD = Math.PI / 180;
const solarTermYearCache = new Map();

function sunApparentLongitude(jde) {
  const T = (jde - 2451545.0) / 36525.0;
  const L0 = (280.46646 + 36000.76983 * T + 0.0003032 * T * T) % 360;
  const M = (357.52911 + 35999.05029 * T - 0.0001537 * T * T) * RAD;
  const C =
    (1.914602 - 0.004817 * T - 0.000014 * T * T) * Math.sin(M) +
    (0.019993 - 0.000101 * T) * Math.sin(2 * M) +
    0.000289 * Math.sin(3 * M);
  const sunTrueLong = L0 + C;
  const omega = (125.04 - 1934.136 * T) * RAD;
  const lambda = sunTrueLong - 0.00569 - 0.00478 * Math.sin(omega);
  return ((lambda % 360) + 360) % 360;
}

function getYearSolarTerms(year) {
  if (solarTermYearCache.has(year)) {
    return solarTermYearCache.get(year);
  }
  const terms = [];
  for (let idx = 0; idx < 24; idx++) {
    const targetDeg = (285 + idx * 15) % 360;
    const approxUtcMs = Date.UTC(year, 0, 6) + idx * 15.2184 * 86400000;
    let jde = approxUtcMs / 86400000 + 2440587.5;
    for (let iter = 0; iter < 6; iter++) {
      let diff = targetDeg - sunApparentLongitude(jde);
      if (diff > 180) diff -= 360;
      if (diff < -180) diff += 360;
      jde += (diff / 360) * 365.2422;
      if (Math.abs(diff) < 1e-6) break;
    }
    const utcMs = (jde - 2440587.5) * 86400000 - 69000;
    const bjt = new Date(utcMs + 8 * 3600 * 1000);
    terms.push({
      name: SOLAR_TERMS[idx],
      date: formatISOFromUTC(bjt),
      time_bjt: `${String(bjt.getUTCHours()).padStart(2, "0")}:${String(bjt.getUTCMinutes()).padStart(2, "0")}`,
    });
  }
  solarTermYearCache.set(year, terms);
  return terms;
}

function getDayClassification(isoDate) {
  const parsed = parseISODateStrict(isoDate);
  const dt = new Date(parsed.utcMs);
  const dow = dt.getUTCDay();
  const isWeekend = dow === 0 || dow === 6;
  const holidayEntry = DATE_HOLIDAY_MAP.get(isoDate);
  const makeupEntry = DATE_MAKEUP_MAP.get(isoDate);

  if (holidayEntry) {
    return {
      day_type: "法定节假日",
      is_workday: false,
      is_off_day: true,
      is_weekend: isWeekend,
      holiday_name: holidayEntry.name,
      holiday_note: `${holidayEntry.name}放假（${holidayEntry.start} 至 ${holidayEntry.end}，共 ${holidayEntry.days} 天）`,
    };
  }
  if (makeupEntry) {
    return {
      day_type: "调休补班",
      is_workday: true,
      is_off_day: false,
      is_weekend: isWeekend,
      holiday_name: makeupEntry.name,
      holiday_note: `因${makeupEntry.name}调休，今日为补班工作日`,
    };
  }
  if (isWeekend) {
    return {
      day_type: "周末",
      is_workday: false,
      is_off_day: true,
      is_weekend: true,
      holiday_name: "",
      holiday_note: "",
    };
  }
  return {
    day_type: "工作日",
    is_workday: true,
    is_off_day: false,
    is_weekend: false,
    holiday_name: "",
    holiday_note: "",
  };
}

function buildDateInfo(isoDate) {
  const { y, m, d, utcMs, iso } = parseISODateStrict(isoDate);
  const dow = new Date(utcMs).getUTCDay();
  const cls = getDayClassification(iso);
  const lunar = solarToLunar(y, m, d);

  const yearTerms = getYearSolarTerms(y);
  const todayTerm = yearTerms.find((t) => t.date === iso) || null;
  let nextTerm = yearTerms.find((t) => t.date > iso) || null;
  if (!nextTerm) {
    nextTerm = getYearSolarTerms(y + 1)[0];
  }

  const festivals = [];
  const mmdd = `${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  if (SOLAR_FESTIVALS[mmdd]) festivals.push(SOLAR_FESTIVALS[mmdd]);
  if (todayTerm && todayTerm.name === "清明") festivals.push("清明节");
  if (lunar) {
    if (lunar.is_chuxi) festivals.push("除夕");
    if (!lunar.is_leap) {
      const lKey = `${lunar.month}-${lunar.day}`;
      if (LUNAR_FESTIVALS[lKey]) festivals.push(LUNAR_FESTIVALS[lKey]);
    }
  }

  return {
    solar_date: iso,
    weekday: WEEKDAY_NAMES[dow],
    weekday_index: dow,
    ...cls,
    has_official_holiday_data: Boolean(HOLIDAY_SCHEDULES[y]),
    lunar,
    solar_term: todayTerm ? todayTerm.name : null,
    solar_term_time_bjt: todayTerm ? todayTerm.time_bjt : null,
    next_solar_term: nextTerm,
    festivals,
  };
}

function listAllScheduledHolidays() {
  const list = [];
  for (const year of Object.keys(HOLIDAY_SCHEDULES).map(Number).sort((a, b) => a - b)) {
    for (const h of HOLIDAY_SCHEDULES[year].holidays) {
      list.push({ year, ...h });
    }
  }
  return list;
}

// --- Live FX Conversion with Dual-Source Fallback ---

const fxRateCache = new Map(); // baseCode -> { rates, updatedAt, provider, fetchedAt }

function normalizeCurrencyCode(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "";
  if (CURRENCY_ALIASES[trimmed]) return CURRENCY_ALIASES[trimmed];
  const upper = trimmed.toUpperCase();
  if (CURRENCY_ALIASES[upper]) return CURRENCY_ALIASES[upper];
  if (!/^[A-Z]{3}$/.test(upper)) {
    throw new Error(`不支持的币种标识「${trimmed}」，请使用 3 位 ISO 代码（如 CNY、USD、EUR、JPY、HKD、GBP、SGD、THB、VND、MYR、RUB）或中文币种名。`);
  }
  return upper;
}

function sanitizeText(input) {
  let out = String(input ?? "");
  out = out.replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, "Bearer [REDACTED]");
  out = out.replace(/([?&](?:api_?key|key|token)=)[^&\s]+/gi, "$1[REDACTED]");
  return out;
}

async function fetchJsonWithTimeout(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      redirect: "follow",
      signal: controller.signal,
    });
    const text = await res.text();
    let body = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
    }
    return { status: res.status, ok: res.ok, body };
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new Error(`汇率数据源请求超时（>${REQUEST_TIMEOUT_MS / 1000}s）`);
    }
    throw new Error(`汇率数据源网络失败：${sanitizeText(err instanceof Error ? err.message : String(err))}`);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchRatesForBase(baseCode) {
  const now = Date.now();
  const cached = fxRateCache.get(baseCode);
  if (cached && now - cached.fetchedAt < FX_CACHE_TTL_MS) {
    return { ...cached, cached: true };
  }

  const sources = CUSTOM_FX_BASE_URL
    ? [
        { name: "custom-er-api", url: `${CUSTOM_FX_BASE_URL}/v6/latest/${encodeURIComponent(baseCode)}` },
        { name: "custom-frankfurter", url: `${CUSTOM_FX_BASE_URL}/latest?from=${encodeURIComponent(baseCode)}` },
      ]
    : [
        { name: "open.er-api.com", url: `https://open.er-api.com/v6/latest/${encodeURIComponent(baseCode)}` },
        { name: "api.frankfurter.dev", url: `https://api.frankfurter.dev/v1/latest?from=${encodeURIComponent(baseCode)}` },
      ];

  const errors = [];
  for (const src of sources) {
    try {
      const res = await fetchJsonWithTimeout(src.url);
      if (!res.ok || !res.body || typeof res.body !== "object") {
        errors.push(`${src.name}: HTTP ${res.status}`);
        continue;
      }
      if (res.body.result === "error") {
        errors.push(`${src.name}: ${res.body["error-type"] || "error"}`);
        continue;
      }
      const rates = res.body.rates;
      if (!rates || typeof rates !== "object" || Object.keys(rates).length === 0) {
        errors.push(`${src.name}: 缺少 rates 字段`);
        continue;
      }
      const normalizedRates = { [baseCode]: 1 };
      for (const [k, v] of Object.entries(rates)) {
        const num = Number(v);
        if (Number.isFinite(num) && num > 0) {
          normalizedRates[k.toUpperCase()] = num;
        }
      }
      const updatedAt = res.body.time_last_update_utc || res.body.date || new Date().toISOString();
      const entry = {
        base: baseCode,
        rates: normalizedRates,
        updatedAt: String(updatedAt),
        provider: src.name,
        fetchedAt: now,
      };
      fxRateCache.set(baseCode, entry);
      return { ...entry, cached: false };
    } catch (err) {
      errors.push(`${src.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  throw new Error(`实时汇率获取失败（已尝试双源容错）：${sanitizeText(errors.join("；"))}`);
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

const TOOLS = [
  {
    name: "cn_date_info",
    description: "查询任意公历日期的精准农历（含闰月）、天干地支年月日、生肖、二十四节气、星期、传统节日，以及是否中国国务院法定节假日或调休补班日（L0 只读，免 Key）。",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "公历日期 YYYY-MM-DD（可选，默认当前北京时间今天）" },
      },
    },
  },
  {
    name: "cn_year_holidays",
    description: "查询中国全年国务院法定节假日放假安排、调休补班日期、连休天数与实用拼假攻略（内置 2025-2027 完整官方排期，L0 只读，免 Key）。",
    inputSchema: {
      type: "object",
      properties: {
        year: { type: "integer", description: "年份（如 2025、2026、2027，默认当前北京时间年份）", minimum: 1900, maximum: 2100 },
      },
    },
  },
  {
    name: "cn_countdown",
    description: "计算距离指定目标日期、指定中国节日（如春节/国庆节）或下一个即将到来的法定节假日还剩多少自然日与工作日（L0 只读，免 Key）。",
    inputSchema: {
      type: "object",
      properties: {
        target_date: { type: "string", description: "可选目标公历日期 YYYY-MM-DD" },
        holiday_name: { type: "string", description: "可选目标节日名称（如 元旦、春节、清明节、劳动节、端午节、中秋节、国庆节）" },
        from_date: { type: "string", description: "可选起始基准日期 YYYY-MM-DD（默认北京时间今天）" },
      },
    },
  },
  {
    name: "fx_convert",
    description: "多币种实时汇率换算（双免费源自动容错 + 15 分钟缓存），支持 CNY/USD/EUR/JPY/HKD/GBP/SGD/THB/VND/MYR/RUB/KRW/AUD/CAD/TWD/MOP 等全球货币及中文币种名（L0 只读，免 Key）。",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "原币种代码或中文名（如 USD、美元、JPY、日元），默认 USD" },
        to: {
          description: "目标币种（可传单个字符串如 CNY、人民币，或数组如 [\"CNY\", \"HKD\", \"JPY\"]），默认 CNY",
        },
        amount: { type: "number", description: "换算金额，默认 1" },
      },
    },
  },
];

async function handleToolCall(name, args = {}) {
  switch (name) {
    case "cn_date_info": {
      const iso = args.date ? parseISODateStrict(args.date).iso : getBeijingTodayISO();
      return toolSuccess(buildDateInfo(iso));
    }

    case "cn_year_holidays": {
      const todayYear = Number(getBeijingTodayISO().slice(0, 4));
      const year = Number.isInteger(args.year) ? args.year : todayYear;
      const official = HOLIDAY_SCHEDULES[year];
      if (official) {
        const totalHolidayDays = official.holidays.reduce((acc, h) => acc + h.days, 0);
        const allMakeupWorkdays = official.holidays.flatMap((h) =>
          h.makeup_workdays.map((d) => ({
            date: d,
            weekday: WEEKDAY_NAMES[new Date(parseISODateStrict(d).utcMs).getUTCDay()],
            for_holiday: h.name,
          })),
        );
        return toolSuccess({
          year,
          official: true,
          notice: official.notice,
          holiday_count: official.holidays.length,
          total_holiday_days: totalHolidayDays,
          makeup_workday_count: allMakeupWorkdays.length,
          makeup_workdays: allMakeupWorkdays,
          holidays: official.holidays,
        });
      }
      // Fallback for years outside 2025-2027: compute key solar/lunar festival dates
      const terms = getYearSolarTerms(year);
      const qingming = terms.find((t) => t.name === "清明")?.date || `${year}-04-05`;
      return toolSuccess({
        year,
        official: false,
        note: `当前仅内置 2025-2027 年国务院办公厅正式放假与调休排期；${year} 年提供主要传统节日公历日期参考。`,
        reference_dates: {
          元旦: `${year}-01-01`,
          清明节: qingming,
          劳动节: `${year}-05-01`,
          国庆节: `${year}-10-01`,
        },
      });
    }

    case "cn_countdown": {
      const fromIso = args.from_date ? parseISODateStrict(args.from_date).iso : getBeijingTodayISO();
      const fromParsed = parseISODateStrict(fromIso);

      let targetIso = "";
      let targetLabel = "";
      let matchedHoliday = null;

      if (args.target_date) {
        targetIso = parseISODateStrict(args.target_date).iso;
        targetLabel = targetIso;
      } else {
        const all = listAllScheduledHolidays();
        const queryName = String(args.holiday_name || "").trim();
        if (queryName) {
          matchedHoliday = all.find(
            (h) => h.start >= fromIso && (h.name.includes(queryName) || queryName.includes(h.name.replace(/节$/, ""))),
          );
          if (!matchedHoliday) {
            throw new Error(`在 2025-2027 排期中未找到 ${fromIso} 之后的「${queryName}」，请检查节日名称或直接传入 target_date。`);
          }
        } else {
          matchedHoliday = all.find((h) => h.end >= fromIso);
          if (!matchedHoliday) {
            throw new Error(`内置 2025-2027 排期中无 ${fromIso} 之后的法定节假日，请直接指定 target_date。`);
          }
        }
        targetIso = matchedHoliday.start;
        targetLabel = `${matchedHoliday.year}年${matchedHoliday.name}`;
      }

      const targetParsed = parseISODateStrict(targetIso);
      const diffDays = Math.round((targetParsed.utcMs - fromParsed.utcMs) / 86400000);

      let workdaysRemaining = 0;
      let offDaysRemaining = 0;
      if (diffDays > 0) {
        // Count workdays between (fromDate + 1) and targetDate exclusive of targetDate if target is holiday, or inclusive of intervening days
        for (let ms = fromParsed.utcMs; ms < targetParsed.utcMs; ms += 86400000) {
          const dayIso = formatISOFromUTC(new Date(ms));
          const cls = getDayClassification(dayIso);
          if (cls.is_workday) workdaysRemaining++;
          else offDaysRemaining++;
        }
      }

      const inProgress = matchedHoliday ? fromIso >= matchedHoliday.start && fromIso <= matchedHoliday.end : diffDays === 0;

      return toolSuccess({
        from_date: fromIso,
        target_label: targetLabel,
        target_date: targetIso,
        days_remaining: diffDays,
        status: inProgress
          ? `正在${targetLabel}假期中`
          : diffDays > 0
            ? `距离${targetLabel}还有 ${diffDays} 天（含 ${workdaysRemaining} 个工作日）`
            : `${targetLabel}已过去 ${Math.abs(diffDays)} 天`,
        workdays_remaining: workdaysRemaining,
        off_days_remaining: offDaysRemaining,
        holiday_detail: matchedHoliday || undefined,
        target_date_info: buildDateInfo(targetIso),
      });
    }

    case "fx_convert": {
      const fromCode = normalizeCurrencyCode(args.from || "USD");
      const rawTo = args.to === undefined || args.to === null || args.to === "" ? ["CNY"] : args.to;
      const toListRaw = Array.isArray(rawTo) ? rawTo : String(rawTo).split(/[,，、;\s]+/);
      const toCodes = Array.from(new Set(toListRaw.map((x) => normalizeCurrencyCode(x)).filter(Boolean)));
      if (toCodes.length === 0) {
        throw new Error("目标币种 to 不能为空。");
      }
      const amount = args.amount === undefined || args.amount === null ? 1 : Number(args.amount);
      if (!Number.isFinite(amount) || amount < 0) {
        throw new Error("amount 必须为非负数字。");
      }

      const data = await fetchRatesForBase(fromCode);
      const conversions = [];
      const unsupported = [];

      for (const targetCode of toCodes) {
        const rate = data.rates[targetCode];
        if (!Number.isFinite(rate)) {
          unsupported.push(targetCode);
          continue;
        }
        const converted = amount * rate;
        const decimals = converted >= 100 ? 2 : converted >= 1 ? 4 : 6;
        conversions.push({
          to: targetCode,
          to_name: CURRENCY_META[targetCode]?.name || targetCode,
          to_symbol: CURRENCY_META[targetCode]?.symbol || targetCode,
          rate: Number(rate.toFixed(6)),
          converted_amount: Number(converted.toFixed(decimals)),
          formatted: `${CURRENCY_META[targetCode]?.symbol || targetCode} ${converted.toFixed(decimals)}`,
        });
      }

      if (conversions.length === 0) {
        throw new Error(`当前数据源不支持目标币种：${unsupported.join(", ")}`);
      }

      return toolSuccess({
        from: fromCode,
        from_name: CURRENCY_META[fromCode]?.name || fromCode,
        amount,
        provider: data.provider,
        updated_at: data.updatedAt,
        cached: data.cached,
        conversions,
        unsupported_targets: unsupported.length > 0 ? unsupported : undefined,
      });
    }

    default:
      return null;
  }
}

function verifyOnInitLightweight() {
  if (CUSTOM_FX_BASE_URL) {
    let u;
    try {
      u = new URL(CUSTOM_FX_BASE_URL);
    } catch {
      throw new Error(`FX_BASE_URL 格式无效：${CUSTOM_FX_BASE_URL}`);
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      throw new Error("FX_BASE_URL 仅支持 http 或 https 协议。");
    }
  }
  if (!HOLIDAY_SCHEDULES[2025] || !HOLIDAY_SCHEDULES[2026] || !HOLIDAY_SCHEDULES[2027]) {
    throw new Error("内置节假日数据表不完整。");
  }
  if (LUNAR_INFO.length < 201) {
    throw new Error("内置农历历表数据异常。");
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
