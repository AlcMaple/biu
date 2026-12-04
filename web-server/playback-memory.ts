import type { IncomingMessage, ServerResponse } from "node:http";

import type { ApiResponseTransformContext } from "./api-proxy.js";
import type { PlaybackMemoryDatabase } from "./playback-memory-db.js";

import {
  getBilibiliMediaProxyExpiry,
  getBilibiliMediaSourceId,
  PLAYBACK_URL_EXPIRY_MARGIN_SECONDS,
} from "../shared/bilibili-web-proxy.js";
import { playbackMemoryKey } from "../shared/playback-memory-key.js";
import {
  isWebPlaybackClient,
  WEB_PLAYBACK_CLIENT_HEADER,
  WEB_PLAYBACK_MEMORY_PATH,
  type WebPlaybackUpdate,
} from "../shared/web-playback-memory.js";
import { ProxyRequestError, firstHeader, isCrossSiteRequest, readProxyBody, sendProxyJson } from "./proxy-common.js";

const MAX_UPDATE_BYTES = 64 * 1024;
const SOURCE_ID = /^[0-9a-f]{16}$/;
const POSITIVE_ID = /^[1-9]\d{0,23}$/;
const MAX_TRACK_KEY_LENGTH = 256;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function readRecord(value: unknown, mid: string) {
  const entry = asRecord(value);
  if (typeof entry?.key !== "string" || entry.key.length > MAX_TRACK_KEY_LENGTH || typeof entry.host !== "string")
    return;
  if (!SOURCE_ID.test(entry.host)) return;
  let key: unknown;
  try {
    key = JSON.parse(entry.key);
  } catch {
    return;
  }
  if (!Array.isArray(key) || !Number.isSafeInteger(key[0]) || String(key[0]) !== mid) return;
  if (key[1] === "mv") {
    if (key.length !== 8 || typeof key[2] !== "string" || !/^BV[A-Za-z0-9]{10}$/.test(key[2])) return;
    if (typeof key[3] !== "string" || !POSITIVE_ID.test(key[3])) return;
  } else if (key[1] === "audio") {
    const sid = key[2];
    if (key.length !== 7 || typeof sid !== "number" || !Number.isSafeInteger(sid) || sid <= 0) return;
  } else return;
  const [codec, bandwidth, lossless, dolby] = key.slice(-4);
  if (
    typeof codec !== "string" ||
    codec.length > 80 ||
    typeof bandwidth !== "number" ||
    !Number.isSafeInteger(bandwidth) ||
    bandwidth < 0
  )
    return;
  if (typeof lossless !== "boolean" || typeof dolby !== "boolean") return;
  return { key: JSON.stringify(key), host: entry.host };
}

function readUpdate(value: unknown, mid: string): WebPlaybackUpdate | undefined {
  const update = asRecord(value);
  if (update?.action === "import" && Array.isArray(update.records)) {
    const records = update.records.map(value => readRecord(value, mid)).filter(record => record !== undefined);
    return records.length === update.records.length ? { action: "import", records } : undefined;
  }
  if (update?.action === "played" || update?.action === "forget") {
    const record = readRecord(update, mid);
    if (record) return { action: update.action, ...record };
  }
}

