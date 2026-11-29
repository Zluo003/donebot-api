#!/usr/bin/env node
// DoneBot Managed MCP Server: TikHub Social Media Data (Douyin / TikTok / Xiaohongshu / Bilibili)
// Zero external dependencies; requires Node.js >= 20.
// Protocol: MCP JSON-RPC 2.0 over stdio (newline-delimited JSON).

import { createInterface } from "node:readline";

const SERVER_NAME = "donebot-tikhub-social-mcp";
const SERVER_VERSION = "1.0.0";
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const REQUEST_TIMEOUT_MS = 25_000;

const API_KEY = (process.env.TIKHUB_API_KEY || "").trim();
const BASE_URL = ((process.env.TIKHUB_BASE_URL || "https://api.tikhub.io").trim() || "https://api.tikhub.io").replace(/\/+$/, "");

function sanitizeText(input) {
  let out = String(input ?? "");
  if (API_KEY && API_KEY.length >= 4) {
    out = out.split(API_KEY).join("[REDACTED]");
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, "Bearer [REDACTED]");
  out = out.replace(/("api_key"|"apiKey"|"token"|"authorization")\s*:\s*"[^"]*"/gi, '$1:"[REDACTED]"');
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

class TikHubApiError extends Error {
  constructor(message, { status = 0, code = 0 } = {}) {
    super(message);
    this.name = "TikHubApiError";
    this.status = status;
    this.code = code;
  }
}

function validateConfig() {
  if (!API_KEY) {
    throw new Error("未配置 TIKHUB_API_KEY，请前往 user.tikhub.io 创建 API Key 并填入配置。");
  }
  if (/[\s\r\n]/.test(API_KEY)) {
    throw new Error("TIKHUB_API_KEY 不能包含空格或换行符。");
  }
  let parsed;
  try {
    parsed = new URL(BASE_URL);
  } catch {
    throw new Error("TIKHUB_BASE_URL 不是合法的 URL 地址。");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("TIKHUB_BASE_URL 仅支持 http:// 或 https:// 协议。");
  }
}

function validateApiPath(rawPath) {
  const trimmed = String(rawPath || "").trim();
  if (!trimmed) throw new Error("path 不能为空。");
  if (trimmed.includes("://") || trimmed.includes("..") || trimmed.includes("@") || /[\s\r\n]/.test(trimmed)) {
    throw new Error("path 包含非法字符，已拒绝请求。");
  }
  const [pathname, rawQuery = ""] = trimmed.split("?");
  if (!pathname.startsWith("/api/v1/")) {
    throw new Error("TikHub 接口路径必须以 /api/v1/ 开头。");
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

async function callTikHubGet(path, query) {
  validateConfig();
  const { pathname, rawQuery } = validateApiPath(path);
  const url = `${BASE_URL}${pathname}${buildQuery(rawQuery, query)}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${API_KEY}`,
        Accept: "application/json",
      },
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
    const bizCode = data.code !== undefined && data.code !== null ? Number(data.code) : NaN;

    if (res.status === 401 || res.status === 403 || bizCode === 401 || bizCode === 403) {
      const detail = data.detail || data.message || data.msg || rawText || "API Key 无效或权限不足";
      throw new TikHubApiError(
        `TikHub 鉴权失败（HTTP ${res.status}）：${sanitizeText(typeof detail === "string" ? detail : JSON.stringify(detail))}。请核对 TIKHUB_API_KEY、Scope 权限与账户余额。`,
        { status: res.status, code: Number.isFinite(bizCode) ? bizCode : res.status },
      );
    }
    if (res.status === 402 || bizCode === 402) {
      throw new TikHubApiError("TikHub 账户余额不足（402），请前往 user.tikhub.io 充值后重试。", {
        status: 402,
        code: 402,
      });
    }
    if (res.status === 429 || bizCode === 429) {
      throw new TikHubApiError("TikHub 接口触发限流（429），请稍后重试。", { status: 429, code: 429 });
    }
    if (!res.ok || (Number.isFinite(bizCode) && bizCode !== 200 && bizCode !== 0)) {
      const codeLabel = Number.isFinite(bizCode) ? `code=${bizCode}` : `http=${res.status}`;
      const detail = data.detail || data.message || data.msg || rawText || "TikHub 接口调用失败";
      throw new TikHubApiError(
        `TikHub 返回错误（${codeLabel}）：${sanitizeText(typeof detail === "string" ? detail : JSON.stringify(detail))}`,
        { status: res.status, code: Number.isFinite(bizCode) ? bizCode : res.status },
      );
    }
    return data;
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new Error(`TikHub 接口请求超时（>${REQUEST_TIMEOUT_MS / 1000}s），国内网络可尝试将 TIKHUB_BASE_URL 设为 https://api.tikhub.dev。`);
    }
    throw err instanceof Error ? err : new Error(String(err));
  } finally {
    clearTimeout(timer);
  }
}

