#!/usr/bin/env node
// DoneBot Managed MCP Server: Global Academic Paper Search & DOI Verification
// Sources: arXiv Atom API, Semantic Scholar Graph API, PubMed NCBI E-utilities, CrossRef REST API.
// Zero external dependencies; requires Node.js >= 20.
// Protocol: MCP JSON-RPC 2.0 over stdio (newline-delimited JSON).

import { createInterface } from "node:readline";

const SERVER_NAME = "donebot-academic-papers-mcp";
const SERVER_VERSION = "1.0.0";
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const REQUEST_TIMEOUT_MS = 20_000;
const USER_AGENT = "DoneBot-Academic-MCP/1.0.0 (https://donebot.cn; mailto:support@donebot.cn)";

const ARXIV_BASE_URL = ((process.env.ACADEMIC_ARXIV_BASE_URL || "https://export.arxiv.org").trim() || "https://export.arxiv.org").replace(/\/+$/, "");
const S2_BASE_URL = ((process.env.ACADEMIC_S2_BASE_URL || "https://api.semanticscholar.org").trim() || "https://api.semanticscholar.org").replace(/\/+$/, "");
const CROSSREF_BASE_URL = ((process.env.ACADEMIC_CROSSREF_BASE_URL || "https://api.crossref.org").trim() || "https://api.crossref.org").replace(/\/+$/, "");
const PUBMED_BASE_URL = ((process.env.ACADEMIC_PUBMED_BASE_URL || "https://eutils.ncbi.nlm.nih.gov").trim() || "https://eutils.ncbi.nlm.nih.gov").replace(/\/+$/, "");
const OPTIONAL_S2_KEY = (process.env.ACADEMIC_S2_API_KEY || "").trim();

function sanitizeText(input) {
  let out = String(input ?? "");
  if (OPTIONAL_S2_KEY && OPTIONAL_S2_KEY.length >= 4) {
    out = out.split(OPTIONAL_S2_KEY).join("[REDACTED]");
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, "Bearer [REDACTED]");
  out = out.replace(/(api[_-]?key|x-api-key)\s*[:=]\s*["']?[A-Za-z0-9._\-+/=]+["']?/gi, "$1=[REDACTED]");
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

function validateBaseUrls() {
  for (const [label, url] of [
    ["ACADEMIC_ARXIV_BASE_URL", ARXIV_BASE_URL],
    ["ACADEMIC_S2_BASE_URL", S2_BASE_URL],
    ["ACADEMIC_CROSSREF_BASE_URL", CROSSREF_BASE_URL],
    ["ACADEMIC_PUBMED_BASE_URL", PUBMED_BASE_URL],
  ]) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`${label} 地址格式无效：${sanitizeText(url)}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`${label} 仅支持 http:// 或 https:// 协议。`);
    }
  }
}

async function fetchWithTimeout(url, { headers = {}, sourceName = "学术接口" } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: {
        "User-Agent": USER_AGENT,
        ...headers,
      },
      signal: controller.signal,
    });
    const text = await res.text();
    return { status: res.status, ok: res.ok, text };
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new Error(`${sourceName} 请求超时（>${REQUEST_TIMEOUT_MS / 1000}s），请稍后重试或检查网络。`);
    }
    throw new Error(`${sourceName} 网络请求失败：${sanitizeText(err instanceof Error ? err.message : String(err))}`);
  } finally {
    clearTimeout(timer);
  }
}

function decodeXmlEntities(raw) {
  if (!raw) return "";
  return String(raw)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function cleanWhitespace(raw) {
  return decodeXmlEntities(raw).replace(/\s+/g, " ").trim();
}

function extractXmlTag(block, tagName) {
  const re = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, "i");
  const m = block.match(re);
  return m ? m[1] : "";
}

function extractAllXmlTags(block, tagName) {
  const re = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, "gi");
  const out = [];
  let m;
  while ((m = re.exec(block)) !== null) {
    out.push(m[1]);
  }
  return out;
}

