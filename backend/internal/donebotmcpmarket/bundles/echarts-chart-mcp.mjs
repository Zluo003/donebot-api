#!/usr/bin/env node
// DoneBot Managed MCP Server: ECharts Data Visualization (Option / SVG / Interactive HTML)
// Zero external dependencies; offline capable; requires Node.js >= 20.
// Protocol: MCP JSON-RPC 2.0 over stdio (newline-delimited JSON).

import { existsSync, lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

const SERVER_NAME = "donebot-echarts-chart-mcp";
const SERVER_VERSION = "1.0.0";
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";

const FONT_FAMILY = "'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Noto Sans SC', system-ui, -apple-system, sans-serif";

const THEMES = {
  light: {
    background: "#ffffff",
    surface: "#f8fafc",
    border: "#e2e8f0",
    title: "#0f172a",
    subtitle: "#64748b",
    text: "#334155",
    axisLine: "#cbd5e1",
    splitLine: "#e2e8f0",
    tooltipBg: "rgba(15, 23, 42, 0.92)",
    tooltipText: "#f8fafc",
    palette: ["#2563eb", "#0ea5e9", "#10b981", "#f59e0b", "#ef4444", "#8b5cf6", "#ec4899", "#14b8a6"],
  },
  dark: {
    background: "#0f172a",
    surface: "#1e293b",
    border: "#334155",
    title: "#f8fafc",
    subtitle: "#94a3b8",
    text: "#cbd5e1",
    axisLine: "#475569",
    splitLine: "#1e293b",
    tooltipBg: "rgba(30, 41, 59, 0.96)",
    tooltipText: "#f8fafc",
    palette: ["#60a5fa", "#38bdf8", "#34d399", "#fbbf24", "#f87171", "#a78bfa", "#f472b6", "#2dd4bf"],
  },
};

const SUPPORTED_OPTION_TYPES = new Set(["bar", "line", "pie", "scatter", "radar", "funnel", "heatmap"]);
const SUPPORTED_SVG_TYPES = new Set(["bar", "line", "pie"]);

function sanitizeText(input) {
  return String(input ?? "").replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, "Bearer [REDACTED]");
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

function escapeXml(raw) {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeJsonForScript(obj) {
  return JSON.stringify(obj, null, 2)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function resolveTheme(themeName) {
  const name = String(themeName || "light").toLowerCase() === "dark" ? "dark" : "light";
  return { name, tokens: THEMES[name] };
}

function toFiniteNumber(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function formatNumber(n, unit = "") {
  const num = toFiniteNumber(n);
  const abs = Math.abs(num);
  let text;
  if (abs >= 1e8) {
    text = `${(num / 1e8).toFixed(2).replace(/\.?0+$/, "")}亿`;
  } else if (abs >= 1e4 && abs < 1e8 && Number.isInteger(num) === false) {
    text = num.toLocaleString("zh-CN", { maximumFractionDigits: 2 });
  } else if (Number.isInteger(num)) {
    text = num.toLocaleString("zh-CN");
  } else {
    text = num.toFixed(2).replace(/\.?0+$/, "");
  }
  return unit ? `${text}${unit}` : text;
}

function normalizeTabularSeries(args) {
  let categories = Array.isArray(args.categories) ? args.categories.map((c) => String(c)) : [];
  let seriesList = [];

  if (Array.isArray(args.series) && args.series.length > 0) {
    seriesList = args.series.map((s, idx) => ({
      name: String(s?.name || `系列${idx + 1}`),
      data: Array.isArray(s?.data) ? s.data.map(toFiniteNumber) : [],
      smooth: s?.smooth,
      area: Boolean(s?.area),
      stack: s?.stack ? String(s.stack) : undefined,
    }));
  } else if (Array.isArray(args.data) && args.data.length > 0) {
    if (typeof args.data[0] === "object" && args.data[0] !== null && !Array.isArray(args.data[0])) {
      if (categories.length === 0) {
        categories = args.data.map((d, i) => String(d.name ?? d.label ?? d.x ?? `项${i + 1}`));
      }
      seriesList = [
        {
          name: String(args.series_name || args.title || "数值"),
          data: args.data.map((d) => toFiniteNumber(d.value ?? d.y ?? 0)),
        },
      ];
    } else {
      seriesList = [
        {
          name: String(args.series_name || args.title || "数值"),
          data: args.data.map(toFiniteNumber),
        },
      ];
    }
  }

  if (seriesList.length === 0) {
    throw new Error("缺少绘图数据，请提供 series 或 data 数组。");
  }
  const maxLen = Math.max(...seriesList.map((s) => s.data.length));
  if (maxLen === 0) {
    throw new Error("series 中的数据数组不能为空。");
  }
  if (categories.length === 0) {
    categories = Array.from({ length: maxLen }, (_, i) => `类目${i + 1}`);
  }
  return { categories, seriesList };
}

function normalizePieData(args) {
  let raw = [];
  if (Array.isArray(args.data) && args.data.length > 0) {
    raw = args.data;
  } else if (Array.isArray(args.series) && args.series[0] && Array.isArray(args.series[0].data)) {
    const sData = args.series[0].data;
    const cats = Array.isArray(args.categories) ? args.categories : [];
    raw = sData.map((item, i) => {
      if (item && typeof item === "object") return item;
      return { name: String(cats[i] ?? `分项${i + 1}`), value: toFiniteNumber(item) };
    });
  }
  if (raw.length === 0) {
    throw new Error("饼图/漏斗图需要提供 data（如 [{ name, value }]）或 categories + series。");
  }
  return raw.map((item, i) => ({
    name: String(item?.name ?? item?.label ?? `分项${i + 1}`),
    value: Math.max(0, toFiniteNumber(item?.value ?? item)),
  }));
}

function buildEChartsOption(args) {
  const chartType = String(args.chart_type || "").toLowerCase().trim();
  if (!SUPPORTED_OPTION_TYPES.has(chartType)) {
    throw new Error(`不支持的图表类型：${chartType || "(空)"}。支持：bar, line, pie, scatter, radar, funnel, heatmap。`);
  }

  const { name: themeName, tokens } = resolveTheme(args.theme);
  const titleText = String(args.title || "").trim();
  const subtitleText = String(args.subtitle || "").trim();
  const unit = String(args.unit || "").trim();

  const option = {
    backgroundColor: tokens.background,
    color: tokens.palette,
    textStyle: {
      fontFamily: FONT_FAMILY,
      color: tokens.text,
    },
    title: titleText || subtitleText
      ? {
          text: titleText,
          subtext: subtitleText || undefined,
          left: "left",
          top: 12,
          textStyle: { color: tokens.title, fontSize: 18, fontWeight: 600 },
          subtextStyle: { color: tokens.subtitle, fontSize: 12 },
        }
      : undefined,
    tooltip: {
      backgroundColor: tokens.tooltipBg,
      borderWidth: 0,
      textStyle: { color: tokens.tooltipText, fontSize: 13 },
    },
  };

  if (chartType === "bar" || chartType === "line") {
    const { categories, seriesList } = normalizeTabularSeries(args);
    const horizontal = Boolean(args.horizontal) && chartType === "bar";
    const defaultSmooth = args.smooth !== undefined ? Boolean(args.smooth) : true;
    const showLabel = Boolean(args.show_label);

    option.tooltip.trigger = "axis";
    option.tooltip.axisPointer = { type: chartType === "bar" ? "shadow" : "line" };
    option.legend = {
      top: titleText ? (subtitleText ? 58 : 44) : 10,
      right: 16,
      textStyle: { color: tokens.text },
    };
    option.grid = {
      left: 56,
      right: 28,
      top: titleText ? (subtitleText ? 96 : 82) : 52,
      bottom: 44,
      containLabel: true,
    };

    const categoryAxis = {
      type: "category",
      name: horizontal ? (args.y_axis_name || "") : (args.x_axis_name || ""),
      data: categories,
      boundaryGap: chartType === "bar",
      axisLine: { lineStyle: { color: tokens.axisLine } },
      axisLabel: { color: tokens.text },
    };
    const valueAxis = {
      type: "value",
      name: horizontal ? (args.x_axis_name || unit) : (args.y_axis_name || unit),
      nameTextStyle: { color: tokens.subtitle },
      axisLine: { show: false },
      axisLabel: { color: tokens.text },
      splitLine: { lineStyle: { color: tokens.splitLine, type: "dashed" } },
    };

    option.xAxis = horizontal ? valueAxis : categoryAxis;
    option.yAxis = horizontal ? categoryAxis : valueAxis;
    option.series = seriesList.map((s) => {
      if (chartType === "bar") {
        return {
          name: s.name,
          type: "bar",
          data: s.data,
          stack: s.stack,
          barMaxWidth: 42,
          itemStyle: {
            borderRadius: horizontal ? [0, 6, 6, 0] : [6, 6, 0, 0],
          },
          label: showLabel ? { show: true, position: horizontal ? "right" : "top", color: tokens.text } : undefined,
        };
      }
      return {
        name: s.name,
        type: "line",
        smooth: s.smooth !== undefined ? Boolean(s.smooth) : defaultSmooth,
        symbolSize: 7,
        lineStyle: { width: 2.5 },
        areaStyle: s.area || seriesList.length === 1 ? { opacity: 0.14 } : undefined,
        stack: s.stack,
        data: s.data,
        label: showLabel ? { show: true, position: "top", color: tokens.text } : undefined,
      };
    });

    const flatValues = seriesList.flatMap((s) => s.data);
    return {
      chart_type: chartType,
      theme: themeName,
      option,
      summary: computeSummaryStats(flatValues, unit, categories.length, seriesList.length),
    };
  }

  if (chartType === "pie") {
    const items = normalizePieData(args);
    const donut = Boolean(args.donut);
    option.tooltip.trigger = "item";
    option.tooltip.formatter = unit ? `{b}: {c}${unit} ({d}%)` : "{b}: {c} ({d}%)";
    option.legend = {
      orient: "horizontal",
      bottom: 12,
      textStyle: { color: tokens.text },
    };
    option.series = [
      {
        name: titleText || "占比分布",
        type: "pie",
        radius: donut ? ["42%", "70%"] : "66%",
        center: ["50%", "52%"],
        itemStyle: {
          borderRadius: 6,
          borderColor: tokens.background,
          borderWidth: 2,
        },
        label: {
          show: args.show_label !== false,
          color: tokens.text,
          formatter: "{b}: {d}%",
        },
        data: items,
      },
    ];
    return {
      chart_type: chartType,
      theme: themeName,
      option,
      summary: computeSummaryStats(items.map((x) => x.value), unit, items.length, 1),
    };
  }

  if (chartType === "scatter") {
    const seriesInput = Array.isArray(args.series) && args.series.length > 0
      ? args.series
      : Array.isArray(args.data)
        ? [{ name: titleText || "样本分布", data: args.data }]
        : [];
    if (seriesInput.length === 0) {
      throw new Error("散点图需要提供 series 或 data（格式如 [[x, y], ...]）。");
    }
    option.tooltip.trigger = "item";
    option.legend = { top: titleText ? 44 : 10, right: 16, textStyle: { color: tokens.text } };
    option.grid = { left: 56, right: 28, top: titleText ? 84 : 52, bottom: 44, containLabel: true };
    option.xAxis = {
      type: "value",
      name: args.x_axis_name || "X",
      axisLine: { lineStyle: { color: tokens.axisLine } },
      axisLabel: { color: tokens.text },
      splitLine: { lineStyle: { color: tokens.splitLine, type: "dashed" } },
    };
    option.yAxis = {
      type: "value",
      name: args.y_axis_name || "Y",
      axisLine: { lineStyle: { color: tokens.axisLine } },
      axisLabel: { color: tokens.text },
      splitLine: { lineStyle: { color: tokens.splitLine, type: "dashed" } },
    };
    option.series = seriesInput.map((s, idx) => ({
      name: String(s.name || `分组${idx + 1}`),
      type: "scatter",
      symbolSize: 12,
      data: Array.isArray(s.data) ? s.data : [],
    }));
    const pointCount = option.series.reduce((sum, s) => sum + s.data.length, 0);
    return {
      chart_type: chartType,
      theme: themeName,
      option,
      summary: { points: pointCount, series_count: option.series.length },
    };
  }

  if (chartType === "radar") {
    const rawIndicators = Array.isArray(args.indicators) ? args.indicators : [];
    const seriesInput = Array.isArray(args.series) ? args.series : [];
    if (seriesInput.length === 0) {
      throw new Error("雷达图需要提供 series（如 [{ name, data: [80, 90, ...] }]）及 indicators。");
    }
    const maxVal = Math.max(
      100,
      ...seriesInput.flatMap((s) => (Array.isArray(s.data) ? s.data.map(toFiniteNumber) : [])),
    );
    const indicators = rawIndicators.length > 0
      ? rawIndicators.map((ind) => ({
          name: String(ind.name || ""),
          max: toFiniteNumber(ind.max || maxVal) || 100,
        }))
      : (Array.isArray(args.categories) ? args.categories : seriesInput[0].data.map((_, i) => `维度${i + 1}`))
          .map((name) => ({ name: String(name), max: maxVal }));

    option.tooltip.trigger = "item";
    option.legend = { bottom: 12, textStyle: { color: tokens.text } };
    option.radar = {
      indicator: indicators,
      axisName: { color: tokens.text },
      splitArea: { areaStyle: { color: [tokens.background, tokens.surface] } },
      splitLine: { lineStyle: { color: tokens.splitLine } },
    };
    option.series = [
      {
        name: titleText || "雷达对比",
        type: "radar",
        areaStyle: { opacity: 0.18 },
        data: seriesInput.map((s, idx) => ({
          name: String(s.name || `方案${idx + 1}`),
          value: Array.isArray(s.data) ? s.data.map(toFiniteNumber) : [],
        })),
      },
    ];
    return {
      chart_type: chartType,
      theme: themeName,
      option,
      summary: { dimensions: indicators.length, series_count: seriesInput.length },
    };
  }

  if (chartType === "funnel") {
    const items = normalizePieData(args);
    option.tooltip.trigger = "item";
    option.tooltip.formatter = unit ? `{b}: {c}${unit}` : "{b}: {c}";
    option.legend = { bottom: 12, textStyle: { color: tokens.text } };
    option.series = [
      {
        name: titleText || "转化漏斗",
        type: "funnel",
        left: "12%",
        top: titleText ? 76 : 40,
        bottom: 52,
        width: "76%",
        sort: "descending",
        gap: 3,
        label: {
          show: true,
          position: "inside",
          color: "#ffffff",
          formatter: unit ? `{b}: {c}${unit}` : "{b}: {c}",
        },
        data: items,
      },
    ];
    return {
      chart_type: chartType,
      theme: themeName,
      option,
      summary: computeSummaryStats(items.map((x) => x.value), unit, items.length, 1),
    };
  }

  // heatmap
  const xCats = Array.isArray(args.categories) ? args.categories.map(String) : [];
  const yCats = Array.isArray(args.y_categories) ? args.y_categories.map(String) : [];
  const rawPoints = Array.isArray(args.data)
    ? args.data
    : Array.isArray(args.series) && args.series[0]?.data
      ? args.series[0].data
      : [];
  if (rawPoints.length === 0) {
    throw new Error("热力图需要提供 data（格式为 [[xIndex, yIndex, value], ...]）。");
  }
  const values = rawPoints.map((pt) => toFiniteNumber(Array.isArray(pt) ? pt[2] : 0));
  const minV = Math.min(...values);
  const maxV = Math.max(...values);

  option.tooltip.position = "top";
  option.grid = { left: 72, right: 32, top: titleText ? 76 : 40, bottom: 72 };
  option.xAxis = {
    type: "category",
    data: xCats,
    splitArea: { show: true },
    axisLabel: { color: tokens.text },
  };
  option.yAxis = {
    type: "category",
    data: yCats,
    splitArea: { show: true },
    axisLabel: { color: tokens.text },
  };
  option.visualMap = {
    min: minV,
    max: maxV === minV ? minV + 1 : maxV,
    calculable: true,
    orient: "horizontal",
    left: "center",
    bottom: 12,
    textStyle: { color: tokens.text },
    inRange: {
      color: themeName === "dark"
        ? ["#1e293b", "#1d4ed8", "#38bdf8", "#fbbf24"]
        : ["#eff6ff", "#93c5fd", "#2563eb", "#1e3a8a"],
    },
  };
  option.series = [
    {
      name: titleText || "热力分布",
      type: "heatmap",
      data: rawPoints,
      label: { show: rawPoints.length <= 80, color: tokens.title },
    },
  ];
  return {
    chart_type: chartType,
    theme: themeName,
    option,
    summary: computeSummaryStats(values, unit, rawPoints.length, 1),
  };
}

function computeSummaryStats(values, unit, itemCount, seriesCount) {
  const nums = values.filter((n) => Number.isFinite(n));
  if (nums.length === 0) {
    return { item_count: itemCount, series_count: seriesCount };
  }
  const total = nums.reduce((a, b) => a + b, 0);
  const avg = total / nums.length;
  const max = Math.max(...nums);
  const min = Math.min(...nums);
  return {
    item_count: itemCount,
    series_count: seriesCount,
    total: Number(total.toFixed(4)),
    average: Number(avg.toFixed(4)),
    max,
    min,
    unit: unit || undefined,
  };
}

function computeNiceScale(minVal, maxVal, tickCount = 5) {
  let lo = Math.min(0, minVal);
  let hi = Math.max(0, maxVal);
  if (lo === hi) {
    hi = lo === 0 ? 10 : lo + Math.abs(lo) * 0.2;
  }
  const range = hi - lo;
  const roughStep = range / Math.max(1, tickCount);
  const mag = 10 ** Math.floor(Math.log10(roughStep));
  const residual = roughStep / mag;
  let niceFactor;
  if (residual <= 1) niceFactor = 1;
  else if (residual <= 2) niceFactor = 2;
  else if (residual <= 2.5) niceFactor = 2.5;
  else if (residual <= 5) niceFactor = 5;
  else niceFactor = 10;
  const step = niceFactor * mag;
  const niceMin = Math.floor(lo / step) * step;
  const niceMax = Math.ceil(hi / step) * step;
  const ticks = [];
  for (let v = niceMin; v <= niceMax + step * 0.001; v += step) {
    ticks.push(Number(v.toFixed(6)));
  }
  return { min: niceMin, max: niceMax, step, ticks };
}

function renderLegendSvg(items, tokens, startX, y, maxWidth) {
  const parts = [];
  let cursorX = startX;
  let cursorY = y;
  for (const item of items) {
    const label = escapeXml(item.name);
    const estWidth = 22 + item.name.length * 10 + 18;
    if (cursorX + estWidth > startX + maxWidth && cursorX > startX) {
      cursorX = startX;
      cursorY += 22;
    }
    parts.push(
      `<rect x="${cursorX}" y="${cursorY - 9}" width="10" height="10" rx="2.5" fill="${item.color}" />`,
      `<text x="${cursorX + 15}" y="${cursorY}" fill="${tokens.text}" font-size="12" font-family="${FONT_FAMILY}">${label}</text>`,
    );
    cursorX += estWidth;
  }
  return { svg: parts.join(""), bottomY: cursorY + 12 };
}

function renderSvgChart(args) {
  const chartType = String(args.chart_type || "").toLowerCase().trim();
  if (!SUPPORTED_SVG_TYPES.has(chartType)) {
    throw new Error(`SVG 离线渲染仅支持 bar、line、pie（收到：${chartType || "(空)"}）。`);
  }

  const { name: themeName, tokens } = resolveTheme(args.theme);
  const width = Math.max(320, Math.min(2000, Number.isInteger(args.width) ? args.width : 800));
  const height = Math.max(240, Math.min(1600, Number.isInteger(args.height) ? args.height : 480));
  const title = String(args.title || "").trim();
  const subtitle = String(args.subtitle || "").trim();
  const unit = String(args.unit || "").trim();
  const showValues = args.show_values !== false;

  const elements = [
    `<rect x="0" y="0" width="${width}" height="${height}" rx="12" fill="${tokens.background}" stroke="${tokens.border}" stroke-width="1" />`,
  ];

  let topOffset = 28;
  if (title) {
    elements.push(
      `<text x="28" y="${topOffset + 12}" fill="${tokens.title}" font-size="18" font-weight="600" font-family="${FONT_FAMILY}">${escapeXml(title)}</text>`,
    );
    topOffset += 26;
  }
  if (subtitle) {
    elements.push(
      `<text x="28" y="${topOffset + 8}" fill="${tokens.subtitle}" font-size="12" font-family="${FONT_FAMILY}">${escapeXml(subtitle)}</text>`,
    );
    topOffset += 20;
  }

  if (chartType === "bar" || chartType === "line") {
    const { categories, seriesList } = normalizeTabularSeries(args);
    const legendItems = seriesList.map((s, i) => ({
      name: s.name,
      color: tokens.palette[i % tokens.palette.length],
    }));
    const legend = renderLegendSvg(legendItems, tokens, 28, topOffset + 14, width - 56);
    elements.push(legend.svg);

    const padLeft = 68;
    const padRight = 28;
    const padTop = legend.bottomY + 14;
    const padBottom = 56;
    const plotW = Math.max(120, width - padLeft - padRight);
    const plotH = Math.max(100, height - padTop - padBottom);

    const allVals = seriesList.flatMap((s) => s.data);
    const scale = computeNiceScale(Math.min(...allVals), Math.max(...allVals), 5);
    const valueSpan = scale.max - scale.min || 1;
    const yFor = (val) => padTop + plotH - ((val - scale.min) / valueSpan) * plotH;

    // Grid & Y-axis ticks
    for (const tick of scale.ticks) {
      const y = yFor(tick);
      const isZero = Math.abs(tick) < 1e-9;
      elements.push(
        `<line x1="${padLeft}" y1="${y.toFixed(1)}" x2="${padLeft + plotW}" y2="${y.toFixed(1)}" stroke="${isZero ? tokens.axisLine : tokens.splitLine}" stroke-width="${isZero ? 1.2 : 1}" ${isZero ? "" : 'stroke-dasharray="4 4"'} />`,
        `<text x="${padLeft - 10}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="${tokens.subtitle}" font-size="11" font-family="${FONT_FAMILY}">${escapeXml(formatNumber(tick))}</text>`,
      );
    }
    if (unit) {
      elements.push(
        `<text x="${padLeft}" y="${padTop - 8}" fill="${tokens.subtitle}" font-size="11" font-family="${FONT_FAMILY}">单位：${escapeXml(unit)}</text>`,
      );
    }

    const catCount = categories.length;
    const slotW = plotW / Math.max(1, catCount);
    const zeroY = yFor(0);

    // X-axis baseline & labels
    elements.push(
      `<line x1="${padLeft}" y1="${(padTop + plotH).toFixed(1)}" x2="${padLeft + plotW}" y2="${(padTop + plotH).toFixed(1)}" stroke="${tokens.axisLine}" stroke-width="1.2" />`,
    );
    const maxLabelChars = Math.max(4, Math.floor(slotW / 12));
    for (let i = 0; i < catCount; i++) {
      const cx = chartType === "line" && catCount > 1
        ? padLeft + (i / (catCount - 1)) * plotW
        : padLeft + slotW * (i + 0.5);
      const rawCat = categories[i];
      const label = rawCat.length > maxLabelChars ? `${rawCat.slice(0, maxLabelChars - 1)}…` : rawCat;
      elements.push(
        `<text x="${cx.toFixed(1)}" y="${padTop + plotH + 22}" text-anchor="middle" fill="${tokens.text}" font-size="12" font-family="${FONT_FAMILY}">${escapeXml(label)}</text>`,
      );
    }

    if (chartType === "bar") {
      const groupW = Math.min(slotW * 0.72, 120);
      const barGap = seriesList.length > 1 ? 4 : 0;
      const barW = Math.max(6, Math.min(44, (groupW - barGap * (seriesList.length - 1)) / seriesList.length));
      const actualGroupW = barW * seriesList.length + barGap * (seriesList.length - 1);

      for (let c = 0; c < catCount; c++) {
        const groupStart = padLeft + slotW * (c + 0.5) - actualGroupW / 2;
        for (let sIdx = 0; sIdx < seriesList.length; sIdx++) {
          const val = toFiniteNumber(seriesList[sIdx].data[c] ?? 0);
          const color = tokens.palette[sIdx % tokens.palette.length];
          const x = groupStart + sIdx * (barW + barGap);
          const valY = yFor(val);
          const rectY = Math.min(valY, zeroY);
          const rectH = Math.max(1.5, Math.abs(zeroY - valY));
          elements.push(
            `<rect x="${x.toFixed(1)}" y="${rectY.toFixed(1)}" width="${barW.toFixed(1)}" height="${rectH.toFixed(1)}" rx="3" fill="${color}" />`,
          );
          if (showValues && catCount * seriesList.length <= 36) {
            const labelY = val >= 0 ? rectY - 6 : rectY + rectH + 13;
            elements.push(
              `<text x="${(x + barW / 2).toFixed(1)}" y="${labelY.toFixed(1)}" text-anchor="middle" fill="${tokens.text}" font-size="11" font-family="${FONT_FAMILY}">${escapeXml(formatNumber(val))}</text>`,
            );
          }
        }
      }
    } else {
      // Line chart
      for (let sIdx = 0; sIdx < seriesList.length; sIdx++) {
        const s = seriesList[sIdx];
        const color = tokens.palette[sIdx % tokens.palette.length];
        const pts = [];
        for (let c = 0; c < catCount; c++) {
          const x = catCount > 1 ? padLeft + (c / (catCount - 1)) * plotW : padLeft + plotW / 2;
          const val = toFiniteNumber(s.data[c] ?? 0);
          const y = yFor(val);
          pts.push({ x, y, val });
        }
        if (pts.length >= 2) {
          const pathD = pts.map((p, idx) => `${idx === 0 ? "M" : "L"} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ");
          if (seriesList.length === 1) {
            const areaD = `${pathD} L ${pts[pts.length - 1].x.toFixed(1)} ${zeroY.toFixed(1)} L ${pts[0].x.toFixed(1)} ${zeroY.toFixed(1)} Z`;
            elements.push(`<path d="${areaD}" fill="${color}" fill-opacity="0.12" />`);
          }
          elements.push(`<path d="${pathD}" fill="none" stroke="${color}" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" />`);
        }
        for (const p of pts) {
          elements.push(
            `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="4.2" fill="${color}" stroke="${tokens.background}" stroke-width="2" />`,
          );
          if (showValues && catCount * seriesList.length <= 36) {
            elements.push(
              `<text x="${p.x.toFixed(1)}" y="${(p.y - 10).toFixed(1)}" text-anchor="middle" fill="${tokens.text}" font-size="11" font-family="${FONT_FAMILY}">${escapeXml(formatNumber(p.val))}</text>`,
            );
          }
        }
      }
    }
  } else {
    // Pie chart
    const items = normalizePieData(args);
    const total = items.reduce((sum, item) => sum + item.value, 0);
    if (total <= 0) {
      throw new Error("饼图数据总和必须大于 0。");
    }
    const contentTop = topOffset + 12;
    const availH = height - contentTop - 24;
    const radius = Math.max(55, Math.min(availH * 0.44, width * 0.24));
    const cx = Math.round(width * 0.34);
    const cy = Math.round(contentTop + availH / 2);

    let startAngle = -Math.PI / 2;
    items.forEach((item, idx) => {
      const color = tokens.palette[idx % tokens.palette.length];
      const ratio = item.value / total;
      if (ratio <= 0) return;
      const sweep = ratio * Math.PI * 2;
      const endAngle = startAngle + sweep;

      if (ratio >= 0.9999) {
        elements.push(`<circle cx="${cx}" cy="${cy}" r="${radius.toFixed(1)}" fill="${color}" stroke="${tokens.background}" stroke-width="2" />`);
      } else {
        const x1 = cx + radius * Math.cos(startAngle);
        const y1 = cy + radius * Math.sin(startAngle);
        const x2 = cx + radius * Math.cos(endAngle);
        const y2 = cy + radius * Math.sin(endAngle);
        const largeArc = sweep > Math.PI ? 1 : 0;
        const d = `M ${cx} ${cy} L ${x1.toFixed(2)} ${y1.toFixed(2)} A ${radius.toFixed(2)} ${radius.toFixed(2)} 0 ${largeArc} 1 ${x2.toFixed(2)} ${y2.toFixed(2)} Z`;
        elements.push(`<path d="${d}" fill="${color}" stroke="${tokens.background}" stroke-width="2" />`);
      }

      if (showValues && ratio >= 0.06) {
        const midAngle = startAngle + sweep / 2;
        const lx = cx + radius * 0.64 * Math.cos(midAngle);
        const ly = cy + radius * 0.64 * Math.sin(midAngle);
        elements.push(
          `<text x="${lx.toFixed(1)}" y="${(ly + 4).toFixed(1)}" text-anchor="middle" fill="#ffffff" font-size="12" font-weight="600" font-family="${FONT_FAMILY}">${(ratio * 100).toFixed(1)}%</text>`,
        );
      }
      startAngle = endAngle;
    });

    // Right-hand legend with value + percentage
    const legendX = Math.max(cx + radius + 32, Math.round(width * 0.58));
    let legendY = Math.max(contentTop + 20, cy - (items.length * 26) / 2 + 10);
    items.forEach((item, idx) => {
      const color = tokens.palette[idx % tokens.palette.length];
      const pct = ((item.value / total) * 100).toFixed(1);
      const label = `${item.name}  ${formatNumber(item.value, unit)} (${pct}%)`;
      elements.push(
        `<rect x="${legendX}" y="${(legendY - 10).toFixed(1)}" width="12" height="12" rx="3" fill="${color}" />`,
        `<text x="${legendX + 18}" y="${legendY.toFixed(1)}" fill="${tokens.text}" font-size="12" font-family="${FONT_FAMILY}">${escapeXml(label)}</text>`,
      );
      legendY += 26;
    });
  }

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(title || chartType)}">`,
    ...elements,
    "</svg>",
  ].join("\n");

  return {
    chart_type: chartType,
    theme: themeName,
    width,
    height,
    svg,
    data_uri: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
  };
}

function resolveRealAncestor(targetPath) {
  let current = targetPath;
  const suffix = [];
  while (!existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    suffix.unshift(path.basename(current));
    current = parent;
  }
  const realBase = existsSync(current) ? realpathSync(current) : current;
  return suffix.length > 0 ? path.join(realBase, ...suffix) : realBase;
}

function isPathInsideDir(baseDir, candidatePath) {
  const rel = path.relative(baseDir, candidatePath);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function getAllowedExportRoots() {
  const envRoots = (process.env.ECHARTS_EXPORT_ALLOWED_DIR || "").trim();
  const candidates = envRoots
    ? envRoots.split(path.delimiter).map((s) => s.trim()).filter(Boolean)
    : [
        process.cwd(),
        tmpdir(),
        path.join(homedir(), "Desktop"),
        path.join(homedir(), "Downloads"),
        path.join(homedir(), "Documents"),
      ];

  const roots = [];
  for (const dir of candidates) {
    const resolved = path.resolve(dir);
    try {
      const real = existsSync(resolved) ? realpathSync(resolved) : resolved;
      if (!roots.includes(real)) roots.push(real);
    } catch {
      if (!roots.includes(resolved)) roots.push(resolved);
    }
  }
  return roots;
}

const FORBIDDEN_SYSTEM_PREFIXES = [
  "/etc",
  "/private/etc",
  "/usr",
  "/bin",
  "/sbin",
  "/System",
  "/Library",
  "/var/root",
  "/root",
  "/proc",
  "/sys",
  "/dev",
  "/boot",
  "C:\\Windows",
  "C:\\Program Files",
  "C:\\Program Files (x86)",
  "C:\\ProgramData",
];

const FORBIDDEN_SEGMENTS = new Set([".ssh", ".gnupg", ".aws", ".kube", ".git", ".env"]);

function validateSafeOutputPath(rawPath) {
  const trimmed = String(rawPath || "").trim();
  if (!trimmed) return null;
  if (trimmed.includes("\0")) {
    throw new Error("output_path 包含非法空字节，已拒绝写入。");
  }
  if (!/\.html?$/i.test(trimmed)) {
    throw new Error("output_path 必须以 .html 或 .htm 结尾。");
  }
  const baseName = path.basename(trimmed);
  if (baseName.startsWith(".")) {
    throw new Error("禁止导出为隐藏文件名（以 . 开头）。");
  }

  const resolvedAbs = path.resolve(trimmed);
  try {
    if (lstatSync(resolvedAbs).isSymbolicLink()) {
      throw new Error("安全校验拒绝覆盖符号链接文件。");
    }
  } catch (err) {
    if (!err || err.code !== "ENOENT") {
      throw err;
    }
  }
  const resolvedReal = resolveRealAncestor(resolvedAbs);

  for (const prefix of FORBIDDEN_SYSTEM_PREFIXES) {
    const normPrefix = path.resolve(prefix);
    if (resolvedReal === normPrefix || isPathInsideDir(normPrefix, resolvedReal)) {
      throw new Error(`安全校验拒绝写入敏感系统路径：${trimmed}`);
    }
  }

  const segments = resolvedReal.split(path.sep);
  for (const seg of segments) {
    if (FORBIDDEN_SEGMENTS.has(seg.toLowerCase())) {
      throw new Error(`安全校验拒绝写入敏感配置目录：${trimmed}`);
    }
  }

  const allowedRoots = getAllowedExportRoots();
  const allowed = allowedRoots.some((root) => isPathInsideDir(root, resolvedReal));
  if (!allowed) {
    throw new Error("安全校验拒绝越权路径：仅允许导出到当前工作目录、系统临时目录或用户桌面/下载/文档目录（或 ECHARTS_EXPORT_ALLOWED_DIR 指定目录）。");
  }

  return resolvedReal;
}

function buildInteractiveHtml({ title, subtitle, themeName, tokens, option, height, summary, fallbackSvg }) {
  const safeTitle = escapeXml(title || "DoneBot ECharts 数据可视化看板");
  const safeSub = escapeXml(subtitle || "");
  const optionScriptJson = safeJsonForScript(option);
  const kpiCards = [];
  if (summary && typeof summary.total === "number") {
    const u = summary.unit || "";
    kpiCards.push(
      { label: "汇总值", value: formatNumber(summary.total, u) },
      { label: "平均值", value: formatNumber(summary.average, u) },
      { label: "最大值", value: formatNumber(summary.max, u) },
      { label: "最小值", value: formatNumber(summary.min, u) },
    );
  }

  const kpiHtml = kpiCards.length
    ? `<section class="kpi-grid">${kpiCards
        .map(
          (c) =>
            `<div class="kpi-card"><div class="kpi-label">${escapeXml(c.label)}</div><div class="kpi-value">${escapeXml(c.value)}</div></div>`,
        )
        .join("")}</section>`
    : "";

  const fallbackHtml = fallbackSvg
    ? `<div id="svg-fallback" style="display:none;margin-top:12px;">${fallbackSvg}</div>`
    : "";

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${safeTitle}</title>
  <style>
    :root {
      --bg: ${tokens.background};
      --surface: ${tokens.surface};
      --border: ${tokens.border};
      --title: ${tokens.title};
      --sub: ${tokens.subtitle};
      --text: ${tokens.text};
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 24px;
      background: var(--surface);
      color: var(--text);
      font-family: ${FONT_FAMILY};
    }
    .dashboard {
      max-width: 1080px;
      margin: 0 auto;
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 24px;
      box-shadow: 0 8px 28px rgba(15, 23, 42, 0.08);
    }
    .header {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 16px;
      margin-bottom: 18px;
      flex-wrap: wrap;
    }
    .header h1 {
      margin: 0;
      font-size: 20px;
      color: var(--title);
    }
    .header p {
      margin: 6px 0 0;
      font-size: 13px;
      color: var(--sub);
    }
    .actions {
      display: flex;
      gap: 8px;
    }
    .btn {
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text);
      padding: 6px 12px;
      border-radius: 8px;
      font-size: 12px;
      cursor: pointer;
    }
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
      gap: 12px;
      margin-bottom: 18px;
    }
    .kpi-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 14px;
    }
    .kpi-label { font-size: 12px; color: var(--sub); }
    .kpi-value { font-size: 18px; font-weight: 600; color: var(--title); margin-top: 4px; }
    #chart {
      width: 100%;
      height: ${height}px;
    }
    .footer {
      margin-top: 14px;
      font-size: 12px;
      color: var(--sub);
      display: flex;
      justify-content: space-between;
    }
  </style>
</head>
<body>
  <main class="dashboard">
    <header class="header">
      <div>
        <h1>${safeTitle}</h1>
        ${safeSub ? `<p>${safeSub}</p>` : ""}
      </div>
      <div class="actions">
        <button class="btn" id="btn-export-png" type="button">导出 PNG</button>
        <button class="btn" id="btn-copy-option" type="button">复制 ECharts Option</button>
      </div>
    </header>
    ${kpiHtml}
    <div id="chart" role="img" aria-label="${safeTitle}"></div>
    ${fallbackHtml}
    <footer class="footer">
      <span>Generated by DoneBot ECharts MCP</span>
      <span>Theme: ${escapeXml(themeName)}</span>
    </footer>
  </main>
  <script src="https://cdn.jsdelivr.net/npm/echarts@5/dist/echarts.min.js"></script>
  <script>
    (function () {
      var option = ${optionScriptJson};
      var chartEl = document.getElementById("chart");
      var fallbackEl = document.getElementById("svg-fallback");
      var instance = null;

      function mount() {
        if (window.echarts) {
          instance = window.echarts.init(chartEl);
          instance.setOption(option);
          window.addEventListener("resize", function () {
            if (instance) instance.resize();
          });
        } else if (fallbackEl) {
          chartEl.style.display = "none";
          fallbackEl.style.display = "block";
        }
      }

      if (window.echarts) {
        mount();
      } else {
        var backup = document.createElement("script");
        backup.src = "https://unpkg.com/echarts@5/dist/echarts.min.js";
        backup.onload = mount;
        backup.onerror = mount;
        document.body.appendChild(backup);
      }

      document.getElementById("btn-export-png").addEventListener("click", function () {
        if (!instance) return;
        var a = document.createElement("a");
        a.href = instance.getDataURL({ type: "png", pixelRatio: 2 });
        a.download = "donebot-chart.png";
        a.click();
      });

      document.getElementById("btn-copy-option").addEventListener("click", function () {
        if (navigator.clipboard) {
          navigator.clipboard.writeText(JSON.stringify(option, null, 2));
        }
      });
    })();
  </script>
</body>
</html>`;
}

const TOOLS = [
  {
    name: "chart_generate_option",
    description: "将结构化数据转换为规范高颜值 ECharts 5 option JSON，支持 bar/line/pie/scatter/radar/funnel/heatmap 与深浅双主题（L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["chart_type"],
      properties: {
        chart_type: {
          type: "string",
          enum: ["bar", "line", "pie", "scatter", "radar", "funnel", "heatmap"],
          description: "图表类型",
        },
        title: { type: "string", description: "图表主标题（可选）" },
        subtitle: { type: "string", description: "图表副标题（可选）" },
        theme: { type: "string", enum: ["light", "dark"], description: "主题配色：light（默认）或 dark" },
        categories: { type: "array", items: { type: "string" }, description: "X 轴或分类标签数组" },
        y_categories: { type: "array", items: { type: "string" }, description: "热力图 Y 轴标签数组（可选）" },
        series: {
          type: "array",
          description: "数据系列数组，例如 [{\"name\": \"营收\", \"data\": [120, 180, 240]}]",
          items: { type: "object" },
        },
        data: {
          type: "array",
          description: "快捷单系列数据：饼图/漏斗图可传 [{\"name\": \"A\", \"value\": 40}]，散点图传 [[x,y]]，热力图传 [[xi,yi,v]]",
        },
        indicators: {
          type: "array",
          description: "雷达图指标定义 [{\"name\": \"性能\", \"max\": 100}]",
          items: { type: "object" },
        },
        x_axis_name: { type: "string", description: "X 轴名称（可选）" },
        y_axis_name: { type: "string", description: "Y 轴名称（可选）" },
        unit: { type: "string", description: "数值单位，如 \"万元\"、\"%\"（可选）" },
        horizontal: { type: "boolean", description: "柱状图是否横向展示（条形图），默认 false" },
        smooth: { type: "boolean", description: "折线图是否平滑曲线，默认 true" },
        donut: { type: "boolean", description: "饼图是否渲染为环形图，默认 false" },
        show_label: { type: "boolean", description: "是否展示数据标签" },
      },
    },
  },
  {
    name: "chart_render_svg",
    description: "纯 Node 零依赖离线渲染高清晰度矢量 SVG 柱状图/折线图/饼图，含坐标轴、图例、数据标签与中文标题（L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["chart_type"],
      properties: {
        chart_type: {
          type: "string",
          enum: ["bar", "line", "pie"],
          description: "SVG 图表类型：bar / line / pie",
        },
        title: { type: "string", description: "中文或英文标题" },
        subtitle: { type: "string", description: "副标题（可选）" },
        theme: { type: "string", enum: ["light", "dark"], description: "主题：light（默认）或 dark" },
        width: { type: "integer", description: "画布宽度（320-2000，默认 800）", minimum: 320, maximum: 2000 },
        height: { type: "integer", description: "画布高度（240-1600，默认 480）", minimum: 240, maximum: 1600 },
        categories: { type: "array", items: { type: "string" }, description: "分类标签（柱状图/折线图）" },
        series: { type: "array", items: { type: "object" }, description: "多系列数据 [{\"name\": \"系列1\", \"data\": [10, 20]}]" },
        data: { type: "array", description: "快捷单系列或饼图数据 [{\"name\": \"分类\", \"value\": 50}]" },
        unit: { type: "string", description: "数值单位（可选）" },
        show_values: { type: "boolean", description: "是否显示数据标签，默认 true" },
      },
    },
  },
  {
    name: "chart_export_html",
    description: "生成自包含交互式 ECharts HTML 看板字符串（含 KPI 摘要、PNG 导出与离线 SVG 兜底），可选安全写出到指定允许目录的 .html 文件（L1 写入）。",
    inputSchema: {
      type: "object",
      properties: {
        chart_type: {
          type: "string",
          enum: ["bar", "line", "pie", "scatter", "radar", "funnel", "heatmap"],
          description: "图表类型（未直接提供 option 时必填）",
        },
        option: {
          type: "object",
          description: "已生成的 ECharts option 对象（可选；提供后直接使用）",
        },
        title: { type: "string", description: "看板与图表标题" },
        subtitle: { type: "string", description: "副标题（可选）" },
        theme: { type: "string", enum: ["light", "dark"], description: "主题：light（默认）或 dark" },
        height: { type: "integer", description: "图表容器高度像素（300-1200，默认 520）", minimum: 300, maximum: 1200 },
        categories: { type: "array", items: { type: "string" }, description: "分类标签（与 chart_type 配合使用）" },
        y_categories: { type: "array", items: { type: "string" }, description: "热力图 Y 轴标签（可选）" },
        series: { type: "array", items: { type: "object" }, description: "数据系列数组" },
        data: { type: "array", description: "快捷数据数组" },
        indicators: { type: "array", items: { type: "object" }, description: "雷达图指标数组" },
        unit: { type: "string", description: "数值单位（可选）" },
        output_path: {
          type: "string",
          description: "可选导出文件路径（须为 .html/.htm，且仅限工作目录、临时目录或桌面/下载/文档目录）",
        },
        include_html: {
          type: "boolean",
          description: "返回体中是否包含完整 HTML 字符串，默认 true",
        },
      },
    },
  },
];

async function handleToolCall(name, args = {}) {
  switch (name) {
    case "chart_generate_option": {
      return toolSuccess(buildEChartsOption(args));
    }

    case "chart_render_svg": {
      return toolSuccess(renderSvgChart(args));
    }

    case "chart_export_html": {
      const { name: themeName, tokens } = resolveTheme(args.theme);
      const height = Math.max(300, Math.min(1200, Number.isInteger(args.height) ? args.height : 520));
      let option;
      let chartType = String(args.chart_type || "").toLowerCase().trim();
      let summary = null;
      let fallbackSvg = "";

      if (args.option && typeof args.option === "object" && !Array.isArray(args.option)) {
        option = args.option;
        if (!chartType && Array.isArray(option.series) && option.series[0]?.type) {
          chartType = String(option.series[0].type);
        }
      } else {
        const built = buildEChartsOption(args);
        option = built.option;
        chartType = built.chart_type;
        summary = built.summary;
        if (SUPPORTED_SVG_TYPES.has(chartType)) {
          try {
            fallbackSvg = renderSvgChart({ ...args, chart_type: chartType, theme: themeName }).svg;
          } catch {
            fallbackSvg = "";
          }
        }
      }

      const title = String(args.title || option?.title?.text || "数据可视化看板").trim();
      const subtitle = String(args.subtitle || option?.title?.subtext || "").trim();
      const html = buildInteractiveHtml({
        title,
        subtitle,
        themeName,
        tokens,
        option,
        height,
        summary,
        fallbackSvg,
      });

      let writtenTo = null;
      if (args.output_path !== undefined && args.output_path !== null && String(args.output_path).trim() !== "") {
        const safePath = validateSafeOutputPath(args.output_path);
        mkdirSync(path.dirname(safePath), { recursive: true });
        writeFileSync(safePath, html, "utf8");
        writtenTo = safePath;
      }

      const includeHtml = args.include_html !== false;
      const result = {
        title,
        chart_type: chartType || "custom",
        theme: themeName,
        byte_length: Buffer.byteLength(html, "utf8"),
        written_to: writtenTo,
      };
      if (includeHtml) {
        result.html = html;
      }
      return toolSuccess(result);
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
