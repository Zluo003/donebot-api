#!/usr/bin/env node
// DoneBot Managed MCP Server: JianyingPro / CapCut Local Draft Engine (Zero Python Dependency)
// Zero external dependencies; requires Node.js >= 20.
// Reads/writes standard JianyingPro & CapCut draft JSON (`draft_content.json`, `draft_info.json`, `draft_meta_info.json`).

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync, closeSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";

const SERVER_NAME = "donebot-jianying-draft-mcp";
const SERVER_VERSION = "1.0.0";
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const US_PER_SEC = 1_000_000;

const CUSTOM_DRAFT_ROOT = (process.env.JIANYING_DRAFT_ROOT || "").trim();
const EDITION = (process.env.JIANYING_EDITION || "auto").trim().toLowerCase();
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

function candidateDraftRoots() {
  const home = homedir();
  const list = [];
  if (CUSTOM_DRAFT_ROOT) list.push(CUSTOM_DRAFT_ROOT);

  const jianyingMac = join(home, "Movies", "JianyingPro", "User Data", "Projects", "com.lveditor.draft");
  const capcutMac = join(home, "Movies", "CapCut", "User Data", "Projects", "com.lveditor.draft");
  const localAppData = process.env.LOCALAPPDATA || join(home, "AppData", "Local");
  const jianyingWin = join(localAppData, "JianyingPro", "User Data", "Projects", "com.lveditor.draft");
  const capcutWin = join(localAppData, "CapCut", "User Data", "Projects", "com.lveditor.draft");

  if (process.platform === "darwin") {
    if (EDITION === "capcut") list.push(capcutMac, jianyingMac);
    else list.push(jianyingMac, capcutMac);
  } else if (process.platform === "win32") {
    if (EDITION === "capcut") list.push(capcutWin, jianyingWin);
    else list.push(jianyingWin, capcutWin);
  } else {
    list.push(jianyingMac, capcutMac);
  }
  return list;
}

function resolveDraftRoot(options = {}) {
  const candidates = candidateDraftRoots();
  for (const dir of candidates) {
    if (!dir) continue;
    try {
      if (existsSync(dir) && statSync(dir).isDirectory()) return resolve(dir);
    } catch {}
  }
  if (options.allowCreate && CUSTOM_DRAFT_ROOT) {
    const abs = resolve(CUSTOM_DRAFT_ROOT);
    mkdirSync(abs, { recursive: true });
    return abs;
  }
  return null;
}

function assertUnderDraftRoot(root, nameOrPath) {
  const cleanName = String(nameOrPath || "").trim();
  if (!cleanName || cleanName === "." || cleanName === ".." || cleanName.includes("/") || cleanName.includes("\\") || cleanName.includes("\0")) {
    throw new Error("草稿名称不能包含路径分隔符或特殊字符。");
  }
  const full = resolve(join(root, cleanName));
  const rel = relative(root, full);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error("非法的草稿目录路径，已阻止目录穿越。");
  }
  return full;
}

function upperUuid() {
  return randomUUID().toUpperCase();
}

function secToUs(sec) {
  const n = Number(sec);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round(n * US_PER_SEC);
}

function probeMediaMeta(filePath) {
  const abs = resolve(String(filePath || "").trim());
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    throw new Error(`找不到本地媒体文件：${abs}`);
  }
  const ext = extname(abs).toLowerCase();
  const isImage = [".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif"].includes(ext);
  const isAudio = [".mp3", ".wav", ".aac", ".m4a", ".flac", ".ogg", ".opus"].includes(ext);
  const fallback = {
    path: abs,
    name: basename(abs),
    kind: isImage ? "photo" : isAudio ? "audio" : "video",
    durationUs: isImage ? 5 * US_PER_SEC : 5 * US_PER_SEC,
    width: 1920,
    height: 1080,
  };

  // 1. Try ffprobe if installed
  try {
    const raw = execFileSync(
      "ffprobe",
      ["-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", abs],
      { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] },
    );
    const info = JSON.parse(raw);
    const vStream = (info.streams || []).find((s) => s.codec_type === "video");
    const durSec = Number(info.format?.duration || vStream?.duration || 0);
    if (Number.isFinite(durSec) && durSec > 0 && !isImage) {
      fallback.durationUs = Math.round(durSec * US_PER_SEC);
    }
    if (vStream?.width && vStream?.height) {
      fallback.width = Number(vStream.width) || fallback.width;
      fallback.height = Number(vStream.height) || fallback.height;
    }
    return fallback;
  } catch {
    // Fall through to zero-dependency binary header parser
  }

  // 2. Pure Node.js header fallback (PNG / WAV / MP4 mvhd)
  try {
    const fd = openSync(abs, "r");
    try {
      const head = Buffer.alloc(Math.min(statSync(abs).size, 65_536));
      const readBytes = readSync(fd, head, 0, head.length, 0);
      const buf = head.subarray(0, readBytes);

      if (ext === ".png" && buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47) {
        fallback.width = buf.readUInt32BE(16) || fallback.width;
        fallback.height = buf.readUInt32BE(20) || fallback.height;
      } else if (ext === ".wav" && buf.length >= 44 && buf.toString("ascii", 0, 4) === "RIFF") {
        const byteRate = buf.readUInt32LE(28);
        let off = 12;
        while (off + 8 <= buf.length) {
          const id = buf.toString("ascii", off, off + 4);
          const sz = buf.readUInt32LE(off + 4);
          if (id === "data" && byteRate > 0) {
            fallback.durationUs = Math.round((sz / byteRate) * US_PER_SEC);
            break;
          }
          off += 8 + sz + (sz % 2);
        }
      } else if ([".mp4", ".mov", ".m4v", ".m4a"].includes(ext)) {
        const idx = buf.indexOf(Buffer.from("mvhd"));
        if (idx >= 4 && idx + 28 <= buf.length) {
          const version = buf[idx + 4];
          if (version === 0 && idx + 24 <= buf.length) {
            const timescale = buf.readUInt32BE(idx + 16);
            const duration = buf.readUInt32BE(idx + 20);
            if (timescale > 0 && duration > 0) {
              fallback.durationUs = Math.round((duration / timescale) * US_PER_SEC);
            }
          } else if (version === 1 && idx + 36 <= buf.length) {
            const timescale = buf.readUInt32BE(idx + 24);
            const duration = Number(buf.readBigUInt64BE(idx + 28));
            if (timescale > 0 && duration > 0) {
              fallback.durationUs = Math.round((duration / timescale) * US_PER_SEC);
            }
          }
        }
      }
    } finally {
      closeSync(fd);
    }
  } catch {}
  return fallback;
}