function parseTagAttributes(attrString) {
  const attrs = {};
  const re = /([A-Za-z_][\w:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(attrString || "")) !== null) {
    attrs[m[1]] = decodeXmlEntities(m[2] !== undefined ? m[2] : m[3]);
  }
  return attrs;
}

function extractArxivId(idUrl) {
  const clean = cleanWhitespace(idUrl);
  const match = clean.match(/arxiv\.org\/abs\/(.+)$/i);
  return match ? match[1].trim() : clean;
}

function parseArxivAtomXml(xml) {
  const totalRaw = extractXmlTag(xml, "opensearch:totalResults") || extractXmlTag(xml, "totalResults");
  const totalResults = Number.parseInt(cleanWhitespace(totalRaw), 10);
  const entries = extractAllXmlTags(xml, "entry");

  const papers = entries.map((entry) => {
    const idUrl = cleanWhitespace(extractXmlTag(entry, "id"));
    const arxivId = extractArxivId(idUrl);
    const title = cleanWhitespace(extractXmlTag(entry, "title"));
    const summary = cleanWhitespace(extractXmlTag(entry, "summary"));
    const published = cleanWhitespace(extractXmlTag(entry, "published"));
    const updated = cleanWhitespace(extractXmlTag(entry, "updated"));
    const doi = cleanWhitespace(extractXmlTag(entry, "arxiv:doi"));
    const journalRef = cleanWhitespace(extractXmlTag(entry, "arxiv:journal_ref"));

    const authorBlocks = extractAllXmlTags(entry, "author");
    const authors = authorBlocks
      .map((ab) => cleanWhitespace(extractXmlTag(ab, "name")))
      .filter(Boolean);

    let pdfUrl = "";
    const linkRe = /<link\b([^>]*?)\/?>/gi;
    let lm;
    while ((lm = linkRe.exec(entry)) !== null) {
      const attrs = parseTagAttributes(lm[1]);
      if ((attrs.title === "pdf" || attrs.type === "application/pdf") && attrs.href) {
        pdfUrl = attrs.href;
        break;
      }
    }
    if (!pdfUrl && arxivId) {
      pdfUrl = `https://arxiv.org/pdf/${arxivId}.pdf`;
    }

    let primaryCategory = "";
    const primMatch = entry.match(/<arxiv:primary_category\b([^>]*?)\/?>/i);
    if (primMatch) {
      primaryCategory = parseTagAttributes(primMatch[1]).term || "";
    }

    const categories = [];
    const catRe = /<category\b([^>]*?)\/?>/gi;
    let cm;
    while ((cm = catRe.exec(entry)) !== null) {
      const term = parseTagAttributes(cm[1]).term;
      if (term && !categories.includes(term)) categories.push(term);
    }

    return {
      arxiv_id: arxivId,
      title,
      authors,
      published,
      updated,
      summary,
      primary_category: primaryCategory || categories[0] || "",
      categories,
      abs_url: idUrl || (arxivId ? `https://arxiv.org/abs/${arxivId}` : ""),
      pdf_url: pdfUrl,
      ...(doi ? { doi } : {}),
      ...(journalRef ? { journal_ref: journalRef } : {}),
    };
  });

  return {
    totalResults: Number.isFinite(totalResults) ? totalResults : papers.length,
    papers,
  };
}

function buildArxivSearchQuery(rawQuery, category) {
  const q = String(rawQuery || "").trim();
  if (!q) throw new Error("query 不能为空。");
  const hasFieldPrefix = /\b(?:ti|au|abs|co|jr|cat|rn|id|all):/i.test(q);
  let expr = hasFieldPrefix ? q : `all:${q}`;
  const cat = String(category || "").trim();
  if (cat) {
    expr = `(${expr}) AND cat:${cat}`;
  }
  return expr;
}

function normalizeDoi(rawDoi) {
  let doi = String(rawDoi || "").trim();
  doi = doi.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "");
  doi = doi.replace(/^doi:\s*/i, "");
  return doi.trim();
}

