import type { Request } from "express";

import { execFile } from "node:child_process";
import { open } from "node:fs/promises";
import { promisify } from "node:util";

import { AlignError, isStorageFull } from "./errors.js";
import { parseLyrics } from "./lyrics.js";

const run = promisify(execFile);
const MAX_AUDIO_BYTES = 60 * 1024 * 1024;
const MAX_LYRICS_BYTES = 256 * 1024;

const demuxers = new Map([
  ["mp3", "mp3"],
  ["flac", "flac"],
  ["wav", "wav"],
  ["m4a", "mov"],
  ["aac", "aac"],
  ["ogg", "ogg"],
  ["wma", "asf"],
  ["aiff", "aiff"],
]);

export function localAudioUpload(req: Request) {
  const format = demuxers.get(req.get("x-biu-audio-format") ?? "");
  const lyricsBytes = Number(req.get("x-biu-lyrics-bytes"));
  const total = Number(req.get("content-length"));
  if (
    !format ||
    !req.is("application/octet-stream") ||
    req.get("content-encoding") ||
    !Number.isSafeInteger(lyricsBytes) ||
    lyricsBytes < 1 ||
    lyricsBytes > MAX_LYRICS_BYTES ||
    !Number.isSafeInteger(total) ||
    total <= lyricsBytes
  )
    throw new AlignError("BAD_REQUEST", "本地音频上传参数无效");
  if (total - lyricsBytes > MAX_AUDIO_BYTES) throw new AlignError("LOCAL_AUDIO_TOO_LARGE");

  return async (destination: string) => {
    const file = await open(destination, "wx", 0o600);
    const lyricBuffer = Buffer.alloc(lyricsBytes);
    let received = 0;
    let lines: ReturnType<typeof parseLyrics> | undefined;
    try {
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        const bytes = chunk as Buffer;
        const metadata = Math.max(0, Math.min(lyricsBytes - received, bytes.length));
        if (metadata) bytes.copy(lyricBuffer, received, 0, metadata);
        received += bytes.length;
        if (received > total) throw new AlignError("LOCAL_AUDIO_TOO_LARGE");
        if (!lines && received >= lyricsBytes) lines = parseLyrics(lyricBuffer.toString("utf8"));
        if (metadata < bytes.length) await file.writeFile(bytes.subarray(metadata));
      }
      if (!lines || received !== total) throw new AlignError("LOCAL_AUDIO_INVALID");
      return { format, lines };
    } finally {
      await file.close();
    }
  };
}

export async function decodeLocalAudio(input: string, format: string, output: string, maxDuration: number) {
  try {
    // 固定解复用器和协议，上传的内容不能要求解码器加载外部音轨或网络地址。
    await run(
      "ffmpeg",
      [
        "-v",
        "error",
        "-xerror",
        "-nostdin",
        "-protocol_whitelist",
        "file",
        "-f",
        format,
        ...(format === "mov" ? ["-enable_drefs", "0"] : []),
        "-i",
        input,
        "-map",
        "0:a:0",
        "-vn",
        "-ac",
        "2",
        "-ar",
        "44100",
        "-t",
        String(maxDuration + 1),
        "-c:a",
        "pcm_s16le",
        output,
      ],
      { timeout: 90_000, maxBuffer: 64 * 1024 },
    );
    const { stdout } = await run(
      "ffprobe",
      ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", output],
      {
        timeout: 10_000,
      },
    );
    const duration = Number(stdout.trim());
    if (!Number.isFinite(duration) || duration <= 0) throw new AlignError("LOCAL_AUDIO_INVALID");
    if (duration > maxDuration) throw new AlignError("LOCAL_AUDIO_TOO_LONG");
    return duration;
  } catch (err) {
    if (err instanceof AlignError) throw err;
    if (isStorageFull(err)) throw new AlignError("STORAGE_FULL");
    if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new AlignError("LOCAL_AUDIO_UNAVAILABLE");
    throw new AlignError("LOCAL_AUDIO_INVALID", String(err));
  }
}
