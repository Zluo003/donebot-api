#!/usr/bin/env node
// DoneBot Managed MCP Server: Dreamina / 即梦画布 Official CLI Wrapper (Route A)
// Zero external dependencies; requires Node.js >= 20 and official `dreamina-canvas` CLI.
// Protocol: MCP JSON-RPC 2.0 over stdio (newline-delimited JSON).

import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";

const SERVER_NAME = "donebot-dreamina-canvas-mcp";
const SERVER_VERSION = "1.0.0";
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const DEFAULT_TIMEOUT_MS = 120_000;
const WAIT_TIMEOUT_MS = 600_000;

const CUSTOM_CLI_PATH = (process.env.DREAMINA_CLI_PATH || "").trim();
const CLI_PROFILE = (process.env.DREAMINA_PROFILE || "default").trim() || "default";
const CLI_REGION = (process.env.DREAMINA_REGION || "cn").trim() || "cn";
const VERIFY_ON_INIT = process.env.DONEBOT_MCP_VERIFY_ON_INIT === "1";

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
  const msg = err instanceof Error ? err.message : String(err);
  return { content: [{ type: "text", text: msg }], isError: true };
}

function isFile(p) {
  try {
    return Boolean(p) && existsSync(p) && statSync(p).isFile();
  } catch {
    return false;
  }
}

function resolveCliBinary() {
  if (CUSTOM_CLI_PATH) {
    return isFile(CUSTOM_CLI_PATH) ? CUSTOM_CLI_PATH : null;
  }
  const home = homedir();
  const exe = process.platform === "win32" ? "dreamina-canvas.exe" : "dreamina-canvas";
  const candidates = process.platform === "win32"
    ? [
        join(home, ".local", "bin", exe),
        join(process.env.LOCALAPPDATA || join(home, "AppData", "Local"), "dreamina-canvas", exe),
        join(process.env.LOCALAPPDATA || join(home, "AppData", "Local"), "Programs", "dreamina-canvas", exe),
      ]
    : [
        join(home, ".local", "bin", exe),
        "/usr/local/bin/dreamina-canvas",
        "/opt/homebrew/bin/dreamina-canvas",
      ];
  for (const dir of (process.env.PATH || "").split(delimiter)) {
    if (dir) candidates.push(join(dir, exe));
  }
  for (const c of candidates) {
    if (isFile(c)) return c;
  }
  return null;
}

function runDreaminaCli(subArgs, options = {}) {
  const bin = resolveCliBinary();
  if (!bin) {
    const hint = CUSTOM_CLI_PATH
      ? `未找到指定的即梦 CLI 可执行文件：${CUSTOM_CLI_PATH}`
      : "未在本机检测到即梦官方命令行工具 dreamina-canvas。请先安装官方 dreamina-canvas CLI（通常位于 ~/.local/bin/dreamina-canvas），或在配置中填写 DREAMINA_CLI_PATH。";
    return Promise.reject(new Error(hint));
  }

  const globalFlags = ["--format", "json", "--non-interactive", "--profile", CLI_PROFILE, "--region", CLI_REGION];
  const fullArgs = [...globalFlags, ...subArgs];
  const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;

  const isJs = /\.(?:m?js|cjs)$/i.test(bin);
  const cmd = isJs ? process.execPath : bin;
  const spawnArgs = isJs ? [bin, ...fullArgs] : fullArgs;

  return new Promise((resolve, reject) => {
    const child = spawn(cmd, spawnArgs, {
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

    child.stdout.on("data", (d) => {
      if (stdout.length < 4 * 1024 * 1024) stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      if (stderr.length < 256 * 1024) stderr += d.toString("utf8");
    });
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(new Error(`启动 dreamina-canvas 失败：${err.message}`));
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`dreamina-canvas 命令超时（>${Math.round(timeoutMs / 1000)}s），可通过 dreamina_operation_status 继续轮询原操作。`));
        return;
      }
      const trimmed = stdout.trim();
      let parsed = null;
      if (trimmed) {
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          const lastBrace = trimmed.lastIndexOf("\n{");
          if (lastBrace >= 0) {
            try { parsed = JSON.parse(trimmed.slice(lastBrace + 1)); } catch {}
          }
        }
      }
      if (code === 0) {
        resolve(parsed ?? { ok: true, rawOutput: trimmed });
        return;
      }
      if (parsed && typeof parsed === "object") {
        // Return structured error JSON for agent branching (e.g. credit confirmation required / vip_membership_required / login required)
        resolve({ exitCode: code, ...parsed });
        return;
      }
      reject(new Error(`dreamina-canvas 退出异常（code=${code}）：${(stderr.trim() || trimmed || "未知错误").slice(0, 600)}`));
    });
  });
}

