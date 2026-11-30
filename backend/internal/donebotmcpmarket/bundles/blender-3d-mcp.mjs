#!/usr/bin/env node
// DoneBot Managed MCP Server: Blender 3D Local Socket Bridge (Compatible with DoneBot Add-on & ahujasid/blender-mcp)
// Zero external dependencies; requires Node.js >= 20.
// Protocol: MCP JSON-RPC 2.0 over stdio -> Local TCP JSON Socket (default 127.0.0.1:9876).

import { existsSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

const SERVER_NAME = "donebot-blender-3d-mcp";
const SERVER_VERSION = "1.0.0";
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";

const BLENDER_HOST = (process.env.BLENDER_HOST || "127.0.0.1").trim() || "127.0.0.1";
const BLENDER_PORT = Math.max(1, Math.min(65535, Number(process.env.BLENDER_PORT) || 9876));
const REQUEST_TIMEOUT_MS = 30_000;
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

function sendBlenderCommand(type, params = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  return new Promise((resolvePromise, reject) => {
    const socket = createConnection({ host: BLENDER_HOST, port: BLENDER_PORT });
    let buffer = "";
    let settled = false;

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch {}
      if (err) reject(err);
      else resolvePromise(val);
    };

    const timer = setTimeout(() => {
      finish(new Error(`连接 Blender（${BLENDER_HOST}:${BLENDER_PORT}）超时。请确认 Blender 已打开且在侧边栏（N 键）启用了 DoneBot / BlenderMCP 监听服务。`));
    }, timeoutMs);

    socket.once("error", (err) => {
      const code = err?.code || "";
      if (code === "ECONNREFUSED") {
        finish(new Error(`无法连接到 Blender（${BLENDER_HOST}:${BLENDER_PORT} 被拒绝）。请打开 Blender，在「偏好设置 → 插件」启用 DoneBot Blender MCP 插件，并在 3D 视图右侧 N 面板点击「启动 MCP 服务」。`));
        return;
      }
      finish(new Error(`Blender Socket 通信错误：${err.message}`));
    });

    socket.once("connect", () => {
      const payload = JSON.stringify({ type, params });
      socket.write(payload);
    });

    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      try {
        const parsed = JSON.parse(buffer);
        if (parsed && typeof parsed === "object") {
          if (parsed.status === "error") {
            finish(new Error(parsed.message || "Blender 插件执行返回错误"));
          } else {
            finish(null, parsed.result !== undefined ? parsed.result : parsed);
          }
        }
      } catch {
        // Wait for complete JSON payload across TCP frames
      }
    });

    socket.once("end", () => {
      if (settled) return;
      if (!buffer.trim()) {
        finish(new Error("Blender 插件关闭了连接且未返回结果。"));
        return;
      }
      try {
        const parsed = JSON.parse(buffer);
        if (parsed.status === "error") finish(new Error(parsed.message || "Blender 插件执行错误"));
        else finish(null, parsed.result !== undefined ? parsed.result : parsed);
      } catch {
        finish(new Error(`Blender 返回了无法解析的响应：${buffer.slice(0, 240)}`));
      }
    });
  });
}

function pyStr(val) {
  return JSON.stringify(String(val ?? ""));
}
function pyVec3(arr, fallback) {
  const a = Array.isArray(arr) && arr.length === 3 ? arr.map((x) => Number(x) || 0) : fallback;
  return `(${a[0]}, ${a[1]}, ${a[2]})`;
}
function hexToRgbaTuple(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || "").trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return `(${(((n >> 16) & 255) / 255).toFixed(4)}, ${(((n >> 8) & 255) / 255).toFixed(4)}, ${((n & 255) / 255).toFixed(4)}, 1.0)`;
}

