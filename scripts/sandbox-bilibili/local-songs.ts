import type { Stats } from "node:fs";
import type { ServerResponse } from "node:http";

import { createHash } from "node:crypto";
import { closeSync, createReadStream, fstatSync, openSync, readFileSync, statSync } from "node:fs";
import { extname, isAbsolute } from "node:path";

import { tryBv2av } from "../../src/common/utils/bv";

export interface SandboxLocalSong {
  file: string;
  title: string;
  artist: string;
  duration: number;
  cover?: string;
  mime: "audio/mp4";
  codec: "mp4a.40.2";
  aid: number;
  bvid: string;
  fileState: { size: number; mtimeMs: number; ctimeMs: number; ino: number; dev: number };
}

function fileState(info: Stats) {
  return { size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, ino: info.ino, dev: info.dev };
}

function sameFileState(left: SandboxLocalSong["fileState"], right: SandboxLocalSong["fileState"]) {
  return (
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs &&
    left.ino === right.ino &&
    left.dev === right.dev
  );
}

export function loadSandboxLocalSongs(manifestPath: string): SandboxLocalSong[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch {
    throw new Error("无法读取本机歌曲清单，请检查文件是否存在且为有效 JSON");
  }
  if (!parsed || typeof parsed !== "object" || !("songs" in parsed) || !Array.isArray(parsed.songs)) {
    throw new Error("本机歌曲清单缺少 songs 数组");
  }
  if (!parsed.songs.length) throw new Error("本机歌曲清单至少需要一首歌");

  const songs = parsed.songs.map((entry: unknown, index: number): SandboxLocalSong => {
    if (!entry || typeof entry !== "object") throw new Error(`第 ${index + 1} 首歌曲配置无效`);
    const fields = entry as Record<string, unknown>;
    const { file, title, artist, duration } = fields;
    if (
      typeof file !== "string" ||
      !isAbsolute(file) ||
      typeof title !== "string" ||
      !title.trim() ||
      typeof artist !== "string" ||
      !artist.trim() ||
      typeof duration !== "number" ||
      !Number.isFinite(duration) ||
      duration <= 0
    ) {
      throw new Error(`第 ${index + 1} 首歌曲的文件、名称或时长无效`);
    }
    const extension = extname(file).toLowerCase();
    if (extension !== ".m4a") {
      throw new Error(`第 ${index + 1} 首歌曲需要 AAC 编码的 M4A 文件`);
    }
    let digest: string;
    let initialState: SandboxLocalSong["fileState"];
    try {
      const info = statSync(file);
      if (!info.isFile() || info.size === 0) throw new Error("invalid file");
      initialState = fileState(info);
      digest = createHash("sha256").update(readFileSync(file)).digest("hex");
      if (!sameFileState(initialState, fileState(statSync(file)))) throw new Error("file changed");
    } catch {
      throw new Error(`第 ${index + 1} 首歌曲无法读取`);
    }
    const alphabet = "FcwAPNKTMug3GV5Lj7EJnHpWsx4tb8haYeviqBz6rkCy12mUSDQX9RdoZf";
    let value = BigInt(`0x${digest.slice(0, 16)}`);
    let suffix = "";
    for (let digit = 0; digit < 9; digit += 1) {
      suffix = alphabet[Number(value % 58n)] + suffix;
      value /= 58n;
    }
    const bvid = `BV1${suffix}`;
    const aid = tryBv2av(bvid);
    if (!aid) throw new Error(`第 ${index + 1} 首歌曲的标识无效`);
    return {
      file,
      cover:
        typeof fields.cover === "string" && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(fields.cover)
          ? fields.cover
          : undefined,
      title: title.trim(),
      artist: artist.trim(),
      duration,
      mime: "audio/mp4",
      codec: "mp4a.40.2",
      aid,
      bvid,
      fileState: initialState,
    };
  });
  if (new Set(songs.map(song => song.aid)).size !== songs.length) {
    throw new Error("本机歌曲清单包含重复歌曲或标识冲突");
  }
  return songs;
}

export function sendSandboxLocalSong(
  song: SandboxLocalSong,
  rangeHeader: string | undefined,
  method: string | undefined,
  response: ServerResponse,
) {
  let size: number;
  let descriptor: number | undefined;
  try {
    descriptor = openSync(song.file, "r");
    const info = fstatSync(descriptor);
    if (!info.isFile() || info.size === 0 || !sameFileState(song.fileState, fileState(info))) {
      throw new Error("invalid file");
    }
    size = info.size;
  } catch {
    if (descriptor !== undefined) closeSync(descriptor);
    response.writeHead(503, { "Cache-Control": "no-store" });
    response.end();
    return;
  }

  let start = 0;
  let end = size - 1;
  if (rangeHeader) {
    const range = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
    if (!range || (!range[1] && !range[2])) {
      closeSync(descriptor);
      response.writeHead(416, { "Content-Range": `bytes */${size}`, "Cache-Control": "no-store" });
      response.end();
      return;
    }
    if (range[1]) {
      start = Number(range[1]);
      if (range[2]) end = Math.min(Number(range[2]), end);
    } else {
      const suffix = Number(range[2]);
      start = suffix ? Math.max(0, size - suffix) : size;
    }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || start > end) {
      closeSync(descriptor);
      response.writeHead(416, { "Content-Range": `bytes */${size}`, "Cache-Control": "no-store" });
      response.end();
      return;
    }
    response.statusCode = 206;
    response.setHeader("Content-Range", `bytes ${start}-${end}/${size}`);
  }
  response.setHeader("Content-Type", song.mime);
  response.setHeader("Accept-Ranges", "bytes");
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Content-Length", String(end - start + 1));
  if (method === "HEAD") {
    closeSync(descriptor);
    response.end();
    return;
  }
  const stream = createReadStream(song.file, { fd: descriptor, start, end, autoClose: true });
  stream.once("error", () => {
    if (response.headersSent) response.destroy();
    else {
      response.removeHeader("Content-Length");
      response.removeHeader("Content-Range");
      response.writeHead(503, { "Cache-Control": "no-store" });
      response.end();
    }
  });
  response.once("close", () => stream.destroy());
  stream.pipe(response);
}
