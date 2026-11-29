#!/usr/bin/env node
// DoneBot Managed MCP Server: GitHub + Daily Trending Hub
// Zero external dependencies; requires Node.js >= 20.
// Protocol: MCP JSON-RPC 2.0 over stdio (newline-delimited JSON).

import { createInterface } from "node:readline";

const SERVER_NAME = "donebot-github-hub-mcp";
const SERVER_VERSION = "1.0.0";
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const REQUEST_TIMEOUT_MS = 20_000;
const USER_AGENT = "DoneBot-GitHub-Hub-MCP/1.0.0";

const GITHUB_TOKEN = (process.env.GITHUB_TOKEN || "").trim();
const API_BASE_URL = ((process.env.GITHUB_API_BASE_URL || "https://api.github.com").trim() || "https://api.github.com").replace(/\/+$/, "");
const TRENDING_BASE_URL = ((process.env.GITHUB_TRENDING_URL || "https://github.com/trending").trim() || "https://github.com/trending").replace(/\/+$/, "");

function sanitizeText(input) {
  let out = String(input ?? "");
  if (GITHUB_TOKEN && GITHUB_TOKEN.length >= 4) {
    out = out.split(GITHUB_TOKEN).join("[REDACTED]");
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, "Bearer [REDACTED]");
  out = out.replace(/\btoken\s+[A-Za-z0-9._\-+/=]+/gi, "token [REDACTED]");
  out = out.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{10,}\b/g, "[REDACTED]");
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{10,}\b/g, "[REDACTED]");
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

function validateUrl(label, raw) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${label} 地址格式无效：${sanitizeText(raw)}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${label} 仅支持 http:// 或 https:// 协议。`);
  }
}

async function fetchWithTimeout(url, options = {}, sourceLabel = "GitHub") {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    const rawText = await res.text();
    return { status: res.status, ok: res.ok, headers: res.headers, rawText };
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new Error(`${sourceLabel} 请求超时（>${REQUEST_TIMEOUT_MS / 1000}s），请检查网络连接。`);
    }
    throw new Error(`${sourceLabel} 网络请求失败：${sanitizeText(err instanceof Error ? err.message : String(err))}`);
  } finally {
    clearTimeout(timer);
  }
}

