/**
 * dogking-tools：给带 DOM 玻璃面板的节点统一「节点本体 + 原生控件」皮肤。
 *
 * 背景：ComfyUI 的原生 widget（combo / toggle / number / text）是 litegraph 直接画在
 * 节点 canvas 上的灰色胶囊，跟下方 `.dk-*` 的深蓝玻璃面板放在一起很割裂。
 * 这里只改「画成什么样 + 行高」：
 *   1. `onDrawBackground`：把节点底色刷成和面板一致的蓝紫径向光晕 + 深蓝渐变；
 *   2. `drawTitleBarBackground` / `drawTitleBox`：标题栏改成深蓝玻璃条 + 渐变高光线 + 渐变小方块；
 *   3. 给每个可见的原生 widget 挂一个 `widget.draw(ctx, node, width, y, height, low)`
 *      （1.61 前端 `drawWidgets` 原生支持该回调），画成统一的一行玻璃条；
 *   4. 包一层 `widget.computeSize` 把行高抬到 ROW_H：
 *      前端 `_arrangeWidgets` 按 `computeSize(width)[1] + NODE_WIDGET_GAP` 排 y 与命中区，
 *      所以点击 / 拖数值 / toggle / combo 菜单的命中区会自动跟着变高。
 *
 * 🔴 不碰 `widget.type` / `widget.value` / 回调，也不改 `y`：
 * 行高交给 litegraph 自己排，点击、拖拽数值、滚轮改 combo、toggle 切换、文本编辑浮层全部仍走原逻辑。
 */

import { t } from "./i18n.js";

const SANS = '"Inter", "HarmonyOS Sans SC", "PingFang SC", "Microsoft YaHei UI", system-ui, sans-serif';
const MONO = 'ui-monospace, "Cascadia Mono", "JetBrains Mono", Consolas, monospace';
const INSET = 10;
const ROW_H = 28;

function rr(ctx, x, y, w, h, r) {
  ctx.beginPath();
  if (typeof ctx.roundRect === "function") ctx.roundRect(x, y, w, h, r);
  else ctx.rect(x, y, w, h);
}

function hexA(hex, a) {
  const h = String(hex || "").replace("#", "");
  if (h.length !== 6) return `rgba(110,168,255,${a})`;
  const n = parseInt(h, 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

function fitEllipsis(ctx, text, maxW) {
  if (maxW <= 0) return "";
  if (ctx.measureText(text).width <= maxW) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const cand = `…${text.slice(mid)}`;
    if (ctx.measureText(cand).width <= maxW) hi = mid;
    else lo = mid + 1;
  }
  const out = `…${text.slice(lo)}`;
  return ctx.measureText(out).width <= maxW ? out : "";
}

function decimalsOf(n) {
  if (!Number.isFinite(n) || n <= 0) return null;
  const s = String(n);
  if (s.includes("e-")) return Number(s.split("e-")[1]);
  const d = s.split(".")[1];
  return d ? d.length : 0;
}

function fmtNumber(w) {
  const v = w.value;
  if (typeof v !== "number" || !Number.isFinite(v)) return String(v ?? "");
  const r = decimalsOf(w.options?.round);
  if (r != null && r > 0) return v.toFixed(r);
  if (!Number.isInteger(v)) return String(Number(v.toFixed(4)));
  return String(v);
}

function isOn(v) {
  return v === true || v === 1 || String(v).toLowerCase() === "true" || v === "开";
}

/** 画一行玻璃条底 */
function rowBg(ctx, x, y, w, hover) {
  rr(ctx, x, y, w, ROW_H, 9);
  const g = ctx.createLinearGradient(0, y, 0, y + ROW_H);
  g.addColorStop(0, hover ? "rgba(255,255,255,0.085)" : "rgba(255,255,255,0.05)");
  g.addColorStop(1, hover ? "rgba(255,255,255,0.04)" : "rgba(255,255,255,0.018)");
  ctx.fillStyle = g;
  ctx.fill();
  ctx.lineWidth = 1;
  ctx.strokeStyle = hover ? "rgba(148,170,220,0.36)" : "rgba(148,170,220,0.15)";
  ctx.stroke();
}

/** 画右侧的内嵌深色数值框（number / text 共用） */
function inputBox(ctx, x, y, w, h) {
  rr(ctx, x, y, w, h, 7);
  ctx.fillStyle = "#0a0e16";
  ctx.fill();
  ctx.lineWidth = 1;
  ctx.strokeStyle = "rgba(148,170,220,0.20)";
  ctx.stroke();
}

function paintCombo(ctx, w, cy, rightX, accent) {
  const val = String(w.value ?? "");
  const maxW = Math.max(60, rightX - 20 - 160);
  ctx.font = `600 12.5px ${SANS}`;
  const txt = (() => {
    if (ctx.measureText(val).width <= maxW) return val;
    let lo = 0;
    let hi = val.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (ctx.measureText(val.slice(0, mid) + "…").width <= maxW) lo = mid + 1;
      else hi = mid;
    }
    return val.slice(0, Math.max(0, lo - 1)) + "…";
  })();
  const tw = ctx.measureText(txt).width;
  const pillW = Math.max(52, tw + 26);
  const pillH = 22;
  const px = rightX - pillW;
  const py = cy - pillH / 2;
  rr(ctx, px, py, pillW, pillH, 11);
  ctx.fillStyle = "rgba(110,168,255,0.10)";
  ctx.fill();
  ctx.lineWidth = 1;
  ctx.strokeStyle = "rgba(110,168,255,0.30)";
  ctx.stroke();
  ctx.fillStyle = "#d6e4ff";
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText(txt, px + 10, cy + 0.5);
  // 下拉小三角
  const ax = px + pillW - 11;
  ctx.beginPath();
  ctx.moveTo(ax - 3.2, cy - 1.6);
  ctx.lineTo(ax + 3.2, cy - 1.6);
  ctx.lineTo(ax, cy + 2.6);
  ctx.closePath();
  ctx.fillStyle = "#7f95bb";
  ctx.fill();
}