function pushFlag(args, flag, value) {
  if (value === undefined || value === null) return;
  if (typeof value === "boolean") {
    if (value) args.push(flag);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const s = String(item ?? "").trim();
      if (s) args.push(flag, s);
    }
    return;
  }
  const s = String(value).trim();
  if (s !== "") args.push(flag, s);
}

const VALID_NODE_TYPES = new Set(["image", "video", "audio", "element", "text", "timeline"]);

const TOOLS = [
  {
    name: "dreamina_auth_status",
    description: "查看即梦官方 CLI 版本、当前 profile 登录状态与账号信息（L0 只读）。",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "dreamina_list_spaces",
    description: "查询当前所在空间（个人/团队）及可访问团队列表与订阅积分摘要（L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", description: "团队列表每页数量（可选）", minimum: 1, maximum: 100 },
      },
    },
  },
  {
    name: "dreamina_switch_space",
    description: "切换即梦工作空间（personal 个人空间或 team 团队空间）。",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["personal", "team"], description: "空间类型：personal 或 team" },
        team_id: { type: "string", description: "团队 ID（kind=team 时必填）" },
      },
      required: ["kind"],
    },
  },
  {
    name: "dreamina_list_canvases",
    description: "查询当前已选画布以及可访问的即梦画布列表（含 projectId、名称与 webUrl，L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", description: "分页条数（可选）", minimum: 1, maximum: 100 },
        cursor: { type: "string", description: "分页游标（可选）" },
      },
    },
  },
  {
    name: "dreamina_create_canvas",
    description: "创建一个新的即梦画布并默认切换为当前画布，返回 projectId 与可打开的 webUrl。",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "画布名称" },
        use: { type: "boolean", description: "创建后立即设为当前画布（默认 true）" },
      },
      required: ["name"],
    },
  },
  {
    name: "dreamina_use_canvas",
    description: "核验权限并切换到指定的已有即梦画布。",
    inputSchema: {
      type: "object",
      properties: {
        project_id: { type: "string", description: "目标画布的 projectId" },
      },
      required: ["project_id"],
    },
  },
  {
    name: "dreamina_list_models",
    description: "发现当前账号可用的即梦图片/视频/音频 canonical 模型及其可填写参数；支持按类型枚举、按名称/别名查找或查看单个模型详情（L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "find", "detail"], description: "list=按类型列举；find=按别名查找；detail=查看单模型底层完整规格" },
        media_type: { type: "string", enum: ["image", "video", "audio"], description: "资源类型（action=list 时必填）" },
        query: { type: "string", description: "模型名称或别名（action=find 或 detail 时必填）" },
      },
      required: ["action"],
    },
  },
  {
    name: "dreamina_list_voices",
    description: "分页查询即梦可用的 TTS 配音音色目录（L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        model: { type: "string", description: "指定音频 canonical 模型（可选）" },
        offset: { type: "integer", minimum: 0, description: "分页偏移，默认 0" },
        count: { type: "integer", minimum: 1, maximum: 100, description: "每页数量，默认 50" },
      },
    },
  },
  {
    name: "dreamina_upload_resource",
    description: "上传本地图片、视频或音频文件（或公网 URL）到指定即梦画布并登记为项目素材。",
    inputSchema: {
      type: "object",
      properties: {
        project_id: { type: "string", description: "目标画布 projectId" },
        file: { type: "string", description: "本地素材绝对路径（与 source_url 二选一）" },
        source_url: { type: "string", description: "公网素材 URL（与 file 二选一）" },
        media_type: { type: "string", enum: ["image", "video", "audio"], description: "素材类型（可选）" },
        name: { type: "string", description: "素材显示名（可选）" },
      },
      required: ["project_id"],
    },
  },
  {
    name: "dreamina_get_resource",
    description: "查询画布素材状态（running/success/failed/canceled）与稳定属性（L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        resource_id: { type: "string", description: "素材 UUID" },
        project_id: { type: "string", description: "画布 projectId（可选）" },
      },
      required: ["resource_id"],
    },
  },
  {
    name: "dreamina_download_resource",
    description: "将即梦画布中已生成成功的素材安全下载到本地路径。",
    inputSchema: {
      type: "object",
      properties: {
        resource_id: { type: "string", description: "素材 UUID" },
        output: { type: "string", description: "本地保存路径（可选）" },
        project_id: { type: "string", description: "画布 projectId（可选）" },
      },
      required: ["resource_id"],
    },
  },
  {
    name: "dreamina_find_nodes",
    description: "按条件检索画布节点，或传入 node_ids 读取节点详情视图（L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        project_id: { type: "string", description: "画布 projectId（可选，默认当前画布）" },
        node_ids: { type: "array", items: { type: "string" }, description: "指定节点 ID 列表（传入时调用 node show 读取详情）" },
        name: { type: "string", description: "按标题关键词检索" },
        types: { type: "array", items: { type: "string" }, description: "按节点类型过滤，如 image/video/audio/element/text/timeline" },
        statuses: { type: "array", items: { type: "string" }, description: "按状态过滤" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        offset: { type: "integer", minimum: 0 },
      },
    },
  },
  {
    name: "dreamina_create_node",
    description: "在即梦画布创建 typed 节点（image/video/audio/element/text/timeline）。默认仅保存结构不扣费；仅在用户确认积分后可传 run=true 触发运行。",
    inputSchema: {
      type: "object",
      properties: {
        node_type: { type: "string", enum: ["image", "video", "audio", "element", "text", "timeline"], description: "节点类型" },
        project_id: { type: "string" },
        title: { type: "string" },
        prompt: { type: "string" },
        text: { type: "string", description: "text 节点正文内容" },
        description: { type: "string", description: "element 节点描述" },
        model: { type: "string", description: "canonical 模型名（必须先通过 dreamina_list_models 核对）" },
        mode: { type: "string" },
        ratio: { type: "string" },
        resolution: { type: "string" },
        duration: { type: "number" },
        count: { type: "integer" },
        voice_id: { type: "string" },
        voice_name: { type: "string" },
        scenario: { type: "string" },
        refs: { type: "array", items: { type: "string" }, description: "参考素材列表，如 node:<id> 或 resource:<uuid>" },
        resource_ids: { type: "array", items: { type: "string" } },
        main: { type: "string", description: "element 主素材引用" },
        auxiliary: { type: "array", items: { type: "string" }, description: "element 辅助素材引用" },
        clips: { type: "array", items: { type: "string" }, description: "timeline 视频片段" },
        audio_clips: { type: "array", items: { type: "string" }, description: "timeline 音频片段" },
        tags: { type: "array", items: { type: "string" } },
        x: { type: "number" },
        y: { type: "number" },
        update_id: { type: "string" },
        run: { type: "boolean", description: "保存后是否立即触发运行（会消耗积分，建议先 quote 再确认）" },
        submit_id: { type: "string" },
        credit_token: { type: "string" },
        credit_ceiling: { type: "integer" },
        wait: { type: "boolean" },
        dry_run: { type: "boolean" },
      },
      required: ["node_type"],
    },
  },
  {
    name: "dreamina_edit_node",
    description: "编辑画布中已有 typed 节点的参数或引用（默认不触发生成）。",
    inputSchema: {
      type: "object",
      properties: {
        node_type: { type: "string", enum: ["image", "video", "audio", "element", "text", "timeline"] },
        node_id: { type: "string" },
        project_id: { type: "string" },
        title: { type: "string" },
        prompt: { type: "string" },
        text: { type: "string" },
        model: { type: "string" },
        mode: { type: "string" },
        ratio: { type: "string" },
        resolution: { type: "string" },
        duration: { type: "number" },
        count: { type: "integer" },
        voice_id: { type: "string" },
        voice_name: { type: "string" },
        scenario: { type: "string" },
        refs: { type: "array", items: { type: "string" } },
        clips: { type: "array", items: { type: "string" } },
        audio_clips: { type: "array", items: { type: "string" } },
        update_id: { type: "string" },
        run: { type: "boolean" },
        submit_id: { type: "string" },
        credit_token: { type: "string" },
        credit_ceiling: { type: "integer" },
        wait: { type: "boolean" },
      },
      required: ["node_type", "node_id"],
    },
  },
  {
    name: "dreamina_quote_node",
    description: "在正式运行前对指定节点做即梦积分预估（L0 只读，不扣费）。",
    inputSchema: {
      type: "object",
      properties: {
        node_ids: { type: "array", items: { type: "string" }, minItems: 1 },
        project_id: { type: "string" },
      },
      required: ["node_ids"],
    },
  },
  {
    name: "dreamina_confirm_credits",
    description: "在用户明确同意报价后，向服务端批准节点积分消费上限并换取短期 credit_token。",
    inputSchema: {
      type: "object",
      properties: {
        node_ids: { type: "array", items: { type: "string" }, minItems: 1 },
        credit_ceiling: { type: "integer", minimum: 0, description: "用户批准的积分上限" },
        project_id: { type: "string" },
      },
      required: ["node_ids", "credit_ceiling"],
    },
  },
  {
    name: "dreamina_run_node",
    description: "触发一个或多个即梦画布节点运行生成（消耗即梦账号积分，支持传入 submit_ids 保持幂等）。",
    inputSchema: {
      type: "object",
      properties: {
        node_ids: { type: "array", items: { type: "string" }, minItems: 1 },
        submit_ids: { type: "array", items: { type: "string" }, description: "与 node_ids 一一对应的幂等提交 ID（可选）" },
        credit_token: { type: "string", description: "通过 dreamina_confirm_credits 取得的短期积分确认凭证（需要时传入）" },
        project_id: { type: "string" },
      },
      required: ["node_ids"],
    },
  },
  {
    name: "dreamina_promote_video_sample",
    description: "将已生成的即梦视频样片转为高分辨率正片（会消耗积分）。",
    inputSchema: {
      type: "object",
      properties: {
        node_id: { type: "string" },
        resolution: { type: "string", description: "目标正片分辨率（如 720p / 1080p）" },
        title: { type: "string" },
        submit_id: { type: "string" },
        credit_token: { type: "string" },
        credit_ceiling: { type: "integer" },
        wait: { type: "boolean" },
        project_id: { type: "string" },
      },
      required: ["node_id", "resolution"],
    },
  },
  {
    name: "dreamina_upscale_image",
    description: "提升即梦已生成图片的清晰度并创建高清新节点（会消耗积分）。",
    inputSchema: {
      type: "object",
      properties: {
        node_ids: { type: "array", items: { type: "string" }, minItems: 1 },
        resolution: { type: "string" },
        mode: { type: "string" },
        detail: { type: "integer" },
        title: { type: "string" },
        submit_ids: { type: "array", items: { type: "string" } },
        credit_token: { type: "string" },
        credit_ceiling: { type: "integer" },
        wait: { type: "boolean" },
        project_id: { type: "string" },
      },
      required: ["node_ids"],
    },
  },
  {
    name: "dreamina_delete_nodes",
    description: "删除即梦画布中的指定节点（需传 delete_token，或先设 confirm_only=true 获取删除确认凭证）。",
    inputSchema: {
      type: "object",
      properties: {
        node_ids: { type: "array", items: { type: "string" }, minItems: 1 },
        update_id: { type: "string", description: "删除操作幂等 update_id" },
        delete_token: { type: "string" },
        confirm_only: { type: "boolean", description: "为 true 时执行 node delete confirm 申请删除确认" },
        project_id: { type: "string" },
      },
      required: ["node_ids"],
    },
  },
  {
    name: "dreamina_operation_status",
    description: "查询或等待即梦异步生成操作的状态直至进入终态（L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        operation_ref: { type: "string", description: "operation reference" },
        wait: { type: "boolean", description: "是否轮询等待直到终态（默认 false）" },
        timeout: { type: "string", description: "等待超时时长，如 180s（wait=true 时可选）" },
        interval: { type: "string", description: "轮询间隔，如 5s（wait=true 时可选）" },
        project_id: { type: "string" },
      },
      required: ["operation_ref"],
    },
  },
];

