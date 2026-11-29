#!/usr/bin/env node
// DoneBot Managed MCP Server: Group Bot Webhook Collection (WeCom / DingTalk / Feishu & Lark)
// Zero external dependencies; requires Node.js >= 20.
// Protocol: MCP JSON-RPC 2.0 over stdio (newline-delimited JSON).

import { createHmac } from "node:crypto";
import { createInterface } from "node:readline";

const SERVER_NAME = "donebot-im-webhook-mcp";
const SERVER_VERSION = "1.0.0";
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const REQUEST_TIMEOUT_MS = 15_000;

const WEBHOOK_URL_RAW = (process.env.IM_WEBHOOK_URL || "").trim();
const WEBHOOK_SECRET = (process.env.IM_WEBHOOK_SECRET || "").trim();
const BASE_URL_OVERRIDE = (process.env.IM_WEBHOOK_BASE_URL || "").trim().replace(/\/+$/, "");

const ALLOWED_HOST_PLATFORMS = {
  "qyapi.weixin.qq.com": "wecom",
  "oapi.dingtalk.com": "dingtalk",
  "open.feishu.cn": "feishu",
  "open.larksuite.com": "feishu",
};

function extractWebhookSecrets(rawUrl) {
  const out = [];
  if (!rawUrl) return out;
  out.push(rawUrl);
  try {
    const u = new URL(rawUrl);
    for (const k of ["key", "access_token", "token"]) {
      const v = (u.searchParams.get(k) || "").trim();
      if (v && v.length >= 4) out.push(v);
    }
    const hookMatch = u.pathname.match(/\/open-apis\/bot\/v2\/hook\/([A-Za-z0-9_-]{4,})/);
    if (hookMatch) out.push(hookMatch[1]);
  } catch {
    // ignore invalid URL during redaction setup
  }
  return out;
}

const REDACT_TOKENS = [...new Set([WEBHOOK_SECRET, ...extractWebhookSecrets(WEBHOOK_URL_RAW)].filter((s) => s && s.length >= 4))];