async function callGitHubApi({ method = "GET", path, query, body, allowNotFound = false }) {
  validateUrl("GITHUB_API_BASE_URL", API_BASE_URL);
  const sp = new URLSearchParams();
  if (query && typeof query === "object") {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && v !== "") {
        sp.set(k, String(v));
      }
    }
  }
  const qs = sp.toString();
  const url = `${API_BASE_URL}${path}${qs ? `?${qs}` : ""}`;

  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": USER_AGENT,
  };
  if (GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${GITHUB_TOKEN}`;
  }
  const fetchOpts = { method, headers };
  if (body !== undefined && body !== null && method !== "GET") {
    headers["Content-Type"] = "application/json; charset=utf-8";
    fetchOpts.body = JSON.stringify(body);
  }

  const res = await fetchWithTimeout(url, fetchOpts, "GitHub API");
  if (allowNotFound && res.status === 404) {
    return { notFound: true, data: null };
  }

  let parsed = null;
  if (res.rawText) {
    try {
      parsed = JSON.parse(res.rawText);
    } catch {
      parsed = { message: res.rawText };
    }
  }

  if (!res.ok) {
    const apiMsg = parsed && typeof parsed === "object" && parsed.message ? parsed.message : res.rawText;
    if (res.status === 401) {
      throw new Error(`GitHub 鉴权失败（HTTP 401）：${sanitizeText(apiMsg || "Bad credentials")}。请检查 GITHUB_TOKEN 是否有效或已过期。`);
    }
    if (res.status === 403 && /rate limit/i.test(String(apiMsg || ""))) {
      throw new Error("GitHub 公共 API 触发频率限制（HTTP 403），建议选填个人 GITHUB_TOKEN（PAT）将配额从 60 次/小时提升至 5000 次/小时。");
    }
    throw new Error(`GitHub API 返回错误（HTTP ${res.status}）：${sanitizeText(apiMsg || "请求失败")}`);
  }

  return { notFound: false, data: parsed };
}

async function verifyOnInit() {
  validateUrl("GITHUB_API_BASE_URL", API_BASE_URL);
  validateUrl("GITHUB_TRENDING_URL", TRENDING_BASE_URL);
  if (!GITHUB_TOKEN) {
    // No token configured: allow zero-key mode directly for Trending & public repos.
    return { mode: "public" };
  }
  const { data } = await callGitHubApi({ method: "GET", path: "/user" });
  return { mode: "authenticated", login: data?.login || "" };
}

function parseOwnerRepo(ownerInput, repoInput) {
  let owner = String(ownerInput || "").trim();
  let repo = String(repoInput || "").trim();

  if (repo.startsWith("http://") || repo.startsWith("https://")) {
    try {
      const u = new URL(repo);
      const parts = u.pathname.split("/").filter(Boolean);
      if (parts.length >= 2) {
        owner = parts[0];
        repo = parts[1].replace(/\.git$/i, "");
      }
    } catch {
      // Fall through to validation error
    }
  } else if (repo.includes("/") && !owner) {
    const parts = repo.split("/").filter(Boolean);
    if (parts.length >= 2) {
      owner = parts[0];
      repo = parts[1].replace(/\.git$/i, "");
    }
  }

  if (!owner || !repo) {
    throw new Error("请提供有效的仓库归属与名称（如 owner=\"vercel\", repo=\"next.js\" 或 repo=\"vercel/next.js\"）。");
  }
  if (!/^[A-Za-z0-9._-]+$/.test(owner) || !/^[A-Za-z0-9._-]+$/.test(repo)) {
    throw new Error("owner 或 repo 包含非法字符。");
  }
  return { owner, repo };
}

function decodeHtmlEntities(raw) {
  if (!raw) return "";
  return String(raw)
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function stripHtmlTags(raw) {
  return decodeHtmlEntities(String(raw || "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

function parseIntLoose(raw) {
  const m = String(raw || "").replace(/,/g, "").match(/\d+/);
  return m ? Number.parseInt(m[0], 10) : 0;
}

function parseTrendingHtml(html, limit) {
  const articles = [];
  const articleRe = /<article\b[^>]*class="[^"]*\bBox-row\b[^"]*"[^>]*>([\s\S]*?)<\/article>/gi;
  let m;
  while ((m = articleRe.exec(html)) !== null) {
    articles.push(m[1]);
    if (articles.length >= limit) break;
  }

  const repos = [];
  for (const block of articles) {
    const h2Match = block.match(/<h2\b[^>]*>[\s\S]*?<a\b[^>]*href="\/([^"#?]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?<\/h2>/i);
    if (!h2Match) continue;
    const hrefPath = h2Match[1].replace(/^\/+|\/+$/g, "");
    const parts = hrefPath.split("/").filter(Boolean);
    if (parts.length < 2) continue;
    const owner = parts[0];
    const repo = parts[1];
    const fullName = `${owner}/${repo}`;

    const descMatch = block.match(/<p\b[^>]*>([\s\S]*?)<\/p>/i);
    const description = descMatch ? stripHtmlTags(descMatch[1]) : "";

    const langMatch = block.match(/<span\b[^>]*itemprop="programmingLanguage"[^>]*>([\s\S]*?)<\/span>/i);
    const language = langMatch ? stripHtmlTags(langMatch[1]) : "";

    const starsMatch = block.match(/<a\b[^>]*href="\/[^"]*\/stargazers"[^>]*>([\s\S]*?)<\/a>/i);
    const stars = starsMatch ? parseIntLoose(stripHtmlTags(starsMatch[1])) : 0;

    const forksMatch = block.match(/<a\b[^>]*href="\/[^"]*\/(?:forks|network\/members)"[^>]*>([\s\S]*?)<\/a>/i);
    const forks = forksMatch ? parseIntLoose(stripHtmlTags(forksMatch[1])) : 0;

    const periodMatch = block.match(/<span\b[^>]*class="[^"]*float-sm-right[^"]*"[^>]*>([\s\S]*?)<\/span>/i);
    const periodText = periodMatch ? stripHtmlTags(periodMatch[1]) : "";
    const starsInPeriod = parseIntLoose(periodText);

    const builtBy = [];
    const avatarRe = /alt="@([A-Za-z0-9-]+)"/g;
    let am;
    while ((am = avatarRe.exec(block)) !== null) {
      if (!builtBy.includes(am[1])) builtBy.push(am[1]);
    }

    repos.push({
      rank: repos.length + 1,
      full_name: fullName,
      owner,
      repo,
      url: `https://github.com/${fullName}`,
      description,
      language,
      stars,
      forks,
      stars_in_period: starsInPeriod,
      stars_in_period_label: periodText,
      built_by: builtBy,
    });
  }

  return repos;
}

