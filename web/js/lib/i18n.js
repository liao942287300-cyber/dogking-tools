/**
 * Lightweight frontend locale helper.
 * Node definitions are localized through locales/*\/nodeDefs.json; this helper
 * covers custom canvas buttons, alerts and status strings in our JS extensions.
 */
export function currentLocale() {
  try {
    const app = window.comfyAPI?.app?.app;
    const v = app?.ui?.settings?.getSettingValue?.("Comfy.Locale");
    if (typeof v === "string" && v.trim()) return v.trim().toLowerCase();
  } catch (err) { /* ignore */ }
  const nav = String(globalThis.navigator?.language || "en").toLowerCase();
  return nav.startsWith("zh") ? "zh" : "en";
}

export function isChineseLocale() {
  return currentLocale().startsWith("zh");
}

/** Pick Chinese when ComfyUI locale is Chinese, English otherwise. */
export function t(zh, en) {
  return isChineseLocale() ? zh : en;
}

/**
 * English labels for combo-box values that stay Chinese internally for
 * workflow compatibility (the value is data; only the visible label changes).
 */
const OPTION_LABELS_EN = {
  "全部生成": "All Lines",
  "范围选取": "Line Range",
  "编号选择": "Single Line",
  "数字升序": "Numeric Asc",
  "字母升序": "Alphabetic Asc",
  "全部模式": "All",
  "范围模式": "Range",
  "按倍数": "By Scale",
  "按二采像素": "By Target Megapixels",
  "全部": "All",
  "风格": "Style",
  "主体": "Subject",
  "场景": "Scene",
  "写实摄影": "Photography",
  "动漫": "Anime",
  "油画": "Oil Painting",
  "水彩": "Watercolor",
  "像素": "Pixel Art",
  "赛博朋克": "Cyberpunk",
  "水墨": "Ink Wash",
  "女性": "Female",
  "男性": "Male",
  "建筑": "Architecture",
  "地景": "Landscape",
  "物品道具": "Props",
  "机械载具": "Vehicles",
  "室内": "Interior",
  "街道": "Street",
  "自然荒野": "Wilderness",
  "幻想世界": "Fantasy",
  "太空": "Space",
  "水下": "Underwater",
  "3D 渲染": "3D Render",
  "单选": "Single",
  "批量选": "Multi Select",
  "随机多选": "Random Multi",
  "一次性全部输出": "All At Once",
  "排队输出": "Queued",
  "LORA触发词": "LoRA Triggers",
  "编辑指令": "Edit Instructions",
  "LLM系统提示词": "LLM System Prompt",
  "AI拟人": "AI Anthropomorphic",
  "凡人": "Mortal",
  "星穹铁道": "Honkai: Star Rail",
  "未分项目": "Unassigned",
  "人物设计图": "Character Design",
  "场景资产图": "Scene Asset",
  "角色四视图": "Character Turnaround",
  "单段": "Single Segment",
  "顺序": "Sequential",
  "黑帧占位": "Black Placeholder",
  "报错": "Raise Error",
  "卸载模型": "Unload Models",
  "释放模型与节点缓存": "Unload Models + Clear Node Cache",
  "横屏": "Landscape",
  "竖屏": "Portrait",
  "方形": "Square",
  "超宽": "Ultrawide",
  "未命名": "Untitled",
};

/** Translate a combo-box value for display without changing the stored value. */
export function optionLabel(value) {
  const raw = String(value ?? "");
  if (isChineseLocale()) return raw;
  return OPTION_LABELS_EN[raw] ?? raw;
}

function replaceChineseOptionWords(text) {
  let out = text;
  const keys = Object.keys(OPTION_LABELS_EN).sort((a, b) => b.length - a.length);
  for (const key of keys) {
    if (out.includes(key)) out = out.split(key).join(OPTION_LABELS_EN[key]);
  }
  return out;
}

