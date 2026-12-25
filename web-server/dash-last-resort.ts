import type { LookupFunction } from "node:net";

import { lookup } from "node:dns";
import { isIPv4 } from "node:net";

import { isAllowedBilibiliMediaUrl, normalizeBilibiliMediaSource } from "./routes.js";

const record = (v: unknown) =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

function publicNode(host: string) {
  if (!/^xy\d{1,3}(?:x\d{1,3}){3}xy\.(?:mcdn\.bilivideo\.cn|edge\.mountaintoys\.cn)$/.test(host)) return;
  const ip = host.split(".")[0].slice(2, -2).replaceAll("x", ".");
  if (!isIPv4(ip)) return;
  const [a, b] = ip.split(".").map(Number);
  if (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && [0, 88, 168].includes(b)) ||
    (a === 198 && [18, 19, 51].includes(b)) ||
    ip.startsWith("203.0.113.")
  )
    return;
  return ip;
}

// 在连接使用的同一次解析中校验，避免预检和实际连接解析到不同节点。
export const lookupDashNode: LookupFunction = (host, _options, done) => {
  lookup(host, 4, (error, address) => {
    if (error || !address || address !== publicNode(host))
      return done(error ?? new Error("Unexpected media node address"), "", 4);
    done(null, address, 4);
  });
};

export function matchesDashLastResort(value: string, cid: string, id: number) {
  if (
    !/^\d{1,18}$/.test(cid) ||
    ![30216, 30232, 30280].includes(id) ||
    value.length > 8192 ||
    !value.startsWith("https://")
  )
    return false;
  const normalized = normalizeBilibiliMediaSource(value);
  if (!normalized || normalized !== value) return false;
  const url = new URL(value);
  if (!publicNode(url.hostname) || url.port !== "8082" || url.username || url.password || url.hash) return false;
  if (!/^\/v1\/resource\/upgcxcode\/\d{2}\/\d{2}\//.test(url.pathname)) return false;
  const parts = url.pathname.split("/");
  const suffix = `-1-${id}.m4s`;
  if (parts.length !== 8 || parts[6] !== cid || !parts[7].startsWith(cid) || !parts[7].endsWith(suffix)) return false;
  const tag = parts[7].slice(cid.length, parts[7].length - suffix.length);
  if (tag !== "" && !/^_[a-zA-Z0-9]+$/.test(tag)) return false;
  const q = url.searchParams;
  if (["os", "mcdnid", "upsig", "sign", "deadline"].some(key => q.getAll(key).length !== 1)) return false;
  return (
    q.get("os") === "mcdn" &&
    /^\d{1,20}$/.test(q.get("mcdnid") ?? "") &&
    !!q.get("sign") &&
    !!q.get("upsig") &&
    /^\d{10}$/.test(q.get("deadline") ?? "") &&
    Number(q.get("deadline")) * 1000 > Date.now()
  );
}

export function lastResortTracks(payload: unknown, target: URL) {
  const root = record(payload);
  if (root?.code !== 0 || !["/x/player/playurl", "/x/player/wbi/playurl"].includes(target.pathname)) return [];
  const ids = target.searchParams.getAll("cid");
  if (ids.length !== 1) return [];
  const cid = ids[0];
  const dash = record(record(root.data)?.dash);
  const standard = list(dash?.audio);
  const tracks = [...standard, record(dash?.flac)?.audio, ...list(record(dash?.dolby)?.audio)];
  const candidates = [];
  for (const [index, item] of tracks.entries()) {
    const track = record(item);
    if (!track) continue;
    const urls = [track.baseUrl, track.base_url, ...list(track.backupUrl), ...list(track.backup_url)];
    // 先检查原始地址。常规线路登记失败或已到期时，不能把它当成只下发了 MCDN。
    for (const value of new Set(urls)) {
      if (typeof value !== "string" || !value) continue;
      const normalized = normalizeBilibiliMediaSource(value);
      if (normalized && isAllowedBilibiliMediaUrl(normalized)) return [];
    }
    const id = track.id;
    if (index >= standard.length || typeof id !== "number" || (track.mimeType ?? track.mime_type) !== "audio/mp4")
      continue;
    const value = urls.find((v): v is string => typeof v === "string" && matchesDashLastResort(v, cid, id));
    if (value) candidates.push({ track, value, cid, id });
  }
  return candidates;
}
