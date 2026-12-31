/**
 * H3 全能参考聚合 —— 前端面板
 *
 * 一个节点做完参数 + 素材的聚合：
 *   · 顶部状态条：一采 / 二采 / 帧数 / 启用素材数 实时跟着参数变
 *   · 参数卡：比例（8 个胶囊）、放大倍率（2× / 1.5×）、二采MP挡位、
 *            参考图短边、视频时长、提示词
 *   · 参考图 9 槽：点缩略图选图（支持一次多选顺着往后填），也可把图片/音频/视频直接拖进对应槽位或缺省分流到空槽；
 *                右上角独立开关、缩略图下方显示「原图尺寸 → 短边限制后的尺寸」
 *   · 参考音频 3 槽 + 参考视频 1 槽：点槽位选文件；音频可点左侧按钮试听（波形进度），
 *                视频可点画面试看（带声音、进度条与时间）；带时长 / 采样率 / 波形 / 元信息
 *   · 续接视频 1 槽：点卡片选文件（可小窗试看），同样支持拖入视频；头部带 续接帧数 5 / 22 / 39 三档与续接开关，
 *                输出视频末尾 N 帧到「续接帧」，供 MiniMaxH3AddGuide 续接
 *   · 每个槽位右上角（音频在行尾）都有自己的独立开关；空槽（未选素材）开关禁用置灰
 *   · 节点没有任何输入口；只输出 1 个「参考包」，接 H3 输出聚合节点展开成 25 路（第 25 路为放大倍率浮点透传）
 *
 * 数据怎么存：全部写进后端定义好的隐藏 widget（提示词 / 比例 / 放大倍率 / 二采MP挡位 /
 * 参考短边 / 视频时长 / 配置数据），workflow JSON 原样保存，不另开存储。
 *
 * 几条约定（和 dogking-tools 其它节点一致）：
 *   1. DOM 事件 stopPropagation，避免拖输入框把整个节点拖走；keydown 也要拦，不然打字会触发画布快捷键。
 *   2. 拖文件选择框 / 读元数据都是异步的，busy 里做去重，防止连点弹一串请求。
 *   3. 面板默认横向两区（左参考图大图、右参数与素材），面板高度按实际内容测量，只由宽度推导，不写依赖节点高度的反馈环。
 *   4. 打开工作流时不发任何请求 —— 只有存在路径且 meta 缓存里没有的槽位才去查尺寸。
 */

const comfyAPI = window.comfyAPI || {};
const app = comfyAPI.app?.app;
const api = comfyAPI.api?.api;

import { skinGlassNode } from "../lib/glass-node.js";
import { t, optionLabel, localizeBackendText } from "../lib/i18n.js";
import { convertDialogueText, unwrapDialogueText } from "../lib/h3-prompt-tools.js";
import {
  pickUploadOrFallback, legacyPick, pickImagePaths,
  uploadToInput, uploadRouteMissingMessage,
  hasFileTransfer, filesFromDataTransfer,
  AUDIO_ACCEPT, AUDIO_MEDIA_EXTENSIONS, VIDEO_ACCEPT, VIDEO_EXTENSIONS,
} from "../lib/browser-files.js";
import { planHubDrop } from "../lib/h3-ref-drop.js";

const NODE_NAME = "DogkingH3RefHub";
const OUT_NODE_NAME = "DogkingH3RefHubOut";
const MAX_IMAGES = 9;
const MAX_AUDIOS = 3;
const PANEL_HEIGHT = 1132;       // 回退高度；实际面板高度由 applyResponsiveLayout 按内容实测
const PANEL_WIDTH = 1120;        // 默认/最小节点宽度：横向两区（左参考图大图 3×3，右参数与素材），不挤成竖排
const BASE_THUMB_H = 96;
const THUMB_MIN_H = 120;
const THUMB_MAX_H = 220;
const THUMB_WIDE_MIN_H = 150;
const THUMB_WIDE_MAX_H = 280;
const WIDE_MIN_W = 1080;         // 面板宽度达到该值时横向分成「左：参考图」「右：参数/提示词/音视频/续接」两个区域
const NODE_H_PAD = 38;           // 节点标题栏 + 边距（面板高之外的高度）
const CONTINUE_FRAMES = [5, 22, 39];

  /**
   * 按节点定义补足输出口。
   *
   * 旧工作流保存的 outputs 数组可能少一个「放大倍率」口，ComfyUI 恢复时不会自动
   * 多出来；这里按 nodeData.output / output_name 在尾部补齐（主节点只保留参考包口），
   * 已有连线（按名字复用原槽对象）不受影响。输出聚合节点同理（第 25 路 放大倍率）。
   */
  function ensureOutputs(node, nodeData) {
    const types = nodeData?.output;
    if (!node || !Array.isArray(types) || !Array.isArray(node.outputs)) return;
    const names = nodeData.output_name || [];
    const desired = types.map((type, i) => ({
      name: String(names[i] || `out${i}`),
      type: String(type || ""),
    }));
    if (node.outputs.length === desired.length
        && desired.every((d, i) => node.outputs[i]?.name === d.name)) {
      return;
    }
    const existing = node.outputs.slice();
    const used = new Set();
    const result = [];
    for (const d of desired) {
      let slot = existing.find((o) => o && !used.has(o) && o.name === d.name);
      if (!slot) {
        node.addOutput(d.name, d.type, {});
        slot = node.outputs[node.outputs.length - 1];
      }
      used.add(slot);
      result.push(slot);
    }
    node.outputs.splice(0, node.outputs.length, ...result);
    node.setDirtyCanvas?.(true, true);
  }
const DEFAULT_CONTINUE_FRAMES = 5;

/** 按节点宽度算参考图缩略图高度：3 列 4:3，节点拉宽时同步变高（上限 220），不再被压成细条 */
function computeThumbHeight(panelWidth) {
  const colW = Math.max(120, (num(panelWidth, 560) - 24 - 16) / 3);
  return Math.round(clamp(colW * 0.75, THUMB_MIN_H, THUMB_MAX_H));
}

/** 参考图网格高度随缩略图变高：每行多出 (thumbH - 96)，共 3 行 */
function computePanelHeight(panelWidth) {
  return PANEL_HEIGHT + 3 * (computeThumbHeight(panelWidth) - BASE_THUMB_H);
}

// 后端 required 里的 7 个 widget，面板接管显示，节点上全部隐藏
const HIDDEN_WIDGETS = [
  "提示词", "比例", "放大倍率", "二采MP挡位",
  "参考短边", "视频时长", "配置数据",
];

const HUB_WIDGET_ORDER_V2 = [
  "提示词", "比例", "放大倍率", "二采MP挡位",
  "参考短边", "视频时长", "配置数据",
];
const HUB_WIDGET_ORDER_V1 = [
  "提示词", "画面比例", "一采像素", "对齐倍数",
  "二采像素", "参考短边", "视频时长", "配置数据",
];

const DEFAULT_RATIO = "16:9";
const DEFAULT_SCALE = "2×";
const DEFAULT_TIER = "2.359M · 2048×1152";
const DEFAULT_SHORT_EDGE = 928;
const DEFAULT_SECONDS = 10;
const RES_PRESET_URL = "/dogking-tools/resolution_presets";
let RES_PRESET_DATA = null;
let RES_PRESET_PROMISE = null;

function loadResolutionPresets() {
  if (RES_PRESET_DATA) return Promise.resolve(RES_PRESET_DATA);
  if (RES_PRESET_PROMISE) return RES_PRESET_PROMISE;
  RES_PRESET_PROMISE = api.fetchApi(RES_PRESET_URL)
    .then((res) => res.ok ? res.json() : Promise.reject(new Error("HTTP " + res.status)))
    .then((data) => {
      RES_PRESET_DATA = data;
      return data;
    })
    .catch((err) => {
      RES_PRESET_PROMISE = null;
      console.warn("[dogking-tools] 分辨率搭配表加载失败", err);
      return null;
    });
  return RES_PRESET_PROMISE;
}

function findPresetRow(ratio, scale, tier) {
  const rows = Array.isArray(RES_PRESET_DATA?.rows) ? RES_PRESET_DATA.rows : [];
  if (!rows.length) return null;
  const same = rows.filter((r) => r.ratio === ratio && r.scale === scale);
  if (!same.length) return rows.find((r) => r.ratio === ratio) || rows[0];
  return same.find((r) => r.tier === tier) || same[0];
}

function remapLegacyHubValues(node, values) {
  if (!Array.isArray(values) || values.length !== HUB_WIDGET_ORDER_V1.length) return values;
  const pick = (name) => {
    const idx = HUB_WIDGET_ORDER_V1.indexOf(name);
    return idx >= 0 && idx < values.length ? values[idx] : undefined;
  };
  const ratioNames = RES_PRESET_DATA?.ratios || ["1:1", "2:3", "3:2", "3:4", "4:3", "9:16", "16:9", "21:9"];
  const oldRatio = String(pick("画面比例") || "");
  const ratio = ratioNames.includes(oldRatio) ? oldRatio : DEFAULT_RATIO;
  const defaultOf = (name, fallback = "") => {
    const w = (node.widgets || []).find((x) => x && x.name === name);
    return w ? w.value : fallback;
  };
  return HUB_WIDGET_ORDER_V2.map((name) => {
    if (name === "比例") return ratio;
    if (name === "放大倍率") return DEFAULT_SCALE;
    if (name === "二采MP挡位") return defaultOf(name, DEFAULT_TIER);
    const old = pick(name);
    return old !== undefined ? old : defaultOf(name, "");
  });
}

// 和后端 h3_ref_hub.ASPECT_RATIOS 一致
const ASPECT = {
  "1:1": [1, 1], "2:3": [2, 3], "3:2": [3, 2], "3:4": [3, 4],
  "4:3": [4, 3], "9:16": [9, 16], "16:9": [16, 9], "21:9": [21, 9],
};
// 面板上的比例胶囊：常用的排前面，两行四列
const RATIO_BUTTONS = [
  { key: "16:9", sub: "横屏" }, { key: "9:16", sub: "竖屏" },
  { key: "1:1", sub: "方形" }, { key: "4:3", sub: "横屏" },
  { key: "3:4", sub: "竖屏" }, { key: "3:2", sub: "横屏" },
  { key: "2:3", sub: "竖屏" }, { key: "21:9", sub: "超宽" },
];

const FPS = 24;
const REF_MAX_SIDE = 4096;

/* ==================================================================== 纯函数 */

/** apiURL：新版前端带 /api 前缀，老版原样返回 */
function apiURL(path) {
  return typeof api?.apiURL === "function" ? api.apiURL(path) : path;
}

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}

function baseName(path) {
  const text = String(path || "").replace(/\\/g, "/");
  const parts = text.split("/").filter(Boolean);
  return parts.length ? parts[parts.length - 1] : text;
}

/** 文本被逐行转换后，按「第几行 + 行内第几列」近似映射光标/选区位置 */
function mapOffsetByLines(oldText, newText, pos) {
  const oldAll = String(oldText || "");
  const newAll = String(newText || "");
  const oldBefore = oldAll.slice(0, clamp(pos, 0, oldAll.length));
  const line = oldBefore.split("\n").length - 1;
  const col = oldBefore.length - oldBefore.lastIndexOf("\n") - 1;
  const oldLines = oldAll.split("\n");
  const newLines = newAll.split("\n");
  if (line >= newLines.length) return newAll.length;
  let offset = 0;
  for (let i = 0; i < line; i += 1) offset += newLines[i].length + 1;
  const oldLine = oldLines[line] || "";
  const newLine = newLines[line];
  const oldPrefix = oldLine.slice(0, col);
  let newCol = Math.min(col, newLine.length);
  if (col === 0) newCol = 0;
  else if (col >= oldLine.length) newCol = newLine.length;
  else {
    const idx = newLine.indexOf(oldPrefix);
    if (idx >= 0) newCol = idx + oldPrefix.length;
  }
  return offset + clamp(newCol, 0, newLine.length);
}

function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(value, lo, hi) {
  return Math.min(hi, Math.max(lo, value));
}

/** 和 Python round() 一致（.5 取偶），保证前端预览和后端计算逐位相同 */
function pyRound(x) {
  const f = Math.floor(x);
  const d = x - f;
  if (d > 0.5) return f + 1;
  if (d < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

/** 视频时长（秒）→ 帧数：max(5, round(秒*24)) 再抬到 17k+5，封顶 3600 */
function computeLength(seconds) {
  const sec = num(seconds, DEFAULT_SECONDS);
  const raw = Math.max(5, pyRound(sec * FPS));
  const len = raw + ((5 - (raw % 17)) % 17);
  return Math.max(5, Math.min(len, 3600));
}

/** 参考图短边限制后的尺寸：和后端 load_reference_image 的缩放规则一致 */
function outputDims(w, h, shortEdge) {
  const tw = Math.max(1, Math.round(num(w, 1)));
  const th = Math.max(1, Math.round(num(h, 1)));
  const target = Math.round(num(shortEdge, 0));
  let scale = 1.0;
  if (target > 0) scale = target / Math.min(tw, th);
  const longSide = Math.max(tw, th) * scale;
  if (longSide > REF_MAX_SIDE) scale *= REF_MAX_SIDE / longSide;
  if (Math.abs(scale - 1) <= 1e-3) return [tw, th];
  return [Math.max(1, pyRound(tw * scale)), Math.max(1, pyRound(th * scale))];
}

/** 参考视频解码尺寸 —— 和后端 reference_video_decode_size（MiniMax adapt_canvas）一致 */
function refVideoDecodeSize(width, height) {
  const w = Math.max(1, Math.round(num(width, 0) || 1));
  const h = Math.max(1, Math.round(num(height, 0) || 1));
  const ratio = w / h;
  let nomW, nomH;
  if (ratio >= 1) { nomW = 768 * ratio; nomH = 768; } else { nomW = 768; nomH = 768 / ratio; }
  const MAX_PIXELS = 768 * 1344;
  if (nomW * nomH > MAX_PIXELS) {
    const s = Math.sqrt(MAX_PIXELS / (nomW * nomH));
    nomW *= s; nomH *= s;
  }
  let cw = Math.max(32, pyRound(nomW / 32) * 32);
  let ch = Math.max(32, pyRound(nomH / 32) * 32);
  if (w * h < cw * ch) {
    cw = Math.max(32, pyRound(w / 32) * 32);
    ch = Math.max(32, pyRound(h / 32) * 32);
  }
  return [cw, ch];
}

/** 参考视频取帧数 —— 和后端 ref_video_frame_count 一致 */
function refVideoFrames(duration) {
  const dur = num(duration, 0);
  if (dur <= 0) return 5;
  let n = Math.min(362, Math.max(5, Math.round(dur * FPS)));
  while (n % 17 !== 5 && n < 362) n += 1;
  return n;
}

function fmtNum(value, decimals) {
  const n = num(value, 0);
  return Number(n.toFixed(decimals)).toString();
}

function fmtDuration(seconds) {
  const s = Math.max(0, num(seconds, 0));
  if (s < 60) return `${s.toFixed(2)} s`;
  const m = Math.floor(s / 60);
  return `${m}:${(s - m * 60).toFixed(1).padStart(4, "0")}`;
}

/** 0:07 这种播放器时钟 */
function fmtClock(seconds) {
  const s = Math.max(0, num(seconds, 0));
  const m = Math.floor(s / 60);
  const r = Math.floor(s % 60);
  return `${m}:${String(r).padStart(2, "0")}`;
}

function truthy(value) {
  if (value === undefined || value === null) return true;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  const text = String(value).trim().toLowerCase();
  if (["0", "false", "no", "off", "关", "停用", "否"].includes(text)) return false;
  if (["1", "true", "yes", "on", "开", "启用", "是"].includes(text)) return true;
  return true;
}

/** 续接帧数：只允许 5 / 22 / 39；畸形值回退 5，其余落到不越界的最近一档（和后端 normalize_continue_frames 一致） */
function normalizeContinueFrames(value) {
  const n = Math.round(num(value, DEFAULT_CONTINUE_FRAMES));
  if (n <= CONTINUE_FRAMES[0]) return CONTINUE_FRAMES[0];
  let best = CONTINUE_FRAMES[0];
  for (const opt of CONTINUE_FRAMES) if (opt <= n) best = opt;
  return best;
}

/** 和后端 parse_hub_config 同一套规范化逻辑 */
function normalizeCfg(raw) {
  let data = {};
  if (raw && typeof raw === "object") data = raw;
  else if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") data = parsed;
    } catch (err) { /* 畸形就按空配置处理 */ }
  }
  const slot = (item) => {
    if (item && typeof item === "object") {
      const path = String(item.path || "").trim();
      return { path, on: path ? (item.on === undefined ? true : truthy(item.on)) : false };
    }
    if (typeof item === "string") {
      const path = item.trim();
      return { path, on: !!path };
    }
    return { path: "", on: false };
  };
  const images = Array.isArray(data.images) ? data.images : [];
  const audios = Array.isArray(data.audios) ? data.audios : [];
  const contSlot = slot(data.continuation);
  const contRaw = data.continuation;
  return {
    images: Array.from({ length: MAX_IMAGES }, (_, i) => slot(images[i])),
    audios: Array.from({ length: MAX_AUDIOS }, (_, i) => slot(audios[i])),
    video: slot(data.video),
    continuation: {
      path: contSlot.path,
      on: contSlot.on,
      frames: normalizeContinueFrames(contRaw && typeof contRaw === "object" ? contRaw.frames : DEFAULT_CONTINUE_FRAMES),
    },
  };
}

function emptyCfg() {
  return normalizeCfg("");
}

/* ==================================================================== 图标 */

const ICON = {
  picture: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2.5"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="M21 15.5l-4.5-4.5L6 20"/></svg>',
  music: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/></svg>',
  video: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="5" width="13" height="14" rx="2.5"/><path d="M15.5 10l6-3.5v11l-6-3.5z"/></svg>',
  ruler: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8l5-5 13 13-5 5z"/><path d="M8 6l1.5 1.5M11 9l1.5 1.5M14 12l1.5 1.5M17 15l1.5 1.5"/></svg>',
  clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/></svg>',
  play: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8.2 5.4v13.2c0 .8 1 1.3 1.6.8l10.1-6.6c.6-.4.6-1.2 0-1.6L9.8 4.6c-.6-.5-1.6 0-1.6.8z"/></svg>',
  pause: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6.5" y="5" width="4" height="14" rx="1.2"/><rect x="13.5" y="5" width="4" height="14" rx="1.2"/></svg>',
  replay: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12a8 8 0 1 0 2.4-5.7L4 8.5"/><path d="M4 4v4.5h4.5"/></svg>',
};

/* ==================================================================== 样式 */

