export const PLAYBACK_SOURCE_PROBE_TIMEOUT_MS = 2000;

const FIRST_BYTE_RANGE = /^bytes 0-0\/[1-9]\d*$/i;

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
