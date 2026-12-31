/**
 * H3 全能参考聚合：把拖进来的文件规划成具体的上传任务。
 *
 * 只做纯逻辑（不碰 DOM / 网络），方便在 Node 里直接测：
 *   · target.scope === "slot"  拖在某个具体槽位上 → 按槽位类型处理，可替换并向后顺延
 *   · target.scope === "zone"  拖在某个区域标题/外框上 → 按区域类型只填空槽
 *   · target.scope === "panel" 拖在面板空白处 → 按扩展名自动分流到对应空槽
 */

import {
  IMAGE_EXTENSIONS,
  AUDIO_MEDIA_EXTENSIONS,
  VIDEO_EXTENSIONS,
  filterBrowserFiles,
  splitBrowserFilesByKind,
} from "./browser-files.js";

function pushSkipped(skipped, files, reason) {
  for (const file of Array.from(files || [])) {
    if (file) skipped.push({ file, reason });
  }
}

function partitionFiles(files, extensions) {
  const accepted = filterBrowserFiles(files, extensions);
  const acceptedSet = new Set(accepted);
  return {
    accepted,
    rejected: files.filter((file) => !acceptedSet.has(file)),
  };
}

function clampIndex(value, max) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return 0;
  return Math.min(Math.max(n, 0), Math.max(0, max - 1));
}

function emptySlotIndexes(slots, max) {
  const out = [];
  for (let i = 0; i < max; i += 1) {
    if (!slots?.[i]?.path) out.push(i);
  }
  return out;
}

function assignImageTasks({ accepted, target, tasks, skipped, cfg, maxImages }) {
  if (!accepted.length) return "";
  const indexes = [];
  if (target.scope === "slot" && target.kind === "image") {
    const start = clampIndex(target.index, maxImages);
    for (let i = start; i < maxImages; i += 1) indexes.push(i);
  } else {
    indexes.push(...emptySlotIndexes(cfg?.images, maxImages));
  }
  if (!indexes.length) {
    pushSkipped(skipped, accepted, "full");
    return "images_full";
  }
  accepted.slice(0, indexes.length).forEach((file, k) => {
    tasks.push({
      file,
      uploadKind: "image",
      busyKey: "image",
      slot: "image",
      index: indexes[k],
    });
  });
  pushSkipped(skipped, accepted.slice(indexes.length), "full");
  return "";
}

function assignAudioTasks({ accepted, target, tasks, skipped, cfg, maxAudios }) {
  if (!accepted.length) return "";
  const indexes = [];
  if (target.scope === "slot" && target.kind === "audio") {
    const start = clampIndex(target.index, maxAudios);
    for (let i = start; i < maxAudios; i += 1) indexes.push(i);
  } else {
    indexes.push(...emptySlotIndexes(cfg?.audios, maxAudios));
  }
  if (!indexes.length) {
    pushSkipped(skipped, accepted, "full");
    return "audios_full";
  }
  accepted.slice(0, indexes.length).forEach((file, k) => {
    tasks.push({
      file,
      uploadKind: "audio",
      busyKey: "audio",
      slot: "audio",
      index: indexes[k],
    });
  });
  pushSkipped(skipped, accepted.slice(indexes.length), "full");
  return "";
}

function assignVideoTask({ accepted, slot, allowReplace, existingPath, tasks, skipped }) {
  if (!accepted.length) return "";
  if (!allowReplace && existingPath) {
    pushSkipped(skipped, accepted, "full");
    return slot === "continue" ? "continue_full" : "video_full";
  }
  const [first, ...rest] = accepted;
  tasks.push({
    file: first,
    uploadKind: "video",
    busyKey: slot === "continue" ? "continue" : "video",
    slot,
    ...(slot === "video" ? { index: 0 } : {}),
  });
  pushSkipped(skipped, rest, "single");
  return "";
}

export function planHubDrop({
  files,
  target = null,
  cfg = null,
  maxImages = 9,
  maxAudios = 3,
} = {}) {
  const list = Array.from(files || []).filter(Boolean);
  const tasks = [];
  const skipped = [];
  if (!list.length) return { tasks, skipped, blocking: "no_files" };

  const tgt = target && typeof target === "object" ? target : { scope: "panel" };
  const scope = tgt.scope === "slot" || tgt.scope === "zone" ? tgt.scope : "panel";
  const kind = String(tgt.kind || "");
  let blocking = "";

  if (scope === "slot" || scope === "zone") {
    if (kind === "image" || kind === "images") {
      const { accepted, rejected } = partitionFiles(list, IMAGE_EXTENSIONS);
      pushSkipped(skipped, rejected, "type");
      if (!accepted.length) return { tasks, skipped, blocking: "image_slot_type" };
      blocking = assignImageTasks({ accepted, target: tgt, tasks, skipped, cfg, maxImages });
      return { tasks, skipped, blocking };
    }
    if (kind === "audio" || kind === "audios") {
      const { accepted, rejected } = partitionFiles(list, AUDIO_MEDIA_EXTENSIONS);
      pushSkipped(skipped, rejected, "type");
      if (!accepted.length) return { tasks, skipped, blocking: "audio_slot_type" };
      blocking = assignAudioTasks({ accepted, target: tgt, tasks, skipped, cfg, maxAudios });
      return { tasks, skipped, blocking };
    }
    if (kind === "video" || kind === "continue") {
      const { accepted, rejected } = partitionFiles(list, VIDEO_EXTENSIONS);
      pushSkipped(skipped, rejected, "type");
      if (!accepted.length) return { tasks, skipped, blocking: "video_slot_type" };
      blocking = assignVideoTask({
        accepted,
        slot: kind,
        allowReplace: scope === "slot",
        existingPath: kind === "continue" ? cfg?.continuation?.path : cfg?.video?.path,
        tasks,
        skipped,
      });
      return { tasks, skipped, blocking };
    }
  }

  // 拖在面板空白处：按类型自动分流到空槽
  const parts = splitBrowserFilesByKind(list);
  pushSkipped(skipped, parts.unknown, "type");

  if (parts.images.length) {
    const b = assignImageTasks({
      accepted: parts.images, target: { scope: "panel" }, tasks, skipped, cfg, maxImages,
    });
    if (b) blocking = blocking || b;
  }
  if (parts.audios.length) {
    const b = assignAudioTasks({
      accepted: parts.audios, target: { scope: "panel" }, tasks, skipped, cfg, maxAudios,
    });
    if (b) blocking = blocking || b;
  }
  if (parts.videos.length) {
    const b = assignVideoTask({
      accepted: parts.videos,
      slot: "video",
      allowReplace: false,
      existingPath: cfg?.video?.path,
      tasks,
      skipped,
    });
    if (b) blocking = blocking || b;
  }
  if (!tasks.length && !blocking) blocking = "unsupported";
  return { tasks, skipped, blocking };
}