function extractAwemeId(input) {
  const s = String(input || "").trim();
  if (!s) return "";
  if (/^\d{15,22}$/.test(s)) return s;
  const patterns = [
    /\/(?:video|note|slides)\/(\d{15,22})/,
    /[?&](?:modal_id|aweme_id|item_id)=(\d{15,22})/,
  ];
  for (const re of patterns) {
    const m = s.match(re);
    if (m) return m[1];
  }
  return "";
}

function extractHttpUrl(input) {
  const s = String(input || "").trim();
  const m = s.match(/https?:\/\/[^\s"'<>]+/i);
  return m ? m[0] : "";
}

function extractBvid(input) {
  const s = String(input || "").trim();
  if (!s) return "";
  const m = s.match(/\b(BV[0-9A-Za-z]{8,14})\b/);
  return m ? m[1] : "";
}

function extractXhsNoteId(input) {
  const s = String(input || "").trim();
  if (!s) return "";
  if (/^[0-9a-fA-F]{24}$/.test(s)) return s;
  const m = s.match(/\/(?:explore|discovery\/item|notes)\/([0-9a-fA-F]{24})/);
  return m ? m[1] : "";
}

function clampInt(val, fallback, min, max) {
  if (val === undefined || val === null) return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

async function verifyOnInit() {
  const info = await callTikHubGet("/api/v1/tikhub/user/get_user_info");
  if (info?.user_data?.account_disabled === true) {
    throw new Error("TikHub 账号处于禁用状态，请登录 user.tikhub.io 检查账号状态。");
  }
  return info;
}

const TOOLS = [
  {
    name: "tikhub_user_info",
    description: "查询 TikHub 账户余额、免费额度与 API Key 权限状态（L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "tikhub_douyin_video",
    description: "解析抖音单个视频的详情、文案、作者与点赞/评论/分享统计，支持视频 ID 或分享链接（L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        aweme_id: { type: "string", description: "抖音视频数字 ID（如 7350810998023949599）" },
        share_url: { type: "string", description: "抖音分享链接或包含链接的分享口令（与 aweme_id 二选一）" },
      },
    },
  },
  {
    name: "tikhub_douyin_comments",
    description: "获取指定抖音视频的评论区列表、评论者与点赞数（L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["aweme_id"],
      properties: {
        aweme_id: { type: "string", description: "抖音视频数字 ID 或含视频 ID 的完整链接" },
        cursor: { type: "integer", description: "分页游标，首页为 0", minimum: 0 },
        count: { type: "integer", description: "每页评论数（1-50，默认 20）", minimum: 1, maximum: 50 },
      },
    },
  },
  {
    name: "tikhub_tiktok_video",
    description: "解析海外 TikTok 单个视频的详情、文案、创作者与播放互动数据（L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        aweme_id: { type: "string", description: "TikTok 视频数字 ID" },
        share_url: { type: "string", description: "TikTok 视频链接或短链（与 aweme_id 二选一）" },
      },
    },
  },
  {
    name: "tikhub_xhs_note",
    description: "解析小红书图文或视频笔记详情、正文标签与点赞收藏统计（L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        note_id: { type: "string", description: "小红书 24 位笔记 ID 或含笔记 ID 的链接" },
        share_text: { type: "string", description: "小红书分享链接或口令（与 note_id 二选一）" },
        note_type: {
          type: "string",
          enum: ["auto", "image", "video"],
          description: "笔记类型：auto（默认自动识别图文/视频）、image 或 video",
        },
        xsec_token: { type: "string", description: "可选：小红书网页版链接中的 xsec_token 参数" },
      },
    },
  },
  {
    name: "tikhub_bilibili_video",
    description: "解析 B 站视频详情、播放/投币/收藏/弹幕统计与 UP 主信息（L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["bv_id"],
      properties: {
        bv_id: { type: "string", description: "B 站 BV 号（如 BV1xx411c7XD）或完整 B 站视频链接" },
      },
    },
  },
  {
    name: "tikhub_call_api",
    description: "通用只读 GET 调用 TikHub 其他 /api/v1/* 开放接口，自动携带 Bearer Token（L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: {
        path: { type: "string", description: "以 /api/v1/ 开头的 TikHub 接口路径" },
        query: { type: "object", description: "URL 查询参数键值对（可选）" },
      },
    },
  },
];