function injectStyles() {
  if (document.getElementById("dk-hub-style")) return;
  const style = document.createElement("style");
  style.id = "dk-hub-style";
  style.textContent = `
.dk-hub, .dk-hub * { box-sizing: border-box; }
.dk-hub {
  --hub-line: rgba(148, 170, 220, 0.15);
  --hub-line2: rgba(148, 170, 220, 0.3);
  --hub-txt: #e7edf9;
  --hub-dim: #94a3c0;
  --hub-faint: #64738f;
  --hub-accent: #6ea8ff;
  --hub-ok: #3ddc97;
  --hub-mono: ui-monospace, "Cascadia Mono", "JetBrains Mono", Consolas, monospace;
  position: relative; width: 100%; height: 100%; min-width: 500px;
  display: flex; flex-direction: column; gap: 8px;
  padding: 10px 12px 8px;
  background:
    radial-gradient(130% 70% at 0% 0%, rgba(80, 120, 255, 0.14), transparent 55%),
    radial-gradient(120% 60% at 100% 0%, rgba(160, 110, 255, 0.12), transparent 55%),
    linear-gradient(180deg, #141a27 0%, #0e121b 100%);
  border: 1px solid rgba(110, 150, 230, 0.22);
  border-radius: 12px;
  color: var(--hub-txt);
  font: 12px/1.35 "Inter", "HarmonyOS Sans SC", "PingFang SC", "Microsoft YaHei UI", system-ui, sans-serif;
  overflow: hidden; user-select: none; -webkit-font-smoothing: antialiased;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.06), 0 10px 30px -18px rgba(0, 0, 0, 0.8);
}
.dk-hub::before {
  content: ""; position: absolute; left: 14px; right: 14px; top: 0; height: 1px; pointer-events: none;
  background: linear-gradient(90deg, transparent, rgba(110, 168, 255, 0.8), rgba(167, 139, 250, 0.8), transparent);
}
.dk-hub button { font-family: inherit; }
.dk-hub.dk-dragging {
  border-color: rgba(110, 168, 255, 0.72);
  box-shadow: inset 0 0 0 1px rgba(110, 168, 255, 0.28), 0 10px 30px -18px rgba(0, 0, 0, 0.8);
}
.dk-hub.dk-dragging::after {
  content: attr(data-drop-hint);
  position: absolute; left: 50%; top: 8px; transform: translateX(-50%);
  z-index: 40; pointer-events: none;
  max-width: 84%; padding: 4px 12px; border-radius: 999px;
  border: 1px solid rgba(110, 168, 255, 0.68);
  background: rgba(13, 20, 35, 0.94);
  color: #eaf2ff; font-size: 10.5px; font-weight: 600; line-height: 1.5;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.45), 0 0 16px rgba(110, 168, 255, 0.22);
}
.dk-hub .drop-target {
  outline: 1.5px dashed rgba(110, 168, 255, 0.95) !important;
  outline-offset: 2px;
  box-shadow: 0 0 0 3px rgba(110, 168, 255, 0.16) !important;
}

/* ---------- 主体布局：默认单列；节点拉宽（.wide）时横向分两个区域 ---------- */
.hub-body { display: flex; flex-direction: column; gap: 8px; flex: 0 0 auto; min-width: 0; }
.hub-main, .hub-side { display: contents; }
.hub-body .hub-params { order: 1; }
.hub-body .hub-mini { order: 2; }
.hub-body .hub-prompt-card { order: 3; }
.hub-body .hub-sec { order: 4; }
.hub-body .hub-media { order: 5; }
.hub-body .hub-cont-sec { order: 6; }
.dk-hub.wide .hub-body { flex-direction: row; align-items: flex-start; gap: 12px; }
.dk-hub.wide .hub-main { display: flex; flex-direction: column; gap: 8px; flex: 1.05 1 0; min-width: 0; }
.dk-hub.wide .hub-side {
  display: flex; flex-direction: column; gap: 8px; flex: 1 1 0; min-width: 0;
  border-left: 1px solid rgba(148, 170, 220, 0.16); padding-left: 12px;
}
.dk-hub.wide .hub-main > *, .dk-hub.wide .hub-side > * { order: 0; }
.dk-hub.wide .vid-thumb { height: 148px; }

/* ---------- 顶部状态条 ---------- */
.hub-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; height: 24px; flex: 0 0 auto; }
.hub-brand { display: flex; align-items: center; gap: 7px; min-width: 0; white-space: nowrap; }
.hub-logo {
  width: 19px; height: 19px; border-radius: 6px; flex: 0 0 auto;
  background: linear-gradient(135deg, #6ea8ff, #a78bfa);
  display: inline-flex; align-items: center; justify-content: center;
  font: 800 10px/1 var(--hub-mono); color: #0b1020;
  box-shadow: 0 0 12px rgba(110, 168, 255, 0.55);
}
.hub-title { font-size: 12.5px; font-weight: 700; letter-spacing: 0.02em; color: #f3f7ff; }
.hub-sub {
  font: 600 8px var(--hub-mono); letter-spacing: 0.12em; color: #9db4dd;
  padding: 2px 5px; border-radius: 4px; background: rgba(110, 168, 255, 0.12);
  border: 1px solid rgba(110, 168, 255, 0.22);
}
.hub-chips { display: flex; align-items: center; gap: 5px; }
.chip {
  display: inline-flex; align-items: center; gap: 5px; height: 22px; padding: 0 8px;
  border-radius: 999px; background: rgba(255, 255, 255, 0.04);
  border: 1px solid rgba(255, 255, 255, 0.07); color: var(--hub-dim);
  font-size: 10px; white-space: nowrap;
}
.chip b { color: #eef3ff; font: 600 10.5px var(--hub-mono); font-variant-numeric: tabular-nums; }
.chip .dot { width: 6px; height: 6px; border-radius: 50%; background: var(--hub-accent); box-shadow: 0 0 6px currentColor; }
.chip.c-two .dot { background: #a78bfa; }
.chip.c-frames .dot { background: #5fd4e8; }
.chip.c-active .dot { background: var(--hub-ok); }

/* ---------- 卡片通用 ---------- */
.hub-card {
  background: linear-gradient(180deg, rgba(255, 255, 255, 0.05), rgba(255, 255, 255, 0.018));
  border: 1px solid var(--hub-line); border-radius: 11px; min-width: 0;
  padding: 8px 10px 9px;
}
.card-h {
  display: flex; align-items: center; justify-content: space-between; gap: 6px;
  margin-bottom: 6px; font-size: 10px; font-weight: 600; letter-spacing: 0.05em;
  color: var(--hub-dim); white-space: nowrap;
}
.card-h .hd { display: inline-flex; align-items: center; }
.card-h .ico {
  width: 6px; height: 6px; border-radius: 2px; margin-right: 5px;
  background: linear-gradient(135deg, #6ea8ff, #a78bfa); display: inline-block;
}
.card-h .en { font: 500 8px var(--hub-mono); letter-spacing: 0.1em; color: var(--hub-faint); }

/* ---------- 参数区 ---------- */
.hub-params { display: grid; grid-template-columns: 1.16fr 1fr 1fr; gap: 8px; flex: 0 0 auto; }
.ratio-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 4px; }
.ratio-pill {
  appearance: none; -webkit-appearance: none; height: 27px; padding: 0 3px;
  border: 1px solid rgba(255, 255, 255, 0.07); background: rgba(255, 255, 255, 0.028);
  border-radius: 7px; cursor: pointer; color: var(--hub-dim);
  display: flex; align-items: center; justify-content: center; gap: 3px;
  transition: border-color 0.15s, background 0.15s, box-shadow 0.15s;
}
.ratio-pill b { font: 600 10.5px var(--hub-mono); color: #c9d6ee; }
.ratio-pill small { font-size: 8.5px; color: var(--hub-faint); }
.ratio-pill:hover { border-color: var(--hub-line2); background: rgba(255, 255, 255, 0.055); }
.ratio-pill.active {
  border-color: rgba(110, 168, 255, 0.7);
  background: linear-gradient(135deg, rgba(110, 168, 255, 0.28), rgba(167, 139, 250, 0.2));
  box-shadow: 0 0 0 1px rgba(110, 168, 255, 0.22), 0 4px 12px -6px rgba(110, 168, 255, 0.55);
}
.ratio-pill.active b { color: #fff; }
.ratio-pill.active small { color: #cfe0ff; }
.ratio-note { margin-top: 5px; font-size: 9.5px; color: var(--hub-faint); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ratio-note b { color: #b9c9e6; font-weight: 600; }

.hub-field { display: flex; align-items: center; gap: 5px; }
.hub-field + .hub-field { margin-top: 5px; }
.hub-field label { flex: 0 0 auto; font-size: 10px; color: var(--hub-faint); }
.dk-hub input[type="number"], .dk-hub select {
  width: 100%; min-width: 0; height: 26px; background: #0a0e16;
  border: 1px solid rgba(148, 170, 220, 0.2); border-radius: 7px;
  color: #eef3ff; font: 600 12px var(--hub-mono); padding: 0 7px; outline: none;
  transition: border-color 0.15s, box-shadow 0.15s;
  appearance: textfield; -webkit-appearance: textfield;
}
.dk-hub input[type="number"]::-webkit-outer-spin-button,
.dk-hub input[type="number"]::-webkit-inner-spin-button { -webkit-appearance: none; margin: 0; }
.dk-hub input[type="number"]:focus, .dk-hub select:focus {
  border-color: rgba(110, 168, 255, 0.75); box-shadow: 0 0 0 2px rgba(110, 168, 255, 0.18);
}
.dk-hub select { cursor: pointer; padding-right: 2px; font-size: 11px; }
.dk-hub select option { background: #0d1220; color: #e7edf9; }
.unit { font-size: 9.5px; color: var(--hub-faint); flex: 0 0 auto; }
.readout { display: flex; align-items: baseline; gap: 5px; margin-top: 6px; white-space: nowrap; overflow: hidden; }
.readout b { font: 700 15px/1 var(--hub-mono); letter-spacing: 0; color: #f4f8ff; font-variant-numeric: tabular-nums; }
.readout small { font: 500 9.5px var(--hub-mono); color: var(--hub-dim); overflow: hidden; text-overflow: ellipsis; }
.card-two .readout b { color: #d6c6ff; }
.card-two .card-h .ico { background: linear-gradient(135deg, #a78bfa, #f07fd2); }

/* ---------- 短边 / 时长 ---------- */
.hub-mini { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; flex: 0 0 auto; }
.mini-card { display: flex; align-items: center; gap: 7px; padding: 6px 10px; min-width: 0; }
.mini-card .card-ico {
  width: 24px; height: 24px; flex: 0 0 auto; border-radius: 7px;
  display: flex; align-items: center; justify-content: center;
  background: rgba(110, 168, 255, 0.12); color: #8fb8ff;
}
.mini-card .card-ico.mint { background: rgba(61, 220, 151, 0.12); color: #7fe9c1; }
.mini-card .card-ico svg { width: 13px; height: 13px; }
.mini-card label { font-size: 10px; color: var(--hub-dim); white-space: nowrap; flex: 0 0 auto; }
.mini-card input[type="number"] { width: 56px; height: 25px; text-align: center; padding: 0 4px; flex: 0 0 auto; }
.mini-read { flex: 1 1 auto; min-width: 0; text-align: right; line-height: 1.25; white-space: nowrap; overflow: hidden; }
.mini-read b { display: block; font: 700 11px var(--hub-mono); color: #eef4ff; overflow: hidden; text-overflow: ellipsis; }
.mini-read small { display: block; font: 500 8.5px var(--hub-mono); color: var(--hub-faint); overflow: hidden; text-overflow: ellipsis; }

/* ---------- 提示词 ---------- */
.hub-prompt-card { position: relative; padding: 8px 10px 10px; flex: 0 0 auto; }
.hub-prompt-card .card-h { margin-bottom: 5px; }
.prompt-head-right { display: inline-flex; align-items: center; gap: 5px; margin-left: auto; min-width: 0; }
.hub-count { font: 500 9.5px var(--hub-mono); color: var(--hub-faint); }
.prompt-tool-btn {
  appearance: none; -webkit-appearance: none; height: 20px; padding: 0 7px; border-radius: 6px;
  border: 1px solid rgba(110, 168, 255, 0.26); background: rgba(110, 168, 255, 0.09);
  color: #b9d4ff; font-size: 9.5px; font-weight: 600; line-height: 1; cursor: pointer;
  display: inline-flex; align-items: center; justify-content: center; white-space: nowrap;
  transition: border-color 0.15s, background 0.15s, color 0.15s;
}
.prompt-tool-btn:hover { border-color: rgba(110, 168, 255, 0.62); background: rgba(110, 168, 255, 0.2); color: #eef6ff; }
.prompt-tool-btn:active { transform: translateY(0.5px); }
.prompt-tool-btn.dialogue { border-color: rgba(167, 139, 250, 0.32); background: rgba(167, 139, 250, 0.1); color: #d5c8ff; }
.prompt-tool-btn.dialogue:hover { border-color: rgba(167, 139, 250, 0.68); background: rgba(167, 139, 250, 0.22); color: #f4efff; }
.hub-prompt-wrap { position: relative; }
.hub-textarea {
  display: block; width: 100%; height: 90px; resize: none; background: #0a0e16;
  border: 1px solid rgba(148, 170, 220, 0.2); border-radius: 9px; padding: 7px 9px;
  color: #dce7fb; font: 12px/1.55 var(--hub-mono); outline: none; overflow-y: auto;
  user-select: text; transition: border-color 0.15s, box-shadow 0.15s;
}
.hub-textarea::placeholder { color: #4d5b75; }
.hub-textarea:focus { border-color: rgba(110, 168, 255, 0.7); box-shadow: 0 0 0 2px rgba(110, 168, 255, 0.16); }
.hub-textarea::-webkit-scrollbar { width: 8px; }
.hub-textarea::-webkit-scrollbar-thumb { background: rgba(148, 170, 220, 0.25); border-radius: 4px; border: 2px solid #0a0e16; }
.hub-prompt-editor {
  white-space: pre-wrap; overflow-wrap: break-word; word-break: break-word;
  cursor: text; caret-color: #eaf3ff; line-height: 1.75;
}
.hub-prompt-editor:empty::before { content: attr(data-placeholder); color: #4d5b75; pointer-events: none; }
.hub-prompt-editor:focus { outline: none; }
.prompt-dialogue { color: #ffd28a; font-weight: 500; }
.prompt-token {
  display: inline-flex; align-items: center; gap: 4px; height: 20px; margin: 0 2px;
  padding: 0 6px 0 3px; border-radius: 6px; vertical-align: middle;
  border: 1px solid rgba(110, 168, 255, 0.36); background: rgba(110, 168, 255, 0.14);
  color: #dbeaff; font-size: 10px; font-weight: 600; line-height: 1; white-space: nowrap;
  user-select: none; cursor: default;
}
.prompt-token.pm-audio { border-color: rgba(61, 220, 151, 0.36); background: rgba(61, 220, 151, 0.12); color: #b8f5dc; }
.prompt-token.pm-video { border-color: rgba(240, 180, 92, 0.38); background: rgba(240, 180, 92, 0.14); color: #ffdcb0; }
.prompt-token.missing { opacity: 0.62; border-style: dashed; }
.prompt-token-thumb { width: 15px; height: 15px; border-radius: 3px; object-fit: cover; display: block; flex: 0 0 auto; }
.prompt-token-ico {
  width: 15px; height: 15px; border-radius: 3px; display: inline-flex; align-items: center;
  justify-content: center; flex: 0 0 auto; background: rgba(255, 255, 255, 0.08);
}
.prompt-token-ico svg { width: 10px; height: 10px; }
.prompt-token-name { line-height: 1; }
.prompt-mention-menu {
  position: absolute; z-index: 60; left: 0; right: 0; top: calc(100% + 4px); max-height: 178px;
  overflow-y: auto; padding: 4px; background: #0b101b;
  border: 1px solid rgba(110, 168, 255, 0.42); border-radius: 9px;
  box-shadow: 0 14px 30px rgba(0, 0, 0, 0.58), inset 0 1px 0 rgba(255, 255, 255, 0.05);
}
.prompt-mention-menu[hidden] { display: none; }
.prompt-mention-menu::-webkit-scrollbar { width: 6px; }
.prompt-mention-menu::-webkit-scrollbar-thumb { background: rgba(148, 170, 220, 0.28); border-radius: 3px; }
.pm-item {
  appearance: none; -webkit-appearance: none; display: flex; align-items: center; gap: 6px;
  width: 100%; min-height: 26px; padding: 4px 6px; border: 0; border-radius: 6px;
  background: transparent; color: #dce7fb; font-size: 10px; text-align: left; cursor: pointer;
}
.pm-item:hover, .pm-item.active { background: rgba(110, 168, 255, 0.18); }
.pm-item .pm-thumb {
  width: 26px; height: 26px; border-radius: 5px; object-fit: cover; flex: 0 0 auto;
  background: #0a0e16; border: 1px solid rgba(255, 255, 255, 0.12);
}
.pm-item .pm-thumb-ico {
  width: 26px; height: 26px; border-radius: 5px; flex: 0 0 auto; display: inline-flex;
  align-items: center; justify-content: center; background: rgba(255, 255, 255, 0.06);
  color: #b9d4ff; font-size: 12px;
}
.pm-item.pm-audio .pm-thumb-ico { color: #8ff0c4; background: rgba(61, 220, 151, 0.1); }
.pm-item.pm-video .pm-thumb-ico { color: #ffd29d; background: rgba(240, 180, 92, 0.12); }
.pm-item .pm-text { display: flex; flex-direction: column; min-width: 0; line-height: 1.25; }
.pm-item .pm-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #e6efff; }
.pm-item .pm-fname { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--hub-faint); font: 500 8.5px var(--hub-mono); }
.pm-item .pm-tag { margin-left: auto; flex: 0 0 auto; font: 600 9.5px var(--hub-mono); color: #9fdcff; }
.pm-empty { padding: 6px 8px; font-size: 10px; color: var(--hub-faint); white-space: normal; line-height: 1.4; }

/* ---------- 区块标题 ---------- */
.hub-sec { flex: 0 0 auto; min-width: 0; }
.sec-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin: 0 2px 6px; height: 20px; }
.sec-left { display: flex; align-items: center; gap: 6px; min-width: 0; }
.sec-title { display: flex; align-items: center; gap: 6px; font-size: 11px; font-weight: 700; letter-spacing: 0.03em; color: #dbe4f6; white-space: nowrap; }
.sec-dot { width: 8px; height: 8px; border-radius: 3px; background: linear-gradient(135deg, #6ea8ff, #a78bfa); flex: 0 0 auto; }
.sec-dot.d-aud { background: linear-gradient(135deg, #3ddc97, #5fd4e8); }
.sec-dot.d-vid { background: linear-gradient(135deg, #f0b45c, #ff86a8); }
.sec-count {
  font: 600 9.5px var(--hub-mono); color: var(--hub-dim); background: rgba(255, 255, 255, 0.05);
  border: 1px solid rgba(255, 255, 255, 0.07); padding: 1px 7px; border-radius: 999px; white-space: nowrap;
}
.sec-count.on { color: #8ff0c4; border-color: rgba(61, 220, 151, 0.3); background: rgba(61, 220, 151, 0.1); }
.sec-count.warn { color: #ffcf9b; border-color: rgba(240, 180, 92, 0.35); background: rgba(240, 180, 92, 0.1); }

/* ---------- 遮罩 / 标签 / 开关 ---------- */
.tag {
  position: absolute; left: 6px; top: 6px; z-index: 5; padding: 1px 6px; border-radius: 5px;
  background: rgba(6, 9, 15, 0.72); border: 1px solid rgba(255, 255, 255, 0.08);
  backdrop-filter: blur(4px); font: 600 9px/1.5 var(--hub-mono); color: #c7d8f6;
  letter-spacing: 0.02em; pointer-events: none;
}
.sw {
  position: absolute; z-index: 6; top: 6px; right: 6px; width: 30px; height: 16px;
  border-radius: 999px; border: 1px solid rgba(255, 255, 255, 0.16);
  background: rgba(12, 16, 25, 0.82); cursor: pointer; padding: 0;
  transition: background 0.18s, border-color 0.18s, box-shadow 0.18s; flex: 0 0 auto;
}
.sw::after {
  content: ""; position: absolute; top: 1.5px; left: 2px; width: 11px; height: 11px;
  border-radius: 50%; background: #8493ad; transition: transform 0.18s ease, background 0.18s;
}
.sw.on { background: linear-gradient(90deg, #27b982, #3ddc97); border-color: rgba(61, 220, 151, 0.65); box-shadow: 0 0 10px -2px rgba(61, 220, 151, 0.5); }
.sw.on::after { transform: translateX(13px); background: #fff; }
.sw:hover { border-color: rgba(255, 255, 255, 0.42); }
.sw:disabled { opacity: 0.28; cursor: default; box-shadow: none; }
.sw:disabled:hover { border-color: rgba(255, 255, 255, 0.16); }
.sw.static { position: relative; top: auto; right: auto; }
.veil {
  position: absolute; inset: 0; display: none; flex-direction: column; align-items: center;
  justify-content: center; gap: 3px; padding: 0 6px; text-align: center; z-index: 2;
  background: rgba(7, 10, 17, 0.66); color: #c9d6ee; font-size: 10px; pointer-events: none;
}
.veil svg { width: 16px; height: 16px; opacity: 0.9; }
.veil small { font-size: 8.5px; color: var(--hub-faint); }

/* ---------- 参考图 9 槽 ---------- */
.img-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
.img-slot {
  position: relative; display: flex; flex-direction: column; border-radius: 10px;
  border: 1px solid rgba(148, 170, 220, 0.16);
  background: linear-gradient(180deg, #171d2a 0%, #111621 100%);
  overflow: hidden; transition: border-color 0.16s, box-shadow 0.16s;
}
.img-slot:hover { border-color: rgba(110, 168, 255, 0.48); box-shadow: 0 6px 20px -10px rgba(110, 168, 255, 0.5); }
.img-slot.off:hover { border-color: rgba(255, 255, 255, 0.25); box-shadow: none; }
.thumb { position: relative; height: var(--hub-thumb-h, 96px); background: #090c13; overflow: hidden; cursor: pointer; display: flex; align-items: center; justify-content: center; }
.thumb-img { width: 100%; height: 100%; object-fit: contain; display: none; }
.img-slot.has:not(.img-broken) .thumb-img { display: block; }
.img-slot.off .thumb-img { filter: grayscale(1) brightness(0.6); }
.thumb-empty {
  display: none; flex-direction: column; align-items: center; justify-content: center; gap: 4px;
  width: 100%; height: 100%; color: var(--hub-faint);
  background-image: radial-gradient(rgba(255, 255, 255, 0.06) 1px, transparent 1px); background-size: 11px 11px;
}
.img-slot:not(.has) .thumb-empty { display: flex; }
.thumb-empty .plus {
  width: 24px; height: 24px; border-radius: 8px; border: 1px dashed rgba(148, 170, 220, 0.4);
  display: flex; align-items: center; justify-content: center; font: 300 16px/1 var(--hub-mono);
  color: #8ea6cc; background: rgba(110, 168, 255, 0.06); transition: all 0.15s;
}
.thumb-empty span { font-size: 9.5px; letter-spacing: 0.04em; }
.img-slot:not(.has):hover .thumb-empty .plus { border-color: #6ea8ff; color: #cfe2ff; background: rgba(110, 168, 255, 0.14); }
.img-slot.off .thumb-empty .plus { opacity: 0.45; }
.veil.broken { background: rgba(7, 10, 17, 0.85); }
.img-slot.img-broken .veil.broken, .vid-slot.img-broken .veil.broken { display: flex; }
.vid-slot.img-broken .vid-thumb video { display: none !important; }
.img-slot.off.has .veil.off, .vid-slot.off.has .veil.off { display: flex; }
.img-meta { display: flex; align-items: center; gap: 4px; padding: 5px 6px 6px 8px; min-height: 36px; }
.meta-txt { flex: 1 1 auto; min-width: 0; }
.name { font-size: 10.5px; font-weight: 600; line-height: 1.25; color: #cfdaee; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dims { font: 500 9px var(--hub-mono); line-height: 1.3; margin-top: 1px; color: var(--hub-faint); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.img-slot.has .dims { color: #8fa8d0; }
.img-slot:not(.has) .name { color: var(--hub-faint); font-weight: 500; }
.x {
  appearance: none; -webkit-appearance: none; flex: 0 0 auto; width: 18px; height: 18px; padding: 0;
  border: 0; border-radius: 5px; background: transparent; color: var(--hub-faint); cursor: pointer;
  font: 600 12px/1 var(--hub-mono); display: none; align-items: center; justify-content: center;
  transition: background 0.15s, color 0.15s;
}
.img-slot.has .x, .aud-slot.has .x, .vid-slot.has .x { display: inline-flex; }
.x:hover { background: rgba(255, 90, 110, 0.2); color: #ff9cad; }

/* ---------- 音频 / 视频 ---------- */
.hub-media { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; flex: 0 0 auto; min-width: 0; }
.media-col { min-width: 0; }
.aud-list { display: flex; flex-direction: column; gap: 5px; }
.aud-slot {
  display: flex; align-items: center; gap: 7px; min-height: 45px; padding: 4px 6px 4px 7px;
  border-radius: 9px; border: 1px solid rgba(148, 170, 220, 0.14);
  background: linear-gradient(180deg, #171d2a, #111621); cursor: pointer;
  transition: border-color 0.15s, box-shadow 0.15s;
}
.aud-slot:hover { border-color: rgba(61, 220, 151, 0.45); }
.aud-slot.off { border-color: rgba(255, 255, 255, 0.07); }
.aud-slot.playing {
  border-color: rgba(61, 220, 151, 0.62);
  box-shadow: 0 0 0 1px rgba(61, 220, 151, 0.14), 0 8px 22px -14px rgba(61, 220, 151, 0.65);
}
.aud-ico {
  appearance: none; -webkit-appearance: none; padding: 0; cursor: pointer;
  flex: 0 0 auto; width: 28px; height: 28px; border-radius: 8px;
  display: flex; align-items: center; justify-content: center;
  background: linear-gradient(135deg, rgba(61, 220, 151, 0.2), rgba(95, 212, 232, 0.14));
  border: 1px solid rgba(61, 220, 151, 0.25); color: #7fe9c1;
  transition: border-color 0.15s, background 0.15s, color 0.15s;
}
.aud-ico:hover { border-color: rgba(61, 220, 151, 0.58); color: #d9fff2; }
.aud-ico svg { width: 14px; height: 14px; }
.aud-slot.playing .aud-ico {
  background: linear-gradient(135deg, rgba(61, 220, 151, 0.38), rgba(95, 212, 232, 0.24));
  border-color: rgba(61, 220, 151, 0.7); color: #effff8;
}
.aud-slot.off .aud-ico, .aud-slot.off .aud-main { opacity: 0.45; }
.aud-main { flex: 1 1 auto; min-width: 0; }
.aud-name { font-size: 10.5px; font-weight: 600; line-height: 1.25; color: #cfdaee; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.aud-slot:not(.has) .aud-name { color: var(--hub-faint); font-weight: 500; }
.aud-line { display: flex; align-items: center; gap: 5px; margin-top: 1px; min-width: 0; }
.aud-meta { flex: 1 1 auto; min-width: 0; font: 500 9px var(--hub-mono); color: var(--hub-faint); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.aud-slot.has .aud-meta { color: #8fa8d0; }
.aud-wave { position: relative; flex: 0 0 auto; display: none; width: 52px; height: 14px; color: #55d8b0; opacity: 0.88; line-height: 0; }
.aud-slot.has .aud-wave { display: block; }
.aud-wave svg { display: block; }
.aud-wave-prog {
  position: absolute; left: 0; top: 0; bottom: 0; width: 0%; pointer-events: none;
  background: rgba(255, 255, 255, 0.16); border-right: 1.5px solid #b7ffe2;
}

.vid-slot {
  position: relative; border-radius: 10px; border: 1px solid rgba(148, 170, 220, 0.16);
  background: linear-gradient(180deg, #171d2a, #111621); overflow: hidden;
  transition: border-color 0.15s, box-shadow 0.15s;
}
.vid-slot:hover { border-color: rgba(240, 180, 92, 0.45); }
.vid-slot.playing {
  border-color: rgba(240, 180, 92, 0.62);
  box-shadow: 0 0 0 1px rgba(240, 180, 92, 0.14), 0 8px 22px -14px rgba(240, 180, 92, 0.55);
}
.vid-thumb { position: relative; height: 96px; background: #090c13; cursor: pointer; display: flex; align-items: center; justify-content: center; overflow: hidden; }
.vid-thumb video { width: 100%; height: 100%; object-fit: cover; display: none; pointer-events: none; }
.vid-slot.has .vid-thumb video { display: block; }
.vid-slot.off .vid-thumb video { filter: grayscale(1) brightness(0.6); }
.vid-thumb .tag { top: 6px; }
.vid-play {
  position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); z-index: 4;
  width: 34px; height: 34px; border-radius: 50%; border: 1px solid rgba(255, 255, 255, 0.34);
  background: rgba(8, 11, 18, 0.62); color: #fff; display: none; align-items: center; justify-content: center;
  pointer-events: none; backdrop-filter: blur(4px); box-shadow: 0 6px 18px -8px rgba(0, 0, 0, 0.8);
  transition: opacity 0.16s, background 0.16s;
}
.vid-play svg { width: 16px; height: 16px; }
.vid-slot.has .vid-play { display: flex; }
.vid-slot.playing .vid-play { opacity: 0; }
.vid-slot.playing .vid-thumb:hover .vid-play { opacity: 1; background: rgba(8, 11, 18, 0.74); }
.vid-slot.off .vid-play { opacity: 0.55; }
.vid-prog {
  position: absolute; left: 0; right: 0; bottom: 0; height: 3px; z-index: 3;
  background: rgba(0, 0, 0, 0.38); display: none; pointer-events: none;
}
.vid-slot.has .vid-prog { display: block; }
.vid-prog i { display: block; height: 100%; width: 0%; background: linear-gradient(90deg, #f0b45c, #ff86a8); }
.vid-time {
  position: absolute; left: 7px; bottom: 6px; z-index: 4; display: none; padding: 1px 5px;
  border-radius: 4px; background: rgba(6, 9, 15, 0.72); font: 600 8.5px var(--hub-mono);
  color: #f1f5ff; pointer-events: none;
}
.vid-slot.has .vid-time { display: block; }
.vid-empty {
  display: none; flex-direction: column; align-items: center; justify-content: center; gap: 4px;
  width: 100%; height: 100%; color: var(--hub-faint);
  background-image: radial-gradient(rgba(255, 255, 255, 0.06) 1px, transparent 1px); background-size: 11px 11px;
}
.vid-slot:not(.has) .vid-empty { display: flex; }
.vid-empty .plus {
  width: 24px; height: 24px; border-radius: 8px; border: 1px dashed rgba(148, 170, 220, 0.4);
  display: flex; align-items: center; justify-content: center; color: #8ea6cc;
  background: rgba(240, 180, 92, 0.07);
}
.vid-empty svg { width: 13px; height: 13px; }
.vid-empty span { font-size: 9.5px; letter-spacing: 0.04em; }
.vid-slot:not(.has):hover .vid-empty .plus { border-color: #f0b45c; color: #ffd9a3; background: rgba(240, 180, 92, 0.14); }
.vid-replace {
  position: absolute; right: 6px; bottom: 6px; z-index: 5; display: none; height: 20px; padding: 0 7px;
  border-radius: 6px; border: 1px solid rgba(255, 255, 255, 0.18); background: rgba(8, 11, 18, 0.72);
  color: #dbe6fa; font-size: 9.5px; cursor: pointer; backdrop-filter: blur(4px);
}
.vid-slot.has .vid-replace { display: inline-flex; align-items: center; }
.vid-slot.has .vid-thumb video { transition: filter 0.15s; }
.vid-slot.has .vid-thumb:hover video { filter: brightness(0.74); }
.vid-slot.playing .vid-thumb:hover video { filter: none; }
.vid-slot.off .vid-thumb:hover video { filter: grayscale(1) brightness(0.55); }
.vid-meta { display: flex; align-items: center; gap: 4px; padding: 5px 6px 6px 8px; min-height: 46px; }
.vid-txt { flex: 1 1 auto; min-width: 0; }
.vid-ref { display: none; font: 500 9px var(--hub-mono); line-height: 1.3; margin-top: 1px; color: #9fb2d2; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.vid-slot.has .vid-ref { display: block; }

/* ---------- 续接视频 ---------- */
.hub-cont-sec { flex: 0 0 auto; min-width: 0; }
.sec-dot.d-cont { background: linear-gradient(135deg, #5fd4e8, #6ea8ff); }
.cont-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin: 0 2px 6px; height: 24px; }
.cont-tools { display: flex; align-items: center; gap: 6px; min-width: 0; }
.cont-flabel { font-size: 9.5px; color: var(--hub-faint); white-space: nowrap; }
.cont-frames {
  display: flex; align-items: center; gap: 2px; padding: 2px; border-radius: 8px;
  background: rgba(8, 12, 20, 0.58); border: 1px solid rgba(148, 170, 220, 0.15);
}
.frame-pill {
  appearance: none; -webkit-appearance: none; height: 20px; min-width: 31px; padding: 0 7px;
  border: 1px solid transparent; border-radius: 6px; background: transparent; color: var(--hub-dim);
  font: 600 10px var(--hub-mono); line-height: 1; cursor: pointer;
  transition: color 0.15s, background 0.15s, border-color 0.15s, box-shadow 0.15s;
}
.frame-pill:hover { color: #eff5ff; background: rgba(255, 255, 255, 0.07); }
.frame-pill.active {
  color: #fff; border-color: rgba(95, 212, 232, 0.58);
  background: linear-gradient(135deg, rgba(95, 212, 232, 0.3), rgba(110, 168, 255, 0.22));
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.16), 0 3px 10px -6px rgba(95, 212, 232, 0.7);
}
.cont-sw-btn {
  appearance: none; -webkit-appearance: none; display: inline-flex; align-items: center; gap: 5px;
  height: 24px; padding: 0 8px 0 5px; border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.11); background: rgba(255, 255, 255, 0.035);
  color: var(--hub-dim); font: 600 10px/1 inherit; cursor: pointer; white-space: nowrap;
  transition: border-color 0.15s, background 0.15s, color 0.15s, box-shadow 0.15s;
}
.cont-sw-btn .sw.static { width: 28px; height: 15px; }
.cont-sw-btn .sw.static::after { width: 10px; height: 10px; }
.cont-sw-btn.on .sw.static::after { transform: translateX(12px); }
.cont-sw-btn .sw.on {
  background: linear-gradient(90deg, #22a9c9, #5fd4e8);
  border-color: rgba(95, 212, 232, 0.72); box-shadow: 0 0 9px -2px rgba(95, 212, 232, 0.6);
}
.cont-sw-btn:hover { border-color: rgba(255, 255, 255, 0.3); color: #e7edf9; }
.cont-sw-btn.on {
  border-color: rgba(95, 212, 232, 0.5); background: rgba(95, 212, 232, 0.1); color: #c9f6ff;
}
.cont-sw-btn:disabled { opacity: 0.42; cursor: default; }
.cont-sw-btn:disabled:hover { border-color: rgba(255, 255, 255, 0.11); color: var(--hub-dim); }
.cont-card {
  position: relative; display: flex; align-items: center; gap: 9px; height: 64px;
  padding: 5px 8px 5px 5px; border-radius: 11px;
  border: 1px solid rgba(148, 170, 220, 0.16);
  background: linear-gradient(180deg, #171d2a, #111621);
  transition: border-color 0.15s, box-shadow 0.15s;
}
.cont-card:hover { border-color: rgba(95, 212, 232, 0.48); }
.cont-card.playing {
  border-color: rgba(95, 212, 232, 0.62);
  box-shadow: 0 0 0 1px rgba(95, 212, 232, 0.13), 0 8px 22px -14px rgba(95, 212, 232, 0.55);
}
.cont-card.off { border-color: rgba(255, 255, 255, 0.08); }
.cont-card.off .cont-thumb video { filter: grayscale(1) brightness(0.55); }
.cont-card.off .cont-info { opacity: 0.5; }
.cont-thumb {
  position: relative; flex: 0 0 auto; width: 94px; height: 52px; border-radius: 8px;
  overflow: hidden; background: #090c13; border: 1px solid rgba(148, 170, 220, 0.16);
  display: flex; align-items: center; justify-content: center; cursor: pointer;
  transition: border-color 0.15s;
}
.cont-card:not(.has) .cont-thumb {
  border-style: dashed; border-color: rgba(95, 212, 232, 0.34);
  background-image: radial-gradient(rgba(255, 255, 255, 0.055) 1px, transparent 1px);
  background-size: 9px 9px;
}
.cont-card:not(.has) .cont-thumb:hover { border-color: rgba(95, 212, 232, 0.72); }
.cont-thumb video { width: 100%; height: 100%; object-fit: cover; display: none; pointer-events: none; }
.cont-card.has .cont-thumb video { display: block; }
.cont-card.has .cont-thumb:hover video { filter: brightness(0.76); }
.cont-card.playing .cont-thumb:hover video { filter: none; }
.cont-empty {
  display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 2px;
  color: var(--hub-faint); font-size: 8.5px; letter-spacing: 0.02em; pointer-events: none;
}
.cont-empty svg { width: 15px; height: 15px; color: #7fd6ea; }
.cont-card.has .cont-empty { display: none; }
.cont-tag {
  position: absolute; left: 4px; top: 4px; z-index: 2; padding: 0 4px; border-radius: 4px;
  background: rgba(6, 9, 15, 0.72); border: 1px solid rgba(95, 212, 232, 0.2);
  font: 600 8px/1.5 var(--hub-mono); color: #c4eef7; pointer-events: none;
}
.cont-play {
  position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); z-index: 3;
  width: 24px; height: 24px; padding: 0; border-radius: 50%;
  border: 1px solid rgba(255, 255, 255, 0.36); background: rgba(8, 11, 18, 0.62);
  color: #fff; display: none; align-items: center; justify-content: center;
  pointer-events: none; backdrop-filter: blur(4px);
}
.cont-play svg { width: 11px; height: 11px; }
.cont-card.has .cont-play { display: flex; }
.cont-card.playing .cont-play { opacity: 0; }
.cont-card.playing .cont-thumb:hover .cont-play { opacity: 1; }
.cont-card.off .cont-play { opacity: 0.5; }
.cont-info { flex: 1 1 auto; min-width: 0; }
.cont-name { font-size: 10.5px; font-weight: 600; line-height: 1.3; color: #d6e2f5; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.cont-card:not(.has) .cont-name { color: var(--hub-faint); font-weight: 500; }
.cont-meta { margin-top: 1px; font: 500 9px var(--hub-mono); line-height: 1.35; color: var(--hub-faint); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.cont-card.has .cont-meta { color: #8fa8d0; }
.cont-ref { display: none; margin-top: 1px; font: 500 9px var(--hub-mono); line-height: 1.35; color: #9fdcec; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.cont-card.has .cont-ref { display: block; }
.cont-replace {
  appearance: none; -webkit-appearance: none; display: none; align-items: center; height: 22px;
  padding: 0 8px; border-radius: 6px; flex: 0 0 auto; cursor: pointer;
  border: 1px solid rgba(255, 255, 255, 0.16); background: rgba(255, 255, 255, 0.035);
  color: #c8d7ee; font-size: 9.5px; transition: border-color 0.15s, color 0.15s, background 0.15s;
}
.cont-card.has .cont-replace { display: inline-flex; }
.cont-replace:hover { border-color: rgba(95, 212, 232, 0.55); color: #e9fbff; background: rgba(95, 212, 232, 0.1); }
.cont-card .x { display: none; }
.cont-card.has .x { display: inline-flex; }

/* ---------- 底部状态提示 ---------- */
.hub-flash {
  flex: 0 0 auto; height: 15px; display: flex; align-items: center; gap: 6px;
  font: 500 9.5px var(--hub-mono); color: var(--hub-faint); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.hub-flash.ok { color: #84e6bd; }
.hub-flash.err { color: #ff9cab; }
.hub-flash .fdot { width: 5px; height: 5px; border-radius: 50%; background: currentColor; opacity: 0.85; flex: 0 0 auto; }
`;
  document.head.appendChild(style);
}

