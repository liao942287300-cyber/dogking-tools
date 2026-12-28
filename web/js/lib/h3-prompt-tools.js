/**
 * H3 提示词小工具（纯函数，无 DOM 依赖）
 * - 台词转换：把普通台词整理成 H3 的 <d>[Language] 台词</d> 标签
 */

/** 按文本内容猜 H3 台词语言标签；识别不了返回空串 */
export function detectDialogueLanguage(text) {
  const value = String(text || "");
  if (/[\u3040-\u30ff]/.test(value)) return "Japanese";
  if (/[\uac00-\ud7af]/.test(value)) return "Korean";
  if (/[\u3400-\u9fff]/.test(value)) return "Chinese";
  if (/[A-Za-z]/.test(value)) return "English";
  return "";
}

const QUOTE_PAIRS = [
  ["“", "”"], ["‘", "’"], ["「", "」"], ["『", "』"], ['"', '"'], ["'", "'"],
];

/** 去掉整段台词外面包着的一对引号（只去一层） */
export function stripDialogueQuotes(text) {
  let value = String(text || "").trim();
  for (const [open, close] of QUOTE_PAIRS) {
    if (value.length >= open.length + close.length
      && value.startsWith(open) && value.endsWith(close)) {
      value = value.slice(open.length, value.length - close.length).trim();
      break;
    }
  }
  return value;
}

function wrapDialogueInner(raw) {
  let value = String(raw || "").trim();
  if (!value) return "";
  if (/^<d>[\s\S]*<\/d>$/i.test(value)) return value;
  value = stripDialogueQuotes(value);
  if (!value || /^<d>/i.test(value)) return "";
  const lang = detectDialogueLanguage(value);
  if (!lang) return "";
  return `<d>[${lang}] ${value}</d>`;
}

function normalizeExistingDialogueTags(text) {
  let count = 0;
  const out = String(text || "").replace(/<d>([\s\S]*?)<\/d>/gi, (whole, inner) => {
    const raw = inner.trim();
    if (!raw) return whole;
    const tagged = raw.match(/^\[([^\]]+)\]\s*([\s\S]*)$/);
    if (tagged) return `<d>[${tagged[1].trim()}] ${tagged[2].trim()}</d>`;
    const lang = detectDialogueLanguage(raw);
    if (!lang) return whole;
    count += 1;
    return `<d>[${lang}] ${raw}</d>`;
  });
  return { text: out, count };
}

const SPEAKER_HINT = String.raw`(?:\(S\d+(?:\s*,\s*S\d+)*\)|S\d+|说话人|台词|says?|said|shouts?|yells?|asks?|answers?|replies?|whispers?|speaks?|murmurs?|mutters?|说(?:道)?|道|喊(?:道)?|问(?:道)?|答(?:道)?|回答|叫(?:道)?|低语|开口)`;
const SPEAKER_COLON_RE = new RegExp(
  String.raw`^(\s*[^:：\n]{0,120}?${SPEAKER_HINT}[^:：\n]{0,50}?[：:]\s*)(.+)$`,
  "i",
);
const QUOTED_DIALOGUE_RE = new RegExp(
  String.raw`((?:\(S\d+(?:\s*,\s*S\d+)*\)[^"\u201c\u300c\u300e\n]{0,80}?|${SPEAKER_HINT})[^"\u201c\u300c\u300e\n]*?)[：:,，]?\s*(["\u201c\u300c\u300e][^"\u201d\u300d\u300f\n]+["\u201d\u300d\u300f])`,
  "gi",
);
const SHORT_COLON_RE = /^(\s*[^\s:：\n]{1,24}[：:]\s*)(.+)$/;
const FIELD_PREFIX_RE = /^(?:integrated_multimodal_description|overall_soundscape|non_diegetic_music|detailed_description|subject_definitions|summary|retention_analysis|audio|music|soundscape|shot|camera|style|scene|note|hint|prompt)$/i;