function createEmptyDraftContent(width, height, fps, name) {
  return {
    canvas_config: { width, height, ratio: "original" },
    color_space: 0,
    config: {
      adjust_max_index: 1,
      attachment_info: [],
      combination_max_index: 1,
      export_range: null,
      extract_audio_last_index: 1,
      lyrics_recognition_id: "",
      lyrics_sync: true,
      lyrics_taskinfo: [],
      maintrack_adsorb: true,
      material_save_mode: 0,
      multi_language_current: "none",
      multi_language_list: [],
      multi_language_main: "none",
      multi_language_mode: "none",
      original_sound_last_index: 1,
      record_audio_last_index: 1,
      sticker_max_index: 1,
      subtitle_keywords_config: null,
      subtitle_recognition_id: "",
      subtitle_sync: true,
      subtitle_taskinfo: [],
      system_font_list: [],
      video_mute: false,
      zoom_info_params: null,
    },
    cover: null,
    create_time: Math.floor(Date.now() / 1000),
    duration: 0,
    extra_info: null,
    fps,
    free_render_index_mode_on: false,
    group_container: null,
    id: upperUuid(),
    keyframe_graph_list: [],
    keyframes: {
      adjusts: [], audios: [], effects: [], filters: [], handwrites: [], stickers: [], texts: [], videos: [],
    },
    last_modified_platform: {
      app_id: 3704,
      app_source: "lv",
      app_version: "5.9.0",
      device_id: "",
      hard_disk_id: "",
      mac_address: "",
      os: process.platform === "win32" ? "windows" : "mac",
      os_version: "",
    },
    materials: {
      ai_translates: [],
      audio_balances: [],
      audio_effects: [],
      audio_fades: [],
      audio_track_indexes: [],
      audios: [],
      beats: [],
      canvases: [],
      chromas: [],
      color_curves: [],
      digital_humans: [],
      drafts: [],
      effects: [],
      flowers: [],
      green_screens: [],
      handwrites: [],
      hsl: [],
      images: [],
      log_color_wheels: [],
      loudnesses: [],
      manual_deformations: [],
      masks: [],
      material_animations: [],
      material_colors: [],
      multi_language_refs: [],
      placeholders: [],
      plugin_effects: [],
      primary_color_wheels: [],
      realtime_denoises: [],
      shapes: [],
      smart_crops: [],
      smart_relights: [],
      sound_channel_mappings: [],
      speeds: [],
      stickers: [],
      tail_leaders: [],
      text_templates: [],
      texts: [],
      time_marks: [],
      transitions: [],
      video_effects: [],
      video_trackings: [],
      videos: [],
      vocal_beautifys: [],
      vocal_separations: [],
    },
    mutable_config: null,
    name,
    new_version: "110.0.0",
    relationships: [],
    render_index_track_mode_on: true,
    retouch_cover: null,
    source: "default",
    static_cover_image_path: "",
    time_marks: null,
    tracks: [],
    update_time: Math.floor(Date.now() / 1000),
    version: 360000,
  };
}

function createDraftMetaInfo(draftDir, draftName, draftId, durationUs) {
  const nowUs = Date.now() * 1000;
  return {
    cloud_package_completed_time: "",
    draft_cloud_capcut_purchase_info: "",
    draft_cloud_last_action_download: false,
    draft_cloud_materials: [],
    draft_cloud_purchase_info: "",
    draft_cloud_template_id: "",
    draft_cloud_tutorial_info: "",
    draft_cloud_videocut_purchase_info: "",
    draft_cover: "draft_cover.jpg",
    draft_deeplink_url: "",
    draft_enterprise_info: { draft_enterprise_extra: "", draft_enterprise_id: "", draft_enterprise_name: "", enterprise_material: [] },
    draft_fold_path: draftDir,
    draft_id: draftId,
    draft_is_ai_packaging_used: false,
    draft_is_ai_shorts: false,
    draft_is_ai_translate: false,
    draft_is_article_video_draft: false,
    draft_is_from_deeplink: "false",
    draft_is_invisible: false,
    draft_materials: [
      { type: 0, value: [] }, { type: 1, value: [] }, { type: 2, value: [] },
      { type: 3, value: [] }, { type: 6, value: [] }, { type: 7, value: [] }, { type: 8, value: [] },
    ],
    draft_materials_copied_info: [],
    draft_name: draftName,
    draft_new_version: "",
    draft_removable_storage_device: "",
    draft_root_path: resolve(draftDir, ".."),
    draft_segment_extra_info: [],
    draft_timeline_materials_size_: 0,
    draft_type: "",
    tm_draft_cloud_completed: "",
    tm_draft_cloud_modified: 0,
    tm_draft_create: nowUs,
    tm_draft_modified: nowUs,
    tm_draft_removed: 0,
    tm_duration: durationUs,
  };
}

