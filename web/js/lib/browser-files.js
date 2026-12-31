/**
 * 浏览器原生文件选择 + 上传到 ComfyUI input 目录。
 *
 * 浏览器出于安全限制拿不到本地完整路径，但能通过 <input type="file"> 选文件并
 * 把 File 对象用 FormData 上传给当前 ComfyUI 服务端（哪怕服务端跑在云端/远程）。
 * 所有面板统一走 /dogking-tools/upload_media，由后端按素材类型校验扩展名后
 * 落进 input/dogking-tools/{refs,audio,video,prompts}/，返回 input 相对路径。
 */

import { t, localizeBackendText } from "./i18n.js";

export const IMAGE_EXTENSIONS = [".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tif", ".tiff"];
export const AUDIO_EXTENSIONS = [".wav", ".mp3", ".flac", ".ogg", ".m4a", ".aac", ".opus", ".wma"];
export const VIDEO_EXTENSIONS = [
  ".mp4", ".mov", ".mkv", ".webm", ".avi", ".m4v", ".flv", ".wmv", ".mpg", ".mpeg", ".ts",
];
export const AUDIO_MEDIA_EXTENSIONS = AUDIO_EXTENSIONS.concat(VIDEO_EXTENSIONS);
export const PROMPT_EXTENSIONS = [".txt", ".csv", ".json", ".md"];

export const IMAGE_ACCEPT = "image/*,.png,.jpg,.jpeg,.webp,.bmp,.tif,.tiff";
export const AUDIO_ACCEPT = "audio/*,video/*," + AUDIO_MEDIA_EXTENSIONS.join(",");
export const VIDEO_ACCEPT = "video/*," + VIDEO_EXTENSIONS.join(",");
export const PROMPT_ACCEPT = ".txt,.csv,.json,.md,text/plain,text/csv,application/json";

const UPLOAD_KIND_LABELS = {
  image: ["图片", "image"],
  audio: ["音频", "audio"],
  video: ["视频", "video"],
  prompt: ["提示词文件", "prompt file"],
};

function kindLabel(kind) {
  const pair = UPLOAD_KIND_LABELS[kind] || [kind, kind];
  return t(pair[0], pair[1]);
}

export function browserFilePickerSupported() {
  return typeof document !== "undefined" && typeof window !== "undefined" && typeof FormData !== "undefined";
}

/**
 * 旧后端没有 /upload_media 路由时，是否允许回退到服务端文件对话框。
 * 只有访问地址是本机（ComfyUI 和浏览器在同一台机器）才回退；远程部署时
 * 弹窗会开在部署机上，用户根本看不到，必须改为明确提示重启后端。
 */
export function canFallbackToServerDialog() {
  try {
    const host = String(window?.location?.hostname || "").toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  } catch (err) {
    return false;
  }
}

export function uploadRouteMissingMessage() {
  return t(
    "后端还没加载新的上传接口（/dogking-tools/upload_media），请完整重启 ComfyUI 后再试",
    "The backend has not loaded the new upload endpoint (/dogking-tools/upload_media). Please restart ComfyUI and try again.",
  );
}

function fileExt(name) {
  const s = String(name || "").toLowerCase();
  const i = s.lastIndexOf(".");
  return i >= 0 ? s.slice(i) : "";
}

export function filterBrowserFiles(files, extensions) {
  const list = Array.from(files || []);
  if (!Array.isArray(extensions) || !extensions.length) return list;
  const allowed = new Set(extensions.map((x) => String(x).toLowerCase()));
  return list.filter((f) => f && allowed.has(fileExt(f.name)));
}

/** 是否是从系统/桌面拖入的文件（排除节点/文本等内部拖拽）。 */
export function hasFileTransfer(dataTransfer) {
  if (!dataTransfer) return false;
  try {
    const types = Array.from(dataTransfer.types || []);
    if (types.includes("Files")) return true;
  } catch (err) { /* 忽略 */ }
  try {
    return !!(dataTransfer.files && dataTransfer.files.length);
  } catch (err) {
    return false;
  }
}

