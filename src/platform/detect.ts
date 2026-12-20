export const isElectron = typeof navigator !== "undefined" && navigator.userAgent.includes("Electron");

export const isWeb = !isElectron;

export function isAppleMobileWebKit() {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent;
  if (/iPad|iPhone|iPod/.test(ua)) return true;
  // iPadOS 13+ 默认桌面 UA 报成 Macintosh，用触点数区分真桌面
  return /Macintosh/.test(ua) && typeof navigator.maxTouchPoints === "number" && navigator.maxTouchPoints > 1;
}
