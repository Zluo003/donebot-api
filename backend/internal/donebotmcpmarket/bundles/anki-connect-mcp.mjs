#!/usr/bin/env node
// DoneBot Managed MCP Server: AnkiConnect v6 Local Bridge
// Zero external dependencies; requires Node.js >= 20.
// Protocol: MCP JSON-RPC 2.0 over stdio (newline-delimited JSON).

import { createInterface } from "node:readline";

const SERVER_NAME = "donebot-anki-connect-mcp";
const SERVER_VERSION = "1.0.0";
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const REQUEST_TIMEOUT_MS = 15_000;
const ANKI_CONNECT_VERSION = 6;

const RAW_URL = (process.env.ANKI_CONNECT_URL || "http://127.0.0.1:8765").trim() || "http://127.0.0.1:8765";
const ANKI_CONNECT_URL = RAW_URL.replace(/\/+$/, "");
const ANKI_API_KEY = (process.env.ANKI_API_KEY || "").trim();

const CONNECT_HELP_HINT =
  "请先打开桌面版 Anki，并在 Anki 中安装 AnkiConnect 插件（插件代码：2055492159），安装后重启 Anki 再试。";

function sanitizeText(input) {
  let out = String(input ?? "");
  if (ANKI_API_KEY && ANKI_API_KEY.length >= 4) {
    out = out.split(ANKI_API_KEY).join("[REDACTED]");
  }
  out = out.replace(/("key"\s*:\s*")[^"]*(")/gi, "$1[REDACTED]$2");
  out = out.replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, "Bearer [REDACTED]");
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

function validateAnkiConnectUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`ANKI_CONNECT_URL 格式无效：${sanitizeText(url)}，示例：http://127.0.0.1:8765`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("ANKI_CONNECT_URL 仅支持 http:// 或 https:// 协议。");
  }
  return parsed.toString();
}

async function callAnkiConnect(action, params) {
  const targetUrl = validateAnkiConnectUrl(ANKI_CONNECT_URL);
  const payload = {
    action,
    version: ANKI_CONNECT_VERSION,
  };
  if (ANKI_API_KEY) {
    payload.key = ANKI_API_KEY;
  }
  if (params !== undefined) {
    payload.params = params;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(targetUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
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
        throw new Error(`AnkiConnect 返回了非 JSON 响应（HTTP ${res.status}）。${CONNECT_HELP_HINT}`);
      }
    }
    if (!res.ok) {
      const detail = parsed && typeof parsed === "object" && parsed.error ? parsed.error : rawText;
      throw new Error(`AnkiConnect 请求失败（HTTP ${res.status}）：${sanitizeText(detail || "未知错误")}`);
    }
    if (!parsed || typeof parsed !== "object" || !("result" in parsed) || !("error" in parsed)) {
      throw new Error(`AnkiConnect 响应格式不符合 v6 协议。${CONNECT_HELP_HINT}`);
    }
    if (parsed.error !== null && parsed.error !== undefined && parsed.error !== "") {
      const errText = sanitizeText(String(parsed.error));
      if (/api\s*key/i.test(errText)) {
        throw new Error(`AnkiConnect API Key 校验失败：${errText}。请检查 ANKI_API_KEY 是否与插件配置一致。`);
      }
      throw new Error(`AnkiConnect 返回错误（action=${action}）：${errText}`);
    }
    return parsed.result;
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new Error(`连接本地 AnkiConnect 超时（>${REQUEST_TIMEOUT_MS / 1000}s，地址：${ANKI_CONNECT_URL}）。${CONNECT_HELP_HINT}`);
    }
    const msg = err instanceof Error ? err.message : String(err);
    if (
      msg.includes("AnkiConnect") ||
      msg.includes("ANKI_CONNECT_URL")
    ) {
      throw err instanceof Error ? err : new Error(msg);
    }
    throw new Error(`无法连接到本地 AnkiConnect（${ANKI_CONNECT_URL}）：${sanitizeText(msg)}。${CONNECT_HELP_HINT}`);
  } finally {
    clearTimeout(timer);
  }
}

async function verifyAnkiOnInit() {
  const version = await callAnkiConnect("version");
  if (typeof version !== "number" || !Number.isFinite(version) || version < 6) {
    throw new Error(`本地 AnkiConnect 版本不兼容（返回：${sanitizeText(String(version))}），需要 v6 及以上版本。${CONNECT_HELP_HINT}`);
  }
  return version;
}

