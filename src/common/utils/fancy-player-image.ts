export function fancyPlayerImageSrc(path: string): string {
  if (!path || /^(https?:|data:|blob:|file:)/i.test(path)) return path;
  const normalized = path.replace(/\\/g, "/");
  const encoded = encodeURI(normalized).replaceAll("#", "%23").replaceAll("?", "%3F");
  if (encoded.startsWith("//")) return `file:${encoded}`;
  return `file://${encoded.startsWith("/") ? "" : "/"}${encoded}`;
}
