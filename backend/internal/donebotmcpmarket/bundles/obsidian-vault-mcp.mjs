#!/usr/bin/env node
// DoneBot Managed MCP Server: Obsidian Local Knowledge Vault
// Zero external dependencies; pure node:fs / node:path / node:os; requires Node.js >= 20.
// Protocol: MCP JSON-RPC 2.0 over stdio (newline-delimited JSON).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

const SERVER_NAME = "donebot-obsidian-vault-mcp";
const SERVER_VERSION = "1.0.0";
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const MAX_READ_BYTES = 2 * 1024 * 1024; // 2 MiB per note safety cap
const MAX_SCAN_FILES = 5000;

const RAW_VAULT_PATH = (process.env.OBSIDIAN_VAULT_PATH || "").trim();
const IGNORED_DIRS = new Set([".obsidian", ".git", ".trash"]);

function sanitizeText(input) {
  return String(input ?? "");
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

function expandHomeDir(p) {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

function getVaultRoot() {
  if (!RAW_VAULT_PATH) {
    throw new Error("未配置 OBSIDIAN_VAULT_PATH，请在 MCP 市场填写本地 Obsidian 知识库目录绝对路径。");
  }
  const expanded = path.resolve(expandHomeDir(RAW_VAULT_PATH));
  let realRoot;
  try {
    realRoot = fs.realpathSync(expanded);
  } catch {
    throw new Error(`Obsidian 笔记目录不存在或无法访问：${RAW_VAULT_PATH}`);
  }
  let stat;
  try {
    stat = fs.statSync(realRoot);
  } catch {
    throw new Error(`无法读取 Obsidian 笔记目录信息：${RAW_VAULT_PATH}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`OBSIDIAN_VAULT_PATH 必须是文件夹路径：${RAW_VAULT_PATH}`);
  }
  try {
    fs.accessSync(realRoot, fs.constants.R_OK);
  } catch {
    throw new Error(`没有读取权限访问 Obsidian 笔记目录：${RAW_VAULT_PATH}`);
  }
  return realRoot;
}

function isInsideRoot(realRoot, targetPath) {
  const rel = path.relative(realRoot, targetPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function containsIgnoredSegment(relPath) {
  const parts = relPath.split(/[\\/]+/).filter(Boolean);
  return parts.some((part) => IGNORED_DIRS.has(part));
}

function assertCleanRelativeInput(rawInput, { allowEmpty = false } = {}) {
  const s = String(rawInput ?? "").trim();
  if (!s) {
    if (allowEmpty) return "";
    throw new Error("笔记相对路径不能为空。");
  }
  if (s.includes("\0")) {
    throw new Error("安全拦截：路径包含非法空字节。");
  }
  if (path.isAbsolute(s) || s.startsWith("/") || s.startsWith("\\") || /^[A-Za-z]:/.test(s)) {
    throw new Error("安全拦截：仅允许传入相对知识库根目录的路径，禁止使用绝对路径。");
  }
  const segments = s.split(/[\\/]+/).filter(Boolean);
  for (const seg of segments) {
    if (seg === "..") {
      throw new Error("安全拦截：禁止使用 .. 越界访问知识库以外的目录。");
    }
    if (IGNORED_DIRS.has(seg)) {
      throw new Error(`安全拦截：禁止访问受保护的系统目录（${seg}）。`);
    }
  }
  return segments.join(path.sep);
}

function resolveSafeVaultPath(realRoot, rawRelPath, { mustExist = false, allowRoot = false } = {}) {
  const cleanRel = assertCleanRelativeInput(rawRelPath, { allowEmpty: allowRoot });
  if (!cleanRel && allowRoot) {
    return { absPath: realRoot, relPath: "" };
  }

  const candidate = path.resolve(realRoot, cleanRel);
  if (!isInsideRoot(realRoot, candidate)) {
    throw new Error("安全拦截：目标路径超出 Obsidian 知识库沙箱范围。");
  }

  // Check dangling or live symlink at target itself using lstatSync.
  let targetLstat = null;
  try {
    targetLstat = fs.lstatSync(candidate);
  } catch {
    targetLstat = null;
  }

  if (targetLstat) {
    let realTarget;
    try {
      realTarget = fs.realpathSync(candidate);
    } catch {
      throw new Error("安全拦截：检测到无效或悬空符号链接，已拒绝访问。");
    }
    if (!isInsideRoot(realRoot, realTarget)) {
      throw new Error("安全拦截：检测到符号链接指向知识库外部路径，已拒绝逃逸。");
    }
    const realRel = path.relative(realRoot, realTarget);
    if (containsIgnoredSegment(realRel)) {
      throw new Error("安全拦截：符号链接指向受保护目录（.obsidian/.git/.trash），已拒绝访问。");
    }
    return { absPath: realTarget, relPath: realRel.split(path.sep).join("/") };
  }

  if (mustExist) {
    throw new Error(`笔记或目录不存在：${rawRelPath}`);
  }

  // Target does not exist yet: walk up to nearest existing ancestor and verify realpath stays inside root.
  let probe = path.dirname(candidate);
  while (true) {
    let probeLstat = null;
    try {
      probeLstat = fs.lstatSync(probe);
    } catch {
      probeLstat = null;
    }
    if (probeLstat) {
      let realAncestor;
      try {
        realAncestor = fs.realpathSync(probe);
      } catch {
        throw new Error("安全拦截：父目录存在无效符号链接，已拒绝写入。");
      }
      if (!isInsideRoot(realRoot, realAncestor)) {
        throw new Error("安全拦截：父目录符号链接逃逸至知识库外部，已拒绝写入。");
      }
      const ancestorRel = path.relative(realRoot, realAncestor);
      if (ancestorRel && containsIgnoredSegment(ancestorRel)) {
        throw new Error("安全拦截：父目录指向受保护目录，已拒绝写入。");
      }
      const remaining = path.relative(probe, candidate);
      const finalAbs = path.resolve(realAncestor, remaining);
      if (!isInsideRoot(realRoot, finalAbs)) {
        throw new Error("安全拦截：最终写入路径超出知识库范围。");
      }
      const finalRel = path.relative(realRoot, finalAbs);
      if (containsIgnoredSegment(finalRel)) {
        throw new Error("安全拦截：目标路径包含受保护目录。");
      }
      return { absPath: finalAbs, relPath: finalRel.split(path.sep).join("/") };
    }
    const parent = path.dirname(probe);
    if (parent === probe) {
      throw new Error("安全拦截：无法定位知识库内的有效父目录。");
    }
    probe = parent;
  }
}

function walkMarkdownNotes(realRoot, startDir, { recursive = true, maxFiles = MAX_SCAN_FILES } = {}) {
  const results = [];
  const visitedDirs = new Set();

  function walk(currentDir) {
    if (results.length >= maxFiles) return;
    let realDir;
    try {
      realDir = fs.realpathSync(currentDir);
    } catch {
      return;
    }
    if (!isInsideRoot(realRoot, realDir) || visitedDirs.has(realDir)) return;
    visitedDirs.add(realDir);

    let entries;
    try {
      entries = fs.readdirSync(realDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      if (IGNORED_DIRS.has(entry.name)) continue;

      const full = path.join(realDir, entry.name);
      if (entry.isSymbolicLink()) {
        let resolved;
        try {
          resolved = fs.realpathSync(full);
        } catch {
          continue;
        }
        if (!isInsideRoot(realRoot, resolved)) continue;
        const relResolved = path.relative(realRoot, resolved);
        if (containsIgnoredSegment(relResolved)) continue;
        let st;
        try {
          st = fs.statSync(resolved);
        } catch {
          continue;
        }
        if (st.isDirectory()) {
          if (recursive) walk(resolved);
        } else if (st.isFile() && entry.name.toLowerCase().endsWith(".md")) {
          const relPath = path.relative(realRoot, full).split(path.sep).join("/");
          results.push({ absPath: resolved, relPath, stat: st });
        }
        continue;
      }

      if (entry.isDirectory()) {
        if (recursive) walk(full);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
        let st;
        try {
          st = fs.statSync(full);
        } catch {
          continue;
        }
        const relPath = path.relative(realRoot, full).split(path.sep).join("/");
        results.push({ absPath: full, relPath, stat: st });
      }
    }
  }

  walk(startDir);
  return results;
}

function parseFrontmatterAndTags(content) {
  const frontmatter = {};
  let body = content;
  const tagSet = new Set();

  const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (fmMatch) {
    const rawFm = fmMatch[1];
    body = content.slice(fmMatch[0].length);
    const lines = rawFm.split(/\r?\n/);
    let activeListKey = "";
    for (const line of lines) {
      const listItem = line.match(/^\s*-\s+(.+?)\s*$/);
      if (listItem && activeListKey) {
        if (!Array.isArray(frontmatter[activeListKey])) {
          frontmatter[activeListKey] = [];
        }
        frontmatter[activeListKey].push(listItem[1].replace(/^['"]|['"]$/g, ""));
        continue;
      }
      const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
      if (kv) {
        const key = kv[1];
        const val = kv[2].trim();
        if (!val) {
          activeListKey = key;
          frontmatter[key] = [];
        } else if (val.startsWith("[") && val.endsWith("]")) {
          activeListKey = "";
          frontmatter[key] = val
            .slice(1, -1)
            .split(",")
            .map((v) => v.trim().replace(/^['"]|['"]$/g, ""))
            .filter(Boolean);
        } else {
          activeListKey = "";
          frontmatter[key] = val.replace(/^['"]|['"]$/g, "");
        }
      }
    }
    const fmTags = frontmatter.tags ?? frontmatter.tag;
    if (Array.isArray(fmTags)) {
      for (const t of fmTags) {
        const clean = String(t || "").replace(/^#+/, "").trim();
        if (clean) tagSet.add(clean);
      }
    } else if (typeof fmTags === "string" && fmTags.trim()) {
      for (const t of fmTags.split(/[\s,]+/)) {
        const clean = t.replace(/^#+/, "").trim();
        if (clean) tagSet.add(clean);
      }
    }
  }

  // Extract inline #tags from body while skipping fenced code blocks.
  const withoutCodeBlocks = body.replace(/```[\s\S]*?```/g, " ");
  const inlineRegex = /(?:^|[\s(（\[【])#([\p{L}\p{N}_/-]+)/gu;
  let m;
  while ((m = inlineRegex.exec(withoutCodeBlocks)) !== null) {
    if (m[1]) tagSet.add(m[1]);
  }

  return {
    frontmatter,
    tags: Array.from(tagSet),
    body,
  };
}

function buildSnippets(text, queryLower, maxSnippets = 3) {
  const snippets = [];
  const lower = text.toLowerCase();
  let start = 0;
  while (snippets.length < maxSnippets) {
    const idx = lower.indexOf(queryLower, start);
    if (idx === -1) break;
    const from = Math.max(0, idx - 40);
    const to = Math.min(text.length, idx + queryLower.length + 80);
    const prefix = from > 0 ? "..." : "";
    const suffix = to < text.length ? "..." : "";
    snippets.push(`${prefix}${text.slice(from, to).replace(/\r?\n/g, " ")}${suffix}`);
    start = idx + queryLower.length;
  }
  return snippets;
}

function ensureMarkdownExtension(relPath) {
  const trimmed = String(relPath || "").trim();
  if (!trimmed) return trimmed;
  return path.extname(trimmed) ? trimmed : `${trimmed}.md`;
}

function verifyOnInit() {
  getVaultRoot();
}

const TOOLS = [
  {
    name: "obsidian_list_notes",
    description: "列出 Obsidian 本地知识库的 Markdown 笔记目录或最近修改的笔记（自动忽略 .obsidian/.git/.trash，L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        folder: { type: "string", description: "可选相对子目录（留空则扫描整个知识库）" },
        recursive: { type: "boolean", description: "是否递归子目录，默认 true" },
        sort_by: { type: "string", enum: ["modified", "name"], description: "排序方式：modified 按修改时间倒序（默认）/ name 按路径升序" },
        limit: { type: "integer", description: "最多返回条数（1-500，默认 50）", minimum: 1, maximum: 500 },
      },
    },
  },
  {
    name: "obsidian_search_notes",
    description: "按关键词、文件名或 #标签 全文搜索 Obsidian 本地知识库笔记（L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "搜索关键词（匹配文件名与正文内容，忽略大小写）" },
        tag: { type: "string", description: "按标签筛选（支持带或不带 #，同时匹配 YAML frontmatter 与正文 #标签）" },
        folder: { type: "string", description: "可选限定搜索的相对子目录" },
        limit: { type: "integer", description: "最多返回条数（1-100，默认 20）", minimum: 1, maximum: 100 },
      },
    },
  },
  {
    name: "obsidian_read_note",
    description: "读取指定 Obsidian Markdown 笔记的完整正文与 YAML frontmatter（L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: {
        path: { type: "string", description: "相对知识库根目录的笔记路径（如 Daily/2026-11-29.md）" },
      },
    },
  },
  {
    name: "obsidian_write_note",
    description: "在 Obsidian 知识库内新建或覆盖 Markdown 笔记，自动创建必要的子目录（强路径沙箱保护，L1 写入）。",
    inputSchema: {
      type: "object",
      required: ["path", "content"],
      properties: {
        path: { type: "string", description: "相对知识库根目录的笔记路径（如 Projects/方案.md，省略扩展名时默认补全 .md）" },
        content: { type: "string", description: "Markdown 完整正文" },
        overwrite: { type: "boolean", description: "目标文件已存在时是否允许覆盖，默认 true" },
      },
    },
  },
  {
    name: "obsidian_append_note",
    description: "向 Obsidian 日记或指定笔记末尾追加内容，文件不存在时可自动新建（L1 写入）。",
    inputSchema: {
      type: "object",
      required: ["path", "content"],
      properties: {
        path: { type: "string", description: "相对知识库根目录的笔记路径（如 Daily/2026-11-29.md）" },
        content: { type: "string", description: "要追加的 Markdown 内容" },
        create_if_missing: { type: "boolean", description: "笔记不存在时是否自动创建，默认 true" },
        separator: { type: "string", description: "与原有内容之间的分隔符，默认两个换行符" },
      },
    },
  },
];

async function handleToolCall(name, args = {}) {
  const realRoot = getVaultRoot();

  switch (name) {
    case "obsidian_list_notes": {
      const folder = String(args.folder || "").trim();
      const target = resolveSafeVaultPath(realRoot, folder, { mustExist: Boolean(folder), allowRoot: true });
      const st = fs.statSync(target.absPath);
      if (!st.isDirectory()) {
        throw new Error(`目标路径不是目录：${folder}`);
      }
      const recursive = args.recursive !== false;
      const sortBy = args.sort_by === "name" ? "name" : "modified";
      const limit = Number.isInteger(args.limit) ? Math.min(500, Math.max(1, args.limit)) : 50;

      const files = walkMarkdownNotes(realRoot, target.absPath, { recursive });
      if (sortBy === "name") {
        files.sort((a, b) => a.relPath.localeCompare(b.relPath));
      } else {
        files.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
      }

      const sliced = files.slice(0, limit).map((f) => ({
        path: f.relPath,
        name: path.basename(f.relPath, ".md"),
        folder: path.dirname(f.relPath) === "." ? "" : path.dirname(f.relPath),
        size_bytes: f.stat.size,
        modified_at: f.stat.mtime.toISOString(),
      }));

      return toolSuccess({
        vault: path.basename(realRoot),
        folder: target.relPath,
        total_notes: files.length,
        returned_notes: sliced.length,
        notes: sliced,
      });
    }

    case "obsidian_search_notes": {
      const query = String(args.query || "").trim();
      const rawTag = String(args.tag || "").trim().replace(/^#+/, "");
      if (!query && !rawTag) {
        throw new Error("请至少提供 query（关键词）或 tag（标签）之一。");
      }
      const folder = String(args.folder || "").trim();
      const target = resolveSafeVaultPath(realRoot, folder, { mustExist: Boolean(folder), allowRoot: true });
      const limit = Number.isInteger(args.limit) ? Math.min(100, Math.max(1, args.limit)) : 20;

      const files = walkMarkdownNotes(realRoot, target.absPath, { recursive: true });
      files.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);

      const queryLower = query.toLowerCase();
      const tagLower = rawTag.toLowerCase();
      const matches = [];

      for (const file of files) {
        if (matches.length >= limit) break;
        if (file.stat.size > MAX_READ_BYTES) continue;
        let text;
        try {
          text = fs.readFileSync(file.absPath, "utf8");
        } catch {
          continue;
        }
        const { tags } = parseFrontmatterAndTags(text);
        const matchedIn = [];

        if (tagLower) {
          const hasTag = tags.some((t) => {
            const tl = t.toLowerCase();
            return tl === tagLower || tl.startsWith(`${tagLower}/`);
          });
          if (!hasTag) continue;
          matchedIn.push("tag");
        }

        let snippets = [];
        if (queryLower) {
          const nameHit = file.relPath.toLowerCase().includes(queryLower);
          const contentHit = text.toLowerCase().includes(queryLower);
          if (!nameHit && !contentHit) continue;
          if (nameHit) matchedIn.push("filename");
          if (contentHit) {
            matchedIn.push("content");
            snippets = buildSnippets(text, queryLower, 3);
          }
        }

        matches.push({
          path: file.relPath,
          name: path.basename(file.relPath, ".md"),
          matched_in: matchedIn,
          tags,
          snippets,
          modified_at: file.stat.mtime.toISOString(),
        });
      }

      return toolSuccess({
        query: query || undefined,
        tag: rawTag ? `#${rawTag}` : undefined,
        folder: target.relPath,
        count: matches.length,
        results: matches,
      });
    }

    case "obsidian_read_note": {
      const rawPath = String(args.path || "").trim();
      if (!rawPath) throw new Error("path 不能为空。");

      let resolved;
      try {
        resolved = resolveSafeVaultPath(realRoot, rawPath, { mustExist: true });
      } catch (err) {
        if (!path.extname(rawPath) && err instanceof Error && err.message.startsWith("笔记或目录不存在")) {
          resolved = resolveSafeVaultPath(realRoot, `${rawPath}.md`, { mustExist: true });
        } else {
          throw err;
        }
      }

      const st = fs.statSync(resolved.absPath);
      if (!st.isFile()) {
        throw new Error(`目标路径不是文件：${resolved.relPath}`);
      }
      if (st.size > MAX_READ_BYTES) {
        throw new Error(`笔记体积超过 ${MAX_READ_BYTES} 字节安全读取上限。`);
      }
      const content = fs.readFileSync(resolved.absPath, "utf8");
      const { frontmatter, tags, body } = parseFrontmatterAndTags(content);
      return toolSuccess({
        path: resolved.relPath,
        name: path.basename(resolved.relPath, ".md"),
        size_bytes: st.size,
        modified_at: st.mtime.toISOString(),
        frontmatter,
        tags,
        content,
        body,
      });
    }

    case "obsidian_write_note": {
      const targetInput = ensureMarkdownExtension(args.path);
      if (typeof args.content !== "string") {
        throw new Error("content 必须为字符串。");
      }
      const overwrite = args.overwrite !== false;
      const resolved = resolveSafeVaultPath(realRoot, targetInput, { mustExist: false });
      const existed = fs.existsSync(resolved.absPath);
      if (existed && !overwrite) {
        throw new Error(`笔记已存在且 overwrite=false：${resolved.relPath}`);
      }
      if (existed && fs.statSync(resolved.absPath).isDirectory()) {
        throw new Error(`目标路径是目录而非文件：${resolved.relPath}`);
      }
      fs.mkdirSync(path.dirname(resolved.absPath), { recursive: true });
      fs.writeFileSync(resolved.absPath, args.content, "utf8");
      const st = fs.statSync(resolved.absPath);
      return toolSuccess({
        path: resolved.relPath,
        created: !existed,
        overwritten: existed,
        size_bytes: st.size,
        modified_at: st.mtime.toISOString(),
      });
    }

    case "obsidian_append_note": {
      const targetInput = ensureMarkdownExtension(args.path);
      if (typeof args.content !== "string" || !args.content) {
        throw new Error("content 不能为空字符串。");
      }
      const createIfMissing = args.create_if_missing !== false;
      const separator = typeof args.separator === "string" ? args.separator : "\n\n";
      const resolved = resolveSafeVaultPath(realRoot, targetInput, { mustExist: !createIfMissing });
      const existed = fs.existsSync(resolved.absPath);
      if (existed && fs.statSync(resolved.absPath).isDirectory()) {
        throw new Error(`目标路径是目录而非文件：${resolved.relPath}`);
      }

      fs.mkdirSync(path.dirname(resolved.absPath), { recursive: true });
      if (!existed) {
        fs.writeFileSync(resolved.absPath, args.content, "utf8");
      } else {
        const existing = fs.readFileSync(resolved.absPath, "utf8");
        const next = existing.length === 0 ? args.content : `${existing.replace(/\s+$/, "")}${separator}${args.content}`;
        fs.writeFileSync(resolved.absPath, next, "utf8");
      }
      const st = fs.statSync(resolved.absPath);
      return toolSuccess({
        path: resolved.relPath,
        created: !existed,
        appended_bytes: Buffer.byteLength(args.content, "utf8"),
        total_bytes: st.size,
        modified_at: st.mtime.toISOString(),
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
        verifyOnInit();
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
