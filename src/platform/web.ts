import type { PlaybackHosts } from "@/common/utils/playback-memory";
import type { WebPlaybackClient } from "@shared/web-playback-memory";

import { isOfflineDemo, isSandbox } from "@/common/offline-demo";
import {
  getWebNeteaseLyrics,
  getWebProviderLyrics,
  matchWebNeteaseAudio,
  searchWebLrclibLyrics,
  searchWebNeteaseSongs,
  searchWebProviderLyrics,
  getWebAiSubtitle,
} from "@/service/web-lyrics";
import { WEB_ALIGN_PROXY_ROOT } from "@shared/lyrics-align";
import {
  PLAY_RANKING_LOCAL_KEY,
  updateRankingLocal,
  type RankingLocalAction,
  type RankingLocalState,
} from "@shared/play-ranking";
import { StoreNameMap } from "@shared/store";

import type { Logger, Platform } from "./types";

import { installWebLogTransport, reportWebLog } from "./web-log-transport";
import { planAccountPlaylists } from "./web-playlist-account";

const STORE_KEY_PREFIX = isSandbox ? "biu-sandbox:" : isOfflineDemo ? "biu-demo:" : "biu:";
const WEB_STORE_DATABASE = isSandbox ? "biu-sandbox-web-store" : isOfflineDemo ? "biu-demo-web-store" : "biu-web-store";
const WEB_STORE_OBJECT_STORE = "stores";

// 歌单、同步基线与滚动备份会随用户数据增长；localStorage 的同步配额不适合承载它们。
// 歌词缓存存了逐字对齐结果和平台逐字时间轴，一首约 20 KB，几百首就会撑爆 5 MB 配额、之后静默写不进去。
// 轻量设置保留 localStorage，以避免扩大迁移面。
const highCapacityStores = new Set<StoreName>([
  StoreNameMap.LocalFavorites,
  StoreNameMap.LocalFavItems,
  StoreNameMap.Tags,
  StoreNameMap.PlaylistSyncMeta,
  StoreNameMap.PlaylistSyncBackups,
  StoreNameMap.PlayCounts,
  StoreNameMap.LyricsCache,
]);

let databasePromise: Promise<IDBDatabase | undefined> | undefined;

const noop = () => {};
const asyncNoop = async () => {};
const unsubscribe = () => noop;

const getStorage = (): Storage | undefined => {
  try {
    return typeof window === "undefined" ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
};

// 浏览器拿不到 B 站 cookie 和对齐服务 token：同源 BFF 用 Web 登录会话换 token 再转发（web-server/align-proxy.ts）
async function webAlignRequest(req: AlignRequest): Promise<AlignResponse> {
  try {
    const res = await fetch(`${WEB_ALIGN_PROXY_ROOT}${req.path}`, {
      redirect: "error",
      method: req.method,
      credentials: "same-origin",
      cache: "no-store",
      headers: req.method === "POST" ? { "Content-Type": "application/json" } : undefined,
      body: req.method === "POST" ? JSON.stringify(req.body ?? {}) : undefined,
    });
    try {
      return { status: res.status, data: await res.json() };
    } catch {
      return {
        status: res.status,
        data: { error: { code: "CLIENT", message: `歌词对齐服务暂不可用（HTTP ${res.status}）` } },
      };
    }
  } catch {
    return { status: 0, data: { error: { code: "CLIENT", message: "连不上歌词对齐服务，请检查网络" } } };
  } finally {
    if (process.env.BIU_SANDBOX === "true" && req.path.startsWith("/replacements/"))
      window.dispatchEvent(new CustomEvent("review-counts", { detail: req.path }));
  }
}

const storageKey = (name: StoreName) => `${STORE_KEY_PREFIX}${String(name)}`;

function openDatabase(): Promise<IDBDatabase | undefined> {
  if (databasePromise) return databasePromise;
  if (typeof indexedDB === "undefined") return Promise.resolve(undefined);

  databasePromise = new Promise(resolve => {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(WEB_STORE_DATABASE, 1);
    } catch (err) {
      console.error("[web.store] IndexedDB unavailable:", err);
      resolve(undefined);
      return;
    }
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(WEB_STORE_OBJECT_STORE)) {
        request.result.createObjectStore(WEB_STORE_OBJECT_STORE);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => {
      console.error("[web.store] IndexedDB open failed:", request.error);
      resolve(undefined);
    };
    request.onblocked = () => {
      console.warn("[web.store] IndexedDB upgrade is blocked by another tab");
      resolve(undefined);
    };
  });
  return databasePromise;
}

