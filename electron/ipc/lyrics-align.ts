import { BrowserWindow, dialog, ipcMain, session } from "electron";
import got from "got";
import { open, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

import { ALIGN_TOKEN_EXCHANGE_URL, matchAlignRoute, normalizeAlignServerUrl } from "@shared/lyrics-align";

import type { registerStoreHandlers } from "./store";

import { appSettingsStore, userStore } from "../store";
import { channel } from "./channel";
import { isLocalMusicFile, localMusicFileId } from "./local-music";

class AlignTransportError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const errorResponse = (status: number, message: string): AlignResponse => ({
  status,
  data: { error: { code: "CLIENT", message } },
});

// token 只在主进程里换、只在主进程里用，渲染层拿不到
let cachedToken: { token: string; sessdata: string } | undefined;

async function exchangeToken(): Promise<string> {
  // 本地 mock 开发：biu-align-server 的 `pnpm token` 签出的测试 token，正式密钥换不出能在本机服务验签的 token
  if (process.env.BIU_ALIGN_TOKEN) return process.env.BIU_ALIGN_TOKEN;
  const [sessdata] = await session.defaultSession.cookies.get({ name: "SESSDATA", domain: ".bilibili.com" });
  if (!sessdata?.value) throw new AlignTransportError(401, "请先登录 B 站，上传歌词、报错和逐字对齐都要用登录身份");
  if (cachedToken?.sessdata === sessdata.value) return cachedToken.token;
  const res = await got.post(ALIGN_TOKEN_EXCHANGE_URL, {
    json: { cookie: `SESSDATA=${sessdata.value}` },
    timeout: { request: 10_000 },
    retry: { limit: 0 },
    throwHttpErrors: false,
  });
  if (res.statusCode === 401 || res.statusCode === 400) {
    throw new AlignTransportError(401, "B 站登录已失效，请重新登录后再试");
  }
  if (res.statusCode !== 200) {
    throw new AlignTransportError(502, `登录服务暂时不可用（HTTP ${res.statusCode}），请稍后再试`);
  }
  const token = (JSON.parse(res.body) as { token?: unknown }).token;
  if (typeof token !== "string" || !token) throw new AlignTransportError(502, "登录服务返回的数据不对，请稍后再试");
  cachedToken = { token, sessdata: sessdata.value };
  return token;
}

async function send(base: string, req: AlignRequest, token: string | undefined): Promise<AlignResponse> {
  const res = await got(`${base}${req.path}`, {
    method: req.method,
    ...(req.method === "POST" ? { json: req.body ?? {} } : {}),
    headers: token ? { authorization: `Bearer ${token}` } : {},
    timeout: { request: 15_000 },
    // 5xx / 限流不重试：惩罚窗口里加戳只会延长限制（AGENTS.md「网络请求」）
    retry: { limit: 0 },
    throwHttpErrors: false,
  });
  let data: unknown;
  try {
    data = JSON.parse(res.body);
  } catch {
    return errorResponse(
      res.statusCode,
      `歌词对齐服务返回了无法识别的内容（HTTP ${res.statusCode}），请检查设置里的服务地址`,
    );
  }
  return { status: res.statusCode, data };
}

export async function alignRequest(req: AlignRequest): Promise<AlignResponse> {
  const route = matchAlignRoute(req.method, req.path);
  if (!route) return errorResponse(400, "不支持的歌词对齐请求");
  const base = normalizeAlignServerUrl(appSettingsStore.get("appSettings").alignServerUrl);
  try {
    const res = await send(base, req, route.auth ? await exchangeToken() : undefined);
    // token 过期 / 服务端换了密钥：重新换一次再发，仍 401 就交给用户（不循环）
    if (res.status === 401 && route.auth && cachedToken) {
      cachedToken = undefined;
      return await send(base, req, await exchangeToken());
    }
    return res;
  } catch (err) {
    if (err instanceof AlignTransportError) return errorResponse(err.status, err.message);
    const code = (err as { code?: string }).code ?? "";
    return errorResponse(0, `连不上歌词对齐服务（${base}${code ? `，${code}` : ""}），请检查网络或设置里的服务地址`);
  }
}

const MAX_LOCAL_AUDIO_BYTES = 60 * 1024 * 1024;

type ReadLocalFavorites = ReturnType<typeof registerStoreHandlers>;
const activeOwner = () => (userStore.get("isLogin") ? userStore.get("mid") : undefined);

async function findFavoriteIds(readLocalFavorites: ReadLocalFavorites, owner: number | undefined, audioUrl: string) {
  if (!owner) return new Set<string>();
  const { folderItems } = await readLocalFavorites(owner);
  const ids = new Set<string>();
  for (const items of Object.values(folderItems ?? {})) {
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      if (item?.type !== 12 || item.audioUrl !== audioUrl || item.invalid) continue;
      if (item.source === "local" || (item.source === undefined && !item.ownerMid && !item.ownerName)) {
        ids.add(String(item.rid));
      }
    }
  }
  return ids;
}

