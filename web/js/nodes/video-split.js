/**
 * 参考视频人物替换 —— 视频分段面板
 *
 * 在这个节点里完成：选视频 → 看画面 → 拖切点 → 每段写提示词/换参考图。
 * 分段表写到隐藏 widget `分段数据`；6 张全局参考图写到 `参考图数据`。
 *
 * 关键约束和「数字人音频分段」一致：
 * 1. DOM 事件 stopPropagation，避免拖切点时把整个节点拖走。
 * 2. 拖动过程中不写 widget，pointerup / blur 才落盘。
 * 3. 画布尺寸跟容器走。
 */

import { skinGlassNode } from "../lib/glass-node.js";
import { t, localizeBackendText } from "../lib/i18n.js";
import {
  pickBrowserFiles, filterBrowserFiles, sortBrowserFiles, uploadToInput,
  pickUploadOrFallback, legacyPick, pickImagePaths,
  canFallbackToServerDialog, uploadRouteMissingMessage,
  hasFileTransfer, filesFromDataTransfer,
  VIDEO_ACCEPT, VIDEO_EXTENSIONS, PROMPT_ACCEPT, PROMPT_EXTENSIONS, IMAGE_EXTENSIONS,
} from "../lib/browser-files.js";

const comfyAPI = window.comfyAPI || {};
const app = comfyAPI.app?.app;
const api = comfyAPI.api?.api;

const NODE_NAME = "DogkingVideoSplit";
const FPS = 24;
const PANEL_HEIGHT = 760;
const MIN_GAP = 0.06;
const SEG_MIN = 0.5;
const HIT_PX = 9;
const MAX_REFS = 6;
const REF_SHORT_DEFAULT = 960;
const MAX_CLIPS = 240;
// 提示词框：空着保持两行，有内容按内容长高，到上限才在框里滚动
const PROMPT_MIN_H = 34;
const PROMPT_MAX_H = 200;
const GLOBAL_MAX_H = 120;
// 旧工作流的 widgets_values 按位置存，改 widget 顺序必须做一次重排，否则整排值串位。
// v3 = 分辨率改用与数字人节点一致的「比例 + 放大倍率 + 二采MP挡位」快速选择器。
const WIDGET_ORDER_V3 = [
  "视频路径", "输出模式", "自动连续", "当前段", "续接开关", "续接帧数",
  "比例", "放大倍率", "二采MP挡位", "分段数据", "参考图数据", "全局提示词",
  "分段视频数据", "参考短边", "参考视频像素",
];
const WIDGET_ORDER_V2 = [
  "视频路径", "输出模式", "自动连续", "当前段", "续接开关", "续接帧数",
  "画面比例", "一采像素", "分段数据", "参考图数据", "全局提示词",
  "二采像素", "分段视频数据", "参考短边", "参考视频像素",
];
const WIDGET_ORDER_V1 = [
  "视频路径", "输出模式", "当前段", "续接开关", "续接帧数", "一采像素",
  "分段数据", "参考图数据", "全局提示词", "画面比例", "二采像素",
  "分段视频数据", "自动连续", "参考短边", "参考视频像素",
];

const DEFAULT_RATIO = "16:9";
const DEFAULT_SCALE = "2×";
const DEFAULT_TIER = "2.359M · 2048×1152";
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

function findWidget(node, name) {
  return (node?.widgets || []).find((w) => w && w.name === name) || null;
}

function setComboOptions(node, widget, values, preferred) {
  if (!widget || !Array.isArray(values) || !values.length) return;
  widget.options = widget.options || {};
  widget.options.values = values.slice();
  const old = widget.value;
  if (values.includes(preferred)) widget.value = preferred;
  else if (values.includes(old)) widget.value = old;
  else widget.value = values[0];
  node.setDirtyCanvas?.(true, true);
}

function syncResolutionTierOptions(node, preferred) {
  const ratioW = findWidget(node, "比例");
  const scaleW = findWidget(node, "放大倍率");
  const tierW = findWidget(node, "二采MP挡位");
  if (!ratioW || !tierW || !RES_PRESET_DATA) return;
  const ratio = String(ratioW.value || DEFAULT_RATIO);
  const scale = String(scaleW?.value || DEFAULT_SCALE);
  const scaleTable = RES_PRESET_DATA.by_scale?.[scale] || {};
  const labels = scaleTable[ratio] || [];
  if (!labels.length) return;
  setComboOptions(node, tierW, labels, preferred);
}

function legacyWidgetOrder(count) {
  if (count >= 15) return WIDGET_ORDER_V1;
  if (count >= 10) return WIDGET_ORDER_V1.slice(0, count);  // 10/11 = 旧版前 N 个（没有自动连续/参考短边）
  return null;  // 更老的 9-widget 版本由 migrateLegacyWidgets 单独处理
}

/** 把旧顺序的 widgets_values 按名字搬到新顺序；缺的 widget 用当前默认值。 */
function remapLegacyWidgetValues(node, values, source) {
  const order = source || legacyWidgetOrder(values.length);
  if (!order) return values;
  const pick = (name) => {
    const idx = order.indexOf(name);
    return idx >= 0 && idx < values.length ? values[idx] : undefined;
  };
  const oldRatio = pick("画面比例") ?? pick("比例");
  const ratioNames = RES_PRESET_DATA?.ratios || ["1:1", "2:3", "3:2", "3:4", "4:3", "9:16", "16:9", "21:9"];
  const ratio = ratioNames.includes(String(oldRatio)) ? String(oldRatio) : DEFAULT_RATIO;
  const defaultOf = (name, fallback = "") => {
    const w = findWidget(node, name);
    return w ? w.value : fallback;
  };
  return WIDGET_ORDER_V3.map((name) => {
    if (name === "比例") return ratio;
    if (name === "放大倍率") return pick("放大倍率") ?? DEFAULT_SCALE;
    if (name === "二采MP挡位") return pick("二采MP挡位") ?? defaultOf(name, DEFAULT_TIER);
    const old = pick(name);
    if (old !== undefined) return old;
    if (name === "分段数据" || name === "参考图数据" || name === "全局提示词" || name === "分段视频数据") {
      return defaultOf(name, "");
    }
    return defaultOf(name, "");
  });
}
// 后端 video_split.py 里的 EVENT_VIDEO_NEXT，必须一字不差
const EVENT_VIDEO_NEXT = "dogking-tools.video.next";
const LIVE_PANELS = new Set();

/* ==================================================================== 样式 */

function injectStyles() {
  if (document.getElementById("dk-vs-style")) return;
  const style = document.createElement("style");
  style.id = "dk-vs-style";
  style.textContent = `
.dk-vs, .dk-vs * { box-sizing: border-box; }
.dk-vs {
  --vs-line: rgba(148, 170, 220, 0.15);
  --vs-line2: rgba(148, 170, 220, 0.3);
  --vs-txt: #e7edf9;
  --vs-dim: #94a3c0;
  --vs-faint: #64738f;
  --vs-accent: #6ea8ff;
  --vs-amber: #f0b45c;
  --vs-mint: #3ddc97;
  --vs-mono: ui-monospace, "Cascadia Mono", "JetBrains Mono", Consolas, monospace;
  position: relative;
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px 8px;
  overflow: hidden;
  border: 1px solid rgba(110, 150, 230, 0.22);
  border-radius: 12px;
  background:
    radial-gradient(130% 70% at 0% 0%, rgba(80, 120, 255, 0.14), transparent 55%),
    radial-gradient(120% 60% at 100% 0%, rgba(160, 110, 255, 0.12), transparent 55%),
    linear-gradient(180deg, #141a27 0%, #0e121b 100%);
  color: var(--vs-txt);
  font: 12px/1.35 "Inter", "HarmonyOS Sans SC", "PingFang SC", "Microsoft YaHei UI", system-ui, sans-serif;
  user-select: none;
  -webkit-font-smoothing: antialiased;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.06), 0 10px 30px -18px rgba(0, 0, 0, 0.8);
}
.dk-vs::before {
  content: "";
  position: absolute;
  left: 14px;
  right: 14px;
  top: 0;
  height: 1px;
  pointer-events: none;
  background: linear-gradient(90deg, transparent, rgba(110, 168, 255, 0.8), rgba(167, 139, 250, 0.8), transparent);
}
.dk-vs.dk-dragging {
  border-color: rgba(110, 168, 255, 0.72);
  box-shadow: inset 0 0 0 1px rgba(110, 168, 255, 0.28), 0 10px 30px -18px rgba(0, 0, 0, 0.8);
}
.dk-vs.dk-dragging::after {
  content: attr(data-drop-hint);
  position: absolute; left: 50%; top: 8px; transform: translateX(-50%);
  z-index: 40; pointer-events: none;
  max-width: 86%; padding: 4px 12px; border-radius: 999px;
  border: 1px solid rgba(110, 168, 255, 0.68);
  background: rgba(13, 20, 35, 0.94);
  color: #eaf2ff; font-size: 10.5px; font-weight: 600; line-height: 1.5;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.45), 0 0 16px rgba(110, 168, 255, 0.22);
}
.dk-vs button {
  appearance: none;
  -webkit-appearance: none;
  flex: 0 0 auto;
  white-space: nowrap;
  height: 24px;
  padding: 0 10px;
  border: 1px solid rgba(255, 255, 255, 0.1);
  border-radius: 7px;
  background: rgba(255, 255, 255, 0.035);
  color: #c3d0e8;
  font-family: inherit;
  font-size: 11px;
  font-weight: 500;
  line-height: 22px;
  cursor: pointer;
  transition: background 0.15s, border-color 0.15s, color 0.15s, box-shadow 0.15s;
}
.dk-vs button:hover {
  background: rgba(255, 255, 255, 0.085);
  border-color: rgba(148, 170, 220, 0.32);
  color: #eef4ff;
}
.dk-vs button:active {
  background: rgba(110, 168, 255, 0.22);
  border-color: rgba(110, 168, 255, 0.5);
}
.dk-vs button:disabled { opacity: 0.4; cursor: default; }
.dk-vs input, .dk-vs textarea {
  background: #0a0e16;
  color: #dce7fb;
  border: 1px solid rgba(148, 170, 220, 0.2);
  border-radius: 7px;
  font-family: inherit;
  outline: none;
  transition: border-color 0.15s, box-shadow 0.15s;
}
.dk-vs input:focus, .dk-vs textarea:focus {
  border-color: rgba(110, 168, 255, 0.7);
  box-shadow: 0 0 0 2px rgba(110, 168, 255, 0.16);
}
.dk-vs input[type="number"] { appearance: textfield; -webkit-appearance: textfield; }
.dk-vs input[type="number"]::-webkit-outer-spin-button,
.dk-vs input[type="number"]::-webkit-inner-spin-button { -webkit-appearance: none; margin: 0; }
.dk-vs textarea { resize: vertical; line-height: 1.5; overflow-y: auto; user-select: text; }
.dk-vs textarea::-webkit-scrollbar { width: 8px; }
.dk-vs textarea::-webkit-scrollbar-thumb {
  background: rgba(148, 170, 220, 0.25);
  border-radius: 4px;
  border: 2px solid #0a0e16;
}
/* 全局提示词卡片 */
.dk-vs-global {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 5px;
  padding: 8px 10px 9px;
  border-radius: 11px;
  border: 1px solid var(--vs-line);
  background: linear-gradient(180deg, rgba(255, 255, 255, 0.05), rgba(255, 255, 255, 0.018));
}
.dk-vs-global-lbl {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: #dbe4f6;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.03em;
}
.dk-vs-global-lbl::before {
  content: "";
  width: 8px;
  height: 8px;
  flex: 0 0 auto;
  border-radius: 3px;
  background: linear-gradient(135deg, #f0b45c, #ff86a8);
}
.dk-vs .dk-vs-global-input {
  flex: 0 0 auto;
  width: 100%;
  min-height: 42px;
  padding: 6px 9px;
  border-radius: 9px;
  color: #dce7fb;
  font: 12px/1.5 var(--vs-mono);
}
.dk-vs .dk-vs-global-input::placeholder { color: #4d5b75; }
.dk-vs-refhead { display: flex; align-items: center; gap: 8px; color: var(--vs-dim); }
.dk-vs-refhead input { width: 68px; height: 24px; padding: 0 6px; font: 600 11.5px var(--vs-mono); text-align: center; }
.dk-vs-refs { display: flex; gap: 6px; flex-wrap: wrap; min-height: 62px; }
.dk-vs-slot {
  width: 58px;
  height: 58px;
  flex: 0 0 auto;
  border: 1px dashed rgba(148, 170, 220, 0.3);
  border-radius: 9px;
  background: #0b0f18;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 1px;
  cursor: pointer;
  overflow: hidden;
  position: relative;
  color: #7f95bb;
  transition: border-color 0.15s, background 0.15s, box-shadow 0.15s;
}
.dk-vs-slot:hover {
  border-color: rgba(110, 168, 255, 0.6);
  background: rgba(110, 168, 255, 0.08);
  box-shadow: 0 6px 16px -10px rgba(110, 168, 255, 0.55);
}
.dk-vs-slot-plus { font: 300 18px/1 var(--vs-mono); color: #7f95bb; pointer-events: none; }
.dk-vs-slot-tag { font: 500 9px/1.2 var(--vs-mono); letter-spacing: 0.03em; color: #61738f; pointer-events: none; }
.dk-vs-slot:hover .dk-vs-slot-plus { color: #cfe2ff; }
.dk-vs-slot img { width: 100%; height: 100%; object-fit: cover; display: block; }
.dk-vs-slot .dk-vs-slot-x {
  position: absolute;
  top: 3px;
  right: 3px;
  width: 16px;
  height: 16px;
  min-width: 0;
  padding: 0;
  border: 1px solid rgba(255, 255, 255, 0.12);
  border-radius: 5px;
  background: rgba(6, 9, 15, 0.78);
  color: #ff9cad;
  font: 600 11px/14px var(--vs-mono);
  text-align: center;
  cursor: pointer;
}
.dk-vs-slot .dk-vs-slot-x:hover {
  background: rgba(255, 90, 110, 0.3);
  border-color: rgba(255, 90, 110, 0.45);
  color: #fff;
}
.dk-vs-slot.dragging { opacity: 0.35; cursor: grabbing; }
.dk-vs-slot.drag-over {
  border-color: #6ea8ff;
  box-shadow: 0 0 0 2px rgba(110, 168, 255, 0.4), 0 6px 16px -10px rgba(110, 168, 255, 0.55);
}
/* 文件 / 播放栏 */
.dk-vs-bar {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  row-gap: 5px;
  padding: 6px 8px;
  border-radius: 10px;
  border: 1px solid var(--vs-line);
  background: linear-gradient(180deg, rgba(255, 255, 255, 0.045), rgba(255, 255, 255, 0.015));
}
.dk-vs-bar button:first-child {
  color: #f4f8ff;
  font-weight: 600;
  border-color: rgba(110, 168, 255, 0.55);
  background: linear-gradient(135deg, rgba(110, 168, 255, 0.32), rgba(167, 139, 250, 0.22));
  box-shadow: 0 4px 14px -8px rgba(110, 168, 255, 0.7);
}
.dk-vs-bar button:first-child:hover {
  border-color: rgba(140, 188, 255, 0.8);
  background: linear-gradient(135deg, rgba(110, 168, 255, 0.44), rgba(167, 139, 250, 0.32));
}
.dk-vs-bar button:last-of-type {
  min-width: 34px;
  color: #ffd9a3;
  border-color: rgba(240, 180, 92, 0.38);
  background: rgba(240, 180, 92, 0.1);
  line-height: 20px;
}
.dk-vs-bar button:last-of-type:hover {
  color: #fff1d8;
  border-color: rgba(240, 180, 92, 0.62);
  background: rgba(240, 180, 92, 0.2);
}
.dk-vs-import {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  row-gap: 4px;
  padding: 0 2px;
}
.dk-vs-import button { height: 22px; padding: 0 8px; line-height: 20px; font-size: 10.5px; border-radius: 6px; }
.dk-vs-import button.on {
  border-color: rgba(110, 168, 255, 0.55);
  background: rgba(110, 168, 255, 0.16);
  color: #dbe7ff;
}
.dk-vs-file {
  flex: 1;
  min-width: 80px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: #7f93b0;
  font: 500 10.5px var(--vs-mono);
}
.dk-vs-name {
  flex: 1;
  min-width: 80px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: #b7c9e8;
  font-size: 11.5px;
}
.dk-vs-time {
  color: #8fa3c2;
  font: 500 10.5px var(--vs-mono);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
/* 预览 + 播放条 + 时间轴 */
.dk-vs-video {
  background: #06080d;
  border: 1px solid rgba(148, 170, 220, 0.16);
  border-radius: 10px;
  overflow: hidden;
  flex: 0 0 auto;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.04);
}
.dk-vs-video video {
  width: 100%;
  height: 176px;
  object-fit: contain;
  display: block;
  pointer-events: auto;
  cursor: pointer;
  background: #06080d;
}
.dk-vs-scrub {
  display: flex;
  align-items: center;
  flex: 0 0 auto;
  padding: 0 2px;
}
.dk-vs-scrub input[type="range"] {
  flex: 1;
  min-width: 0;
  height: 16px;
  margin: 0;
  padding: 0;
  -webkit-appearance: none;
  appearance: none;
  cursor: pointer;
  background: transparent;
  border: 0;
  pointer-events: auto;
}
.dk-vs-scrub input[type="range"]:focus { box-shadow: none; }
.dk-vs-scrub input[type="range"]::-webkit-slider-runnable-track {
  height: 4px;
  border-radius: 999px;
  background: rgba(148, 170, 220, 0.22);
}
.dk-vs-scrub input[type="range"]::-webkit-slider-thumb {
  -webkit-appearance: none;
  width: 12px;
  height: 12px;
  margin-top: -4px;
  border-radius: 50%;
  background: #eef5ff;
  border: 2px solid #6ea8ff;
  box-shadow: 0 0 8px rgba(110, 168, 255, 0.55);
}
.dk-vs-timeline {
  height: 88px;
  position: relative;
  flex: 0 0 auto;
  border-radius: 10px;
  border: 1px solid rgba(148, 170, 220, 0.18);
  background: #0a0e16;
  overflow: hidden;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.04);
}
.dk-vs-timeline canvas {
  width: 100%;
  height: 100%;
  display: block;
  pointer-events: auto;
}
.dk-vs-range {
  flex: 0 0 auto;
  display: flex;
  justify-content: space-between;
  gap: 10px;
  padding: 0 2px;
  color: #9db0d0;
  font: 500 10.5px var(--vs-mono);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.dk-vs-range span:last-child {
  color: var(--vs-faint);
  font: 500 10px "Inter", "HarmonyOS Sans SC", "PingFang SC", "Microsoft YaHei UI", system-ui, sans-serif;
  overflow: hidden;
  text-overflow: ellipsis;
}
/* 执行状态行 */
.dk-vs-exec {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  row-gap: 5px;
  padding: 6px 8px;
  border-radius: 10px;
  border: 1px solid rgba(240, 180, 92, 0.22);
  background: linear-gradient(180deg, rgba(240, 180, 92, 0.1), rgba(240, 180, 92, 0.03));
  color: #dbe6f9;
}
.dk-vs-exec .dk-vs-info {
  flex: 1 1 280px;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: #f1f6ff;
  font: 600 11.5px/1.35 var(--vs-mono);
  font-variant-numeric: tabular-nums;
}
.dk-vs-dot {
  flex: 0 0 auto;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--vs-mint);
  box-shadow: 0 0 0 3px rgba(61, 220, 151, 0.12), 0 0 8px rgba(61, 220, 151, 0.55);
}
.dk-vs-jump {
  width: 52px;
  height: 22px;
  flex: 0 0 auto;
  padding: 0 4px;
  border-radius: 6px;
  font: 600 11.5px var(--vs-mono);
  text-align: center;
}
.dk-vs-seq {
  height: 22px;
  padding: 0 8px;
  line-height: 20px;
  font-size: 10.5px;
  border-radius: 6px;
  flex: 0 0 auto;
}
.dk-vs-flash {
  flex: 0 0 auto;
  min-height: 16px;
  color: #ffd692;
  font-size: 10.5px;
  line-height: 16px;
  padding: 0 2px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dk-vs-flash:not(:empty) {
  padding: 2px 9px;
  border-radius: 7px;
  background: rgba(240, 180, 92, 0.12);
  border: 1px solid rgba(240, 180, 92, 0.32);
  line-height: 1.45;
}
/* 工具行 */
.dk-vs-tools {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  padding: 0 2px;
}
.dk-vs-tools > span { color: var(--vs-faint); font-size: 10px; }
.dk-vs-tools input {
  width: 60px;
  height: 24px;
  padding: 0 6px;
  font: 600 11.5px var(--vs-mono);
  text-align: center;
}
.dk-vs-tools .dk-vs-mp { width: 54px; }
.dk-vs-tools button:first-child {
  color: #dbe7ff;
  border-color: rgba(110, 168, 255, 0.4);
  background: rgba(110, 168, 255, 0.12);
}
.dk-vs-tools button:first-child:hover {
  background: rgba(110, 168, 255, 0.24);
  border-color: rgba(110, 168, 255, 0.62);
}
.dk-vs-sep { color: var(--vs-faint); }
/* 段清单 */
.dk-vs-list {
  flex: 1 1 auto;
  min-height: 120px;
  overflow-y: auto;
  padding: 2px 4px 2px 0;
}
.dk-vs-list::-webkit-scrollbar { width: 8px; }
.dk-vs-list::-webkit-scrollbar-track { background: transparent; }
.dk-vs-list::-webkit-scrollbar-thumb {
  background: rgba(148, 170, 220, 0.22);
  border-radius: 4px;
  border: 2px solid transparent;
  background-clip: padding-box;
}
.dk-vs-list::-webkit-scrollbar-thumb:hover {
  background: rgba(148, 170, 220, 0.38);
  background-clip: padding-box;
}
.dk-vs-row {
  border: 1px solid rgba(148, 170, 220, 0.13);
  border-radius: 10px;
  margin-bottom: 6px;
  background: linear-gradient(180deg, rgba(255, 255, 255, 0.045), rgba(255, 255, 255, 0.015));
  overflow: hidden;
  transition: border-color 0.15s, background 0.15s, box-shadow 0.15s;
}
.dk-vs-row:hover { border-color: rgba(148, 170, 220, 0.26); }
.dk-vs-row.active {
  border-color: rgba(240, 180, 92, 0.65);
  background: linear-gradient(135deg, rgba(240, 180, 92, 0.16), rgba(255, 134, 168, 0.06));
  box-shadow: 0 0 0 1px rgba(240, 180, 92, 0.16), 0 8px 20px -14px rgba(240, 180, 92, 0.7);
}
.dk-vs-head {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 8px 5px;
  color: #a9bbd8;
}
.dk-vs-head .t {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: #cdd9ee;
  font: 500 11px var(--vs-mono);
  font-variant-numeric: tabular-nums;
}
.dk-vs-row.active .dk-vs-head .t { color: #ffe6bf; }
.dk-vs-head button {
  height: 20px;
  padding: 0 7px;
  line-height: 18px;
  font-size: 10px;
  border-radius: 6px;
}
.dk-vs-head .dk-vs-refbtn.on {
  color: #8ff0c4;
  border-color: rgba(61, 220, 151, 0.42);
  background: rgba(61, 220, 151, 0.12);
}
.dk-vs-head .dk-vs-delbtn { color: #8d9bb5; }
.dk-vs-head .dk-vs-delbtn:hover {
  color: #ff9cad;
  border-color: rgba(255, 90, 110, 0.35);
  background: rgba(255, 90, 110, 0.16);
}
.dk-vs .dk-vs-prompt {
  display: block;
  width: calc(100% - 16px);
  margin: 0 8px 6px;
  min-height: 34px;
  padding: 6px 8px;
  border: 1px solid rgba(148, 170, 220, 0.16);
  border-radius: 8px;
  background: #0a0e16;
  color: #dce7fb;
  font: 11.5px/1.5 var(--vs-mono);
  outline: none;
  user-select: text;
  transition: border-color 0.15s, box-shadow 0.15s;
}
.dk-vs .dk-vs-prompt::placeholder { color: #4d5b75; }
.dk-vs .dk-vs-prompt:focus {
  border-color: rgba(240, 180, 92, 0.6);
  box-shadow: 0 0 0 2px rgba(240, 180, 92, 0.14);
}
.dk-vs-segrefs {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  margin: 0 8px 2px;
  padding: 7px 0 8px;
  border-top: 1px dashed rgba(148, 170, 220, 0.16);
}
.dk-vs-segrefs .dk-vs-slot { width: 46px; height: 46px; border-radius: 8px; }
.dk-vs-empty {
  margin: 2px 0;
  padding: 16px 12px;
  border: 1px dashed rgba(148, 170, 220, 0.16);
  border-radius: 10px;
  background: rgba(255, 255, 255, 0.012);
  color: #6f7f9b;
  font-size: 11px;
  text-align: center;
}
`;
  document.head.appendChild(style);
}