function normalizeTags(tags) {
  if (!Array.isArray(tags)) return [];
  const seen = new Set();
  const out = [];
  for (const t of tags) {
    const clean = String(t ?? "").trim().replace(/\s+/g, "_");
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function resolveNoteFields(noteInput) {
  const fields = {};
  if (noteInput.front !== undefined && noteInput.front !== null) {
    fields.Front = String(noteInput.front);
  }
  if (noteInput.back !== undefined && noteInput.back !== null) {
    fields.Back = String(noteInput.back);
  }
  if (noteInput.fields && typeof noteInput.fields === "object" && !Array.isArray(noteInput.fields)) {
    for (const [k, v] of Object.entries(noteInput.fields)) {
      const key = String(k || "").trim();
      if (!key) continue;
      fields[key] = v === undefined || v === null ? "" : String(v);
    }
  }
  const hasNonEmpty = Object.values(fields).some((v) => String(v).trim().length > 0);
  if (!hasNonEmpty) {
    throw new Error("卡片内容不能为空，请提供 front/back 或 fields 字段。");
  }
  return fields;
}

function buildAnkiNoteObject(noteInput, defaults = {}) {
  const deckName = String(noteInput.deck_name || defaults.deckName || "").trim();
  if (!deckName) {
    throw new Error("deck_name 不能为空，请指定目标牌组名称。");
  }
  const modelName = String(noteInput.model_name || defaults.modelName || "Basic").trim() || "Basic";
  const fields = resolveNoteFields(noteInput);
  const tags = normalizeTags([
    ...(Array.isArray(defaults.defaultTags) ? defaults.defaultTags : []),
    ...(Array.isArray(noteInput.tags) ? noteInput.tags : []),
  ]);
  const allowDuplicate = noteInput.allow_duplicate !== undefined
    ? Boolean(noteInput.allow_duplicate)
    : Boolean(defaults.allowDuplicate);
  const duplicateScope = String(noteInput.duplicate_scope || defaults.duplicateScope || "deck").trim() || "deck";

  return {
    deckName,
    modelName,
    fields,
    options: {
      allowDuplicate,
      duplicateScope,
    },
    tags,
  };
}

function previewText(fields) {
  const firstVal = fields.Front ?? fields.Text ?? Object.values(fields)[0] ?? "";
  const clean = String(firstVal).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return clean.length > 60 ? `${clean.slice(0, 60)}…` : clean;
}

const TOOLS = [
  {
    name: "anki_list_decks",
    description: "列出本地 Anki 所有牌组及其新卡/学习中/待复习统计（L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        include_stats: {
          type: "boolean",
          description: "是否附带每个牌组的新卡/学习中/待复习卡片数量统计，默认 true",
        },
      },
    },
  },
  {
    name: "anki_list_models",
    description: "列出本地 Anki 所有卡片模板（笔记类型）及其字段列表（L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        include_fields: {
          type: "boolean",
          description: "是否查询每个模板包含的字段名，默认 true",
        },
      },
    },
  },
  {
    name: "anki_find_notes",
    description: "按 Anki 检索语法查找已有记忆卡片并返回详情（L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: {
          type: "string",
          description: "Anki 检索语法，例如 \"deck:英语四级\"、\"tag:错题\" 或 \"added:7\"",
        },
        limit: {
          type: "integer",
          description: "最多返回条数（1-100，默认 20）",
          minimum: 1,
          maximum: 100,
        },
        include_info: {
          type: "boolean",
          description: "是否返回卡片字段内容详情，默认 true",
        },
      },
    },
  },
  {
    name: "anki_add_note",
    description: "向本地 Anki 添加单张记忆卡片，支持正背面/自定义字段、标签与自动建牌组（L1 写入）。",
    inputSchema: {
      type: "object",
      required: ["deck_name"],
      properties: {
        deck_name: {
          type: "string",
          description: "目标牌组名称，支持层级牌组如 \"英语::考研高频词\"",
        },
        front: {
          type: "string",
          description: "卡片正面（问题/单词，支持基础 HTML），使用 Basic 模板时填写",
        },
        back: {
          type: "string",
          description: "卡片背面（答案/释义/解析，支持基础 HTML），使用 Basic 模板时填写",
        },
        model_name: {
          type: "string",
          description: "卡片模板名称，默认 \"Basic\"（填空题可用 \"Cloze\"）",
        },
        fields: {
          type: "object",
          description: "自定义模板字段映射（可选，优先级高于 front/back，例如 {\"Text\": \"...\", \"Extra\": \"...\"}）",
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "卡片标签数组（可选）",
        },
        auto_create_deck: {
          type: "boolean",
          description: "牌组不存在时是否自动创建，默认 true",
        },
        allow_duplicate: {
          type: "boolean",
          description: "是否允许同正面重复卡片，默认 false",
        },
        duplicate_scope: {
          type: "string",
          description: "去重范围，默认 \"deck\"（也可设为空字符串表示全局去重）",
        },
      },
    },
  },
  {
    name: "anki_add_notes_batch",
    description: "批量导入多张问答记忆卡片到本地 Anki，并返回每张卡片的成功/重复明细（L1 写入）。",
    inputSchema: {
      type: "object",
      required: ["notes"],
      properties: {
        deck_name: {
          type: "string",
          description: "默认目标牌组名称（单条卡片未填 deck_name 时使用）",
        },
        model_name: {
          type: "string",
          description: "默认卡片模板名称，默认 \"Basic\"",
        },
        default_tags: {
          type: "array",
          items: { type: "string" },
          description: "追加到本批次所有卡片的公共标签（可选）",
        },
        auto_create_deck: {
          type: "boolean",
          description: "牌组不存在时是否自动创建，默认 true",
        },
        allow_duplicate: {
          type: "boolean",
          description: "是否允许重复卡片，默认 false",
        },
        notes: {
          type: "array",
          minItems: 1,
          maxItems: 200,
          description: "待批量导入的卡片列表（每次最多 200 张）",
          items: {
            type: "object",
            properties: {
              deck_name: { type: "string", description: "覆盖默认牌组（可选）" },
              model_name: { type: "string", description: "覆盖默认模板（可选）" },
              front: { type: "string", description: "卡片正面" },
              back: { type: "string", description: "卡片背面" },
              fields: { type: "object", description: "自定义字段映射（可选）" },
              tags: { type: "array", items: { type: "string" }, description: "单卡标签（可选）" },
            },
          },
        },
      },
    },
  },
];

