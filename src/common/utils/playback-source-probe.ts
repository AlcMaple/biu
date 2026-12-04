import { PLAYBACK_SOURCE_PROBE_MIN_INTERVAL_MS } from "@shared/bilibili-media-source";
import { isBilibiliMediaProxyUrl } from "@shared/bilibili-web-proxy";
import { PLAYBACK_SOURCE_PROBE_TIMEOUT_MS, readPlaybackSourceProbe } from "@shared/playback-source-probe";

const MAX_PROBE_INTERVAL_MS = 3000;

let nextProbeAt = 0;
let queuedProbe: Promise<PlaybackSourceProbe | undefined> = Promise.resolve(undefined);

export function schedulePlaybackSourceProbe(
  probe: () => Promise<PlaybackSourceProbe | undefined>,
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
      const range = MAX_PROBE_INTERVAL_MS - PLAYBACK_SOURCE_PROBE_MIN_INTERVAL_MS + 1;
      const intervalMs = PLAYBACK_SOURCE_PROBE_MIN_INTERVAL_MS + Math.floor(Math.random() * range);
      nextProbeAt = performance.now() + intervalMs;
    }
  });
  queuedProbe = result.catch(() => undefined);
  return result;
}

export async function probeWebPlaybackSource(
  url: string,
  signal: AbortSignal,
): Promise<PlaybackSourceProbe | undefined> {
  if (!isBilibiliMediaProxyUrl(url) || signal.aborted) return undefined;
  try {
    const response = await fetch(url, {
      cache: "no-store",
      credentials: "same-origin",
      redirect: "error",
      headers: { Range: "bytes=0-0" },
      signal: AbortSignal.any([signal, AbortSignal.timeout(PLAYBACK_SOURCE_PROBE_TIMEOUT_MS)]),
    });
    return await readPlaybackSourceProbe(response);
  } catch {
    return undefined;
  }
}