const TOOLS = [
  {
    name: "github_trending",
    description: "抓取并解析 GitHub 每日/每周/每月热门开源项目 Trending 榜单，支持按编程语言筛选（免 Key，L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        language: {
          type: "string",
          description: "编程语言筛选（可选，如 typescript、python、go、rust、java，留空表示全部语言）",
        },
        since: {
          type: "string",
          enum: ["daily", "weekly", "monthly"],
          description: "榜单周期：daily（今日，默认）、weekly（本周）、monthly（本月）",
        },
        spoken_language_code: {
          type: "string",
          description: "自然语言筛选代码（可选，如 zh、en）",
        },
        limit: {
          type: "integer",
          description: "最多返回仓库数量（1-25，默认 15）",
          minimum: 1,
          maximum: 25,
        },
      },
    },
  },
  {
    name: "github_search_repos",
    description: "按关键词、语言或主题搜索 GitHub 开源仓库，返回 Star/Fork 数、简介与开源协议（L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: {
          type: "string",
          description: "搜索关键词或 GitHub 高级语法（如 \"mcp server language:go stars:>100\"）",
        },
        sort: {
          type: "string",
          enum: ["stars", "forks", "help-wanted-issues", "updated", "best-match"],
          description: "排序字段，默认 stars",
        },
        order: {
          type: "string",
          enum: ["desc", "asc"],
          description: "排序方向，默认 desc",
        },
        per_page: {
          type: "integer",
          description: "每页数量（1-30，默认 10）",
          minimum: 1,
          maximum: 30,
        },
        page: {
          type: "integer",
          description: "页码，默认 1",
          minimum: 1,
        },
      },
    },
  },
  {
    name: "github_get_repo_readme",
    description: "获取指定 GitHub 仓库元信息（Star/语言/协议/Topic）及解码后的 README 正文（L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["repo"],
      properties: {
        owner: {
          type: "string",
          description: "仓库所有者（若 repo 已写成 owner/name 或完整链接可省略）",
        },
        repo: {
          type: "string",
          description: "仓库名，支持 \"next.js\"、\"vercel/next.js\" 或完整 GitHub 仓库链接",
        },
        ref: {
          type: "string",
          description: "可选分支名、Tag 或 Commit SHA",
        },
        max_chars: {
          type: "integer",
          description: "README 最大返回字符数（500-50000，默认 12000）",
          minimum: 500,
          maximum: 50000,
        },
      },
    },
  },
  {
    name: "github_list_issues",
    description: "查询 GitHub 仓库的 Issue 与 Pull Request 列表，支持按状态、类型和标签筛选（L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["repo"],
      properties: {
        owner: {
          type: "string",
          description: "仓库所有者（若 repo 已写成 owner/name 可省略）",
        },
        repo: {
          type: "string",
          description: "仓库名或 owner/repo",
        },
        state: {
          type: "string",
          enum: ["open", "closed", "all"],
          description: "状态过滤，默认 open",
        },
        type: {
          type: "string",
          enum: ["all", "issue", "pr"],
          description: "条目类型：all（默认）、issue（仅 Issue）、pr（仅 Pull Request）",
        },
        labels: {
          type: "string",
          description: "按标签名过滤，多个用英文逗号分隔（可选）",
        },
        sort: {
          type: "string",
          enum: ["created", "updated", "comments"],
          description: "排序字段，默认 updated",
        },
        direction: {
          type: "string",
          enum: ["desc", "asc"],
          description: "排序方向，默认 desc",
        },
        per_page: {
          type: "integer",
          description: "每页数量（1-50，默认 20）",
          minimum: 1,
          maximum: 50,
        },
        page: {
          type: "integer",
          description: "页码，默认 1",
          minimum: 1,
        },
      },
    },
  },
  {
    name: "github_create_issue",
    description: "在指定 GitHub 仓库创建新 Issue（需配置具备 issues 写权限的 GITHUB_TOKEN，L1 写入）。",
    inputSchema: {
      type: "object",
      required: ["repo", "title"],
      properties: {
        owner: {
          type: "string",
          description: "仓库所有者（若 repo 已写成 owner/name 可省略）",
        },
        repo: {
          type: "string",
          description: "仓库名或 owner/repo",
        },
        title: {
          type: "string",
          description: "Issue 标题",
        },
        body: {
          type: "string",
          description: "Issue 正文内容（支持 Markdown，可选）",
        },
        labels: {
          type: "array",
          items: { type: "string" },
          description: "标签列表（可选）",
        },
        assignees: {
          type: "array",
          items: { type: "string" },
          description: "指派处理人 GitHub 用户名列表（可选）",
        },
      },
    },
  },
];