async function resolveLocalAlignFile(
  audioUrl: string,
  libraryDirs: string[],
  readFavoriteIds: () => Promise<Set<string>>,
) {
  const unrecognized = "请把这首歌加入本地收藏或从本地音乐打开，再试一次";
  const unavailable = "无法读取原音频，请检查文件是否已移动或删除";
  let requested: string;
  try {
    const url = new URL(audioUrl);
    if (url.search || url.hash) throw new Error("invalid local audio URL");
    requested = fileURLToPath(url);
  } catch {
    throw new AlignTransportError(400, unavailable);
  }
  if (!isLocalMusicFile(requested)) throw new AlignTransportError(400, "这个本地音频格式暂不支持对齐");

  const requestedDir = path.dirname(requested);
  const inLibrary = libraryDirs.some(dir => path.relative(dir, requestedDir) === "");
  const favoriteIds = inLibrary ? undefined : await readFavoriteIds();
  if (favoriteIds?.size === 0) throw new AlignTransportError(400, unrecognized);

  try {
    const [realDir, file] = await Promise.all([realpath(requestedDir), realpath(requested)]);
    if (path.relative(realDir, path.dirname(file)) !== "" || !isLocalMusicFile(file)) {
      throw new AlignTransportError(400, unavailable);
    }
    if (favoriteIds && !favoriteIds.has(localMusicFileId(file))) {
      throw new AlignTransportError(400, "原音频的位置已变更，请重新收藏这首歌");
    }
    const info = await stat(file);
    if (!info.isFile() || !info.size) throw new Error("not an audio file");
    if (info.size > MAX_LOCAL_AUDIO_BYTES) throw new AlignTransportError(413, "本地音频超过 60 MB，暂不支持对齐");
    return { file, info, fromFavorite: !inLibrary, format: path.extname(file).slice(1).toLowerCase() };
  } catch (err) {
    if (err instanceof AlignTransportError) throw err;
    throw new AlignTransportError(400, unavailable);
  }
}

export async function alignLocalSong(
  req: Parameters<ElectronAPI["alignLocalSong"]>[0],
  confirm: (file: string, server: string) => Promise<boolean>,
  readLocalFavorites: ReadLocalFavorites,
): Promise<AlignResponse> {
  if (typeof req?.audioUrl !== "string" || typeof req.lyrics !== "string" || !req.lyrics.trim()) {
    return errorResponse(400, "这首歌还没有可对齐的歌词");
  }
  const lyrics = Buffer.from(req.lyrics, "utf8");
  if (lyrics.length > 256 * 1024) return errorResponse(413, "歌词过长，无法上传对齐");

  const settings = appSettingsStore.get("appSettings");
  const base = normalizeAlignServerUrl(settings.alignServerUrl);
  const owner = activeOwner();
  try {
    const { file, info, format, fromFavorite } = await resolveLocalAlignFile(
      req.audioUrl,
      settings.localMusicDirs,
      () => findFavoriteIds(readLocalFavorites, owner, req.audioUrl),
    );
    const checkOwner = () => {
      if (fromFavorite && activeOwner() !== owner) {
        throw new AlignTransportError(409, "歌单账号已切换，请重新打开这首歌");
      }
    };
    checkOwner();
    if (!(await confirm(file, new URL(base).host))) return { status: 204, data: null };
    checkOwner();
    const token = await exchangeToken();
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
        return errorResponse(409, "本地音频在确认期间发生变化，请重新打开歌曲后再对齐");
      }
      checkOwner();
      const audio = handle.createReadStream({ autoClose: false, end: info.size - 1 });
      const body = Readable.from(
        (async function* () {
          yield lyrics;
          yield* audio;
        })(),
      );
      try {
        const res = await got.post(`${base}/align/local-jobs`, {
          body,
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/octet-stream",
            "content-length": String(lyrics.length + info.size),
            "x-biu-audio-format": format,
            "x-biu-lyrics-bytes": String(lyrics.length),
          },
          followRedirect: false,
          retry: { limit: 0 },
          timeout: { request: 180_000 },
          throwHttpErrors: false,
        });
        if (res.statusCode === 401) cachedToken = undefined;
        if (res.statusCode === 404) return errorResponse(404, "当前歌词对齐服务还不支持本地歌曲，请先升级服务");
        try {
          return { status: res.statusCode, data: JSON.parse(res.body) as unknown };
        } catch {
          if (res.statusCode === 413) return errorResponse(413, "对齐服务的上传大小限制不足，无法提交这份音频");
          return errorResponse(res.statusCode, `对齐服务没有接受本地音频（HTTP ${res.statusCode}）`);
        }
      } finally {
        body.destroy();
        audio.destroy();
      }
    } finally {
      await handle.close();
    }
  } catch (err) {
    if (err instanceof AlignTransportError) return errorResponse(err.status, err.message);
    return errorResponse(0, "本地音频上传中断，请检查文件和网络后再试");
  }
}

export function registerLyricsAlignHandlers(readLocalFavorites: ReadLocalFavorites) {
  ipcMain.handle(channel.lyrics.alignRequest, (_, req: AlignRequest) => alignRequest(req));
  ipcMain.handle(channel.lyrics.alignLocalSong, (event, req: Parameters<ElectronAPI["alignLocalSong"]>[0]) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window) return errorResponse(403, "请从播放器确认上传本地音频");
    // 确认由主进程显示，渲染层拿到 IPC 也不能自行把本地文件发走。
    return alignLocalSong(
      req,
      async (file, server) => {
        const { response } = await dialog.showMessageBox(window, {
          type: "question",
          message: "上传当前音频进行逐字对齐？",
          detail: `${file}\n对齐服务：${server}\n歌词结果只保存在本机。`,
          buttons: ["取消", "上传并对齐"],
          defaultId: 0,
          cancelId: 0,
        });
        return response === 1;
      },
      readLocalFavorites,
    );
  });
}
