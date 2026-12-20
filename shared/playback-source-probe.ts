import { PLAYBACK_SOURCE_PROBE_MIN_INTERVAL_MS } from "./bilibili-media-source";

export const PLAYBACK_SOURCE_PROBE_TIMEOUT_MS = 2000;

const MAX_SOURCE_SWITCH_INTERVAL_MS = 3000;
const FIRST_BYTE_RANGE = /^bytes 0-0\/[1-9]\d*$/i;

export function randomPlaybackSourceInterval() {
  const range = MAX_SOURCE_SWITCH_INTERVAL_MS - PLAYBACK_SOURCE_PROBE_MIN_INTERVAL_MS + 1;
  return PLAYBACK_SOURCE_PROBE_MIN_INTERVAL_MS + Math.floor(Math.random() * range);
}

export async function waitForPlaybackSourceSwitch(signal?: AbortSignal) {
  if (signal?.aborted) return;
  await new Promise<void>(resolve => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, randomPlaybackSourceInterval());
    signal?.addEventListener("abort", done, { once: true });
  });
}

export async function readPlaybackSourceProbe(response: Response): Promise<PlaybackSourceProbe> {
  const reader = response.body?.getReader();
  try {
    const matchingRange = response.status === 206 && FIRST_BYTE_RANGE.test(response.headers.get("content-range") ?? "");
    const firstByte = matchingRange && reader ? (await reader.read()).value : undefined;
    return { httpStatus: response.status, reachable: firstByte?.byteLength === 1 };
  } finally {
    void reader?.cancel().catch(() => undefined);
  }
}