function recomputeDuration(content) {
  let maxEnd = 0;
  for (const track of content.tracks || []) {
    for (const seg of track.segments || []) {
      const end = (seg.target_timerange?.start || 0) + (seg.target_timerange?.duration || 0);
      if (end > maxEnd) maxEnd = end;
    }
  }
  content.duration = maxEnd;
  content.update_time = Math.floor(Date.now() / 1000);
  return maxEnd;
}

function saveDraftFiles(draftDir, content, draftName) {
  const durationUs = recomputeDuration(content);
  mkdirSync(draftDir, { recursive: true });
  const serialized = JSON.stringify(content, null, 2);
  // Write both draft_content.json (Windows / CapCut / standard) and draft_info.json (macOS JianyingPro 6+/7+/11+)
  writeFileSync(join(draftDir, "draft_content.json"), serialized, "utf8");
  writeFileSync(join(draftDir, "draft_info.json"), serialized, "utf8");

  let meta = null;
  const metaPath = join(draftDir, "draft_meta_info.json");
  if (existsSync(metaPath)) {
    try {
      meta = JSON.parse(readFileSync(metaPath, "utf8"));
    } catch {}
  }
  if (!meta || typeof meta !== "object") {
    meta = createDraftMetaInfo(draftDir, draftName || content.name || basename(draftDir), content.id || upperUuid(), durationUs);
  } else {
    meta.tm_duration = durationUs;
    meta.tm_draft_modified = Date.now() * 1000;
    meta.draft_name = draftName || meta.draft_name || basename(draftDir);
  }
  writeFileSync(metaPath, JSON.stringify(meta, null, 2), "utf8");

  const virtualStorePath = join(draftDir, "draft_virtual_store.json");
  if (!existsSync(virtualStorePath)) {
    writeFileSync(virtualStorePath, JSON.stringify({ draft_materials: [], draft_virtual_store: [] }), "utf8");
  }
  return durationUs;
}

function loadDraftContent(draftDir) {
  if (!existsSync(draftDir) || !statSync(draftDir).isDirectory()) {
    throw new Error(`找不到剪映草稿目录：${basename(draftDir)}`);
  }
  for (const fname of ["draft_content.json", "draft_info.json"]) {
    const fp = join(draftDir, fname);
    if (!existsSync(fp)) continue;
    const raw = readFileSync(fp, "utf8");
    const trimmed = raw.trimStart();
    if (!trimmed.startsWith("{")) {
      throw new Error(`草稿「${basename(draftDir)}」已被新版剪映（6.0+）本地加密，无法直接修改；建议用 jianying_create_draft 创建全新草稿并在剪映中打开编辑。`);
    }
    return JSON.parse(raw);
  }
  throw new Error(`草稿「${basename(draftDir)}」缺少 draft_content.json / draft_info.json。`);
}

function ensureTrack(content, type, trackIndex = 0) {
  if (!Array.isArray(content.tracks)) content.tracks = [];
  const matching = content.tracks.filter((t) => t.type === type);
  while (matching.length <= trackIndex) {
    const tr = {
      attribute: 0,
      flag: 0,
      id: upperUuid(),
      is_default_name: true,
      name: "",
      segments: [],
      type,
    };
    content.tracks.push(tr);
    matching.push(tr);
  }
  return matching[trackIndex];
}

function nextTrackEndUs(track) {
  let maxEnd = 0;
  for (const seg of track.segments || []) {
    const end = (seg.target_timerange?.start || 0) + (seg.target_timerange?.duration || 0);
    if (end > maxEnd) maxEnd = end;
  }
  return maxEnd;
}