/** 从 drop 事件的 DataTransfer 里取 File[]（兼容 files 为空但有 items 的浏览器）。 */
export function filesFromDataTransfer(dataTransfer) {
  if (!dataTransfer) return [];
  try {
    const direct = Array.from(dataTransfer.files || []);
    if (direct.length) return direct;
  } catch (err) { /* 忽略 */ }
  const out = [];
  try {
    for (const item of Array.from(dataTransfer.items || [])) {
      if (!item || item.kind !== "file") continue;
      const file = typeof item.getAsFile === "function" ? item.getAsFile() : null;
      if (file) out.push(file);
    }
  } catch (err) { /* 忽略 */ }
  return out;
}

/** 按扩展名把素材分成图片 / 音频 / 视频；未知类型进 unknown。 */
export function splitBrowserFilesByKind(files) {
  const out = { images: [], audios: [], videos: [], unknown: [] };
  const imageSet = new Set(IMAGE_EXTENSIONS);
  const audioSet = new Set(AUDIO_EXTENSIONS);
  const videoSet = new Set(VIDEO_EXTENSIONS);
  for (const file of Array.from(files || [])) {
    if (!file) continue;
    const ext = fileExt(file.name);
    if (imageSet.has(ext)) out.images.push(file);
    else if (audioSet.has(ext)) out.audios.push(file);
    else if (videoSet.has(ext)) out.videos.push(file);
    else out.unknown.push(file);
  }
  return out;
}

export function sortBrowserFiles(files) {
  const natural = (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: "base" });
  return Array.from(files || []).slice().sort((a, b) => natural(
    a?.webkitRelativePath || a?.name || "",
    b?.webkitRelativePath || b?.name || "",
  ));
}

/**
 * 调浏览器原生文件选择器，返回 File[]；取消返回 []。
 * @param {{accept?: string, multiple?: boolean, directory?: boolean}} options
 */
export function pickBrowserFiles({ accept = "", multiple = false, directory = false } = {}) {
  return new Promise((resolve) => {
    if (!browserFilePickerSupported()) { resolve([]); return; }
    const input = document.createElement("input");
    input.type = "file";
    if (accept) input.setAttribute("accept", accept);
    input.multiple = Boolean(multiple || directory);
    if (directory) {
      input.setAttribute("webkitdirectory", "");
      input.setAttribute("directory", "");
      input.setAttribute("mozdirectory", "");
    }
    input.style.position = "fixed";
    input.style.left = "-10000px";
    input.style.top = "0";
    input.style.width = "1px";
    input.style.height = "1px";
    input.style.opacity = "0";
    input.style.pointerEvents = "none";

    let settled = false;
    let focusTimer = 0;
    const cleanup = () => {
      if (focusTimer) { clearTimeout(focusTimer); focusTimer = 0; }
      input.removeEventListener("change", onChange);
      input.removeEventListener("cancel", onCancel);
      window.removeEventListener("focus", onFocus);
      try { input.remove(); } catch (err) { /* 忽略 */ }
    };
    const finish = (files) => {
      if (settled) return;
      const picked = Array.from(files || []);
      settled = true;
      cleanup();
      resolve(picked);
    };
    const onChange = () => finish(input.files);
    const onCancel = () => finish([]);
    const onFocus = () => {
      if (focusTimer) clearTimeout(focusTimer);
      // 某些浏览器不派发 cancel 事件；窗口重新获得焦点后还没文件就当取消。
      focusTimer = setTimeout(() => {
        if (!settled && !(input.files && input.files.length)) finish([]);
      }, 550);
    };

    input.addEventListener("change", onChange);
    input.addEventListener("cancel", onCancel);
    (document.body || document.documentElement).appendChild(input);
    try {
      input.click();
    } catch (err) {
      finish([]);
      return;
    }
    setTimeout(() => {
      if (!settled) window.addEventListener("focus", onFocus, { once: true });
    }, 0);
  });
}

function uploadError(message, code = "upload_failed", status = 0) {
  const err = new Error(String(message || "upload failed"));
  err.code = code;
  err.status = status;
  return err;
}

/**
 * 上传单个文件到 /dogking-tools/upload_media。
 * @returns {Promise<{path: string, name: string, ok: boolean, duration?: number}>}
 */