/* ==================================================================== 面板 */

class H3RefHubPanel {
  constructor(node, mount) {
    this.node = node;
    this.mount = mount;
    this.cfg = emptyCfg();
    this.meta = new Map();      // "img:path" | "aud:path" | "vid:path" → 元数据
    this.pending = new Set();   // 正在请求的 key
    this.busy = { image: false, audio: false, video: false, continue: false };
    this.videoFailed = "";
    this.contFailed = "";
    this.execStatus = "";
    this.flashTimer = 0;
    this.audioEl = null;
    this.audioUrl = "";
    this.playingAudio = -1;
    this.mention = { open: false, items: [], index: 0, start: 0, end: 0 };
    this.composing = false;
    this.promptSel = null;
    this.ui = {};
    this.dropHoverEl = null;
    injectStyles();
    this.build();
    this.mount.appendChild(this.root);
    this.bind();
    loadResolutionPresets().then((data) => {
      if (!data) return;
      this.syncResolutionUi();
      this.syncParamInputs();
      this.updateComputed();
    });
    this.thumbH = 0;
    this.lastPanelW = 0;
    this.applyResponsiveLayout();
    if (typeof ResizeObserver !== "undefined") {
      this.resizeObs = new ResizeObserver(() => this.applyResponsiveLayout());
      this.resizeObs.observe(this.root);
    }
  }

