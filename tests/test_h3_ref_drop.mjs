import assert from "node:assert/strict";
import {
  hasFileTransfer,
  filesFromDataTransfer,
  splitBrowserFilesByKind,
} from "../web/js/lib/browser-files.js";
import { planHubDrop } from "../web/js/lib/h3-ref-drop.js";

const f = (name) => ({ name });

assert.equal(hasFileTransfer({ types: ["Files"] }), true);
assert.equal(hasFileTransfer({ types: ["text/plain"] }), false);
assert.equal(hasFileTransfer(null), false);

const a = f("a.png");
const b = f("b.wav");
assert.deepEqual(filesFromDataTransfer({ files: [a] }), [a]);
assert.deepEqual(
  filesFromDataTransfer({
    files: [],
    items: [{ kind: "file", getAsFile: () => b }, { kind: "string", getAsFile: () => a }],
  }),
  [b],
);

const split = splitBrowserFilesByKind([
  f("图.PNG"), f("voice.Mp3"), f("clip.MP4"), f("bad.exe"),
]);
assert.deepEqual(split.images.map((x) => x.name), ["图.PNG"]);
assert.deepEqual(split.audios.map((x) => x.name), ["voice.Mp3"]);
assert.deepEqual(split.videos.map((x) => x.name), ["clip.MP4"]);
assert.deepEqual(split.unknown.map((x) => x.name), ["bad.exe"]);

const emptyCfg = () => ({
  images: Array.from({ length: 9 }, () => ({ path: "", on: false })),
  audios: Array.from({ length: 3 }, () => ({ path: "", on: false })),
  video: { path: "", on: false },
  continuation: { path: "", on: false, frames: 22 },
});

// 1) 拖到参考图具体槽位：从该槽往后顺延，非图片跳过
{
  const plan = planHubDrop({
    files: [f("1.png"), f("2.jpg"), f("note.txt")],
    target: { scope: "slot", kind: "image", index: 2 },
    cfg: emptyCfg(),
  });
  assert.equal(plan.tasks.length, 2);
  assert.deepEqual(plan.tasks.map((t) => [t.slot, t.index, t.uploadKind]), [
    ["image", 2, "image"],
    ["image", 3, "image"],
  ]);
  assert.deepEqual(plan.skipped.map((s) => s.reason), ["type"]);
}

// 2) 拖到最后一个参考图槽位：多余的被跳过（槽位满）
{
  const plan = planHubDrop({
    files: [f("1.png"), f("2.png")],
    target: { scope: "slot", kind: "image", index: 8 },
    cfg: emptyCfg(),
  });
  assert.equal(plan.tasks.length, 1);
  assert.equal(plan.tasks[0].index, 8);
  assert.deepEqual(plan.skipped.map((s) => s.reason), ["full"]);
}

// 3) 拖到参考图区域：只填空槽，不覆盖已有图片
{
  const cfg = emptyCfg();
  cfg.images[0].path = "a.png";
  cfg.images[2].path = "c.png";
  const plan = planHubDrop({
    files: [f("1.png"), f("2.png")],
    target: { scope: "zone", kind: "images" },
    cfg,
  });
  assert.deepEqual(plan.tasks.map((t) => t.index), [1, 3]);
}

// 4) 参考图槽位全满且拖在区域上：不覆盖，提示已满
{
  const cfg = emptyCfg();
  cfg.images.forEach((s, i) => { s.path = `${i}.png`; });
  const plan = planHubDrop({
    files: [f("new.png")],
    target: { scope: "zone", kind: "images" },
    cfg,
  });
  assert.equal(plan.tasks.length, 0);
  assert.equal(plan.blocking, "images_full");
  assert.deepEqual(plan.skipped.map((s) => s.reason), ["full"]);
}

// 5) 音频槽位接收音频和视频扩展名（视频按音轨上传），从当前槽往后填
{
  const plan = planHubDrop({
    files: [f("voice.wav"), f("clip.mp4"), f("bad.txt")],
    target: { scope: "slot", kind: "audio", index: 1 },
    cfg: emptyCfg(),
  });
  assert.deepEqual(plan.tasks.map((t) => [t.slot, t.index, t.uploadKind, t.busyKey]), [
    ["audio", 1, "audio", "audio"],
    ["audio", 2, "audio", "audio"],
  ]);
  assert.deepEqual(plan.skipped.map((s) => s.reason), ["type"]);
}

// 6) 面板空白处拖入混合文件：自动分流到空槽
{
  const plan = planHubDrop({
    files: [f("1.png"), f("voice.mp3"), f("clip.mp4"), f("bad.exe")],
    target: { scope: "panel" },
    cfg: emptyCfg(),
  });
  assert.equal(plan.tasks.length, 3);
  assert.deepEqual(plan.tasks.map((t) => [t.slot, t.uploadKind, t.busyKey]), [
    ["image", "image", "image"],
    ["audio", "audio", "audio"],
    ["video", "video", "video"],
  ]);
  assert.deepEqual(plan.skipped.map((s) => s.reason), ["type"]);
}

// 7) 面板空白处拖视频但参考视频已有素材：不误覆盖，也不偷偷塞到续接
{
  const cfg = emptyCfg();
  cfg.video.path = "old.mp4";
  const plan = planHubDrop({
    files: [f("clip.mp4")],
    target: { scope: "panel" },
    cfg,
  });
  assert.equal(plan.tasks.length, 0);
  assert.equal(plan.blocking, "video_full");
}

// 8) 拖到具体视频槽位 / 续接槽位：允许替换
{
  const cfg = emptyCfg();
  cfg.video.path = "old.mp4";
  cfg.continuation.path = "old-cont.mp4";
  const videoPlan = planHubDrop({
    files: [f("new.mp4"), f("extra.mp4")],
    target: { scope: "slot", kind: "video" },
    cfg,
  });
  assert.deepEqual(videoPlan.tasks.map((t) => [t.slot, t.busyKey]), [["video", "video"]]);
  assert.deepEqual(videoPlan.skipped.map((s) => s.reason), ["single"]);

  const contPlan = planHubDrop({
    files: [f("next.mp4")],
    target: { scope: "slot", kind: "continue" },
    cfg,
  });
  assert.deepEqual(contPlan.tasks.map((t) => [t.slot, t.busyKey]), [["continue", "continue"]]);
}

// 9) 续接区域已有素材：区域拖不放，提示拖到具体槽位替换
{
  const cfg = emptyCfg();
  cfg.continuation.path = "old-cont.mp4";
  const plan = planHubDrop({
    files: [f("next.mp4")],
    target: { scope: "zone", kind: "continue" },
    cfg,
  });
  assert.equal(plan.tasks.length, 0);
  assert.equal(plan.blocking, "continue_full");
}

// 10) 槽位类型不匹配 / 面板不支持 / 无文件
{
  assert.equal(planHubDrop({ files: [], target: { scope: "panel" }, cfg: emptyCfg() }).blocking, "no_files");
  assert.equal(
    planHubDrop({ files: [f("a.txt")], target: { scope: "slot", kind: "image", index: 0 }, cfg: emptyCfg() }).blocking,
    "image_slot_type",
  );
  assert.equal(
    planHubDrop({ files: [f("a.txt")], target: { scope: "panel" }, cfg: emptyCfg() }).blocking,
    "unsupported",
  );
}

console.log("h3 ref drop tests passed");
