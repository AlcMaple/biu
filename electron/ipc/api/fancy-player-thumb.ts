import { app, ipcMain } from "electron";
import log from "electron-log";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";

import { channel } from "../channel";

// 读取源文件 IPC 的大小上限，防止误传超大文件（100MB）
const MAX_SOURCE_FILE_BYTES = 100 * 1024 * 1024;

const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const jpegSignature = Buffer.from([0xff, 0xd8, 0xff]);
const tiffSignatures = [Buffer.from([0x49, 0x49, 0x2a, 0x00]), Buffer.from([0x4d, 0x4d, 0x00, 0x2a])];

function isAvif(bytes: Buffer) {
  if (bytes.length < 16 || bytes.toString("ascii", 4, 8) !== "ftyp") return false;
  const boxEnd = bytes.readUInt32BE(0);
  if (boxEnd < 16 || boxEnd > bytes.length) return false;
  const brand = bytes.toString("ascii", 8, 12);
  if (brand === "avif" || brand === "avis") return true;
  for (let i = 16; i + 4 <= boxEnd; i += 4) {
    const compatible = bytes.toString("ascii", i, i + 4);
    if (compatible === "avif" || compatible === "avis") return true;
  }
  return false;
}

// 文件选择器的扩展名过滤不能替主进程确认文件内容。
const imageSignatures = new Map<string, (bytes: Buffer) => boolean>([
  [".jpg", bytes => bytes.subarray(0, 3).equals(jpegSignature)],
  [".jpeg", bytes => bytes.subarray(0, 3).equals(jpegSignature)],
  [".png", bytes => bytes.subarray(0, 8).equals(pngSignature)],
  [".gif", bytes => ["GIF87a", "GIF89a"].includes(bytes.toString("ascii", 0, 6))],
  [".webp", bytes => bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP"],
  [
    ".bmp",
    bytes => bytes.length >= 26 && bytes.toString("ascii", 0, 2) === "BM" && bytes.readUInt32LE(2) <= bytes.length,
  ],
  [".tiff", bytes => tiffSignatures.some(signature => bytes.subarray(0, 4).equals(signature))],
  [".avif", isAvif],
]);

function thumbsDir(): string {
  return path.join(app.getPath("userData"), "fancy-player-thumbs");
}

function thumbPathFor(sourcePath: string): string {
  const hash = crypto.createHash("sha1").update(sourcePath).digest("hex");
  return path.join(thumbsDir(), `${hash}.jpg`);
}

async function ensureThumbsDir() {
  try {
    await fsp.mkdir(thumbsDir(), { recursive: true });
  } catch (err) {
    log.error("[fancy-player-thumb] mkdir failed:", err);
  }
}

export function registerFancyPlayerThumbHandlers() {
  // 命中缓存则返回缩略图绝对路径，否则返回 null
  ipcMain.handle(channel.fancyPlayer.peekThumb, async (_event, sourcePath: string) => {
    if (!sourcePath) return null;
    const target = thumbPathFor(sourcePath);
    try {
      await fsp.access(target);
      return target;
    } catch {
      return null;
    }
  });

  ipcMain.handle(channel.fancyPlayer.readSourceFile, async (_event, sourcePath: unknown) => {
    if (typeof sourcePath !== "string" || !path.isAbsolute(sourcePath)) return null;
    const matchesImage = imageSignatures.get(path.extname(sourcePath).toLowerCase());
    if (!matchesImage) return null;
    try {
      const stat = await fsp.stat(sourcePath);
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_SOURCE_FILE_BYTES) {
        log.warn("[fancy-player-thumb] skip file:", sourcePath, "size:", stat.size);
        return null;
      }
      const file = await fsp.open(sourcePath, "r");
      try {
        const opened = await file.stat();
        if (!opened.isFile() || opened.size === 0 || opened.size > MAX_SOURCE_FILE_BYTES) return null;
        const bytes = Buffer.alloc(opened.size);
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
          if (bytesRead === 0) return null;
          offset += bytesRead;
        }
        return matchesImage(bytes) ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : null;
      } finally {
        await file.close();
      }
    } catch (err) {
      log.error("[fancy-player-thumb] read failed:", sourcePath, err);
      return null;
    }
  });

  // 写入渲染进程生成好的 JPEG 缩略图数据
  ipcMain.handle(channel.fancyPlayer.saveThumb, async (_event, sourcePath: string, data: Uint8Array) => {
    if (!sourcePath || !data || data.byteLength === 0) return null;
    const target = thumbPathFor(sourcePath);
    try {
      await ensureThumbsDir();
      await fsp.writeFile(target, Buffer.from(data.buffer, data.byteOffset, data.byteLength));
      return target;
    } catch (err) {
      log.error("[fancy-player-thumb] save failed:", sourcePath, err);
      return null;
    }
  });

  ipcMain.handle(channel.fancyPlayer.removeThumb, async (_event, sourcePath: string) => {
    if (!sourcePath) return false;
    try {
      await fsp.unlink(thumbPathFor(sourcePath));
      return true;
    } catch {
      return false;
    }
  });
}