/* ==================================================================== 工具 */

function fmt(t) {
  const v = Math.max(0, Number(t) || 0);
  const m = Math.floor(v / 60);
  const s = v - m * 60;
  return `${m}:${s.toFixed(1).padStart(4, "0")}`;
}

/** 提示词框按内容长高：空着是两行，写多少显示多少，超上限就在框内滚动。 */
function fitTextarea(el, max = PROMPT_MAX_H) {
  if (!el) return;
  el.style.height = "auto";
  const need = el.scrollHeight;
  if (!need) return; // 面板还没排版（隐藏 / 刚创建），保留当前高度
  const h = Math.min(max, Math.max(PROMPT_MIN_H, need + 2)); // +2 补上下边框
  el.style.height = `${h}px`;
  el.style.overflowY = need + 2 > max ? "auto" : "hidden";
}

/** 面板不可见时量不到 scrollHeight，先用字数估一个行数兜底。 */
function estimateRows(text) {
  const s = String(text || "");
  if (!s) return 2;
  const lines = s.split("\n").reduce((n, line) => n + Math.max(1, Math.ceil(line.length / 36)), 0);
  return Math.max(1, Math.min(9, lines));
}

function cleanPaths(raw, limit = MAX_REFS) {
  const out = [];
  for (const item of raw || []) {
    const text = String(item || "").trim();
    if (text && !out.includes(text)) out.push(text);
    if (out.length >= limit) break;
  }
  return out;
}

function baseName(path) {
  const text = String(path || "");
  const cut = Math.max(text.lastIndexOf("/"), text.lastIndexOf("\\"));
  return cut >= 0 ? text.slice(cut + 1) : text;
}

function normPath(path) {
  return String(path || "").trim().replace(/\\/g, "/").toLowerCase();
}

/** 「分段视频数据」：{videos:[{path,name,duration}]} 或直接数组。 */
function parseClips(raw) {
  try {
    const data = typeof raw === "string" ? JSON.parse(raw || "{}") : raw || {};
    const list = Array.isArray(data) ? data : data?.videos;
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const item of list) {
      const path = typeof item === "string"
        ? String(item || "")
        : String(item?.path || item?.file || "");
      if (!path) continue;
      const name = (typeof item === "object" && String(item?.name || "").trim()) || baseName(path);
      out.push({
        path,
        name,
        duration: Math.max(0, Number(typeof item === "object" && item.duration) || 0),
      });
    }
    return out;
  } catch (err) {
    return [];
  }
}

/** 老工作流只有 分段数据、没有 分段视频数据 时，从每段的 video 字段倒推出片段列表。 */
function clipsFromSegments(segments) {
  const out = [];
  for (const seg of segments || []) {
    if (!seg?.video) continue;
    if (out.some((clip) => normPath(clip.path) === normPath(seg.video))) continue;
    out.push({
      path: seg.video,
      name: seg.name || baseName(seg.video),
      duration: Math.max(0, Number(seg.end) - Number(seg.start)),
    });
  }
  return out;
}

function parseSegments(raw) {
  try {
    const data = typeof raw === "string" ? JSON.parse(raw || "{}") : raw || {};
    const list = Array.isArray(data) ? data : data?.segments;
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const start = Number(item.start);
      const end = Number(item.end);
      if (!(end > start)) continue;
      out.push({
        start,
        end,
        prompt: String(item.prompt || ""),
        images: cleanPaths(item.images),
        strict_refs: Boolean(item.strict_refs || item.refs_strict),
        video: String(item.video || item.clip || "").trim(),
        name: String(item.name || "").trim(),
      });
    }
    // 分段视频模式每段起点都是片段内的 0，按 start 排序会把片段顺序打乱
    if (!out.some((seg) => seg.video)) out.sort((a, b) => a.start - b.start);
    return out;
  } catch (err) {
    return [];
  }
}

function parseRefs(raw) {
  try {
    const data = typeof raw === "string" ? JSON.parse(raw || "{}") : raw || {};
    const short = Number(data?.short);
    return {
      short: Number.isFinite(short) && short > 0 ? Math.round(short) : REF_SHORT_DEFAULT,
      images: cleanPaths(data?.images),
    };
  } catch (err) {
    return { short: REF_SHORT_DEFAULT, images: [] };
  }
}

/* ==================================================================== 面板 */

class VideoSplitPanel {
  constructor(node, mount) {
    this.node = node;
    this.mount = mount;
    this.segments = [];
    this.duration = 0;
    this.active = 0;
    this.drag = null;
    this.hoverB = -1;
    this.cursor = -1;
    this.rows = [];
    this.globalRefs = [];
    this.refShort = REF_SHORT_DEFAULT;
    this.refOpen = -1;
    this.commitTimer = 0;
    this.pathTimer = 0;
    this.loadedPath = "";
    this.loadingPath = "";
    this.scrubbing = false;
    this.scrubWasPlaying = false;
    // 分段视频模式：每个片段一个文件，时间轴 = 各片段时长加起来
    this.clips = [];
    this.masterDuration = 0;
    this.pendingSeek = null;
    this.promptFile = "";
    // 自动连续：pendingNext 防重复排队，lastSig 是上次真正跑过的项目指纹
    this.pendingNext = false;
    this.lastSig = "";
    this.dropBusy = false;

    // restore 会被 onConfigure 的 setTimeout 再调一次；绑定后即使被当回调传出去也不会丢 this
    this.restore = this.restore.bind(this);
    this.build();
    this.bindVideo();
    this.restore();
  }

  /* ---------------- DOM ---------------- */

  build() {
    const el = (tag, cls, text) => {
      const n = document.createElement(tag);
      if (cls) n.className = cls;
      if (text !== undefined) n.textContent = text;
      return n;
    };
    this.el = el("div", "dk-vs");

    // 全局提示词
    const gp = el("div", "dk-vs-global");
    gp.appendChild(el("span", "dk-vs-global-lbl", t("全局提示词", "Global prompt")));
    this.globalPromptEl = el("textarea", "dk-vs-global-input");
    this.globalPromptEl.rows = 2;
    this.globalPromptEl.placeholder = t("所有段共用；某段自己写了就以那段的为准", "Shared by all segments; a segment's own prompt overrides it");
    this.globalPromptEl.addEventListener("input", () => {
      this.writeWidget("全局提示词", this.globalPromptEl.value);
      fitTextarea(this.globalPromptEl, GLOBAL_MAX_H);
    });
    gp.appendChild(this.globalPromptEl);

    // 全局参考图不放在 DOM 面板里 —— 它画在节点顶部
    // 「标题栏 → 第一行 widget」之间那块空白（见 drawRefsPanel）。
    // 这段高度由 22 个输出口的标签撑出来，DOM widget 挪不进去。

    // 工具栏
    const bar = el("div", "dk-vs-bar");
    this.btnPick = el("button", "", t("选择视频", "Select video"));
    this.btnReload = el("button", "", t("重新载入", "Reload"));
    this.nameEl = el("span", "dk-vs-name", t("还没选视频", "No video selected"));
    this.btnPlay = el("button", "", "▶");
    this.timeEl = el("span", "dk-vs-time", "0:00.0 / 0:00.0");
    bar.append(this.btnPick, this.btnReload, this.nameEl, this.btnPlay, this.timeEl);

    // 导入行：分段视频（多选/文件夹）、分段提示词文件
    // 参考图不再单独导入：分段提示词 json 每段自带图，槽位点一下可换/删，拖动可换顺序。
    const imp = el("div", "dk-vs-import");
    this.btnClips = el("button", "", t("导入分段视频", "Import segment videos"));
    this.btnClips.title = t("一次多选已经切好的片段；每个片段当成一段，按文件名顺序排列", "Multi-select pre-cut clips; each clip becomes a segment, ordered by filename");
    this.btnClipsDir = el("button", "", t("片段文件夹", "Segments folder"));
    this.btnClipsDir.title = t("选一个文件夹，把里面的视频按文件名顺序全部导入", "Pick a folder and import all its videos ordered by filename");
    this.btnPromptFile = el("button", "", t("导入分段提示词", "Import segment prompts"));
    this.btnPromptFile.title = t("读 dogking-seg-prompts 文件，按片段名自动挂提示词和参考图", "Read a dogking-seg-prompts file; attach prompts and reference images by clip name");
    this.promptEl = el("span", "dk-vs-file", t("未导入提示词文件", "No prompt file imported"));
    imp.append(
      this.btnClips, this.btnClipsDir,
      this.btnPromptFile,
      this.promptEl,
    );

    // 视频预览
    const wrapVideo = el("div", "dk-vs-video");
    this.videoEl = document.createElement("video");
    this.videoEl.controls = false;
    this.videoEl.preload = "metadata";
    this.videoEl.playsInline = true;
    this.videoEl.title = t("点击播放或暂停", "Click to play or pause");
    wrapVideo.appendChild(this.videoEl);

    // 自定义播放条：整条可拖动，拖动时实时预览画面
    const scrubWrap = el("div", "dk-vs-scrub");
    this.scrubEl = document.createElement("input");
    this.scrubEl.type = "range";
    this.scrubEl.min = "0";
    this.scrubEl.max = "1";
    this.scrubEl.step = String(1 / FPS);
    this.scrubEl.value = "0";
    this.scrubEl.title = t("拖动播放条预览任意画面", "Drag the scrubber to preview any frame");
    scrubWrap.appendChild(this.scrubEl);

    // 时间轴
    const wrapCanvas = el("div", "dk-vs-timeline");
    this.canvas = document.createElement("canvas");
    wrapCanvas.appendChild(this.canvas);

    const range = el("div", "dk-vs-range");
    this.rangeEl = el("span", "", t("选区 0:00.0 – 0:00.0", "Range 0:00.0 – 0:00.0"));
    this.rangeHint = el("span", "", t("拖动两端裁头尾 · 双击加切点", "Drag the ends to trim · double-click to add a cut"));
    range.append(this.rangeEl, this.rangeHint);

    // 执行状态
    const exec = el("div", "dk-vs-exec");
    const dot = el("span", "dk-vs-dot");
    this.dotEl = dot;
    this.execEl = el("span", "dk-vs-info", t("顺序模式 · 尚未执行", "Sequential mode · not run yet"));
    // 「回到第 1 段」「跳到第 N 段」：改的是后端顺序游标，不动已生成片段
    this.jumpInput = el("input", "dk-vs-jump");
    this.jumpInput.type = "number";
    this.jumpInput.min = "1";
    this.jumpInput.step = "1";
    this.jumpInput.title = t("下次执行从第几段开始（1 ~ 段数）", "Which segment the next run starts from (1 ~ count)");
    this.btnJump = el("button", "dk-vs-seq", t("跳到", "Jump"));
    this.btnJump.title = t("把顺序游标设到这一段：下次执行从这里开始，已生成的片段不动", "Set the cursor to this segment: next run starts here, generated segments unchanged");
    this.btnResetSeq = el("button", "dk-vs-seq", t("↺ 第 1 段", "↺ Segment 1"));
    this.btnResetSeq.title = t("清掉顺序游标：下次执行从第 1 段重新开始（切点和提示词都不动）", "Clear the sequential cursor: next run starts at segment 1 (cuts and prompts unchanged)");
    exec.append(dot, this.execEl, this.jumpInput, this.btnJump, this.btnResetSeq);

    this.flashEl = el("div", "dk-vs-flash");

    // 工具行
    const tools = el("div", "dk-vs-tools");
    this.btnCut = el("button", "", t("加切点", "Add cut"));
    this.btnEven = el("button", "", t("自动等分", "Auto split"));
    this.secInput = el("input");
    this.secInput.type = "number";
    this.secInput.min = "0.5";
    this.secInput.step = "0.5";
    this.secInput.value = "5";
    this.btnClear = el("button", "", t("清空", "Clear"));
    this.btnFull = el("button", "", t("整段", "Full"));
    tools.append(this.btnCut, this.btnEven, this.secInput, el("span", "", t("秒/段", "s/seg")), this.btnClear, this.btnFull);

    this.listEl = el("div", "dk-vs-list");

    this.el.append(
      gp, bar, imp, wrapVideo, scrubWrap, wrapCanvas, range, exec, this.flashEl, tools, this.listEl
    );
    this.mount.appendChild(this.el);
    // 挂进 DOM 之后再量一次：工作流加载时全局提示词可能已经很长
    requestAnimationFrame(() => fitTextarea(this.globalPromptEl, GLOBAL_MAX_H));

    // 阻止事件冒泡到 litegraph
    const stop = (e) => e.stopPropagation();
    this.el.addEventListener("pointerdown", stop);
    this.el.addEventListener("wheel", (e) => e.stopPropagation(), { passive: true });
    this.el.addEventListener("dblclick", stop);
    this.el.addEventListener("contextmenu", stop);
    this.bindFileDrop();

    this.btnPick.addEventListener("click", () => this.pickVideo());
    this.btnReload.addEventListener("click", () => this.loadVideo(false));
    this.btnPlay.addEventListener("click", () => this.togglePlay());
    this.btnClips.addEventListener("click", () => this.importVideos("files"));
    this.btnClipsDir.addEventListener("click", () => this.importVideos("folder"));
    this.btnPromptFile.addEventListener("click", () => this.importPromptFile());
    this.btnCut.addEventListener("click", () => this.cutAtPlayhead());
    this.btnEven.addEventListener("click", () => this.splitEvenly());
    this.btnClear.addEventListener("click", () => this.clearSegments());
    this.btnFull.addEventListener("click", () => this.applyFullRange());
    this.btnResetSeq.addEventListener("click", () => this.resetSequence());
    this.btnJump.addEventListener("click", () => this.jumpSequence());
    this.jumpInput.addEventListener("keydown", (e) => {
      e.stopPropagation();          // 别让 ComfyUI 把回车当成排队
      if (e.key === "Enter") this.jumpSequence();
    });

    this.bindCanvas();
    this.refreshCanvas();
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(wrapCanvas);
    LIVE_PANELS.add(this);
  }