function formatCrossRefAuthors(authors) {
  if (!Array.isArray(authors)) return [];
  return authors
    .map((a) => {
      if (!a || typeof a !== "object") return "";
      if (a.name) return String(a.name).trim();
      const parts = [a.given, a.family].filter(Boolean).map((s) => String(s).trim());
      return parts.join(" ");
    })
    .filter(Boolean);
}

function formatApaAuthor(a) {
  if (a.name) return String(a.name).trim();
  const family = String(a.family || "").trim();
  const given = String(a.given || "").trim();
  if (!family) return given;
  const initials = given
    .split(/[\s-]+/)
    .filter(Boolean)
    .map((part) => `${part[0].toUpperCase()}.`)
    .join(" ");
  return initials ? `${family}, ${initials}` : family;
}

function formatGbtAuthor(a) {
  if (a.name) return String(a.name).trim();
  const family = String(a.family || "").trim();
  const given = String(a.given || "").trim();
  if (!family) return given;
  const initials = given
    .split(/[\s-]+/)
    .filter(Boolean)
    .map((part) => part[0].toUpperCase())
    .join(" ");
  return initials ? `${family} ${initials}` : family;
}

function extractCrossRefDate(msg) {
  const candidates = [msg["published-print"], msg["published-online"], msg.published, msg.issued, msg.created];
  for (const c of candidates) {
    const parts = c?.["date-parts"]?.[0];
    if (Array.isArray(parts) && parts.length > 0 && parts[0]) {
      const year = Number(parts[0]);
      const month = parts[1] ? String(parts[1]).padStart(2, "0") : "";
      const day = parts[2] ? String(parts[2]).padStart(2, "0") : "";
      const dateStr = [String(year), month, day].filter(Boolean).join("-");
      return { year: Number.isFinite(year) ? year : null, dateStr };
    }
  }
  return { year: null, dateStr: "" };
}

function buildCitations(meta, rawAuthors) {
  const yearStr = meta.published_year ? String(meta.published_year) : "n.d.";
  const title = meta.title || "Untitled";
  const venue = meta.container_title || meta.publisher || "";
  const volIssue = meta.volume
    ? meta.issue
      ? `${meta.volume}(${meta.issue})`
      : String(meta.volume)
    : "";
  const pages = meta.page || "";
  const doiUrl = `https://doi.org/${meta.doi}`;

  const authorArr = Array.isArray(rawAuthors) ? rawAuthors : [];
  let apaAuthors = "Unknown";
  if (authorArr.length === 1) {
    apaAuthors = formatApaAuthor(authorArr[0]);
  } else if (authorArr.length === 2) {
    apaAuthors = `${formatApaAuthor(authorArr[0])}, & ${formatApaAuthor(authorArr[1])}`;
  } else if (authorArr.length > 2) {
    const shown = authorArr.slice(0, 6).map(formatApaAuthor);
    apaAuthors = authorArr.length > 6
      ? `${shown.join(", ")}, ... ${formatApaAuthor(authorArr[authorArr.length - 1])}`
      : `${shown.slice(0, -1).join(", ")}, & ${shown[shown.length - 1]}`;
  }

  const apaVenueParts = [];
  if (venue) apaVenueParts.push(venue);
  if (volIssue) apaVenueParts.push(volIssue);
  if (pages) apaVenueParts.push(pages);
  const apa = `${apaAuthors} (${yearStr}). ${title}.${apaVenueParts.length ? ` ${apaVenueParts.join(", ")}.` : ""} ${doiUrl}`;

  let gbtAuthors = "佚名";
  if (authorArr.length > 0) {
    const firstThree = authorArr.slice(0, 3).map(formatGbtAuthor);
    gbtAuthors = authorArr.length > 3 ? `${firstThree.join(", ")}, 等` : firstThree.join(", ");
  }
  const typeTag = meta.type === "proceedings-article" ? "[C]" : meta.type === "book" ? "[M]" : "[J]";
  const gbtTail = [venue, yearStr, volIssue && pages ? `${volIssue}: ${pages}` : volIssue || pages].filter(Boolean).join(", ");
  const gbt7714 = `${gbtAuthors}. ${title}${typeTag}. ${gbtTail}. DOI:${meta.doi}.`;

  const firstFamily = (authorArr[0]?.family || authorArr[0]?.name || "paper").replace(/[^A-Za-z0-9]/g, "").toLowerCase() || "paper";
  const citeKey = `${firstFamily}${meta.published_year || ""}`;
  const bibAuthors = authorArr
    .map((a) => (a.name ? a.name : [a.family, a.given].filter(Boolean).join(", ")))
    .filter(Boolean)
    .join(" and ");
  const bibType = meta.type === "proceedings-article" ? "inproceedings" : "article";
  const venueField = bibType === "inproceedings" ? "booktitle" : "journal";
  const bibLines = [
    `@${bibType}{${citeKey},`,
    `  title = {${title}},`,
    bibAuthors ? `  author = {${bibAuthors}},` : "",
    venue ? `  ${venueField} = {${venue}},` : "",
    meta.published_year ? `  year = {${meta.published_year}},` : "",
    meta.volume ? `  volume = {${meta.volume}},` : "",
    meta.issue ? `  number = {${meta.issue}},` : "",
    pages ? `  pages = {${pages}},` : "",
    `  doi = {${meta.doi}}`,
    "}",
  ].filter(Boolean);

  return {
    apa,
    gbt7714,
    bibtex: bibLines.join("\n"),
  };
}

