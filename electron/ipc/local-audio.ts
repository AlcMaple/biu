import { open, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { registerStoreHandlers } from "./store";

import { appSettingsStore, userStore } from "../store";
import { isLocalMusicFile, localMusicFileId } from "./local-music";

export class LocalAudioError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export type ReadLocalFavorites = ReturnType<typeof registerStoreHandlers>;
const activeOwner = () => (userStore.get("isLogin") ? userStore.get("mid") : undefined);

async function findFavoriteIds(readLocalFavorites: ReadLocalFavorites, owner: number | undefined, audioUrl: string) {
  if (!owner) return new Set<string>();
  const { folderItems, localAudioUrls } = await readLocalFavorites(owner);
  const ids = new Set<string>();
  for (const items of Object.values(folderItems ?? {})) {
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      if (item?.type !== 12 || item.invalid || (item.audioUrl ?? localAudioUrls?.[item.rid]) !== audioUrl) continue;
      if (item.source === "local" || (item.source === undefined && !item.ownerMid && !item.ownerName)) {
        ids.add(String(item.rid));
      }
    }
  }
  return ids;
}

async function resolveAudioPath(
  audioUrl: string,
  libraryDirs: string[],
  readFavoriteIds: () => Promise<Set<string>>,
  maxBytes: number,
  action: string,
) {
  const unrecognized = "请把这首歌加入本地收藏或从本地音乐打开，再试一次";
  const unavailable = "无法读取原音频，请检查文件是否已移动或删除";
  let requested: string;
  try {
    const url = new URL(audioUrl);
    if (url.search || url.hash) throw new Error("invalid local audio URL");
    requested = fileURLToPath(url);
  } catch {
    throw new LocalAudioError(400, unavailable);
  }
  if (!isLocalMusicFile(requested)) throw new LocalAudioError(400, `这个本地音频格式暂不支持${action}`);

  const requestedDir = path.dirname(requested);
  const inLibrary = libraryDirs.some(dir => path.relative(dir, requestedDir) === "");
  const favoriteIds = inLibrary ? undefined : await readFavoriteIds();
  if (favoriteIds?.size === 0) throw new LocalAudioError(400, unrecognized);

  try {
    const [realDir, file] = await Promise.all([realpath(requestedDir), realpath(requested)]);
    if (path.relative(realDir, path.dirname(file)) !== "" || !isLocalMusicFile(file)) {
      throw new LocalAudioError(400, unavailable);
    }
    if (favoriteIds && !favoriteIds.has(localMusicFileId(file))) {
      throw new LocalAudioError(400, "原音频的位置已变更，请重新收藏这首歌");
    }
    const info = await stat(file);
    if (!info.isFile() || !info.size) throw new Error("not an audio file");
    if (info.size > maxBytes) {
      throw new LocalAudioError(413, `本地音频超过 ${maxBytes / 1024 ** 2} MB，暂不支持${action}`);
    }
    return { file, info, fromFavorite: !inLibrary, format: path.extname(file).slice(1).toLowerCase() };
  } catch (err) {
    if (err instanceof LocalAudioError) throw err;
    throw new LocalAudioError(400, unavailable);
  }
}

export async function resolveLocalAudioFile(
  audioUrl: string,
  readLocalFavorites: ReadLocalFavorites,
  maxBytes: number,
  action: string,
) {
  const owner = activeOwner();
  const entry = await resolveAudioPath(
    audioUrl,
    appSettingsStore.get("appSettings").localMusicDirs,
    () => findFavoriteIds(readLocalFavorites, owner, audioUrl),
    maxBytes,
    action,
  );
  const checkOwner = () => {
    if (entry.fromFavorite && activeOwner() !== owner) {
      throw new LocalAudioError(409, "歌单账号已切换，请重新打开这首歌");
    }
  };
  checkOwner();
  return { ...entry, checkOwner };
}

export async function openVerifiedAudio(
  { file, info, checkOwner }: Awaited<ReturnType<typeof resolveLocalAudioFile>>,
  action: string,
) {
  const handle = await open(file, "r");
  try {
    const current = await handle.stat();
    if (
      !current.isFile() ||
      current.ino !== info.ino ||
      current.dev !== info.dev ||
      current.size !== info.size ||
      current.mtimeMs !== info.mtimeMs
    ) {
      throw new LocalAudioError(409, `本地音频在确认期间发生变化，请重新打开歌曲后再${action}`);
    }
    checkOwner();
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}