const BACKEND_EXACT_EN = {
  "请先选择文件夹": "Select a folder first",
  "请先选择文件": "Select a file first",
  "只允许读取 input 目录内的相对路径": "Only relative paths inside the input directory are allowed",
  "不支持的文件类型": "Unsupported file type",
  "请先选择提示词文件": "Select a prompt file first",
  "只支持 txt / csv 提示词文件": "Only .txt / .csv prompt files are supported",
  "文件不存在或不可访问": "File does not exist or cannot be read",
  "无法读取提示词文件": "Cannot read prompt file",
  "文件是空的": "File is empty",
  "CSV 是空的": "CSV file is empty",
  "CSV 里没有解析到提示词列": "No prompt column found in CSV",
  "文件里没有非空行": "No non-empty lines in file",
  "请先选择 input 目录内的图片文件夹": "Select an image folder inside the input directory",
  "文件夹不存在或不在 input 目录内": "Folder does not exist or is outside the input directory",
  "读取文件夹失败": "Failed to read folder",
  "文件夹里没有图片": "No images in folder",
  "请先选择图片文件夹，或把图片拖到节点上": "Select an image folder or drop images onto the node",
  "图片路径是空的或不在 input 目录内": "Image path is empty or outside the input directory",
  "图片不存在": "Image does not exist",
  "没有可用的图片": "No images available",
  "未选择图片": "No images selected",
  "未选择词条": "No entry selected",
  "未选择资产图": "No asset image selected",
  "已选图片都已失效（PromptVault 里找不到了）": "All selected images are no longer available in PromptVault",
  "已选词条已失效（PromptVault 里找不到了）": "The selected entry is no longer available in PromptVault",
  "已选资产图已失效（PromptVault 里找不到了）": "The selected asset image is no longer available in PromptVault",
  "响应格式不对（不是 JSON 对象）": "Unexpected response format (not a JSON object)",
  "接口返回失败": "API request failed",
  "分类数据格式不对": "Unexpected category data format",
  "图片列表格式不对": "Unexpected image list format",
  "词库数据格式不对": "Unexpected vault data format",
  "图片 id 是空的": "Image id is empty",
  "图片数据是空的": "Image data is empty",
  "资产图列表格式不对": "Unexpected asset image list format",
  "资产图 id 是空的": "Asset image id is empty",
  "文件名前缀无效，拒绝写入": "Invalid filename prefix; write refused",
  "没有输入图片，未写入": "No input image; nothing written",
  "写入失败": "Write failed",
  "已经有一个选择框开着，先关掉它": "A file dialog is already open; close it first",
  "找不到视频文件（只支持 input 目录内的素材）": "Video not found (only media inside the input directory is supported)",
  "这个视频读不出来": "Cannot read this video",
  "只允许视频文件": "Only video files are allowed",
  "缺少或无效的 kind": "Missing or invalid kind",
  "不是有效的上传请求": "Invalid upload request",
  "缺少文件名": "Missing filename",
  "没有收到文件": "No file received",
  "上传失败": "Upload failed",
  "导入分段视频失败": "Failed to import segment videos",
  "导入参考图失败": "Failed to import reference images",
  "导入提示词文件失败": "Failed to import prompt file",
  "分段提示词文件读不出来（只支持 input 目录内的 json/txt/csv/md）": "Cannot read segment prompt file (only json/txt/csv/md inside the input directory are supported)",
  "读不了这个文件": "Cannot read this file",
  "找不到音频文件（只支持 input 目录内的素材）": "Audio not found (only media inside the input directory is supported)",
  "这个音频读不出来": "Cannot read this audio",
  "找不到音频/视频文件（只支持 input 目录内的素材）": "Audio/video not found (only media inside the input directory is supported)",
  "只允许音频/视频文件": "Only audio/video files are allowed",
  "抽不出视频里的音轨": "Could not extract the audio track from the video",
  "找不到图片（只支持 input 目录内的素材）": "Image not found (only media inside the input directory is supported)",
  "只允许图片文件": "Only image files are allowed",
  "不是图片文件": "Not an image file",
  "读不出来": "Cannot read",
  "index 必须是整数": "index must be an integer",
  "index 不能是负数": "index cannot be negative",
  "PromptVault 未运行，请先打开 PromptVault 或检查服务地址": "PromptVault is not running. Start PromptVault or check the service address.",
};


function translateH3Note(note) {
  return String(note || "")
    .replace(/^关（未选素材）$/, "Off (no media)")
    .replace(/^关$/, "Off")
    .replace(/^文件 (\d+) 帧 (\d+)×(\d+) \+ 音轨$/, "file $1 frames $2×$3 + audio")
    .replace(/^文件 (\d+) 帧 (\d+)×(\d+)（无音轨）$/, "file $1 frames $2×$3 (no audio)")
    .replace(/^末尾 (\d+) 帧 (\d+)×(\d+)$/, "last $1 frames $2×$3");
}

