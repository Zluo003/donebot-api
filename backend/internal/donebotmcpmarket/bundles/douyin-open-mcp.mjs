#!/usr/bin/env node
// DoneBot Managed MCP Server: Douyin Open Platform Official CLI Wrapper (`douyin-open-cli`)
// Zero external dependencies; requires Node.js >= 20.
// Protocol: MCP JSON-RPC 2.0 over stdio (newline-delimited JSON).

import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const SERVER_NAME = "donebot-douyin-open-mcp";
const SERVER_VERSION = "1.0.0";
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";

const OFFICIAL_VERSION_URL = "https://open.douyin.com/api/douyin/v1/cli/version/";
const OFFICIAL_RELEASE_BASE = (
  process.env.DOUYIN_OPEN_CLI_RELEASE_BASE_URL ||
  "https://lf-aihub.douyinpic.com/obj/developer/douyin-open-cli"
).replace(/\/+$/u, "");
const OFFICIAL_NOTICE_URL =
  "https://lf3-cdn-tos.draftstatic.com/obj/ies-hotsoon-draft/microapp/86028a46-aa98-44d8-96eb-7b6add11cbe9.html";
const PINNED_FALLBACK_VERSION = "1.0.6";

const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const MAX_DATA_BYTES = 1024 * 1024;
const MAX_STDOUT_BYTES = 4 * 1024 * 1024;
const MAX_STDERR_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 90_000;
const MAX_TIMEOUT_MS = 600_000;
const GUIDE_INLINE_LIMIT = 12_000;
const GUIDE_OVERVIEW_CHARS = 7_000;
const GUIDE_SECTION_LIMIT = 16_000;

const SAFE_PROFILE = /^[A-Za-z0-9._-]{1,64}$/u;
const SAFE_VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-[0-9A-Za-z.-]+)?$/u;
const SAFE_TOKEN = /^[a-z0-9][a-z0-9_-]{0,47}$/u;
const SAFE_FLAG_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u;

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
// <dataDir>/donebot/mcp-bundles/douyin-open/<version>/index.mjs -> <dataDir>/donebot
const DONEBOT_ROOT = (process.env.DOUYIN_DONEBOT_ROOT || "").trim()
  ? resolve(process.env.DOUYIN_DONEBOT_ROOT.trim())
  : resolve(SCRIPT_DIR, "../../..");
const MANAGED_CLI_ROOT = join(DONEBOT_ROOT, "douyin-cli");
const MANAGED_BIN_DIR = join(MANAGED_CLI_ROOT, "bin");
const MANAGED_SKILLS_DIR = join(MANAGED_CLI_ROOT, "skills");
const AUTH_BASE_DIR = join(DONEBOT_ROOT, "douyin-auth");

const CUSTOM_CLI_PATH = (process.env.DOUYIN_CLI_PATH || "").trim();
const CUSTOM_SKILL_DIR = (process.env.DOUYIN_SKILL_DIR || "").trim();
const RAW_PROFILE = (process.env.DOUYIN_PROFILE || "default").trim() || "default";
const VERIFY_ON_INIT = process.env.DONEBOT_MCP_VERIFY_ON_INIT === "1";

const GUIDE_TOPICS = {
  index: "SKILL.md",
  auth: "references/auth.md",
  "video/read": "references/video/read.md",
  "video/publish": "references/video/publish.md",
  search: "references/search.md",
  comment: "references/comment.md",
  user: "references/user.md",
  history: "references/history.md",
  avatar: "references/avatar.md",
  cli: "references/cli.md",
};

const READ_ONLY_COMMANDS = new Set([
  "auth status",
  "help",
  "video list",
  "video get",
  "video text",
  "video parse",
  "search all",
  "search video",
  "search image-text",
  "search users",
  "search vision",
  "comment list",
  "comment reply-list",
  "user profile",
  "user likes",
  "user favorites",
  "user mutuals",
  "user following",
  "user follower-count",
  "history video",
  "history live",
  "history comment",
  "history search",
  "avatar profile get",
  "avatar biz list",
  "avatar voice config",
  "avatar voice query",
  "avatar voice preview",
  "high-code-avatar get",
  "high-code-avatar publish status",
]);

// Mutating commands whose upstream CLI does not accept `--yes` flag (guardrail enforced by MCP layer).
const WRITE_COMMANDS_WITHOUT_YES_FLAG = new Set(["auth logout", "self update"]);

const SENSITIVE_KEYS = new Set([
  "access_token",
  "refresh_token",
  "client_secret",
  "private_key",
  "secret",
  "session_key",
  "cookie",
]);

let installPromise = null;
let completeQueue = Promise.resolve();

function sendJson(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}
function sendResult(id, result) {
  sendJson({ jsonrpc: "2.0", id, result });
}
function sendError(id, code, message, data) {
  const err = { code, message: String(message ?? "Unknown error") };
  if (data !== undefined) err.data = typeof data === "string" ? data : JSON.stringify(data);
  sendJson({ jsonrpc: "2.0", id, error: err });
}
function toolSuccess(payload) {
  const text = typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
  return { content: [{ type: "text", text }], isError: false };
}
function toolError(err) {
  const text = typeof err === "string"
    ? err
    : err instanceof Error
      ? err.message
      : JSON.stringify(err, null, 2);
  return { content: [{ type: "text", text }], isError: true };
}

