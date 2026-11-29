#!/usr/bin/env node
// DoneBot Managed MCP Server: China Hot Trends Aggregator (Zero API Key)
// Zero external dependencies; requires Node.js >= 20.
// Protocol: MCP JSON-RPC 2.0 over stdio (newline-delimited JSON).

import { createInterface } from "node:readline";

const SERVER_NAME = "donebot-cn-trends-hub-mcp";
const SERVER_VERSION = "1.0.0";
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";

function resolveSourceTimeoutMs() {
  const raw = Number(process.env.TRENDS_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw >= 100 && raw <= 30_000) {
    return Math.floor(raw);
  }
  return 8_000;
}

const SOURCE_TIMEOUT_MS = resolveSourceTimeoutMs();
const TRENDS_BASE_URL = (process.env.TRENDS_BASE_URL || "").trim().replace(/\/+$/, "");

const DEFAULT_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "application/json, application/xml, text/xml, text/plain;q=0.9, */*;q=0.8",
  "Accept-Language": "zh-CN,zh;q=0.9",
};

function decodeXmlEntities(text) {
  return String(text ?? "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&amp;/g, "&");
}

function stripHtml(text) {
  return decodeXmlEntities(text)
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractXmlTag(block, tagName) {
  const re = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, "i");
  const m = block.match(re);
  return m ? m[1] : "";
}

function parseRssItems(xmlText, limit) {
  const items = [];
  const itemMatches = String(xmlText || "").match(/<item\b[\s\S]*?<\/item>/gi) || [];
  for (const block of itemMatches) {
    const title = stripHtml(extractXmlTag(block, "title"));
    if (!title) continue;
    const link = decodeXmlEntities(extractXmlTag(block, "link")).trim();
    const pubDate = stripHtml(extractXmlTag(block, "pubDate"));
    const desc = stripHtml(extractXmlTag(block, "description")).slice(0, 180);
    items.push({
      rank: items.length + 1,
      title,
      hot: pubDate || "",
      url: link,
      summary: desc || undefined,
    });
    if (items.length >= limit) break;
  }
  return items;
}

function parseGenericJsonList(body, limit) {
  const list = Array.isArray(body)
    ? body
    : Array.isArray(body?.data)
      ? body.data
      : Array.isArray(body?.items)
        ? body.items
        : [];
  if (list.length === 0) return [];
  const out = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const title = String(entry.title || entry.word || entry.note || entry.name || "").trim();
    if (!title) continue;
    out.push({
      rank: out.length + 1,
      title,
      hot: entry.hot !== undefined ? String(entry.hot) : entry.score !== undefined ? String(entry.score) : "",
      url: String(entry.url || entry.link || entry.mobileUrl || "").trim(),
      summary: entry.desc || entry.summary ? String(entry.desc || entry.summary).trim().slice(0, 180) : undefined,
    });
    if (out.length >= limit) break;
  }
  return out;
}

