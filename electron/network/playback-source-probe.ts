import type { Session } from "electron";

import { isAllowedBilibiliMediaUrl, PLAYBACK_SOURCE_PROBE_MIN_INTERVAL_MS } from "../../shared/bilibili-media-source";
import { PLAYBACK_SOURCE_PROBE_TIMEOUT_MS, readPlaybackSourceProbe } from "../../shared/playback-source-probe";

const nextProbeAt = new WeakMap<Pick<Session, "fetch">, number>();

export async function probePlaybackSource(
  mediaSession: Pick<Session, "fetch">,
  source: unknown,
): Promise<PlaybackSourceProbe | undefined> {
  if (typeof source !== "string" || source.length > 8192 || !isAllowedBilibiliMediaUrl(source)) return undefined;
  if ((nextProbeAt.get(mediaSession) ?? 0) > performance.now()) return undefined;

  // 随机间隔由播放队列安排。共用 Chromium 会话仍需防止并发或过密的检查。
  nextProbeAt.set(mediaSession, Infinity);
  try {
    // Chromium 必须与真正播放走同一个会话和代理。此检查只验证首字节，防止预取把整首下载一遍。
    const response = await mediaSession.fetch(source, {
      headers: { Range: "bytes=0-0" },
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(PLAYBACK_SOURCE_PROBE_TIMEOUT_MS),
    });
    return await readPlaybackSourceProbe(response);
  } catch {
    return undefined;
  } finally {
    nextProbeAt.set(mediaSession, performance.now() + PLAYBACK_SOURCE_PROBE_MIN_INTERVAL_MS);
  }
}