function isFile(p) {
  try {
    return Boolean(p) && existsSync(p) && statSync(p).isFile();
  } catch {
    return false;
  }
}

function isDir(p) {
  try {
    return Boolean(p) && existsSync(p) && statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function scrubSensitive(value, depth = 0) {
  if (depth > 16 || value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map((item) => scrubSensitive(item, depth + 1));
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEYS.has(k.toLowerCase()) && typeof v === "string" && v.length > 0) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = scrubSensitive(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

function assertSafeProfile(raw) {
  if (!SAFE_PROFILE.test(raw) || raw === "." || raw === ".." || raw.includes("..")) {
    throw new Error(`非法的 DOUYIN_PROFILE 名称：${raw}（仅支持字母、数字、点、横杠与下划线，最长 64 字符）。`);
  }
  return raw;
}

function resolveAuthDir() {
  const profile = assertSafeProfile(RAW_PROFILE);
  if (profile === "system") return null;
  const target = resolve(join(AUTH_BASE_DIR, profile));
  const rel = relative(resolve(AUTH_BASE_DIR), target);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error("非法的抖音凭据隔离目录路径，已阻止目录穿越。");
  }
  mkdirSync(target, { recursive: true, mode: 0o700 });
  return target;
}

function exeName() {
  return process.platform === "win32" ? "douyin-open-cli.exe" : "douyin-open-cli";
}

function resolveCliBinary() {
  if (CUSTOM_CLI_PATH) {
    return isFile(CUSTOM_CLI_PATH) ? CUSTOM_CLI_PATH : null;
  }
  const exe = exeName();
  const home = homedir();
  const candidates = [join(MANAGED_BIN_DIR, exe)];
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || join(home, "AppData", "Local");
    candidates.push(
      join(localAppData, "douyin-open-cli", "bin", exe),
      join(home, ".local", "bin", exe),
    );
  } else {
    candidates.push(
      join(home, ".local", "bin", exe),
      "/opt/homebrew/bin/douyin-open-cli",
      "/usr/local/bin/douyin-open-cli",
    );
  }
  for (const dir of (process.env.PATH || "").split(delimiter)) {
    if (dir.trim()) candidates.push(join(dir.trim(), exe));
  }
  for (const candidate of candidates) {
    if (isFile(candidate)) return candidate;
  }
  return null;
}

function resolveSkillDir() {
  if (CUSTOM_SKILL_DIR && isDir(CUSTOM_SKILL_DIR)) return CUSTOM_SKILL_DIR;
  const managed = join(MANAGED_SKILLS_DIR, "douyin-open-cli");
  if (isDir(managed)) return managed;
  const bin = resolveCliBinary();
  if (bin) {
    const sibling = resolve(dirname(bin), "..", "skills", "douyin-open-cli");
    if (isDir(sibling)) return sibling;
  }
  const userSkill = join(homedir(), ".agents", "skills", "douyin-open-cli");
  if (isDir(userSkill)) return userSkill;
  return null;
}

function platformTarget() {
  const os = process.platform === "darwin"
    ? "darwin"
    : process.platform === "linux"
      ? "linux"
      : process.platform === "win32"
        ? "windows"
        : null;
  const arch = process.arch === "arm64"
    ? "arm64"
    : process.arch === "x64"
      ? "amd64"
      : null;
  if (!os || !arch) {
    throw new Error(`当前系统平台（${process.platform}/${process.arch}）暂不支持自动下载 douyin-open-cli。`);
  }
  return { os, arch, ext: os === "windows" ? "zip" : "tar.gz" };
}

async function fetchBoundedBuffer(url, maxBytes, timeoutMs = 120_000) {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("不支持的下载地址协议。");
  }
  if (parsed.protocol === "http:" && !process.env.DOUYIN_OPEN_CLI_RELEASE_BASE_URL) {
    throw new Error("官方发行包地址必须使用 HTTPS。");
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ac.signal, redirect: "follow" });
    if (!res.ok) {
      throw new Error(`下载失败（HTTP ${res.status}）：${parsed.pathname}`);
    }
    const cl = Number(res.headers.get("content-length") || "0");
    if (Number.isFinite(cl) && cl > maxBytes) {
      throw new Error(`文件体积超过安全上限（${Math.round(maxBytes / 1024 / 1024)} MiB）。`);
    }
    const reader = res.body?.getReader();
    if (!reader) return Buffer.alloc(0);
    const chunks = [];
    let total = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`文件体积超过安全上限（${Math.round(maxBytes / 1024 / 1024)} MiB）。`);
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, total);
  } finally {
    clearTimeout(timer);
  }
}

function parseChecksumForFile(manifestText, filename) {
  const matches = [];
  for (const rawLine of manifestText.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = /^([0-9a-fA-F]{64})\s+\*?(.+)$/u.exec(line);
    if (m && m[2].trim() === filename) {
      matches.push(m[1].toLowerCase());
    }
  }
  if (matches.length !== 1) {
    throw new Error(`SHA256SUMS 清单中未找到唯一的校验条目：${filename}`);
  }
  return matches[0];
}