const SOURCES = [
  {
    id: "zhihu",
    name: "知乎热榜",
    category: "综合问答",
    format: "json",
    url: "https://api.zhihu.com/topstory/hot-lists/total?limit=50",
    parse(body, rawText, limit) {
      const list = Array.isArray(body?.data) ? body.data : [];
      const out = [];
      for (const row of list) {
        if (row?.target?.title) {
          const id = row.target.id;
          const type = row.target.type === "article" ? "p" : "question";
          const url = row.target.url
            ? String(row.target.url).replace("api.zhihu.com/questions/", "www.zhihu.com/question/")
            : id
              ? `https://www.zhihu.com/${type}/${id}`
              : "";
          out.push({
            rank: out.length + 1,
            title: String(row.target.title).trim(),
            hot: String(row.detail_text || "").trim(),
            url,
            summary: row.target.excerpt ? String(row.target.excerpt).trim().slice(0, 180) : undefined,
          });
          if (out.length >= limit) break;
        }
      }
      return out.length > 0 ? out : parseGenericJsonList(body, limit);
    },
  },
  {
    id: "weibo",
    name: "微博热搜",
    category: "社会热点",
    format: "json",
    url: "https://weibo.com/ajax/side/hotSearch",
    headers: { Referer: "https://weibo.com/" },
    parse(body, rawText, limit) {
      const list = Array.isArray(body?.data?.realtime) ? body.data.realtime : [];
      const out = [];
      for (const row of list) {
        if (row?.is_ad) continue;
        const word = String(row?.note || row?.word || "").trim();
        if (!word) continue;
        const hot = row.raw_hot || row.num ? String(row.raw_hot || row.num) : "";
        out.push({
          rank: out.length + 1,
          title: word,
          hot,
          url: `https://s.weibo.com/weibo?q=${encodeURIComponent(`#${word}#`)}`,
          summary: row.label_name ? `标签：${row.label_name}` : undefined,
        });
        if (out.length >= limit) break;
      }
      return out.length > 0 ? out : parseGenericJsonList(body, limit);
    },
  },
  {
    id: "baidu",
    name: "百度热搜",
    category: "全网实时",
    format: "json",
    url: "https://top.baidu.com/api/board?platform=wise&tab=realtime",
    parse(body, rawText, limit) {
      const cards = Array.isArray(body?.data?.cards) ? body.data.cards : [];
      const primary = cards[0]?.content;
      const list = Array.isArray(primary?.[0]?.content)
        ? primary[0].content
        : Array.isArray(primary)
          ? primary
          : [];
      const out = [];
      for (const row of list) {
        const title = String(row?.word || row?.query || "").trim();
        if (!title) continue;
        out.push({
          rank: out.length + 1,
          title,
          hot: row.hotScore !== undefined ? String(row.hotScore) : "",
          url: String(row.rawUrl || row.url || `https://www.baidu.com/s?wd=${encodeURIComponent(title)}`).trim(),
          summary: row.desc ? String(row.desc).trim().slice(0, 180) : undefined,
        });
        if (out.length >= limit) break;
      }
      return out.length > 0 ? out : parseGenericJsonList(body, limit);
    },
  },
  {
    id: "bilibili",
    name: "B站热门",
    category: "视频社区",
    format: "json",
    url: "https://api.bilibili.com/x/web-interface/popular?ps=30&pn=1",
    headers: { Referer: "https://www.bilibili.com/" },
    parse(body, rawText, limit) {
      const list = Array.isArray(body?.data?.list) ? body.data.list : [];
      const out = [];
      for (const row of list) {
        const title = String(row?.title || "").trim();
        if (!title) continue;
        const bvid = String(row.bvid || "").trim();
        const url = row.short_link_v2 || (bvid ? `https://www.bilibili.com/video/${bvid}` : "");
        const views = row?.stat?.view;
        const hot = views !== undefined ? `${views} 播放` : "";
        const author = row?.owner?.name ? `UP主：${row.owner.name}` : "";
        const desc = row.desc ? String(row.desc).trim().slice(0, 140) : "";
        out.push({
          rank: out.length + 1,
          title,
          hot,
          url,
          summary: [author, desc].filter(Boolean).join(" | ") || undefined,
        });
        if (out.length >= limit) break;
      }
      return out.length > 0 ? out : parseGenericJsonList(body, limit);
    },
  },
  {
    id: "juejin",
    name: "掘金热榜",
    category: "技术研发",
    format: "json",
    url: "https://api.juejin.cn/content_api/v1/content/article_rank?category_id=1&type=hot",
    parse(body, rawText, limit) {
      const list = Array.isArray(body?.data) ? body.data : [];
      const out = [];
      for (const row of list) {
        const title = String(row?.content?.title || "").trim();
        if (!title) continue;
        const cid = row?.content?.content_id || row?.content_id || "";
        const hot = row?.content_counter?.hot_rank ?? row?.content_counter?.view ?? "";
        const author = row?.author?.name ? `作者：${row.author.name}` : "";
        out.push({
          rank: out.length + 1,
          title,
          hot: hot !== "" ? String(hot) : "",
          url: cid ? `https://juejin.cn/post/${cid}` : "",
          summary: author || undefined,
        });
        if (out.length >= limit) break;
      }
      return out.length > 0 ? out : parseGenericJsonList(body, limit);
    },
  },
  {
    id: "36kr",
    name: "36氪快讯",
    category: "科技创投",
    format: "rss",
    url: "https://36kr.com/feed-newsflash",
    parse(body, rawText, limit) {
      if (body && typeof body === "object") {
        const items = parseGenericJsonList(body, limit);
        if (items.length > 0) return items;
      }
      return parseRssItems(rawText, limit);
    },
  },
  {
    id: "ithome",
    name: "IT之家",
    category: "数码科技",
    format: "rss",
    url: "https://www.ithome.com/rss/",
    parse(body, rawText, limit) {
      if (body && typeof body === "object") {
        const items = parseGenericJsonList(body, limit);
        if (items.length > 0) return items;
      }
      return parseRssItems(rawText, limit);
    },
  },
  {
    id: "sspai",
    name: "少数派",
    category: "数字效率",
    format: "rss",
    url: "https://sspai.com/feed",
    parse(body, rawText, limit) {
      if (body && typeof body === "object") {
        const items = parseGenericJsonList(body, limit);
        if (items.length > 0) return items;
      }
      return parseRssItems(rawText, limit);
    },
  },
];