function paintToggle(ctx, w, cy, rightX, accent) {
  const on = isOn(w.value);
  const swW = 36;
  const swH = 20;
  const sx = rightX - swW;
  const sy = cy - swH / 2;
  ctx.font = `600 11.5px ${MONO}`;
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  ctx.fillStyle = on ? accent : "#7f90ab";
  ctx.fillText(on ? t("开", "On") : t("关", "Off"), sx - 8, cy + 0.5);
  rr(ctx, sx, sy, swW, swH, swH / 2);
  ctx.fillStyle = on ? hexA(accent, 0.22) : "rgba(148,170,220,0.10)";
  ctx.fill();
  ctx.lineWidth = 1;
  ctx.strokeStyle = on ? hexA(accent, 0.58) : "rgba(148,170,220,0.28)";
  ctx.stroke();
  const knobR = 6.6;
  const kx = on ? sx + swW - knobR - 3.2 : sx + knobR + 3.2;
  ctx.beginPath();
  ctx.arc(kx, cy, knobR, 0, Math.PI * 2);
  ctx.fillStyle = on ? accent : "#8a9bb8";
  ctx.fill();
  if (on) {
    // 一点点高光让圆点不死板
    ctx.beginPath();
    ctx.arc(kx - 1.6, cy - 1.7, 2, 0, Math.PI * 2);
    ctx.fillStyle = "rgba(255,255,255,0.35)";
    ctx.fill();
  }
}

function paintNumber(ctx, w, cy, rightX) {
  const txt = fmtNumber(w);
  ctx.font = `600 12px ${MONO}`;
  const tw = ctx.measureText(txt).width;
  const boxW = Math.max(46, tw + 20);
  const bx = rightX - boxW;
  const by = cy - 11;
  inputBox(ctx, bx, by, boxW, 22);
  ctx.fillStyle = "#dce7fb";
  ctx.font = `600 12px ${MONO}`;
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  ctx.fillText(txt, rightX - 9, cy + 0.5);
}

function paintText(ctx, w, cy, rightX, labelX, labelW, placeholder) {
  const val = String(w.value ?? "");
  const boxX = Math.min(rightX - 100, labelX + labelW + 12);
  const boxW = rightX - boxX;
  if (boxW < 50) {
    ctx.font = `500 12px ${MONO}`;
    ctx.fillStyle = "#94a3c0";
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    ctx.fillText(fitEllipsis(ctx, val || placeholder, Math.max(30, rightX - labelX - labelW - 16)), rightX, cy + 0.5);
    return;
  }
  const by = cy - 11;
  inputBox(ctx, boxX, by, boxW, 22);
  ctx.save();
  rr(ctx, boxX + 1, by + 1, boxW - 2, 20, 6);
  ctx.clip();
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  if (!val) {
    ctx.font = `500 12px ${SANS}`;
    ctx.fillStyle = "#54627f";
    ctx.fillText(placeholder, rightX - 9, cy + 0.5);
  } else {
    ctx.font = `500 12px ${MONO}`;
    ctx.fillStyle = "#d6e2f7";
    const shown = fitEllipsis(ctx, val, boxW - 18);
    ctx.fillText(shown, rightX - 9, cy + 0.5);
  }
  ctx.restore();
}