const TOOLS = [
  {
    name: "blender_get_scene_info",
    description: "获取当前 Blender 场景概览：场景名、渲染引擎、分辨率、相机、灯光与对象列表（L0 只读）。",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "blender_get_object_info",
    description: "查看指定名称对象的精确位置、旋转、缩放、尺寸、材质与修改器信息（L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        object_name: { type: "string", description: "Blender 场景中的对象名称，如 Cube / Camera / Light" },
      },
      required: ["object_name"],
    },
  },
  {
    name: "blender_create_primitive",
    description: "在 Blender 场景中创建基础几何体、文字、灯光或相机，并可选设置位置、旋转、缩放与基础 PBR 材质颜色。",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["cube", "sphere", "cylinder", "plane", "cone", "torus", "monkey", "text", "light", "camera"], description: "对象类型" },
        name: { type: "string", description: "对象名称（可选）" },
        text_body: { type: "string", description: "kind=text 时的 3D 文字内容" },
        light_type: { type: "string", enum: ["POINT", "SUN", "SPOT", "AREA"], description: "kind=light 时的光源类型，默认 AREA" },
        energy: { type: "number", description: "灯光能量（瓦特），默认 300" },
        location: { type: "array", items: { type: "number" }, minItems: 3, maxItems: 3, description: "[x, y, z] 位置" },
        rotation: { type: "array", items: { type: "number" }, minItems: 3, maxItems: 3, description: "[rx, ry, rz] 旋转角度（度）" },
        scale: { type: "array", items: { type: "number" }, minItems: 3, maxItems: 3, description: "[sx, sy, sz] 缩放" },
        color_hex: { type: "string", description: "基础颜色十六进制，如 #4F86F7（可选）" },
        metallic: { type: "number", minimum: 0, maximum: 1 },
        roughness: { type: "number", minimum: 0, maximum: 1 },
      },
      required: ["kind"],
    },
  },
  {
    name: "blender_modify_object",
    description: "修改已有 Blender 对象的位置、旋转、缩放、显隐状态或 Principled BSDF 材质属性。",
    inputSchema: {
      type: "object",
      properties: {
        object_name: { type: "string" },
        new_name: { type: "string" },
        location: { type: "array", items: { type: "number" }, minItems: 3, maxItems: 3 },
        rotation: { type: "array", items: { type: "number" }, minItems: 3, maxItems: 3 },
        scale: { type: "array", items: { type: "number" }, minItems: 3, maxItems: 3 },
        visible: { type: "boolean" },
        color_hex: { type: "string" },
        metallic: { type: "number", minimum: 0, maximum: 1 },
        roughness: { type: "number", minimum: 0, maximum: 1 },
      },
      required: ["object_name"],
    },
  },
  {
    name: "blender_delete_object",
    description: "从当前 Blender 场景中删除指定名称的对象。",
    inputSchema: {
      type: "object",
      properties: {
        object_name: { type: "string" },
      },
      required: ["object_name"],
    },
  },
  {
    name: "blender_get_viewport_screenshot",
    description: "截取当前 Blender 3D 视口画面并保存为 PNG（供模型实时检查构图与光影，L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        max_size: { type: "integer", minimum: 256, maximum: 2048, description: "最大边像素，默认 800" },
        output_path: { type: "string", description: "可选本地保存路径，留空使用临时目录" },
      },
    },
  },
  {
    name: "blender_render_image",
    description: "使用当前活动相机在 Blender 中渲染输出高清 PNG 静态图片（支持切换 EEVEE / CYCLES 与分辨率）。",
    inputSchema: {
      type: "object",
      properties: {
        output_path: { type: "string", description: "渲染输出 PNG 路径（可选，默认临时目录）" },
        engine: { type: "string", enum: ["BLENDER_EEVEE_NEXT", "BLENDER_EEVEE", "CYCLES"], description: "渲染引擎（可选）" },
        width: { type: "integer", minimum: 128, maximum: 4096 },
        height: { type: "integer", minimum: 128, maximum: 4096 },
        samples: { type: "integer", minimum: 1, maximum: 512, description: "采样数（可选）" },
      },
    },
  },
  {
    name: "blender_execute_python",
    description: "在 Blender 主线程中执行自定义 bpy Python 代码，用于复杂建模、几何节点、动画关键帧、材质节点与批量处理。",
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string", description: "要执行的 Blender Python（bpy）脚本代码" },
      },
      required: ["code"],
    },
  },
];

