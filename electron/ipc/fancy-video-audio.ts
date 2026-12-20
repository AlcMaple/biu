import got, { HTTPError } from "got";
import { createWriteStream } from "node:fs";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import type { FancyVideoSource } from "@shared/fancy-video";

import { isAllowedBilibiliMediaUrl, normalizeBilibiliMediaSource } from "@shared/bilibili-media-source";
import { collectStreamUrls, isPcdnUrl } from "@shared/bilibili-stream";

import { UserAgent } from "../network/user-agent";
import { getAudioWebStreamUrl } from "./api/audio-stream-url";
import { getDashurl } from "./api/dash-url";
import { WbiRateLimitError } from "./api/wbi";
import { type ReadLocalFavorites, openVerifiedAudio, resolveLocalAudioFile } from "./local-audio";

const audioByteLimit = 240 * 1024 ** 2;
export const audioInputFormats = "mov,matroska,mp3,flac,wav,ogg,aac,aiff,asf,mpegts";

export class FancyVideoError extends Error {}

export function isFancyVideoSource(source: FancyVideoSource | undefined): source is FancyVideoSource {
  if (source?.kind === "local") return typeof source.audioUrl === "string" && source.audioUrl.length < 8192;
  if (source?.kind === "music") return Number.isSafeInteger(source.sid) && source.sid > 0;
  return (
    source?.kind === "video" &&
    typeof source.bvid === "string" &&
    /^BV[a-zA-Z0-9]{10}$/.test(source.bvid) &&
    typeof source.cid === "string" &&
    /^[1-9]\d{0,17}$/.test(source.cid)
  );
}

function verifyApiCode(code: number) {
  if (code === -412 || code === -352) throw new FancyVideoError("B 站限制了音频请求，请稍后再导出");
  if (code !== 0) throw new FancyVideoError("B 站暂未返回这首歌的音频，请确认歌曲仍可播放");
}

async function resolveOnlineAudio(source: Exclude<FancyVideoSource, { kind: "local" }>, signal: AbortSignal) {
  let candidates: string[];
  if (source.kind === "music") {
    const response = await getAudioWebStreamUrl(source.sid, signal);
    verifyApiCode(response.code);
    candidates = collectStreamUrls(undefined, response.data?.cdns);
  } else {
    const response = await getDashurl({ bvid: source.bvid, cid: source.cid, fnval: 4048 }, signal);
    verifyApiCode(response.code);
    const dash = response.data?.dash;
    const common = (dash?.audio ?? []).slice().sort((a, b) => b.bandwidth - a.bandwidth);
    const all = [...common, dash?.flac?.audio, ...(dash?.dolby?.audio ?? [])].filter(item => item != null);
    const matching = all.find(item => item.bandwidth === source.bandwidth);
    candidates = [...new Set([matching, ...all])].flatMap(item => collectStreamUrls(item?.baseUrl, item?.backupUrl));
  }
  const url = candidates
    .map(normalizeBilibiliMediaSource)
    .find(candidate => candidate && isAllowedBilibiliMediaUrl(candidate) && !isPcdnUrl(candidate));
  if (!url) throw new FancyVideoError("B 站暂未提供可导出的音频线路");
  return url;
}

export async function prepareFancyVideoAudio(
  source: FancyVideoSource,
  destination: string,
  readLocalFavorites: ReadLocalFavorites,
  signal: AbortSignal,
) {
  if (source.kind === "local") {
    const entry = await resolveLocalAudioFile(source.audioUrl, readLocalFavorites, audioByteLimit, "导出");
    signal.throwIfAborted();
    const file = await openVerifiedAudio(entry, "导出");
    try {
      await pipeline(
        file.createReadStream({ autoClose: false, end: entry.info.size - 1 }),
        createWriteStream(destination, { flags: "wx" }),
        { signal },
      );
      entry.checkOwner();
    } finally {
      await file.close();
    }
    return;
  }

  try {
    const url = await resolveOnlineAudio(source, signal);
    signal.throwIfAborted();
    let received = 0;
    const sizeLimit = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        received += chunk.length;
        if (received > audioByteLimit) callback(new FancyVideoError("音频超过 240 MB，暂时无法导出"));
        else callback(null, chunk);
      },
    });
    const media = got.stream(url, {
      headers: { Referer: "https://www.bilibili.com/", "User-Agent": UserAgent },
      followRedirect: false,
      retry: { limit: 0 },
      timeout: { request: 120_000 },
      signal,
    });
    media.on("response", response => {
      if (response.statusCode >= 300 && response.statusCode < 400) {
        media.destroy(new FancyVideoError("B 站音频线路已变更，请稍后再导出"));
      }
    });
    await pipeline(media, sizeLimit, createWriteStream(destination, { flags: "wx" }), { signal });
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof FancyVideoError) throw error;
    const status = error instanceof HTTPError ? error.response.statusCode : undefined;
    if (status === 412 || status === 429 || error instanceof WbiRateLimitError) {
      throw new FancyVideoError("B 站限制了音频请求，请稍后再导出");
    }
    throw new FancyVideoError("取不到这首歌的原音频，请确认歌曲仍可播放后重试");
  }
}