  /** 参考图缩略图高度随面板宽度自适应；宽节点（≥WIDE_MIN_W）横向分两区并实时量内容高度，高度只由宽度推导 */
  applyResponsiveLayout() {
    const w = this.root?.clientWidth || Math.max(500, (Number(this.node?.size?.[0]) || PANEL_WIDTH) - 20);
    if (Math.abs(w - this.lastPanelW) < 0.5 && this.thumbH) return;
    this.lastPanelW = w;
    const wide = w >= WIDE_MIN_W;
    this.root.classList.toggle("wide", wide);
    const grid = this.ui.imgTiles?.[0]?.root?.parentElement;
    const approxLeft = (w - 24 - 12) * (1.05 / 2.05);
    const gridW = grid?.clientWidth || (wide ? approxLeft : (w - 24));
    const colW = Math.max(80, (gridW - 16) / 3);
    const thumbH = wide
      ? Math.round(clamp(colW, THUMB_WIDE_MIN_H, THUMB_WIDE_MAX_H))
      : Math.round(clamp(colW * 0.75, THUMB_MIN_H, THUMB_MAX_H));
    this.thumbH = thumbH;
    this.root.style.setProperty("--hub-thumb-h", `${thumbH}px`);
    // 用实际内容高度算面板高（不依赖固定公式，两区模式/窄版都能刚好包住内容）
    const cs = getComputedStyle(this.root);
    const pad = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0)
      + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.borderBottomWidth) || 0);
    const gap = parseFloat(cs.rowGap) || 8;
    const topH = this.root.querySelector(".hub-top")?.offsetHeight || 0;
    const bodyH = this.root.querySelector(".hub-body")?.offsetHeight || 0;
    const flashH = this.root.querySelector(".hub-flash")?.offsetHeight || 0;
    const panelH = Math.ceil(pad + topH + bodyH + flashH + gap * 2 + 8);
    this.panelH = panelH;
    const prevPanelH = Number(this.node.__dkHubPanelH) || PANEL_HEIGHT;
    if (Math.abs(panelH - prevPanelH) > 0.5) {
      this.node.__dkHubPanelH = panelH;
      const curW = Math.max(Number(this.node.size?.[0]) || PANEL_WIDTH, PANEL_WIDTH);
      const curH = Number(this.node.size?.[1]) || 0;
      const expectedOldH = prevPanelH + NODE_H_PAD;
      const keepExtra = curH > expectedOldH + 2 ? curH : 0;
      const targetH = Math.max(panelH + NODE_H_PAD, keepExtra);
      if (Math.abs(curH - targetH) > 1) this.node.setSize?.([curW, targetH]);
      this.node.setDirtyCanvas?.(true, true);
    }
  }

  /* ---------------- 隐藏 widget 读写 ---------------- */

  widget(name) {
    return (this.node.widgets || []).find((w) => w.name === name) || null;
  }

  getParam(name, fallback) {
    const w = this.widget(name);
    if (!w || w.value === undefined || w.value === null) return fallback;
    return w.value;
  }

  writeWidget(name, value) {
    const w = this.widget(name);
    if (!w) return;
    if (w.value === value) return;
    w.value = value;
    this.node.setDirtyCanvas?.(true, true);
  }

  commitConfig() {
    this.writeWidget("配置数据", JSON.stringify({
      images: this.cfg.images.map((s) => ({ path: s.path, on: !!s.on })),
      audios: this.cfg.audios.map((s) => ({ path: s.path, on: !!s.on })),
      video: { path: this.cfg.video.path, on: !!this.cfg.video.on },
      continuation: {
        path: this.cfg.continuation.path,
        on: !!this.cfg.continuation.on,
        frames: normalizeContinueFrames(this.cfg.continuation.frames),
      },
    }));
    this.refreshPromptView();
  }

  idxLabel(kind, i) {
    if (kind === "image") return t(`参考图 ${i + 1}`, `Reference image ${i + 1}`);
    if (kind === "audio") return t(`音频 ${i + 1}`, `Audio ${i + 1}`);
    return t("参考视频", "Reference video");
  }

  /* ---------------- 搭 DOM ---------------- */

  build() {
    const root = el("div", "dk-hub");
    this.root = root;

    // --- 顶部状态条 ---
    const top = el("div", "hub-top");
    const brand = el("div", "hub-brand");
    brand.append(el("span", "hub-logo", "H3"), el("span", "hub-title", t("全能参考聚合", "Reference Hub")), el("span", "hub-sub", "REF HUB"));
    const chips = el("div", "hub-chips");
    const mkChip = (cls) => {
      const c = el("span", "chip " + cls);
      const dot = el("i", "dot");
      const txt = el("span");
      c.append(dot, txt);
      chips.appendChild(c);
      return c;
    };
    this.ui.chipOne = mkChip("c-one");
    this.ui.chipTwo = mkChip("c-two");
    this.ui.chipFrames = mkChip("c-frames");
    this.ui.chipActive = mkChip("c-active");
    top.append(brand, chips);

    // --- 参数区：比例 / 一采 / 二采 ---
    const params = el("div", "hub-params");

    const ratioCard = el("section", "hub-card card-ratio");
    const ratioHead = el("div", "card-h");
    ratioHead.append(el("span", "hd"), el("span", "en", "RATIO"));
    ratioHead.firstChild.append(el("i", "ico"), document.createTextNode(t("比例", "Aspect ratio")));
    const ratioGrid = el("div", "ratio-grid");
    this.ui.ratioBtns = [];
    for (const item of RATIO_BUTTONS) {
      const btn = el("button", "ratio-pill");
      btn.type = "button";
      btn.dataset.key = item.key;
      btn.append(el("b", "", item.key), el("small", "", optionLabel(item.sub)));
      btn.addEventListener("click", () => this.setRatio(item.key));
      ratioGrid.appendChild(btn);
      this.ui.ratioBtns.push(btn);
    }
    const ratioNote = el("div", "ratio-note");
    ratioCard.append(ratioHead, ratioGrid, ratioNote);
    this.ui.ratioNote = ratioNote;

    const oneCard = el("section", "hub-card card-one");
    const oneHead = el("div", "card-h");
    const oneHd = el("span", "hd");
    oneHd.append(el("i", "ico"), document.createTextNode(t("放大倍率", "Upscale")));
    oneHead.append(oneHd, el("span", "en", "SCALE"));
    const scaleField = el("div", "hub-field");
    const scaleSel = el("select");
    for (const label of ["2×", "1.5×"]) {
      const opt = el("option", "", label);
      opt.value = label;
      scaleSel.appendChild(opt);
    }
    scaleField.append(el("label", "", t("倍率", "Scale")), scaleSel);
    const oneOut = el("div", "readout");
    const oneOutTxt = el("b", "", "—");
    const oneOutSub = el("small", "", "");
    oneOut.append(oneOutTxt, oneOutSub);
    oneCard.append(oneHead, scaleField, oneOut);
    this.ui.scale = scaleSel;
    this.ui.oneOut = oneOutTxt;
    this.ui.oneSub = oneOutSub;

    const twoCard = el("section", "hub-card card-two");
    const twoHead = el("div", "card-h");
    const twoHd = el("span", "hd");
    twoHd.append(el("i", "ico"), document.createTextNode(t("二采MP挡位", "Second-pass tier")));
    twoHead.append(twoHd, el("span", "en", "PASS 2"));
    const tierField = el("div", "hub-field");
    const tierSel = el("select");
    const defOpt = el("option", "", DEFAULT_TIER);
    defOpt.value = DEFAULT_TIER;
    tierSel.appendChild(defOpt);
    tierField.append(el("label", "", t("挡位", "Tier")), tierSel);
    const twoOut = el("div", "readout");
    const twoOutTxt = el("b", "", "—");
    const twoOutSub = el("small", "", "");
    twoOut.append(twoOutTxt, twoOutSub);
    twoCard.append(twoHead, tierField, twoOut);
    this.ui.tier = tierSel;
    this.ui.twoOut = twoOutTxt;
    this.ui.twoSub = twoOutSub;

    params.append(ratioCard, oneCard, twoCard);

    // --- 短边 / 时长 ---
    const mini = el("div", "hub-mini");

    const shortCard = el("section", "hub-card mini-card");
    const shortIco = el("span", "card-ico");
    shortIco.innerHTML = ICON.ruler;
    const shortInput = el("input");
    shortInput.type = "number"; shortInput.step = "32"; shortInput.min = "0"; shortInput.max = "8192";
    const shortRead = el("div", "mini-read");
    const shortReadB = el("b", "", t("长边等比", "Long edge proportional"));
    const shortReadS = el("small", "", t("会放大也会缩小", "Upscales and downscales"));
    shortRead.append(shortReadB, shortReadS);
    shortCard.title = t("按短边把参考图缩放（支持外部接线图）；设 0 则不缩放", "Scale reference images by short edge (supports wired images); 0 = no scaling");
    shortCard.append(shortIco, el("label", "", t("参考图短边", "Ref short edge")), shortInput, el("span", "unit", "px"), shortRead);
    this.ui.shortEdge = shortInput;
    this.ui.shortReadB = shortReadB;
    this.ui.shortReadSub = shortReadS;

    const durCard = el("section", "hub-card mini-card");
    const durIco = el("span", "card-ico mint");
    durIco.innerHTML = ICON.clock;
    const durInput = el("input");
    durInput.type = "number"; durInput.step = "0.05"; durInput.min = "0.2"; durInput.max = "150";
    const durRead = el("div", "mini-read");
    const durReadB = el("b", "", "—");
    const durReadS = el("small", "", "");
    durRead.append(durReadB, durReadS);
    durRead.title = t("按 24fps 取整再抬到 17k+5 帧（上限 3600 帧）", "Round at 24fps then raise to 17k+5 frames (max 3600)");
    durCard.title = t("按 24fps 取整再抬到 17k+5 帧（上限 3600 帧）", "Round at 24fps then raise to 17k+5 frames (max 3600)");
    durCard.append(durIco, el("label", "", t("视频时长", "Duration")), durInput, el("span", "unit", "s"), durRead);
    this.ui.seconds = durInput;
    this.ui.durOut = durReadB;
    this.ui.durSub = durReadS;

    mini.append(shortCard, durCard);

    // --- 提示词 ---
    const promptCard = el("section", "hub-card hub-prompt-card");
    const promptHead = el("div", "card-h");
    const promptHd = el("span", "hd");
    promptHd.append(el("i", "ico"), document.createTextNode(t("提示词", "Prompt")));
    const promptCount = el("span", "hub-count", t("0 字", "0 chars"));
    const promptRight = el("span", "prompt-head-right");
    const mentionBtn = el("button", "prompt-tool-btn", t("@ 素材", "@ Ref"));
    mentionBtn.type = "button";
    mentionBtn.title = t("插入参考素材标签（也可在输入框直接打 @ 搜索）", "Insert a reference tag (or type @ in the box)");
    const dialogueBtn = el("button", "prompt-tool-btn dialogue", t("台词转换", "Dialogue tags"));
    dialogueBtn.type = "button";
    dialogueBtn.title = t("把选中文本或说话标记后的台词转成 <d>[语言] 台词</d>；已有标签时再点一次取消标签", "Convert selected text or dialogue after a speaker cue into <d>[Language] line</d>; click again on tagged text to unwrap");
    promptRight.append(mentionBtn, dialogueBtn, promptCount);
    promptHead.append(promptHd, promptRight);
    const promptWrap = el("div", "hub-prompt-wrap");
    const promptEditor = el("div", "hub-textarea hub-prompt-editor");
    promptEditor.contentEditable = "true";
    promptEditor.spellcheck = false;
    promptEditor.setAttribute("role", "textbox");
    promptEditor.setAttribute("aria-multiline", "true");
    promptEditor.dataset.placeholder = t("输入提示词… 输入 @ 引用参考素材；支持 <Picture 1> / <Video 1> / <Audio 1>", "Enter prompt… type @ to cite a reference; tags <Picture 1> / <Video 1> / <Audio 1>");
    const mentionMenu = el("div", "prompt-mention-menu");
    mentionMenu.hidden = true;
    promptWrap.append(promptEditor, mentionMenu);
    promptCard.append(promptHead, promptWrap);
    this.ui.prompt = promptEditor;
    this.ui.promptCount = promptCount;
    this.ui.mentionMenu = mentionMenu;
    this.ui.mentionBtn = mentionBtn;
    this.ui.dialogueBtn = dialogueBtn;

    // --- 参考图 9 槽 ---
    const imgSec = el("section", "hub-sec");
    imgSec.dataset.dropZone = "images";
    const imgHead = el("div", "sec-head");
    const imgLeft = el("div", "sec-left");
    imgLeft.append(el("span", "sec-dot"), el("span", "sec-title", t("参考图", "Reference images")), (this.ui.imgCount = el("span", "sec-count", t("0 / 9 启用", "0 / 9 enabled"))));
    imgHead.append(imgLeft);
    const imgGrid = el("div", "img-grid");
    this.ui.imgTiles = [];
    for (let i = 0; i < MAX_IMAGES; i += 1) {
      const tile = this.buildImageTile(i);
      imgGrid.appendChild(tile.root);
      this.ui.imgTiles.push(tile);
    }
    imgSec.append(imgHead, imgGrid);

    // --- 参考音频 3 槽 + 参考视频 1 槽 ---
    const media = el("div", "hub-media");

    const audCol = el("div", "media-col");
    audCol.dataset.dropZone = "audios";
    const audHead = el("div", "sec-head");
    const audLeft = el("div", "sec-left");
    audLeft.append(el("span", "sec-dot d-aud"), el("span", "sec-title", t("参考音频", "Reference audio")), (this.ui.audCount = el("span", "sec-count", t("0 / 3 启用", "0 / 3 enabled"))));
    audHead.append(audLeft);
    const audList = el("div", "aud-list");
    this.ui.audTiles = [];
    for (let i = 0; i < MAX_AUDIOS; i += 1) {
      const tile = this.buildAudioTile(i);
      audList.appendChild(tile.root);
      this.ui.audTiles.push(tile);
    }
    audCol.append(audHead, audList);

    const vidCol = el("div", "media-col");
    vidCol.dataset.dropZone = "video";
    const vidHead = el("div", "sec-head");
    const vidLeft = el("div", "sec-left");
    vidLeft.append(el("span", "sec-dot d-vid"), el("span", "sec-title", t("参考视频", "Reference video")));
    vidHead.append(vidLeft, (this.ui.vidCount = el("span", "sec-count", t("未选", "None"))));
    const vidTile = this.buildVideoTile();
    vidCol.append(vidHead, vidTile.root);
    this.ui.vidTile = vidTile;

    media.append(audCol, vidCol);

    // --- 续接视频：续接帧数 5 / 22 / 39 + 续接开关 + 视频槽 ---
    const contSec = el("section", "hub-cont-sec");
    contSec.dataset.dropZone = "continue";
    const contHead = el("div", "cont-head");
    const contLeft = el("div", "sec-left");
    const contCount = el("span", "sec-count", t("未选", "None"));
    contLeft.append(el("span", "sec-dot d-cont"), el("span", "sec-title", t("续接视频", "Continuation video")), contCount);
    const contTools = el("div", "cont-tools");
    const contFrames = el("div", "cont-frames");
    this.ui.contFrameBtns = [];
    for (const n of CONTINUE_FRAMES) {
      const b = el("button", "frame-pill", String(n));
      b.type = "button";
      b.dataset.n = String(n);
      b.title = t(`续接帧数 ${n} 帧（取续接视频末尾 ${n} 帧，17k+5 引导帧）`, `Continuation ${n} frames (last ${n} frames of the continuation video, 17k+5 guide frames)`);
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        this.setContinueFrames(n);
      });
      contFrames.appendChild(b);
      this.ui.contFrameBtns.push(b);
    }
    const contSwBtn = el("button", "cont-sw-btn");
    contSwBtn.type = "button";
    contSwBtn.setAttribute("role", "switch");
    contSwBtn.setAttribute("aria-checked", "false");
    const contSwSw = el("span", "sw static");
    const contSwTxt = el("span", "cont-sw-txt", t("续接", "Continuation"));
    contSwBtn.append(contSwSw, contSwTxt);
    contSwBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.toggleContinue();
    });
    contTools.append(el("span", "cont-flabel", t("续接帧数", "Continuation frames")), contFrames, contSwBtn);
    contHead.append(contLeft, contTools);
    const contTile = this.buildContinueTile();
    contSec.append(contHead, contTile.root);
    this.ui.contSec = contSec;
    this.ui.contCount = contCount;
    this.ui.contSwBtn = contSwBtn;
    this.ui.contSwSw = contSwSw;
    this.ui.contSwTxt = contSwTxt;
    this.ui.contTile = contTile;

    // --- 底部状态行 ---
    const flash = el("div", "hub-flash");
    const fdot = el("span", "fdot");
    const ftxt = el("span", "ftxt", t("就绪 · 点槽位选素材，或把图片 / 音频 / 视频拖进来；音频可试听、视频可试看", "Ready · click a slot or drop image / audio / video files; audio can preview, video can play"));
    flash.append(fdot, ftxt);
    this.ui.flash = flash;
    this.ui.flashTxt = ftxt;

    // 两个区域：左区只放参考图 9 槽（宽节点下大图 3×3），右区放参数 / 提示词 / 音视频 / 续接；窄节点仍按原单列顺序平铺
    const body = el("div", "hub-body");
    const main = el("div", "hub-main");
    const side = el("div", "hub-side");
    main.append(imgSec);
    side.append(params, mini, promptCard, media, contSec);
    body.append(main, side);
    this.ui.body = body;
    root.append(top, body, flash);
  }

  buildContinueTile() {
    const root = el("div", "cont-card");
    root.dataset.dropSlot = "continue";
    const thumb = el("div", "cont-thumb");
    const video = document.createElement("video");
    video.muted = false; video.loop = false; video.playsInline = true; video.preload = "metadata";
    video.setAttribute("playsinline", "");
    const empty = el("div", "cont-empty");
    empty.innerHTML = t(`${ICON.video}<span>点击选续接视频</span>`, `${ICON.video}<span>Click to pick continuation video</span>`);
    const tag = el("span", "cont-tag", t("续接", "Continuation"));
    const play = el("button", "cont-play");
    play.type = "button";
    play.tabIndex = -1;
    play.innerHTML = ICON.play;
    play.title = t("试看 / 暂停", "Play / pause");
    thumb.append(video, empty, tag, play);

    const info = el("div", "cont-info");
    const name = el("div", "cont-name", t("点击选择续接视频", "Click to select continuation video"));
    const meta = el("div", "cont-meta", t("取视频末尾 5 / 22 / 39 帧 → 续接帧（IMAGE）", "Take last 5 / 22 / 39 frames → continuation frames (IMAGE)"));
    const ref = el("div", "cont-ref");
    info.append(name, meta, ref);
    const replaceBtn = el("button", "cont-replace", t("更换", "Replace"));
    replaceBtn.type = "button";
    const x = el("button", "x", "×");
    x.type = "button";
    x.title = t("移除续接视频", "Remove continuation video");
    root.append(thumb, info, replaceBtn, x);
    const tile = { root, thumb, video, empty, play, name, meta, ref, replaceBtn, x };

    replaceBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.pickContinue();
    });
    x.addEventListener("click", (e) => {
      e.stopPropagation();
      this.clearContinue();
    });
    thumb.addEventListener("click", (e) => {
      e.stopPropagation();
      const c = this.cfg.continuation;
      if (!c.path || this.contFailed === c.path) {
        if (c.path && this.contFailed === c.path) {
          this.contFailed = "";
          this.renderContinue();
        } else {
          this.pickContinue();
        }
        return;
      }
      this.toggleContinuePlay();
    });
    video.addEventListener("play", () => {
      tile.root.classList.add("playing");
      this.updateContinueControls();
    });
    video.addEventListener("pause", () => {
      tile.root.classList.remove("playing");
      this.updateContinueControls();
    });
    video.addEventListener("ended", () => {
      tile.root.classList.remove("playing");
      this.updateContinueControls();
    });
    video.addEventListener("loadedmetadata", () => this.updateContinueControls());
    video.addEventListener("error", () => {
      const p = this.cfg.continuation.path;
      if (!p) return;
      this.contFailed = p;
      tile.root.classList.remove("playing");
      this.renderContinue();
    });
    return tile;
  }

  buildImageTile(i) {
    const root = el("div", "img-slot");
    root.dataset.dropSlot = `image:${i}`;
    const thumb = el("div", "thumb");
    const img = el("img", "thumb-img");
    img.alt = "";
    img.draggable = false;
    const empty = el("div", "thumb-empty");
    const plus = el("span", "plus", "+");
    const emptyTxt = el("span", "", t("点击选图", "Click to pick"));
    empty.append(plus, emptyTxt);
    const tag = el("span", "tag", t(`参考图 ${i + 1}`, `Ref image ${i + 1}`));
    const sw = el("button", "sw");
    sw.type = "button";
    sw.disabled = true;
    const brokenVeil = el("div", "veil broken");
    brokenVeil.innerHTML = t(`${ICON.picture}<span>文件读取失败</span>`, `${ICON.picture}<span>File read failed</span>`);
    const offVeil = el("div", "veil off");
    offVeil.innerHTML = t(`<span>已停用</span><small>输出 None</small>`, `<span>Disabled</span><small>outputs None</small>`);
    thumb.append(img, empty, brokenVeil, offVeil, tag, sw);

    const meta = el("div", "img-meta");
    const metaTxt = el("div", "meta-txt");
    const name = el("div", "name", t("未选择", "Not selected"));
    const dims = el("div", "dims", t("点击选图", "Click to pick"));
    metaTxt.append(name, dims);
    const x = el("button", "x", "×");
    x.type = "button";
    x.title = t("移除这张参考图", "Remove this reference image");
    meta.append(metaTxt, x);

    root.append(thumb, meta);
    const tile = { root, thumb, img, empty, emptyTxt, tag, sw, name, dims, x, brokenVeil };

    // 事件
    sw.addEventListener("click", (e) => {
      e.stopPropagation();
      this.toggleImage(i);
    });
    x.addEventListener("click", (e) => {
      e.stopPropagation();
      this.clearImage(i);
    });
    thumb.addEventListener("click", (e) => {
      e.stopPropagation();
      this.pickImage(i);
    });
    img.addEventListener("error", () => {
      tile.root.classList.add("img-broken");
    });
    sw.title = t("先选图再启用", "Pick an image first");
    return tile;
  }

  buildAudioTile(i) {
    const root = el("div", "aud-slot");
    root.dataset.dropSlot = `audio:${i}`;
    const ico = el("button", "aud-ico");
    ico.type = "button";
    ico.innerHTML = ICON.music;
    const main = el("div", "aud-main");
    const name = el("div", "aud-name", t("点击选择音频", "Click to select audio"));
    const line = el("div", "aud-line");
    const meta = el("span", "aud-meta", "wav / mp3 / flac / m4a");
    const wave = el("span", "aud-wave");
    const waveSvg = el("span", "aud-wave-svg");
    const prog = el("i", "aud-wave-prog");
    wave.append(waveSvg, prog);
    line.append(meta, wave);
    main.append(name, line);
    const sw = el("button", "sw static");
    sw.type = "button";
    sw.disabled = true;
    const x = el("button", "x", "×");
    x.type = "button";
    x.title = t("移除这条参考音频", "Remove this reference audio");
    root.append(ico, main, sw, x);
    const tile = { root, ico, name, meta, wave, waveSvg, prog, sw, x };

    ico.addEventListener("click", (e) => {
      e.stopPropagation();
      if (this.cfg.audios[i]?.path) this.toggleAudioPlay(i);
      else this.pickAudio(i);
    });
    sw.addEventListener("click", (e) => {
      e.stopPropagation();
      this.toggleAudio(i);
    });
    x.addEventListener("click", (e) => {
      e.stopPropagation();
      this.clearAudio(i);
    });
    root.addEventListener("click", (e) => {
      e.stopPropagation();
      this.pickAudio(i);
    });
    root.title = t("点击选择 / 更换音频；左侧按钮可试听", "Click to select / replace audio; the left button previews");
    sw.title = t("先选音频再启用", "Pick audio first");
    return tile;
  }

  buildVideoTile() {
    const root = el("div", "vid-slot");
    root.dataset.dropSlot = "video";
    const thumb = el("div", "vid-thumb");
    const video = document.createElement("video");
    video.muted = false; video.loop = false; video.playsInline = true; video.preload = "metadata";
    video.setAttribute("playsinline", "");
    const empty = el("div", "vid-empty");
    const emptyIco = el("span", "plus");
    emptyIco.innerHTML = ICON.video;
    const emptyTxt = el("span", "", t("点击选择参考视频", "Click to select reference video"));
    empty.append(emptyIco, emptyTxt);
    const tag = el("span", "tag", t("参考视频", "Reference video"));
    const sw = el("button", "sw");
    sw.type = "button";
    sw.disabled = true;
    const brokenVeil = el("div", "veil broken");
    brokenVeil.innerHTML = t(`${ICON.video}<span>文件读取失败</span>`, `${ICON.video}<span>File read failed</span>`);
    const offVeil = el("div", "veil off");
    offVeil.innerHTML = t(`<span>已停用</span><small>输出 None</small>`, `<span>Disabled</span><small>outputs None</small>`);
    const play = el("button", "vid-play");
    play.type = "button";
    play.tabIndex = -1;
    play.innerHTML = ICON.play;
    play.title = t("试看 / 暂停", "Play / pause");
    const prog = el("div", "vid-prog");
    const progFill = el("i");
    prog.append(progFill);
    const time = el("span", "vid-time", "");
    const replaceBtn = el("button", "vid-replace", t("更换视频", "Replace video"));
    replaceBtn.type = "button";
    thumb.append(video, empty, brokenVeil, offVeil, tag, sw, replaceBtn, play, prog, time);

    const meta = el("div", "vid-meta");
    const metaTxt = el("div", "vid-txt");
    const name = el("div", "name", t("未选择", "Not selected"));
    const dims = el("div", "dims", t("点击选视频 · 按 24fps 解码", "Click to pick video · decoded at 24fps"));
    const ref = el("div", "vid-ref");
    metaTxt.append(name, dims, ref);
    const x = el("button", "x", "×");
    x.type = "button";
    x.title = t("移除参考视频", "Remove reference video");
    meta.append(metaTxt, x);
    root.append(thumb, meta);
    const tile = { root, thumb, video, empty, tag, sw, name, dims, ref, x, replaceBtn, brokenVeil, play, prog, progFill, time };

    sw.addEventListener("click", (e) => {
      e.stopPropagation();
      this.toggleVideo();
    });
    x.addEventListener("click", (e) => {
      e.stopPropagation();
      this.clearVideo();
    });
    replaceBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.pickVideo();
    });
    thumb.addEventListener("click", (e) => {
      e.stopPropagation();
      const vpath = this.cfg.video.path;
      if (!vpath) {
        this.pickVideo();
        return;
      }
      if (this.videoFailed === vpath) {
        this.renderVideo();
        return;
      }
      this.toggleVideoPlay();
    });
    video.addEventListener("play", () => {
      tile.root.classList.add("playing");
      this.updateVideoControls();
    });
    video.addEventListener("pause", () => {
      tile.root.classList.remove("playing");
      this.updateVideoControls();
    });
    video.addEventListener("ended", () => {
      tile.root.classList.remove("playing");
      this.updateVideoControls();
    });
    video.addEventListener("timeupdate", () => this.updateVideoControls());
    video.addEventListener("loadedmetadata", () => this.updateVideoControls());
    video.addEventListener("error", () => {
      const p = this.cfg.video.path;
      if (!p) return;
      this.videoFailed = p;
      tile.root.classList.remove("playing");
      tile.root.classList.add("img-broken");
      this.updateVideoControls();
    });
    sw.title = t("先选视频再启用", "Pick a video first");
    return tile;
  }

  /* ---------------- 事件绑定 ---------------- */

  bindFileDrop() {
    const root = this.root;
    root.dataset.dropHint = t("松开导入参考素材（图片 / 音频 / 视频）", "Drop to import reference media (image / audio / video)");
    const isFileDrag = (e) => hasFileTransfer(e.dataTransfer);

    root.addEventListener("dragenter", (e) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      e.stopPropagation();
      root.classList.add("dk-dragging");
      this.updateDropHighlight(e.target);
    });

    root.addEventListener("dragover", (e) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
      root.classList.add("dk-dragging");
      this.updateDropHighlight(e.target);
    });

    root.addEventListener("dragleave", (e) => {
      if (!root.classList.contains("dk-dragging")) return;
      e.preventDefault();
      e.stopPropagation();
      const related = e.relatedTarget;
      if (related && root.contains(related)) return;
      // 有些浏览器跨元素拖拽时 relatedTarget 为 null，用鼠标坐标判断是否还在面板内
      const rect = root.getBoundingClientRect();
      const inside = e.clientX >= rect.left && e.clientX <= rect.right
        && e.clientY >= rect.top && e.clientY <= rect.bottom;
      if (!inside) this.clearDropHighlight();
    });

    root.addEventListener("drop", (e) => {
      if (!root.classList.contains("dk-dragging") && !isFileDrag(e)) return;
      // 和图片拖拽区一样：必须拦住冒泡，否则 ComfyUI 画布会把文件当工作流 JSON 解析
      e.preventDefault();
      e.stopPropagation();
      const target = this.resolveDropTarget(e.target);
      const files = filesFromDataTransfer(e.dataTransfer);
      this.clearDropHighlight();
      if (!files.length) {
        this.flash(t("没有可导入的文件", "No importable files"), "err");
        return;
      }
      this.handleDroppedFiles(files, target);
    });
  }

  resolveDropTarget(node) {
    const root = this.root;
    const el = node && node.nodeType === 1 ? node : (node?.parentElement || null);
    if (el) {
      const slot = el.closest?.("[data-drop-slot]");
      if (slot && root.contains(slot)) {
        const raw = String(slot.dataset.dropSlot || "");
        const [kind, idxRaw] = raw.split(":");
        const index = Number.parseInt(idxRaw, 10);
        return {
          scope: "slot",
          kind,
          ...(Number.isFinite(index) ? { index } : {}),
          el: slot,
          key: raw,
        };
      }
      const zone = el.closest?.("[data-drop-zone]");
      if (zone && root.contains(zone)) {
        const kind = String(zone.dataset.dropZone || "");
        return { scope: "zone", kind, el: zone, key: `zone:${kind}` };
      }
    }
    return { scope: "panel", kind: "", el: root, key: "panel" };
  }

  updateDropHighlight(node) {
    const target = this.resolveDropTarget(node);
    const next = target.el && target.el !== this.root ? target.el : null;
    if (this.dropHoverEl === next) return;
    if (this.dropHoverEl) this.dropHoverEl.classList.remove("drop-target");
    this.dropHoverEl = next;
    if (this.dropHoverEl) this.dropHoverEl.classList.add("drop-target");
  }

  clearDropHighlight() {
    this.root.classList.remove("dk-dragging");
    if (this.dropHoverEl) {
      this.dropHoverEl.classList.remove("drop-target");
      this.dropHoverEl = null;
    }
  }

  dropBlockedMessage(plan) {
    switch (plan?.blocking) {
      case "image_slot_type":
        return t("参考图槽位只支持图片文件", "Image slots accept image files only");
      case "audio_slot_type":
        return t("参考音频槽位只支持音频 / 视频文件", "Audio slots accept audio / video files only");
      case "video_slot_type":
        return t("视频槽位只支持视频文件", "Video slots accept video files only");
      case "images_full":
        return t(`参考图 ${MAX_IMAGES} 个槽位已满，请拖到要替换的槽位`, `All ${MAX_IMAGES} image slots are full; drop onto a slot to replace it`);
      case "audios_full":
        return t(`参考音频 ${MAX_AUDIOS} 个槽位已满，请拖到要替换的槽位`, `All ${MAX_AUDIOS} audio slots are full; drop onto a slot to replace it`);
      case "video_full":
        return t("参考视频槽位已有素材，请拖到参考视频槽位替换", "Reference video is occupied; drop onto its slot to replace it");
      case "continue_full":
        return t("续接视频槽位已有素材，请拖到续接视频槽位替换", "Continuation video is occupied; drop onto its slot to replace it");
      case "no_files":
        return t("没有可导入的文件", "No importable files");
      case "unsupported":
      default:
        return t("不支持的文件类型（支持图片 / 音频 / 视频）", "Unsupported file type (supports image / audio / video)");
    }
  }

  async handleDroppedFiles(files, target) {
    const plan = planHubDrop({
      files,
      target,
      cfg: this.cfg,
      maxImages: MAX_IMAGES,
      maxAudios: MAX_AUDIOS,
    });
    if (!plan.tasks.length) {
      this.flash(this.dropBlockedMessage(plan), "err");
      return;
    }

    const keys = Array.from(new Set(plan.tasks.map((task) => task.busyKey)));
    if (keys.some((key) => this.busy[key])) {
      this.flash(t("正在上传素材，请稍候再拖入", "Upload already in progress; please drop again shortly"), "err");
      return;
    }
    keys.forEach((key) => { this.busy[key] = true; });

    const uploaded = [];
    const errors = [];
    try {
      for (let i = 0; i < plan.tasks.length; i += 1) {
        const task = plan.tasks[i];
        this.flash(
          t(`拖入上传中 ${i + 1}/${plan.tasks.length}：${task.file.name}`, `Uploading dropped file ${i + 1}/${plan.tasks.length}: ${task.file.name}`),
          "",
          true,
        );
        try {
          const res = await uploadToInput(api, task.file, task.uploadKind);
          const path = String(res?.path || "");
          if (!path) throw new Error(t("上传结果缺少路径", "Upload returned no path"));
          uploaded.push({ ...task, path });
        } catch (err) {
          const message = err?.code === "upload_route_missing"
            ? uploadRouteMissingMessage()
            : String(err?.message || err);
          errors.push({ file: task.file, message });
        }
      }
    } finally {
      keys.forEach((key) => { this.busy[key] = false; });
    }

    const applied = this.applyDroppedResults(uploaded);
    this.finishDropFeedback(applied, plan, errors);
  }

  applyDroppedResults(uploaded) {
    const counts = { image: 0, audio: 0, video: 0, continue: 0 };
    let changed = false;

    for (const item of uploaded) {
      if (item.slot === "image") {
        this.cfg.images[item.index] = { path: item.path, on: true };
        counts.image += 1;
        changed = true;
      } else if (item.slot === "audio") {
        if (this.playingAudio === item.index) this.stopAudio();
        this.cfg.audios[item.index] = { path: item.path, on: true };
        counts.audio += 1;
        changed = true;
      } else if (item.slot === "video") {
        try { this.ui.vidTile?.video?.pause(); } catch (err) { /* 忽略 */ }
        this.cfg.video = { path: item.path, on: true };
        this.videoFailed = "";
        this.ui.vidTile?.root?.classList.remove("img-broken", "playing");
        counts.video += 1;
        changed = true;
      } else if (item.slot === "continue") {
        try { this.ui.contTile?.video?.pause(); } catch (err) { /* 忽略 */ }
        this.cfg.continuation = {
          path: item.path,
          on: true,
          frames: normalizeContinueFrames(this.cfg.continuation.frames),
        };
        this.contFailed = "";
        this.ui.contTile?.root?.classList.remove("playing");
        counts.continue += 1;
        changed = true;
      }
    }

    if (changed) {
      this.commitConfig();
      if (counts.image) this.renderImages();
      if (counts.audio) this.renderAudios();
      if (counts.video) this.renderVideo();
      if (counts.continue) this.renderContinue();
      this.updateCounts();
    }
    return { counts, changed };
  }

  finishDropFeedback(applied, plan, errors) {
    const parts = [];
    if (applied.counts.image) {
      const n = applied.counts.image;
      parts.push(t(`参考图 ${n} 张`, `${n} image${n === 1 ? "" : "s"}`));
    }
    if (applied.counts.audio) {
      const n = applied.counts.audio;
      parts.push(t(`参考音频 ${n} 条`, `${n} audio${n === 1 ? "" : "s"}`));
    }
    if (applied.counts.video) parts.push(t("参考视频", "reference video"));
    if (applied.counts.continue) parts.push(t("续接视频", "continuation video"));

    const skipped = { type: 0, full: 0, single: 0 };
    for (const item of plan.skipped || []) {
      skipped[item.reason] = (skipped[item.reason] || 0) + 1;
    }
    const notes = [];
    if (skipped.type) {
      const n = skipped.type;
      notes.push(t(`跳过 ${n} 个不支持的文件`, `${n} unsupported file${n === 1 ? "" : "s"} skipped`));
    }
    if (skipped.full) {
      const n = skipped.full;
      notes.push(t(`跳过 ${n} 个（槽位已满）`, `${n} skipped (slot full)`));
    }
    if (skipped.single) {
      const n = skipped.single;
      notes.push(t(`跳过 ${n} 个多余视频（只收 1 个）`, `${n} extra video${n === 1 ? "" : "s"} skipped (single slot)`));
    }
    if (errors.length) {
      notes.push(t(`${errors.length} 个上传失败：${errors[0].message}`, `${errors.length} upload failed: ${errors[0].message}`));
    }

    if (!parts.length) {
      if (errors.length) {
        this.flash(notes.join(t("；", "; ")), "err");
      } else {
        this.flash(this.dropBlockedMessage(plan), "err");
      }
      return;
    }

    const head = t(`已拖入导入：${parts.join("、")}`, `Imported by drop: ${parts.join(", ")}`);
    const text = notes.length ? `${head}${t("；", "; ")}${notes.join(t("；", "; "))}` : head;
    this.flash(text, errors.length ? "err" : "");
  }

  bind() {
    const stop = (e) => e.stopPropagation();
    this.root.addEventListener("pointerdown", stop);
    this.root.addEventListener("mousedown", stop);
    this.root.addEventListener("wheel", (e) => e.stopPropagation(), { passive: true });
    this.root.addEventListener("dblclick", stop);
    this.root.addEventListener("contextmenu", stop);
    this.root.addEventListener("keydown", stop);
    this.bindFileDrop();

    this.bindNumber(this.ui.shortEdge, "参考短边", { min: 0, max: 8192, decimals: 0, fallback: DEFAULT_SHORT_EDGE });
    this.bindNumber(this.ui.seconds, t("视频时长", "Duration"), { min: 0.2, max: 150, decimals: 2, fallback: DEFAULT_SECONDS });

    this.ui.scale.addEventListener("change", () => {
      this.writeWidget("放大倍率", String(this.ui.scale.value || DEFAULT_SCALE));
      this.syncResolutionUi();
      this.updateComputed();
    });
    this.ui.tier.addEventListener("change", () => {
      this.writeWidget("二采MP挡位", String(this.ui.tier.value || DEFAULT_TIER));
      this.updateComputed();
    });

    this.ui.shortEdge.addEventListener("input", () => {
      // 短边输入时即时更新每个已选图的「缩后尺寸」
      this.updateComputed();
    });
    this.ui.seconds.addEventListener("input", () => this.updateComputed());

    const promptEditor = this.ui.prompt;
    promptEditor.addEventListener("input", () => {
      if (this.composing) return;
      this.handlePromptInput();
    });
    promptEditor.addEventListener("compositionstart", () => { this.composing = true; });
    promptEditor.addEventListener("compositionend", () => {
      this.composing = false;
      this.handlePromptInput();
    });
    promptEditor.addEventListener("paste", (e) => {
      const text = e.clipboardData?.getData("text/plain") ?? "";
      e.preventDefault();
      this.insertRawTextAtSelection(text);
      this.handlePromptInput();
    });
    promptEditor.addEventListener("keydown", (e) => {
      if (e.isComposing || this.composing) return;
      if (this.mention.open) {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          this.moveMention(e.key === "ArrowDown" ? 1 : -1);
          return;
        }
        if ((e.key === "Enter" || e.key === "Tab") && this.mention.items.length) {
          e.preventDefault();
          this.insertMention(this.mention.items[this.mention.index]);
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          this.closeMention();
          return;
        }
      }
      if (e.key === "Enter") {
        e.preventDefault();
        this.insertRawTextAtSelection("\n");
        this.handlePromptInput();
      }
    });
    promptEditor.addEventListener("blur", () => this.closeMention());
    this.ui.mentionBtn.addEventListener("mousedown", (e) => e.preventDefault());
    this.ui.mentionBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.openMentionAtCursor();
    });
    this.ui.dialogueBtn.addEventListener("mousedown", (e) => e.preventDefault());
    this.ui.dialogueBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.convertPromptDialogue();
    });
  }

  syncPromptValue(rawValue = null) {
    const value = rawValue === null ? this.getPromptRaw() : rawValue;
    this.writeWidget("提示词", value);
    this.ui.promptCount.textContent = t(`${value.length} 字`, `${value.length} chars`);
    return value;
  }

  serializePromptNode(node) {
    if (!node) return "";
    if (node.nodeType === 3) return node.nodeValue || "";
    if (node.nodeType !== 1 && node.nodeType !== 11) return "";
    if (node.nodeType === 1 && node.classList?.contains("prompt-token")) return node.dataset.tag || "";
    if (node.nodeType === 1 && node.classList?.contains("prompt-dialogue")) {
      let inner = "";
      for (const child of node.childNodes) inner += this.serializePromptNode(child);
      return `${node.dataset.open || "<d>"}${inner}${node.dataset.close || "</d>"}`;
    }
    if (node.nodeType === 1 && node.tagName === "BR") return "\n";
    let out = "";
    for (const child of node.childNodes) out += this.serializePromptNode(child);
    if (node.nodeType === 1 && (node.tagName === "DIV" || node.tagName === "P") && node.nextSibling) out += "\n";
    return out;
  }

  getPromptRaw() {
    if (!this.ui.prompt) return "";
    return this.serializePromptNode(this.ui.prompt);
  }

  appendPromptText(frag, text) {
    if (!text) return;
    frag.append(document.createTextNode(text));
  }

  buildPromptDialogue(open, content) {
    const span = document.createElement("span");
    span.className = "prompt-dialogue";
    span.dataset.open = open || "<d>";
    span.dataset.close = "</d>";
    span.textContent = content || "";
    return span;
  }

  resolvePromptRef(kind, num) {
    if (kind === "picture") {
      const slots = (this.cfg.images || []).filter((s) => s?.on && s.path);
      return slots[num - 1] || null;
    }
    if (kind === "audio") {
      const slots = (this.cfg.audios || []).filter((s) => s?.on && s.path);
      return slots[num - 1] || null;
    }
    if (kind === "video" && num === 1 && this.cfg.video?.on && this.cfg.video.path) return this.cfg.video;
    return null;
  }

  buildPromptToken(kind, num) {
    const tagKind = kind === "picture" ? "Picture" : (kind === "video" ? "Video" : "Audio");
    const tag = `<${tagKind} ${num}>`;
    const ref = this.resolvePromptRef(kind, num);
    const token = document.createElement("span");
    token.className = `prompt-token pm-${kind === "picture" ? "image" : kind}`;
    token.contentEditable = "false";
    token.dataset.tag = tag;
    if (!ref) token.classList.add("missing");

    if (kind === "picture" && ref?.path) {
      const img = document.createElement("img");
      img.className = "prompt-token-thumb";
      img.alt = "";
      img.draggable = false;
      img.src = apiURL(`/dogking-tools/image_file?thumb=1&path=${encodeURIComponent(ref.path)}`);
      img.addEventListener("error", () => {
        const ico = el("span", "prompt-token-ico");
        ico.innerHTML = ICON.picture;
        img.replaceWith(ico);
      });
      token.append(img);
    } else {
      const ico = el("span", "prompt-token-ico");
      ico.innerHTML = kind === "picture" ? ICON.picture : (kind === "audio" ? ICON.music : ICON.video);
      token.append(ico);
    }

    const name = kind === "picture"
      ? t(`图${num}`, `Img ${num}`)
      : (kind === "audio" ? t(`音频${num}`, `Audio ${num}`) : t(`视频${num}`, `Video ${num}`));
    token.append(el("span", "prompt-token-name", name));
    token.title = ref?.path
      ? `${tag} · ${baseName(ref.path)}`
      : `${tag} · ${t("未启用对应参考素材", "No enabled reference match")}`;
    return token;
  }

  renderPrompt(raw) {
    const editor = this.ui.prompt;
    if (!editor) return;
    const value = String(raw ?? "");
    editor.innerHTML = "";
    if (!value) return;
    const frag = document.createDocumentFragment();
    const blockRe = /<(Picture|Video|Audio)\s+(\d+)>|<d>([\s\S]*?)<\/d>/gi;
    let last = 0;
    let m;
    while ((m = blockRe.exec(value))) {
      if (m.index > last) this.appendPromptText(frag, value.slice(last, m.index));
      if (m[1] !== undefined) {
        frag.append(this.buildPromptToken(m[1].toLowerCase(), Number(m[2])));
      } else {
        const inner = m[3] || "";
        const prefixMatch = inner.match(/^(\s*\[[^\]]+\]\s*)([\s\S]*)$/);
        const open = prefixMatch ? `<d>${prefixMatch[1]}` : "<d>";
        const content = prefixMatch ? prefixMatch[2] : inner;
        frag.append(this.buildPromptDialogue(open, content));
      }
      last = m.index + m[0].length;
    }
    if (last < value.length) this.appendPromptText(frag, value.slice(last));
    editor.append(frag);
  }

  refreshPromptView() {
    const editor = this.ui.prompt;
    if (!editor || document.activeElement === editor) return;
    const raw = this.getPromptRaw();
    const scroll = editor.scrollTop;
    this.renderPrompt(raw);
    editor.scrollTop = scroll;
  }

  rawOffsetOfPoint(container, offset) {
    const editor = this.ui.prompt;
    if (!editor) return 0;
    let total = 0;
    let found = false;
    const rawLen = (node) => this.serializePromptNode(node).length;
    const walk = (node) => {
      if (found) return;
      if (node === container) {
        if (node.nodeType === 3) {
          total += Math.min(offset, node.nodeValue.length);
          found = true;
          return;
        }
        if (node.nodeType === 1 && node.classList?.contains("prompt-dialogue")) {
          total += (node.dataset.open || "<d>").length;
        }
        const kids = Array.from(node.childNodes || []);
        for (let i = 0; i < offset && i < kids.length; i += 1) total += rawLen(kids[i]);
        found = true;
        return;
      }
      if (node.nodeType === 3) {
        total += node.nodeValue.length;
        return;
      }
      if (node.nodeType === 1 && node.classList?.contains("prompt-token")) {
        total += (node.dataset.tag || "").length;
        return;
      }
      if (node.nodeType === 1 && node.classList?.contains("prompt-dialogue")) {
        if (node.contains(container)) {
          total += (node.dataset.open || "<d>").length;
          for (const child of node.childNodes) {
            walk(child);
            if (found) return;
          }
          return;
        }
        total += rawLen(node);
        return;
      }
      for (const child of node.childNodes) walk(child);
    };
    walk(editor);
    return total;
  }

  getSelectionRawRange() {
    const editor = this.ui.prompt;
    const sel = window.getSelection();
    if (!editor || !sel || !sel.rangeCount) return null;
    const range = sel.getRangeAt(0);
    if (!editor.contains(range.startContainer) || !editor.contains(range.endContainer)) return null;
    const start = this.rawOffsetOfPoint(range.startContainer, range.startOffset);
    const end = this.rawOffsetOfPoint(range.endContainer, range.endOffset);
    return { start: Math.min(start, end), end: Math.max(start, end) };
  }

  getCaretRawOffset(rawValue = null) {
    const raw = rawValue === null ? this.getPromptRaw() : rawValue;
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return raw.length;
    const range = sel.getRangeAt(0);
    if (!this.ui.prompt.contains(range.endContainer)) return raw.length;
    return this.rawOffsetOfPoint(range.endContainer, range.endOffset);
  }

  locateRawOffset(offset) {
    const editor = this.ui.prompt;
    const raw = this.getPromptRaw();
    let rem = clamp(offset, 0, raw.length);
    let result = null;
    const rawLen = (node) => this.serializePromptNode(node).length;
    const walk = (parent) => {
      for (let i = 0; i < parent.childNodes.length; i += 1) {
        const n = parent.childNodes[i];
        if (n.nodeType === 3) {
          const len = n.nodeValue.length;
          if (rem <= len) {
            result = { node: n, offset: rem };
            return true;
          }
          rem -= len;
        } else if (n.nodeType === 1) {
          if (n.classList?.contains("prompt-token")) {
            const len = (n.dataset.tag || "").length;
            if (rem <= len) {
              if (rem === 0) result = { node: parent, offset: i };
              else if (rem === len) result = { node: parent, offset: i + 1 };
              else result = { node: parent, offset: i + (rem >= len / 2 ? 1 : 0) };
              return true;
            }
            rem -= len;
          } else if (n.classList?.contains("prompt-dialogue")) {
            const openLen = (n.dataset.open || "<d>").length;
            const closeLen = (n.dataset.close || "</d>").length;
            let innerLen = 0;
            for (const child of n.childNodes) innerLen += rawLen(child);
            const contentEnd = openLen + innerLen;
            const fullLen = contentEnd + closeLen;
            if (rem <= contentEnd) {
              rem = Math.max(0, rem - openLen);
              if (walk(n)) return true;
              result = { node: parent, offset: i + 1 };
              return true;
            }
            if (rem < fullLen) {
              result = { node: parent, offset: i + 1 };
              return true;
            }
            rem -= fullLen;
          } else if (walk(n)) {
            return true;
          }
        }
      }
      return false;
    };
    if (!walk(editor)) result = { node: editor, offset: editor.childNodes.length };
    return result;
  }

  setCaretRawOffset(start, end = null) {
    const editor = this.ui.prompt;
    const raw = this.getPromptRaw();
    const s = clamp(start ?? raw.length, 0, raw.length);
    const e = end === null ? s : clamp(end, 0, raw.length);
    const startPos = this.locateRawOffset(s);
    const endPos = end === null ? startPos : this.locateRawOffset(e);
    const range = document.createRange();
    range.setStart(startPos.node, startPos.offset);
    range.setEnd(endPos.node, endPos.offset);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }

  applyPromptEdit(raw, selStart, selEnd = selStart, opts = {}) {
    const editor = this.ui.prompt;
    const scroll = opts.scrollTop ?? editor.scrollTop;
    this.renderPrompt(raw);
    editor.focus({ preventScroll: true });
    this.setCaretRawOffset(selStart, selEnd);
    editor.scrollTop = scroll;
    requestAnimationFrame(() => {
      if (this.ui.prompt === editor) editor.scrollTop = scroll;
    });
    this.syncPromptValue(raw);
  }

  insertRawTextAtSelection(text) {
    const editor = this.ui.prompt;
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount || !editor.contains(sel.anchorNode) || !editor.contains(sel.focusNode)) {
      const raw = this.getPromptRaw();
      this.applyPromptEdit(raw + text, raw.length + text.length);
      return;
    }
    const range = sel.getRangeAt(0);
    range.deleteContents();
    const node = document.createTextNode(text);
    range.insertNode(node);
    const after = document.createRange();
    after.setStartAfter(node);
    after.collapse(true);
    sel.removeAllRanges();
    sel.addRange(after);
  }

  handlePromptInput() {
    const editor = this.ui.prompt;
    const raw = this.getPromptRaw();
    const caret = this.getCaretRawOffset(raw);
    const scroll = editor.scrollTop;
    this.renderPrompt(raw);
    this.setCaretRawOffset(caret);
    editor.scrollTop = scroll;
    this.syncPromptValue(raw);
    const token = this.findMentionToken(raw, caret);
    if (token) this.openMention(token.query, token.start, token.end);
    else this.closeMention();
  }

  mentionCandidates() {
    const items = [];
    let imgNo = 0;
    let audNo = 0;
    (this.cfg.images || []).forEach((slot, i) => {
      if (!slot?.on || !slot.path) return;
      imgNo += 1;
      const label = t(`参考图 ${i + 1}${imgNo !== i + 1 ? `（标签 ${imgNo}）` : ""}`, `Ref image ${i + 1}${imgNo !== i + 1 ? ` (tag ${imgNo})` : ""}`);
      items.push({
        kind: "image", kindText: t("图", "IMG"), label, tag: `<Picture ${imgNo}>`,
        thumb: apiURL(`/dogking-tools/image_file?thumb=1&path=${encodeURIComponent(slot.path)}`),
        fname: baseName(slot.path),
        search: `图${i + 1} 参考图${i + 1} 图${imgNo} 图片${i + 1} 图片${imgNo} 图像 图片 picture pic image p${imgNo} ${i + 1} ${imgNo}`,
      });
    });
    const audios = this.cfg.audios || [];
    audios.forEach((slot, i) => {
      if (!slot?.on || !slot.path) return;
      audNo += 1;
      const label = t(`音频 ${i + 1}${audNo !== i + 1 ? `（标签 ${audNo}）` : ""}`, `Audio ${i + 1}${audNo !== i + 1 ? ` (tag ${audNo})` : ""}`);
      items.push({
        kind: "audio", kindText: t("音", "AUD"), label, tag: `<Audio ${audNo}>`,
        fname: baseName(slot.path),
        search: `音${i + 1} 音频${i + 1} 音${audNo} 音频${audNo} 声音 音频 audio voice sound a${audNo} ${i + 1} ${audNo}`,
      });
    });
    if (this.cfg.video?.on && this.cfg.video.path) {
      items.push({
        kind: "video", kindText: t("视", "VID"), label: t("参考视频", "Ref video"), tag: "<Video 1>",
        fname: baseName(this.cfg.video.path),
        search: "视频 参考视频 影片 video vid v1 1",
      });
    }
    return items;
  }

  findMentionToken(rawValue = null, caretValue = null) {
    const raw = rawValue === null ? this.getPromptRaw() : rawValue;
    const sel = this.getSelectionRawRange();
    if (caretValue === null && sel && sel.end > sel.start) return null;
    const caret = caretValue === null ? (sel ? sel.end : raw.length) : caretValue;
    const before = raw.slice(0, caret);
    const at = Math.max(before.lastIndexOf("@"), before.lastIndexOf("＠"));
    if (at < 0) return null;
    const query = before.slice(at + 1);
    if (query.length > 24 || /[\s\n]/.test(query)) return null;
    return { query, start: at, end: caret };
  }

  openMention(query = "", start = null, end = null) {
    const raw = this.getPromptRaw();
    const q = String(query || "").trim().toLowerCase();
    const all = this.mentionCandidates();
    const items = q ? all.filter((it) => it.search.toLowerCase().includes(q)) : all;
    const sel = this.getSelectionRawRange();
    const s = start === null ? (sel ? sel.end : raw.length) : start;
    const e = end === null ? s : end;
    this.mention = { open: true, items, index: 0, start: s, end: e, allEmpty: all.length === 0 };
    this.renderMention();
  }

  renderMention() {
    const menu = this.ui.mentionMenu;
    menu.innerHTML = "";
    if (!this.mention.open) {
      menu.hidden = true;
      return;
    }
    menu.hidden = false;
    if (!this.mention.items.length) {
      const msg = this.mention.allEmpty
        ? t("还没有已启用的参考素材：先选素材并打开右上角开关", "No enabled reference media yet: pick one and turn its switch on first")
        : t("没有匹配的已启用参考素材", "No matching enabled reference media");
      menu.append(el("div", "pm-empty", msg));
      return;
    }
    this.mention.items.forEach((item, idx) => {
      const btn = el("button", `pm-item pm-${item.kind}`);
      btn.type = "button";
      btn.tabIndex = -1;
      btn.classList.toggle("active", idx === this.mention.index);

      let lead;
      if (item.thumb) {
        lead = document.createElement("img");
        lead.className = "pm-thumb";
        lead.alt = "";
        lead.draggable = false;
        lead.src = item.thumb;
        lead.addEventListener("error", () => {
          const ico = el("span", "pm-thumb-ico");
          ico.innerHTML = ICON.picture;
          lead.replaceWith(ico);
        });
      } else {
        lead = el("span", "pm-thumb-ico");
        lead.innerHTML = item.kind === "audio" ? ICON.music : ICON.video;
      }
      const text = el("span", "pm-text");
      text.append(el("span", "pm-label", item.label));
      if (item.fname) text.append(el("span", "pm-fname", item.fname));
      btn.append(lead, text, el("span", "pm-tag", item.tag));
      btn.addEventListener("mousedown", (e) => e.preventDefault());
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.insertMention(item);
      });
      menu.append(btn);
    });
  }

  moveMention(delta) {
    const { items } = this.mention;
    if (!items.length) return;
    this.mention.index = (this.mention.index + delta + items.length) % items.length;
    const buttons = this.ui.mentionMenu.querySelectorAll(".pm-item");
    buttons.forEach((b, i) => b.classList.toggle("active", i === this.mention.index));
    buttons[this.mention.index]?.scrollIntoView?.({ block: "nearest" });
  }

  insertMention(item) {
    if (!item) return;
    const raw = this.getPromptRaw();
    const start = clamp(Number.isFinite(this.mention.start) ? this.mention.start : raw.length, 0, raw.length);
    const end = clamp(Number.isFinite(this.mention.end) ? this.mention.end : start, start, raw.length);
    const before = raw.slice(0, start);
    const after = raw.slice(end);
    const next = after.charAt(0);
    const spacer = !next || /[\s,，。.;；:：)）]/.test(next) ? "" : " ";
    const inserted = `${item.tag}${spacer}`;
    const newRaw = before + inserted + after;
    const scroll = this.ui.prompt.scrollTop;
    this.closeMention();
    this.applyPromptEdit(newRaw, (before + inserted).length, null, { scrollTop: scroll });
    this.flash(t(`已插入 ${item.tag}`, `Inserted ${item.tag}`));
  }

  openMentionAtCursor() {
    if (!this.mentionCandidates().length) {
      this.flash(t("请先选择并启用参考素材", "Select and enable a reference first"), "err");
      this.ui.prompt.focus();
      return;
    }
    const raw = this.getPromptRaw();
    const sel = this.getSelectionRawRange() || { start: raw.length, end: raw.length };
    const start = clamp(sel.start, 0, raw.length);
    const end = clamp(sel.end, start, raw.length);
    const newRaw = raw.slice(0, start) + "@" + raw.slice(end);
    const caret = start + 1;
    const scroll = this.ui.prompt.scrollTop;
    this.applyPromptEdit(newRaw, caret, null, { scrollTop: scroll });
    this.openMention("", start, caret);
  }

  closeMention() {
    if (!this.mention.open) return;
    this.mention.open = false;
    this.ui.mentionMenu.hidden = true;
  }

  convertPromptDialogue() {
    const editor = this.ui.prompt;
    const raw = this.getPromptRaw();
    const sel = this.getSelectionRawRange() || { start: raw.length, end: raw.length };
    let start = clamp(sel.start, 0, raw.length);
    let end = clamp(sel.end, start, raw.length);
    // 光标/选区落在已渲染的台词块里时，扩到整块 <d>…</d>，重复点击就是取消而不是再套一层
    const domSel = window.getSelection();
    if (domSel && domSel.rangeCount && editor.contains(domSel.anchorNode)) {
      const r = domSel.getRangeAt(0);
      const elemOf = (node) => (node?.nodeType === 1 ? node : node?.parentElement);
      const startDialogue = elemOf(r.startContainer)?.closest?.(".prompt-dialogue");
      const endDialogue = elemOf(r.endContainer)?.closest?.(".prompt-dialogue");
      const bounds = (el, edge) => {
        if (!el || !editor.contains(el)) return null;
        const parent = el.parentNode;
        const idx = Array.from(parent.childNodes).indexOf(el);
        return this.rawOffsetOfPoint(parent, edge === "start" ? idx : idx + 1);
      };
      const s = bounds(startDialogue, "start");
      const e = bounds(endDialogue, "end");
      if (s !== null) start = s;
      if (e !== null) end = e;
      if (end < start) end = start;
    }
    const hasSelection = end > start;
    const source = hasSelection ? raw.slice(start, end) : raw;
    this.closeMention();
    const hasDialogueTags = /<d>[\s\S]*<\/d>/i.test(source);
    const result = hasDialogueTags
      ? unwrapDialogueText(source)
      : convertDialogueText(source, { selection: hasSelection });
    if (!result.changed) {
      this.flash(
        hasDialogueTags
          ? t("没有可取消的台词标签", "No dialogue tags to unwrap")
          : t("未发现可转换的台词：可选中台词再点，或写成「角色 (S1) says: 台词」", "No dialogue found: select a line first, or write “speaker (S1) says: line”"),
        "err",
      );
      editor.focus({ preventScroll: true });
      return;
    }
    const scroll = editor.scrollTop;
    if (hasSelection) {
      const newRaw = raw.slice(0, start) + result.text + raw.slice(end);
      this.applyPromptEdit(newRaw, start, start + result.text.length, { scrollTop: scroll });
    } else {
      const map = (pos) => mapOffsetByLines(raw, result.text, pos);
      const ns = map(start);
      const ne = map(end);
      this.applyPromptEdit(result.text, ns, ne, { scrollTop: scroll });
    }
    this.flash(
      hasDialogueTags
        ? t(`已取消 ${result.count} 条台词标签`, `Unwrapped ${result.count} dialogue tag(s)`)
        : t(`已转换 ${result.count} 条台词为 <d> 标签`, `Converted ${result.count} dialogue line(s) to <d>`),
      "ok",
    );
  }

  bindNumber(input, widgetName, opts) {
    const apply = (commit) => {
      let v = Number(input.value);
      if (!Number.isFinite(v) || input.value.trim() === "") {
        if (commit) {
          v = num(this.getParam(widgetName, opts.fallback), opts.fallback);
          input.value = fmtNum(v, opts.decimals);
        }
        return;
      }
      if (!commit && (v < opts.min || v > opts.max)) return;  // 打字中间态（如 "0."）先不钳
      if (commit) {
        v = clamp(v, opts.min, opts.max);
        if (opts.decimals === 0) v = Math.round(v);
        else v = Number(v.toFixed(opts.decimals));
        input.value = fmtNum(v, opts.decimals);
      }
      this.writeWidget(widgetName, v);
      this.updateComputed();
    };
    input.addEventListener("input", () => apply(false));
    input.addEventListener("change", () => apply(true));
    input.addEventListener("blur", () => apply(true));
  }

  /* ---------------- 参数交互 ---------------- */

  setRatio(key) {
    if (!ASPECT[key]) return;
    this.writeWidget("比例", key);
    this.syncResolutionUi();
    this.updateComputed();
  }

  /** 按「比例 + 放大倍率」刷新「二采MP挡位」下拉项，并保证当前值合法 */
  syncResolutionUi(preferred) {
    const data = RES_PRESET_DATA;
    const ratioRaw = String(this.getParam("比例", DEFAULT_RATIO) || DEFAULT_RATIO);
    const ratio = ASPECT[ratioRaw] ? ratioRaw : DEFAULT_RATIO;
    const scales = Array.isArray(data?.scales) && data.scales.length
      ? data.scales
      : ["2×", "1.5×"];
    let scale = String(this.getParam("放大倍率", DEFAULT_SCALE) || DEFAULT_SCALE);
    if (!scales.includes(scale)) scale = data?.default_scale || DEFAULT_SCALE;
    if (!scales.includes(scale)) scale = scales[0];
    if (this.ui.scale) {
      this.ui.scale.innerHTML = "";
      for (const label of scales) {
        const opt = el("option", "", label);
        opt.value = label;
        this.ui.scale.appendChild(opt);
      }
      this.ui.scale.value = scale;
    }
    this.writeWidget("放大倍率", scale);
    if (!data || !this.ui.tier) return;
    const labels = data.by_scale?.[scale]?.[ratio] || [];
    if (!labels.length) return;
    const cur = String(this.getParam("二采MP挡位", "") || "");
    const pick = preferred && labels.includes(preferred)
      ? preferred
      : (labels.includes(cur) ? cur : labels[0]);
    this.ui.tier.innerHTML = "";
    for (const label of labels) {
      const opt = el("option", "", label);
      opt.value = label;
      this.ui.tier.appendChild(opt);
    }
    this.ui.tier.value = pick;
    this.writeWidget("二采MP挡位", pick);
  }

  syncParamInputs() {
    const ratioRaw = String(this.getParam("比例", DEFAULT_RATIO) || DEFAULT_RATIO);
    const ratio = ASPECT[ratioRaw] ? ratioRaw : DEFAULT_RATIO;
    this.ui.ratioBtns.forEach((b) => b.classList.toggle("active", b.dataset.key === ratio));

    this.ui.shortEdge.value = fmtNum(num(this.getParam("参考短边", DEFAULT_SHORT_EDGE), DEFAULT_SHORT_EDGE), 0);
    this.ui.seconds.value = fmtNum(num(this.getParam("视频时长", DEFAULT_SECONDS), DEFAULT_SECONDS), 2);
    this.syncResolutionUi();

    const prompt = String(this.getParam("提示词", "") || "");
    if (this.getPromptRaw() !== prompt) {
      this.renderPrompt(prompt);
      this.closeMention();
    }
    this.ui.promptCount.textContent = t(`${prompt.length} 字`, `${prompt.length} chars`);
  }

  /* ---------------- 计算与刷新 ---------------- */

  updateComputed() {
    const ratioRaw = String(this.getParam("比例", DEFAULT_RATIO) || DEFAULT_RATIO);
    const ratio = ASPECT[ratioRaw] ? ratioRaw : DEFAULT_RATIO;
    const scale = String(this.getParam("放大倍率", DEFAULT_SCALE) || DEFAULT_SCALE);
    const tier = String(this.getParam("二采MP挡位", DEFAULT_TIER) || DEFAULT_TIER);
    const row = findPresetRow(ratio, scale, tier);
    const w1 = Number(row?.one_w) || 1024;
    const h1 = Number(row?.one_h) || 576;
    const w2 = Number(row?.two_w) || 2048;
    const h2 = Number(row?.two_h) || 1152;
    const shortEdge = clamp(Math.round(num(this.getParam("参考短边", DEFAULT_SHORT_EDGE), DEFAULT_SHORT_EDGE)), 0, 8192);
    const seconds = num(this.getParam("视频时长", DEFAULT_SECONDS), DEFAULT_SECONDS);
    const length = computeLength(seconds);

    // 比例胶囊高亮
    this.ui.ratioBtns.forEach((b) => b.classList.toggle("active", b.dataset.key === ratio));
    const sub = optionLabel((RATIO_BUTTONS.find((r) => r.key === ratio) || {}).sub || "");
    this.ui.ratioNote.innerHTML = t(`当前 <b>${ratio}</b> · ${sub} · ${w1}×${h1}`, `Current <b>${ratio}</b> · ${sub} · ${w1}×${h1}`);

    // 一采 / 二采 / 时长
    const px1 = w1 * h1;
    const px2 = w2 * h2;
    this.ui.oneOut.textContent = `${w1} × ${h1}`;
    this.ui.oneOut.title = t(`一采 ${w1}×${h1}（${(px1 / 1000000).toFixed(3)}M，${scale}）`, `First pass ${w1}×${h1} (${(px1 / 1000000).toFixed(3)}M, ${scale})`);
    this.ui.oneSub.textContent = `${(px1 / 1000000).toFixed(3)}M`;
    this.ui.twoOut.textContent = `${w2} × ${h2}`;
    this.ui.twoOut.title = t(`二采 ${w2}×${h2}（${(px2 / 1000000).toFixed(3)}M，挡位 ${row?.tier || tier}）`, `Second pass ${w2}×${h2} (${(px2 / 1000000).toFixed(3)}M, tier ${row?.tier || tier})`);
    this.ui.twoSub.textContent = `${(px2 / 1000000).toFixed(3)}M`;
    this.ui.twoSub.title = this.ui.twoOut.title;
    this.ui.durOut.textContent = t(`${length} 帧`, `${length} frames`);
    this.ui.durOut.title = t(`${length} 帧，按 24fps 计约 ${(length / FPS).toFixed(2)} 秒（对齐 17k+5，上限 3600）`, `${length} frames, ~${(length / FPS).toFixed(2)}s at 24fps (17k+5 aligned, max 3600)`);
    this.ui.durSub.textContent = `${(length / FPS).toFixed(2)}s @24fps`;
    this.ui.shortReadB.textContent = shortEdge > 0 ? t("长边等比", "Long edge proportional") : t("不限制", "No limit");
    this.ui.shortReadSub.textContent = shortEdge > 0 ? t("会放大也会缩小", "Upscales and downscales") : t("用原图尺寸", "Use original size");

    // 顶部 chips
    this.ui.chipOne.innerHTML = t(`<i class="dot"></i>一采 <b>${w1}×${h1}</b>`, `<i class="dot"></i>1st <b>${w1}×${h1}</b>`);
    this.ui.chipTwo.innerHTML = t(`<i class="dot"></i>二采 <b>${w2}×${h2}</b>`, `<i class="dot"></i>2nd <b>${w2}×${h2}</b>`);
    this.ui.chipFrames.innerHTML = t(`<i class="dot"></i><b>${length}</b> 帧`, `<i class="dot"></i><b>${length}</b> frames`);

    // 槽位尺寸依赖短边，素材计数依赖开关
    this.renderImages();
    this.updateCounts();
  }

  updateCounts() {
    const imgActive = this.cfg.images.filter((s) => s.on && !!s.path).length;
    const audActive = this.cfg.audios.filter((s) => s.on && !!s.path).length;
    const vidActive = this.cfg.video.on && !!this.cfg.video.path ? 1 : 0;
    const contHas = !!this.cfg.continuation.path;
    const contOn = this.cfg.continuation.on;
    const contActive = contHas && contOn ? 1 : 0;

    this.ui.imgCount.textContent = t(`${imgActive} / ${MAX_IMAGES} 启用`, `${imgActive} / ${MAX_IMAGES} enabled`);
    this.ui.imgCount.classList.toggle("on", imgActive > 0);
    this.ui.audCount.textContent = t(`${audActive} / ${MAX_AUDIOS} 启用`, `${audActive} / ${MAX_AUDIOS} enabled`);
    this.ui.audCount.classList.toggle("on", audActive > 0);
    if (!this.cfg.video.on) {
      this.ui.vidCount.textContent = t("已停用", "Disabled");
      this.ui.vidCount.className = "sec-count";
    } else if (vidActive) {
      this.ui.vidCount.textContent = t("已启用", "Enabled");
      this.ui.vidCount.className = "sec-count on";
    } else {
      this.ui.vidCount.textContent = t("未选", "None");
      this.ui.vidCount.className = "sec-count";
    }
    this.ui.chipActive.innerHTML = t(`<i class="dot"></i>素材 <b>${imgActive + audActive + vidActive + contActive}</b> / ${MAX_IMAGES + MAX_AUDIOS + 2}`, `<i class="dot"></i>media <b>${imgActive + audActive + vidActive + contActive}</b> / ${MAX_IMAGES + MAX_AUDIOS + 2}`);
    if (!contHas) {
      this.ui.contCount.textContent = t("未选", "None");
      this.ui.contCount.className = "sec-count";
    } else if (!contOn) {
      this.ui.contCount.textContent = t("已停用", "Disabled");
      this.ui.contCount.className = "sec-count warn";
    } else {
      this.ui.contCount.textContent = t("已启用", "Enabled");
      this.ui.contCount.className = "sec-count on";
    }
  }

  /* ---------------- 音频试听 ---------------- */

  initAudio() {
    if (this.audioEl) return;
    const a = new Audio();
    a.preload = "none";
    a.addEventListener("timeupdate", () => {
      if (this.playingAudio >= 0) this.updateAudioTile(this.playingAudio);
    });
    a.addEventListener("ended", () => {
      const prev = this.playingAudio;
      this.playingAudio = -1;
      if (prev >= 0) this.updateAudioTile(prev);
    });
    a.addEventListener("error", () => {
      const prev = this.playingAudio;
      this.playingAudio = -1;
      if (prev >= 0) this.updateAudioTile(prev);
      this.flash(t("音频试听失败：当前文件无法播放", "Audio preview failed: this file cannot play"), "err");
    });
    this.audioEl = a;
  }

  updateAudioTile(i) {
    const tile = this.ui.audTiles?.[i];
    if (!tile) return;
    const slot = this.cfg.audios[i];
    const has = !!slot?.path;
    const playing = has && this.playingAudio === i;
    tile.root.classList.toggle("playing", playing);
    tile.ico.innerHTML = has ? (playing ? ICON.pause : ICON.play) : ICON.music;
    tile.ico.title = has ? (playing ? t("暂停试听", "Pause preview") : t("试听音频", "Preview audio")) : t("选择音频", "Select audio");
    let pct = 0;
    const a = this.audioEl;
    if (playing && a && Number.isFinite(a.duration) && a.duration > 0) {
      pct = clamp((a.currentTime / a.duration) * 100, 0, 100);
    }
    tile.prog.style.width = `${pct.toFixed(1)}%`;
  }

  toggleAudioPlay(i) {
    const slot = this.cfg.audios[i];
    if (!slot?.path) {
      this.pickAudio(i);
      return;
    }
    this.initAudio();
    const a = this.audioEl;
    const url = apiURL(`/dogking-tools/audio_file?path=${encodeURIComponent(slot.path)}`);
    const abs = new URL(url, window.location.href).href;

    // 正在播这一条 → 暂停
    if (this.playingAudio === i && !a.paused) {
      try { a.pause(); } catch (err) { /* 忽略 */ }
      this.playingAudio = -1;
      this.updateAudioTile(i);
      return;
    }

    const prev = this.playingAudio;
    if (prev >= 0 && prev !== i) {
      try { a.pause(); } catch (err) { /* 忽略 */ }
      this.playingAudio = -1;
      this.updateAudioTile(prev);
    }
    // 音频和视频互斥，避免两路声音同时响
    try { this.ui.vidTile?.video?.pause(); } catch (err) { /* 忽略 */ }
    try { this.ui.contTile?.video?.pause(); } catch (err) { /* 忽略 */ }

    const sameSource = a.src === abs;
    if (!sameSource) {
      a.src = url;
      this.audioUrl = url;
      try { a.currentTime = 0; } catch (err) { /* 还没元数据 */ }
      try { a.load?.(); } catch (err) { /* 忽略 */ }
    } else if (a.ended) {
      try { a.currentTime = 0; } catch (err) { /* 忽略 */ }
    }

    this.playingAudio = i;
    this.updateAudioTile(i);
    try {
      const p = a.play();
      p?.then?.(() => {
        if (this.playingAudio === i) this.updateAudioTile(i);
      }).catch?.((err) => {
        if (err && err.name === "AbortError") return;
        if (this.playingAudio === i) {
          this.playingAudio = -1;
          this.updateAudioTile(i);
        }
        this.flash(t(`音频试听失败：${err?.message || err}`, `Audio preview failed: ${err?.message || err}`), "err");
      });
    } catch (err) {
      this.playingAudio = -1;
      this.updateAudioTile(i);
      this.flash(t(`音频试听失败：${err?.message || err}`, `Audio preview failed: ${err?.message || err}`), "err");
    }
  }

  stopAudio() {
    const prev = this.playingAudio;
    this.playingAudio = -1;
    try { this.audioEl?.pause(); } catch (err) { /* 忽略 */ }
    if (prev >= 0) this.updateAudioTile(prev);
  }

  /* ---------------- 视频试看 ---------------- */

  toggleVideoPlay() {
    const path = this.cfg.video.path;
    if (!path) {
      this.pickVideo();
      return;
    }
    if (this.videoFailed === path) {
      this.videoFailed = "";
      this.renderVideo();
      return;
    }
    const v = this.ui.vidTile.video;
    if (v.paused || v.ended) {
      if (this.playingAudio >= 0) this.stopAudio();
      try { this.ui.contTile?.video?.pause(); } catch (err) { /* 忽略 */ }
      if (v.ended) {
        try { v.currentTime = 0; } catch (err) { /* 忽略 */ }
      }
      v.muted = false;
      try {
        const p = v.play();
        p?.catch?.((err) => {
          if (err && err.name === "AbortError") return;
          this.flash(t(`视频试看失败：${err?.message || err}`, `Video playback failed: ${err?.message || err}`), "err");
          this.updateVideoControls();
        });
        this.flash(t("参考视频：试看中（再点画面暂停）", "Reference video: playing (click again to pause)"));
      } catch (err) {
        this.flash(t(`视频试看失败：${err?.message || err}`, `Video playback failed: ${err?.message || err}`), "err");
      }
    } else {
      try { v.pause(); } catch (err) { /* 忽略 */ }
      this.flash(t("参考视频：已暂停", "Reference video: paused"));
    }
    this.updateVideoControls();
  }

  updateVideoControls() {
    const tile = this.ui.vidTile;
    if (!tile) return;
    const v = tile.video;
    const has = !!this.cfg.video.path && this.videoFailed !== this.cfg.video.path;
    const playing = has && !v.paused && !v.ended;
    tile.root.classList.toggle("playing", playing);
    const icon = playing ? ICON.pause : (v.ended ? ICON.replay : ICON.play);
    if (tile.play.innerHTML !== icon) tile.play.innerHTML = icon;
    const dur = Number.isFinite(v.duration) ? v.duration : 0;
    const cur = Number.isFinite(v.currentTime) ? v.currentTime : 0;
    tile.progFill.style.width = dur > 0 ? `${clamp((cur / dur) * 100, 0, 100).toFixed(1)}%` : "0%";
    tile.time.textContent = dur > 0 ? `${fmtClock(cur)} / ${fmtClock(dur)}` : "";
  }

  /* ---------------- 参考图渲染 ---------------- */

  renderImages() {
    const shortEdge = clamp(Math.round(num(this.getParam("参考短边", DEFAULT_SHORT_EDGE), DEFAULT_SHORT_EDGE)), 0, 8192);
    for (let i = 0; i < MAX_IMAGES; i += 1) {
      const tile = this.ui.imgTiles[i];
      const slot = this.cfg.images[i];
      const has = !!slot.path;
      const on = !!slot.on;

      tile.root.classList.toggle("off", has && !on);
      tile.root.classList.toggle("has", has);
      tile.sw.disabled = !has;
      tile.sw.classList.toggle("on", has && on);
      tile.sw.setAttribute("aria-checked", has && on ? "true" : "false");
      tile.sw.title = !has
        ? t("先选图再启用", "Pick an image first")
        : (on ? t("已启用（点击停用 → 输出 None）", "Enabled (click to disable → output None)") : t("已停用（点击启用）", "Disabled (click to enable)"));

      if (slot.path) {
        const url = apiURL(`/dogking-tools/image_file?thumb=1&path=${encodeURIComponent(slot.path)}`);
        if (tile.img.getAttribute("src") !== url) {
          tile.root.classList.remove("img-broken");
          tile.img.src = url;
        }
        tile.name.textContent = baseName(slot.path);
        tile.name.title = slot.path;
        const info = this.meta.get("img:" + slot.path);
        if (info && info.w) {
          const [ow, oh] = outputDims(info.w, info.h, shortEdge);
          tile.dims.textContent = `${info.w}×${info.h} → ${ow}×${oh}`;
          tile.dims.title = t(`原图 ${info.w}×${info.h}，按短边 ${shortEdge || "不限"} 缩放后 ${ow}×${oh}`, `Original ${info.w}×${info.h}, scaled by short edge ${shortEdge || "none"} to ${ow}×${oh}`);
        } else if (info && info.error) {
          tile.dims.textContent = t("尺寸读取失败", "Size read failed");
          tile.dims.title = info.error;
        } else {
          tile.dims.textContent = t("读取尺寸…", "Reading size…");
          this.fetchImageMeta(slot.path);
        }
      } else {
        tile.root.classList.remove("img-broken");
        if (tile.img.getAttribute("src")) tile.img.removeAttribute("src");
        tile.name.textContent = t("未选择", "Not selected");
        tile.name.title = "";
        tile.dims.textContent = "png · jpg · webp";
        tile.dims.title = "";
      }
    }
  }

  async fetchImageMeta(path) {
    const key = "img:" + path;
    if (this.meta.has(key) || this.pending.has(key)) return;
    this.pending.add(key);
    try {
      const res = await api.fetchApi("/dogking-tools/image_info", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path }),
      });
      const data = await res.json();
      if (data && data.ok) this.meta.set(key, { w: data.width, h: data.height });
      else this.meta.set(key, { error: (data && data.error) || t("读取失败", "Read failed") });
    } catch (err) {
      this.meta.set(key, { error: String(err?.message || err) });
    } finally {
      this.pending.delete(key);
    }
    this.renderImages();
  }

  /* ---------------- 参考音频渲染 ---------------- */

  renderAudios() {
    for (let i = 0; i < MAX_AUDIOS; i += 1) {
      const tile = this.ui.audTiles[i];
      const slot = this.cfg.audios[i];
      const has = !!slot.path;
      const on = !!slot.on;

      if ((!has || !on) && this.playingAudio === i) this.stopAudio();

      tile.root.classList.toggle("off", has && !on);
      tile.root.classList.toggle("has", has);
      tile.sw.disabled = !has;
      tile.sw.classList.toggle("on", has && on);
      tile.sw.setAttribute("aria-checked", has && on ? "true" : "false");
      tile.sw.title = !has
        ? t("先选音频再启用", "Pick audio first")
        : (on ? t("已启用（点击停用 → 输出 None）", "Enabled (click to disable → output None)") : t("已停用（点击启用）", "Disabled (click to enable)"));

      if (slot.path) {
        tile.name.textContent = baseName(slot.path);
        tile.name.title = slot.path;
        const info = this.meta.get("aud:" + slot.path);
        if (info && info.ok) {
          const y = num(info.sampleRate, 0);
          const rateTxt = y >= 1000 ? `${(y / 1000).toFixed(1)} kHz` : `${Math.round(y)} Hz`;
          tile.meta.textContent = `${fmtDuration(info.duration)} · ${rateTxt}`;
          tile.meta.title = t(`${info.duration.toFixed(2)} 秒 · ${y} Hz`, `${info.duration.toFixed(2)}s · ${y} Hz`);
          const svg = waveSVG(info.peaks);
          if (tile.waveSvg.innerHTML !== svg) tile.waveSvg.innerHTML = svg || "";
        } else if (info && info.error) {
          tile.meta.textContent = t("解码失败", "Decode failed");
          tile.meta.title = info.error;
          tile.waveSvg.innerHTML = "";
        } else {
          tile.meta.textContent = t("解析中…", "Parsing…");
          tile.meta.title = "";
          tile.waveSvg.innerHTML = "";
          this.fetchAudioMeta(slot.path);
        }
      } else {
        tile.name.textContent = t("点击选择音频", "Click to select audio");
        tile.name.title = "";
        tile.meta.textContent = "wav / mp3 / flac / m4a";
        tile.meta.title = "";
        tile.waveSvg.innerHTML = "";
      }
      this.updateAudioTile(i);
    }
  }

  async fetchAudioMeta(path) {
    const key = "aud:" + path;
    if (this.meta.has(key) || this.pending.has(key)) return;
    this.pending.add(key);
    try {
      const res = await api.fetchApi("/dogking-tools/audio_peaks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path, buckets: 40 }),
      });
      const data = await res.json();
      if (data && data.ok) {
        this.meta.set(key, {
          ok: true,
          duration: num(data.duration, 0),
          sampleRate: num(data.sampleRate, 0),
          peaks: Array.isArray(data.peaks) ? data.peaks : [],
        });
      } else {
        this.meta.set(key, { error: (data && data.error) || t("读取失败", "Read failed") });
      }
    } catch (err) {
      this.meta.set(key, { error: String(err?.message || err) });
    } finally {
      this.pending.delete(key);
    }
    this.renderAudios();
  }

  /* ---------------- 参考视频渲染 ---------------- */

  renderVideo() {
    const tile = this.ui.vidTile;
    const slot = this.cfg.video;
    const has = !!slot.path;
    const on = !!slot.on;

    if (!slot.path) this.clearVideoElement();
    if (slot.path && !on) {
      try { tile.video.pause(); } catch (err) { /* 忽略 */ }
    }
    tile.root.classList.toggle("off", has && !on);
    tile.root.classList.toggle("has", has);
    tile.sw.disabled = !has;
    tile.sw.classList.toggle("on", has && on);
    tile.sw.setAttribute("aria-checked", has && on ? "true" : "false");
    tile.sw.title = !has
      ? t("先选视频再启用", "Pick a video first")
      : (on ? t("已启用（点击停用 → 输出 None）", "Enabled (click to disable → output None)") : t("已停用（点击启用）", "Disabled (click to enable)"));

    if (slot.path) {
      tile.name.textContent = baseName(slot.path);
      tile.name.title = slot.path;
      const info = this.meta.get("vid:" + slot.path);
      if (info && info.ok) {
        const sw = num(info.srcW, info.w);
        const sh = num(info.srcH, info.h);
        const fps = num(info.srcFps, info.fps);
        const dur = num(info.srcDur, info.duration);
        tile.dims.textContent = t(`${sw}×${sh} · ${fps ? Number(fps.toFixed(2)) + "fps" : "?"} · ${dur.toFixed(1)}s · ${info.hasAudio ? "含音轨" : "无音轨"}`, `${sw}×${sh} · ${fps ? Number(fps.toFixed(2)) + "fps" : "?"} · ${dur.toFixed(1)}s · ${info.hasAudio ? "with audio" : "no audio"}`);
        tile.dims.title = t(`源视频 ${sw}×${sh} @ ${fps} fps，${dur.toFixed(2)} 秒`, `Source ${sw}×${sh} @ ${fps} fps, ${dur.toFixed(2)}s`);
        const [cw, ch] = refVideoDecodeSize(sw, sh);
        const frames = refVideoFrames(dur);
        tile.ref.textContent = t(`→ 解码 ${cw}×${ch} · ${frames} 帧 @24fps`, `→ decode ${cw}×${ch} · ${frames} frames @24fps`);
        tile.ref.title = t("参考视频按 24fps 取帧并抬到 17k+5，像素取 MiniMax H3 内部 adapt_canvas 后的尺寸", "Reference video sampled at 24fps and raised to 17k+5; pixels use MiniMax H3 internal adapt_canvas size");
        // 预览代理（后端 video_info 时已经转好并缓存，这里直接播）
        if (this.videoFailed === slot.path) {
          tile.root.classList.add("img-broken");
          tile.root.classList.remove("playing");
        } else {
          tile.root.classList.remove("img-broken");
          const src = apiURL(`/dogking-tools/video_file?proxy=1&path=${encodeURIComponent(slot.path)}`);
          if (tile.video.getAttribute("src") !== src) {
            tile.video.src = src;
            tile.video.load?.();
            tile.root.classList.remove("playing");
          }
        }
      } else if (info && info.error) {
        tile.dims.textContent = t("视频解析失败", "Video parse failed");
        tile.dims.title = info.error;
        tile.ref.textContent = "";
        this.clearVideoElement();
      } else {
        tile.dims.textContent = t("解析视频中…", "Parsing video…");
        tile.dims.title = "";
        tile.ref.textContent = "";
        this.clearVideoElement();
        this.fetchVideoMeta(slot.path);
      }
    } else {
      tile.root.classList.remove("img-broken");
      this.clearVideoElement();
      tile.name.textContent = t("未选择", "Not selected");
      tile.name.title = "";
      tile.dims.textContent = t("点击选视频 · 按 24fps 解码", "Click to pick video · decoded at 24fps");
      tile.dims.title = "";
      tile.ref.textContent = "";
    }
    this.updateVideoControls();
  }

  clearVideoElement() {
    const tile = this.ui.vidTile;
    const v = tile?.video;
    if (!v) return;
    try { v.pause(); } catch (err) { /* 忽略 */ }
    if (v.getAttribute("src")) {
      v.removeAttribute("src");
      try { v.load?.(); } catch (err) { /* 忽略 */ }
    }
    tile.root.classList.remove("playing");
    if (tile.progFill) tile.progFill.style.width = "0%";
    if (tile.time) tile.time.textContent = "";
    if (tile.play) tile.play.innerHTML = ICON.play;
  }

  async fetchVideoMeta(path) {
    const key = "vid:" + path;
    if (this.meta.has(key) || this.pending.has(key)) return;
    this.pending.add(key);
    try {
      const res = await api.fetchApi("/dogking-tools/video_info", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path }),
      });
      const data = await res.json();
      if (data && data.ok) {
        this.meta.set(key, {
          ok: true,
          w: num(data.width, 0), h: num(data.height, 0), fps: num(data.fps, 0),
          duration: num(data.duration, 0), hasAudio: !!data.has_audio,
          srcW: num(data.source_width, data.width), srcH: num(data.source_height, data.height),
          srcFps: num(data.source_fps, data.fps), srcDur: num(data.source_duration, data.duration),
        });
      } else {
        this.meta.set(key, { error: (data && data.error) || t("读取失败", "Read failed") });
      }
    } catch (err) {
      this.meta.set(key, { error: String(err?.message || err) });
    } finally {
      this.pending.delete(key);
    }
    this.renderVideo();
    this.renderContinue();
  }

  /* ---------------- 续接视频渲染 / 试看 / 交互 ---------------- */

  renderContinue() {
    const tile = this.ui.contTile;
    if (!tile) return;
    const c = this.cfg.continuation;
    const frames = normalizeContinueFrames(c.frames);
    const has = !!c.path;
    const on = !!c.on;
    const will = has && on;

    // 头部三档帧数胶囊
    for (const b of this.ui.contFrameBtns) {
      const active = Number(b.dataset.n) === frames;
      b.classList.toggle("active", active);
      b.setAttribute("aria-pressed", active ? "true" : "false");
    }

    // 续接开关
    const swBtn = this.ui.contSwBtn;
    swBtn.disabled = !has;
    swBtn.classList.toggle("on", will);
    swBtn.setAttribute("aria-checked", will ? "true" : "false");
    this.ui.contSwSw.classList.toggle("on", will);
    this.ui.contSwTxt.textContent = will ? t("续接 · 开", "Continuation · on") : (has ? t("续接 · 关", "Continuation · off") : t("续接", "Continuation"));
    swBtn.title = !has
      ? t("先选续接视频再打开续接开关", "Pick a continuation video before enabling continuation")
      : (will ? t(`续接已开：取末尾 ${frames} 帧输出（点击关闭）`, `Continuation on: output last ${frames} frames (click to disable)`) : t("续接已关：续接帧输出 None、续接帧数 0（点击打开）", "Continuation off: frames output None, count 0 (click to enable)"));

    if (!has) {
      this.contFailed = "";
      try { tile.video.pause(); } catch (err) { /* 忽略 */ }
      if (tile.video.getAttribute("src")) {
        tile.video.removeAttribute("src");
        try { tile.video.load?.(); } catch (err) { /* 忽略 */ }
      }
      tile.root.classList.remove("playing");
    } else if (!on) {
      try { tile.video.pause(); } catch (err) { /* 忽略 */ }
      tile.root.classList.remove("playing");
    }
    tile.root.classList.toggle("has", has);
    tile.root.classList.toggle("off", has && !on);
    this.ui.contSec.classList.toggle("off", has && !on);

    if (has) {
      tile.name.textContent = baseName(c.path);
      tile.name.title = c.path;
      if (this.contFailed === c.path) {
        tile.meta.textContent = t("文件无法播放 · 点击可重试 / 更换", "File cannot play · click to retry / replace");
        tile.meta.title = c.path;
        tile.ref.textContent = "";
      } else {
        const info = this.meta.get("vid:" + c.path);
        if (info && info.ok) {
          const sw = num(info.srcW, info.w);
          const sh = num(info.srcH, info.h);
          const fps = num(info.srcFps, info.fps);
          const dur = num(info.srcDur, info.duration);
          tile.meta.textContent = t(`${sw}×${sh} · ${fps ? Number(fps.toFixed(2)) + "fps" : "?"} · ${dur.toFixed(1)}s · 末尾取 ${frames} 帧`, `${sw}×${sh} · ${fps ? Number(fps.toFixed(2)) + "fps" : "?"} · ${dur.toFixed(1)}s · last ${frames} frames`);
          tile.meta.title = t(`源视频 ${sw}×${sh} @ ${fps} fps，${dur.toFixed(2)} 秒；取末尾 ${frames} 帧`, `Source ${sw}×${sh} @ ${fps} fps, ${dur.toFixed(2)}s; take last ${frames} frames`);
          const [cw, ch] = refVideoDecodeSize(sw, sh);
          tile.ref.textContent = t(`→ 解码末 ${frames} 帧 ${cw}×${ch}（${fmtDuration(frames / FPS)} @24fps）→ 续接帧`, `→ decode last ${frames} frames ${cw}×${ch} (${fmtDuration(frames / FPS)} @24fps) → continuation frames`);
          tile.ref.title = t(`续接视频末尾 ${frames} 帧，按 24fps 解码成 ${cw}×${ch} 的 IMAGE 批次，接 MiniMaxH3AddGuide.image`, `Last ${frames} frames of continuation video, decoded at 24fps to ${cw}×${ch} IMAGE batch into MiniMaxH3AddGuide.image`);
          const src = apiURL(`/dogking-tools/video_file?proxy=1&path=${encodeURIComponent(c.path)}`);
          if (tile.video.getAttribute("src") !== src) {
            tile.video.src = src;
            tile.video.load?.();
            tile.root.classList.remove("playing");
          }
        } else if (info && info.error) {
          tile.meta.textContent = t("视频解析失败", "Video parse failed");
          tile.meta.title = info.error;
          tile.ref.textContent = "";
        } else {
          tile.meta.textContent = t("解析视频中…", "Parsing video…");
          tile.meta.title = "";
          tile.ref.textContent = "";
          this.fetchVideoMeta(c.path);
        }
      }
    } else {
      tile.name.textContent = t("点击选择续接视频", "Click to select continuation video");
      tile.name.title = "";
      tile.meta.textContent = t("取视频末尾 5 / 22 / 39 帧 → 续接帧（IMAGE）", "Take last 5 / 22 / 39 frames → continuation frames (IMAGE)");
      tile.meta.title = "";
      tile.ref.textContent = "";
      tile.ref.title = "";
    }
    this.updateContinueControls();
  }

  updateContinueControls() {
    const tile = this.ui.contTile;
    if (!tile) return;
    const c = this.cfg.continuation;
    const has = !!c.path && this.contFailed !== c.path;
    const v = tile.video;
    const playing = has && !v.paused && !v.ended;
    tile.root.classList.toggle("playing", playing);
    const icon = playing ? ICON.pause : (v.ended ? ICON.replay : ICON.play);
    if (tile.play.innerHTML !== icon) tile.play.innerHTML = icon;
  }

  toggleContinuePlay() {
    const c = this.cfg.continuation;
    if (!c.path) {
      this.pickContinue();
      return;
    }
    if (this.contFailed === c.path) {
      this.contFailed = "";
      this.renderContinue();
      return;
    }
    const v = this.ui.contTile.video;
    if (v.paused || v.ended) {
      if (this.playingAudio >= 0) this.stopAudio();
      try { this.ui.vidTile?.video?.pause(); } catch (err) { /* 忽略 */ }
      if (v.ended) {
        try { v.currentTime = 0; } catch (err) { /* 忽略 */ }
      }
      v.muted = false;
      try {
        const p = v.play();
        p?.catch?.((err) => {
          if (err && err.name === "AbortError") return;
          this.flash(t(`续接视频试看失败：${err?.message || err}`, `Continuation video playback failed: ${err?.message || err}`), "err");
          this.updateContinueControls();
        });
        this.flash(t("续接视频：试看中（再点画面暂停）", "Continuation video: playing (click again to pause)"));
      } catch (err) {
        this.flash(t(`续接视频试看失败：${err?.message || err}`, `Continuation video playback failed: ${err?.message || err}`), "err");
      }
    } else {
      try { v.pause(); } catch (err) { /* 忽略 */ }
      this.flash(t("续接视频：已暂停", "Continuation video: paused"));
    }
    this.updateContinueControls();
  }

  setContinueFrames(n) {
    const frames = normalizeContinueFrames(n);
    if (this.cfg.continuation.frames === frames) return;
    this.cfg.continuation.frames = frames;
    this.commitConfig();
    this.renderContinue();
    this.flash(t(`续接帧数：${frames} 帧（取续接视频末尾 ${frames} 帧）`, `Continuation frames: ${frames} (last ${frames} of the continuation video)`));
  }

  toggleContinue() {
    const c = this.cfg.continuation;
    if (!c.path) {
      this.pickContinue();
      return;
    }
    c.on = !c.on;
    if (!c.on) {
      try { this.ui.contTile?.video?.pause(); } catch (err) { /* 忽略 */ }
    }
    this.commitConfig();
    this.renderContinue();
    this.updateCounts();
    this.flash(c.on
      ? t(`续接视频：续接开关已开（末尾 ${normalizeContinueFrames(c.frames)} 帧）`, `Continuation video: continuation on (last ${normalizeContinueFrames(c.frames)} frames)`)
      : t("续接视频：续接开关已关（续接帧输出 None、续接帧数 0）", "Continuation video: continuation off (frames output None, count 0)"));
  }

  async pickContinue() {
    if (this.busy.continue) return;
    this.busy.continue = true;
    try {
      const picked = await pickUploadOrFallback(api, {
        kind: "video",
        accept: VIDEO_ACCEPT,
        extensions: VIDEO_EXTENSIONS,
        multiple: false,
        onProgress: (i, total, file) => this.flash(
          t(`上传中 ${i}/${total}：${file.name}`, `Uploading ${i}/${total}: ${file.name}`), "", true),
      }, () => legacyPick(api, "/dogking-tools/select_video"));
      const path = String(picked?.[0]?.path || "");
      if (!path) return;
      try { this.ui.contTile?.video?.pause(); } catch (err) { /* 忽略 */ }
      this.cfg.continuation = {
        path,
        on: true,
        frames: normalizeContinueFrames(this.cfg.continuation.frames),
      };
      this.contFailed = "";
      this.ui.contTile.root.classList.remove("playing");
      this.commitConfig();
      this.renderContinue();
      this.updateCounts();
      this.flash(t(`续接视频：${baseName(path)}（已启用 · 续接开关开 · 末尾 ${this.cfg.continuation.frames} 帧）`, `Continuation video: ${baseName(path)} (enabled · continuation on · last ${this.cfg.continuation.frames} frames)`));
    } catch (err) {
      this.flash(t(`选续接视频失败：${err?.message || err}`, `Continuation video pick failed: ${err?.message || err}`), "err");
    } finally {
      this.busy.continue = false;
    }
  }

  clearContinue() {
    const c = this.cfg.continuation;
    if (!c.path) return;
    try { this.ui.contTile?.video?.pause(); } catch (err) { /* 忽略 */ }
    c.path = "";
    c.on = false;
    this.contFailed = "";
    this.commitConfig();
    this.renderContinue();
    this.updateCounts();
    this.flash(t("续接视频：已移除", "Continuation video: removed"));
  }

  /* ---------------- 开关 / 清除 ---------------- */

  toggleImage(i) {
    const slot = this.cfg.images[i];
    if (!slot.path) {
      this.pickImage(i);
      return;
    }
    slot.on = !slot.on;
    this.commitConfig();
    this.renderImages();
    this.updateCounts();
    this.flash(`${this.idxLabel("image", i)}${t("：", ": ")}${slot.on ? t("已启用", "Enabled") : t("已停用（输出 None）", "Disabled (outputs None)")}`);
  }

  toggleAudio(i) {
    const slot = this.cfg.audios[i];
    if (!slot.path) {
      this.pickAudio(i);
      return;
    }
    slot.on = !slot.on;
    if (!slot.on && this.playingAudio === i) this.stopAudio();
    this.commitConfig();
    this.renderAudios();
    this.updateCounts();
    this.flash(`${this.idxLabel("audio", i)}${t("：", ": ")}${slot.on ? t("已启用", "Enabled") : t("已停用（输出 None）", "Disabled (outputs None)")}`);
  }

  toggleVideo() {
    const slot = this.cfg.video;
    if (!slot.path) {
      this.pickVideo();
      return;
    }
    slot.on = !slot.on;
    this.commitConfig();
    this.renderVideo();
    this.updateCounts();
    this.flash(`${t("参考视频", "Reference video")}${t("：", ": ")}${slot.on ? t("已启用", "Enabled") : t("已停用（输出 None）", "Disabled (outputs None)")}`);
  }

  clearImage(i) {
    const slot = this.cfg.images[i];
    if (!slot.path) return;
    slot.path = "";
    slot.on = false;
    this.commitConfig();
    this.renderImages();
    this.updateCounts();
    this.flash(`${this.idxLabel("image", i)}${t("：", ": ")}${t("已移除", "removed")}`);
  }

  clearAudio(i) {
    const slot = this.cfg.audios[i];
    if (!slot.path) return;
    if (this.playingAudio === i) this.stopAudio();
    slot.path = "";
    slot.on = false;
    this.commitConfig();
    this.renderAudios();
    this.updateCounts();
    this.flash(`${this.idxLabel("audio", i)}${t("：", ": ")}${t("已移除", "removed")}`);
  }

  clearVideo() {
    const slot = this.cfg.video;
    if (!slot.path) return;
    slot.path = "";
    slot.on = false;
    this.videoFailed = "";
    this.commitConfig();
    this.renderVideo();
    this.updateCounts();
    this.flash(t("参考视频：已移除", "Reference video: removed"));
  }

  /* ---------------- 选文件 ---------------- */

  async pickImage(startIdx) {
    if (this.busy.image) return;
    this.busy.image = true;
    try {
      const max = MAX_IMAGES - startIdx;
      const paths = await pickImagePaths(api, {
        max,
        onProgress: (i, total, file) => this.flash(
          t(`上传中 ${i}/${total}：${file.name}`, `Uploading ${i}/${total}: ${file.name}`), "", true),
      });
      if (!paths.length) return;
      paths.forEach((p, k) => {
        const idx = startIdx + k;
        if (idx >= MAX_IMAGES) return;
        this.cfg.images[idx] = { path: String(p), on: true };
      });
      this.commitConfig();
      this.renderImages();
      this.updateCounts();
      this.flash(paths.length > 1
        ? t(`已选 ${paths.length} 张 → 填入 参考图 ${startIdx + 1}~${Math.min(MAX_IMAGES, startIdx + paths.length)}`, `${paths.length} selected → fill Ref image ${startIdx + 1}~${Math.min(MAX_IMAGES, startIdx + paths.length)}`)
        : t(`${this.idxLabel("image", startIdx)}：${baseName(paths[0])}（已启用）`, `${this.idxLabel("image", startIdx)}: ${baseName(paths[0])} (enabled)`));
    } catch (err) {
      this.flash(t(`选图失败：${err?.message || err}`, `Image pick failed: ${err?.message || err}`), "err");
    } finally {
      this.busy.image = false;
    }
  }

  async pickAudio(i) {
    if (this.busy.audio) return;
    this.busy.audio = true;
    try {
      const picked = await pickUploadOrFallback(api, {
        kind: "audio",
        accept: AUDIO_ACCEPT,
        extensions: AUDIO_MEDIA_EXTENSIONS,
        multiple: false,
        onProgress: (n, total, file) => this.flash(
          t(`上传中 ${n}/${total}：${file.name}`, `Uploading ${n}/${total}: ${file.name}`), "", true),
      }, () => legacyPick(api, "/dogking-tools/select_audio"));
      const path = String(picked?.[0]?.path || "");
      if (!path) return;
      if (this.playingAudio === i) this.stopAudio();
      this.cfg.audios[i] = { path, on: true };
      this.commitConfig();
      this.renderAudios();
      this.updateCounts();
      this.flash(t(`${this.idxLabel("audio", i)}：${baseName(path)}（已启用）`, `${this.idxLabel("audio", i)}: ${baseName(path)} (enabled)`));
    } catch (err) {
      this.flash(t(`选音频失败：${err?.message || err}`, `Audio pick failed: ${err?.message || err}`), "err");
    } finally {
      this.busy.audio = false;
    }
  }

  async pickVideo() {
    if (this.busy.video) return;
    this.busy.video = true;
    try {
      const picked = await pickUploadOrFallback(api, {
        kind: "video",
        accept: VIDEO_ACCEPT,
        extensions: VIDEO_EXTENSIONS,
        multiple: false,
        onProgress: (n, total, file) => this.flash(
          t(`上传中 ${n}/${total}：${file.name}`, `Uploading ${n}/${total}: ${file.name}`), "", true),
      }, () => legacyPick(api, "/dogking-tools/select_video"));
      const path = String(picked?.[0]?.path || "");
      if (!path) return;
      try { this.ui.vidTile?.video?.pause(); } catch (err) { /* 忽略 */ }
      this.cfg.video = { path, on: true };
      this.videoFailed = "";
      this.ui.vidTile.root.classList.remove("img-broken", "playing");
      this.commitConfig();
      this.renderVideo();
      this.updateCounts();
      this.flash(t(`参考视频：${baseName(path)}（已启用 · 正在解析）`, `Reference video: ${baseName(path)} (enabled · parsing)`));
    } catch (err) {
      this.flash(t(`选视频失败：${err?.message || err}`, `Video pick failed: ${err?.message || err}`), "err");
    } finally {
      this.busy.video = false;
    }
  }

  /* ---------------- 状态行 / 恢复 / 执行反馈 ---------------- */

  flash(text, kind = "", persist = false) {
    text = localizeBackendText(String(text ?? ""));
    if (this.flashTimer) { clearTimeout(this.flashTimer); this.flashTimer = 0; }
    this.ui.flashTxt.textContent = text;
    this.ui.flashTxt.title = text;
    this.ui.flash.className = "hub-flash" + (kind ? " " + kind : "");
    if (!persist) {
      this.flashTimer = setTimeout(() => {
        this.flashTimer = 0;
        if (this.execStatus) this.showExecStatus(this.execStatus);
        else this.flash(t("就绪 · 点槽位选素材，或把图片 / 音频 / 视频拖进来；音频可试听、视频可试看", "Ready · click a slot or drop image / audio / video files; audio can preview, video can play"), "", true);
      }, 2600);
    }
  }

  showExecStatus(status) {
    const text = localizeBackendText(String(status || "").replace(/^\[dogking-tools\]\s*/, ""));
    this.ui.flashTxt.textContent = text;
    this.ui.flashTxt.title = text;
    this.ui.flash.className = "hub-flash ok";
  }

  restore() {
    this.stopAudio();
    try { this.ui.vidTile?.video?.pause(); } catch (err) { /* 忽略 */ }
    try { this.ui.contTile?.video?.pause(); } catch (err) { /* 忽略 */ }
    this.syncParamInputs();
    this.cfg = normalizeCfg(this.getParam("配置数据", ""));
    this.renderImages();
    this.renderAudios();
    this.renderVideo();
    this.renderContinue();
    this.updateComputed();
    if (this.execStatus) this.showExecStatus(this.execStatus);
  }
}