function assertSafeArchiveEntry(entry, expectedExe) {
  const clean = entry.replace(/^\.\//u, "").replace(/\\/gu, "/");
  if (!clean || clean.startsWith("/") || clean.split("/").includes("..")) {
    throw new Error(`归档包含非法路径：${entry}`);
  }
  if (clean === expectedExe) return "binary";
  if (clean === "skills/douyin-open-cli/SKILL.md") return "skill";
  if (clean === "skills/" || clean === "skills/douyin-open-cli/" || clean === "skills/douyin-open-cli/references/") {
    return "dir";
  }
  if (/^skills\/douyin-open-cli\/references\/(?:[a-z0-9][a-z0-9-]*\/)+$/u.test(clean)) return "dir";
  if (/^skills\/douyin-open-cli\/references\/(?:[a-z0-9][a-z0-9-]*\/)*[a-z0-9][a-z0-9-]*\.md$/u.test(clean)) {
    return "ref";
  }
  throw new Error(`归档包含未预期的文件条目：${entry}`);
}

async function downloadAndInstallManagedCli() {
  const { os, arch, ext } = platformTarget();
  let version = PINNED_FALLBACK_VERSION;
  try {
    const vBuf = await fetchBoundedBuffer(OFFICIAL_VERSION_URL, 4096, 8_000);
    const vJson = JSON.parse(vBuf.toString("utf8"));
    const candidate = String(vJson?.data?.latest_version || "").trim();
    if (SAFE_VERSION.test(candidate)) version = candidate;
  } catch {
    // Offline or transient failure: fall back to pinned 1.0.6
  }

  const archiveName = `douyin-open-cli-${version}-${os}-${arch}.${ext}`;
  const sumsName = `SHA256SUMS-${version}`;
  const sumsBuf = await fetchBoundedBuffer(`${OFFICIAL_RELEASE_BASE}/${sumsName}`, 64 * 1024, 30_000);
  const expectedSha = parseChecksumForFile(sumsBuf.toString("utf8"), archiveName);
  const archiveBuf = await fetchBoundedBuffer(`${OFFICIAL_RELEASE_BASE}/${archiveName}`, MAX_ARCHIVE_BYTES, 120_000);
  const actualSha = createHash("sha256").update(archiveBuf).digest("hex");
  if (actualSha !== expectedSha) {
    throw new Error(`官方 douyin-open-cli 安装包 SHA-256 校验失败（期望 ${expectedSha.slice(0, 12)}…，实际 ${actualSha.slice(0, 12)}…）。`);
  }

  const stage = mkdtempSync(join(tmpdir(), "donebot-douyin-cli-"));
  try {
    const archivePath = join(stage, archiveName);
    const extractDir = join(stage, "extract");
    mkdirSync(extractDir, { recursive: true, mode: 0o700 });
    writeFileSync(archivePath, archiveBuf, { mode: 0o600 });

    const tarBin = process.platform === "win32" ? "tar.exe" : "tar";
    const listArgs = ext === "tar.gz" ? ["-tzf", archivePath] : ["-tf", archivePath];
    const { stdout: listOut } = await execFileAsync(tarBin, listArgs, { maxBuffer: 2 * 1024 * 1024, windowsHide: true });
    const expectedExe = exeName();
    let binaryCount = 0;
    let skillCount = 0;
    const seen = new Set();
    for (const line of listOut.split(/\r?\n/u)) {
      const entry = line.trim();
      if (!entry) continue;
      if (seen.has(entry)) throw new Error(`归档存在重复条目：${entry}`);
      seen.add(entry);
      const kind = assertSafeArchiveEntry(entry, expectedExe);
      if (kind === "binary") binaryCount++;
      if (kind === "skill") skillCount++;
    }
    if (binaryCount !== 1 || skillCount !== 1) {
      throw new Error("官方归档缺少必需的可执行文件或 SKILL.md。");
    }

    if (ext === "tar.gz") {
      const { stdout: verboseOut } = await execFileAsync(tarBin, ["-tvzf", archivePath], { maxBuffer: 2 * 1024 * 1024, windowsHide: true });
      for (const line of verboseOut.split(/\r?\n/u)) {
        if (!line.trim()) continue;
        const typeChar = line[0];
        if (typeChar !== "-" && typeChar !== "d") {
          throw new Error("归档仅允许包含普通文件与目录，已拒绝符号链接或特殊文件。");
        }
      }
      await execFileAsync(tarBin, ["-xzf", archivePath, "-C", extractDir], { windowsHide: true });
    } else {
      await execFileAsync(tarBin, ["-xf", archivePath, "-C", extractDir], { windowsHide: true });
    }

    const srcBin = join(extractDir, expectedExe);
    const srcSkill = join(extractDir, "skills", "douyin-open-cli");
    if (!lstatSync(srcBin).isFile() || !lstatSync(join(srcSkill, "SKILL.md")).isFile()) {
      throw new Error("解压后的 douyin-open-cli 或 SKILL.md 非有效常规文件。");
    }

    mkdirSync(MANAGED_BIN_DIR, { recursive: true, mode: 0o700 });
    mkdirSync(MANAGED_SKILLS_DIR, { recursive: true, mode: 0o700 });

    const destBin = join(MANAGED_BIN_DIR, expectedExe);
    const tmpBin = join(MANAGED_BIN_DIR, `.${expectedExe}.${randomUUID()}.tmp`);
    cpSync(srcBin, tmpBin);
    if (process.platform !== "win32") chmodSync(tmpBin, 0o755);
    renameSync(tmpBin, destBin);

    const destSkill = join(MANAGED_SKILLS_DIR, "douyin-open-cli");
    const tmpSkill = join(MANAGED_SKILLS_DIR, `.douyin-open-cli.${randomUUID()}.tmp`);
    cpSync(srcSkill, tmpSkill, { recursive: true });
    writeFileSync(join(tmpSkill, ".douyin-open-cli-managed"), `donebot-${version}\n`, { mode: 0o600 });
    rmSync(destSkill, { recursive: true, force: true });
    renameSync(tmpSkill, destSkill);

    writeFileSync(
      join(MANAGED_BIN_DIR, ".douyin-open-cli-install"),
      `${OFFICIAL_RELEASE_BASE}\n${MANAGED_SKILLS_DIR}\n`,
      { mode: 0o600 },
    );
    return destBin;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

async function ensureCliBinary() {
  if (CUSTOM_CLI_PATH) {
    if (!isFile(CUSTOM_CLI_PATH)) {
      throw new Error(`未找到指定的 douyin-open-cli 可执行文件：${CUSTOM_CLI_PATH}`);
    }
    return CUSTOM_CLI_PATH;
  }
  const existing = resolveCliBinary();
  if (existing) return existing;
  if (!installPromise) {
    installPromise = downloadAndInstallManagedCli().finally(() => {
      installPromise = null;
    });
  }
  return installPromise;
}

function parseJsonFromStdout(stdout) {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const lastBrace = trimmed.lastIndexOf("\n{");
    if (lastBrace >= 0) {
      try {
        return JSON.parse(trimmed.slice(lastBrace + 1));
      } catch {}
    }
  }
  return null;
}

async function runDouyinCliRaw(args, options = {}) {
  const bin = options.bin || (await ensureCliBinary());
  const authDir = resolveAuthDir();
  const childEnv = { ...process.env };
  if (!childEnv.METRICS_LOG_LEVEL) childEnv.METRICS_LOG_LEVEL = "none";
  if (authDir) {
    childEnv.DOUYIN_OPEN_CLI_AUTH_DIR = authDir;
  } else {
    delete childEnv.DOUYIN_OPEN_CLI_AUTH_DIR;
  }

  const isJs = /\.(?:m?js|cjs)$/iu.test(bin);
  const cmd = isJs ? process.execPath : bin;
  const spawnArgs = isJs ? [bin, ...args] : args;
  const timeoutMs = Math.min(Math.max(Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS, 5_000), MAX_TIMEOUT_MS);

  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(cmd, spawnArgs, {
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGTERM"); } catch {}
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      if (stdout.length < MAX_STDOUT_BYTES) stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < MAX_STDERR_BYTES) stderr += chunk.toString("utf8");
    });
    child.once("error", (err) => {
      clearTimeout(timer);
      rejectPromise(new Error(`启动 douyin-open-cli 失败：${err.message}`));
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        const hint = options.isWrite
          ? "写入命令超时，结果尚未确认。严禁直接重复提交，请先调用只读查询命令核实实际状态。"
          : `douyin-open-cli 命令执行超时（>${Math.round(timeoutMs / 1000)}s）。`;
        resolvePromise({
          ok: false,
          timedOut: true,
          exitCode: code,
          error: { code: options.isWrite ? "WRITE_OUTCOME_UNKNOWN" : "REQUEST_TIMEOUT", message: hint },
          ...(stderr.trim() ? { stderr: stderr.trim().slice(0, 1200) } : {}),
        });
        return;
      }
      const parsed = parseJsonFromStdout(stdout);
      if (parsed && typeof parsed === "object") {
        resolvePromise({
          ...scrubSensitive(parsed),
          ...(code !== 0 ? { exitCode: code } : {}),
          ...(stderr.trim() && options.includeStderr ? { stderr: stderr.trim().slice(0, 1200) } : {}),
        });
        return;
      }
      if (code === 0) {
        resolvePromise({ ok: true, output: stdout.trim() });
        return;
      }
      resolvePromise({
        ok: false,
        exitCode: code,
        error: {
          code: "CLI_EXIT_ERROR",
          message: (stderr.trim() || stdout.trim() || `退出码 ${code}`).slice(0, 1200),
        },
      });
    });
  });
}