const TOOLS = [
  {
    name: "paper_search_arxiv",
    description: "检索 arXiv 预印本论文（计算机、数学、物理、AI、量化金融等），解析 Atom XML 返回标题、作者、日期、摘要与 PDF 链接（L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: {
          type: "string",
          description: "检索关键词或 arXiv 语法（如 \"attention is all you need\"、\"ti:diffusion\"、\"au:Hinton\"）",
        },
        category: {
          type: "string",
          description: "可选 arXiv 分类过滤，如 cs.AI、cs.CL、cs.CV、stat.ML、q-fin.TR",
        },
        max_results: {
          type: "integer",
          description: "返回论文条数（1-30，默认 10）",
          minimum: 1,
          maximum: 30,
        },
        start: {
          type: "integer",
          description: "分页偏移量，默认 0",
          minimum: 0,
        },
        sort_by: {
          type: "string",
          enum: ["relevance", "lastUpdatedDate", "submittedDate"],
          description: "排序方式，默认 relevance",
        },
        sort_order: {
          type: "string",
          enum: ["descending", "ascending"],
          description: "升降序，默认 descending",
        },
      },
    },
  },
  {
    name: "paper_search_semantic_scholar",
    description: "通过 Semantic Scholar 检索高引学术论文，返回引用数、发表期刊/顶会、年份、DOI 与开放获取 PDF（L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: {
          type: "string",
          description: "论文检索关键词（英文效果最佳）",
        },
        limit: {
          type: "integer",
          description: "返回条数（1-50，默认 10）",
          minimum: 1,
          maximum: 50,
        },
        offset: {
          type: "integer",
          description: "分页偏移量，默认 0",
          minimum: 0,
        },
        year: {
          type: "string",
          description: "发表年份过滤，如 \"2024\" 或 \"2021-2025\" 或 \"2023-\"（可选）",
        },
        min_citation_count: {
          type: "integer",
          description: "最低引用数门槛，便于筛选高引经典论文（可选）",
          minimum: 0,
        },
        fields_of_study: {
          type: "string",
          description: "学科过滤，如 \"Computer Science\"、\"Medicine\"（可选）",
        },
      },
    },
  },
  {
    name: "paper_search_pubmed",
    description: "通过 NCBI PubMed E-utilities 检索生物医学与临床文献，返回 PMID、期刊、作者、日期与 DOI（L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: {
          type: "string",
          description: "PubMed 检索词（支持布尔运算与 MeSH 术语，如 \"CRISPR AND cancer\"）",
        },
        max_results: {
          type: "integer",
          description: "返回文献数（1-30，默认 10）",
          minimum: 1,
          maximum: 30,
        },
        sort: {
          type: "string",
          enum: ["relevance", "pub_date"],
          description: "排序方式：relevance（相关度，默认）或 pub_date（最新发表）",
        },
        min_date: {
          type: "string",
          description: "起始发表日期，如 \"2022/01/01\" 或 \"2022\"（可选）",
        },
        max_date: {
          type: "string",
          description: "截止发表日期，如 \"2025/12/31\"（可选）",
        },
      },
    },
  },
  {
    name: "paper_verify_doi",
    description: "通过 CrossRef 权威库核验 DOI 真实性，返回完整文献元数据与 APA / GB/T 7714 / BibTeX 标准引用格式，防止编造虚假参考文献（L0 只读）。",
    inputSchema: {
      type: "object",
      required: ["doi"],
      properties: {
        doi: {
          type: "string",
          description: "待核验的 DOI（如 \"10.1038/nature14539\" 或完整 https://doi.org/... 链接）",
        },
      },
    },
  },
];

