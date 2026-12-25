import type { LookupFunction } from "node:net";

import { lookup } from "node:dns";
import { isIP, isIPv4 } from "node:net";

import { isAllowedBilibiliMediaUrl, normalizeBilibiliMediaSource } from "./routes.js";

const record = (v: unknown) =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

const XY_ENCODED_HOST = /^xy(\d{1,3}(?:x\d{1,3}){3})xy\./;
const ALLOWED_MCDN_HOST =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.(?:mcdn\.bilivideo\.cn|mcdn\.bilivideo\.com|edge\.mountaintoys\.cn|szbdyd\.com)$/;
const ALLOWED_MCDN_PORTS = new Set(["", "443", "4483", "8082"]);
const ALLOWED_STANDARD_AUDIO_IDS = new Set([30216, 30232, 30257, 30259, 30260, 30280]);
const DASH_AUDIO_PATH = /^\/(?:v1\/resource\/)?upgcxcode\/\d{2}\/\d{2}\/([^/]+)\/([^/]+)\.m4s$/;

function isPublicIPv4(ip: string) {
  if (!isIPv4(ip)) return false;
  const [a, b] = ip.split(".").map(Number);
  return !(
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
  );
}

function encodedPublicNode(host: string) {
  const match = XY_ENCODED_HOST.exec(host);
  if (!match) return undefined;
  const ip = match[1].replaceAll("x", ".");
  return isPublicIPv4(ip) ? ip : undefined;
}

function isAllowedMcdnHostname(host: string) {
  if (!host || isIP(host) !== 0 || !ALLOWED_MCDN_HOST.test(host)) return false;
  return !XY_ENCODED_HOST.test(host) || encodedPublicNode(host) !== undefined;
}

function matchesDashAudioPath(pathname: string, cid: string, id: number) {
  const match = DASH_AUDIO_PATH.exec(pathname);
  if (!match || match[1] !== cid) return false;
  const stem = match[2];
  const suffix = `-${id}`;
  if (!stem.startsWith(cid) || !stem.endsWith(suffix) || stem.length <= cid.length + suffix.length) return false;
  const middle = stem.slice(cid.length, stem.length - suffix.length);
  return /^(?:_[A-Za-z0-9]+)*-\d+$/.test(middle);
}

// 在连接使用的同一次解析中校验：对全部备用节点拦截私网 IP，对 xy 节点额外核对主机名编码的公网 IP。
export const lookupDashNode: LookupFunction = (host, options, done) => {
  lookup(host, 4, (error, address) => {
    const expected = encodedPublicNode(host);
    if (error || !address || !isPublicIPv4(address) || (XY_ENCODED_HOST.test(host) && address !== expected)) {
      return done(error ?? new Error("Unexpected media node address"), "", 4);
    }
    if (options && typeof options === "object" && "all" in options && options.all) {
      done(null, [{ address, family: 4 }]);
      return;
    }
    done(null, address, 4);
  });
};

export function matchesDashLastResort(value: string, cid: string, id: number) {
  if (
    !/^\d{1,18}$/.test(cid) ||
    !ALLOWED_STANDARD_AUDIO_IDS.has(id) ||
    value.length > 8192 ||
    !value.startsWith("https://")
  )
    return false;
  const normalized = normalizeBilibiliMediaSource(value);
  if (!normalized || normalized !== value) return false;
  const url = new URL(value);
  if (
    !isAllowedMcdnHostname(url.hostname) ||
    !ALLOWED_MCDN_PORTS.has(url.port) ||
    url.username ||
    url.password ||
    url.hash
  )
    return false;
  if (!matchesDashAudioPath(url.pathname, cid, id)) return false;

  const q = url.searchParams;
  if (["os", "mcdnid", "upsig", "sign", "deadline"].some(key => q.getAll(key).length > 1)) return false;
  const mcdnid = q.get("mcdnid");
  if (mcdnid !== null && !/^\d{1,20}$/.test(mcdnid)) return false;
  const isMcdn = q.get("os") === "mcdn" || mcdnid !== null;
  const hasSig = Boolean(q.get("upsig") || q.get("sign"));
  const deadline = q.get("deadline") ?? "";
  return isMcdn && hasSig && /^\d{10}$/.test(deadline) && Number(deadline) * 1000 > Date.now();
}

function candidateRank(value: string) {
  const url = new URL(value);
  const isXy = XY_ENCODED_HOST.test(url.hostname);
  const is8082 = url.port === "8082";
  if (isXy && is8082) return 0;
  if (isXy || is8082) return 1;
  return 2;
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
  const candidates: Array<{ track: Record<string, unknown>; values: string[]; cid: string; id: number }> = [];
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
    const values = [
      ...new Set(urls.filter((v): v is string => typeof v === "string" && matchesDashLastResort(v, cid, id))),
    ];
    values.sort((a, b) => candidateRank(a) - candidateRank(b));
    if (values.length > 0) candidates.push({ track, values, cid, id });
  }
  return candidates;
}