function addVideoClipToContent(content, clip) {
  const meta = probeMediaMeta(clip.file_path);
  const track = ensureTrack(content, "video", Number(clip.track_index || 0));
  const speedVal = Number(clip.speed) > 0 ? Number(clip.speed) : 1.0;
  const srcStartUs = secToUs(clip.source_start_sec ?? 0);
  const defaultDurUs = meta.kind === "photo"
    ? secToUs(clip.duration_sec ?? 4)
    : Math.max(US_PER_SEC / 10, meta.durationUs - srcStartUs);
  const targetDurUs = clip.duration_sec !== undefined ? secToUs(clip.duration_sec) : Math.round(defaultDurUs / speedVal);
  const srcDurUs = Math.round(targetDurUs * speedVal);
  const targetStartUs = clip.start_sec !== undefined ? secToUs(clip.start_sec) : nextTrackEndUs(track);

  const matId = upperUuid();
  const speedId = upperUuid();
  const extraRefs = [speedId];

  content.materials.videos.push({
    audio_fade: null,
    category_id: "",
    category_name: "local",
    check_flag: 63487,
    crop: {
      lower_left_x: 0, lower_left_y: 1, lower_right_x: 1, lower_right_y: 1,
      upper_left_x: 0, upper_left_y: 0, upper_right_x: 1, upper_right_y: 0,
    },
    crop_ratio: "free",
    crop_scale: 1,
    duration: Math.max(meta.durationUs, srcStartUs + srcDurUs),
    height: meta.height,
    id: matId,
    local_material_id: "",
    material_id: matId,
    material_name: meta.name,
    media_path: "",
    path: meta.path,
    type: meta.kind === "photo" ? "photo" : "video",
    width: meta.width,
  });

  content.materials.speeds.push({
    curve_speed: null,
    id: speedId,
    mode: 0,
    speed: speedVal,
    type: "speed",
  });

  const segId = upperUuid();
  const scale = Number(clip.scale) > 0 ? Number(clip.scale) : 1.0;
  const volume = clip.volume !== undefined ? Math.max(0, Math.min(2, Number(clip.volume))) : 1.0;

  track.segments.push({
    caption_info: null,
    cartoon: false,
    clip: {
      alpha: 1,
      flip: { horizontal: false, vertical: false },
      rotation: Number(clip.rotation || 0),
      scale: { x: scale, y: scale },
      transform: { x: Number(clip.pos_x || 0), y: Number(clip.pos_y || 0) },
    },
    common_keyframes: [],
    enable_adjust: true,
    enable_color_correct_adjust: false,
    enable_color_curves: true,
    enable_color_match_adjust: false,
    enable_color_wheels: true,
    enable_lut: true,
    enable_smart_color_adjust: false,
    extra_material_refs: extraRefs,
    group_id: "",
    hdr_settings: { intensity: 1, mode: 1, nits: 1000 },
    id: segId,
    intensifies_audio: false,
    is_placeholder: false,
    is_tone_modify: false,
    keyframe_refs: [],
    last_nonzero_volume: 1,
    material_id: matId,
    render_index: Number(clip.track_index || 0),
    reverse: false,
    source_timerange: { start: srcStartUs, duration: srcDurUs },
    speed: speedVal,
    target_timerange: { start: targetStartUs, duration: targetDurUs },
    template_id: "",
    template_scene: "default",
    track_attribute: 0,
    track_render_index: 0,
    uniform_scale: { on: true, value: scale },
    visible: true,
    volume,
  });

  return { segment_id: segId, material_id: matId, start_sec: targetStartUs / US_PER_SEC, duration_sec: targetDurUs / US_PER_SEC };
}

function addAudioClipToContent(content, clip) {
  const meta = probeMediaMeta(clip.file_path);
  const track = ensureTrack(content, "audio", Number(clip.track_index || 0));
  const speedVal = Number(clip.speed) > 0 ? Number(clip.speed) : 1.0;
  const srcStartUs = secToUs(clip.source_start_sec ?? 0);
  const defaultDurUs = Math.max(US_PER_SEC / 10, meta.durationUs - srcStartUs);
  const targetDurUs = clip.duration_sec !== undefined ? secToUs(clip.duration_sec) : Math.round(defaultDurUs / speedVal);
  const srcDurUs = Math.round(targetDurUs * speedVal);
  const targetStartUs = clip.start_sec !== undefined ? secToUs(clip.start_sec) : nextTrackEndUs(track);

  const matId = upperUuid();
  const speedId = upperUuid();
  const extraRefs = [speedId];

  content.materials.audios.push({
    app_id: 0,
    category_id: "",
    category_name: "local",
    check_flag: 1,
    duration: Math.max(meta.durationUs, srcStartUs + srcDurUs),
    id: matId,
    local_material_id: "",
    music_id: matId,
    name: meta.name,
    path: meta.path,
    resource_id: "",
    source_platform: 0,
    type: "extract_music",
    wave_points: [],
  });
  content.materials.speeds.push({
    curve_speed: null,
    id: speedId,
    mode: 0,
    speed: speedVal,
    type: "speed",
  });

  const fadeInUs = secToUs(clip.fade_in_sec ?? 0);
  const fadeOutUs = secToUs(clip.fade_out_sec ?? 0);
  if (fadeInUs > 0 || fadeOutUs > 0) {
    const fadeId = upperUuid();
    content.materials.audio_fades.push({
      fade_in_duration: fadeInUs,
      fade_out_duration: fadeOutUs,
      fade_type: 0,
      id: fadeId,
      type: "audio_fade",
    });
    extraRefs.push(fadeId);
  }

  const segId = upperUuid();
  const volume = clip.volume !== undefined ? Math.max(0, Math.min(2, Number(clip.volume))) : 1.0;
  track.segments.push({
    caption_info: null,
    clip: null,
    common_keyframes: [],
    enable_adjust: false,
    extra_material_refs: extraRefs,
    group_id: "",
    id: segId,
    intensifies_audio: false,
    is_placeholder: false,
    is_tone_modify: false,
    keyframe_refs: [],
    last_nonzero_volume: 1,
    material_id: matId,
    render_index: 0,
    reverse: false,
    source_timerange: { start: srcStartUs, duration: srcDurUs },
    speed: speedVal,
    target_timerange: { start: targetStartUs, duration: targetDurUs },
    track_attribute: 0,
    track_render_index: 0,
    visible: true,
    volume,
  });

  return { segment_id: segId, material_id: matId, start_sec: targetStartUs / US_PER_SEC, duration_sec: targetDurUs / US_PER_SEC };
}