async function readCliVersion(bin) {
  try {
    const res = await runDouyinCliRaw(["--version"], { bin, timeoutMs: 8_000 });
    const raw = typeof res.output === "string"
      ? res.output
      : String(res.version || res.data?.version || "");
    const firstLine = raw.split(/\r?\n/u)[0]?.trim() || "";
    return firstLine || undefined;
  } catch {
    return undefined;
  }
}

function extractNickname(profileRes) {
  const candidates = [
    profileRes?.data?.nickname,
    profileRes?.data?.Nickname,
    profileRes?.data?.user?.nickname,
    profileRes?.data?.UserInfo?.Nickname,
    profileRes?.data?.data?.nickname,
    profileRes?.nickname,
  ];
  for (const val of candidates) {
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return undefined;
}

function isAuthLoggedIn(statusRes) {
  const data = statusRes?.data && typeof statusRes.data === "object" ? statusRes.data : statusRes;
  if (!data || typeof data !== "object") return false;
  if (data.logged_in === true || data.loggedIn === true || data.authenticated === true) return true;
  if (typeof data.credential_status === "string" && data.credential_status.toLowerCase() === "valid") return true;
  return false;
}

async function fetchNicknameBestEffort(bin) {
  try {
    const res = await runDouyinCliRaw(["user", "profile", "--output", "json"], { bin, timeoutMs: 12_000 });
    return extractNickname(res);
  } catch {
    return undefined;
  }
}

function extractMarkdownHeadings(content) {
  const headings = [];
  for (const line of content.split(/\r?\n/u)) {
    const m = /^(#{1,3})\s+(.+)$/u.exec(line);
    if (m) headings.push(`${"  ".repeat(m[1].length - 1)}- ${m[2].trim()}`);
  }
  return headings;
}

function extractMarkdownSections(content, query) {
  const needle = query.trim().toLowerCase();
  const lines = content.split(/\r?\n/u);
  const blocks = [];
  let current = null;
  for (const line of lines) {
    const m = /^(#{1,3})\s+(.+)$/u.exec(line);
    if (m) {
      if (current) blocks.push(current);
      current = { level: m[1].length, title: m[2].trim(), lines: [line] };
    } else if (current) {
      current.lines.push(line);
    }
  }
  if (current) blocks.push(current);

  const matched = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (!b.title.toLowerCase().includes(needle)) continue;
    const collected = [...b.lines];
    for (let j = i + 1; j < blocks.length && blocks[j].level > b.level; j++) {
      collected.push(...blocks[j].lines);
    }
    matched.push(collected.join("\n"));
  }
  return matched;
}

function handleDouyinGuide(args) {
  const topicRaw = typeof args.topic === "string" && args.topic.trim() ? args.topic.trim() : "index";
  const relPath = GUIDE_TOPICS[topicRaw];
  if (!relPath) {
    throw new Error(`未知的指南主题：${topicRaw}。可选值：${Object.keys(GUIDE_TOPICS).join(", ")}`);
  }
  const skillDir = resolveSkillDir();
  if (!skillDir) {
    return {
      topic: topicRaw,
      availableTopics: Object.keys(GUIDE_TOPICS),
      installed: false,
      note: "尚未在本地检测到官方 douyin-open-cli 随包文档目录。请先调用 douyin_status（会自动下载校验官方包）或在 MCP 市场弹窗中点击一键安装。",
    };
  }
  const fullPath = resolve(join(skillDir, relPath));
  const rel = relative(resolve(skillDir), fullPath);
  if (!rel || rel.startsWith("..") || isAbsolute(rel) || !isFile(fullPath)) {
    throw new Error(`官方技能目录中未找到文档：${relPath}`);
  }
  const content = readFileSync(fullPath, "utf8");
  const sectionQuery = typeof args.section === "string" ? args.section.trim() : "";

  if (sectionQuery) {
    const matches = extractMarkdownSections(content, sectionQuery);
    if (matches.length === 0) {
      return {
        topic: topicRaw,
        section: sectionQuery,
        matched: false,
        message: `在 ${relPath} 中未找到标题包含 "${sectionQuery}" 的章节，请从以下目录中选择关键词：`,
        outline: extractMarkdownHeadings(content).join("\n"),
      };
    }
    const joined = matches.join("\n\n---\n\n");
    const truncated = joined.length > GUIDE_SECTION_LIMIT;
    return {
      topic: topicRaw,
      section: sectionQuery,
      matched: true,
      truncated,
      content: truncated
        ? `${joined.slice(0, GUIDE_SECTION_LIMIT)}\n\n[已按上限截断，请使用更精确的 section 子标题关键词查询]`
        : joined,
    };
  }

  if (content.length > GUIDE_INLINE_LIMIT) {
    return {
      topic: topicRaw,
      totalChars: content.length,
      truncated: true,
      hint: `该官方文档共 ${content.length} 字符，已返回完整目录大纲与前 ${GUIDE_OVERVIEW_CHARS} 字符总览。请传入 section（标题关键词，如 "avatar create"、"high-code-avatar"、"video publish"）按需读取具体章节。`,
      outline: extractMarkdownHeadings(content).join("\n"),
      content: content.slice(0, GUIDE_OVERVIEW_CHARS),
    };
  }

  return {
    topic: topicRaw,
    totalChars: content.length,
    truncated: false,
    content,
  };
}

async function handleDouyinStatus(args) {
  const bin = await ensureCliBinary();
  const version = await readCliVersion(bin);
  const authDir = resolveAuthDir();
  const statusRes = await runDouyinCliRaw(["auth", "status", "--output", "json"], { bin, timeoutMs: 12_000 });
  const loggedIn = isAuthLoggedIn(statusRes);
  const nickname = loggedIn ? await fetchNicknameBestEffort(bin) : undefined;
  let updateCheck;
  if (args.check_update === true) {
    updateCheck = await runDouyinCliRaw(["self", "update", "--check", "--output", "json"], { bin, timeoutMs: 20_000 });
  }
  return {
    installed: true,
    binaryPath: bin,
    skillDir: resolveSkillDir(),
    ...(version ? { version } : {}),
    profile: RAW_PROFILE,
    authStorage: authDir ? "isolated" : "system",
    loggedIn,
    ...(nickname ? { nickname } : {}),
    auth: statusRes,
    ...(updateCheck ? { updateCheck } : {}),
  };
}

function runSerializedComplete(fn) {
  const next = completeQueue.then(fn, fn);
  completeQueue = next.then(() => {}, () => {});
  return next;
}

async function handleDouyinAuth(args) {
  const action = String(args.action || "status").trim().toLowerCase();
  if (action === "status") {
    return handleDouyinStatus({ check_update: false });
  }
  const bin = await ensureCliBinary();
  if (action === "begin") {
    const cliArgs = ["auth", "login", "--begin", "--output", "json"];
    if (args.force === true) cliArgs.push("--force");
    const res = await runDouyinCliRaw(cliArgs, { bin, timeoutMs: 25_000 });
    const data = res?.data && typeof res.data === "object" ? res.data : {};
    const status = String(data.status || "").toLowerCase();
    const nickname = status === "success" ? await fetchNicknameBestEffort(bin) : undefined;
    return {
      action: "begin",
      profile: RAW_PROFILE,
      noticeUrl: OFFICIAL_NOTICE_URL,
      ...(nickname ? { nickname } : {}),
      ...(status === "pending"
        ? {
            displayGuidance:
              `请用抖音「扫一扫」扫描二维码完成登录。使用前请阅读[CLI使用说明](${OFFICIAL_NOTICE_URL})并知悉可能风险，完成后回复「已确认」，再调用 douyin_auth({ action: "complete" }) 核对结果。`,
          }
        : {}),
      result: res,
    };
  }
  if (action === "complete") {
    return runSerializedComplete(async () => {
      const res = await runDouyinCliRaw(["auth", "login", "--complete", "--output", "json"], { bin, timeoutMs: 25_000 });
      const data = res?.data && typeof res.data === "object" ? res.data : {};
      const confirmed = res?.ok === true && (data.status === "success" || data.logged_in === true || data.status === "confirmed");
      const nickname = confirmed ? await fetchNicknameBestEffort(bin) : undefined;
      return {
        action: "complete",
        profile: RAW_PROFILE,
        confirmed,
        ...(nickname ? { nickname } : {}),
        result: res,
      };
    });
  }
  if (action === "logout") {
    const res = await runDouyinCliRaw(["auth", "logout", "--output", "json"], { bin, timeoutMs: 15_000 });
    return {
      action: "logout",
      profile: RAW_PROFILE,
      result: res,
    };
  }
  throw new Error(`不支持的授权操作：${action}。可选值：status、begin、complete、logout。`);
}

function containsForbiddenText(value) {
  if (value === null || value === undefined) return null;
  const serialized = typeof value === "string" ? value : JSON.stringify(value);
  if (/--debug-unsafe/iu.test(serialized)) return "--debug-unsafe";
  if (/\bim_group_chat\b/iu.test(serialized)) return "im_group_chat";
  return null;
}

function classifyCommand(cmdTokens, flags) {
  const lower = cmdTokens.map((t) => t.toLowerCase());
  const joined = lower.join(" ");
  if (lower[0] === "help" || flags.help === true || flags.h === true) {
    return { kind: "read", key: "help", skipOutputFlag: true };
  }
  if (joined === "auth login" || (lower[0] === "auth" && lower[1] === "login")) {
    throw new Error("为防止交互式阻塞挂起，禁止通过 douyin_cli 直接运行 auth login。请改用 douyin_auth 工具（action: \"begin\" -> \"complete\"）。");
  }
  if (joined === "self update") {
    if (flags.check === true) {
      return { kind: "read", key: "self update --check", skipOutputFlag: false };
    }
    return { kind: "write", key: "self update", skipOutputFlag: false, omitYesFlag: true };
  }
  if (READ_ONLY_COMMANDS.has(joined)) {
    return { kind: "read", key: joined, skipOutputFlag: false };
  }
  return {
    kind: "write",
    key: joined,
    skipOutputFlag: false,
    omitYesFlag: WRITE_COMMANDS_WITHOUT_YES_FLAG.has(joined),
  };
}

async function handleDouyinCli(args) {
  if (!Array.isArray(args.command) || args.command.length === 0) {
    throw new Error("缺少 command 参数（例如 [\"video\", \"list\"] 或 [\"search\", \"video\"]）。");
  }
  const cmdTokens = [];
  for (const raw of args.command) {
    const token = String(raw ?? "").trim();
    if (!token) continue;
    const forbidden = containsForbiddenText(token);
    if (forbidden) throw new Error(`安全护栏已拦截禁止使用的参数或场景：${forbidden}`);
    if (token.startsWith("-")) {
      throw new Error(`请将命令行选项 "${token}" 放入 flags 对象，command 仅填子命令路径（如 ["video", "list"]）。`);
    }
    if (!SAFE_TOKEN.test(token)) {
      throw new Error(`非法的子命令名："${token}"。`);
    }
    cmdTokens.push(token);
  }
  if (cmdTokens.length === 0) {
    throw new Error("command 不能为空。");
  }

  const rawFlags = args.flags && typeof args.flags === "object" && !Array.isArray(args.flags)
    ? args.flags
    : {};
  const cleanFlags = {};
  for (const [k, v] of Object.entries(rawFlags)) {
    const name = k.replace(/^--?/u, "").trim();
    if (!name || !SAFE_FLAG_NAME.test(name)) {
      throw new Error(`非法的 flag 名称："${k}"。`);
    }
    const lowerName = name.toLowerCase();
    if (lowerName === "debug-unsafe") {
      throw new Error("安全护栏已无条件禁止 --debug-unsafe。");
    }
    if (lowerName === "yes" || lowerName === "y" || lowerName === "output" || lowerName === "dry-run" || lowerName === "data") {
      continue;
    }
    const forbiddenVal = containsForbiddenText(v);
    if (forbiddenVal) {
      throw new Error(`安全护栏已拦截禁止使用的参数值：${forbiddenVal}`);
    }
    cleanFlags[name] = v;
  }

  if (args.data !== undefined && args.data !== null) {
    const forbiddenData = containsForbiddenText(args.data);
    if (forbiddenData) {
      throw new Error(`安全护栏已拦截禁止使用的载荷字段/场景：${forbiddenData}`);
    }
  }

  const meta = classifyCommand(cmdTokens, cleanFlags);
  const dryRun = args.dry_run === true;
  const confirmWrite = args.confirm_write === true;

  if (meta.kind === "write" && !dryRun && !confirmWrite) {
    throw new Error(JSON.stringify({
      ok: false,
      blocked: true,
      code: "WRITE_CONFIRMATION_REQUIRED",
      command: meta.key,
      message: `命令 "${meta.key}" 属于写入/变更操作，严禁未经用户确认直接执行。请先向用户清楚展示真实目标账号、文件路径、最终标题/文案、评论内容或分身改动方案，取得用户明确同意后再传 confirm_write: true 执行；也可先传 dry_run: true 进行本地预览。`,
    }, null, 2));
  }

  const cliArgs = [...cmdTokens];
  for (const [name, value] of Object.entries(cleanFlags)) {
    const flag = name.length === 1 ? `-${name}` : `--${name}`;
    if (value === undefined || value === null) continue;
    if (typeof value === "boolean") {
      if (value) {
        cliArgs.push(flag);
      } else if (name.length > 1) {
        cliArgs.push(`${flag}=false`);
      }
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        const s = String(item ?? "");
        if (s !== "") cliArgs.push(flag, s);
      }
      continue;
    }
    cliArgs.push(flag, String(value));
  }

  let tempDir = null;
  try {
    if (args.data !== undefined && args.data !== null) {
      let jsonStr;
      if (typeof args.data === "string") {
        const trimmed = args.data.trim();
        let parsed;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          throw new Error("data 字符串必须是合法的单个 JSON 对象。");
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("data 必须是 JSON 对象。");
        }
        jsonStr = trimmed;
      } else if (typeof args.data === "object" && !Array.isArray(args.data)) {
        jsonStr = JSON.stringify(args.data);
      } else {
        throw new Error("data 必须是 JSON 对象或 JSON 对象字符串。");
      }
      const buf = Buffer.from(jsonStr, "utf8");
      if (buf.byteLength > MAX_DATA_BYTES) {
        throw new Error("data JSON 体积超过 1 MiB 上限。");
      }
      tempDir = mkdtempSync(join(tmpdir(), "donebot-douyin-data-"));
      const dataFile = join(tempDir, "payload.json");
      writeFileSync(dataFile, buf, { mode: 0o600 });
      cliArgs.push("--data", `@${dataFile}`);
    }

    if (dryRun && !meta.skipOutputFlag) {
      cliArgs.push("--dry-run");
    } else if (meta.kind === "write" && confirmWrite && !meta.omitYesFlag) {
      cliArgs.push("--yes");
    }

    if (!meta.skipOutputFlag) {
      cliArgs.push("--output", "json");
    }

    const bin = await ensureCliBinary();
    return await runDouyinCliRaw(cliArgs, {
      bin,
      timeoutMs: args.timeout_ms,
      isWrite: meta.kind === "write" && !dryRun,
      includeStderr: true,
    });
  } finally {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  }
}

