#!/usr/bin/env node
// DoneBot Managed MCP Server: Personal WeChat Push (ServerChan Turbo / ServerChan3 / PushPlus)
// Zero external dependencies; requires Node.js >= 20.
// Protocol: MCP JSON-RPC 2.0 over stdio (newline-delimited JSON).

import { createInterface } from "node:readline";

const SERVER_NAME = "donebot-wechat-push-mcp";
const SERVER_VERSION = "1.0.0";
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const REQUEST_TIMEOUT_MS = 15_000;

const PUSH_KEY = (process.env.WECHAT_PUSH_KEY || "").trim();
const PUSH_PROVIDER_RAW = (process.env.WECHAT_PUSH_PROVIDER || "auto").trim().toLowerCase();
const GENERIC_BASE_URL = (process.env.WECHAT_PUSH_BASE_URL || "").trim().replace(/\/+$/, "");
const SERVERCHAN_BASE_URL = (process.env.SERVERCHAN_BASE_URL || GENERIC_BASE_URL).trim().replace(/\/+$/, "");
const PUSHPLUS_BASE_URL = (process.env.PUSHPLUS_BASE_URL || GENERIC_BASE_URL).trim().replace(/\/+$/, "");

const VALID_PROVIDERS = new Set(["", "auto", "serverchan", "pushplus"]);
const SCTP_KEY_RE = /^sctp(\d+)t[A-Za-z0-9_-]{6,128}$/i;
const SCT_TURBO_KEY_RE = /^SCT[A-Za-z0-9_-]{8,128}$/;
const PUSHPLUS_KEY_RE = /^[A-Za-z0-9_-]{16,64}$/;

function sanitizeText(input) {
  let out = String(input ?? "");
  if (PUSH_KEY && PUSH_KEY.length >= 4) {
    out = out.split(PUSH_KEY).join("[REDACTED]");
    const encoded = encodeURIComponent(PUSH_KEY);
    if (encoded !== PUSH_KEY) {
      out = out.split(encoded).join("[REDACTED]");
    }
  }
  out = out.replace(/sctp\d+t[A-Za-z0-9_-]+/gi, "[REDACTED]");
  out = out.replace(/\bSCT[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]");
  out = out.replace(/("token"|"sendkey"|"send_key"|"key")\s*:\s*"[^"]*"/gi, '$1:"[REDACTED]"');
  out = out.replace(/([?&](?:token|sendkey|key)=)[^&\s]+/gi, "$1[REDACTED]");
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

function validateBaseUrlOverride(raw, envName) {
  if (!raw) return "";
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${envName} 不是合法的 URL 地址。`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${envName} 仅支持 http:// 或 https:// 协议。`);
  }
  return raw;
}

function resolvePushConfig() {
  if (!VALID_PROVIDERS.has(PUSH_PROVIDER_RAW)) {
    throw new Error(
      `WECHAT_PUSH_PROVIDER 配置无效（仅支持 auto、serverchan 或 pushplus），当前值无效。`,
    );
  }
  if (!PUSH_KEY) {
    throw new Error("未配置 WECHAT_PUSH_KEY，请先填写 Server酱 SendKey 或 PushPlus Token。");
  }
  if (/[\s/?#@:\\]/.test(PUSH_KEY)) {
    throw new Error("WECHAT_PUSH_KEY 格式无效，不能包含空格、斜杠或 URL 特殊字符。");
  }

  validateBaseUrlOverride(SERVERCHAN_BASE_URL, "SERVERCHAN_BASE_URL");
  validateBaseUrlOverride(PUSHPLUS_BASE_URL, "PUSHPLUS_BASE_URL");

  const sctpMatch = PUSH_KEY.match(SCTP_KEY_RE);
  const isSctTurbo = !sctpMatch && SCT_TURBO_KEY_RE.test(PUSH_KEY);
  const looksLikeServerChanPrefix = /^sctp/i.test(PUSH_KEY) || /^SCT/.test(PUSH_KEY);

  let mode;
  if (PUSH_PROVIDER_RAW === "serverchan") {
    if (sctpMatch) {
      mode = "serverchan3";
    } else if (isSctTurbo) {
      mode = "serverchan_turbo";
    } else {
      throw new Error(
        "Server酱 SendKey 格式不正确：Turbo 版应以 SCT 开头（如 SCT12345Txxxx），Server酱³ 应以 sctp<UID>t 开头（如 sctp1234tXXXX）。",
      );
    }
  } else if (PUSH_PROVIDER_RAW === "pushplus") {
    if (!PUSHPLUS_KEY_RE.test(PUSH_KEY)) {
      throw new Error("PushPlus Token 格式不正确：应为 16-64 位字母数字组合（通常为 32 位十六进制字符串）。");
    }
    mode = "pushplus";
  } else {
    // auto-detect
    if (sctpMatch) {
      mode = "serverchan3";
    } else if (isSctTurbo) {
      mode = "serverchan_turbo";
    } else if (looksLikeServerChanPrefix) {
      throw new Error(
        "检测到 Server酱前缀，但 SendKey 格式不完整：Turbo 版应以 SCT 开头且长度至少 11 位，Server酱³ 应形如 sctp<数字UID>t<密钥>。",
      );
    } else if (PUSHPLUS_KEY_RE.test(PUSH_KEY)) {
      mode = "pushplus";
    } else {
      throw new Error(
        "WECHAT_PUSH_KEY 格式校验未通过：请填写完整的 Server酱 SendKey（SCT.../sctp...）或 32 位 PushPlus Token。",
      );
    }
  }

  if (mode === "serverchan3") {
    const uid = sctpMatch[1];
    const encodedKey = encodeURIComponent(PUSH_KEY);
    const base = SERVERCHAN_BASE_URL || `https://${uid}.push.ft07.com`;
    return {
      provider: "serverchan3",
      uid,
      endpoint: `${base}/send/${encodedKey}.send`,
      displayEndpoint: `${base}/send/[REDACTED].send`,
    };
  }
  if (mode === "serverchan_turbo") {
    const encodedKey = encodeURIComponent(PUSH_KEY);
    const base = SERVERCHAN_BASE_URL || "https://sctapi.ftqq.com";
    return {
      provider: "serverchan_turbo",
      uid: "",
      endpoint: `${base}/${encodedKey}.send`,
      displayEndpoint: `${base}/[REDACTED].send`,
    };
  }
  const base = PUSHPLUS_BASE_URL || "https://www.pushplus.plus";
  return {
    provider: "pushplus",
    uid: "",
    endpoint: `${base}/send`,
    displayEndpoint: `${base}/send`,
  };
}

async function postJsonWithTimeout(url, bodyObj, label) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        Accept: "application/json",
      },
      body: JSON.stringify(bodyObj),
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
      throw new Error(`${label}请求超时（>${REQUEST_TIMEOUT_MS / 1000}s），请稍后重试。`);
    }
    throw new Error(`${label}网络请求失败：${sanitizeText(err instanceof Error ? err.message : String(err))}`);
  } finally {
    clearTimeout(timer);
  }
}

