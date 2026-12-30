import assert from "node:assert/strict";

let locale = "en";
globalThis.window = {
  comfyAPI: {
    app: {
      app: {
        ui: {
          settings: {
            getSettingValue(key) {
              return key === "Comfy.Locale" ? locale : "";
            },
          },
        },
      },
    },
  },
};

const { t, optionLabel, localizeBackendText } = await import("../web/js/lib/i18n.js");

assert.equal(t("中文", "English"), "English");
assert.equal(optionLabel("全部生成"), "All Lines");
assert.equal(optionLabel("顺序"), "Sequential");
assert.equal(optionLabel("按二采像素"), "By Target Megapixels");
assert.equal(optionLabel("no-translation"), "no-translation");

assert.equal(
  localizeBackendText("第 3/10 行（全部生成 1-10）"),
  "Line 3/10 (All Lines 1-10)",
);
assert.equal(
  localizeBackendText("第 3/10 张（全部模式 1-10） 图片不存在"),
  "Image 3/10 (All 1-10) Image does not exist",
);
assert.equal(
  localizeBackendText("第 3/12 张（排队输出 · 风格/写实摄影）（2 张已失效，已跳过）"),
  "Image 3/12 (Queued · Style/Photography) (2 expired, skipped)",
);
assert.equal(
  localizeBackendText("已输出 1 条（LORA触发词）：foo"),
  "Output 1 entry (LoRA Triggers): foo",
);
assert.equal(localizeBackendText("单段 · 49 帧"), "Single · 49 frames");
assert.equal(localizeBackendText("完成 240 帧"), "Done · 240 frames");
assert.equal(localizeBackendText("写入失败"), "Write failed");
assert.equal(localizeBackendText("接口返回 HTTP 500"), "API returned HTTP 500");
assert.equal(
  localizeBackendText("PromptVault 未运行（http://127.0.0.1:8765），请先打开 PromptVault 或检查服务地址"),
  "PromptVault is not running (http://127.0.0.1:8765). Start PromptVault or check the service address.",
);
assert.equal(
  localizeBackendText("H3 全能参考聚合：一采 960×544（0.50MP）· 二采 1440×816（1.17MP） · 比例 16:9 · 倍率 1.5× · 挡位 1.2MP · 帧数 49（2.04s） · 参考短边 1024 · 参考图 2/9 · 参考音频 1/3 · 参考视频 关（未选素材） · 续接 末尾 22 帧 960×544"),
  "H3 Reference Hub: first pass 960×544 (0.50MP) · second pass 1440×816 (1.17MP) · ratio 16:9 · scale 1.5× · tier 1.2MP · 49 frames (2.04s) · short edge 1024 · images 2/9 · audio 1/3 · video Off (no media) · continuation last 22 frames 960×544",
);

locale = "zh-CN";
assert.equal(t("中文", "English"), "中文");
assert.equal(optionLabel("全部生成"), "全部生成");
assert.equal(localizeBackendText("完成 240 帧"), "完成 240 帧");

console.log("i18n tests passed");
