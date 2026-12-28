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