async function handleToolCall(name, args = {}) {
  switch (name) {
    case "paper_search_arxiv": {
      const searchQuery = buildArxivSearchQuery(args.query, args.category);
      const maxResults = Math.max(1, Math.min(30, Number.isInteger(args.max_results) ? args.max_results : 10));
      const start = Math.max(0, Number.isInteger(args.start) ? args.start : 0);
      const sortBy = ["relevance", "lastUpdatedDate", "submittedDate"].includes(args.sort_by)
        ? args.sort_by
        : "relevance";
      const sortOrder = ["descending", "ascending"].includes(args.sort_order)
        ? args.sort_order
        : "descending";

      const sp = new URLSearchParams({
        search_query: searchQuery,
        start: String(start),
        max_results: String(maxResults),
        sortBy,
        sortOrder,
      });
      const url = `${ARXIV_BASE_URL}/api/query?${sp.toString()}`;
      const res = await fetchWithTimeout(url, {
        headers: { Accept: "application/atom+xml, application/xml, text/xml" },
        sourceName: "arXiv API",
      });
      if (!res.ok) {
        throw new Error(`arXiv API 返回错误（HTTP ${res.status}）：${sanitizeText(res.text.slice(0, 300))}`);
      }
      const { totalResults, papers } = parseArxivAtomXml(res.text);
      return toolSuccess({
        source: "arxiv",
        query: searchQuery,
        total_results: totalResults,
        start,
        returned: papers.length,
        papers,
      });
    }

    case "paper_search_semantic_scholar": {
      const query = String(args.query || "").trim();
      if (!query) throw new Error("query 不能为空。");
      const limit = Math.max(1, Math.min(50, Number.isInteger(args.limit) ? args.limit : 10));
      const offset = Math.max(0, Number.isInteger(args.offset) ? args.offset : 0);

      const fields = [
        "paperId",
        "title",
        "authors",
        "year",
        "venue",
        "publicationVenue",
        "citationCount",
        "influentialCitationCount",
        "abstract",
        "externalIds",
        "url",
        "openAccessPdf",
        "publicationDate",
      ].join(",");

      const sp = new URLSearchParams({
        query,
        limit: String(limit),
        offset: String(offset),
        fields,
      });
      if (args.year && String(args.year).trim()) sp.set("year", String(args.year).trim());
      if (Number.isInteger(args.min_citation_count) && args.min_citation_count > 0) {
        sp.set("minCitationCount", String(args.min_citation_count));
      }
      if (args.fields_of_study && String(args.fields_of_study).trim()) {
        sp.set("fieldsOfStudy", String(args.fields_of_study).trim());
      }

      const headers = { Accept: "application/json" };
      if (OPTIONAL_S2_KEY) {
        headers["x-api-key"] = OPTIONAL_S2_KEY;
      }

      const url = `${S2_BASE_URL}/graph/v1/paper/search?${sp.toString()}`;
      const res = await fetchWithTimeout(url, { headers, sourceName: "Semantic Scholar API" });
      if (res.status === 429) {
        throw new Error("Semantic Scholar 免费公共接口触发限流（HTTP 429），请等待数秒后重试，或改用 paper_search_arxiv / paper_verify_doi。");
      }
      if (!res.ok) {
        throw new Error(`Semantic Scholar 返回错误（HTTP ${res.status}）：${sanitizeText(res.text.slice(0, 300))}`);
      }
      let data;
      try {
        data = JSON.parse(res.text);
      } catch {
        throw new Error("Semantic Scholar 返回了无法解析的 JSON 数据。");
      }
      const list = Array.isArray(data?.data) ? data.data : [];
      const papers = list.map((item) => ({
        paper_id: item.paperId || "",
        title: item.title || "",
        authors: Array.isArray(item.authors) ? item.authors.map((a) => a.name).filter(Boolean) : [],
        year: item.year ?? null,
        publication_date: item.publicationDate || "",
        venue: item.publicationVenue?.name || item.venue || "",
        citation_count: item.citationCount ?? 0,
        influential_citation_count: item.influentialCitationCount ?? 0,
        doi: item.externalIds?.DOI || "",
        arxiv_id: item.externalIds?.ArXiv || "",
        url: item.url || "",
        pdf_url: item.openAccessPdf?.url || "",
        abstract: item.abstract || "",
      }));

      return toolSuccess({
        source: "semantic_scholar",
        query,
        total: Number(data?.total ?? papers.length),
        offset,
        returned: papers.length,
        papers,
      });
    }

    case "paper_search_pubmed": {
      const query = String(args.query || "").trim();
      if (!query) throw new Error("query 不能为空。");
      const maxResults = Math.max(1, Math.min(30, Number.isInteger(args.max_results) ? args.max_results : 10));
      const sort = args.sort === "pub_date" ? "pub+date" : "relevance";

      const searchParams = new URLSearchParams({
        db: "pubmed",
        term: query,
        retmode: "json",
        retmax: String(maxResults),
        sort,
      });
      if (args.min_date && String(args.min_date).trim()) {
        searchParams.set("mindate", String(args.min_date).trim());
        searchParams.set("datetype", "pdat");
      }
      if (args.max_date && String(args.max_date).trim()) {
        searchParams.set("maxdate", String(args.max_date).trim());
        searchParams.set("datetype", "pdat");
      }

      const esearchUrl = `${PUBMED_BASE_URL}/entrez/eutils/esearch.fcgi?${searchParams.toString()}`;
      const esearchRes = await fetchWithTimeout(esearchUrl, {
        headers: { Accept: "application/json" },
        sourceName: "PubMed esearch",
      });
      if (!esearchRes.ok) {
        throw new Error(`PubMed esearch 返回错误（HTTP ${esearchRes.status}）：${sanitizeText(esearchRes.text.slice(0, 300))}`);
      }
      let searchJson;
      try {
        searchJson = JSON.parse(esearchRes.text);
      } catch {
        throw new Error("PubMed esearch 返回了无效的 JSON。");
      }

      const esResult = searchJson?.esearchresult || {};
      const totalResults = Number.parseInt(String(esResult.count || "0"), 10) || 0;
      const idList = Array.isArray(esResult.idlist) ? esResult.idlist.map(String).filter(Boolean) : [];
      if (idList.length === 0) {
        return toolSuccess({
          source: "pubmed",
          query,
          total_results: totalResults,
          returned: 0,
          papers: [],
        });
      }

      const summaryParams = new URLSearchParams({
        db: "pubmed",
        id: idList.join(","),
        retmode: "json",
      });
      const esummaryUrl = `${PUBMED_BASE_URL}/entrez/eutils/esummary.fcgi?${summaryParams.toString()}`;
      const esummaryRes = await fetchWithTimeout(esummaryUrl, {
        headers: { Accept: "application/json" },
        sourceName: "PubMed esummary",
      });
      if (!esummaryRes.ok) {
        throw new Error(`PubMed esummary 返回错误（HTTP ${esummaryRes.status}）：${sanitizeText(esummaryRes.text.slice(0, 300))}`);
      }
      let summaryJson;
      try {
        summaryJson = JSON.parse(esummaryRes.text);
      } catch {
        throw new Error("PubMed esummary 返回了无效的 JSON。");
      }

      const resultMap = summaryJson?.result || {};
      const papers = idList
        .map((pmid) => {
          const item = resultMap[pmid];
          if (!item || typeof item !== "object") return null;
          const articleIds = Array.isArray(item.articleids) ? item.articleids : [];
          const doiEntry = articleIds.find((x) => x && x.idtype === "doi");
          const pmcEntry = articleIds.find((x) => x && x.idtype === "pmc");
          return {
            pmid,
            title: String(item.title || "").trim(),
            authors: Array.isArray(item.authors) ? item.authors.map((a) => a.name).filter(Boolean) : [],
            journal: item.fulljournalname || item.source || "",
            pub_date: item.pubdate || "",
            volume: item.volume || "",
            issue: item.issue || "",
            pages: item.pages || "",
            doi: doiEntry?.value || "",
            pmc_id: pmcEntry?.value || "",
            pubmed_url: `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`,
          };
        })
        .filter(Boolean);

      return toolSuccess({
        source: "pubmed",
        query,
        total_results: totalResults,
        returned: papers.length,
        papers,
      });
    }

    case "paper_verify_doi": {
      const normalized = normalizeDoi(args.doi);
      if (!normalized) throw new Error("doi 不能为空。");
      if (!/^10\.\d{4,9}\/\S+$/.test(normalized)) {
        return toolSuccess({
          verified: false,
          source: "crossref",
          doi: normalized,
          message: "DOI 格式无效（标准 DOI 应以 10.xxxx/ 开头），请核对原始文献。",
        });
      }

      const url = `${CROSSREF_BASE_URL}/works/${encodeURIComponent(normalized)}`;
      const res = await fetchWithTimeout(url, {
        headers: { Accept: "application/json" },
        sourceName: "CrossRef API",
      });
      if (res.status === 404) {
        return toolSuccess({
          verified: false,
          source: "crossref",
          doi: normalized,
          message: "未在 CrossRef 权威文献库中找到该 DOI，该引用极可能不存在或拼写有误，请勿直接引用。",
        });
      }
      if (!res.ok) {
        throw new Error(`CrossRef 返回错误（HTTP ${res.status}）：${sanitizeText(res.text.slice(0, 300))}`);
      }
      let data;
      try {
        data = JSON.parse(res.text);
      } catch {
        throw new Error("CrossRef 返回了无法解析的 JSON 数据。");
      }
      const msg = data?.message;
      if (!msg || typeof msg !== "object") {
        throw new Error("CrossRef 响应中缺少 message 字段。");
      }

      const { year, dateStr } = extractCrossRefDate(msg);
      const metadata = {
        doi: msg.DOI || normalized,
        title: Array.isArray(msg.title) ? String(msg.title[0] || "").trim() : String(msg.title || "").trim(),
        authors: formatCrossRefAuthors(msg.author),
        container_title: Array.isArray(msg["container-title"]) ? String(msg["container-title"][0] || "").trim() : "",
        publisher: msg.publisher || "",
        type: msg.type || "",
        published_year: year,
        published_date: dateStr,
        volume: msg.volume || "",
        issue: msg.issue || "",
        page: msg.page || "",
        is_referenced_by_count: Number(msg["is-referenced-by-count"] ?? 0),
        url: msg.URL || `https://doi.org/${msg.DOI || normalized}`,
      };
      const citations = buildCitations(metadata, msg.author);

      return toolSuccess({
        verified: true,
        source: "crossref",
        doi: metadata.doi,
        metadata,
        citations,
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
        validateBaseUrls();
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