async function callTool(name, args = {}) {
  switch (name) {
    case "dreamina_auth_status": {
      const [status, account, version] = await Promise.all([
        runDreaminaCli(["auth", "status"]),
        runDreaminaCli(["auth", "account"]).catch(() => null),
        runDreaminaCli(["version"]).catch(() => null),
      ]);
      return { profile: CLI_PROFILE, region: CLI_REGION, binary: resolveCliBinary(), version, status, account };
    }
    case "dreamina_list_spaces": {
      const teamArgs = ["team", "ls"];
      pushFlag(teamArgs, "--limit", args.limit);
      const [current, teams] = await Promise.all([
        runDreaminaCli(["space", "current"]),
        runDreaminaCli(teamArgs).catch(() => null),
      ]);
      return { current, teams };
    }
    case "dreamina_switch_space": {
      const kind = String(args.kind || "").trim();
      if (kind !== "personal" && kind !== "team") throw new Error("kind 必须为 personal 或 team。");
      const cmd = ["space", "use", kind];
      if (kind === "team") {
        const tid = String(args.team_id || "").trim();
        if (!tid) throw new Error("切换到团队空间时必须提供 team_id。");
        cmd.push(tid);
      }
      return runDreaminaCli(cmd);
    }
    case "dreamina_list_canvases": {
      const lsArgs = ["canvas", "ls"];
      pushFlag(lsArgs, "--limit", args.limit);
      pushFlag(lsArgs, "--cursor", args.cursor);
      const [current, list] = await Promise.all([
        runDreaminaCli(["canvas", "current"]).catch(() => null),
        runDreaminaCli(lsArgs),
      ]);
      return { current, list };
    }
    case "dreamina_create_canvas": {
      const title = String(args.name || "").trim();
      if (!title) throw new Error("请提供画布名称 name。");
      const cmd = ["canvas", "create", title];
      if (args.use !== false) cmd.push("--use");
      return runDreaminaCli(cmd);
    }
    case "dreamina_use_canvas": {
      const pid = String(args.project_id || "").trim();
      if (!pid) throw new Error("请提供 project_id。");
      return runDreaminaCli(["canvas", "use", pid]);
    }
    case "dreamina_list_models": {
      const action = String(args.action || "list");
      if (action === "list") {
        const mt = String(args.media_type || "").trim();
        if (!["image", "video", "audio"].includes(mt)) throw new Error("action=list 时必须提供 media_type（image/video/audio）。");
        return runDreaminaCli(["model", "list", "--type", mt]);
      }
      const q = String(args.query || "").trim();
      if (!q) throw new Error("action=find 或 detail 时必须提供 query。");
      const cmd = action === "find" ? ["model", "find", q] : ["model", q];
      pushFlag(cmd, "--type", args.media_type);
      return runDreaminaCli(cmd);
    }
    case "dreamina_list_voices": {
      const cmd = ["voice", "list"];
      pushFlag(cmd, "--offset", args.offset ?? 0);
      pushFlag(cmd, "--count", args.count ?? 50);
      pushFlag(cmd, "--model", args.model);
      return runDreaminaCli(cmd);
    }
    case "dreamina_upload_resource": {
      const pid = String(args.project_id || "").trim();
      if (!pid) throw new Error("上传素材必须提供 project_id。");
      if (!args.file && !args.source_url) throw new Error("请提供 file（本地文件路径）或 source_url（公网链接）。");
      const cmd = ["resource", "upload", "--project-id", pid];
      pushFlag(cmd, "--file", args.file);
      pushFlag(cmd, "--source-url", args.source_url);
      pushFlag(cmd, "--type", args.media_type);
      pushFlag(cmd, "--name", args.name);
      return runDreaminaCli(cmd);
    }
    case "dreamina_get_resource": {
      const rid = String(args.resource_id || "").trim();
      if (!rid) throw new Error("请提供 resource_id。");
      const cmd = ["resource", "get", rid];
      pushFlag(cmd, "--project-id", args.project_id);
      return runDreaminaCli(cmd);
    }
    case "dreamina_download_resource": {
      const rid = String(args.resource_id || "").trim();
      if (!rid) throw new Error("请提供 resource_id。");
      const cmd = ["resource", "download", rid];
      pushFlag(cmd, "--project-id", args.project_id);
      pushFlag(cmd, "--output", args.output);
      return runDreaminaCli(cmd);
    }
    case "dreamina_find_nodes": {
      if (Array.isArray(args.node_ids) && args.node_ids.length > 0) {
        const cmd = ["node", "show"];
        pushFlag(cmd, "--project-id", args.project_id);
        pushFlag(cmd, "--node-id", args.node_ids);
        return runDreaminaCli(cmd);
      }
      const cmd = ["node", "find"];
      pushFlag(cmd, "--project-id", args.project_id);
      pushFlag(cmd, "--name", args.name);
      pushFlag(cmd, "--type", args.types);
      pushFlag(cmd, "--status", args.statuses);
      pushFlag(cmd, "--limit", args.limit);
      pushFlag(cmd, "--offset", args.offset);
      return runDreaminaCli(cmd);
    }
    case "dreamina_create_node":
    case "dreamina_edit_node": {
      const isEdit = name === "dreamina_edit_node";
      const nodeType = String(args.node_type || "").trim();
      if (!VALID_NODE_TYPES.has(nodeType)) throw new Error("node_type 必须是 image/video/audio/element/text/timeline 之一。");
      const cmd = ["node", isEdit ? "edit" : "create", nodeType];
      if (isEdit) {
        const nid = String(args.node_id || "").trim();
        if (!nid) throw new Error("编辑节点必须提供 node_id。");
        cmd.push("--node-id", nid);
      }
      pushFlag(cmd, "--project-id", args.project_id);
      pushFlag(cmd, "--title", args.title);
      pushFlag(cmd, "--prompt", args.prompt);
      pushFlag(cmd, "--text", args.text);
      pushFlag(cmd, "--description", args.description);
      pushFlag(cmd, "--model", args.model);
      pushFlag(cmd, "--mode", args.mode);
      pushFlag(cmd, "--ratio", args.ratio);
      pushFlag(cmd, "--resolution", args.resolution);
      pushFlag(cmd, "--duration", args.duration);
      pushFlag(cmd, "--count", args.count);
      pushFlag(cmd, "--voice-id", args.voice_id);
      pushFlag(cmd, "--voice-name", args.voice_name);
      pushFlag(cmd, "--scenario", args.scenario);
      pushFlag(cmd, "--ref", args.refs);
      pushFlag(cmd, "--resource-id", args.resource_ids);
      pushFlag(cmd, "--main", args.main);
      pushFlag(cmd, "--auxiliary", args.auxiliary);
      pushFlag(cmd, "--clip", args.clips);
      pushFlag(cmd, "--audio-clip", args.audio_clips);
      pushFlag(cmd, "--tag", args.tags);
      pushFlag(cmd, "--x", args.x);
      pushFlag(cmd, "--y", args.y);
      pushFlag(cmd, "--update-id", args.update_id);
      pushFlag(cmd, "--run", args.run === true);
      pushFlag(cmd, "--submit-id", args.submit_id);
      pushFlag(cmd, "--credit-token", args.credit_token);
      pushFlag(cmd, "--credit-ceiling", args.credit_ceiling);
      pushFlag(cmd, "--wait", args.wait === true);
      pushFlag(cmd, "--dry-run", args.dry_run === true);
      return runDreaminaCli(cmd, { timeoutMs: args.wait ? WAIT_TIMEOUT_MS : DEFAULT_TIMEOUT_MS });
    }
    case "dreamina_quote_node": {
      if (!Array.isArray(args.node_ids) || !args.node_ids.length) throw new Error("请提供至少一个 node_ids。");
      const cmd = ["node", "quote"];
      pushFlag(cmd, "--project-id", args.project_id);
      pushFlag(cmd, "--node-id", args.node_ids);
      return runDreaminaCli(cmd);
    }
    case "dreamina_confirm_credits": {
      if (!Array.isArray(args.node_ids) || !args.node_ids.length) throw new Error("请提供至少一个 node_ids。");
      if (args.credit_ceiling === undefined || !Number.isFinite(Number(args.credit_ceiling))) {
        throw new Error("请提供有效的 credit_ceiling（积分上限整数）。");
      }
      const cmd = ["node", "confirm"];
      pushFlag(cmd, "--project-id", args.project_id);
      pushFlag(cmd, "--node-id", args.node_ids);
      pushFlag(cmd, "--credit-ceiling", Math.max(0, Math.round(Number(args.credit_ceiling))));
      return runDreaminaCli(cmd);
    }
    case "dreamina_run_node": {
      if (!Array.isArray(args.node_ids) || !args.node_ids.length) throw new Error("请提供至少一个 node_ids。");
      const cmd = ["node", "run"];
      pushFlag(cmd, "--project-id", args.project_id);
      pushFlag(cmd, "--node-id", args.node_ids);
      pushFlag(cmd, "--submit-id", args.submit_ids);
      pushFlag(cmd, "--credit-token", args.credit_token);
      return runDreaminaCli(cmd);
    }
    case "dreamina_promote_video_sample": {
      const nid = String(args.node_id || "").trim();
      const res = String(args.resolution || "").trim();
      if (!nid || !res) throw new Error("样片转正必须提供 node_id 和 resolution。");
      const cmd = ["node", "promote", "video-sample", "--node-id", nid, "--resolution", res];
      pushFlag(cmd, "--project-id", args.project_id);
      pushFlag(cmd, "--title", args.title);
      pushFlag(cmd, "--submit-id", args.submit_id);
      pushFlag(cmd, "--credit-token", args.credit_token);
      pushFlag(cmd, "--credit-ceiling", args.credit_ceiling);
      pushFlag(cmd, "--wait", args.wait === true);
      return runDreaminaCli(cmd, { timeoutMs: args.wait ? WAIT_TIMEOUT_MS : DEFAULT_TIMEOUT_MS });
    }
    case "dreamina_upscale_image": {
      if (!Array.isArray(args.node_ids) || !args.node_ids.length) throw new Error("请提供至少一个 node_ids。");
      const cmd = ["node", "upscale", "image"];
      pushFlag(cmd, "--project-id", args.project_id);
      pushFlag(cmd, "--node-id", args.node_ids);
      pushFlag(cmd, "--submit-id", args.submit_ids);
      pushFlag(cmd, "--resolution", args.resolution);
      pushFlag(cmd, "--mode", args.mode);
      pushFlag(cmd, "--detail", args.detail);
      pushFlag(cmd, "--title", args.title);
      pushFlag(cmd, "--credit-token", args.credit_token);
      pushFlag(cmd, "--credit-ceiling", args.credit_ceiling);
      pushFlag(cmd, "--wait", args.wait === true);
      return runDreaminaCli(cmd, { timeoutMs: args.wait ? WAIT_TIMEOUT_MS : DEFAULT_TIMEOUT_MS });
    }
    case "dreamina_delete_nodes": {
      if (!Array.isArray(args.node_ids) || !args.node_ids.length) throw new Error("请提供至少一个 node_ids。");
      if (args.confirm_only === true) {
        const uid = String(args.update_id || "").trim();
        if (!uid) throw new Error("申请删除确认必须提供 update_id。");
        const cmd = ["node", "delete", "confirm", "--update-id", uid];
        pushFlag(cmd, "--project-id", args.project_id);
        pushFlag(cmd, "--node-id", args.node_ids);
        return runDreaminaCli(cmd);
      }
      const cmd = ["node", "delete"];
      pushFlag(cmd, "--project-id", args.project_id);
      pushFlag(cmd, "--node-id", args.node_ids);
      pushFlag(cmd, "--update-id", args.update_id);
      pushFlag(cmd, "--delete-token", args.delete_token);
      return runDreaminaCli(cmd);
    }
    case "dreamina_operation_status": {
      const ref = String(args.operation_ref || "").trim();
      if (!ref) throw new Error("请提供 operation_ref。");
      const cmd = ["operation", args.wait === true ? "wait" : "status", ref];
      pushFlag(cmd, "--project-id", args.project_id);
      if (args.wait === true) {
        pushFlag(cmd, "--timeout", args.timeout);
        pushFlag(cmd, "--interval", args.interval);
      }
      return runDreaminaCli(cmd, { timeoutMs: args.wait ? WAIT_TIMEOUT_MS : DEFAULT_TIMEOUT_MS });
    }
    default:
      throw new Error(`未知工具：${name}`);
  }
}

async function verifyOnInit() {
  const bin = resolveCliBinary();
  if (!bin) {
    throw new Error("未检测到即梦官方 CLI（dreamina-canvas）。请先在本机安装官方 dreamina-canvas，或在表单中填写可执行文件路径。");
  }
  const status = await runDreaminaCli(["auth", "status"], { timeoutMs: 12_000 });
  const data = status?.data ?? status;
  const loggedIn = data?.authenticated === true || data?.loggedIn === true || data?.logged_in === true || status?.ok === true && data?.status === "authenticated";
  if (status?.ok === false || (data && data.authenticated === false) || (data && data.loggedIn === false) || (data && data.logged_in === false)) {
    throw new Error("即梦 CLI 当前尚未登录，请点击上方「启动即梦官方登录」在浏览器中完成授权后再连通测试。");
  }
  if (!loggedIn && status?.exitCode && status.exitCode !== 0) {
    throw new Error("即梦 CLI 当前尚未登录或登录已过期，请点击上方「启动即梦官方登录」重新授权。");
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