function hexToRgbUnit(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || "").trim());
  if (!m) return [1, 1, 1];
  const n = parseInt(m[1], 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

function addTextClipToContent(content, item) {
  const textStr = String(item.text || "").trim();
  if (!textStr) throw new Error("字幕/文字内容 text 不能为空。");
  const track = ensureTrack(content, "text", Number(item.track_index || 0));
  const startUs = item.start_sec !== undefined ? secToUs(item.start_sec) : nextTrackEndUs(track);
  const durUs = secToUs(item.duration_sec ?? 3);
  if (durUs <= 0) throw new Error("字幕时长 duration_sec 必须大于 0。");

  const matId = upperUuid();
  const rgb = hexToRgbUnit(item.color || "#FFFFFF");
  const fontSize = Number(item.font_size) > 0 ? Number(item.font_size) : 8;
  const richContent = JSON.stringify({
    styles: [
      {
        fill: { alpha: 1, content: { render_type: "solid", solid: { alpha: 1, color: rgb } } },
        range: [0, textStr.length],
        size: fontSize,
        bold: Boolean(item.bold),
        italic: Boolean(item.italic),
      },
    ],
    text: textStr,
  });

  content.materials.texts.push({
    add_type: 0,
    alignment: 1,
    background_alpha: 1,
    background_color: "",
    background_height: 0.14,
    background_round_radius: 0,
    background_style: 0,
    background_width: 0.14,
    bold_width: 0,
    border_alpha: 1,
    border_color: "#000000",
    border_width: 0.08,
    check_flag: 7,
    content: richContent,
    font_category_id: "",
    font_category_name: "",
    font_id: "",
    font_name: "",
    font_path: "",
    font_resource_id: "",
    font_size: fontSize,
    font_source_platform: 0,
    font_team_id: "",
    font_title: "none",
    font_url: "",
    fonts: [],
    global_alpha: 1,
    has_shadow: false,
    id: matId,
    initial_scale: 1,
    is_rich_text: false,
    letter_spacing: 0,
    line_spacing: 0.02,
    recognize_type: 0,
    style_name: "",
    text_alpha: 1,
    text_color: item.color || "#FFFFFF",
    text_size: 30,
    type: "subtitle",
  });

  const segId = upperUuid();
  track.segments.push({
    caption_info: null,
    cartoon: false,
    clip: {
      alpha: 1,
      flip: { horizontal: false, vertical: false },
      rotation: 0,
      scale: { x: 1, y: 1 },
      transform: { x: Number(item.pos_x ?? 0), y: Number(item.pos_y ?? -0.78) },
    },
    common_keyframes: [],
    enable_adjust: false,
    extra_material_refs: [],
    group_id: "",
    id: segId,
    is_placeholder: false,
    keyframe_refs: [],
    material_id: matId,
    render_index: 14000,
    source_timerange: null,
    speed: 1,
    target_timerange: { start: startUs, duration: durUs },
    track_attribute: 0,
    track_render_index: 0,
    uniform_scale: { on: true, value: 1 },
    visible: true,
    volume: 1,
  });
  return { segment_id: segId, material_id: matId, start_sec: startUs / US_PER_SEC, duration_sec: durUs / US_PER_SEC };
}

function parseSrtTimestampSec(ts) {
  const m = /^(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})$/.exec(ts.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  const sec = Number(m[3]);
  const ms = Number(m[4].padEnd(3, "0"));
  return h * 3600 + min * 60 + sec + ms / 1000;
}

function parseSrt(srtText) {
  const entries = [];
  const blocks = String(srtText || "").replace(/^\uFEFF/, "").split(/\r?\n\r?\n+/);
  for (const block of blocks) {
    const lines = block.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length < 2) continue;
    const timeLineIdx = lines.findIndex((l) => l.includes("-->"));
    if (timeLineIdx < 0) continue;
    const [rawStart, rawEnd] = lines[timeLineIdx].split("-->");
    const startSec = parseSrtTimestampSec(rawStart || "");
    const endSec = parseSrtTimestampSec((rawEnd || "").trim().split(/\s+/)[0] || "");
    const text = lines.slice(timeLineIdx + 1).join("\n").trim();
    if (startSec !== null && endSec !== null && endSec > startSec && text) {
      entries.push({ start_sec: startSec, duration_sec: endSec - startSec, text });
    }
  }
  return entries;
}