function paintWidget(ctx, node, w, kind, width, y, height, lowQuality, accent, opts) {
  const W = Number(width) || node.size?.[0] || 300;
  const rowX = INSET;
  const rowW = Math.max(60, W - INSET * 2);
  const cy = y + ROW_H / 2;
  const rightX = W - INSET - 8;
  const labelX = rowX + 12;

  const hover = node.mouseOver?.overWidget === w;
  ctx.save();
  rowBg(ctx, rowX, y + 0.5, rowW, hover);

  if (lowQuality) {
    // 缩得很小时只留条与关键色块，避免糊字
    if (kind === "toggle") {
      const on = isOn(w.value);
      rr(ctx, rightX - 36, cy - 10, 36, 20, 10);
      ctx.fillStyle = on ? hexA(accent, 0.55) : "rgba(148,170,220,0.22)";
      ctx.fill();
    }
    ctx.restore();
    return;
  }

  // 左侧标签
  ctx.font = `500 13px ${SANS}`;
  ctx.fillStyle = "#a7b8d4";
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText(String(w.name ?? ""), labelX, cy + 0.5);

  if (kind === "combo") {
    paintCombo(ctx, w, cy, rightX, accent);
  } else if (kind === "toggle") {
    paintToggle(ctx, w, cy, rightX, accent);
  } else if (kind === "number") {
    paintNumber(ctx, w, cy, rightX);
  } else if (kind === "text") {
    const lw = ctx.measureText(String(w.name ?? "")).width;
    paintText(ctx, w, cy, rightX, labelX, lw, opts.placeholders?.[w.name] || t("未选择文件", "No file selected"));
  }
  ctx.restore();
}

function paintBody(ctx, node) {
  if (node.flags?.collapsed || node.collapsed) return;
  const W = node.size?.[0] || 300;
  const H = node.size?.[1] || 200;
  ctx.save();
  rr(ctx, 0, 0, W, H, 10);
  const base = ctx.createLinearGradient(0, 0, 0, H);
  base.addColorStop(0, "#161d2e");
  base.addColorStop(0.35, "#111726");
  base.addColorStop(1, "#0c111b");
  ctx.fillStyle = base;
  ctx.fill();

  ctx.save();
  rr(ctx, 0, 0, W, H, 10);
  ctx.clip();
  // 蓝紫光晕必须铺满整块节点再靠渐变自己衰减到 0：
  // 之前按 680×460 的矩形 fillRect 会把光晕硬切出一条竖/横分界线（宽节点上尤其明显）。
  const g1 = ctx.createRadialGradient(0, 0, 0, 0, 0, Math.max(W * 0.85, 380));
  g1.addColorStop(0, "rgba(80,120,255,0.18)");
  g1.addColorStop(0.5, "rgba(80,120,255,0.05)");
  g1.addColorStop(1, "rgba(80,120,255,0)");
  ctx.fillStyle = g1;
  ctx.fillRect(0, 0, W, H);

  const g2 = ctx.createRadialGradient(W, 0, 0, W, 0, Math.max(W * 0.7, 360));
  g2.addColorStop(0, "rgba(160,110,255,0.14)");
  g2.addColorStop(0.55, "rgba(160,110,255,0)");
  ctx.fillStyle = g2;
  ctx.fillRect(0, 0, W, H);
  ctx.restore();

  rr(ctx, 0.5, 0.5, W - 1, H - 1, 9);
  ctx.lineWidth = 1;
  ctx.strokeStyle = "rgba(110,150,230,0.24)";
  ctx.stroke();
  ctx.restore();
}

/**
 * 给节点套上玻璃皮肤。
 * @param {object} node LiteGraph 节点实例
 * @param {{accent?: string, accent2?: string, placeholders?: Record<string,string>}} opts
 */