/**
 * 把台词转为 H3 `<d>[Language] 台词</d>` 格式。
 *
 * - 已有的 `<d>...</d>` 缺 `[Language]` 时自动补上；
 * - 带 `(S1)` / `says:` / `说：` 等说话标记的行，把冒号后的台词包进 `<d>`；
 * - 说话标记后跟引号台词（如 `The woman says "Hello"`）只替换引号部分；
 * - 选中文本时（selection=true），若没有命中以上规则，就把选中内容整体当成台词转换。
 *
 * @param {string} input
 * @param {{selection?: boolean}} [opts]
 * @returns {{text: string, count: number, changed: boolean}}
 */
export function convertDialogueText(input, opts = {}) {
  const selection = !!opts.selection;
  const original = String(input ?? "");
  if (!original.trim()) return { text: original, count: 0, changed: false };

  const normalized = normalizeExistingDialogueTags(original);
  let text = normalized.text;
  let count = normalized.count;

  const lines = text.split("\n");

  const convertedLines = lines.map((line) => {
    if (!line.trim() || /<d>[\s\S]*<\/d>/i.test(line)) return line;

    const speakerMatch = line.match(SPEAKER_COLON_RE);
    if (speakerMatch) {
      const wrapped = wrapDialogueInner(speakerMatch[2]);
      if (wrapped) {
        count += 1;
        return speakerMatch[1] + wrapped;
      }
    }

    let lineChanged = false;
    const replaced = line.replace(QUOTED_DIALOGUE_RE, (whole, prefix, quoted) => {
      const inner = stripDialogueQuotes(quoted);
      if (!inner) return whole;
      const lang = detectDialogueLanguage(inner);
      if (!lang) return whole;
      lineChanged = true;
      return `${prefix.trimEnd()} <d>[${lang}] ${inner}</d>`;
    });
    if (lineChanged) {
      count += 1;
      return replaced;
    }

    // 明确的「角色：台词」行（角色名不含空格、不超过 24 字）也按台词处理
    const shortColon = line.match(SHORT_COLON_RE);
    if (shortColon) {
      const key = shortColon[1].replace(/[：:\s]/g, "");
      if (!FIELD_PREFIX_RE.test(key)) {
        const wrapped = wrapDialogueInner(shortColon[2]);
        if (wrapped) {
          count += 1;
          return shortColon[1] + wrapped;
        }
      }
    }

    // 明确选中了文本：没有说话标记也按台词处理，保留「角色：」前缀
    if (selection) {
      const colon = line.match(/^(\s*[^:：\n]{1,30}[：:]\s*)(.+)$/);
      if (colon) {
        const wrapped = wrapDialogueInner(colon[2]);
        if (wrapped) {
          count += 1;
          return colon[1] + wrapped;
        }
      }
    }
    return line;
  });

  text = convertedLines.join("\n");

  if (selection && count === 0 && text === original && !/<d>[\s\S]*<\/d>/i.test(text)) {
    const bare = original.trim();
    if (bare) {
      const wrapped = wrapDialogueInner(bare);
      if (wrapped) {
        text = wrapped;
        count = 1;
      }
    }
  }

  return { text, count, changed: text !== original };
}

/**
 * 取消台词标签：把 `<d>[Language] 台词</d>` 还原成普通台词文本。
 * 重复嵌套的标签也会逐层剥掉，避免反复点「台词转换」越套越深。
 *
 * @param {string} input
 * @returns {{text: string, count: number, changed: boolean}}
 */
export function unwrapDialogueText(input) {
  const original = String(input ?? "");
  if (!original.trim()) return { text: original, count: 0, changed: false };
  let text = original;
  let count = 0;
  for (let guard = 0; guard < 8; guard += 1) {
    let layer = 0;
    const next = text.replace(/<d>([\s\S]*?)<\/d>/gi, (whole, inner) => {
      layer += 1;
      return String(inner || "").replace(/^\s*\[[^\]]+\]\s*/, "");
    });
    if (!layer) break;
    count += layer;
    text = next;
  }
  return { text, count, changed: text !== original };
}

export default { detectDialogueLanguage, stripDialogueQuotes, convertDialogueText, unwrapDialogueText };