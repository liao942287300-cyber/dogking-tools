/**
 * 分段视频合并 —— 标题栏状态 badge
 *
 * 这个节点没有面板（它就是个累积器），执行进度只能靠标题栏显示：
 *   `3/8 已存 3 段` → 进行中
 *   `完成 1909 帧`   → 最后一段已经拼好
 *
 * 为什么用 `node.badges` 而不是自己画：前端渲染顺序是
 *   drawNodeShape → drawBadges → onDrawForeground → drawSlots → drawNodeWidgets
 * widget 画在 onDrawForeground **之后**，画在节点里的状态条会被输入框盖住。
 */

import { hideWidgetAsData } from "../lib/ui.js";
import { t, localizeBackendText } from "../lib/i18n.js";

const comfyAPI = window.comfyAPI || {};
const app = comfyAPI.app?.app;

const NODE_CONCAT = "DogkingVideoConcat";
const CLEAR_WIDGET = "开始时清空旧片段";

/** 写死开启 + 隐藏：值仍是 true 参与序列化，只是不给用户改。 */
function fixClearWidget(node) {
  const w = node.widgets?.find((x) => x.name === CLEAR_WIDGET);
  if (!w) return;
  w.value = true;
  hideWidgetAsData(w);
}

/** 配色：进行中偏蓝、完成偏绿，扫一眼就知道这轮跑完没有 */
const STYLE_PENDING = {
  bgColor: "#24406e",
  fgColor: "#cfe0ff",
  fontSize: 11,
  height: 18,
  padding: 7,
  cornerRadius: 9,
};

const STYLE_DONE = {
  bgColor: "#1c5b46",
  fgColor: "#c8ffe8",
  fontSize: 11,
  height: 18,
  padding: 7,
  cornerRadius: 9,
};

/**
 * badge 宽度靠前端估算，实际字宽比估算大约 35%，
 * 不补这个偏移会从节点右边缘溢出去（同 meta-stamp.js 的处理）。
 */
function badgeShift(text, style) {
  return -Math.round(text.length * style.fontSize * 0.35);
}

if (app) {
  app.registerExtension({
    name: "dogking.tools.videoConcat",

    async beforeRegisterNodeDef(nodeType, nodeData) {
      if (nodeData.name !== NODE_CONCAT) return;

      const onNodeCreated = nodeType.prototype.onNodeCreated;
      nodeType.prototype.onNodeCreated = function () {
        onNodeCreated?.apply(this, arguments);
        fixClearWidget(this);
      };

      const onConfigure = nodeType.prototype.onConfigure;
      nodeType.prototype.onConfigure = function () {
        onConfigure?.apply(this, arguments);
        // 旧工作流可能存了 false；读盘后再钉回 true（widget 仍然隐藏）
        fixClearWidget(this);
      };

      const onExecuted = nodeType.prototype.onExecuted;
      nodeType.prototype.onExecuted = function (message) {
        onExecuted?.apply(this, arguments);

        const rawText = message?.dogking_badge?.[0];
        const text = typeof rawText === "string" ? localizeBackendText(rawText) : rawText;
        // 后端没给文案时清掉旧 badge，否则上一轮的「完成 1909 帧」会一直挂着骗人
        const Badge = window.LGraphBadge;
        if (!text || typeof Badge !== "function") {
          this.badges = [];
          this.setDirtyCanvas?.(true, true);
          return;
        }

        // 文案以「完成」/「单段」/Done/Single 开头就是收工状态，其余算进行中
        const done = /^(完成|单段)/.test(String(rawText || "")) || /^(Done|Single)\b/.test(String(text));
        const style = done ? STYLE_DONE : STYLE_PENDING;
        try {
          this.badges = [new Badge({ text, ...style, xOffset: badgeShift(text, style) })];
        } catch (err) {
          this.badges = [];
        }
        this.setDirtyCanvas?.(true, true);
      };
    },
  });
}