const TOOLS = [
  {
    name: "douyin_guide",
    description:
      "按需读取抖音官方 douyin-open-cli 随包附带的 SKILL.md 与 references/*.md 文档（L0 只读）。在调用不熟悉的子命令（尤其是 video publish、avatar、high-code-avatar）前请先调用本工具获取真实字段与流程规范。",
    inputSchema: {
      type: "object",
      properties: {
        topic: {
          type: "string",
          enum: Object.keys(GUIDE_TOPICS),
          description: "文档主题：index（全部命令总览）、auth、video/read、video/publish、search、comment、user、history、avatar、cli。",
          default: "index",
        },
        section: {
          type: "string",
          description: "可选章节标题关键词（如 'avatar create'、'high-code-avatar'、'video publish'、'能力全景'），用于从长文档精确提取对应段落。",
        },
      },
    },
  },
  {
    name: "douyin_status",
    description:
      "检查 douyin-open-cli 安装状态、版本、当前 profile 登录态、已授权抖音账号昵称、有效期及缺失 scope（L0 只读）；支持可选检查官方更新。",
    inputSchema: {
      type: "object",
      properties: {
        check_update: {
          type: "boolean",
          description: "是否顺带检查官方 CLI 新版本（self update --check）。",
          default: false,
        },
      },
    },
  },
  {
    name: "douyin_auth",
    description:
      "非阻塞管理抖音个人号扫码授权（begin 生成二维码 PNG → 用户扫码后回复已确认 → complete 核验授权；以及 status / logout）。绝不阻塞终端。",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: ["status", "begin", "complete", "logout"],
          description: "授权动作：status 查询状态，begin 发起扫码并获取二维码路径，complete 核对扫码结果，logout 退出并清理本地登录态。",
        },
        force: {
          type: "boolean",
          description: "仅 action=begin 时有效：强制重新发码授权（如权限范围变更或需换号时使用）。",
          default: false,
        },
      },
    },
  },
  {
    name: "douyin_cli",
    description:
      "受控执行抖音官方 douyin-open-cli 子命令（作品查询/文稿解析/上传投稿、V3 全域搜索/图搜、评论查询/回复、资料与收藏喜欢、观看/搜索历史、AI 分身官方托管与高代码定制）。强制 --output json、自动以无 BOM 临时文件传递 --data、禁止阻塞 auth login 与 --debug-unsafe，所有写入命令必须先 dry_run 预览或获用户明确确认后传 confirm_write: true。",
    inputSchema: {
      type: "object",
      required: ["command"],
      properties: {
        command: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          description: "子命令路径数组，例如 ['video', 'list']、['video', 'text']、['search', 'video']、['avatar', 'biz', 'list']。",
        },
        flags: {
          type: "object",
          description: "命令行快捷选项键值对（不含 '--' 前缀，例如 { count: 10 } 或 { 'video-id': '123' }）。禁止传入 yes/output/debug-unsafe。",
          additionalProperties: true,
        },
        data: {
          description: "完整原始 OpenAPI JSON 对象（或 JSON 字符串，上限 1 MiB），自动写入无 BOM 临时文件并通过 --data @FILE 传递。",
        },
        dry_run: {
          type: "boolean",
          description: "可选：传 true 进行本地预览（--dry-run），不实际向抖音提交写入。",
          default: false,
        },
        confirm_write: {
          type: "boolean",
          description: "写入/变更类子命令必填：仅在向用户列明真实目标账号、文件、文案或分身改动并获明确同意后设为 true。",
          default: false,
        },
        timeout_ms: {
          type: "integer",
          minimum: 5000,
          maximum: 600000,
          description: "可选超时毫秒数（默认 90000，视频上传等耗时操作可适当调大）。",
        },
      },
    },
  },
];