function readIndexedValue<T>(database: IDBDatabase, key: string): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(WEB_STORE_OBJECT_STORE, "readonly");
    const request = transaction.objectStore(WEB_STORE_OBJECT_STORE).get(key);
    request.onsuccess = () => resolve(request.result as T | undefined);
    request.onerror = () => reject(request.error);
  });
}

function writeIndexedValue(database: IDBDatabase, key: string, value: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(WEB_STORE_OBJECT_STORE, "readwrite");
    transaction.objectStore(WEB_STORE_OBJECT_STORE).put(value, key);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

function readLegacyStore<N extends StoreName>(name: N): StoreDataMap[N] | undefined {
  const value = getStorage()?.getItem(storageKey(name));
  return value == null ? undefined : (JSON.parse(value) as StoreDataMap[N]);
}

const accountPlaylistStores = [StoreNameMap.LocalFavorites, StoreNameMap.LocalFavItems, StoreNameMap.Tags] as const;
const isAccountPlaylistStore = (name: StoreName) =>
  !isOfflineDemo && (accountPlaylistStores as readonly StoreName[]).includes(name);
const accountKey = (mid: number, name: string) => `${STORE_KEY_PREFIX}account:${mid}:${name}`;
const webPlaybackKey = (mid: number, client: WebPlaybackClient) => accountKey(mid, `playback-source:${client}`);

export async function readLegacyWebPlaybackHosts(mid: number, client: WebPlaybackClient) {
  try {
    const database = await openDatabase();
    if (!database) return;
    const key = webPlaybackKey(mid, client);
    if (await readIndexedValue<boolean>(database, `${key}:imported`)) return;
    return await readIndexedValue<PlaybackHosts>(database, key);
  } catch (error) {
    console.warn("[web.store] 无法读取播放源记忆", error);
    return undefined;
  }
}

export async function markWebPlaybackHostsImported(mid: number, client: WebPlaybackClient) {
  const database = await openDatabase();
  if (!database) return;
  try {
    await writeIndexedValue(database, `${webPlaybackKey(mid, client)}:imported`, true);
  } catch (error) {
    console.warn("[web.store] 无法保存播放源记忆迁移状态", error);
  }
}

const legacyClaimKey = `${STORE_KEY_PREFIX}legacy-playlists-claimed`;

// 网页版本地歌单按账号各存一份，未登录时没有歌单（读出空、写入丢弃）。
// switchPlaylistAccount 会先暂停三个 store 的写入，再切换 owner 并重读，避免旧内存写进新账号。
let playlistOwner: number | null = null;
const accountPreparations = new Map<number, Promise<IDBDatabase>>();

export function setWebPlaylistOwner(mid: number | null) {
  playlistOwner = mid;
}

function prepareAccountPlaylists(mid: number): Promise<IDBDatabase> {
  const existing = accountPreparations.get(mid);
  if (existing) return existing;
  const preparation = (async () => {
    const database = await openDatabase();
    if (!database) throw new Error("浏览器存储不可用，本地歌单暂时无法读取");
    const readyKey = accountKey(mid, "ready");
    if (await readIndexedValue(database, readyKey)) return database;

    const meta = (await readSharedStore(StoreNameMap.PlaylistSyncMeta)) ?? {};
    const plan = planAccountPlaylists(meta, mid, (await readIndexedValue(database, legacyClaimKey)) !== undefined);
    if (plan.copyLegacy) {
      for (const name of accountPlaylistStores) {
        const value = await readSharedStore(name);
        if (value !== undefined) await writeIndexedValue(database, accountKey(mid, name), value);
      }
      await writeIndexedValue(database, legacyClaimKey, mid);
    }
    if (plan.resetBaseline) {
      // 同步基线记的是更新前那份共用收藏；新的账号收藏和它对不上，拿它比对会把云端歌单算成删除。
      // 清掉基线让同步走首次合并（只增不删），滚动备份和迁移前备份保留。
      const entry = meta[String(mid)];
      await webSetStore(StoreNameMap.PlaylistSyncMeta, {
        ...meta,
        [String(mid)]: { ...entry, versions: {}, snapshots: {} },
      });
    }
    await writeIndexedValue(database, readyKey, true);
    return database;
  })();
  accountPreparations.set(mid, preparation);
  preparation.catch(() => accountPreparations.delete(mid));
  return preparation;
}

async function webGetStore<N extends StoreName>(name: N): Promise<StoreDataMap[N] | undefined> {
  if (isAccountPlaylistStore(name)) {
    const owner = playlistOwner;
    if (owner === null) return undefined;
    const database = await prepareAccountPlaylists(owner);
    const value = await readIndexedValue<StoreDataMap[N] | null>(database, accountKey(owner, name));
    // 读盘期间又换了账号：这份结果属于上一个账号，交给 rehydrate 会以新账号的名义留在内存里
    if (playlistOwner !== owner) throw new Error("账号已切换，放弃上一个账号的歌单读取");
    return value ?? undefined;
  }
  return readSharedStore(name);
}

async function readSharedStore<N extends StoreName>(name: N): Promise<StoreDataMap[N] | undefined> {
  if (isOfflineDemo) {
    const { DEMO_STORE_DATA } = await import("@/common/offline-demo-fixtures");
    const demoStores: Partial<Record<StoreName, unknown>> = {
      [StoreNameMap.AppSettings]: { appSettings: DEMO_STORE_DATA.appSettings },
      [StoreNameMap.UserLoginInfo]: DEMO_STORE_DATA.user,
      [StoreNameMap.LocalFavorites]: DEMO_STORE_DATA.favorites,
      [StoreNameMap.LocalFavItems]: DEMO_STORE_DATA.localFavItems,
      [StoreNameMap.Tags]: DEMO_STORE_DATA.tags,
    };
    const seeded = demoStores[name];
    if (seeded !== undefined) return seeded as StoreDataMap[N];
  }

  try {
    if (!highCapacityStores.has(name)) return readLegacyStore(name);

    const database = await openDatabase();
    if (!database) return readLegacyStore(name);

    const value = await readIndexedValue<StoreDataMap[N] | null>(database, storageKey(name));
    // null 是 clearStore 留下的 tombstone：不能回退到旧 localStorage，否则已删除歌单会复活。
    if (value !== undefined) return value ?? undefined;

    const legacy = readLegacyStore(name);
    if (legacy === undefined) return undefined;
    await writeIndexedValue(database, storageKey(name), legacy);
    getStorage()?.removeItem(storageKey(name));
    return legacy;
  } catch (err) {
    console.error(`[web.getStore] ${String(name)}:`, err);
    return undefined;
  }
}

async function webSetStore<N extends StoreName>(name: N, value: StoreDataMap[N]): Promise<void> {
  if (isAccountPlaylistStore(name)) {
    const owner = playlistOwner;
    if (owner === null) return;
    const database = await prepareAccountPlaylists(owner);
    await writeIndexedValue(database, accountKey(owner, name), value);
    return;
  }
  try {
    if (highCapacityStores.has(name)) {
      const database = await openDatabase();
      if (database) {
        await writeIndexedValue(database, storageKey(name), value);
        getStorage()?.removeItem(storageKey(name));
        return;
      }
    }

    const serialized = JSON.stringify(value);
    if (serialized !== undefined) getStorage()?.setItem(storageKey(name), serialized);
  } catch (err) {
    console.error(`[web.setStore] ${String(name)}:`, err);
  }
}

async function webClearStore(name: StoreName): Promise<void> {
  if (isAccountPlaylistStore(name)) {
    const owner = playlistOwner;
    if (owner === null) return;
    const database = await prepareAccountPlaylists(owner);
    await writeIndexedValue(database, accountKey(owner, name), null);
    return;
  }
  try {
    if (highCapacityStores.has(name)) {
      const database = await openDatabase();
      if (database) {
        await writeIndexedValue(database, storageKey(name), null);
        getStorage()?.removeItem(storageKey(name));
        return;
      }
    }
    getStorage()?.removeItem(storageKey(name));
  } catch (err) {
    console.error(`[web.clearStore] ${String(name)}:`, err);
  }
}

const getWebPlatform = (): AppPlatForm => {
  const userAgent = typeof navigator === "undefined" ? "" : navigator.userAgent;
  if (/Windows/i.test(userAgent)) return "windows";
  if (/Macintosh|Mac OS X/i.test(userAgent)) return "macos";
  return "linux";
};

async function rankingLocal(action: RankingLocalAction): Promise<RankingLocalState> {
  const database = await openDatabase();
  if (!database) throw new Error("浏览器存储暂不可用，听歌记录尚未保存");
  return new Promise((resolve, reject) => {
    // 一个读写事务完成读改写，两个网页同时播放时也不会覆盖彼此的待同步记录。
    const transaction = database.transaction(WEB_STORE_OBJECT_STORE, "readwrite");
    const store = transaction.objectStore(WEB_STORE_OBJECT_STORE);
    const key = `${STORE_KEY_PREFIX}${PLAY_RANKING_LOCAL_KEY}`;
    const current = store.get(key);
    const legacy = store.get(storageKey(StoreNameMap.PlayCounts));
    let result: RankingLocalState;
    let cause: unknown;
    legacy.onsuccess = () => {
      try {
        const old = legacy.result === undefined ? readLegacyStore(StoreNameMap.PlayCounts) : legacy.result;
        result = updateRankingLocal(current.result, old ?? undefined, action);
        store.put(result, key);
      } catch (err) {
        cause = err;
        transaction.abort();
      }
    };
    transaction.oncomplete = () => resolve(result);
    transaction.onerror = () => reject(cause ?? transaction.error);
    transaction.onabort = () => reject(cause ?? transaction.error ?? new Error("听歌记录存储被中断"));
  });
}

const platform: Platform = {
  rankingLocal,
  preparePlaylistAccount: async () => false,
  getStore: webGetStore,
  setStore: webSetStore,
  clearStore: webClearStore,
  selectDirectory: async () => null,
  selectFile: async () => null,
  selectImages: async () => [],
  showFileInFolder: async () => false,
  openDirectory: async () => false,
  openExternal: async url => {
    if (isOfflineDemo) return false;
    try {
      const target = new URL(url, window.location.href);
      if (target.protocol !== "http:" && target.protocol !== "https:") return false;
      if (
        process.env.BIU_SANDBOX === "true" &&
        target.hostname === "www.bilibili.com" &&
        target.pathname.startsWith("/video/BV171")
      ) {
        const { addToast } = await import("@heroui/react");
        addToast({
          title: "模拟打开 · " + target.pathname.split("/").pop() + " · P" + (target.searchParams.get("p") ?? 1),
        });
        return true;
      }
      window.open(target.href, "_blank", "noopener,noreferrer");
      return true;
    } catch {
      return false;
    }
  },
  getFonts: async () => [],
  navigate: unsubscribe,
  getCookie: async () => undefined,
  setCookie: asyncNoop,
  searchNeteaseSongs: async params => (isOfflineDemo ? {} : searchWebNeteaseSongs(params)),
  getNeteaseSimilarSongs: async () => ({}),
  getNeteaseLyrics: async params => (isOfflineDemo ? {} : getWebNeteaseLyrics(params)),
  neteaseAudioMatch: async params => (isOfflineDemo ? {} : matchWebNeteaseAudio(params)),
  searchLrclibLyrics: async params => (isOfflineDemo ? [] : searchWebLrclibLyrics(params)),
  searchProviderLyrics: async params => (isOfflineDemo ? { ok: true, data: [] } : searchWebProviderLyrics(params)),
  getProviderLyrics: async params =>
    isOfflineDemo
      ? { ok: false, error: { kind: "unsupported_platform", provider: params.provider, message: "离线演示不支持取词" } }
      : getWebProviderLyrics(params),
  getAiSubtitle: async url => (isOfflineDemo ? { ok: false, reason: "network" } : getWebAiSubtitle(url)),
  alignRequest: webAlignRequest,
  alignLocalSong: async () => ({ status: 501, data: { error: { message: "请在桌面版对齐本地歌曲" } } }),
  getPlatform: getWebPlatform,
  setProxySettings: asyncNoop,
  getPlaybackMediaStatus: async () => undefined,
  probePlaybackSource: async () => undefined,
  updatePlaybackState: noop,
  onShortcutCommand: unsubscribe,
  registerShortcut: async () => false,
  unregisterShortcut: asyncNoop,
  registerAllShortcuts: asyncNoop,
  unregisterAllShortcuts: asyncNoop,
  onPlayerCommand: unsubscribe,
  getAppVersion: async () => "",
  isDev: async () => false,
  isSupportAutoUpdate: () => false,
  checkAppUpdate: async () => ({}),
  onUpdateAvailable: unsubscribe,
  downloadAppUpdate: asyncNoop,
  onDownloadAppProgress: unsubscribe,
  quitAndInstall: asyncNoop,
  toggleMiniPlayer: asyncNoop,
  toggleDesktopLyrics: async () => false,
  onDesktopLyricsVisibilityChange: unsubscribe,
  setDesktopLyricsIgnoreMouseEvents: noop,
  getDesktopLyricsBounds: async () => null,
  setDesktopLyricsBounds: asyncNoop,
  getDesktopLyricsCursorRelative: async () => null,
  minimizeWindow: noop,
  toggleMaximizeWindow: noop,
  closeWindow: noop,
  isMaximized: async () => false,
  onWindowMaximizeChange: unsubscribe,
  isFullScreen: async () => false,
  onWindowFullScreenChange: unsubscribe,
  toggleDevTools: noop,
  getMediaDownloadTaskList: async () => {
    if (!isOfflineDemo) return [];
    const { DEMO_DOWNLOAD_TASKS } = await import("@/common/offline-demo-fixtures");
    return DEMO_DOWNLOAD_TASKS as unknown as MediaDownloadTask[];
  },
  syncMediaDownloadTaskList: unsubscribe,
  addMediaDownloadTask: async media => {
    if (media.outputFileType !== "audio") return;
    if (isOfflineDemo) throw new Error("离线 Demo 不下载文件");
    const { downloadWebAudio } = await import("./web-audio-download");
    await downloadWebAudio(media);
  },
  addMediaDownloadTaskList: asyncNoop,
  pauseMediaDownloadTask: asyncNoop,
  resumeMediaDownloadTask: asyncNoop,
  cancelMediaDownloadTask: asyncNoop,
  retryMediaDownloadTask: asyncNoop,
  clearMediaDownloadTaskList: asyncNoop,
  scanLocalMusic: async () => {
    if (!isOfflineDemo) return [];
    const { DEMO_LOCAL_MUSIC } = await import("@/common/offline-demo-fixtures");
    return DEMO_LOCAL_MUSIC;
  },
  deleteLocalMusicFile: async () => false,
  peekFancyPlayerThumb: async () => null,
  readFancyPlayerSourceFile: async () => null,
  saveFancyPlayerThumb: async () => null,
  removeFancyPlayerThumb: async () => false,
  prepareFancyVideo: async () => ({ kind: "error", message: "请在 Biu 桌面版导出视频" }),
  writeFancyVideo: async () => false,
  finishFancyVideo: async () => ({ kind: "error", message: "请在 Biu 桌面版导出视频" }),
  cancelFancyVideo: asyncNoop,
  heartbeatDebugLog: async () => null,
  recognizeSong: async () => ({}),
  getDesktopSources: async () => [],
  requestMicPermission: async () => false,
  checkWhisperXDeps: async () => ({ ok: false }),
  installWhisperXDeps: async () => ({ ok: false }),
  startSyncLyricsWithWhisperX: noop,
  onSyncLyricsWithWhisperXDone: unsubscribe,
  onSyncLyricsWithWhisperXProgress: unsubscribe,
};

// 沙盒独占一个端口（见 rsbuild.config.ts），这个源下的存储全是沙盒的，可以整源清空
export async function clearSandboxBrowserData() {
  if (!isSandbox) return;
  getStorage()?.clear();
  const databases = await indexedDB.databases();
  await Promise.all(
    databases.map(
      ({ name }) =>
        new Promise<void>(resolve => {
          if (!name) return resolve();
          const request = indexedDB.deleteDatabase(name);
          request.onsuccess = request.onerror = request.onblocked = () => resolve();
        }),
    ),
  );
}

export const log: Logger = {
  error: (...args) => {
    console.error(...args);
    reportWebLog("error", args);
  },
  warn: (...args) => {
    console.warn(...args);
    reportWebLog("warn", args);
  },
  info: (...args) => console.info(...args),
  debug: (...args) => console.debug(...args),
};

installWebLogTransport();

export default platform;