async function handleToolCall(name, args = {}) {
  switch (name) {
    case "anki_list_decks": {
      const includeStats = args.include_stats !== false;
      const deckMap = await callAnkiConnect("deckNamesAndIds");
      const entries = deckMap && typeof deckMap === "object" ? Object.entries(deckMap) : [];
      const deckNames = entries.map(([deckName]) => deckName);

      let statsById = {};
      let statsWarning = "";
      if (includeStats && deckNames.length > 0) {
        try {
          const statsResp = await callAnkiConnect("getDeckStats", { decks: deckNames });
          if (statsResp && typeof statsResp === "object") {
            statsById = statsResp;
          }
        } catch (err) {
          statsWarning = sanitizeText(err instanceof Error ? err.message : String(err));
        }
      }

      const decks = entries.map(([deckName, deckId]) => {
        const st = statsById[String(deckId)] || Object.values(statsById).find((item) => item && item.name === deckName);
        return {
          name: deckName,
          deck_id: deckId,
          new_count: st?.new_count ?? null,
          learn_count: st?.learn_count ?? null,
          review_count: st?.review_count ?? null,
          total_in_deck: st?.total_in_deck ?? null,
        };
      });

      const out = { total: decks.length, decks };
      if (statsWarning) out.stats_warning = statsWarning;
      return toolSuccess(out);
    }

    case "anki_list_models": {
      const includeFields = args.include_fields !== false;
      const modelMap = await callAnkiConnect("modelNamesAndIds");
      const entries = modelMap && typeof modelMap === "object" ? Object.entries(modelMap) : [];
      const models = [];
      for (const [modelName, modelId] of entries) {
        let fields = [];
        if (includeFields) {
          const fieldNames = await callAnkiConnect("modelFieldNames", { modelName });
          fields = Array.isArray(fieldNames) ? fieldNames : [];
        }
        models.push({
          name: modelName,
          model_id: modelId,
          fields,
        });
      }
      return toolSuccess({ total: models.length, models });
    }

    case "anki_find_notes": {
      const query = String(args.query || "").trim();
      if (!query) throw new Error("query 不能为空，请提供 Anki 检索表达式。");
      const limit = Math.max(1, Math.min(100, Number.isInteger(args.limit) ? args.limit : 20));
      const includeInfo = args.include_info !== false;

      const allIds = await callAnkiConnect("findNotes", { query });
      const idList = Array.isArray(allIds) ? allIds : [];
      const selectedIds = idList.slice(0, limit);

      let notes = [];
      if (includeInfo && selectedIds.length > 0) {
        const rawNotes = await callAnkiConnect("notesInfo", { notes: selectedIds });
        if (Array.isArray(rawNotes)) {
          notes = rawNotes.map((item) => {
            const flatFields = {};
            if (item && item.fields && typeof item.fields === "object") {
              for (const [k, v] of Object.entries(item.fields)) {
                flatFields[k] = v && typeof v === "object" && "value" in v ? v.value : v;
              }
            }
            return {
              note_id: item?.noteId ?? null,
              model_name: item?.modelName ?? "",
              tags: Array.isArray(item?.tags) ? item.tags : [],
              cards: Array.isArray(item?.cards) ? item.cards : [],
              fields: flatFields,
            };
          });
        }
      }

      return toolSuccess({
        query,
        total_matched: idList.length,
        returned: selectedIds.length,
        note_ids: selectedIds,
        notes,
      });
    }

    case "anki_add_note": {
      const autoCreateDeck = args.auto_create_deck !== false;
      const note = buildAnkiNoteObject(args);
      if (autoCreateDeck) {
        await callAnkiConnect("createDeck", { deck: note.deckName });
      }
      const noteId = await callAnkiConnect("addNote", { note });
      return toolSuccess({
        created: true,
        note_id: noteId,
        deck_name: note.deckName,
        model_name: note.modelName,
        tags: note.tags,
        front_preview: previewText(note.fields),
      });
    }

    case "anki_add_notes_batch": {
      if (!Array.isArray(args.notes) || args.notes.length === 0) {
        throw new Error("notes 不能为空数组。");
      }
      if (args.notes.length > 200) {
        throw new Error("单次批量导入最多支持 200 张卡片，请分批提交。");
      }

      const autoCreateDeck = args.auto_create_deck !== false;
      const defaults = {
        deckName: args.deck_name,
        modelName: args.model_name || "Basic",
        defaultTags: args.default_tags,
        allowDuplicate: Boolean(args.allow_duplicate),
        duplicateScope: "deck",
      };

      const builtNotes = [];
      const validationErrors = new Map();
      const uniqueDecks = new Set();

      for (let i = 0; i < args.notes.length; i++) {
        const rawNote = args.notes[i];
        if (!rawNote || typeof rawNote !== "object") {
          validationErrors.set(i, "卡片条目必须为对象");
          continue;
        }
        try {
          const built = buildAnkiNoteObject(rawNote, defaults);
          builtNotes.push({ index: i, note: built });
          uniqueDecks.add(built.deckName);
        } catch (err) {
          validationErrors.set(i, err instanceof Error ? err.message : String(err));
        }
      }

      if (autoCreateDeck) {
        for (const deckName of uniqueDecks) {
          await callAnkiConnect("createDeck", { deck: deckName });
        }
      }

      let addResults = [];
      let detailErrors = null;
      if (builtNotes.length > 0) {
        const payloadNotes = builtNotes.map((item) => item.note);
        // Optional pre-check via canAddNotesWithErrorDetail if supported, so duplicates get exact reasons.
        try {
          const preCheck = await callAnkiConnect("canAddNotesWithErrorDetail", { notes: payloadNotes });
          if (Array.isArray(preCheck) && preCheck.length === payloadNotes.length) {
            detailErrors = preCheck;
          }
        } catch {
          detailErrors = null;
        }
        const rawAdded = await callAnkiConnect("addNotes", { notes: payloadNotes });
        addResults = Array.isArray(rawAdded) ? rawAdded : [];
      }

      const results = [];
      let addedCount = 0;
      let duplicateOrFailedCount = 0;

      const builtByIndex = new Map();
      builtNotes.forEach((entry, pos) => {
        builtByIndex.set(entry.index, {
          note: entry.note,
          noteId: addResults[pos] ?? null,
          preDetail: detailErrors ? detailErrors[pos] : null,
        });
      });

      for (let i = 0; i < args.notes.length; i++) {
        if (validationErrors.has(i)) {
          duplicateOrFailedCount++;
          results.push({
            index: i,
            status: "failed",
            note_id: null,
            reason: validationErrors.get(i),
          });
          continue;
        }
        const item = builtByIndex.get(i);
        const noteId = item?.noteId ?? null;
        if (noteId !== null && noteId !== undefined) {
          addedCount++;
          results.push({
            index: i,
            status: "added",
            note_id: noteId,
            deck_name: item.note.deckName,
            front_preview: previewText(item.note.fields),
          });
        } else {
          duplicateOrFailedCount++;
          const rawReason = item?.preDetail && item.preDetail.error
            ? String(item.preDetail.error)
            : "卡片重复或不符合模板字段要求（duplicate）";
          const isDup = /duplicate/i.test(rawReason);
          results.push({
            index: i,
            status: isDup ? "duplicate" : "skipped",
            note_id: null,
            deck_name: item.note.deckName,
            front_preview: previewText(item.note.fields),
            reason: sanitizeText(rawReason),
          });
        }
      }

      return toolSuccess({
        total: args.notes.length,
        added_count: addedCount,
        duplicate_or_failed_count: duplicateOrFailedCount,
        results,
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
        await verifyAnkiOnInit();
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