async function verifyOnInit() {
  const bin = await ensureCliBinary();
  const status = await runDouyinCliRaw(["auth", "status", "--output", "json"], { bin, timeoutMs: 12_000 });
  if (!isAuthLoggedIn(status)) {
    throw new Error(
      "当前抖音账号尚未完成扫码登录（或单日授权已过期），请先在上方点击「生成抖音登录二维码」用手机抖音扫一扫确认后再进行连通测试。",
    );
  }
}

async function callTool(name, args) {
  switch (name) {
    case "douyin_guide":
      return handleDouyinGuide(args);
    case "douyin_status":
      return handleDouyinStatus(args);
    case "douyin_auth":
      return handleDouyinAuth(args);
    case "douyin_cli":
      return handleDouyinCli(args);
    default:
      throw new Error(`未知工具：${name}`);
  }
}

async function handleRequest(msg) {
  const id = msg.id;
  const method = msg.method;
  if (method === "notifications/initialized" || method === "notifications/cancelled") return;
  if (method === "ping") {
    sendResult(id, {});
    return;
  }
  if (method === "initialize") {
    if (VERIFY_ON_INIT) {
      try {
        await verifyOnInit();
      } catch (err) {
        sendError(id, -32000, err instanceof Error ? err.message : String(err));
        return;
      }
    }
    sendResult(id, {
      protocolVersion: msg.params?.protocolVersion || DEFAULT_PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
    });
    return;
  }
  if (method === "tools/list") {
    sendResult(id, { tools: TOOLS });
    return;
  }
  if (method === "tools/call") {
    try {
      const result = await callTool(msg.params?.name, msg.params?.arguments || {});
      sendResult(id, toolSuccess(result));
    } catch (err) {
      sendResult(id, toolError(err));
    }
    return;
  }
  if (id !== undefined && id !== null) {
    sendError(id, -32601, `Method not found: ${method}`);
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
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
  if (!parsed || typeof parsed !== "object" || typeof parsed.method !== "string") {
    if (parsed && parsed.id !== undefined) sendError(parsed.id, -32600, "Invalid Request");
    return;
  }
  void handleRequest(parsed);
});