const SOURCE_MAP = new Map(SOURCES.map((s) => [s.id, s]));
const DEFAULT_DIGEST_SOURCES = ["zhihu", "baidu", "bilibili", "36kr", "ithome", "juejin"];

function sanitizeText(input) {
  return String(input ?? "").slice(0, 1000);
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

function clampInt(val, fallback, min, max) {
  if (val === undefined || val === null) return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

async function fetchSourceHotList(sourceId, limit) {
  const normalizedId = String(sourceId || "").trim().toLowerCase();
  const src = SOURCE_MAP.get(normalizedId);
  if (!src) {
    const supported = SOURCES.map((s) => s.id).join(", ");
    throw new Error(`不支持的热榜平台「${normalizedId}」，可选平台：${supported}`);
  }

  const targetUrl = TRENDS_BASE_URL ? `${TRENDS_BASE_URL}/${src.id}` : src.url;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SOURCE_TIMEOUT_MS);
  try {
    const res = await fetch(targetUrl, {
      method: "GET",
      headers: { ...DEFAULT_HEADERS, ...(src.headers || {}) },
      signal: controller.signal,
    });
    const rawText = await res.text();
    if (!res.ok) {
      throw new Error(`${src.name}接口返回 HTTP ${res.status}`);
    }
    let parsedJson = null;
    if (rawText.trim().startsWith("{") || rawText.trim().startsWith("[")) {
      try {
        parsedJson = JSON.parse(rawText);
      } catch {
        parsedJson = null;
      }
    }
    const items = src.parse(parsedJson, rawText, limit);
    return {
      source: src.id,
      name: src.name,
      category: src.category,
      ok: true,
      count: items.length,
      fetched_at: new Date().toISOString(),
      items,
    };
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new Error(`${src.name}请求超时（>${SOURCE_TIMEOUT_MS / 1000}s），已自动降级跳过。`);
    }
    throw new Error(`${src.name}抓取失败：${sanitizeText(err instanceof Error ? err.message : String(err))}`);
  } finally {
    clearTimeout(timer);
  }
}

function buildDigestMarkdown(platforms, failedSources) {
  const lines = [`# 全网热点趋势摘要（${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC）`, ""];
  for (const p of platforms) {
    lines.push(`## ${p.name}（${p.category}）`);
    if (p.items.length === 0) {
      lines.push("- 暂无可用热榜条目");
    } else {
      for (const item of p.items) {
        const hotPart = item.hot ? `（${item.hot}）` : "";
        const titlePart = item.url ? `[${item.title}](${item.url})` : item.title;
        lines.push(`${item.rank}. ${titlePart}${hotPart}`);
      }
    }
    lines.push("");
  }
  if (failedSources.length > 0) {
    lines.push("## 降级跳过的数据源");
    for (const f of failedSources) {
      lines.push(`- ${f.name}（${f.source}）：${f.error}`);
    }
  }
  return lines.join("\n").trim();
}