const BACKEND_RULES_EN = [
  [/^H3 全能参考聚合：一采 (\d+)×(\d+)（([\d.]+)MP）· 二采 (\d+)×(\d+)（([\d.]+)MP） · 比例 (\S+) · 倍率 (\S+) · 挡位 (\S+) · 帧数 (\d+)（([\d.]+)s） · 参考短边 (\d+) · 参考图 (\d+)\/9 · 参考音频 (\d+)\/3 · 参考视频 (.+?) · 续接 (.+)$/, (m, w1, h1, mp1, w2, h2, mp2, ratio, scale, tier, len, sec, shortEdge, imgs, auds, vnote, cnote) => `H3 Reference Hub: first pass ${w1}×${h1} (${mp1}MP) · second pass ${w2}×${h2} (${mp2}MP) · ratio ${ratio} · scale ${scale} · tier ${tier} · ${len} frames (${sec}s) · short edge ${shortEdge} · images ${imgs}/9 · audio ${auds}/3 · video ${translateH3Note(vnote)} · continuation ${translateH3Note(cnote)}`],
  // Loader statuses (also covers PromptVault "第 N/M 张" with trailing notes)
  [/^第 (\d+)\/(\d+) 行（([^）]*)）/, (m, a, b, c) => `Line ${a}/${b} (${c})`],
  [/^第 (\d+)\/(\d+) 张（([^）]*)）/, (m, a, b, c) => `Image ${a}/${b} (${c})`],
  // PromptVault statuses
  [/^已输出 (\d+) 张（一次性([^）]*)）/, (m, a, b) => `Output ${a} images (one-shot${b})`],
  [/^已输出 (\d+) 张（独立输出口([^）]*)）/, (m, a, b) => `Output ${a} images (separate outputs${b})`],
  [/^已输出 1 条（([^）]*)）/, (m, a) => `Output 1 entry (${a})`],
  [/^已输出 1 张（([^）]*)）/, (m, a) => `Output 1 image (${a})`],
  // Meta stamp statuses
  [/^已写入 (\d+) 张（([^）]*) 等）/, (m, n, first) => `Wrote ${n} images (${first} etc.)`],
  [/^已写入 ([^·]+?)(?= ·|$)/, (m, name) => `Written: ${name.trim()}`],
  [/^文件名前缀无效，拒绝写入：/, () => "Invalid filename prefix; write refused: "],
  [/^写入失败：/, () => "Write failed: "],
  // Video concat statuses / badges
  [/^单段输出 · (.+) · (\d+) 帧（([^）]*)）/, (m, name, n, dur) => `Single-segment output · ${name} · ${n} frames (${dur})`],
  [/^第 (\d+)\/(\d+) 段已存 · (\d+) 帧（([^）]*)s）· 待合并 (\d+) 段 · 末帧无损 (\d+)/, (m, a, b, c, d, e, f) => `Segment ${a}/${b} saved · ${c} frames (${d}s) · ${e} left to merge · last-frame lossless ${f}`],
  [/^已合并 (\d+) 段 · (\d+) 帧（([^）]*)）→ (.+)/, (m, a, b, c, d) => `Merged ${a} segments · ${b} frames (${c}) → ${d}`],
  [/^单段 · (\d+) 帧$/, (m, n) => `Single · ${n} frames`],
  [/^(\d+)\/(\d+) 已存 (\d+) 段$/, (m, a, b, c) => `${a}/${b} · ${c} saved`],
  [/^完成 (\d+) 帧$/, (m, n) => `Done · ${n} frames`],
  [/^续接 (\d+) 帧$/, (m, n) => `Continuation · ${n} frames`],
  // PromptVault / HTTP errors
  [/^接口返回 HTTP (\d+)$/, (m, code) => `API returned HTTP ${code}`],
  [/^请求失败：/, () => "Request failed: "],
  [/^响应解析失败：/, () => "Failed to parse response: "],
  [/^PromptVault 未运行（([^）]*)），请先打开 PromptVault 或检查服务地址$/, (m, raw) => `PromptVault is not running (${raw}). Start PromptVault or check the service address.`],
  [/^缺少依赖：/, () => "Missing dependency: "],
  [/^读取失败：/, () => "Read failed: "],
  [/^参考视频找不到文件：/, () => "Reference video not found: "],
  [/^参考视频读取失败（([^）]*)）：/, (m, path) => `Reference video read failed (${path}): `],
  [/^续接视频找不到文件：/, () => "Continuation video not found: "],
  [/^续接视频读取失败（([^）]*)）：/, (m, path) => `Continuation video read failed (${path}): `],
];