async function callTool(name, args = {}) {
  switch (name) {
    case "blender_get_scene_info":
      return sendBlenderCommand("get_scene_info", {});
    case "blender_get_object_info": {
      const objectName = String(args.object_name || "").trim();
      if (!objectName) throw new Error("请提供 object_name。");
      return sendBlenderCommand("get_object_info", { name: objectName });
    }
    case "blender_create_primitive": {
      const kind = String(args.kind || "").trim();
      const loc = pyVec3(args.location, [0, 0, 0]);
      const rot = Array.isArray(args.rotation) && args.rotation.length === 3
        ? `tuple(math.radians(v) for v in (${Number(args.rotation[0]) || 0}, ${Number(args.rotation[1]) || 0}, ${Number(args.rotation[2]) || 0}))`
        : "(0.0, 0.0, 0.0)";
      const scl = pyVec3(args.scale, [1, 1, 1]);
      const rgba = hexToRgbaTuple(args.color_hex);

      const addMap = {
        cube: `bpy.ops.mesh.primitive_cube_add(location=${loc}, rotation=${rot})`,
        sphere: `bpy.ops.mesh.primitive_uv_sphere_add(location=${loc}, rotation=${rot})`,
        cylinder: `bpy.ops.mesh.primitive_cylinder_add(location=${loc}, rotation=${rot})`,
        plane: `bpy.ops.mesh.primitive_plane_add(location=${loc}, rotation=${rot})`,
        cone: `bpy.ops.mesh.primitive_cone_add(location=${loc}, rotation=${rot})`,
        torus: `bpy.ops.mesh.primitive_torus_add(location=${loc}, rotation=${rot})`,
        monkey: `bpy.ops.mesh.primitive_monkey_add(location=${loc}, rotation=${rot})`,
        text: `bpy.ops.object.text_add(location=${loc}, rotation=${rot})`,
        light: `bpy.ops.object.light_add(type=${pyStr(args.light_type || "AREA")}, location=${loc}, rotation=${rot})`,
        camera: `bpy.ops.object.camera_add(location=${loc}, rotation=${rot})`,
      };
      if (!addMap[kind]) throw new Error(`不支持的对象类型：${kind}`);

      const lines = [
        "import bpy, math, json",
        addMap[kind],
        "obj = bpy.context.active_object",
        `obj.scale = ${scl}`,
      ];
      if (args.name) lines.push(`obj.name = ${pyStr(args.name)}`);
      if (kind === "text" && args.text_body) lines.push(`obj.data.body = ${pyStr(args.text_body)}`);
      if (kind === "light") lines.push(`obj.data.energy = ${Number(args.energy) || 300}`);
      if (rgba && kind !== "light" && kind !== "camera") {
        lines.push(
          `mat = bpy.data.materials.new(name=f"{obj.name}_Mat")`,
          "mat.use_nodes = True",
          "bsdf = mat.node_tree.nodes.get('Principled BSDF')",
          "if bsdf:",
          `    bsdf.inputs['Base Color'].default_value = ${rgba}`,
          ...(args.metallic !== undefined ? [`    bsdf.inputs['Metallic'].default_value = ${Number(args.metallic)}`] : []),
          ...(args.roughness !== undefined ? [`    bsdf.inputs['Roughness'].default_value = ${Number(args.roughness)}`] : []),
          "if obj.data.materials: obj.data.materials[0] = mat",
          "else: obj.data.materials.append(mat)",
        );
      }
      lines.push(`print(json.dumps({"name": obj.name, "type": obj.type, "location": list(obj.location), "scale": list(obj.scale)}))`);
      return sendBlenderCommand("execute_code", { code: lines.join("\n") });
    }
    case "blender_modify_object": {
      const objectName = String(args.object_name || "").trim();
      if (!objectName) throw new Error("请提供 object_name。");
      const lines = [
        "import bpy, math, json",
        `obj = bpy.data.objects.get(${pyStr(objectName)})`,
        `if not obj: raise ValueError("Object not found: " + ${pyStr(objectName)})`,
      ];
      if (args.new_name) lines.push(`obj.name = ${pyStr(args.new_name)}`);
      if (Array.isArray(args.location) && args.location.length === 3) lines.push(`obj.location = ${pyVec3(args.location, [0, 0, 0])}`);
      if (Array.isArray(args.rotation) && args.rotation.length === 3) {
        lines.push(`obj.rotation_euler = tuple(math.radians(v) for v in (${Number(args.rotation[0]) || 0}, ${Number(args.rotation[1]) || 0}, ${Number(args.rotation[2]) || 0}))`);
      }
      if (Array.isArray(args.scale) && args.scale.length === 3) lines.push(`obj.scale = ${pyVec3(args.scale, [1, 1, 1])}`);
      if (typeof args.visible === "boolean") {
        lines.push(`obj.hide_viewport = ${args.visible ? "False" : "True"}`, `obj.hide_render = ${args.visible ? "False" : "True"}`);
      }
      const rgba = hexToRgbaTuple(args.color_hex);
      if (rgba || args.metallic !== undefined || args.roughness !== undefined) {
        lines.push(
          "mat = obj.active_material or bpy.data.materials.new(name=f'{obj.name}_Mat')",
          "mat.use_nodes = True",
          "bsdf = mat.node_tree.nodes.get('Principled BSDF')",
          "if bsdf:",
          ...(rgba ? [`    bsdf.inputs['Base Color'].default_value = ${rgba}`] : []),
          ...(args.metallic !== undefined ? [`    bsdf.inputs['Metallic'].default_value = ${Number(args.metallic)}`] : []),
          ...(args.roughness !== undefined ? [`    bsdf.inputs['Roughness'].default_value = ${Number(args.roughness)}`] : []),
          "if obj.data and hasattr(obj.data, 'materials') and not obj.data.materials: obj.data.materials.append(mat)",
        );
      }
      lines.push(`print(json.dumps({"name": obj.name, "location": list(obj.location), "scale": list(obj.scale)}))`);
      return sendBlenderCommand("execute_code", { code: lines.join("\n") });
    }
    case "blender_delete_object": {
      const objectName = String(args.object_name || "").trim();
      if (!objectName) throw new Error("请提供 object_name。");
      const code = [
        "import bpy, json",
        `obj = bpy.data.objects.get(${pyStr(objectName)})`,
        `if not obj: raise ValueError("Object not found: " + ${pyStr(objectName)})`,
        "bpy.data.objects.remove(obj, do_unlink=True)",
        `print(json.dumps({"deleted": ${pyStr(objectName)}}))`,
      ].join("\n");
      return sendBlenderCommand("execute_code", { code });
    }
    case "blender_get_viewport_screenshot": {
      const outPath = args.output_path
        ? resolve(String(args.output_path))
        : join(tmpdir(), `donebot-blender-viewport-${Date.now()}.png`);
      const maxSize = Math.max(256, Math.min(2048, Number(args.max_size) || 800));
      const res = await sendBlenderCommand("get_viewport_screenshot", {
        filepath: outPath,
        max_size: maxSize,
        format: "png",
      });
      if (existsSync(outPath)) {
        const bytes = readFileSync(outPath);
        return {
          __imageContent: true,
          filepath: outPath,
          bytes: bytes.byteLength,
          base64: bytes.toString("base64"),
          meta: res,
        };
      }
      return { filepath: outPath, result: res };
    }
    case "blender_render_image": {
      const outPath = args.output_path
        ? resolve(String(args.output_path))
        : join(tmpdir(), `donebot-blender-render-${Date.now()}.png`);
      const lines = [
        "import bpy, json",
        "scene = bpy.context.scene",
        `scene.render.filepath = ${pyStr(outPath)}`,
        "scene.render.image_settings.file_format = 'PNG'",
      ];
      if (args.engine) {
        lines.push(
          "try:",
          `    scene.render.engine = ${pyStr(args.engine)}`,
          "except Exception:",
          "    if 'EEVEE' in " + pyStr(args.engine) + ":",
          "        for cand in ('BLENDER_EEVEE_NEXT', 'BLENDER_EEVEE'):",
          "            try:",
          "                scene.render.engine = cand; break",
          "            except Exception: pass",
        );
      }
      if (args.width) lines.push(`scene.render.resolution_x = ${Math.round(Number(args.width))}`);
      if (args.height) lines.push(`scene.render.resolution_y = ${Math.round(Number(args.height))}`);
      if (args.samples) {
        lines.push(
          `if hasattr(scene, 'cycles'): scene.cycles.samples = ${Math.round(Number(args.samples))}`,
          `if hasattr(scene, 'eevee') and hasattr(scene.eevee, 'taa_render_samples'): scene.eevee.taa_render_samples = ${Math.round(Number(args.samples))}`,
        );
      }
      lines.push(
        "bpy.ops.render.render(write_still=True)",
        `print(json.dumps({"rendered": ${pyStr(outPath)}, "engine": scene.render.engine, "resolution": [scene.render.resolution_x, scene.render.resolution_y]}))`,
      );
      return sendBlenderCommand("execute_code", { code: lines.join("\n") }, 120_000);
    }
    case "blender_execute_python": {
      const code = String(args.code || "");
      if (!code.trim()) throw new Error("请提供要执行的 Python 代码 code。");
      return sendBlenderCommand("execute_code", { code }, 60_000);
    }
    default:
      throw new Error(`未知工具：${name}`);
  }
}

async function handleRequest(msg) {
  const { id, method, params } = msg;
  if (method === "notifications/initialized" || method === "notifications/cancelled") return;
  if (method === "ping") {
    sendResult(id, {});
    return;
  }
  if (method === "initialize") {
    if (VERIFY_ON_INIT) {
      try {
        await sendBlenderCommand("get_scene_info", {}, 6_000);
      } catch (err) {
        sendError(id, -32000, err instanceof Error ? err.message : String(err));
        return;
      }
    }
    sendResult(id, {
      protocolVersion: params?.protocolVersion || DEFAULT_PROTOCOL_VERSION,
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
      const res = await callTool(params?.name, params?.arguments || {});
      if (res && res.__imageContent && res.base64) {
        sendResult(id, {
          content: [
            { type: "text", text: JSON.stringify({ filepath: res.filepath, bytes: res.bytes, meta: res.meta }, null, 2) },
            { type: "image", data: res.base64, mimeType: "image/png" },
          ],
          isError: false,
        });
      } else {
        sendResult(id, toolSuccess(res));
      }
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