/** 波形小图：把 peaks（0~1）拼成 52×14 的 SVG 竖条 */
function waveSVG(peaks) {
  if (!Array.isArray(peaks) || !peaks.length) return "";
  const w = 52, h = 14, n = 22;
  const step = peaks.length / n;
  let rects = "";
  for (let i = 0; i < n; i += 1) {
    const v = clamp(num(peaks[Math.floor(i * step)], 0), 0.08, 1);
    const bh = Math.max(1.6, v * h);
    const bw = Math.max(1, w / n - 1);
    rects += `<rect x="${(i * w / n).toFixed(1)}" y="${((h - bh) / 2).toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" rx="0.6"/>`;
  }
  return `<svg viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" fill="currentColor" aria-hidden="true">${rects}</svg>`;
}

/* ==================================================================== 注册 */

if (app && api) {
  app.registerExtension({
    name: "dogking.tools.h3RefHub",

    async beforeRegisterNodeDef(nodeType, nodeData) {
      // 输出聚合节点：只负责把「参考包」拆成 25 路输出，套同款深蓝玻璃皮肤
      if (nodeData.name === OUT_NODE_NAME) {
        const onOutCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
          const ret = onOutCreated?.apply(this, arguments);
          try {
            ensureOutputs(this, nodeData);
            skinGlassNode(this, { accent: "#6ea8ff", accent2: "#a78bfa" });
            const w = Math.max(Number(this.size?.[0]) || 0, 280);
            const h = Math.max(Number(this.size?.[1]) || 0, 420);
            this.setSize?.([w, h]);
          } catch (err) { /* 忽略 */ }
          return ret;
        };
        const onOutConfigure = nodeType.prototype.onConfigure;
        nodeType.prototype.onConfigure = function () {
          const r = onOutConfigure?.apply(this, arguments);
          try { ensureOutputs(this, nodeData); } catch (err) { /* 忽略 */ }
          return r;
        };
        return;
      }
      if (nodeData.name !== NODE_NAME) return;
      injectStyles();

      const onNodeCreated = nodeType.prototype.onNodeCreated;
      nodeType.prototype.onNodeCreated = function () {
        const ret = onNodeCreated?.apply(this, arguments);
        const node = this;
        try { ensureOutputs(node, nodeData); } catch (err) { /* 忽略 */ }

        // 旧工作流 8 个 widget 的顺序迁移到新 7 个；新工作流写版本标记后不再重排
        const prevConfigure = node.configure;
        node.configure = function (info) {
          try {
            if (info && Array.isArray(info.widgets_values)
                && info.properties?.dogking_hub_widget_order !== "v2") {
              info.widgets_values = remapLegacyHubValues(node, info.widgets_values);
              info.properties = Object.assign({}, info.properties, { dogking_hub_widget_order: "v2" });
            }
          } catch (err) { /* 搬不动就按 ComfyUI 原逻辑读 */ }
          return prevConfigure?.apply(this, arguments);
        };
        const prevSerialize = node.serialize;
        node.serialize = function () {
          const data = prevSerialize?.apply(this, arguments) || {};
          data.properties = Object.assign({}, data.properties, { dogking_hub_widget_order: "v2" });
          return data;
        };

        // 1) 后端 7 个 widget 全部隐藏，交给面板显示
        for (const name of HIDDEN_WIDGETS) {
          const w = (node.widgets || []).find((x) => x.name === name);
          if (!w) continue;
          w.type = "dogkingHidden";
          if (w.options) w.options.multiline = false;
          w.computeSize = (width) => [width || 0, 0];
          w.computeLayoutSize = () => ({ minHeight: 0, minWidth: 0 });
          w.serializeValue = () => w.value ?? "";
          w.draw = () => {};
        }

        // 2) 挂整块 DOM 面板（高度随节点宽度自适应）
        node.__dkHubPanelH = computePanelHeight(Math.max(Number(node.size?.[0]) || PANEL_WIDTH, PANEL_WIDTH) - 20);
        const mount = document.createElement("div");
        const panelWidget = node.addDOMWidget("全能参考面板", "dkH3RefHub", mount, {
          serialize: false,
          hideOnZoom: false,
          getHeight: () => Number(node.__dkHubPanelH) || PANEL_HEIGHT,
          getValue: () => "",
          setValue: () => {},
        });
        if (panelWidget) panelWidget.serialize = false;

        node.dkHub = new H3RefHubPanel(node, mount);
        node.dkHub.restore();

        // 3) 节点本体和标题栏也套深蓝玻璃皮肤（和面板、另外两个节点统一）
        try {
          skinGlassNode(node, { accent: "#6ea8ff", accent2: "#a78bfa" });
        } catch (err) { /* 忽略 */ }

        // 4) 节点尺寸：别被旧工作流压窄；高度不够时撑到面板完整显示
        setTimeout(() => {
          try {
            const need = node.computeSize();
            const w = Math.max(node.size?.[0] || 0, PANEL_WIDTH);
            const h = Math.max(node.size?.[1] || 0, Number(need?.[1]) || 0);
            node.setSize([w, h]);
          } catch (err) { /* 忽略 */ }
        }, 0);
        return ret;
      };

      const onConfigure = nodeType.prototype.onConfigure;
      nodeType.prototype.onConfigure = function () {
        const r = onConfigure?.apply(this, arguments);
        try { ensureOutputs(this, nodeData); } catch (err) { /* 忽略 */ }
        setTimeout(() => {
          if (this.dkHub) this.dkHub.restore();
          try {
            if (this.dkHub) this.dkHub.lastPanelW = 0;
            const w = Math.max(this.size?.[0] || 0, PANEL_WIDTH);
            this.__dkHubPanelH = computePanelHeight(w - 20);
            if (this.dkHub) this.dkHub.applyResponsiveLayout();
            const need = this.computeSize();
            const h = Math.max(this.size?.[1] || 0, Number(need?.[1]) || 0);
            this.setSize([w, h]);
          } catch (err) { /* 忽略 */ }
        }, 0);
        return r;
      };

      const onExecuted = nodeType.prototype.onExecuted;
      nodeType.prototype.onExecuted = function (message) {
        onExecuted?.apply(this, arguments);
        const status = message?.dk_hub_status?.[0];
        if (this.dkHub && typeof status === "string" && status) {
          this.dkHub.execStatus = status;
          this.dkHub.showExecStatus(status);
        }
      };

      // 横向两区是固定布局：不要把节点拖窄回竖排（最小宽度 = PANEL_WIDTH）
      const prevOnResize = nodeType.prototype.onResize;
      nodeType.prototype.onResize = function (size) {
        const r = prevOnResize?.apply(this, arguments);
        const w = Number(size?.[0] || this.size?.[0] || 0);
        if (this.dkHub && w > 0 && w < PANEL_WIDTH - 0.5) {
          const panelH = Number(this.__dkHubPanelH) || PANEL_HEIGHT;
          const h = Math.max(Number(size?.[1]) || Number(this.size?.[1]) || 0, panelH + NODE_H_PAD);
          this.setSize([PANEL_WIDTH, h]);
        }
        return r;
      };
    },
  });
}