async function dispatchWechatPush({ title, content, short, tags, template, channel, topic }) {
  const cleanTitle = String(title || "").trim();
  const cleanContent = String(content || "").trim();
  if (!cleanTitle) throw new Error("title（消息标题）不能为空。");
  if (!cleanContent) throw new Error("content（消息正文）不能为空。");

  const cfg = resolvePushConfig();

  if (cfg.provider === "serverchan_turbo" || cfg.provider === "serverchan3") {
    const label = cfg.provider === "serverchan3" ? "Server酱³" : "Server酱 Turbo";
    const payload = {
      title: cleanTitle.slice(0, 128),
      desp: cleanContent,
    };
    if (short && String(short).trim()) {
      payload.short = String(short).trim().slice(0, 64);
    }
    if (cfg.provider === "serverchan3" && tags && String(tags).trim()) {
      payload.tags = String(tags).trim().slice(0, 128);
    }
    const res = await postJsonWithTimeout(cfg.endpoint, payload, label);
    const data = res.body && typeof res.body === "object" ? res.body : {};
    const okCode = data.code === 0 || data.errno === 0;
    if (!res.ok || !okCode) {
      const code = data.code ?? data.errno ?? res.status;
      const msg = data.message || data.info || data.errmsg || res.rawText || "推送失败";
      throw new Error(`${label}推送失败（code=${code}）：${sanitizeText(msg)}`);
    }
    return {
      ok: true,
      provider: cfg.provider,
      uid: cfg.uid || undefined,
      endpoint: cfg.displayEndpoint,
      pushid: data.data?.pushid || data.data?.id || undefined,
      message: data.message || "发送成功",
    };
  }

  // PushPlus
  const validTemplates = new Set(["markdown", "html", "txt", "json"]);
  const tpl = String(template || "markdown").trim().toLowerCase();
  if (!validTemplates.has(tpl)) {
    throw new Error("PushPlus template 仅支持 markdown、html、txt 或 json。");
  }
  const payload = {
    token: PUSH_KEY,
    title: cleanTitle.slice(0, 128),
    content: cleanContent,
    template: tpl,
    channel: String(channel || "wechat").trim() || "wechat",
  };
  if (topic && String(topic).trim()) {
    payload.topic = String(topic).trim();
  }
  const res = await postJsonWithTimeout(cfg.endpoint, payload, "PushPlus");
  const data = res.body && typeof res.body === "object" ? res.body : {};
  if (!res.ok || Number(data.code) !== 200) {
    const code = data.code ?? res.status;
    const msg = data.msg || data.message || res.rawText || "推送失败";
    throw new Error(`PushPlus 推送失败（code=${code}）：${sanitizeText(msg)}`);
  }
  return {
    ok: true,
    provider: "pushplus",
    endpoint: cfg.displayEndpoint,
    receipt: data.data || undefined,
    message: data.msg || "发送成功",
  };
}