function sanitizeText(input) {
  let out = String(input ?? "");
  for (const secret of REDACT_TOKENS) {
    out = out.split(secret).join("[REDACTED]");
  }
  out = out.replace(/([?&](?:key|access_token|sign)=)[^&\s"']+/gi, "$1[REDACTED]");
  out = out.replace(/(\/open-apis\/bot\/v2\/hook\/)[A-Za-z0-9_-]+/gi, "$1[REDACTED]");
  out = out.replace(/("sign"|"secret")\s*:\s*"[^"]*"/gi, '$1:"[REDACTED]"');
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

function parseAndValidateWebhook() {
  if (!WEBHOOK_URL_RAW) {
    throw new Error("未配置 IM_WEBHOOK_URL，请粘贴企业微信、钉钉或飞书群机器人的 Webhook 地址。");
  }
  if (/[\r\n\s]/.test(WEBHOOK_URL_RAW)) {
    throw new Error("IM_WEBHOOK_URL 包含非法空白或换行符。");
  }
  if (WEBHOOK_SECRET && /[\r\n]/.test(WEBHOOK_SECRET)) {
    throw new Error("IM_WEBHOOK_SECRET 不能包含换行符。");
  }

  let parsed;
  try {
    parsed = new URL(WEBHOOK_URL_RAW);
  } catch {
    throw new Error("IM_WEBHOOK_URL 不是合法的 URL，请检查是否完整复制了群机器人 Webhook。");
  }

  if (parsed.username || parsed.password) {
    throw new Error("IM_WEBHOOK_URL 不允许包含内嵌账号密码。");
  }

  const host = parsed.hostname.toLowerCase();
  const platform = ALLOWED_HOST_PLATFORMS[host];

  if (!platform) {
    throw new Error(
      `Webhook 域名不在官方安全白名单内（仅允许 qyapi.weixin.qq.com、oapi.dingtalk.com、open.feishu.cn、open.larksuite.com），已拦截请求。`,
    );
  }
  if (parsed.protocol !== "https:") {
    throw new Error("群机器人 Webhook 地址必须使用 https:// 协议。");
  }

  if (platform === "wecom") {
    if (!parsed.pathname.startsWith("/cgi-bin/webhook/send")) {
      throw new Error("企业微信 Webhook 路径无效，应为 /cgi-bin/webhook/send?key=...");
    }
    const key = (parsed.searchParams.get("key") || "").trim();
    if (!key || key.length < 8) {
      throw new Error("企业微信 Webhook 缺少有效的 key 参数。");
    }
  } else if (platform === "dingtalk") {
    if (!parsed.pathname.startsWith("/robot/send")) {
      throw new Error("钉钉 Webhook 路径无效，应为 /robot/send?access_token=...");
    }
    const token = (parsed.searchParams.get("access_token") || "").trim();
    if (!token || token.length < 8) {
      throw new Error("钉钉 Webhook 缺少有效的 access_token 参数。");
    }
  } else if (platform === "feishu") {
    const match = parsed.pathname.match(/^\/open-apis\/bot\/v2\/hook\/([A-Za-z0-9_-]{8,128})$/);
    if (!match) {
      throw new Error("飞书/Lark Webhook 路径无效，应为 /open-apis/bot/v2/hook/<hook_id>。");
    }
  }

  let baseOverride = null;
  if (BASE_URL_OVERRIDE) {
    try {
      baseOverride = new URL(BASE_URL_OVERRIDE);
    } catch {
      throw new Error("IM_WEBHOOK_BASE_URL 不是合法的 URL。");
    }
    if (baseOverride.protocol !== "http:" && baseOverride.protocol !== "https:") {
      throw new Error("IM_WEBHOOK_BASE_URL 仅支持 http:// 或 https:// 协议。");
    }
  }

  return {
    platform,
    host,
    parsedUrl: parsed,
    baseOverride,
  };
}

function buildEffectiveUrl(parsedUrl, baseOverride, extraQuerySuffix = "") {
  const origin = baseOverride ? `${baseOverride.origin}${baseOverride.pathname.replace(/\/+$/, "")}` : parsedUrl.origin;
  const base = `${origin}${parsedUrl.pathname}${parsedUrl.search}`;
  if (!extraQuerySuffix) return base;
  return base.includes("?") ? `${base}&${extraQuerySuffix}` : `${base}?${extraQuerySuffix}`;
}

function computeDingtalkSign(timestampMs, secret) {
  const stringToSign = `${timestampMs}\n${secret}`;
  const digest = createHmac("sha256", secret).update(stringToSign, "utf8").digest("base64");
  return encodeURIComponent(digest);
}

function computeFeishuSign(timestampSec, secret) {
  // Feishu custom bot spec: HMAC-SHA256 with key = `${timestamp}\n${secret}` and empty message "".
  const key = `${timestampSec}\n${secret}`;
  return createHmac("sha256", key).update("", "utf8").digest("base64");
}

function normalizeMobiles(atMobiles) {
  if (!Array.isArray(atMobiles)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of atMobiles) {
    const s = String(raw || "").trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

async function postWebhook(url, payload, platformLabel) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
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
    return { status: res.status, ok: res.ok, body: parsed, rawText };
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new Error(`${platformLabel} Webhook 请求超时（>${REQUEST_TIMEOUT_MS / 1000}s），请检查网络连接。`);
    }
    throw new Error(`${platformLabel} Webhook 请求失败：${sanitizeText(err instanceof Error ? err.message : String(err))}`);
  } finally {
    clearTimeout(timer);
  }
}

async function sendGroupMessage({ kind, title, content, atMobiles, atAll }) {
  const cleanContent = String(content || "").trim();
  if (!cleanContent) throw new Error("content（消息内容）不能为空。");
  const cleanTitle = String(title || "").trim();
  if (kind === "markdown" && !cleanTitle) {
    throw new Error("Markdown 消息必须提供 title（标题）。");
  }

  const mobiles = normalizeMobiles(atMobiles);
  const mentionAll = Boolean(atAll);
  const cfg = parseAndValidateWebhook();

  if (cfg.platform === "wecom") {
    const url = buildEffectiveUrl(cfg.parsedUrl, cfg.baseOverride);
    let payload;
    if (kind === "text") {
      const textObj = { content: cleanContent };
      if (mobiles.length > 0 || mentionAll) {
        textObj.mentioned_mobile_list = mentionAll ? [...mobiles, "@all"] : mobiles;
      }
      payload = { msgtype: "text", text: textObj };
    } else {
      let mdContent = `### ${cleanTitle}\n${cleanContent}`;
      if (mobiles.length > 0) {
        mdContent += `\n\n> 提醒：${mobiles.map((m) => `@${m}`).join(" ")}`;
      }
      payload = { msgtype: "markdown", markdown: { content: mdContent } };
    }
    const res = await postWebhook(url, payload, "企业微信");
    const data = res.body && typeof res.body === "object" ? res.body : {};
    if (!res.ok || Number(data.errcode) !== 0) {
      const code = data.errcode ?? res.status;
      const msg = data.errmsg || res.rawText || "发送失败";
      throw new Error(`企业微信群机器人发送失败（errcode=${code}）：${sanitizeText(msg)}`);
    }
    return { ok: true, platform: "wecom", msg_type: kind, signed: false, message: data.errmsg || "ok" };
  }

  if (cfg.platform === "dingtalk") {
    let querySuffix = "";
    let signed = false;
    if (WEBHOOK_SECRET) {
      const ts = String(Date.now());
      const sign = computeDingtalkSign(ts, WEBHOOK_SECRET);
      querySuffix = `timestamp=${ts}&sign=${sign}`;
      signed = true;
    }
    const url = buildEffectiveUrl(cfg.parsedUrl, cfg.baseOverride, querySuffix);
    const atObj = {
      atMobiles: mobiles,
      isAtAll: mentionAll,
    };
    let payload;
    if (kind === "text") {
      payload = {
        msgtype: "text",
        text: { content: cleanContent },
        at: atObj,
      };
    } else {
      let mdText = cleanContent;
      if (mobiles.length > 0) {
        const missingMentions = mobiles.filter((m) => !mdText.includes(`@${m}`));
        if (missingMentions.length > 0) {
          mdText = `${mdText}\n\n${missingMentions.map((m) => `@${m}`).join(" ")}`;
        }
      }
      payload = {
        msgtype: "markdown",
        markdown: { title: cleanTitle, text: mdText },
        at: atObj,
      };
    }
    const res = await postWebhook(url, payload, "钉钉");
    const data = res.body && typeof res.body === "object" ? res.body : {};
    if (!res.ok || Number(data.errcode) !== 0) {
      const code = data.errcode ?? res.status;
      const msg = data.errmsg || res.rawText || "发送失败";
      throw new Error(`钉钉群机器人发送失败（errcode=${code}）：${sanitizeText(msg)}`);
    }
    return { ok: true, platform: "dingtalk", msg_type: kind, signed, message: data.errmsg || "ok" };
  }

  // Feishu / Lark
  const url = buildEffectiveUrl(cfg.parsedUrl, cfg.baseOverride);
  const signFields = {};
  let signed = false;
  if (WEBHOOK_SECRET) {
    const tsSec = String(Math.floor(Date.now() / 1000));
    signFields.timestamp = tsSec;
    signFields.sign = computeFeishuSign(tsSec, WEBHOOK_SECRET);
    signed = true;
  }

  let payload;
  if (kind === "text") {
    let text = cleanContent;
    if (mentionAll) {
      text = `<at user_id="all">所有人</at> ${text}`;
    }
    if (mobiles.length > 0) {
      text = `${text}\n${mobiles.map((m) => `@${m}`).join(" ")}`;
    }
    payload = {
      ...signFields,
      msg_type: "text",
      content: { text },
    };
  } else {
    let cardMd = cleanContent;
    if (mentionAll) {
      cardMd = `<at id="all"></at>\n${cardMd}`;
    }
    if (mobiles.length > 0) {
      cardMd = `${cardMd}\n\n${mobiles.map((m) => `@${m}`).join(" ")}`;
    }
    payload = {
      ...signFields,
      msg_type: "interactive",
      card: {
        config: { wide_screen_mode: true },
        header: {
          title: { tag: "plain_text", content: cleanTitle },
          template: "blue",
        },
        elements: [
          {
            tag: "markdown",
            content: cardMd,
          },
        ],
      },
    };
  }

  const res = await postWebhook(url, payload, "飞书");
  const data = res.body && typeof res.body === "object" ? res.body : {};
  const feishuOk =
    data.code === 0 ||
    data.StatusCode === 0 ||
    (data.code === undefined && data.StatusCode === undefined && res.ok);
  if (!res.ok || !feishuOk) {
    const code = data.code ?? data.StatusCode ?? res.status;
    const msg = data.msg || data.StatusMessage || res.rawText || "发送失败";
    throw new Error(`飞书群机器人发送失败（code=${code}）：${sanitizeText(msg)}`);
  }
  return {
    ok: true,
    platform: "feishu",
    msg_type: kind === "markdown" ? "interactive" : "text",
    signed,
    message: data.msg || data.StatusMessage || "success",
  };
}

const TOOLS = [
  {
    name: "webhook_send_text",
    description: "向企业微信、钉钉或飞书群机器人发送纯文本消息，支持可选 @手机号 或 @所有人（L1 写入）。",
    inputSchema: {
      type: "object",
      required: ["content"],
      properties: {
        content: { type: "string", description: "要发送到群里的文本内容" },
        at_mobiles: {
          type: "array",
          items: { type: "string" },
          description: "可选：需要 @提醒 的成员手机号列表",
        },
        at_all: { type: "boolean", description: "可选：是否 @所有人，默认 false" },
      },
    },
  },
  {
    name: "webhook_send_markdown",
    description: "向企业微信、钉钉或飞书群机器人发送带标题的 Markdown 富文本 / 飞书卡片消息，支持可选 @手机号（L1 写入）。",
    inputSchema: {
      type: "object",
      required: ["title", "content"],
      properties: {
        title: { type: "string", description: "消息或卡片标题" },
        content: { type: "string", description: "Markdown 正文内容" },
        at_mobiles: {
          type: "array",
          items: { type: "string" },
          description: "可选：需要 @提醒 的成员手机号列表",
        },
        at_all: { type: "boolean", description: "可选：是否 @所有人，默认 false" },
      },
    },
  },
];

async function handleToolCall(name, args = {}) {
  switch (name) {
    case "webhook_send_text":
      return toolSuccess(
        await sendGroupMessage({
          kind: "text",
          content: args.content,
          atMobiles: args.at_mobiles,
          atAll: args.at_all,
        }),
      );

    case "webhook_send_markdown":
      return toolSuccess(
        await sendGroupMessage({
          kind: "markdown",
          title: args.title,
          content: args.content,
          atMobiles: args.at_mobiles,
          atAll: args.at_all,
        }),
      );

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
        // Strict local URL whitelist & parameter check ONLY; never send spam messages to real group chats.
        parseAndValidateWebhook();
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