  resize() {
    const wrap = this.canvas.parentElement;
    if (!wrap) return;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(80, wrap.clientWidth);
    const h = Math.max(60, wrap.clientHeight);
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.ctx = this.canvas.getContext("2d");
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.cssW = w;
    this.cssH = h;
    this.draw();
  }

  /* ---------------- widget ---------------- */

  readWidget(name) {
    const w = (this.node.widgets || []).find((x) => x.name === name);
    return w ? w.value : "";
  }

  writeWidget(name, value) {
    const w = (this.node.widgets || []).find((x) => x.name === name);
    if (!w || w.value === value) return;
    w.value = value;
    this.node.setDirtyCanvas?.(true, true);
  }

  commit() {
    if (this.commitTimer) {
      clearTimeout(this.commitTimer);
      this.commitTimer = 0;
    }
    // 分段视频模式不排序：每段起点都是片段内的 0，排序会把片段顺序打乱
    const list = this.isMulti()
      ? this.segments.slice()
      : this.segments.slice().sort((a, b) => a.start - b.start);
    const clean = list.map((s) => {
      const item = {
        start: Number(Number(s.start || 0).toFixed(3)),
        end: Number(Number(s.end || 0).toFixed(3)),
        prompt: String(s.prompt || ""),
        images: cleanPaths(s.images),
      };
      if (s.strict_refs) item.strict_refs = true;
      if (s.video) item.video = String(s.video);
      if (s.name) item.name = String(s.name);
      return item;
    });
    this.writeWidget("分段数据", JSON.stringify({ segments: clean }));
  }

  scheduleCommit() {
    if (this.commitTimer) clearTimeout(this.commitTimer);
    this.commitTimer = setTimeout(() => this.commit(), 180);
  }

  flush() {
    this.commit();
  }

  /** 给 app.queuePrompt 的包装器用：排队前把输入框里没失焦的字落盘。 */
  flushCommit() {
    if (this.globalPromptEl) this.writeWidget("全局提示词", this.globalPromptEl.value);
    this.commit();
  }

  writeRefs() {
    this.writeWidget(
      "参考图数据",
      JSON.stringify({ short: this.refShort || 0, images: cleanPaths(this.globalRefs) })
    );
  }

  /** 片段列表落盘：刷新页面/重开工作流后还能认出「这是分段视频模式」。 */
  writeClips() {
    const videos = this.clips.map((clip) => ({
      path: clip.path,
      name: clip.name || baseName(clip.path),
      duration: Number(clip.duration) || 0,
    }));
    this.writeWidget("分段视频数据", videos.length ? JSON.stringify({ videos }) : "");
  }

  /**
   * 旧版「视频分段（源片 → 参考视频）」是 9 个 widget 的顺序，新版是 8 个。
   * 直接载入旧 JSON 会把提示词塞进「视频路径」、把视频文件名塞进「续接帧数」，
   * 面板就只会显示“读不出来”。这里按旧顺序把值搬回去，并把段数按旧的秒数重建。
   */
  migrateLegacyWidgets() {
    const rawPath = String(this.readWidget("视频路径") || "");
    const rawOverlap = String(this.readWidget("续接帧数") || "");
    const looksLikePrompt =
      rawPath.includes("<Picture") || rawPath.includes("三视图") ||
      rawPath.includes("\n") || rawPath.length > 260;
    const looksLikeVideo = /\.(mp4|mov|mkv|webm|avi|m4v|mpg|mpeg|wmv|flv)$/i.test(rawOverlap.trim());
    if (!(looksLikePrompt && looksLikeVideo)) return false;

    const template = rawPath;
    const video = rawOverlap.trim();
    // 旧版的 9 个 widget 顺序：提示词模板 / … / 分段秒数 / … / 视频 / … / 续接帧数 / 短边。
    // 分段秒数落在现在的「当前段」，续接帧数落在「分段数据」，短边落在「参考图数据」。
    const sec = Math.max(1, Number(this.readWidget("当前段")) || 5);
    const overlap = Math.max(0, Math.min(96, Math.round(Number(this.readWidget("分段数据")) || 5)));
    const short = Math.max(32, Math.round(Number(this.readWidget("参考图数据")) || 540));

    this.writeWidget("视频路径", video);
    this.writeWidget("续接帧数", overlap);
    this.writeWidget("参考短边", short);
    this.writeWidget("当前段", 1);
    this.writeWidget("全局提示词", template);
    this.writeWidget("分段数据", "");
    this.writeWidget("参考图数据", JSON.stringify({ short, images: [] }));
    this.legacySec = sec;
    this.flash(t("已从旧版工作流恢复视频路径和分段参数", "Restored video path and segment parameters from an old workflow"));
    return true;
  }

  restore() {
    // 防止 onConfigure / 节点复制时在面板还没 build 完就调进来
    if (!this || !this.el) return;
    this.migrateLegacyWidgets();
    const path = String(this.readWidget("视频路径") || "").trim();
    if (this.globalPromptEl) {
      this.globalPromptEl.value = String(this.readWidget("全局提示词") || "");
      fitTextarea(this.globalPromptEl, GLOBAL_MAX_H);
    }
    const refs = parseRefs(this.readWidget("参考图数据"));
    this.globalRefs = refs.images;
    // 短边以节点 widget「参考短边」为准（老工作流没这个 widget 时回到默认 960）
    const shortRaw = this.readWidget("参考短边");
    const shortNum = Number(shortRaw);
    this.refShort = shortRaw !== "" && shortRaw !== null && shortRaw !== undefined
      && Number.isFinite(shortNum) && shortNum >= 0
      ? Math.min(Math.round(shortNum), 8192)
      : REF_SHORT_DEFAULT;
    this.segments = parseSegments(this.readWidget("分段数据"));
    this.clips = parseClips(this.readWidget("分段视频数据"));
    if (!this.clips.length) this.clips = clipsFromSegments(this.segments);
    const cur = Number(this.readWidget("当前段")) || 1;
    this.active = Math.max(0, Math.min(cur - 1, this.segments.length - 1));
    this.refOpen = -1;
    this.recalcTimeline();
    this.refreshCanvas();
    this.renderList();
    // 刚加载的工作流就是「还没跑过」，指纹留空：第一次执行后的续排不做拦截
    this.lastSig = "";
    if (this.isMulti()) {
      this.nameEl.textContent = t(`分段视频 · ${this.segments.length} 段 · 总 ${fmt(this.duration)}`, `Segment videos · ${this.segments.length} segs · total ${fmt(this.duration)}`);
      this.updateRangeLabel();
      this.updateExecInfo();
      this.loadActiveClip();
      this.draw();
    } else if (path) {
      this.loadVideo(false);
    } else {
      this.draw();
    }
  }

  /* ---------------- 视频 ---------------- */

  bindFileDrop() {
    const root = this.el;
    root.dataset.dropHint = t("松开导入：视频 / 分段提示词 / 参考图（多视频按分段视频导入）", "Drop video / segment prompts / ref images (multiple videos import as segments)");
    const isFileDrag = (e) => hasFileTransfer(e.dataTransfer);

    root.addEventListener("dragenter", (e) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      e.stopPropagation();
      root.classList.add("dk-dragging");
    });