export function skinGlassNode(node, opts = {}) {
  if (!node || node.__dkGlassSkinned) return;
  node.__dkGlassSkinned = true;
  const accent = opts.accent || "#6ea8ff";
  const accent2 = opts.accent2 || "#a78bfa";

  // 1) 节点本体背景
  const prevBg = node.onDrawBackground;
  node.onDrawBackground = function (ctx) {
    if (typeof prevBg === "function") {
      try { prevBg.apply(this, arguments); } catch (err) { /* 旧钩子出错不影响皮肤 */ }
    }
    try { paintBody(ctx, node); } catch (err) { /* 绘制失败保持原样 */ }
  };

  // 2) 标题栏背景：深蓝玻璃条 + 顶边蓝紫渐隐高光线 + 底部发丝分隔线
  node.drawTitleBarBackground = function (ctx, o) {
    const th = o?.title_height ?? (globalThis.LiteGraph?.NODE_TITLE_HEIGHT ?? 30);
    const W = this.renderingSize?.[0] ?? this.size?.[0] ?? 300;
    ctx.save();
    ctx.beginPath();
    if (typeof ctx.roundRect === "function") ctx.roundRect(0, -th, W, th, [9, 9, 0, 0]);
    else ctx.rect(0, -th, W, th);
    const g = ctx.createLinearGradient(0, 0, W, 0);
    g.addColorStop(0, "rgba(35,46,76,0.98)");
    g.addColorStop(0.5, "rgba(24,32,54,0.98)");
    g.addColorStop(1, "rgba(33,30,60,0.98)");
    ctx.fillStyle = g;
    ctx.fill();
    ctx.clip();
    // 顶部 1.5px 蓝紫渐隐高光线
    const hg = ctx.createLinearGradient(12, 0, W - 12, 0);
    hg.addColorStop(0, "rgba(110,168,255,0)");
    hg.addColorStop(0.14, "rgba(110,168,255,0.8)");
    hg.addColorStop(0.5, "rgba(167,139,250,0.6)");
    hg.addColorStop(0.86, "rgba(167,139,250,0.4)");
    hg.addColorStop(1, "rgba(167,139,250,0)");
    ctx.fillStyle = hg;
    ctx.fillRect(12, -th + 1, Math.max(0, W - 24), 1.5);
    // 底部发丝线
    ctx.fillStyle = "rgba(110,150,230,0.22)";
    ctx.fillRect(0, -1, W, 1);
    ctx.restore();
  };

  // 3) 标题栏左侧渐变小方块（和面板卡片标题前的小方块呼应）
  node.drawTitleBox = function (ctx, o) {
    const th = o?.title_height ?? (globalThis.LiteGraph?.NODE_TITLE_HEIGHT ?? 30);
    const cy = -th / 2 + 0.5;
    const cx = th / 2;
    ctx.save();
    const g = ctx.createLinearGradient(cx - 4.5, cy - 4.5, cx + 4.5, cy + 4.5);
    g.addColorStop(0, accent);
    g.addColorStop(1, accent2);
    ctx.fillStyle = g;
    rr(ctx, cx - 4.5, cy - 4.5, 9, 9, 3);
    ctx.fill();
    ctx.restore();
  };

  // 4) 原生 widget：挂自定义 draw + 把行高抬到 ROW_H（交给 litegraph 重排 y / 命中区）
  let touched = false;
  for (const w of node.widgets || []) {
    const t = String(w.type || "").toLowerCase();
    const kind = t === "string" ? "text" : t;
    if (!["number", "combo", "toggle", "text"].includes(kind)) continue;
    if (w.element) continue;
    if (typeof w.draw === "function") continue;
    w.draw = function (ctx, n, width, y, height, lowQuality) {
      try {
        paintWidget(ctx, n, w, kind, width, y, height || ROW_H, lowQuality, accent, opts);
      } catch (err) {
        /* 单行画坏了别拖垮整个画布，交给下一次重绘 */
      }
    };
    const prevCompute = w.computeSize;
    w.computeSize = function (width) {
      const base = typeof prevCompute === "function" ? prevCompute.call(this, width) : null;
      const bw = Array.isArray(base) ? base[0] : (width || 0);
      return [bw ?? width ?? 0, ROW_H];
    };
    touched = true;
  }

  // 行高变了要重新排一次 widget.y / 节点高度（新节点和刚读盘时都跑一次）
  if (touched) {
    const relayout = () => {
      try {
        if (typeof node.arrange === "function") node.arrange();
        node.setDirtyCanvas?.(true, true);
      } catch (err) { /* 还没挂进图里时交给 litegraph 自己排 */ }
    };
    if (typeof queueMicrotask === "function") queueMicrotask(relayout);
    else setTimeout(relayout, 0);
  }
}