const TOOLS = [
  {
    name: "jianying_get_draft_root",
    description: "探测本机剪映专业版 / CapCut 草稿根目录与可用状态（L0 只读）。",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "jianying_list_drafts",
    description: "列出剪映草稿目录中的所有草稿、修改时间与是否加密（L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 200, description: "最多返回条数，默认 50" },
      },
    },
  },
  {
    name: "jianying_create_draft",
    description: "在剪映草稿目录创建一个全新的明文标准草稿（兼容 macOS 与 Windows 剪映专业版 / CapCut）。",
    inputSchema: {
      type: "object",
      properties: {
        draft_name: { type: "string", description: "草稿目录名（也是剪映显示的标题）" },
        width: { type: "integer", description: "画布宽度，默认 1080（竖屏）或 1920（横屏）" },
        height: { type: "integer", description: "画布高度，默认 1920（竖屏）或 1080（横屏）" },
        fps: { type: "integer", description: "帧率，默认 30" },
        overwrite: { type: "boolean", description: "同名草稿已存在时是否覆盖（默认 false）" },
      },
      required: ["draft_name"],
    },
  },
  {
    name: "jianying_inspect_draft",
    description: "查看指定剪映草稿的画布分辨率、时长、轨道、片段与素材清单（L0 只读）。",
    inputSchema: {
      type: "object",
      properties: {
        draft_name: { type: "string", description: "草稿名称" },
      },
      required: ["draft_name"],
    },
  },
  {
    name: "jianying_add_video_clip",
    description: "向剪映草稿添加本地视频或图片片段（自动探测时长与分辨率，支持裁剪、倍速、音量、缩放与位置）。",
    inputSchema: {
      type: "object",
      properties: {
        draft_name: { type: "string" },
        file_path: { type: "string", description: "本地视频或图片文件绝对路径" },
        start_sec: { type: "number", description: "放入时间轴的起始秒数（留空默认顺接该轨道末尾）" },
        duration_sec: { type: "number", description: "在时间轴占用的时长秒数（可选）" },
        source_start_sec: { type: "number", description: "原素材裁剪起始秒数（默认 0）" },
        speed: { type: "number", description: "倍速（默认 1.0）" },
        volume: { type: "number", description: "音量 0~2（默认 1.0）" },
        scale: { type: "number", description: "画面缩放比例（默认 1.0）" },
        pos_x: { type: "number" },
        pos_y: { type: "number" },
        track_index: { type: "integer", minimum: 0, description: "视频轨序号，默认 0（主轨）" },
      },
      required: ["draft_name", "file_path"],
    },
  },
  {
    name: "jianying_add_audio_clip",
    description: "向剪映草稿添加配音或 BGM 音频片段（支持淡入淡出、音量、倍速与轨道选择）。",
    inputSchema: {
      type: "object",
      properties: {
        draft_name: { type: "string" },
        file_path: { type: "string", description: "本地音频文件绝对路径" },
        start_sec: { type: "number", description: "放入时间轴起始秒数（留空顺接轨尾）" },
        duration_sec: { type: "number" },
        source_start_sec: { type: "number" },
        volume: { type: "number", description: "音量 0~2（BGM 建议 0.2~0.35）" },
        fade_in_sec: { type: "number" },
        fade_out_sec: { type: "number" },
        speed: { type: "number" },
        track_index: { type: "integer", minimum: 0 },
      },
      required: ["draft_name", "file_path"],
    },
  },
  {
    name: "jianying_add_text_subtitle",
    description: "向剪映草稿添加文字或字幕片段（支持字号、颜色、加粗、位置与起止时间）。",
    inputSchema: {
      type: "object",
      properties: {
        draft_name: { type: "string" },
        text: { type: "string" },
        start_sec: { type: "number" },
        duration_sec: { type: "number" },
        font_size: { type: "number", description: "字号（默认 8）" },
        color: { type: "string", description: "十六进制颜色，如 #FFFFFF 或 #FFD700" },
        bold: { type: "boolean" },
        pos_x: { type: "number" },
        pos_y: { type: "number", description: "纵向位置，-0.78 约在画面底部字幕区" },
        track_index: { type: "integer", minimum: 0 },
      },
      required: ["draft_name", "text"],
    },
  },
  {
    name: "jianying_import_srt_subtitles",
    description: "批量将 .srt 字幕文件或 SRT 文本导入剪映草稿文字轨。",
    inputSchema: {
      type: "object",
      properties: {
        draft_name: { type: "string" },
        srt_file_path: { type: "string", description: "本地 .srt 文件路径（与 srt_content 二选一）" },
        srt_content: { type: "string", description: "SRT 字幕正文文本（与 srt_file_path 二选一）" },
        font_size: { type: "number" },
        color: { type: "string" },
        pos_y: { type: "number" },
        track_index: { type: "integer", minimum: 0 },
      },
      required: ["draft_name"],
    },
  },
  {
    name: "jianying_build_from_storyboard",
    description: "根据完整分镜脚本一次性组装多轨剪映草稿（含视频/图片主轨、配音与 BGM 音频轨、字幕/SRT），生成后打开剪映即可直接微调与导出。",
    inputSchema: {
      type: "object",
      properties: {
        draft_name: { type: "string" },
        width: { type: "integer", description: "默认 1080" },
        height: { type: "integer", description: "默认 1920" },
        fps: { type: "integer", description: "默认 30" },
        overwrite: { type: "boolean" },
        videos: {
          type: "array",
          items: {
            type: "object",
            properties: {
              file_path: { type: "string" },
              start_sec: { type: "number" },
              duration_sec: { type: "number" },
              source_start_sec: { type: "number" },
              speed: { type: "number" },
              volume: { type: "number" },
              scale: { type: "number" },
              track_index: { type: "integer" },
            },
            required: ["file_path"],
          },
        },
        audios: {
          type: "array",
          items: {
            type: "object",
            properties: {
              file_path: { type: "string" },
              start_sec: { type: "number" },
              duration_sec: { type: "number" },
              volume: { type: "number" },
              fade_in_sec: { type: "number" },
              fade_out_sec: { type: "number" },
              track_index: { type: "integer" },
            },
            required: ["file_path"],
          },
        },
        subtitles: {
          type: "array",
          items: {
            type: "object",
            properties: {
              text: { type: "string" },
              start_sec: { type: "number" },
              duration_sec: { type: "number" },
              font_size: { type: "number" },
              color: { type: "string" },
              pos_y: { type: "number" },
            },
            required: ["text"],
          },
        },
        srt_content: { type: "string" },
      },
      required: ["draft_name"],
    },
  },
  {
    name: "jianying_delete_draft",
    description: "删除剪映草稿目录中的指定草稿文件夹（高危写入操作，请确认草稿名）。",
    inputSchema: {
      type: "object",
      properties: {
        draft_name: { type: "string" },
      },
      required: ["draft_name"],
    },
  },
];