    root.addEventListener("dragover", (e) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
      root.classList.add("dk-dragging");
    });

    root.addEventListener("dragleave", (e) => {
      if (!root.classList.contains("dk-dragging")) return;
      e.preventDefault();
      e.stopPropagation();
      const related = e.relatedTarget;
      if (related && root.contains(related)) return;
      const rect = root.getBoundingClientRect();
      const inside = e.clientX >= rect.left && e.clientX <= rect.right
        && e.clientY >= rect.top && e.clientY <= rect.bottom;
      if (!inside) root.classList.remove("dk-dragging");
    });

    root.addEventListener("drop", (e) => {
      if (!root.classList.contains("dk-dragging") && !isFileDrag(e)) return;
      // 必须拦住冒泡：否则 ComfyUI 画布会把拖进来的文件当工作流 JSON 解析
      e.preventDefault();
      e.stopPropagation();
      const files = filesFromDataTransfer(e.dataTransfer);
      root.classList.remove("dk-dragging");
      if (!files.length) return this.flash(t("没有可导入的文件", "No importable files"));
      this.handleDroppedFiles(files);
    });
  }

  dropErrorText(err) {
    return err?.code === "upload_route_missing"
      ? uploadRouteMissingMessage()
      : String(err?.message || err);
  }

  async loadDroppedMainVideo(file) {
    this.flash(t(`拖入上传视频：${file.name}`, `Uploading dropped video: ${file.name}`));
    let up;
    try {
      up = await uploadToInput(api, file, "video");
    } catch (err) {
      return { ok: false, error: t("拖入上传失败：", "Drop upload failed: ") + this.dropErrorText(err) };
    }
    const path = String(up?.path || "");
    if (!path) return { ok: false, error: t("上传结果缺少路径", "Upload returned no path") };

    // 和点「选择视频」一致：选了母片 = 退出分段视频模式
    if (this.clips.length) {
      this.clips = [];
      this.writeClips();
    }
    this.segments = [];
    this.active = 0;
    this.writeWidget("当前段", 1);
    this.commit();
    this.promptFile = "";
    if (this.promptEl) this.promptEl.textContent = t("未导入提示词文件", "No prompt file imported");
    this.lastSig = "";
    this.writeWidget("视频路径", path);
    await this.loadVideo(true);
    return { ok: this.loadedPath === path, path };
  }

  async importDroppedClips(videos) {
    const sorted = sortBrowserFiles(videos);
    const files = sorted.slice(0, MAX_CLIPS);
    const clips = [];
    const errors = [];
    for (let i = 0; i < files.length; i += 1) {
      const file = files[i];
      this.flash(t(`拖入上传分段视频 ${i + 1}/${files.length}：${file.name}`, `Uploading dropped segment video ${i + 1}/${files.length}: ${file.name}`));
      try {
        const up = await uploadToInput(api, file, "video", { probe: true });
        clips.push({
          path: String(up?.path || ""),
          name: String(file.name || up?.name || baseName(up?.path)),
          duration: Number(up?.duration) || 0,
        });
      } catch (err) {
        errors.push(`${file.name || t("视频", "video")}${t("：", ": ")}${this.dropErrorText(err)}`);
      }
    }
    if (!clips.length) {
      return {
        ok: false,
        error: t("导入失败：", "Import failed: ") + (errors[0] || t("没有读到可用视频", "No usable videos")),
      };
    }
    this.applyClips(clips, errors);
    return {
      ok: this.clips.length > 0,
      count: this.clips.length,
      skipped: Math.max(0, sorted.length - files.length),
      errors,
      error: errors[0] || "",
    };
  }

  async importDroppedPromptFile(file) {
    this.flush();
    const clips = this.clips.map((clip) => ({ path: clip.path, name: clip.name }));
    this.flash(t(`拖入上传提示词文件：${file.name}`, `Uploading dropped prompt file: ${file.name}`));
    let path = "";
    try {
      const up = await uploadToInput(api, file, "prompt");
      path = String(up?.path || "");
      if (!path) throw new Error(t("上传结果缺少路径", "Upload returned no path"));
    } catch (err) {
      return { ok: false, error: t("导入失败：", "Import failed: ") + this.dropErrorText(err) };
    }
    try {
      const res = await api.fetchApi("/dogking-tools/import_prompt_file", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path, clips }),
      });
      const data = await res.json();
      if (data?.error) return { ok: false, error: t("导入失败：", "Import failed: ") + data.error };
      if (data?.canceled || data?.cancelled) return { ok: false, error: t("已取消", "Cancelled") };
      this.applyPromptData(data);
      return { ok: true, name: file.name };
    } catch (err) {
      return { ok: false, error: t("导入分段提示词失败：", "Failed to import segment prompts: ") + this.dropErrorText(err) };
    }
  }

  async handleDroppedFiles(files) {
    if (this.dropBusy) return this.flash(t("正在上传中，请稍候再拖入", "Upload in progress; please drop again shortly"));
    const list = Array.from(files || []).filter(Boolean);
    const videos = filterBrowserFiles(list, VIDEO_EXTENSIONS);
    const prompts = filterBrowserFiles(list, PROMPT_EXTENSIONS);
    const images = filterBrowserFiles(list, IMAGE_EXTENSIONS);
    const unknown = list.filter(
      (f) => !videos.includes(f) && !prompts.includes(f) && !images.includes(f),
    );
    if (!videos.length && !prompts.length && !images.length) {
      return this.flash(unknown.length
        ? t("不支持的文件类型：请拖入视频 / 分段提示词 / 参考图", "Unsupported files: drop video / segment prompt / reference images")
        : t("没有可导入的文件", "No importable files"));
    }

    this.dropBusy = true;
    const notes = [];
    const failures = [];
    try {
      if (videos.length) {
        if (videos.length > 1 || prompts.length) {
          const res = await this.importDroppedClips(videos);
          if (res.ok) {
            notes.unshift(t(`已拖入 ${res.count} 段分段视频`, `Dropped ${res.count} segment video(s) imported`));
            if (res.skipped) {
              notes.push(t(`超出 ${MAX_CLIPS} 段上限，跳过 ${res.skipped} 个视频`, `Exceeded ${MAX_CLIPS}-segment limit; skipped ${res.skipped} video(s)`));
            }
            if (res.errors?.length) failures.push(t(`${res.errors.length} 个分段视频读取失败`, `${res.errors.length} segment video(s) unreadable`));
          } else {
            failures.push(res.error);
          }
        } else {
          const res = await this.loadDroppedMainVideo(videos[0]);
          if (res.ok) notes.unshift(t(`已拖入视频：${videos[0].name}`, `Dropped video loaded: ${videos[0].name}`));
          else failures.push(res.error || t("视频载入失败", "Failed to load video"));
        }
      }

      if (prompts.length) {
        if (prompts.length > 1) {
          notes.push(t(`分段提示词一次只收 1 个，已用首个（跳过 ${prompts.length - 1} 个）`, `Only 1 segment prompt file is accepted; used first (skipped ${prompts.length - 1})`));
        }
        const res = await this.importDroppedPromptFile(prompts[0]);
        if (res.ok) notes.unshift(t(`已拖入提示词文件：${res.name}`, `Dropped prompt file imported: ${res.name}`));
        else failures.push(res.error);
      }

      if (images.length) {
        const room = Math.max(0, MAX_REFS - this.globalRefs.length);
        if (room <= 0) {
          notes.push(t("全局参考图已满 6 张，图片未导入", "Global refs already full (6); images not imported"));
        } else {
          const use = images.slice(0, room);
          const uploaded = [];
          for (let i = 0; i < use.length; i += 1) {
            this.flash(t(`拖入上传参考图 ${i + 1}/${use.length}：${use[i].name}`, `Uploading dropped ref image ${i + 1}/${use.length}: ${use[i].name}`));
            try {
              const up = await uploadToInput(api, use[i], "image");
              const path = String(up?.path || "");
              if (!path) throw new Error(t("上传结果缺少路径", "Upload returned no path"));
              uploaded.push(path);
            } catch (err) {
              failures.push(t(`参考图 ${use[i].name} 上传失败：`, `Ref image ${use[i].name} upload failed: `) + this.dropErrorText(err));
            }
          }
          if (uploaded.length) {
            this.globalRefs = cleanPaths(this.globalRefs.concat(uploaded), MAX_REFS);
            this.writeRefs();
            this.refreshCanvas();
            this.renderList();
            notes.unshift(t(`全局参考图 ${this.globalRefs.length}/${MAX_REFS} 张`, `Global refs ${this.globalRefs.length}/${MAX_REFS}`));
          }
          if (images.length > use.length) {
            notes.push(t(`全局参考图只空 ${room} 个槽位，跳过 ${images.length - use.length} 张`, `Only ${room} global ref slot(s) free; skipped ${images.length - use.length} image(s)`));
          }
        }
      }

      if (unknown.length) {
        notes.push(t(`跳过 ${unknown.length} 个不支持的文件`, `${unknown.length} unsupported file(s) skipped`));
      }
      if (notes.length || failures.length) {
        this.flash(notes.concat(failures).join(t("；", "; ")));
      }
    } finally {
      this.dropBusy = false;
    }
  }

  async pickVideo() {
    try {
      const picked = await pickUploadOrFallback(api, {
        kind: "video",
        accept: VIDEO_ACCEPT,
        extensions: VIDEO_EXTENSIONS,
        multiple: false,
        onProgress: (i, total, file) => this.flash(
          t(`上传中 ${i}/${total}：${file.name}`, `Uploading ${i}/${total}: ${file.name}`)),
      }, () => legacyPick(api, "/dogking-tools/select_video"));
      const path = String(picked?.[0]?.path || "");
      if (!path) return;
      // 选了母片 = 退出分段视频模式；先把片段和旧时间轴清掉，再载入母片
      if (this.clips.length) {
        this.clips = [];
        this.writeClips();
      }
      this.segments = [];
      this.active = 0;
      this.writeWidget("当前段", 1);
      this.commit();
      this.promptFile = "";
      if (this.promptEl) this.promptEl.textContent = t("未导入提示词文件", "No prompt file imported");
      this.lastSig = "";
      this.writeWidget("视频路径", path);
      await this.loadVideo(true);
    } catch (err) {
      this.flash(t("选择视频失败：", "Failed to select video: ") + err);
    }
  }

  videoUrlOf(path) {
    const text = String(path || "").trim();
    if (!text) return "";
    const base = `/dogking-tools/video_file?proxy=1&path=${encodeURIComponent(text)}`;
    return typeof api?.apiURL === "function" ? api.apiURL(base) : base;
  }

  videoUrl() {
    return this.videoUrlOf(this.readWidget("视频路径"));
  }

  async loadVideo(reset) {
    const path = String(this.readWidget("视频路径") || "").trim();
    if (this.isMulti()) {
      // 分段视频模式：母片不是必须的，预览走当前段的片段
      this.recalcTimeline();
      this.nameEl.textContent = t(`分段视频 · ${this.segments.length} 段 · 总 ${fmt(this.duration)}`, `Segment videos · ${this.segments.length} segs · total ${fmt(this.duration)}`);
      this.renderList();
      this.updateRangeLabel();
      this.updateExecInfo();
      this.loadActiveClip();
      this.draw();
      return;
    }
    if (!path) {
      this.nameEl.textContent = t("还没选视频", "No video selected");
      this.loadedPath = "";
      this.loadingPath = "";
      this.masterDuration = 0;
      this.duration = 0;
      this.segments = [];
      this.renderList();
      this.draw();
      return;
    }

    this.loadingPath = path;
    this.nameEl.textContent = t("生成 1080P / 24fps 预览…", "Generating 1080P / 24fps preview…");
    try {
      const res = await api.fetchApi("/dogking-tools/video_info", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path }),
      });
      const data = await res.json();
      if (!data?.ok) {
        this.loadedPath = "";
        this.loadingPath = "";
        this.nameEl.textContent = t("读不出来", "Cannot read");
        return this.flash(data?.error || t("视频读取失败", "Video read failed"));
      }
      this.loadedPath = path;
      this.loadingPath = "";
      this.masterDuration = Number(data.source_duration || data.duration) || 0;
      this.recalcTimeline();
      const fps = Number(data.fps) || FPS;
      const modeNote = data.normalized
        ? t(" · 预览 1080P/24", " · Preview 1080P/24")
        : t(" · 原片", " · Source");
      this.nameEl.textContent = `${data.name} · ${fmt(this.duration)} · ${data.width}×${data.height} · ${fps.toFixed(2)}fps${modeNote}`;

      const url = this.videoUrl();
      if (url) this.videoEl.src = url;

      if (reset || !this.segments.length) {
        const legacySec = Number(this.legacySec) || 0;
        if (this.duration > 0 && legacySec > 0) {
          const n = Math.max(1, Math.ceil(this.duration / legacySec - 1e-6));
          const stepSpan = this.duration / n;
          this.segments = Array.from({ length: n }, (_, i) => ({
            start: i * stepSpan,
            end: (i + 1) * stepSpan,
            prompt: "",
            images: [],
          }));
          this.legacySec = null;
        } else {
          this.segments = this.duration > 0
            ? [{ start: 0, end: this.duration, prompt: "", images: [] }]
            : [];
        }
        this.active = 0;
        this.writeWidget("当前段", 1);
        this.commit();
      } else {
        this.clampAll();
        this.commit();
      }
      this.renderList();
      this.updateRangeLabel();
      this.updateExecInfo();
      this.draw();
    } catch (err) {
      this.loadingPath = "";
      this.nameEl.textContent = t("请求失败", "Request failed");
      this.flash(t("视频参数请求失败：", "Video info request failed: ") + err);
    }
  }

  bindVideo() {
    this.scrubEl.addEventListener("pointerdown", () => this.beginScrub());
    this.scrubEl.addEventListener("input", () => {
      if (!this.scrubbing) this.beginScrub();
      this.seek(Number(this.scrubEl.value));
    });
    this.scrubEl.addEventListener("change", () => this.endScrub());
    this.scrubEl.addEventListener("pointerup", () => this.endScrub());
    this.scrubEl.addEventListener("pointercancel", () => this.endScrub());
    this.scrubEl.addEventListener("blur", () => this.endScrub());
    this.videoEl.addEventListener("click", () => this.togglePlay());
    this.videoEl.addEventListener("timeupdate", () => {
      this.updateTime();
      this.draw();
    });
    this.videoEl.addEventListener("loadedmetadata", () => {
      if (this.pendingSeek) {
        const target = this.pendingSeek;
        this.pendingSeek = null;
        try {
          const max = Number(this.videoEl.duration) || 0;
          this.videoEl.currentTime = Math.max(0, Math.min(target.time, max > 0 ? max - 0.001 : 0));
        } catch (err) { /* 忽略 */ }
      }
      if (!this.isMulti() && !this.masterDuration && Number.isFinite(this.videoEl.duration)) {
        this.masterDuration = this.videoEl.duration;
        this.recalcTimeline();
        if (!this.segments.length) this.segments = [{ start: 0, end: this.duration, prompt: "", images: [] }];
        this.clampAll();
        this.renderList();
        this.draw();
      }
      this.updateTime();
    });
    this.videoEl.addEventListener("play", () => { this.btnPlay.textContent = "❚❚"; });
    this.videoEl.addEventListener("pause", () => { this.btnPlay.textContent = "▶"; });
    this.videoEl.addEventListener("error", () => this.flash(t("浏览器放不了这个视频（编码不支持或路径失效）", "The browser cannot play this video (unsupported codec or invalid path)")));
  }

  beginScrub() {
    if (this.scrubbing) return;
    this.scrubbing = true;
    this.scrubWasPlaying = !!(this.videoEl.src && !this.videoEl.paused);
    if (this.scrubWasPlaying) {
      try { this.videoEl.pause(); } catch (err) { /* 忽略 */ }
    }
  }

  endScrub() {
    if (!this.scrubbing) return;
    this.scrubbing = false;
    const resume = this.scrubWasPlaying;
    this.scrubWasPlaying = false;
    if (resume && this.videoEl.src) {
      this.videoEl.play().catch(() => { /* 浏览器可能拒绝自动播放 */ });
    }
    this.updateTime();
  }

  togglePlay() {
    if (!this.videoEl.src) return this.flash(t("先选择视频", "Select a video first"));
    if (this.videoEl.paused) {
      this.videoEl.play().catch((err) => {
        if (err && err.name === "AbortError") return; // 被 pause/切源打断，不算失败
        this.flash(t("播放失败：", "Playback failed: ") + err);
      });
    } else {
      this.videoEl.pause();
    }
  }

  seek(t) {
    if (this.isMulti()) {
      const seg = this.segments[this.active];
      if (!seg) return;
      const total = this.clipDurationOf(seg);
      const local = Math.max(0, Math.min(Number(t) || 0, total || Number(seg.end) || 0));
      const span = this.spanOf(this.active);
      this.cursor = (span?.t0 || 0) + Math.max(0, local - (Number(seg.start) || 0));
      try { this.videoEl.currentTime = local; } catch (err) { /* 还没 metadata */ }
      this.updateTime();
      this.draw();
      return;
    }
    const v = Math.max(0, Math.min(Number(t) || 0, this.duration || 0));
    this.cursor = v;
    try { this.videoEl.currentTime = v; } catch (err) { /* 还没 metadata */ }
    this.updateTime();
    this.draw();
  }

  /** 时间轴点击：时间轴时间 → 片段 + 片段内时间。 */
  seekAbsolute(t) {
    if (!this.isMulti()) return this.seek(t);
    const hit = this.segmentAtTime(t);
    if (!hit) return;
    if (hit.index !== this.active) this.setActive(hit.index);
    this.seek(hit.local);
    this.cursor = t;
    this.draw();
  }

  /** 分段视频模式：把当前段的片段装进预览，并跳到段起点。 */
  loadActiveClip() {
    if (!this.isMulti()) return;
    const seg = this.segments[this.active];
    if (!seg) return;
    const path = this.clipPathOf(seg);
    if (!path) return;
    const start = Math.max(0, Number(seg.start) || 0);
    const same = this.videoEl.dataset.dkPath === path;
    if (!same) {
      this.videoEl.dataset.dkPath = path;
      this.pendingSeek = { path, time: start };
      this.videoEl.src = this.videoUrlOf(path);
      return;
    }
    if (this.videoEl.readyState >= 1) {
      this.pendingSeek = null;
      try {
        const max = Number(this.videoEl.duration) || 0;
        this.videoEl.currentTime = Math.max(0, Math.min(start, max > 0 ? max - 0.001 : 0));
      } catch (err) { /* 忽略 */ }
      this.updateTime();
      this.draw();
    } else {
      this.pendingSeek = { path, time: start };
    }
  }

  scrubSpan() {
    if (!this.isMulti()) return Math.max(0.001, this.duration || this.videoEl.duration || 0.001);
    const seg = this.segments[this.active];
    return Math.max(0.001, this.clipDurationOf(seg) || this.videoEl.duration || 0.001);
  }

  updateTime() {
    const cur = Number(this.videoEl.currentTime) || 0;
    const total = this.isMulti()
      ? (this.clipDurationOf(this.segments[this.active]) || Number(this.videoEl.duration) || 0)
      : this.duration;
    this.timeEl.textContent = `${fmt(cur)} / ${fmt(total)}`;
    if (this.scrubEl) {
      const max = this.scrubSpan();
      if (this.scrubEl.max !== String(max)) this.scrubEl.max = String(max);
      if (!this.scrubbing) this.scrubEl.value = String(Math.min(cur, max));
    }
  }

  /* ---------------- 时间轴 ---------------- */

  xOf(t) {
    const d = this.duration || 0;
    const w = this.cssW || 1;
    return w * (Math.min(Math.max(0, t), d) / (d || 1));
  }

  tOf(x) {
    const d = this.duration || 0;
    const w = this.cssW || 1;
    return Math.min(Math.max(0, x / w), 1) * d;
  }

  boundaries() {
    if (!this.segments.length) return this.duration ? [0, this.duration] : [];
    if (this.isMulti()) {
      const out = [];
      this.segments.forEach((seg, i) => {
        const span = this.spanOf(i);
        if (span) out.push(span.t0);
      });
      const last = this.spanOf(this.segments.length - 1);
      out.push(last ? last.t1 : this.duration);
      return out;
    }
    const out = [this.segments[0].start];
    for (let i = 1; i < this.segments.length; i += 1) out.push(this.segments[i].start);
    out.push(this.segments[this.segments.length - 1].end);
    return out;
  }

  range() {
    if (!this.segments.length) return { start: 0, end: this.duration };
    if (this.isMulti()) return { start: 0, end: this.duration };
    return { start: this.segments[0].start, end: this.segments[this.segments.length - 1].end };
  }

  /* ---------------- 分段视频模式的时间轴 ---------------- */

  /** 有任何一段带片段文件 = 分段视频模式。 */
  isMulti() {
    return this.clips.length > 0 || this.segments.some((seg) => !!seg.video);
  }

  /** 把「每段时长」累加成整条时间轴：offsets[i] = 第 i 段在整条上的起点。 */
  recalcTimeline() {
    if (this.isMulti()) {
      let total = 0;
      this.offsets = this.segments.map((seg) => {
        const offset = total;
        total += Math.max(0, Number(seg.end) - Number(seg.start));
        return offset;
      });
      this.duration = total;
    } else {
      this.offsets = null;
      this.duration = this.masterDuration || this.duration || 0;
    }
    if (this.rangeHint) {
      this.rangeHint.textContent = this.isMulti()
        ? t("片段边界不可拖 · 双击段内加切点", "Clip boundaries are fixed · double-click inside a segment to add a cut")
        : t("拖动两端裁头尾 · 双击加切点", "Drag the ends to trim · double-click to add a cut");
    }
  }

  /** 第 i 段在时间轴上的区间（单母片 = 绝对时间，分段视频 = 累加时间）。 */
  spanOf(index) {
    const seg = this.segments[index];
    if (!seg) return null;
    if (this.isMulti()) {
      const t0 = this.offsets?.[index] ?? 0;
      return { t0, t1: t0 + Math.max(0, Number(seg.end) - Number(seg.start)) };
    }
    return { t0: Number(seg.start) || 0, t1: Number(seg.end) || 0 };
  }

  /** 时间轴上的时间 → 哪一段的第几秒。 */
  segmentAtTime(t) {
    if (!this.segments.length) return null;
    const time = Math.max(0, Number(t) || 0);
    for (let i = 0; i < this.segments.length; i += 1) {
      const span = this.spanOf(i);
      if (!span) continue;
      if (time >= span.t0 && time < span.t1) {
        return { index: i, local: this.segments[i].start + (time - span.t0) };
      }
    }
    const last = this.segments.length - 1;
    return { index: last, local: this.segments[last].end };
  }

  /** 这一段那条片的总长（片段内时长）。 */
  clipDurationOf(seg) {
    if (!seg) return 0;
    const hit = this.clips.find((clip) => seg.video && normPath(clip.path) === normPath(seg.video));
    if (hit && Number(hit.duration) > 0) return Number(hit.duration);
    return Math.max(0, Number(seg.end) || 0);
  }

  clipPathOf(seg) {
    return String((seg && seg.video) || this.readWidget("视频路径") || "").trim();
  }

  shortName(name) {
    const stem = baseName(name).replace(/\.[^.]+$/, "");
    return stem.length > 14 ? stem.slice(0, 13) + "…" : stem;
  }

  /** 播放头在整条时间轴上的位置（分段视频模式要把前面几段加起来）。 */
  playheadTime() {
    const cur = Number(this.videoEl.currentTime) || 0;
    if (!this.isMulti()) return cur;
    const index = Math.max(0, Math.min(this.active, this.segments.length - 1));
    const seg = this.segments[index];
    const span = this.spanOf(index);
    if (!seg || !span) return 0;
    return Math.max(0, span.t0 + (cur - (Number(seg.start) || 0)));
  }

  draw() {
    if (!this.ctx) return;
    const w = this.cssW || 1;
    const h = this.cssH || 1;
    const ctx = this.ctx;
    const MONOF = 'ui-monospace, "Cascadia Mono", "JetBrains Mono", Consolas, monospace';
    ctx.clearRect(0, 0, w, h);
    const bg = ctx.createLinearGradient(0, 0, 0, h);
    bg.addColorStop(0, "#0d1422");
    bg.addColorStop(0.55, "#0a0f1a");
    bg.addColorStop(1, "#070a11");
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    if (!this.duration) {
      ctx.fillStyle = "#687895";
      ctx.font = `500 11px ${MONOF}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(this.isMulti() ? t("导入分段视频后，这里按片段顺序排开", "After importing segment videos, clips are laid out here in order") : t("选择视频后在这里拖切点", "After selecting a video, drag cut points here"), w / 2, h / 2);
      ctx.textAlign = "left";
      ctx.textBaseline = "alphabetic";
      return;
    }

    const r = this.range();
    // 选区外压暗
    ctx.fillStyle = "rgba(4,6,11,0.55)";
    if (r.start > 0) ctx.fillRect(0, 0, this.xOf(r.start), h);
    if (r.end < this.duration) ctx.fillRect(this.xOf(r.end), 0, w - this.xOf(r.end), h);

    // 刻度
    const step = this.duration <= 20 ? 1 : this.duration <= 60 ? 5 : Math.ceil(this.duration / 12);
    ctx.font = `500 9.5px ${MONOF}`;
    for (let t = 0; t <= this.duration + 1e-6; t += step) {
      const x = this.xOf(t);
      ctx.fillStyle = "rgba(148, 170, 220, 0.22)";
      ctx.fillRect(x, h - 14, 1, 6);
      ctx.fillStyle = "#5f6f8b";
      ctx.fillText(fmt(t), x + 3, h - 5);
    }

    // 段块：位置一律走 spanOf，单母片和分段视频共用一套坐标
    this.segments.forEach((seg, i) => {
      const span = this.spanOf(i);
      if (!span) return;
      const x1 = this.xOf(span.t0);
      const x2 = this.xOf(span.t1);
      const active = i === this.active;
      const dur = Math.max(0, Number(seg.end) - Number(seg.start));
      const bw = Math.max(1, x2 - x1 - 2);
      const bh = Math.max(1, h - 36);
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(x1 + 1, 8, bw, bh, 5);
      else ctx.rect(x1 + 1, 8, bw, bh);
      ctx.fillStyle = active ? "rgba(240,180,92,0.18)" : "rgba(110,168,255,0.12)";
      ctx.fill();
      ctx.strokeStyle = active ? "#f0b45c" : "rgba(110,168,255,0.55)";
      ctx.lineWidth = 1;
      ctx.stroke();
      if (active) {
        // 选中段顶部一条暖色亮条
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(x1 + 1, 8, bw, 2.5, 1.5);
        else ctx.rect(x1 + 1, 8, bw, 2.5);
        ctx.fillStyle = "#f0b45c";
        ctx.fill();
      }
      if (x2 - x1 > 54) {
        ctx.fillStyle = active ? "#ffd9a3" : "#b9cdf2";
        ctx.font = `600 10.5px ${MONOF}`;
        const label = this.isMulti() && seg.name
          ? `#${i + 1} ${this.shortName(seg.name)} ${dur.toFixed(1)}s`
          : `#${i + 1} ${dur.toFixed(1)}s`;
        ctx.fillText(label, x1 + 6, 22);
      }
    });

    // 切点线：分段视频模式的边界是片段边界，不给拖拽把手
    const bounds = this.boundaries();
    const draggable = !this.isMulti();
    bounds.forEach((t, i) => {
      const x = this.xOf(t);
      const hot = draggable && (i === this.hoverB || (this.drag && this.drag.b === i));
      ctx.strokeStyle = hot ? "#ffd28a" : "rgba(226, 235, 250, 0.78)";
      ctx.lineWidth = hot ? 2 : 1;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h - 18);
      ctx.stroke();
      if (draggable) {
        ctx.fillStyle = hot ? "#ffd28a" : "rgba(226, 235, 250, 0.88)";
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(x - 2, 0, 4, 10, 2);
        else ctx.rect(x - 2, 0, 4, 10);
        ctx.fill();
      }
    });

    // 光标
    if (this.cursor >= 0) {
      const x = this.xOf(this.cursor);
      ctx.strokeStyle = "rgba(143, 180, 255, 0.8)";
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(x + 0.5, 0);
      ctx.lineTo(x + 0.5, h);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // 播放头（薄荷绿 + 光晕，和音频面板同一套）
    const cur = this.playheadTime();
    if (cur > 0) {
      const x = this.xOf(cur);
      ctx.fillStyle = "rgba(61, 220, 151, 0.16)";
      ctx.fillRect(x - 3, 0, 6, h);
      ctx.fillStyle = "#3ddc97";
      ctx.fillRect(x - 1, 0, 2, h);
    }
  }

  bindCanvas() {
    const cv = this.canvas;
    const at = (e) => {
      const rect = cv.getBoundingClientRect();
      const pw = Math.max(1, rect.width);
      // DOM widget 会跟着画布缩放，rect.width 和 canvas 的逻辑宽度可能不一致。
      // 先归一化再乘逻辑宽度，轨道/点击/播放头才用同一套坐标。
      const nx = Math.min(Math.max(0, (e.clientX - rect.left) / pw), 1);
      const x = nx * (this.cssW || pw);
      return { x, t: nx * (this.duration || 0) };
    };

    cv.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
      if (!this.duration) return;
      const { x, t } = at(e);
      if (this.isMulti()) {
        // 分段视频模式：点哪段就切到哪段，片段边界不可拖
        this.drag = { seek: true };
        cv.setPointerCapture?.(e.pointerId);
        this.beginScrub();
        this.seekAbsolute(t);
        return;
      }
      const bounds = this.boundaries();
      let b = -1;
      for (let i = 0; i < bounds.length; i += 1) {
        if (Math.abs(this.xOf(bounds[i]) - x) <= HIT_PX) { b = i; break; }
      }
      if (b >= 0) {
        this.drag = { b };
        cv.setPointerCapture?.(e.pointerId);
        this.draw();
        return;
      }
      this.drag = { seek: true };
      cv.setPointerCapture?.(e.pointerId);
      this.beginScrub();
      this.seek(t);
      const idx = this.segments.findIndex((s) => t >= s.start && t < s.end);
      if (idx >= 0) this.setActive(idx);
    });

    cv.addEventListener("pointermove", (e) => {
      if (!this.duration) return;
      const { x, t } = at(e);
      if (this.drag?.seek) {
        e.stopPropagation();
        if (this.isMulti()) this.seekAbsolute(t);
        else this.seek(t);
        if (!this.isMulti()) {
          const idx = this.segments.findIndex((s) => t >= s.start && s.end > t);
          if (idx >= 0) this.setActive(idx);
        }
        return;
      }
      if (this.isMulti()) return;
      if (this.drag) {
        e.stopPropagation();
        const bounds = this.boundaries();
        const b = this.drag.b;
        const lo = b > 0 ? bounds[b - 1] + MIN_GAP : 0;
        const hi = b < bounds.length - 1 ? bounds[b + 1] - MIN_GAP : this.duration;
        const nt = Math.min(Math.max(lo, t), Math.max(lo, hi));
        if (!this.segments.length) {
          if (b === 0) this.segments = [{ start: nt, end: this.duration, prompt: "", images: [] }];
          else this.segments = [{ start: 0, end: nt, prompt: "", images: [] }];
        } else if (b === 0) {
          this.segments[0].start = nt;
        } else if (b === bounds.length - 1) {
          this.segments[this.segments.length - 1].end = nt;
        } else {
          this.segments[b - 1].end = nt;
          this.segments[b].start = nt;
        }
        this.updateRangeLabel();
        this.draw();
        return;
      }
      let hb = -1;
      for (let i = 0; i < this.boundaries().length; i += 1) {
        if (Math.abs(this.xOf(this.boundaries()[i]) - x) <= HIT_PX) { hb = i; break; }
      }
      if (hb !== this.hoverB) {
        this.hoverB = hb;
        cv.style.cursor = hb >= 0 ? "ew-resize" : "pointer";
        this.draw();
      }
    });

    const up = (e) => {
      if (!this.drag) return;
      const wasSeek = !!this.drag.seek;
      this.drag = null;
      try { cv.releasePointerCapture?.(e.pointerId); } catch (err) { /* 已释放 */ }
      if (wasSeek) {
        this.endScrub();
        this.draw();
        return;
      }
      this.clampAll();
      this.commit();
      this.renderList();
      this.updateRangeLabel();
      this.draw();
    };
    cv.addEventListener("pointerup", up);
    cv.addEventListener("pointercancel", up);

    cv.addEventListener("dblclick", (e) => {
      e.stopPropagation();
      if (!this.duration) return;
      const { t } = at(e);
      if (this.isMulti()) {
        const hit = this.segmentAtTime(t);
        if (!hit) return;
        this.setActive(hit.index);
        this.splitSegmentAt(hit.index, hit.local);
        return;
      }
      this.splitAt(t);
    });
  }

  /* ---------------- 导入：分段视频 / 批量参考图 / 分段提示词 ---------------- */

  async importVideos(mode) {
    const folder = mode === "folder";
    try {
      this.flash(folder ? t("选择分段视频文件夹…", "Select segment-video folder…") : t("选择分段视频（可多选）…", "Select segment videos (multi-select)…"));
      const pickedFiles = await pickBrowserFiles({
        accept: folder ? "" : VIDEO_ACCEPT,
        multiple: !folder,
        directory: folder,
      });
      if (!pickedFiles.length) return this.flash(t("已取消（没有选中视频）", "Cancelled (no video selected)"));
      let files = filterBrowserFiles(pickedFiles, VIDEO_EXTENSIONS);
      if (!files.length) return this.flash(t("没选中支持的视频文件", "No supported video files selected"));
      files = sortBrowserFiles(files).slice(0, MAX_CLIPS);

      const clips = [];
      const errors = [];
      for (let i = 0; i < files.length; i += 1) {
        const file = files[i];
        this.flash(t(`上传分段视频 ${i + 1}/${files.length}：${file.name}`, `Uploading segment video ${i + 1}/${files.length}: ${file.name}`));
        try {
          const up = await uploadToInput(api, file, "video", { probe: true });
          clips.push({
            path: String(up.path || ""),
            name: String(file.name || up.name || baseName(up.path)),
            duration: Number(up.duration) || 0,
          });
        } catch (err) {
          if (err?.code === "upload_route_missing") {
            if (!canFallbackToServerDialog()) return this.flash(uploadRouteMissingMessage());
            this.flash(t("服务端未更新，改用本机对话框…", "Server not updated; falling back to local dialog…"));
            const res = await api.fetchApi("/dogking-tools/import_videos", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ mode: folder ? "folder" : "files" }),
            });
            const data = await res.json();
            if (data?.error) return this.flash(t("导入失败：", "Import failed: ") + data.error);
            if (data?.canceled || data?.cancelled) return this.flash(t("已取消", "Cancelled"));
            if (!data?.clips?.length && !data?.errors?.length) return this.flash(t("已取消（没有选中视频）", "Cancelled (no video selected)"));
            this.applyClips(data?.clips || [], data?.errors || []);
            return;
          }
          errors.push(`${file.name || t("视频", "video")}${t("：", ": ")}${err?.message || err}`);
        }
      }
      if (!clips.length) {
        return this.flash(t("导入失败：", "Import failed: ") + (errors[0] || t("没有读到可用视频", "No usable videos")));
      }
      this.applyClips(clips, errors);
      for (const item of errors.slice(0, 5)) console.warn("[dogking-tools] 分段视频读取失败", item);
    } catch (err) {
      this.flash(t("导入分段视频失败：", "Failed to import segment videos: ") + err);
    }
  }

  applyClips(clips, errors = []) {
    const list = (clips || [])
      .map((clip) => ({
        path: String(clip?.path || "").trim(),
        name: String(clip?.name || "").trim() || baseName(clip?.path),
        duration: Math.max(0, Number(clip?.duration) || 0),
      }))
      .filter((clip) => clip.path && clip.duration > 0);
    if (!list.length) return this.flash(t("没读到可用的分段视频", "No usable segment videos found"));

    this.clips = list.slice(0, MAX_CLIPS);
    // 分段视频模式不用母片：视频路径清空，时间轴长度全由片段累加
    this.writeWidget("视频路径", "");
    this.loadedPath = "";
    this.loadingPath = "";
    this.masterDuration = 0;
    this.videoEl.dataset.dkPath = "";
    this.segments = this.clips.map((clip) => ({
      start: 0,
      end: Math.round(clip.duration * 1000) / 1000,
      prompt: "",
      images: [],
      video: clip.path,
      name: clip.name,
    }));
    this.active = 0;
    this.refOpen = -1;
    this.writeWidget("当前段", 1);
    this.writeClips();
    this.commit();
    this.recalcTimeline();
    this.refreshCanvas();
    this.renderList();
    this.promptFile = "";
    this.lastSig = "";
    if (this.promptEl) this.promptEl.textContent = t("未导入提示词文件", "No prompt file imported");
    this.nameEl.textContent = t(`分段视频 · ${this.clips.length} 段 · 总 ${fmt(this.duration)}`, `Segment videos · ${this.clips.length} segs · total ${fmt(this.duration)}`);
    this.updateRangeLabel();
    this.updateExecInfo();
    this.loadActiveClip();
    this.draw();
    const warn = errors.length ? t(`；${errors.length} 个文件读不了，详见控制台`, `; ${errors.length} file(s) unreadable, see console`) : "";
    this.flash(t(`已导入 ${this.clips.length} 段片段（总 ${this.duration.toFixed(2)}s）${warn}`, `Imported ${this.clips.length} segments (total ${this.duration.toFixed(2)}s)${warn}`));
    for (const item of errors.slice(0, 5)) console.warn("[dogking-tools] 片段读取失败", item);
  }

  async importPromptFile() {
    try {
      this.flush();
      const clips = this.clips.map((clip) => ({ path: clip.path, name: clip.name }));
      const picked = await pickBrowserFiles({ accept: PROMPT_ACCEPT, multiple: false });
      if (!picked.length) return this.flash(t("已取消", "Cancelled"));
      const files = filterBrowserFiles(picked, PROMPT_EXTENSIONS);
      if (!files.length) return this.flash(t("没选中支持的提示词文件", "No supported prompt file selected"));
      let path = "";
      try {
        const up = await uploadToInput(api, files[0], "prompt");
        path = String(up.path || "");
      } catch (err) {
        if (err?.code !== "upload_route_missing") {
          return this.flash(t("导入失败：", "Import failed: ") + (err?.message || err));
        }
        if (!canFallbackToServerDialog()) return this.flash(uploadRouteMissingMessage());
        this.flash(t("服务端未更新，改用本机对话框…", "Server not updated; falling back to local dialog…"));
      }
      const res = await api.fetchApi("/dogking-tools/import_prompt_file", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path, clips }),
      });
      const data = await res.json();
      if (data?.error) return this.flash(t("导入失败：", "Import failed: ") + data.error);
      if (data?.canceled || data?.cancelled) return this.flash(t("已取消", "Cancelled"));
      this.applyPromptData(data);
    } catch (err) {
      this.flash(t("导入分段提示词失败：", "Failed to import segment prompts: ") + err);
    }
  }

  /**
   * 把分段提示词文件落到面板上：
   * 1) 文件里每段自带参考图（refs_strict）→ 不再用全局参考图，逐段各装各的
   * 2) 老文件只有 refs.images → 仍然填全局槽位（图1~图6 就是 <Picture 1>~<Picture 6>）
   * 3) segments → 按 video 认到片段，再按片段顺序重排（同一片段的段必须连着）
   */
  applyPromptData(data) {
    const segsIn = Array.isArray(data?.segments) ? data.segments : [];
    if (!segsIn.length) return this.flash(t("提示词文件里没有分段", "No segments in the prompt file"));

    const warnings = [];
    const pushWarn = (text) => { if (text && !warnings.includes(text)) warnings.push(text); };

    // 任一段声明了自己的参考图 → 全局槽位全部清空，避免后端把全局图兜底给空段
    const perSegRefs = Boolean(data?.refs_strict) || segsIn.some(
      (item) => item?.refs_strict || item?.override || (Array.isArray(item?.images) && item.images.length),
    );

    // ---- 参考短边
    const shortIn = Number(data?.refs?.short);
    if (Number.isFinite(shortIn) && shortIn >= 0) {
      this.refShort = Math.min(Math.round(shortIn), 8192);
      this.writeWidget("参考短边", this.refShort);
    }

    // ---- 全局参考图
    if (perSegRefs) {
      this.globalRefs = [];
      this.writeRefs();
      this.renderGlobalRefs();
    } else {
      const pics = Array.isArray(data?.refs?.images) ? data.refs.images : [];
      if (pics.length) {
        const byName = new Map();
        for (const item of this.globalRefs || []) {
          const key = baseName(item).toLowerCase();
          if (key && !byName.has(key)) byName.set(key, item);
        }
        const slots = [];
        for (const pic of pics) {
          const slot = Number(pic?.slot) || 0;
          if (slot < 1 || slot > MAX_REFS) continue;
          let hit = String(pic?.path || "").trim();
          if (!hit || !pic?.exists) {
            const name = String(pic?.name || "").toLowerCase();
            hit = (name && byName.get(name)) || hit;
          }
          while (slots.length < slot - 1) slots.push("");
          if (hit) {
            slots[slot - 1] = hit;
          } else {
            pushWarn(t(`图${slot}（${pic?.name || "?"}）本机找不到，槽位留空`, `Image ${slot} (${pic?.name || "?"}) not found locally; slot left empty`));
          }
        }
        const clean = cleanPaths(slots, MAX_REFS);
        if (clean.length) {
          this.globalRefs = clean;
          this.writeRefs();
          this.renderGlobalRefs();
        }
      }
    }

    const multi = this.clips.length > 0;
    if (!multi && segsIn.some((item) => item.video || item.resolved_video)) {
      pushWarn(t("文件里写着片段文件名，但还没导入分段视频；先点「导入分段视频」再导入本文件，片段才会对上", "The file lists clip filenames but segment videos are not imported yet; click Import segment videos first, then import this file so clips match"));
    }
    const findClip = (key) => {
      const text = String(key || "").trim();
      if (!text) return null;
      const norm = normPath(text);
      return this.clips.find((clip) => normPath(clip.path) === norm)
        || this.clips.find((clip) => normPath(baseName(clip.path)) === normPath(baseName(text)))
        || null;
    };

    const buildSegment = (item, clip, start, end, withVideo = true) => {
      // 每段自带图优先；老文件才看 override 的 ref_images。strict 段即使 0 张也保持空，
      // 后端不会拿全局图补上。
      const own = Boolean(item?.refs_strict || item?.override);
      const raw = own
        ? (Array.isArray(item?.ref_images) && item.ref_images.length ? item.ref_images : item?.images)
        : [];
      const images = own ? cleanPaths(raw, MAX_REFS) : [];
      const seg = {
        start,
        end,
        prompt: String(item?.prompt || "").trim(),
        images,
        video: withVideo && clip ? clip.path : "",
        name: clip ? clip.name : String(item?.name || "").trim(),
      };
      if (own) seg.strict_refs = true;
      return seg;
    };

    const out = [];
    let skipped = 0;

    if (multi) {
      const buckets = new Map();
      for (const item of segsIn) {
        const key = String(item?.resolved_video || item?.video || "").trim();
        const clip = key ? findClip(key) : (this.clips.length === 1 ? this.clips[0] : null);
        if (!clip) { skipped += 1; continue; }
        if (!buckets.has(normPath(clip.path))) buckets.set(normPath(clip.path), { clip, items: [] });
        buckets.get(normPath(clip.path)).items.push(item);
      }

      for (const clip of this.clips) {
        const bucket = buckets.get(normPath(clip.path));
        if (!bucket) continue;
        const limit = Math.max(0, Number(clip.duration) || 0);
        const items = bucket.items;
        const hasTime = items.some((it) => Number(it.end) > Number(it.start) || Number(it.duration) > 0);

        if (!hasTime) {
          // 文件里没写时间：这条片段按段数均分
          const step = limit / items.length;
          items.forEach((item, i) => {
            out.push(buildSegment(item, clip, i * step, Math.min(limit, (i + 1) * step)));
          });
          continue;
        }

        let prevEnd = 0;
        for (const item of items.slice().sort((a, b) => (Number(a.start) || 0) - (Number(b.start) || 0))) {
          let start = Number(item.start);
          if (!Number.isFinite(start) || start < 0) start = prevEnd;
          let end = Number(item.end);
          if (!Number.isFinite(end) || end <= start) {
            end = start + Math.max(0, Number(item.duration) || 0);
          }
          start = Math.min(start, limit);
          end = Math.min(Math.max(end, start), limit);
          if (end - start < SEG_MIN / 2) { skipped += 1; continue; }
          prevEnd = end;
          out.push(buildSegment(item, clip, start, end));
        }
      }
    } else {
      // 单母片模式：时间就是母片上的绝对时间；段上不写 video，
      // 否则 isMulti() 会误判成分段视频模式，把绝对时间当片段内时间累加。
      const video = String(data?.video?.path || "").trim();
      if (video) {
        this.clips = [];
        this.writeClips();
        this.writeWidget("视频路径", video);
        this.masterDuration = 0;
        this.duration = 0;
        this.loadedPath = "";
        this.videoEl.dataset.dkPath = "";
      }
      let prevEnd = 0;
      for (const item of segsIn) {
        let start = Number(item.start);
        if (!Number.isFinite(start) || start < 0) start = prevEnd;
        let end = Number(item.end);
        if (!Number.isFinite(end) || end <= start) end = start + Math.max(0, Number(item.duration) || 0);
        if (end - start < SEG_MIN / 2) { skipped += 1; continue; }
        prevEnd = end;
        out.push(buildSegment(item, null, start, end, false));
      }
    }

    if (!out.length) return this.flash(t("没有一段能对上片段：检查提示词文件里的 video 字段", "No segment matches a clip: check the video field in the prompt file"));

    this.segments = out;
    this.active = 0;
    this.refOpen = -1;
    this.writeWidget("当前段", 1);
    this.recalcTimeline();
    this.commit();
    this.renderList();
    this.refreshCanvas();
    this.updateRangeLabel();
    this.updateExecInfo();

    if (multi) {
      this.nameEl.textContent = t(`分段视频 · ${this.clips.length} 段 · 总 ${fmt(this.duration)}`, `Segment videos · ${this.clips.length} segs · total ${fmt(this.duration)}`);
      this.loadActiveClip();
    } else {
      const path = String(this.readWidget("视频路径") || "").trim();
      if (path && this.videoEl.dataset.dkPath !== path) this.loadVideo(false);
    }
    this.draw();

    const file = baseName(String(data?.path || ""));
    if (this.promptEl) this.promptEl.textContent = file || t("已导入", "Imported");
    const extra = skipped ? t(`，${skipped} 段没对上片段/时间无效`, `; ${skipped} segment(s) unmatched / invalid time`) : "";
    this.flash(t(`已导入 ${out.length} 段提示词${file ? "（" + file + "）" : ""}${extra}`, `Imported ${out.length} segment prompts${file ? " (" + file + ")" : ""}${extra}`));
    for (const text of (data?.warnings || []).concat(warnings)) {
      console.warn("[dogking-tools] 分段提示词", text);
    }
    if (warnings.length) this.flash(t(`参考图有 ${warnings.length} 条要留意：${warnings[0]}`, `${warnings.length} reference-image note(s): ${warnings[0]}`));
  }

  /* ---------------- 分段操作 ---------------- */

  clampAll() {
    if (this.isMulti()) {
      // 分段视频模式：每段夹进它自己那条片段，不能按总时长夹
      const out = [];
      for (const seg of this.segments) {
        const limit = this.clipDurationOf(seg) || Math.max(0, Number(seg.end) || 0);
        const start = Math.max(0, Math.min(limit, Number(seg.start) || 0));
        const end = Math.max(0, Math.min(limit, Number(seg.end) || 0));
        if (end - start < MIN_GAP) continue;
        out.push({ ...seg, start, end });
      }
      this.segments = out;
      this.active = Math.max(0, Math.min(this.active, out.length - 1));
      this.recalcTimeline();
      return;
    }
    const d = this.duration || 0;
    if (!d) { this.segments = []; return; }
    const out = [];
    for (const seg of this.segments) {
      const start = Math.max(0, Math.min(d, Number(seg.start) || 0));
      const end = Math.max(0, Math.min(d, Number(seg.end) || 0));
      if (end - start < MIN_GAP) continue;
      out.push({ ...seg, start, end });
    }
    out.sort((a, b) => a.start - b.start);
    // 段与段之间的缝/重叠一并修掉
    for (let i = 1; i < out.length; i += 1) {
      const prev = out[i - 1];
      const cur = out[i];
      const mid = (prev.end + cur.start) / 2;
      prev.end = mid;
      cur.start = mid;
    }
    this.segments = out;
    this.active = Math.max(0, Math.min(this.active, out.length - 1));
  }

  setActive(idx) {
    if (idx < 0 || idx >= this.segments.length) return;
    this.active = idx;
    this.writeWidget("当前段", idx + 1);
    if (this.jumpInput) this.jumpInput.value = String(idx + 1);
    this.rows.forEach((row, i) => row.classList.toggle("active", i === idx));
    if (this.isMulti()) this.loadActiveClip();
    this.updateExecInfo();
    this.draw();
  }

  cutAtPlayhead() {
    if (!this.duration) return this.flash(this.isMulti() ? t("先导入分段视频", "Import segment videos first") : t("先选择视频", "Select a video first"));
    if (this.isMulti()) {
      const seg = this.segments[this.active];
      if (!seg) return;
      const local = Number(this.videoEl.currentTime) || Number(seg.start) || 0;
      return this.splitSegmentAt(this.active, local);
    }
    let pos = this.cursor;
    if (pos < 0) pos = Number(this.videoEl.currentTime) || 0;
    if (!this.segments.length) {
      this.segments = [{ start: 0, end: this.duration, prompt: "", images: [] }];
    }
    let idx = this.segments.findIndex((s) => pos > s.start && pos < s.end);
    if (idx < 0) idx = this.active;
    const seg = this.segments[idx];
    if (!seg || pos - seg.start < MIN_GAP || seg.end - pos < MIN_GAP) {
      pos = (seg.start + seg.end) / 2;
    }
    this.splitAt(pos);
  }

  splitAt(t) {
    if (!this.duration) return;
    if (!this.segments.length) {
      this.segments = [{ start: 0, end: this.duration, prompt: "", images: [] }];
    }
    const idx = this.segments.findIndex((s) => t > s.start + MIN_GAP && t < s.end - MIN_GAP);
    if (idx < 0) return this.flash(t("切点太靠近段边，拖开一点再切", "Cut too close to a segment edge; drag it away and retry"));
    const seg = this.segments[idx];
    const right = { start: t, end: seg.end, prompt: seg.prompt || "", images: (seg.images || []).slice() };
    seg.end = t;
    this.segments.splice(idx + 1, 0, right);
    this.active = idx + 1;
    this.cursor = t;
    this.commit();
    this.renderList();
    this.draw();
    this.updateRangeLabel();
  }

  /** 指定第 idx 段在「片段内时间 t」处切开（分段视频模式共用一条片段）。 */
  splitSegmentAt(idx, t) {
    const seg = this.segments[idx];
    if (!seg) return;
    const cut = Number(t) || 0;
    if (cut <= seg.start + MIN_GAP || cut >= seg.end - MIN_GAP) {
      return this.flash(t("切点太靠近段边，拖开一点再切", "Cut too close to a segment edge; drag it away and retry"));
    }
    const right = {
      start: cut,
      end: seg.end,
      prompt: seg.prompt || "",
      images: (seg.images || []).slice(),
      video: seg.video || "",
      name: seg.name || "",
    };
    seg.end = cut;
    this.segments.splice(idx + 1, 0, right);
    this.active = idx + 1;
    const span = this.spanOf(idx);
    this.cursor = (span?.t0 || 0) + (cut - seg.start);
    this.recalcTimeline();
    this.commit();
    this.renderList();
    this.updateRangeLabel();
    this.updateExecInfo();
    this.draw();
  }

  splitEvenly() {
    if (!this.duration) return this.flash(this.isMulti() ? t("先导入分段视频", "Import segment videos first") : t("先选择视频", "Select a video first"));
    const sec = Math.max(SEG_MIN, Number(this.secInput.value) || 5);

    if (this.isMulti()) {
      const clips = this.clips.length ? this.clips : clipsFromSegments(this.segments);
      const out = [];
      for (const clip of clips) {
        const total = Number(clip.duration) || 0;
        if (total <= 0) continue;
        const old = this.segments.filter((s) => s.video && normPath(s.video) === normPath(clip.path));
        const cuts = [0];
        for (let t = sec; t < total - SEG_MIN; t += sec) cuts.push(t);
        cuts.push(total);
        if (cuts.length > 2 && cuts[cuts.length - 1] - cuts[cuts.length - 2] < SEG_MIN) {
          cuts.splice(cuts.length - 2, 1);
        }
        for (let i = 0; i < cuts.length - 1; i += 1) {
          const start = cuts[i];
          const end = cuts[i + 1];
          const mid = (start + end) / 2;
          const prev = old.find((s) => mid >= s.start && mid < s.end);
          out.push({
            start,
            end,
            prompt: prev?.prompt || "",
            images: prev?.images ? prev.images.slice() : [],
            video: clip.path,
            name: clip.name || baseName(clip.path),
          });
        }
      }
      this.segments = out;
      this.active = 0;
      this.refOpen = -1;
      this.writeWidget("当前段", 1);
      this.recalcTimeline();
      this.commit();
      this.renderList();
      this.updateRangeLabel();
      this.updateExecInfo();
      this.loadActiveClip();
      this.draw();
      return;
    }

    const r = this.range();
    const span = Math.max(MIN_GAP, r.end - r.start);
    // 按「每段 sec 秒」切，最后一段收尾；不再把整段平均摊成 n 等份。
    const cuts = [r.start];
    for (let t = r.start + sec; t < r.end - SEG_MIN; t += sec) cuts.push(t);
    cuts.push(r.end);
    if (cuts.length > 2 && cuts[cuts.length - 1] - cuts[cuts.length - 2] < SEG_MIN) {
      cuts.splice(cuts.length - 2, 1);
    }
    const old = this.segments.slice();
    const out = [];
    for (let i = 0; i < cuts.length - 1; i += 1) {
      const start = cuts[i];
      const end = cuts[i + 1];
      const mid = (start + end) / 2;
      const prev = old.find((s) => mid >= s.start && mid < s.end);
      out.push({
        start,
        end,
        prompt: prev?.prompt || "",
        images: prev?.images ? prev.images.slice() : [],
      });
    }
    this.segments = out;
    this.active = 0;
    this.refOpen = -1;
    this.writeWidget("当前段", 1);
    this.commit();
    this.renderList();
    this.updateRangeLabel();
    this.draw();
  }

  deleteActive() {
    if (!this.segments.length) return;
    if (this.isMulti()) {
      // 片段是独立文件，删段不能把上一段拉长（会跨文件），直接移除
      const idx = Math.max(0, Math.min(this.active, this.segments.length - 1));
      this.segments.splice(idx, 1);
      this.active = Math.max(0, Math.min(idx, this.segments.length - 1));
      this.refOpen = -1;
      this.recalcTimeline();
      this.commit();
      this.renderList();
      this.updateRangeLabel();
      this.updateExecInfo();
      this.loadActiveClip();
      this.draw();
      return;
    }
    if (this.segments.length <= 1) {
      this.clearSegments();
      return;
    }
    const idx = Math.max(0, Math.min(this.active, this.segments.length - 1));
    const seg = this.segments[idx];
    if (idx === 0) {
      this.segments[1].start = seg.start;
    } else {
      this.segments[idx - 1].end = seg.end;
    }
    this.segments.splice(idx, 1);
    this.active = Math.max(0, Math.min(idx, this.segments.length - 1));
    this.refOpen = -1;
    this.commit();
    this.renderList();
    this.updateRangeLabel();
    this.draw();
  }

  clearSegments() {
    if (!this.duration && !this.isMulti()) return;
    if (this.isMulti()) {
      // 清空 = 每个片段恢复成「整条一段」，片段列表保留
      const clips = this.clips.length ? this.clips : clipsFromSegments(this.segments);
      this.segments = clips
        .map((clip) => ({
          start: 0,
          end: Math.max(MIN_GAP, Number(clip.duration) || 0),
          prompt: "",
          images: [],
          video: clip.path,
          name: clip.name || baseName(clip.path),
        }))
        .filter((seg) => seg.end > MIN_GAP);
      this.active = 0;
      this.refOpen = -1;
      this.writeWidget("当前段", 1);
      this.recalcTimeline();
      this.commit();
      this.renderList();
      this.updateRangeLabel();
      this.updateExecInfo();
      this.loadActiveClip();
      this.draw();
      return;
    }
    this.segments = [{ start: 0, end: this.duration, prompt: "", images: [] }];
    this.active = 0;
    this.refOpen = -1;
    this.writeWidget("当前段", 1);
    this.commit();
    this.renderList();
    this.updateRangeLabel();
    this.draw();
  }

  applyFullRange() {
    if (!this.isMulti() && !this.duration) return;
    if (this.isMulti()) {
      this.clearSegments();
      return;
    }
    if (!this.segments.length) {
      this.clearSegments();
      return;
    }
    this.segments[0].start = 0;
    this.segments[this.segments.length - 1].end = this.duration;
    this.refOpen = -1;
    this.commit();
    this.renderList();
    this.updateRangeLabel();
    this.draw();
  }

  /* ---------------- 段清单 ---------------- */

  renderList() {
    // 重建段行会清空滚动位置，点击段内参考图或增删图时保持当前浏览位置，避免跳回第一段
    const keepScroll = this.listEl.scrollTop;
    this.rows = [];
    this.listEl.innerHTML = "";
    if (!this.segments.length) {
      const empty = document.createElement("div");
      empty.className = "dk-vs-empty";
      empty.textContent = this.isMulti()
        ? t("还没有分段：点「清空」按每条片段建一段，或「自动等分」", "No segments yet: click Clear to make one segment per clip, or Auto split")
        : t("没有分段：先选视频，再点「自动等分」或双击时间轴加切点", "No segments: select a video, then click Auto split or double-click the timeline to add cuts");
      this.listEl.appendChild(empty);
      return;
    }

    this.segments.forEach((seg, i) => {
      const row = document.createElement("div");
      row.className = "dk-vs-row" + (i === this.active ? " active" : "");
      row.dataset.i = String(i);

      const head = document.createElement("div");
      head.className = "dk-vs-head";
      const title = document.createElement("span");
      title.className = "t";
      const dur = Math.max(0, (Number(seg.end) || 0) - (Number(seg.start) || 0));
      const tag = this.isMulti() && seg.name ? ` · ${this.shortName(seg.name)}` : "";
      title.textContent = `#${i + 1}${tag}  ${fmt(seg.start)} – ${fmt(seg.end)}  (${dur.toFixed(2)}s)`;
      const btnRef = document.createElement("button");
      btnRef.className = "dk-vs-refbtn" + (this.refOpen === i ? " on" : "");
      btnRef.textContent = t(`参考图 ${(seg.images || []).length}/6`, `Refs ${(seg.images || []).length}/6`);
      btnRef.title = t("这一段单独用一组参考图；留空就用全局", "This segment uses its own reference images; leave empty to use global");
      const btnDel = document.createElement("button");
      btnDel.className = "dk-vs-delbtn";
      btnDel.textContent = t("删除", "Delete");
      head.append(title, btnRef, btnDel);

      const prompt = document.createElement("textarea");
      prompt.className = "dk-vs-prompt";
      prompt.rows = estimateRows(seg.prompt);
      prompt.placeholder = t("本段提示词（留空用全局）", "Segment prompt (empty = global)");
      prompt.value = seg.prompt || "";
      prompt.addEventListener("pointerdown", (e) => e.stopPropagation());
      prompt.addEventListener("keydown", (e) => e.stopPropagation());
      prompt.addEventListener("input", () => {
        seg.prompt = prompt.value;
        fitTextarea(prompt);
        this.scheduleCommit();
      });
      prompt.addEventListener("focus", () => this.setActive(i));

      const refs = document.createElement("div");
      refs.className = "dk-vs-segrefs";
      refs.style.display = this.refOpen === i ? "flex" : "none";
      this.renderRefSlots(refs, seg.images || [], "segment", i);

      row.addEventListener("pointerdown", (e) => { e.stopPropagation(); this.setActive(i); });
      btnRef.addEventListener("click", (e) => {
        e.stopPropagation();
        this.refOpen = this.refOpen === i ? -1 : i;
        this.setActive(i);
        this.renderList();
      });
      btnDel.addEventListener("click", (e) => {
        e.stopPropagation();
        this.setActive(i);
        this.deleteActive();
      });

      row.append(head, prompt, refs);
      this.listEl.appendChild(row);
      this.rows.push(row);
      // 插进 DOM 才有宽度可量：建完立刻按内容定高，不用等用户点一下
      fitTextarea(prompt);
      if (!prompt.scrollHeight) requestAnimationFrame(() => fitTextarea(prompt));
    });
    this.listEl.scrollTop = keepScroll;
  }

  /* ---------------- 全局参考图（画在节点顶部空白区） ---------------- */

  /**
   * 和音频分段同一套做法：22 个输出口把节点顶部撑出一块空白，
   * DOM widget 的 top 被 litegraph 写死，挪不进去；这块直接用节点 canvas 画。
   */
  refGeometry() {
    const node = this.node;
    if (!node) return null;
    let bottom = Number(node.widgets_start_y);
    if (!Number.isFinite(bottom) || bottom < 120) {
      const first = (node.widgets || []).find((w) => w.name === "视频路径");
      bottom = Number(first?.last_y ?? first?.y);
    }
    if (!Number.isFinite(bottom) || bottom < 120) return null;

    const TITLE = globalThis.LiteGraph?.NODE_TITLE_HEIGHT ?? 30;
    const W = node.size[0];
    const pad = 12;
    const rightPad = 150;
    const cols = 3;
    const rows = 2;
    const gapX = 8;
    const gapY = 8;
    const MAX_CELL_W = 210;
    const MAX_CELL_H = 156;
    const availW = W - rightPad - pad * 2 - gapX * (cols - 1);
    const cellW = Math.max(60, Math.min(MAX_CELL_W, availW / cols));
    const headH = 34;
    const usable = bottom - (TITLE + headH) - 6;
    const cellH = Math.max(
      40,
      Math.min(cellW * 0.75, (usable - gapY * (rows - 1)) / rows, MAX_CELL_H),
    );
    const gridW = cellW * cols + gapX * (cols - 1);
    const x0 = pad + Math.max(0, (W - rightPad - pad * 2 - gridW) / 2);
    const top = TITLE + headH;
    return { TITLE, bottom, W, pad, rightPad, cols, rows, gapX, gapY, cellW, cellH, top, x0 };
  }

  refSlotRect(i) {
    const g = this.refGeometry();
    if (!g) return null;
    return {
      x: g.x0 + (i % g.cols) * (g.cellW + g.gapX),
      y: g.top + Math.floor(i / g.cols) * (g.cellH + g.gapY),
      w: g.cellW,
      h: g.cellH,
    };
  }

  refShortRect() {
    const g = this.refGeometry();
    if (!g) return null;
    const w = 104;
    const h = 18;
    return { x: g.W - g.rightPad - g.pad - w, y: g.top - 24, w, h };
  }

  refImage(path) {
    if (!this._refImgs) this._refImgs = new Map();
    const hit = this._refImgs.get(path);
    if (hit) return hit;
    const rec = { img: new Image(), ready: false };
    rec.img.onload = () => {
      rec.ready = true;
      this.refreshCanvas();
    };
    rec.img.onerror = () => {
      rec.ready = false;
      this.refreshCanvas();
    };
    const base = `/dogking-tools/image_file?thumb=1&path=${encodeURIComponent(path)}`;
    rec.img.src = typeof api?.apiURL === "function" ? api.apiURL(base) : base;
    this._refImgs.set(path, rec);
    return rec;
  }

  refreshCanvas() {
    this.node?.setDirtyCanvas?.(true, true);
  }

  drawRefsPanel(ctx) {
    const g = this.refGeometry();
    if (!g) return;
    const SANS = '"Inter", "HarmonyOS Sans SC", "PingFang SC", "Microsoft YaHei UI", system-ui, sans-serif';
    const MONO = 'ui-monospace, "Cascadia Mono", "JetBrains Mono", Consolas, monospace';
    const rr = (x, y, w, h, r) => {
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(x, y, w, h, r);
      else ctx.rect(x, y, w, h);
    };

    ctx.save();
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";

    // 标题行：暖色渐变方块 + 标题 + 计数胶囊
    const ty = g.top - 8;
    const dg = ctx.createLinearGradient(g.pad, ty - 9, g.pad + 8, ty - 1);
    dg.addColorStop(0, "#f0b45c");
    dg.addColorStop(1, "#ff86a8");
    ctx.fillStyle = dg;
    rr(g.pad, ty - 9, 8, 8, 3);
    ctx.fill();

    const titleX = g.pad + 13;
    ctx.fillStyle = "#dbe4f6";
    ctx.font = `bold 11px ${SANS}`;
    ctx.fillText(t("全局参考图", "Global reference images"), titleX, ty);
    const tw = ctx.measureText(t("全局参考图", "Global reference images")).width;

    const cntTxt = `${this.globalRefs.length}/${MAX_REFS}`;
    ctx.font = `600 9.5px ${MONO}`;
    const cw = ctx.measureText(cntTxt).width + 12;
    const cx = titleX + tw + 7;
    ctx.fillStyle = "rgba(255,255,255,0.055)";
    rr(cx, ty - 11, cw, 15, 7.5);
    ctx.fill();
    ctx.fillStyle = "#9fb2d2";
    ctx.textBaseline = "middle";
    ctx.fillText(cntTxt, cx + 6, ty - 3);
    ctx.textBaseline = "alphabetic";

    const sr = this.refShortRect();
    if (sr) {
      const txt = t(`短边 ${this.refShort} px`, `Short edge ${this.refShort} px`);
      ctx.font = `600 9.5px ${MONO}`;
      const pw = ctx.measureText(txt).width + 18;
      const px = sr.x + sr.w - pw;
      const py = g.top - 23;
      ctx.fillStyle = "rgba(240,180,92,0.10)";
      rr(px, py, pw, 18, 9);
      ctx.fill();
      ctx.strokeStyle = "rgba(240,180,92,0.30)";
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.fillStyle = "#ffd9a3";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(txt, px + pw / 2, py + 9.5);
      ctx.textAlign = "left";
      ctx.textBaseline = "alphabetic";
    }

    for (let i = 0; i < MAX_REFS; i += 1) {
      const r = this.refSlotRect(i);
      if (!r || r.y + r.h > g.bottom - 4) break;
      const path = this.globalRefs[i];

      rr(r.x, r.y, r.w, r.h, 8);

      if (path) {
        const rec = this.refImage(path);
        ctx.save();
        ctx.clip();
        ctx.fillStyle = "#0b0f18";
        ctx.fillRect(r.x, r.y, r.w, r.h);
        if (rec.ready && rec.img.naturalWidth) {
          const ir = rec.img.naturalWidth / rec.img.naturalHeight;
          const cr = r.w / r.h;
          let sw = rec.img.naturalWidth;
          let sh = rec.img.naturalHeight;
          if (ir > cr) sw = sh * cr;
          else sh = sw / cr;
          ctx.drawImage(
            rec.img,
            (rec.img.naturalWidth - sw) / 2,
            (rec.img.naturalHeight - sh) / 2,
            sw, sh,
            r.x, r.y, r.w, r.h,
          );
        }
        ctx.fillStyle = "rgba(6,9,15,0.10)";
        ctx.fillRect(r.x, r.y, r.w, r.h);
        ctx.restore();

        rr(r.x + 0.5, r.y + 0.5, r.w - 1, r.h - 1, 8);
        ctx.strokeStyle = "rgba(148,170,220,0.34)";
        ctx.lineWidth = 1;
        ctx.stroke();

        ctx.fillStyle = "rgba(6,9,15,0.74)";
        rr(r.x + 5, r.y + 5, 20, 16, 5);
        ctx.fill();
        ctx.fillStyle = "#e3edff";
        ctx.font = `600 10px ${MONO}`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(String(i + 1), r.x + 15, r.y + 13.5);

        ctx.fillStyle = "rgba(6,9,15,0.74)";
        rr(r.x + r.w - 22, r.y + 5, 17, 17, 5);
        ctx.fill();
        ctx.fillStyle = "#ff9cad";
        ctx.font = `600 12px ${MONO}`;
        ctx.fillText("×", r.x + r.w - 13.5, r.y + 14);

        ctx.textAlign = "left";
        ctx.textBaseline = "alphabetic";
      } else {
        ctx.fillStyle = "rgba(110,168,255,0.055)";
        ctx.fill();
        ctx.strokeStyle = "rgba(148,170,220,0.30)";
        ctx.lineWidth = 1;
        ctx.setLineDash([5, 4]);
        ctx.stroke();
        ctx.setLineDash([]);

        ctx.fillStyle = "#7f95bb";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.font = `300 15px ${MONO}`;
        ctx.fillText("＋", r.x + r.w / 2, r.y + r.h / 2 - 7);
        ctx.fillStyle = "#6c7f9f";
        ctx.font = `500 9.5px ${MONO}`;
        ctx.fillText(t(`图${i + 1}`, `Img ${i + 1}`), r.x + r.w / 2, r.y + r.h / 2 + 11);
        ctx.textAlign = "left";
        ctx.textBaseline = "alphabetic";
      }

      if (this._canvasDrag?.moved && this._canvasDrag.target === i) {
        ctx.strokeStyle = "rgba(110,168,255,0.95)";
        ctx.lineWidth = 2;
        rr(r.x + 1, r.y + 1, r.w - 2, r.h - 2, 8);
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  hitRef(pos) {
    const g = this.refGeometry();
    if (!g || !pos) return null;
    if (pos[1] <= g.TITLE || pos[1] >= g.bottom) return null;

    const sr = this.refShortRect();
    if (sr && pos[0] >= sr.x && pos[0] <= sr.x + sr.w &&
        pos[1] >= sr.y - 2 && pos[1] <= sr.y + sr.h) {
      return { kind: "short" };
    }

    for (let i = 0; i < MAX_REFS; i += 1) {
      const r = this.refSlotRect(i);
      if (!r || r.y + r.h > g.bottom - 4) break;
      if (pos[0] < r.x || pos[0] > r.x + r.w || pos[1] < r.y || pos[1] > r.y + r.h) {
        continue;
      }
      if (this.globalRefs[i]) {
        const dx = r.x + r.w - 22;
        const dy = r.y + 5;
        if (pos[0] >= dx && pos[0] <= dx + 17 && pos[1] >= dy && pos[1] <= dy + 17) {
          return { kind: "clear", index: i };
        }
        return { kind: "replace", index: i };
      }
      return { kind: "add", index: i };
    }
    return null;
  }

  onRefClick(hit) {
    if (!hit) return;
    if (hit.kind === "short") {
      // 短边已经做成节点 widget「参考短边」；画布上点一下仍然能改，改完写回 widget
      const v = window.prompt(
        t(
          "参考图短边（像素）：短边缩到这个值、长边等比；0 = 原图",
          "Reference short edge (px): scale the short edge to this value, keep aspect ratio; 0 = original",
        ),
        String(this.refShort || REF_SHORT_DEFAULT),
      );
      if (v === null) return;
      const n = Math.round(Number(v));
      if (!Number.isFinite(n)) return;
      this.refShort = Math.max(0, Math.min(n, 8192));
      this.writeWidget("参考短边", this.refShort);
      this.writeRefs();
      this.refreshCanvas();
      return;
    }
    if (hit.kind === "clear") {
      this.globalRefs.splice(hit.index, 1);
      this.writeRefs();
      this.refreshCanvas();
      this.renderList();
      return;
    }
    this.pickGlobalRefAt(hit.index);
  }

  async pickGlobalRefAt(index) {
    const replacing = Boolean(this.globalRefs[index]);
    const room = MAX_REFS - this.globalRefs.length + (replacing ? 1 : 0);
    if (room <= 0) return this.flash(t("全局参考图已经 6 张了", "Global reference images already at 6"));
    try {
      const picked = await pickImagePaths(api, {
        max: room,
        onProgress: (i, total, file) => this.flash(
          t(`上传中 ${i}/${total}：${file.name}`, `Uploading ${i}/${total}: ${file.name}`)),
      });
      const paths = cleanPaths(picked, room);
      if (!paths.length) return;
      this.globalRefs[index] = paths[0];
      const rest = paths.slice(1);
      this.globalRefs = cleanPaths(this.globalRefs.concat(rest));
      this.writeRefs();
      this.refreshCanvas();
      this.renderList();
      this.flash(t(`全局参考图 ${this.globalRefs.length}/${MAX_REFS} 张`, `Global refs ${this.globalRefs.length}/${MAX_REFS}`));
    } catch (err) {
      this.flash(t("选参考图失败：", "Failed to select reference images: ") + err);
    }
  }

  bindNodeCanvas() {
    const node = this.node;
    if (!node || node.__dkRefCanvas) return;
    node.__dkRefCanvas = true;

    const prevFg = node.onDrawForeground;
    node.onDrawForeground = function (ctx) {
      ctx.save();
      if (prevFg) prevFg.apply(this, arguments);
      ctx.restore();
      this.dkVideo?.drawRefsPanel(ctx);
    };

    const prevDown = node.onMouseDown;
    node.onMouseDown = function (e, localPos) {
      const dk = this.dkVideo;
      if (!dk) return prevDown ? prevDown.apply(this, arguments) : false;
      const hit = dk.hitRef(localPos);
      if (hit) {
        // 已有图：先按住，等松手判断是「点开替换」还是「拖到别的槽换顺序」
        if (hit.kind === "replace" && Array.isArray(localPos)) {
          dk._canvasDrag = {
            from: hit.index, start: localPos.slice(), last: localPos.slice(),
            moved: false, target: hit.index,
          };
          return true;
        }
        dk.onRefClick(hit);
        return true;
      }
      return prevDown ? prevDown.apply(this, arguments) : false;
    };

    // 节点自己不一定有 onMouseMove/onMouseUp 回调，拖拽用 window 捕获更稳。
    const onPointerMove = (e) => {
      const dk = node.dkVideo;
      const drag = dk?._canvasDrag;
      if (!drag) return;
      const pos = dk.canvasPosFromEvent(e);
      if (!pos) return;
      drag.last = pos;
      const dx = pos[0] - drag.start[0];
      const dy = pos[1] - drag.start[1];
      if (Math.abs(dx) + Math.abs(dy) > 4) drag.moved = true;
      if (drag.moved) {
        const target = dk.refSlotAt(pos);
        drag.target = target == null ? drag.from : target;
        dk.refreshCanvas();
        e.preventDefault();
      }
    };
    const onPointerUp = (e) => {
      const dk = node.dkVideo;
      const drag = dk?._canvasDrag;
      if (!drag) return;
      dk._canvasDrag = null;
      const pos = dk.canvasPosFromEvent(e) || drag.last;
      if (drag.moved) {
        const target = dk.refSlotAt(pos);
        dk.moveRef("global", -1, drag.from, target == null ? drag.from : target);
      } else {
        dk.onRefClick({ kind: "replace", index: drag.from });
      }
      dk.refreshCanvas();
    };
    window.addEventListener("pointermove", onPointerMove, true);
    window.addEventListener("pointerup", onPointerUp, true);
  }

  canvasPosFromEvent(e) {
    const node = this.node;
    if (!node || !e) return null;
    const canvas = node.graph?.canvas || globalThis.app?.canvas;
    if (!canvas) return null;
    let p = null;
    try {
      if (typeof canvas.convertEventToCanvasOffset === "function") {
        p = canvas.convertEventToCanvasOffset(e);
      }
    } catch (_) { /* 忽略 */ }
    if (!Array.isArray(p) && Array.isArray(canvas.mouse)) p = canvas.mouse;
    if (!Array.isArray(p)) return null;
    return [p[0] - node.pos[0], p[1] - node.pos[1]];
  }

  refSlotAt(pos) {
    if (!Array.isArray(pos)) return null;
    const g = this.refGeometry();
    if (!g) return null;
    for (let i = 0; i < MAX_REFS; i += 1) {
      const r = this.refSlotRect(i);
      if (!r || r.y + r.h > g.bottom - 4) break;
      if (pos[0] >= r.x && pos[0] <= r.x + r.w && pos[1] >= r.y && pos[1] <= r.y + r.h) return i;
    }
    return null;
  }

  renderGlobalRefs() {
    this.refreshCanvas();
  }

  renderRefSlots(container, paths, scope, segIndex) {
    container.innerHTML = "";
    for (let i = 0; i < MAX_REFS; i += 1) {
      const slot = document.createElement("div");
      slot.className = "dk-vs-slot";
      slot.title = paths[i] ? t(`${paths[i]}（拖动换顺序，单击换图，× 删除）`, `${paths[i]} (drag to reorder, click to replace, × to delete)`) : t("点这里加图", "Click to add image");
      slot.dataset.index = String(i);
      if (paths[i]) {
        const img = document.createElement("img");
        const base = `/dogking-tools/image_file?thumb=1&path=${encodeURIComponent(paths[i])}`;
        img.src = typeof api?.apiURL === "function" ? api.apiURL(base) : base;
        img.alt = "";
        img.draggable = false;
        slot.appendChild(img);

        const remove = document.createElement("button");
        remove.className = "dk-vs-slot-x";
        remove.textContent = "×";
        remove.title = t("移除这张参考图", "Remove this reference image");
        remove.draggable = false;
        remove.addEventListener("click", (e) => {
          e.stopPropagation();
          this.removeRef(scope, segIndex, i);
        });
        slot.appendChild(remove);

        slot.draggable = true;
        slot.style.cursor = "grab";

        slot.addEventListener("dragstart", (e) => {
          this._refDomDrag = { scope, segIndex, index: i };
          this._refDragEndAt = 0;
          e.dataTransfer.effectAllowed = "move";
          try { e.dataTransfer.setData("text/plain", String(i)); } catch (_) { /* 某些环境不允许 */ }
          slot.classList.add("dragging");
        });
        slot.addEventListener("dragend", () => {
          this._refDomDrag = null;
          this._refDragEndAt = Date.now();
          slot.classList.remove("dragging");
          container.querySelectorAll(".dk-vs-slot").forEach((x) => x.classList.remove("drag-over"));
        });
        slot.addEventListener("click", (e) => {
          e.stopPropagation();
          if (Date.now() - (this._refDragEndAt || 0) < 350) return;
          if (scope === "global") this.pickGlobalRefAt(i);
          else this.pickSegmentRefAt(segIndex, i);
        });
      } else {
        const plus = document.createElement("span");
        plus.className = "dk-vs-slot-plus";
        plus.textContent = "＋";
        slot.appendChild(plus);
        if (scope === "global") {
          const tag = document.createElement("span");
          tag.className = "dk-vs-slot-tag";
          tag.textContent = t(`图${i + 1}`, `Img ${i + 1}`);
          slot.appendChild(tag);
        }
        slot.addEventListener("click", (e) => {
          e.stopPropagation();
          this.pickRefs(scope, segIndex);
        });
      }

      // 拖到任意槽位（包括右侧空槽）都算换到该位置；空槽落到队尾
      slot.addEventListener("dragover", (e) => {
        const drag = this._refDomDrag;
        if (!drag || drag.scope !== scope || drag.segIndex !== segIndex) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        container.querySelectorAll(".dk-vs-slot").forEach((x) => x.classList.remove("drag-over"));
        slot.classList.add("drag-over");
      });
      slot.addEventListener("dragleave", () => slot.classList.remove("drag-over"));
      slot.addEventListener("drop", (e) => {
        const drag = this._refDomDrag;
        if (!drag || drag.scope !== scope || drag.segIndex !== segIndex) return;
        e.preventDefault();
        e.stopPropagation();
        const to = Math.min(i, Math.max(0, paths.length - 1));
        this._refDomDrag = null;
        this._refDragEndAt = Date.now();
        this.moveRef(scope, segIndex, drag.index, to);
      });
      container.appendChild(slot);
    }
  }

  async pickRefs(scope, segIndex) {
    const list = scope === "global"
      ? this.globalRefs
      : (this.segments[segIndex]?.images || []);
    const room = MAX_REFS - list.length;
    if (room <= 0) return this.flash(t("这一段已经 6 张了", "This segment already has 6 images"));
    try {
      const pickedPaths = await pickImagePaths(api, {
        max: room,
        onProgress: (i, total, file) => this.flash(
          t(`上传中 ${i}/${total}：${file.name}`, `Uploading ${i}/${total}: ${file.name}`)),
      });
      const picked = cleanPaths(pickedPaths, room);
      if (!picked.length) return;
      if (scope === "global") {
        this.globalRefs = cleanPaths(this.globalRefs.concat(picked));
        this.writeRefs();
        this.renderGlobalRefs();
      } else {
        const seg = this.segments[segIndex];
        if (!seg) return;
        seg.images = cleanPaths((seg.images || []).concat(picked));
        this.commit();
        this.renderList();
      }
      this.flash(t(`已加入 ${picked.length} 张参考图`, `Added ${picked.length} reference images`));
    } catch (err) {
      this.flash(t("选参考图失败：", "Failed to select reference images: ") + err);
    }
  }

  /** 单击段内已有图：直接选一张替换该槽位（不是删掉再加）。 */
  async pickSegmentRefAt(segIndex, index) {
    const seg = this.segments[segIndex];
    if (!seg) return;
    const replacing = Boolean((seg.images || [])[index]);
    const room = MAX_REFS - (seg.images || []).length + (replacing ? 1 : 0);
    if (room <= 0) return this.flash(t("这一段已经 6 张了", "This segment already has 6 images"));
    try {
      const pickedPaths = await pickImagePaths(api, {
        max: room,
        onProgress: (i, total, file) => this.flash(
          t(`上传中 ${i}/${total}：${file.name}`, `Uploading ${i}/${total}: ${file.name}`)),
      });
      const picked = cleanPaths(pickedPaths, room);
      if (!picked.length) return;
      const imgs = (seg.images || []).slice();
      imgs[index] = picked[0];
      seg.images = cleanPaths(imgs.concat(picked.slice(1)));
      this.commit();
      this.renderList();
      this.flash(t(`本段 图${index + 1} 已换`, `Segment image ${index + 1} replaced`));
    } catch (err) {
      this.flash(t("选参考图失败：", "Failed to select reference images: ") + err);
    }
  }

  removeRef(scope, segIndex, idx) {
    if (scope === "global") {
      this.globalRefs.splice(idx, 1);
      this.writeRefs();
      this.renderGlobalRefs();
    } else {
      const seg = this.segments[segIndex];
      if (!seg) return;
      (seg.images || []).splice(idx, 1);
      this.commit();
      this.renderList();
    }
  }

  /**
   * 参考图换顺序：从 from 拖到 to。
   * 段的图顺序就是 `<Picture N>` 的顺序，换完要立刻 commit，否则执行时还是旧顺序。
   */
  moveRef(scope, segIndex, from, to) {
    const list = scope === "global"
      ? this.globalRefs
      : (this.segments[segIndex]?.images || []);
    if (!Array.isArray(list) || from < 0 || from >= list.length) return;
    if (to < 0) to = 0;
    if (to >= list.length) to = list.length - 1;
    if (from === to) return;
    const [item] = list.splice(from, 1);
    list.splice(to, 0, item);
    if (scope === "global") {
      this.writeRefs();
      this.renderGlobalRefs();
      this.renderList();
      this.flash(t(`图${from + 1} → 图${to + 1}`, `Img ${from + 1} → Img ${to + 1}`));
    } else {
      this.commit();
      this.renderList();
      this.flash(t(`本段 图${from + 1} → 图${to + 1}`, `Segment Img ${from + 1} → Img ${to + 1}`));
    }
  }

  /* ---------------- 状态 ---------------- */

  updateRangeLabel() {
    const r = this.range();
    const mode = this.isMulti() ? t("分段视频", "Segments") : t("选区", "Range");
    this.rangeEl.textContent = t(`${mode} ${fmt(r.start)} – ${fmt(r.end)}  (${Math.max(0, r.end - r.start).toFixed(2)}s · ${this.segments.length} 段)`, `${mode} ${fmt(r.start)} – ${fmt(r.end)}  (${Math.max(0, r.end - r.start).toFixed(2)}s · ${this.segments.length} segs)`);
  }

  updateExecInfo() {
    const rawMode = String(this.readWidget("输出模式") || "顺序");
    const mode = rawMode === "单段" ? t("单段", "Single") : t("顺序", "Sequential");
    const autoRaw = this.readWidget("自动连续");
    const autoOn = autoRaw === true || String(autoRaw).toLowerCase() === "true" || Number(autoRaw) === 1;
    const idx = this.segments.length ? this.active + 1 : 0;
    const total = this.segments.length;
    const seg = this.segments[this.active];
    const cur = seg ? Math.max(0, Number(seg.end) - Number(seg.start)).toFixed(2) : "0.00";
    const refs = seg && seg.images && seg.images.length
      ? t(`${seg.images.length} 张段内参考图`, `${seg.images.length} segment refs`)
      : t("全局参考图", "Global reference images");
    const base = t(`${mode} · ${idx}/${total} 段 · 本段 ${cur}s · ${refs} · 自动连续 ${autoOn ? "开" : "关"}`, `${mode} · ${idx}/${total} segs · this ${cur}s · ${refs} · auto-continue ${autoOn ? "on" : "off"}`);
    const tail = this.isMulti() && seg?.name ? ` · ${this.shortName(seg.name)}` : "";
    this.execEl.textContent = base + tail;
    if (this.jumpInput && document.activeElement !== this.jumpInput) {
      this.jumpInput.value = String(idx || 1);
    }
    if (this.dotEl) this.dotEl.style.background = autoOn ? "#3ddc97" : "#6ea8ff";
  }

  /** 自动连续排队前比对：界面还是不是刚跑的那一套（视频名|段数）。 */
  executionSignature() {
    const path = String(this.readWidget("视频路径") || "").trim().replace(/^"+|"+$/g, "");
    const fallback = this.clips[0]?.path || "";
    return `${baseName(path || fallback)}|${this.segments.length}`;
  }

  /** 清掉顺序游标：下次从第 1 段开始（切点、提示词、已生成片段都不动）。 */
  async resetSequence() {
    const key = String(this.node.id ?? "");
    try {
      const res = await api.fetchApi("/dogking-tools/reset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ node: key }),
      });
      const data = await res.json();
      if (!data?.ok) return this.flash(data?.error || t("重置失败", "Reset failed"));
      this.active = 0;
      this.writeWidget("当前段", 1);
      this.renderList();
      this.updateExecInfo();
      this.loadActiveClip();
      this.draw();
      this.flash(this.segments.length ? t("已回到第 1 段 · 下次从 1 开始", "Back to segment 1 · next run starts at 1") : t("已清空顺序游标（还没有分段）", "Sequential cursor cleared (no segments yet)"));
    } catch (err) {
      this.flash(t("重置失败：", "Reset failed: ") + err);
    }
  }

  /** 把顺序游标设到面板填的那一段：下次执行从它开始，已生成的片段不动。 */
  async jumpSequence() {
    const total = this.segments.length;
    if (!total) return this.flash(t("还没有分段", "No segments yet"));
    const raw = Number.parseInt(this.jumpInput.value, 10);
    const seg = Math.min(Math.max(Number.isFinite(raw) ? raw : 1, 1), total);
    this.jumpInput.value = String(seg);
    try {
      const res = await api.fetchApi("/dogking-tools/reset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ node: String(this.node.id ?? ""), index: seg - 1 }),
      });
      const data = await res.json();
      if (!data?.ok) return this.flash(data?.error || t("跳转失败", "Jump failed"));
      this.setActive(seg - 1);
      this.updateExecInfo();
      this.flash(t(`已跳到第 ${seg} 段 · 下次从 ${seg} 开始`, `Jumped to segment ${seg} · next run starts at ${seg}`));
    } catch (err) {
      this.flash(t("跳转失败：", "Jump failed: ") + err);
    }
  }

  flash(text) {
    text = localizeBackendText(String(text || ""));
    this.flashEl.textContent = text;
    if (this.flashTimer) clearTimeout(this.flashTimer);
    this.flashTimer = setTimeout(() => {
      if (this.flashEl.textContent === String(text || "")) this.flashEl.textContent = "";
    }, 6000);
  }
}