const TOOLS = [
  {
    name: "trends_list_sources",
    description: "列出全网热点趋势聚合支持的全部国内平台（知乎、微博、百度、B站、掘金、36氪、IT之家、少数派，L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "trends_get_hot_list",
    description: "拉取指定平台的实时 Top N 热点标题、热度与直达链接（单源 8 秒超时保护，L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["source"],
      properties: {
        source: {
          type: "string",
          enum: SOURCES.map((s) => s.id),
          description: "平台标识：zhihu / weibo / baidu / bilibili / juejin / 36kr / ithome / sspai",
        },
        limit: {
          type: "integer",
          description: "返回热榜条数（1-50，默认 15）",
          minimum: 1,
          maximum: 50,
        },
      },
    },
  },
  {
    name: "trends_daily_digest",
    description: "并发聚合多个中文热榜平台，自动隔离超时或故障源，生成跨平台热榜摘要（L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        sources: {
          type: "array",
          items: { type: "string", enum: SOURCES.map((s) => s.id) },
          description: "可选：要聚合的平台 ID 列表，默认 ['zhihu','baidu','bilibili','36kr','ithome','juejin']",
        },
        per_source_limit: {
          type: "integer",
          description: "每个平台提取的热点条数（1-20，默认 5）",
          minimum: 1,
          maximum: 20,
        },
      },
    },
  },
];

async function handleToolCall(name, args = {}) {
  switch (name) {
    case "trends_list_sources": {
      return toolSuccess({
        count: SOURCES.length,
        timeout_ms: SOURCE_TIMEOUT_MS,
        sources: SOURCES.map((s) => ({
          id: s.id,
          name: s.name,
          category: s.category,
          format: s.format,
        })),
      });
    }

    case "trends_get_hot_list": {
      const limit = clampInt(args.limit, 15, 1, 50);
      const data = await fetchSourceHotList(args.source, limit);
      return toolSuccess(data);
    }

    case "trends_daily_digest": {
      const perLimit = clampInt(args.per_source_limit, 5, 1, 20);
      const requestedRaw =
        Array.isArray(args.sources) && args.sources.length > 0 ? args.sources : DEFAULT_DIGEST_SOURCES;
      const requested = [];
      const seen = new Set();
      for (const raw of requestedRaw) {
        const id = String(raw || "").trim().toLowerCase();
        if (!id || seen.has(id)) continue;
        if (!SOURCE_MAP.has(id)) {
          throw new Error(`sources 包含不支持的平台：${id}`);
        }
        seen.add(id);
        requested.push(id);
      }
      if (requested.length === 0) {
        throw new Error("至少需要指定一个有效的热榜平台。");
      }

      const settled = await Promise.allSettled(requested.map((id) => fetchSourceHotList(id, perLimit)));
      const platforms = [];
      const failedSources = [];
      for (let i = 0; i < settled.length; i += 1) {
        const id = requested[i];
        const src = SOURCE_MAP.get(id);
        const r = settled[i];
        if (r.status === "fulfilled") {
          platforms.push(r.value);
        } else {
          failedSources.push({
            source: id,
            name: src ? src.name : id,
            ok: false,
            error: sanitizeText(r.reason instanceof Error ? r.reason.message : String(r.reason)),
          });
        }
      }

      return toolSuccess({
        generated_at: new Date().toISOString(),
        requested_count: requested.length,
        succeeded_count: platforms.length,
        failed_count: failedSources.length,
        platforms,
        failed_sources: failedSources,
        markdown: buildDigestMarkdown(platforms, failedSources),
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
    if (process.env.DONEBOT_MCP_VERIFY_ON_INIT === "1" && TRENDS_BASE_URL) {
      try {
        const parsed = new URL(TRENDS_BASE_URL);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          throw new Error("TRENDS_BASE_URL 仅支持 http:// 或 https:// 协议。");
        }
      } catch (err) {
        sendError(id, -32001, err instanceof Error ? err.message : String(err));
        return;
      }
    }
    const clientProtocol =
      params && typeof params.protocolVersion === "string" && params.protocolVersion.trim()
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