function requireDraftRoot(allowCreate = false) {
  const root = resolveDraftRoot({ allowCreate });
  if (!root) {
    throw new Error("未检测到本机剪映专业版 / CapCut 草稿目录。请先打开一次剪映专业版，或在配置中填写 JIANYING_DRAFT_ROOT 路径。");
  }
  return root;
}

function callTool(name, args = {}) {
  switch (name) {
    case "jianying_get_draft_root": {
      const root = resolveDraftRoot();
      return {
        detected: Boolean(root),
        draft_root: root,
        candidates: candidateDraftRoots(),
        note: root
          ? "已检测到剪映草稿根目录；创建的草稿会自动出现在剪映首页草稿列表中。"
          : "未自动检测到剪映草稿目录，请填写 JIANYING_DRAFT_ROOT 或先安装并打开一次剪映专业版。",
      };
    }
    case "jianying_list_drafts": {
      const root = requireDraftRoot();
      const limit = Math.max(1, Math.min(200, Number(args.limit) || 50));
      const entries = [];
      for (const dirent of readdirSync(root, { withFileTypes: true })) {
        if (!dirent.isDirectory() || dirent.name.startsWith(".")) continue;
        const dir = join(root, dirent.name);
        const st = statSync(dir);
        let encrypted = false;
        let durationSec = null;
        let readable = false;
        for (const f of ["draft_content.json", "draft_info.json"]) {
          const fp = join(dir, f);
          if (!existsSync(fp)) continue;
          const head = readFileSync(fp, "utf8").slice(0, 64).trimStart();
          if (head.startsWith("{")) {
            readable = true;
            try {
              const parsed = JSON.parse(readFileSync(fp, "utf8"));
              if (typeof parsed.duration === "number") durationSec = Math.round((parsed.duration / US_PER_SEC) * 100) / 100;
            } catch {}
          } else {
            encrypted = true;
          }
          break;
        }
        entries.push({
          draft_name: dirent.name,
          updated_at: st.mtime.toISOString(),
          readable,
          encrypted,
          duration_sec: durationSec,
        });
      }
      entries.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
      return { draft_root: root, total: entries.length, drafts: entries.slice(0, limit) };
    }
    case "jianying_create_draft": {
      const root = requireDraftRoot(true);
      const draftName = String(args.draft_name || "").trim();
      const draftDir = assertUnderDraftRoot(root, draftName);
      if (existsSync(draftDir) && !args.overwrite) {
        throw new Error(`草稿「${draftName}」已存在。如需覆盖请传 overwrite=true，或换一个新的 draft_name。`);
      }
      const width = Math.max(240, Math.min(7680, Number(args.width) || 1080));
      const height = Math.max(240, Math.min(7680, Number(args.height) || 1920));
      const fps = Math.max(15, Math.min(120, Number(args.fps) || 30));
      const content = createEmptyDraftContent(width, height, fps, draftName);
      saveDraftFiles(draftDir, content, draftName);
      return { ok: true, draft_name: draftName, draft_dir: draftDir, width, height, fps };
    }
    case "jianying_inspect_draft": {
      const root = requireDraftRoot();
      const draftName = String(args.draft_name || "").trim();
      const draftDir = assertUnderDraftRoot(root, draftName);
      const content = loadDraftContent(draftDir);
      return {
        draft_name: draftName,
        draft_dir: draftDir,
        canvas: content.canvas_config,
        fps: content.fps,
        duration_sec: Math.round(((content.duration || 0) / US_PER_SEC) * 100) / 100,
        tracks: (content.tracks || []).map((t, idx) => ({
          index: idx,
          type: t.type,
          segment_count: (t.segments || []).length,
        })),
        material_counts: {
          videos: content.materials?.videos?.length || 0,
          audios: content.materials?.audios?.length || 0,
          texts: content.materials?.texts?.length || 0,
        },
      };
    }
    case "jianying_add_video_clip": {
      const root = requireDraftRoot();
      const draftName = String(args.draft_name || "").trim();
      const draftDir = assertUnderDraftRoot(root, draftName);
      const content = loadDraftContent(draftDir);
      const added = addVideoClipToContent(content, args);
      const totalUs = saveDraftFiles(draftDir, content, draftName);
      return { ok: true, draft_name: draftName, ...added, total_duration_sec: totalUs / US_PER_SEC };
    }
    case "jianying_add_audio_clip": {
      const root = requireDraftRoot();
      const draftName = String(args.draft_name || "").trim();
      const draftDir = assertUnderDraftRoot(root, draftName);
      const content = loadDraftContent(draftDir);
      const added = addAudioClipToContent(content, args);
      const totalUs = saveDraftFiles(draftDir, content, draftName);
      return { ok: true, draft_name: draftName, ...added, total_duration_sec: totalUs / US_PER_SEC };
    }
    case "jianying_add_text_subtitle": {
      const root = requireDraftRoot();
      const draftName = String(args.draft_name || "").trim();
      const draftDir = assertUnderDraftRoot(root, draftName);
      const content = loadDraftContent(draftDir);
      const added = addTextClipToContent(content, args);
      const totalUs = saveDraftFiles(draftDir, content, draftName);
      return { ok: true, draft_name: draftName, ...added, total_duration_sec: totalUs / US_PER_SEC };
    }
    case "jianying_import_srt_subtitles": {
      const root = requireDraftRoot();
      const draftName = String(args.draft_name || "").trim();
      const draftDir = assertUnderDraftRoot(root, draftName);
      const content = loadDraftContent(draftDir);
      let srtText = String(args.srt_content || "");
      if (!srtText && args.srt_file_path) {
        const abs = resolve(String(args.srt_file_path));
        if (!existsSync(abs)) throw new Error(`找不到字幕文件：${abs}`);
        srtText = readFileSync(abs, "utf8");
      }
      const items = parseSrt(srtText);
      if (items.length === 0) throw new Error("未从 SRT 内容中解析出有效字幕条目，请检查时间戳格式（00:00:01,000 --> 00:00:03,000）。");
      for (const item of items) {
        addTextClipToContent(content, {
          ...item,
          font_size: args.font_size,
          color: args.color,
          pos_y: args.pos_y,
          track_index: args.track_index,
        });
      }
      const totalUs = saveDraftFiles(draftDir, content, draftName);
      return { ok: true, draft_name: draftName, imported_count: items.length, total_duration_sec: totalUs / US_PER_SEC };
    }
    case "jianying_build_from_storyboard": {
      const root = requireDraftRoot(true);
      const draftName = String(args.draft_name || "").trim();
      const draftDir = assertUnderDraftRoot(root, draftName);
      if (existsSync(draftDir) && !args.overwrite) {
        throw new Error(`草稿「${draftName}」已存在，请更换 draft_name 或传 overwrite=true。`);
      }
      const width = Math.max(240, Math.min(7680, Number(args.width) || 1080));
      const height = Math.max(240, Math.min(7680, Number(args.height) || 1920));
      const fps = Math.max(15, Math.min(120, Number(args.fps) || 30));
      const content = createEmptyDraftContent(width, height, fps, draftName);
      const videoResults = (Array.isArray(args.videos) ? args.videos : []).map((v) => addVideoClipToContent(content, v));
      const audioResults = (Array.isArray(args.audios) ? args.audios : []).map((a) => addAudioClipToContent(content, a));
      const subResults = (Array.isArray(args.subtitles) ? args.subtitles : []).map((s) => addTextClipToContent(content, s));
      let srtCount = 0;
      if (args.srt_content) {
        const parsed = parseSrt(String(args.srt_content));
        for (const item of parsed) addTextClipToContent(content, item);
        srtCount = parsed.length;
      }
      const totalUs = saveDraftFiles(draftDir, content, draftName);
      return {
        ok: true,
        draft_name: draftName,
        draft_dir: draftDir,
        width,
        height,
        fps,
        video_clips: videoResults.length,
        audio_clips: audioResults.length,
        subtitle_clips: subResults.length + srtCount,
        total_duration_sec: Math.round((totalUs / US_PER_SEC) * 100) / 100,
        next_step: "草稿已落盘，打开剪映专业版即可在首页草稿箱中直接预览、微调并一键导出成片。",
      };
    }
    case "jianying_delete_draft": {
      const root = requireDraftRoot();
      const draftName = String(args.draft_name || "").trim();
      const draftDir = assertUnderDraftRoot(root, draftName);
      if (!existsSync(draftDir)) throw new Error(`草稿「${draftName}」不存在。`);
      rmSync(draftDir, { recursive: true, force: true });
      return { ok: true, deleted: draftName };
    }
    default:
      throw new Error(`未知工具：${name}`);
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
  const { id, method, params } = parsed;
  if (method === "notifications/initialized" || method === "notifications/cancelled") return;
  if (method === "ping") {
    sendResult(id, {});
    return;
  }
  if (method === "initialize") {
    if (VERIFY_ON_INIT) {
      const root = resolveDraftRoot({ allowCreate: Boolean(CUSTOM_DRAFT_ROOT) });
      if (!root) {
        sendError(id, -32000, "未检测到剪映专业版 / CapCut 本地草稿目录。请先安装并打开一次剪映，或手工填写 JIANYING_DRAFT_ROOT 目录路径。");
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
      sendResult(id, toolSuccess(callTool(params?.name, params?.arguments || {})));
    } catch (err) {
      sendResult(id, toolError(err));
    }
    return;
  }
  if (id !== undefined && id !== null) {
    sendError(id, -32601, `Method not found: ${method}`);
  }
});