async function handleToolCall(name, args = {}) {
  switch (name) {
    case "github_trending": {
      validateUrl("GITHUB_TRENDING_URL", TRENDING_BASE_URL);
      const language = String(args.language || "").trim().toLowerCase();
      const since = ["daily", "weekly", "monthly"].includes(args.since) ? args.since : "daily";
      const spoken = String(args.spoken_language_code || "").trim();
      const limit = Math.max(1, Math.min(25, Number.isInteger(args.limit) ? args.limit : 15));

      const basePath = language ? `${TRENDING_BASE_URL}/${encodeURIComponent(language)}` : TRENDING_BASE_URL;
      const sp = new URLSearchParams({ since });
      if (spoken) sp.set("spoken_language_code", spoken);
      const url = `${basePath}?${sp.toString()}`;

      const res = await fetchWithTimeout(
        url,
        {
          method: "GET",
          headers: {
            Accept: "text/html,application/xhtml+xml",
            "User-Agent": USER_AGENT,
          },
        },
        "GitHub Trending",
      );
      if (!res.ok) {
        throw new Error(`抓取 GitHub Trending 失败（HTTP ${res.status}）：${sanitizeText(res.rawText.slice(0, 200))}`);
      }

      const repositories = parseTrendingHtml(res.rawText, limit);
      return toolSuccess({
        since,
        language: language || "all",
        total: repositories.length,
        source_url: url,
        repositories,
      });
    }

    case "github_search_repos": {
      const query = String(args.query || "").trim();
      if (!query) throw new Error("query 不能为空。");
      const sort = ["stars", "forks", "help-wanted-issues", "updated", "best-match"].includes(args.sort)
        ? args.sort
        : "stars";
      const order = args.order === "asc" ? "asc" : "desc";
      const perPage = Math.max(1, Math.min(30, Number.isInteger(args.per_page) ? args.per_page : 10));
      const page = Math.max(1, Number.isInteger(args.page) ? args.page : 1);

      const qParams = {
        q: query,
        order,
        per_page: perPage,
        page,
      };
      if (sort !== "best-match") qParams.sort = sort;

      const { data } = await callGitHubApi({
        method: "GET",
        path: "/search/repositories",
        query: qParams,
      });

      const items = Array.isArray(data?.items)
        ? data.items.map((r) => ({
            full_name: r.full_name || "",
            description: r.description || "",
            html_url: r.html_url || "",
            homepage: r.homepage || "",
            language: r.language || "",
            stargazers_count: r.stargazers_count ?? 0,
            forks_count: r.forks_count ?? 0,
            open_issues_count: r.open_issues_count ?? 0,
            topics: Array.isArray(r.topics) ? r.topics : [],
            license: r.license?.spdx_id || r.license?.name || "",
            default_branch: r.default_branch || "",
            updated_at: r.updated_at || "",
          }))
        : [];

      return toolSuccess({
        query,
        total_count: Number(data?.total_count ?? items.length),
        incomplete_results: Boolean(data?.incomplete_results),
        returned: items.length,
        items,
      });
    }

    case "github_get_repo_readme": {
      const { owner, repo } = parseOwnerRepo(args.owner, args.repo);
      const maxChars = Math.max(500, Math.min(50_000, Number.isInteger(args.max_chars) ? args.max_chars : 12_000));

      const { data: repoData } = await callGitHubApi({
        method: "GET",
        path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
      });

      const readmeRes = await callGitHubApi({
        method: "GET",
        path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/readme`,
        query: args.ref ? { ref: String(args.ref).trim() } : undefined,
        allowNotFound: true,
      });

      let readmeText = "";
      let readmePath = "";
      let readmeFound = false;
      if (!readmeRes.notFound && readmeRes.data && typeof readmeRes.data === "object") {
        readmeFound = true;
        readmePath = readmeRes.data.path || readmeRes.data.name || "README.md";
        const encoded = String(readmeRes.data.content || "");
        if (readmeRes.data.encoding === "base64" || encoded) {
          readmeText = Buffer.from(encoded.replace(/\s+/g, ""), "base64").toString("utf8");
        }
      }

      const totalChars = readmeText.length;
      const truncated = totalChars > maxChars;
      const finalReadme = truncated ? `${readmeText.slice(0, maxChars)}\n\n...[README 已截断，共 ${totalChars} 字符]` : readmeText;

      return toolSuccess({
        repository: {
          full_name: repoData?.full_name || `${owner}/${repo}`,
          description: repoData?.description || "",
          html_url: repoData?.html_url || `https://github.com/${owner}/${repo}`,
          homepage: repoData?.homepage || "",
          language: repoData?.language || "",
          stargazers_count: repoData?.stargazers_count ?? 0,
          forks_count: repoData?.forks_count ?? 0,
          open_issues_count: repoData?.open_issues_count ?? 0,
          default_branch: repoData?.default_branch || "",
          topics: Array.isArray(repoData?.topics) ? repoData.topics : [],
          license: repoData?.license?.spdx_id || repoData?.license?.name || "",
          created_at: repoData?.created_at || "",
          updated_at: repoData?.updated_at || "",
          pushed_at: repoData?.pushed_at || "",
        },
        readme_found: readmeFound,
        readme_path: readmePath,
        readme_total_chars: totalChars,
        readme_truncated: truncated,
        readme: finalReadme,
      });
    }

    case "github_list_issues": {
      const { owner, repo } = parseOwnerRepo(args.owner, args.repo);
      const state = ["open", "closed", "all"].includes(args.state) ? args.state : "open";
      const typeFilter = ["all", "issue", "pr"].includes(args.type) ? args.type : "all";
      const sort = ["created", "updated", "comments"].includes(args.sort) ? args.sort : "updated";
      const direction = args.direction === "asc" ? "asc" : "desc";
      const perPage = Math.max(1, Math.min(50, Number.isInteger(args.per_page) ? args.per_page : 20));
      const page = Math.max(1, Number.isInteger(args.page) ? args.page : 1);

      const { data } = await callGitHubApi({
        method: "GET",
        path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues`,
        query: {
          state,
          labels: args.labels ? String(args.labels).trim() : undefined,
          sort,
          direction,
          per_page: perPage,
          page,
        },
      });

      const rawList = Array.isArray(data) ? data : [];
      const items = rawList
        .map((it) => {
          const isPr = Boolean(it.pull_request);
          const kind = isPr ? "pr" : "issue";
          const body = String(it.body || "").trim();
          return {
            number: it.number,
            kind,
            title: it.title || "",
            state: it.state || "",
            author: it.user?.login || "",
            labels: Array.isArray(it.labels)
              ? it.labels.map((l) => (typeof l === "string" ? l : l?.name)).filter(Boolean)
              : [],
            comments: it.comments ?? 0,
            created_at: it.created_at || "",
            updated_at: it.updated_at || "",
            html_url: it.html_url || "",
            body_preview: body.length > 240 ? `${body.slice(0, 240)}…` : body,
          };
        })
        .filter((it) => typeFilter === "all" || it.kind === typeFilter);

      return toolSuccess({
        repository: `${owner}/${repo}`,
        state,
        type: typeFilter,
        returned: items.length,
        items,
      });
    }

    case "github_create_issue": {
      if (!GITHUB_TOKEN) {
        throw new Error("创建 GitHub Issue 需要配置 GITHUB_TOKEN（个人访问令牌 PAT，并勾选 repo 或 Issues 写权限）。");
      }
      const { owner, repo } = parseOwnerRepo(args.owner, args.repo);
      const title = String(args.title || "").trim();
      if (!title) throw new Error("Issue 标题 title 不能为空。");

      const bodyPayload = { title };
      if (args.body !== undefined && args.body !== null) {
        bodyPayload.body = String(args.body);
      }
      if (Array.isArray(args.labels) && args.labels.length > 0) {
        bodyPayload.labels = args.labels.map((l) => String(l).trim()).filter(Boolean);
      }
      if (Array.isArray(args.assignees) && args.assignees.length > 0) {
        bodyPayload.assignees = args.assignees.map((u) => String(u).trim()).filter(Boolean);
      }

      const { data } = await callGitHubApi({
        method: "POST",
        path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues`,
        body: bodyPayload,
      });

      return toolSuccess({
        created: true,
        repository: `${owner}/${repo}`,
        number: data?.number ?? null,
        title: data?.title || title,
        state: data?.state || "open",
        html_url: data?.html_url || "",
        labels: Array.isArray(data?.labels) ? data.labels.map((l) => (typeof l === "string" ? l : l?.name)).filter(Boolean) : [],
        assignees: Array.isArray(data?.assignees) ? data.assignees.map((u) => u?.login).filter(Boolean) : [],
        created_at: data?.created_at || "",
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
        await verifyOnInit();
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