export function createPlaybackMemoryHandler(
  store: PlaybackMemoryDatabase | undefined,
  publicOrigin: string | undefined,
  resolveMid: (request: IncomingMessage, response: ServerResponse) => string | undefined | Promise<string | undefined>,
) {
  return async (request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? "/", "http://biu.local");
    if (url.pathname !== WEB_PLAYBACK_MEMORY_PATH) return false;
    try {
      if (request.method !== "POST") {
        response.setHeader("Allow", "POST");
        throw new ProxyRequestError("线路记忆接口只接收 POST", 405);
      }
      if (isCrossSiteRequest(request, publicOrigin)) throw new ProxyRequestError("拒绝跨站线路记忆请求", 403);
      if (!store) throw new ProxyRequestError("线路记忆暂不可用", 503);
      const body = await readProxyBody(request, MAX_UPDATE_BYTES);
      let input: Record<string, unknown> | undefined;
      try {
        input = asRecord(JSON.parse(body.toString("utf8")));
      } catch {
        throw new ProxyRequestError("线路记忆请求格式无效", 400);
      }
      const mid = await resolveMid(request, response);
      if (!mid) throw new ProxyRequestError("请先登录 B 站", 401);
      if (input?.mid !== mid) throw new ProxyRequestError("线路记忆账号已切换", 409);
      const client = input.client;
      const update = readUpdate(input.update, mid);
      if (!isWebPlaybackClient(client) || !update) throw new ProxyRequestError("线路记忆参数无效", 400);
      store.apply(mid, client, update);
      sendProxyJson(response, 200, { code: 0 });
    } catch (error) {
      if (response.destroyed || response.writableEnded) return true;
      if (error instanceof ProxyRequestError) {
        sendProxyJson(response, error.status, { code: -error.status, message: error.message });
      } else {
        console.warn("[playback-memory] unable to update SQLite", error);
        sendProxyJson(response, 503, { code: -503, message: "线路记忆暂不可用" });
      }
    }
    return true;
  };
}

export function preferRememberedMedia(
  payload: unknown,
  context: ApiResponseTransformContext,
  store: PlaybackMemoryDatabase,
) {
  const mid = context.session?.user?.id;
  const client = firstHeader(context.request.headers[WEB_PLAYBACK_CLIENT_HEADER.toLowerCase()]);
  if (!mid || !isWebPlaybackClient(client)) return;
  const root = asRecord(payload);
  const data = asRecord(root?.data);
  if (root?.code !== 0 || !data) return;

  const choose = (key: string | undefined, urls: string[]) => {
    if (!key || urls.length < 2) return undefined;
    const preferred = store.preferredHost(mid, client, key);
    if (!preferred) return undefined;
    const minimumExpiry = Date.now() / 1000 + PLAYBACK_URL_EXPIRY_MARGIN_SECONDS;
    return urls.find(url => {
      const expires = getBilibiliMediaProxyExpiry(url);
      return getBilibiliMediaSourceId(url) === preferred && (expires === undefined || expires > minimumExpiry);
    });
  };

  const { searchParams } = context.target;
  if (context.target.pathname === "/audio/music-service-c/url") {
    const sid = Number(searchParams.get("songid"));
    if (!Number.isSafeInteger(sid) || sid <= 0) return;
    const isLossless = data.type === 3;
    const key = playbackMemoryKey(
      { type: "audio", sid },
      { audioCodecs: isLossless ? "flac" : "", isLossless },
      Number(mid),
    );
    const urls = stringArray(data.cdns);
    const chosen = choose(key, urls);
    if (chosen) data.cdns = [chosen, ...urls.filter(url => url !== chosen)];
    return;
  }

  const bvid = searchParams.get("bvid");
  const cid = searchParams.get("cid");
  const dash = asRecord(data.dash);
  if (!bvid || !cid || !dash) return;
  const reorder = (value: unknown, isLossless = false, isDolby = false) => {
    const stream = asRecord(value);
    if (!stream) return;
    const audioCodecs = typeof stream.codecs === "string" ? stream.codecs.toLowerCase() : "";
    const audioBandwidth = typeof stream.bandwidth === "number" ? stream.bandwidth : undefined;
    const key = playbackMemoryKey(
      { type: "mv", bvid, cid },
      { audioCodecs, audioBandwidth, isLossless, isDolby },
      Number(mid),
    );
    const original = stream.baseUrl || stream.base_url;
    const urls = [
      ...new Set([
        ...(typeof original === "string" ? [original] : []),
        ...stringArray(stream.backupUrl),
        ...stringArray(stream.backup_url),
      ]),
    ];
    const chosen = choose(key, urls);
    if (!chosen || chosen === original) return;
    const backups = urls.filter(url => url !== chosen);
    stream.baseUrl = stream.base_url = chosen;
    stream.backupUrl = stream.backup_url = backups;
  };
  if (Array.isArray(dash.audio)) for (const stream of dash.audio) reorder(stream);
  reorder(asRecord(dash.flac)?.audio, true);
  const dolby = asRecord(dash.dolby)?.audio;
  if (Array.isArray(dolby)) for (const stream of dolby) reorder(stream, false, true);
}
