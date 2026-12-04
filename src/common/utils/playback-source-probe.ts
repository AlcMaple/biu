import { PLAYBACK_SOURCE_PROBE_MIN_INTERVAL_MS } from "@shared/bilibili-media-source";
import { isBilibiliMediaProxyUrl, isRejectedBilibiliMediaSource } from "@shared/bilibili-web-proxy";
import { PLAYBACK_SOURCE_PROBE_TIMEOUT_MS, readPlaybackSourceProbe } from "@shared/playback-source-probe";

export type NextPlaybackSourceProbe = PlaybackSourceProbe & { sourceRejected?: true };

const MAX_PROBE_INTERVAL_MS = 3000;

let nextProbeAt = 0;
let queuedProbe: Promise<NextPlaybackSourceProbe | undefined> = Promise.resolve(undefined);

function randomPlaybackSourceInterval() {
  const range = MAX_PROBE_INTERVAL_MS - PLAYBACK_SOURCE_PROBE_MIN_INTERVAL_MS + 1;
  return PLAYBACK_SOURCE_PROBE_MIN_INTERVAL_MS + Math.floor(Math.random() * range);
}

export async function waitForPlaybackSourceSwitch(signal: AbortSignal) {
  if (signal.aborted) return;
  await new Promise<void>(resolve => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, randomPlaybackSourceInterval());
    signal.addEventListener("abort", done, { once: true });
  });
}

export function schedulePlaybackSourceProbe(
  probe: () => Promise<NextPlaybackSourceProbe | undefined>,
  canProbe: () => boolean,
) {
  const result = queuedProbe.then(async () => {
    if (!canProbe()) return undefined;
    const waitMs = Math.ceil(nextProbeAt - performance.now());
    if (waitMs > 0) await new Promise<void>(resolve => setTimeout(resolve, waitMs));
    if (!canProbe()) return undefined;
    try {
      return await probe();
    } finally {
      nextProbeAt = performance.now() + randomPlaybackSourceInterval();
    }
  });
  queuedProbe = result.catch(() => undefined);
  return result;
}

export async function probeWebPlaybackSource(
  url: string,
  signal: AbortSignal,
): Promise<NextPlaybackSourceProbe | undefined> {
  if (!isBilibiliMediaProxyUrl(url) || signal.aborted) return undefined;
  try {
    const response = await fetch(url, {
      cache: "no-store",
      credentials: "same-origin",
      redirect: "error",
      headers: { Range: "bytes=0-0" },
      signal: AbortSignal.any([signal, AbortSignal.timeout(PLAYBACK_SOURCE_PROBE_TIMEOUT_MS)]),
    });
    const result = await readPlaybackSourceProbe(response);
    if (isRejectedBilibiliMediaSource(result.httpStatus, response.headers)) {
      return { ...result, sourceRejected: true };
    }
    return result;
  } catch {
    return undefined;
  }
}