async function handleToolCall(name, args = {}) {
  switch (name) {
    case "tikhub_user_info": {
      const data = await callTikHubGet("/api/v1/tikhub/user/get_user_info");
      return toolSuccess(data);
    }

    case "tikhub_douyin_video": {
      const awemeId = extractAwemeId(args.aweme_id || args.share_url);
      if (awemeId) {
        const data = await callTikHubGet("/api/v1/douyin/app/v3/fetch_one_video", { aweme_id: awemeId });
        return toolSuccess(data.data !== undefined ? data.data : data);
      }
      const shareUrl = extractHttpUrl(args.share_url);
      if (shareUrl) {
        const data = await callTikHubGet("/api/v1/hybrid/video_data", { url: shareUrl, minimal: "false" });
        return toolSuccess(data.data !== undefined ? data.data : data);
      }
      throw new Error("请提供有效的抖音视频 aweme_id 或 share_url。");
    }

    case "tikhub_douyin_comments": {
      const awemeId = extractAwemeId(args.aweme_id);
      if (!awemeId) {
        throw new Error("请提供有效的抖音视频数字 aweme_id（或包含 /video/<id> 的完整链接）。");
      }
      const cursor = clampInt(args.cursor, 0, 0, 100_000);
      const count = clampInt(args.count, 20, 1, 50);
      const data = await callTikHubGet("/api/v1/douyin/app/v3/fetch_video_comments", {
        aweme_id: awemeId,
        cursor,
        count,
      });
      return toolSuccess(data.data !== undefined ? data.data : data);
    }

    case "tikhub_tiktok_video": {
      const awemeId = extractAwemeId(args.aweme_id || args.share_url);
      if (awemeId) {
        const data = await callTikHubGet("/api/v1/tiktok/app/v3/fetch_one_video", { aweme_id: awemeId });
        return toolSuccess(data.data !== undefined ? data.data : data);
      }
      const shareUrl = extractHttpUrl(args.share_url);
      if (shareUrl) {
        const data = await callTikHubGet("/api/v1/hybrid/video_data", { url: shareUrl, minimal: "false" });
        return toolSuccess(data.data !== undefined ? data.data : data);
      }
      throw new Error("请提供有效的 TikTok 视频 aweme_id 或 share_url。");
    }

    case "tikhub_xhs_note": {
      const noteId = extractXhsNoteId(args.note_id || args.share_text);
      const shareText = String(args.share_text || "").trim();
      const xsecToken = String(args.xsec_token || "").trim();
      const noteType = String(args.note_type || "auto").trim().toLowerCase();

      if (!noteId && !shareText) {
        throw new Error("请提供小红书 note_id 或 share_text（分享链接/口令）。");
      }

      if (xsecToken && noteId && noteType === "auto") {
        const data = await callTikHubGet("/api/v1/xiaohongshu/web_v3/fetch_note_detail", {
          note_id: noteId,
          xsec_token: xsecToken,
        });
        return toolSuccess(data.data !== undefined ? data.data : data);
      }

      const query = noteId ? { note_id: noteId } : { share_text: shareText };
      if (noteType === "video") {
        const data = await callTikHubGet("/api/v1/xiaohongshu/app_v2/get_video_note_detail", query);
        return toolSuccess(data.data !== undefined ? data.data : data);
      }
      if (noteType === "image") {
        const data = await callTikHubGet("/api/v1/xiaohongshu/app_v2/get_image_note_detail", query);
        return toolSuccess(data.data !== undefined ? data.data : data);
      }

      // Auto mode: try image note detail first, fall back to video note detail on 400/404 or empty data.
      try {
        const imgData = await callTikHubGet("/api/v1/xiaohongshu/app_v2/get_image_note_detail", query);
        const payload = imgData.data !== undefined ? imgData.data : imgData;
        if (payload && typeof payload === "object" && Object.keys(payload).length > 0) {
          return toolSuccess(payload);
        }
      } catch (err) {
        if (err instanceof TikHubApiError && (err.status === 401 || err.status === 402 || err.status === 403 || err.status === 429)) {
          throw err;
        }
      }
      const vidData = await callTikHubGet("/api/v1/xiaohongshu/app_v2/get_video_note_detail", query);
      return toolSuccess(vidData.data !== undefined ? vidData.data : vidData);
    }

    case "tikhub_bilibili_video": {
      const bvid = extractBvid(args.bv_id);
      if (!bvid) {
        throw new Error("请提供有效的 B 站 BV 号（如 BV1xx411c7XD）或完整 B 站视频链接。");
      }
      const data = await callTikHubGet("/api/v1/bilibili/web/fetch_one_video", { bv_id: bvid });
      return toolSuccess(data.data !== undefined ? data.data : data);
    }

    case "tikhub_call_api": {
      const data = await callTikHubGet(args.path, args.query);
      return toolSuccess(data.data !== undefined ? data.data : data);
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