/* ==================================================================== 续接开关 */

/**
 * 「续接开关」关掉时，把「续接帧数」这一行真的收成 0 高：
 * 只设 hidden 不够，旧版 litegraph 仍会按 computeSize 留一条空行。
 * 开关重新打开时恢复原 computeSize，值本身一直在，不会被清掉。
 */
function syncContinuationWidgets(node) {
  const switchW = (node.widgets || []).find((w) => w.name === "续接开关");
  const frameW = (node.widgets || []).find((w) => w.name === "续接帧数");
  if (!switchW || !frameW) return;

  if (!frameW.__dkOrigComputeSize) {
    frameW.__dkOrigComputeSize = frameW.computeSize;
    frameW.__dkOrigLayoutSize = frameW.computeLayoutSize;
    frameW.__dkOrigType = frameW.type;
  }

  const raw = switchW.value;
  const on = raw === true || raw === 1 || String(raw).toLowerCase() === "true";
  if (on) {
    frameW.type = frameW.__dkOrigType || "INT";
    frameW.computeSize = frameW.__dkOrigComputeSize || ((width) => [width || 0, 20]);
    if (frameW.__dkOrigLayoutSize) frameW.computeLayoutSize = frameW.__dkOrigLayoutSize;
    else delete frameW.computeLayoutSize;
  } else {
    frameW.type = "dogkingHidden";
    frameW.computeSize = () => [0, 0];
    frameW.computeLayoutSize = () => ({ minHeight: 0, minWidth: 0 });
  }

  try {
    const need = node.computeSize();
    const h = Number(need?.[1]) || 0;
    if (h > 0) node.setSize([node.size[0], h]);
  } catch (err) { /* 节点还没完成布局 */ }
  node.setDirtyCanvas?.(true, true);
}