export async function uploadToInput(api, file, kind, { probe = false } = {}) {
  if (!api || typeof api.fetchApi !== "function") {
    throw uploadError(t("ComfyUI 接口不可用", "ComfyUI API unavailable"));
  }
  const params = new URLSearchParams();
  params.set("kind", String(kind || ""));
  if (probe) params.set("probe", "1");
  const form = new FormData();
  form.append("file", file, file?.name || `${kind || "upload"}.bin`);
  let res;
  try {
    res = await api.fetchApi(`/dogking-tools/upload_media?${params.toString()}`, { method: "POST", body: form });
  } catch (err) {
    throw uploadError(err?.message || String(err));
  }
  let data = null;
  try { data = await res.json(); } catch (err) { data = null; }
  if (!res.ok || data?.ok === false || data?.error || !data?.path) {
    const status = Number(res.status) || 0;
    const code = (status === 404 || status === 405) ? "upload_route_missing" : "upload_failed";
    throw uploadError(localizeBackendText(data?.error) || `HTTP ${status}`, code, status);
  }
  return {
    ...data,
    path: String(data.path || ""),
    name: String(data.name || file?.name || ""),
  };
}

/**
 * 打开浏览器选择器并逐个上传；返回上传结果数组（取消返回 []）。
 * onProgress(index, total, file) 在真正上传每个文件之前调用。
 */
export async function pickAndUploadFiles(api, {
  kind,
  accept = "",
  extensions = null,
  multiple = false,
  directory = false,
  max = 0,
  probe = false,
  sort = false,
  onProgress = null,
} = {}) {
  if (!browserFilePickerSupported()) return [];
  const picked = await pickBrowserFiles({ accept, multiple, directory });
  if (!picked.length) return [];
  let files = filterBrowserFiles(picked, extensions);
  if (!files.length) {
    throw uploadError(t(`没有选中${kindLabel(kind)}文件`, `No ${kindLabel(kind)} files selected`), "no_valid_files");
  }
  if (sort || directory) files = sortBrowserFiles(files);
  if (Number(max) > 0) files = files.slice(0, Number(max));
  const results = [];
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    if (typeof onProgress === "function") {
      try { onProgress(i + 1, files.length, file); } catch (err) { /* 忽略 UI 回调异常 */ }
    }
    results.push(await uploadToInput(api, file, kind, { probe }));
  }
  return results;
}

/**
 * 兼容旧后端（还没有 /upload_media 路由）或浏览器不支持时的服务端对话框兜底。
 * 返回统一形态：[{path, name}]
 */
export async function legacyPick(api, route, { body = null, multiple = false } = {}) {
  if (!api || typeof api.fetchApi !== "function") {
    throw uploadError(t("ComfyUI 接口不可用", "ComfyUI API unavailable"));
  }
  const options = { method: "POST" };
  if (body) {
    options.headers = { "Content-Type": "application/json" };
    options.body = JSON.stringify(body);
  }
  const res = await api.fetchApi(route, options);
  const data = await res.json();
  if (data?.error) throw uploadError(localizeBackendText(data.error));
  if (multiple) {
    return (Array.isArray(data?.paths) ? data.paths : [])
      .map((p) => String(p || "")).filter(Boolean).map((p) => ({ path: p, name: "" }));
  }
  const p = String(data?.path || "");
  return p ? [{ path: p, name: "" }] : [];
}

export async function pickUploadOrFallback(api, options, serverFallback = null) {
  if (!browserFilePickerSupported()) {
    if (typeof serverFallback === "function" && canFallbackToServerDialog()) return await serverFallback();
    if (typeof serverFallback === "function") throw uploadError(uploadRouteMissingMessage(), "upload_route_missing");
    return [];
  }
  try {
    return await pickAndUploadFiles(api, options);
  } catch (err) {
    if (err?.code === "upload_route_missing") {
      if (typeof serverFallback === "function" && canFallbackToServerDialog()) {
        return await serverFallback();
      }
      if (typeof serverFallback === "function") {
        throw uploadError(uploadRouteMissingMessage(), "upload_route_missing", err.status);
      }
    }
    throw err;
  }
}

/** 参考图多选 + 上传，返回 input 相对路径数组；自动过滤类型并截断到 max。 */
export async function pickImagePaths(api, { max = 0, onProgress = null } = {}) {
  const picked = await pickUploadOrFallback(api, {
    kind: "image",
    accept: IMAGE_ACCEPT,
    extensions: IMAGE_EXTENSIONS,
    multiple: true,
    max,
    onProgress,
  }, () => legacyPick(api, "/dogking-tools/select_images", { body: { max }, multiple: true }));
  return picked.map((item) => String(item?.path || "")).filter(Boolean);
}