/**
 * Best-effort English for status/error strings produced by the Python side.
 * Unknown text is left untouched.
 */
export function localizeBackendText(text) {
  const raw = String(text ?? "");
  if (!raw || isChineseLocale() || !/[\u4e00-\u9fff]/.test(raw)) return raw;

  if (Object.prototype.hasOwnProperty.call(BACKEND_EXACT_EN, raw)) {
    return BACKEND_EXACT_EN[raw];
  }

  let out = raw;
  for (const [re, fn] of BACKEND_RULES_EN) {
    if (re.test(out)) {
      re.lastIndex = 0;
      out = out.replace(re, fn);
    }
  }
  out = replaceChineseOptionWords(out);

  // Remaining fragments appended to composite status strings.
  const fragments = [
    [/（(\d+) 张已失效，已跳过）/g, (_, n) => ` (${n} expired, skipped)`],
    [/（(\d+) 张下载失败，已用灰图占位）/g, (_, n) => ` (${n} failed to download, using gray placeholders)`],
    [/（(\d+) 张已失效，已用灰图占位）/g, (_, n) => ` (${n} expired, using gray placeholders)`],
    [/ · (\d+) 张已补边对齐到 (\d+)×(\d+)/g, (_, n, w, h) => ` · ${n} image(s) padded to ${w}×${h}`],
    [/ · 注意显存/g, " · Watch VRAM"],
    [/ · 词库节点仅支持单选，已取第 1 条（共选 (\d+) 条）/g, (_, n) => ` · Vault node supports single selection only; using item 1 of ${n}`],
    [/ · 该词条内容为空/g, " · Entry content is empty"],
    [/ · 单张节点仅取第 1 张（共选 (\d+) 张）/g, (_, n) => ` · Single-image node only outputs the 1st (${n} selected)`],
    [/ · 已选 (\d+) 张，仅前 (\d+) 张有独立输出口（其余不会输出）/g, (_, n, k) => ` · ${n} selected; only the first ${k} have separate outputs (the rest are not output)`],
    [/ · 短边已限制为 (\d+)/g, (_, n) => ` · Short edge limited to ${n}`],
    [/ · 短边 (\d+) → (\d+)×(\d+)/g, (_, n, w, h) => ` · Short edge ${n} → ${w}×${h}`],
    [/ · 图片下载失败：/g, " · Image download failed: "],
    [/ 图片下载失败：/g, " Image download failed: "],
    [/ · 提示词为空，PNG 里没有文本块/g, " · Prompts empty; no PNG text chunks written"],
    [/ · 参数 (\d+) 项/g, (_, n) => ` · ${n} parameters`],
    [/ · (\d+) 张失败（([^）]+)）/g, (_, n, msg) => ` · ${n} failed (${msg})`],
    [/缺少依赖：/g, "Missing dependency: "],
    [/读取失败：/g, "Read failed: "],
    [/请求失败：/g, "Request failed: "],
    [/响应解析失败：/g, "Failed to parse response: "],
    [/参考视频找不到文件：/g, "Reference video not found: "],
    [/续接视频找不到文件：/g, "Continuation video not found: "],
  ];
  for (const [re, rep] of fragments) out = out.replace(re, rep);

  // Embedded fixed error fragments, e.g. "Image 3/10 (...) Image does not exist".
  for (const [zh, en] of Object.entries(BACKEND_EXACT_EN).sort((a, b) => b[0].length - a[0].length)) {
    if (out.includes(zh)) out = out.split(zh).join(en);
  }

  if (out !== raw) {
    out = out
      .replace(/：/g, ": ")
      .replace(/（/g, " (")
      .replace(/）/g, ")")
      .replace(/，/g, ", ");
  }
  return out;
}