function formatBriefingMarkdown({ title, summary, items, footer }) {
  const lines = [];
  if (summary && String(summary).trim()) {
    lines.push(`> ${String(summary).trim().replace(/\r?\n/g, "\n> ")}`);
    lines.push("");
  }

  const levelBadges = {
    high: "🔴 ",
    warn: "🟡 ",
    warning: "🟡 ",
    info: "🟢 ",
    ok: "🟢 ",
  };

  for (let i = 0; i < items.length; i += 1) {
    const raw = items[i];
    if (typeof raw === "string") {
      const text = raw.trim();
      if (text) lines.push(`${i + 1}. ${text}`);
      continue;
    }
    if (!raw || typeof raw !== "object") continue;
    const heading = String(raw.heading || raw.title || "").trim();
    const detail = String(raw.detail || raw.summary || "").trim();
    const link = String(raw.link || raw.url || "").trim();
    const levelKey = String(raw.level || "").trim().toLowerCase();
    const badge = levelBadges[levelKey] || "";

    if (!heading && !detail) continue;
    let headline = heading ? `**${heading}**` : "";
    if (link && /^https?:\/\//i.test(link)) {
      headline = headline ? `[${heading}](${link})` : link;
    }
    lines.push(`${i + 1}. ${badge}${headline || detail}`);
    if (heading && detail) {
      lines.push(`   ${detail}`);
    }
  }

  if (footer && String(footer).trim()) {
    lines.push("");
    lines.push("---");
    lines.push(String(footer).trim());
  }

  const content = lines.join("\n").trim();
  if (!content) {
    throw new Error("items 至少需要包含一条有效的要点内容。");
  }
  return {
    title: String(title || "").trim(),
    content,
  };
}

const TOOLS = [
  {
    name: "wechat_send_message",
    description: "发送标题与 Markdown 正文到个人微信（自动识别 Server酱 Turbo / Server酱³ / PushPlus，L1 写入）。",
    inputSchema: {
      type: "object",
      required: ["title", "content"],
      properties: {
        title: { type: "string", description: "微信推送标题（建议 32 字以内，最长 128 字）" },
        content: { type: "string", description: "消息正文，支持 Markdown 格式" },
        short: { type: "string", description: "可选：消息卡片简短描述（Server酱使用）" },
        tags: { type: "string", description: "可选：标签，多个用 | 分隔，如 监控|告警（Server酱³ 使用）" },
        template: {
          type: "string",
          enum: ["markdown", "html", "txt", "json"],
          description: "可选：PushPlus 渲染模板，默认 markdown",
        },
        channel: { type: "string", description: "可选：PushPlus 推送渠道，默认 wechat" },
        topic: { type: "string", description: "可选：PushPlus 群组编码（不填仅发给自己）" },
      },
    },
  },
  {
    name: "wechat_send_briefing",
    description: "将要点列表自动排版为结构化 Markdown 早报、日报或监控摘要并推送到个人微信（L1 写入）。",
    inputSchema: {
      type: "object",
      required: ["title", "items"],
      properties: {
        title: { type: "string", description: "简报标题（如 每日 AI 热点早报 / 服务监控摘要）" },
        summary: { type: "string", description: "可选：顶部一句话核心结论或导语" },
        items: {
          type: "array",
          minItems: 1,
          description: "要点列表，每项可为字符串或对象 { heading, detail?, link?, level?: 'info'|'warn'|'high' }",
          items: {
            oneOf: [
              { type: "string" },
              {
                type: "object",
                properties: {
                  heading: { type: "string", description: "要点标题" },
                  detail: { type: "string", description: "要点补充说明（可选）" },
                  link: { type: "string", description: "相关链接（仅支持 http/https，可选）" },
                  level: { type: "string", enum: ["info", "ok", "warn", "warning", "high"], description: "严重等级标签（可选）" },
                },
              },
            ],
          },
        },
        footer: { type: "string", description: "可选：底部落款或提示信息" },
        tags: { type: "string", description: "可选：Server酱³ 标签（多个用 | 分隔）" },
        topic: { type: "string", description: "可选：PushPlus 群组编码" },
      },
    },
  },
];

async function handleToolCall(name, args = {}) {
  switch (name) {
    case "wechat_send_message": {
      const res = await dispatchWechatPush({
        title: args.title,
        content: args.content,
        short: args.short,
        tags: args.tags,
        template: args.template,
        channel: args.channel,
        topic: args.topic,
      });
      return toolSuccess(res);
    }

    case "wechat_send_briefing": {
      if (!Array.isArray(args.items) || args.items.length === 0) {
        throw new Error("items 必须为非空数组。");
      }
      const formatted = formatBriefingMarkdown({
        title: args.title,
        summary: args.summary,
        items: args.items,
        footer: args.footer,
      });
      const res = await dispatchWechatPush({
        title: formatted.title,
        content: formatted.content,
        short: args.summary ? String(args.summary).trim().slice(0, 64) : undefined,
        tags: args.tags,
        template: "markdown",
        topic: args.topic,
      });
      return toolSuccess({
        ...res,
        item_count: args.items.length,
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
        // Strict local key format validation ONLY; never send a live spam push during init probe.
        resolvePushConfig();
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