/* ==================================================================== 注册 */

if (app && api) {
  app.registerExtension({
    name: "dogking.tools.videoSplit",

    async beforeRegisterNodeDef(nodeType, nodeData) {
      if (nodeData.name !== NODE_NAME) return;
      injectStyles();

      const onNodeCreated = nodeType.prototype.onNodeCreated;
      nodeType.prototype.onNodeCreated = function () {
        const ret = onNodeCreated?.apply(this, arguments);
        const node = this;

        // 旧工作流没有版本标记：读盘时先按旧顺序把 widgets_values 搬回新顺序。
        // 新工作流序列化时写 v3，之后就不再搬。
        const prevConfigure = node.configure;
        node.configure = function (info) {
          try {
            if (info && Array.isArray(info.widgets_values)
                && info.properties?.dogking_widget_order !== "v3") {
              const source = info.properties?.dogking_widget_order === "v2"
                ? WIDGET_ORDER_V2
                : legacyWidgetOrder(info.widgets_values.length);
              info.widgets_values = remapLegacyWidgetValues(node, info.widgets_values, source);
              info.properties = Object.assign({}, info.properties, { dogking_widget_order: "v3" });
            }
          } catch (err) { /* 搬不动就按 ComfyUI 原逻辑读 */ }
          return prevConfigure?.apply(this, arguments);
        };
        const prevSerialize = node.serialize;
        node.serialize = function () {
          const data = prevSerialize?.apply(this, arguments) || {};
          data.properties = Object.assign({}, data.properties, { dogking_widget_order: "v3" });
          return data;
        };

        // 内部字段：值照常提交，但节点上不显示
        for (const name of ["分段数据", "参考图数据", t("全局提示词", "Global prompt"), "分段视频数据"]) {
          const w = (node.widgets || []).find((x) => x.name === name);
          if (!w) continue;
          w.type = "dogkingHidden";
          if (w.options) w.options.multiline = false;
          w.computeSize = (width) => [width || 0, 0];
          w.computeLayoutSize = () => ({ minHeight: 0, minWidth: 0 });
          w.serializeValue = () => w.value || "";
        }

        const mount = document.createElement("div");
        const panelWidget = node.addDOMWidget("视频分段", "dkVideoSplit", mount, {
          serialize: false,
          hideOnZoom: false,
          getHeight: () => PANEL_HEIGHT,
          getValue: () => "",
          setValue: () => {},
        });
        if (panelWidget) panelWidget.serialize = false;

        node.dkVideo = new VideoSplitPanel(node, mount);
        node.dkVideo.bindNodeCanvas();
        // 节点本体 + 原生参数控件统一成与面板一致的深蓝玻璃皮肤（只改绘制，不动交互与取值）
        skinGlassNode(node, {
          accent: "#f0b45c",
          accent2: "#ff86a8",
          placeholders: { "视频路径": t("未选择视频（可点面板「选择视频」）", "No video selected (click Select video on the panel)") },
        });
        ensureOutputs(node, nodeData);
        syncContinuationWidgets(node);

        const prevOnResize = node.onResize;
        node.onResize = function () {
          this.setDirtyCanvas?.(true, true);
          prevOnResize?.apply(this, arguments);
        };

        const hook = (name, fn) => {
          const w = (node.widgets || []).find((x) => x.name === name);
          if (!w) return;
          const prev = w.callback;
          w.callback = function () {
            const r = prev?.apply(this, arguments);
            try { fn(node, arguments[0]); } catch (err) { /* 面板已销毁 */ }
            return r;
          };
        };
        hook("输出模式", () => node.dkVideo?.updateExecInfo());
        // 手动改「视频路径」= 切回单母片，片段列表必须被覆盖清掉
        hook("视频路径", (n, value) => {
          const p = n.dkVideo;
          if (!p || !String(value || "").trim() || !p.isMulti()) return;
          p.clips = [];
          p.writeClips();
          p.segments = [];
          p.active = 0;
          p.writeWidget("当前段", 1);
          p.commit();
          p.promptFile = "";
          if (p.promptEl) p.promptEl.textContent = t("未导入提示词文件", "No prompt file imported");
          p.lastSig = "";
          p.loadVideo(true);
        });
        hook("自动连续", () => node.dkVideo?.updateExecInfo());
        hook("比例", (n) => {
          syncResolutionTierOptions(n);
          n.dkVideo?.updateExecInfo();
        });
        hook("放大倍率", (n) => {
          syncResolutionTierOptions(n);
          n.dkVideo?.updateExecInfo();
        });
        loadResolutionPresets().then(() => syncResolutionTierOptions(node));
        // 参考短边：widget 是唯一真源，画布上的「短边 N px」跟着它走
        hook("参考短边", (n, value) => {
          const p = n.dkVideo;
          if (!p) return;
          const num = Number(value);
          p.refShort = Number.isFinite(num) ? Math.max(0, Math.min(Math.round(num), 8192)) : REF_SHORT_DEFAULT;
          p.writeRefs();
          p.refreshCanvas();
          p.updateExecInfo();
        });
        // 续接开关：关闭时隐藏「续接帧数」，重新打开恢复
        hook("续接开关", () => syncContinuationWidgets(node));
        hook("当前段", (n, value) => {
          const p = n.dkVideo;
          if (!p) return;
          const idx = Math.max(0, Math.round(Number(value) || 1) - 1);
          if (idx !== p.active) p.setActive(idx);
        });
        // 和 VHS「加载视频（路径）」一样：直接改路径就自动读，不用先点“选择视频”。
        hook("视频路径", (n, value) => {
          const p = n.dkVideo;
          if (!p) return;
          if (p.pathTimer) clearTimeout(p.pathTimer);
          p.pathTimer = setTimeout(() => {
            const next = String(value || "").trim();
            if (!next) {
              p.loadVideo(false);
              return;
            }
            if (next === p.loadedPath || next === p.loadingPath) return;
            p.loadVideo(true);
          }, 550);
        });

        setTimeout(() => {
          try {
            if (node.size[0] < 960) node.setSize([960, node.size[1]]);
          } catch (err) { /* 忽略 */ }
        }, 0);
        return ret;
      };

      const onConfigure = nodeType.prototype.onConfigure;
      nodeType.prototype.onConfigure = function () {
        const r = onConfigure?.apply(this, arguments);
        ensureOutputs(this, nodeData);
        setTimeout(() => {
          if (this.dkVideo) this.dkVideo.restore();
          syncContinuationWidgets(this);
          loadResolutionPresets().then(() => {
            syncResolutionTierOptions(this);
            this.setDirtyCanvas?.(true, true);
          });
          try {
            const need = this.computeSize();
            if (need[1] > this.size[1]) this.setSize([Math.max(960, this.size[0]), need[1]]);
          } catch (err) { /* 忽略 */ }
        }, 0);
        return r;
      };

      const onExecuted = nodeType.prototype.onExecuted;
      nodeType.prototype.onExecuted = function (message) {
        onExecuted?.apply(this, arguments);
        const idx = message?.dogking_index?.[0];
        if (this.dkVideo && Number.isFinite(idx)) {
          this.dkVideo.setActive(Number(idx) - 1);
          this.dkVideo.updateExecInfo();
        }
        // 记下这次跑的项目指纹：自动连续排队前要比对，界面换过就不排
        const sig = message?.dogking_sig?.[0];
        if (this.dkVideo && typeof sig === "string" && sig) this.dkVideo.lastSig = sig;
        this.setDirtyCanvas?.(true, true);
      };
    },
  });

  function ensureOutputs(node, nodeData) {
    const types = nodeData?.output;
    if (!node || !Array.isArray(types) || !Array.isArray(node.outputs)) return;
    const names = nodeData.output_name || [];

    // 节点输出口变少时（20 口 -> 21 口改版、去掉二采宽高），
    // 旧画布里多出来的空输出口要真的删掉，不能只靠加口。
    while (node.outputs.length > types.length) {
      const last = node.outputs[node.outputs.length - 1];
      if (Array.isArray(last?.links) && last.links.length) break;
      if (typeof node.removeOutput === "function") node.removeOutput(node.outputs.length - 1);
      else node.outputs.pop();
    }

    while (node.outputs.length < types.length) {
      const i = node.outputs.length;
      node.addOutput(String(names[i] || `out${i}`), types[i] || "IMAGE", {});
    }

    // 老工作流保留下来的槽位名字也要对齐服务端，避免出现
    // 「二采像素」和旧「二采高 / 二采像素」同时挂在右边的残影。
    node.outputs.forEach((output, i) => {
      const name = names[i];
      if (name) output.name = String(name);
      if (name) output.localized_name = String(name);
      if (name) output.label = String(name);
      if (types[i]) output.type = types[i];
    });
    node.setDirtyCanvas?.(true, true);
  }

  // 自动连续：后端每跑完一段发一次「还要不要排下一段」，这里负责真的排。
  // 和音频分段同一套：先比项目指纹，界面换过项目/重新分段就不接着排。
  api.addEventListener(EVENT_VIDEO_NEXT, (event) => {
    const detail = event?.detail || {};
    if (!detail.should_continue) return;
    const panel = findPanelByKey(detail.node);
    if (!panel || panel.pendingNext) return;
    if (panel.lastSig && panel.lastSig !== panel.executionSignature()) {
      panel.lastSig = "";
      panel.flash(t("界面已改动（换了视频或重新分段），自动连续已暂停 —— 点运行继续", "UI changed (new video or re-segmented); auto-continue paused — click Run to resume"));
      return;
    }
    panel.pendingNext = true;
    const next = Math.max(1, Math.min(Number(detail.index) || 1, Number(detail.total) || 1));
    const clear = () => {
      panel.pendingNext = false;
      api.removeEventListener("execution_success", onOk);
      api.removeEventListener("execution_error", onErr);
      api.removeEventListener("execution_interrupted", onInt);
    };
    const onOk = () => {
      clear();
      if (panel.jumpInput) panel.jumpInput.value = String(next);
      // 顺序模式游标是后端状态：同一条 prompt 再排一次就是下一段
      setTimeout(() => {
        try { app.queuePrompt(0, 1); } catch (err) { /* 队列已忙 */ }
      }, 150);
    };
    const onErr = () => {
      clear();
      panel.flash(t("自动连续：这一段失败，已停下（修完用「跳到」从这段重来）", "Auto-continue: this segment failed and stopped (fix it, then use Jump to retry from here)"));
    };
    const onInt = () => { clear(); };
    api.addEventListener("execution_success", onOk);
    api.addEventListener("execution_error", onErr);
    api.addEventListener("execution_interrupted", onInt);
  });

  function findPanelByKey(key) {
    const target = String(key ?? "");
    if (!target) return null;
    for (const node of app.graph?._nodes || []) {
      if (String(node.id ?? "") !== target) continue;
      if (node.dkVideo) return node.dkVideo;
    }
    return null;
  }

  // 排队前把还没失焦的提示词落盘
  const origQueuePrompt = typeof app.queuePrompt === "function" ? app.queuePrompt.bind(app) : null;
  if (origQueuePrompt) {
    app.queuePrompt = function (...args) {
      // 必须带着 p 调用，不能把方法取出来再调：那样 this 会丢，读 p.globalPromptEl 就炸
      LIVE_PANELS.forEach((p) => {
        if (p.flushCommit) p.flushCommit();
        else p.flush?.();
        // 排队这一刻就把项目指纹钉住。等执行完再记就晚了：
        // 换过视频后第一次跑，lastSig 还是上一个项目的，自动连续会被误判成
        // “界面已改动”而停掉。
        try { p.lastSig = p.executionSignature(); } catch (err) { /* 忽略 */ }
      });
      return origQueuePrompt(...args);
    };
  }
}
