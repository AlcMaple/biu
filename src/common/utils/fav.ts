import { chunk } from "es-toolkit/array";

import type { FavSelectModalData } from "@/store/modal/fav-select-modal";
import type { PlayData } from "@/store/play-list";

import { bv2av, getFavoriteResourceRid } from "@/common/utils/bv";
import { favMediaKey, getCachedPlayCount, rememberPlayCount } from "@/common/utils/fav-page-cache";
import { resolvePlayCount } from "@/common/utils/number";
import { parseDuration } from "@/common/utils/time";
import { getFavResourceIds, type FavMedia } from "@/service/fav-resource";
import { getFavResourceInfos, type FavResourceInfo } from "@/service/fav-resource-infos";
import { type LocalFavItem, useLocalFavItemsStore } from "@/store/local-fav-items";
import { usePlaylistSession } from "@/store/playlist-session";

/** 是否个人私密收藏夹 */
export const isPrivateFav = (attr: number) => {
  return (attr & 1) === 1;
};

/** 是否默认收藏夹 */
export const isDefaultFav = (attr?: number) => {
  if (attr === undefined || attr === null) return false;
  return ((attr >> 1) & 1) === 0;
};

/**
 * 收藏资源的 attr 是位掩码：只有最低位表示资源已失效。
 * 例如 attr=4 仍然是正常资源，attr=1 / 9 才需要当作失效处理。
 */
export const isInvalidFavResource = (attr?: number) => ((attr ?? 0) & 1) === 1;

/** 本地歌曲（含兼容旧数据：source 字段存入前的本地歌曲没有 source，但也没有 UP 主信息） */
export const isLocalSourceItem = (item: LocalFavItem) =>
  item.source === "local" || (item.type === 12 && !item.ownerMid && !item.ownerName);

/**
 * 将本地歌单条目转换为收藏弹窗的数据。
 * 本地歌单条目的 rid（分P时就是 cid）和标题是用户当前看到的事实，二次收藏时必须沿用，不能重新按 B 站标题推导。
 */
export const toLocalFavoriteModalData = (item: LocalFavItem) => {
  const isLocal = isLocalSourceItem(item);
  return {
    rid: item.rid,
    type: item.type,
    fromLocalFavorite: true as const,
    title: `收藏「${item.title}」`,
    itemInfo: {
      title: item.title,
      cover: item.cover,
      bvid: item.bvid,
      audioUrl: item.audioUrl,
      source: isLocal ? ("local" as const) : ("online" as const),
      ownerName: item.ownerName,
      ownerMid: item.ownerMid,
      duration: item.duration,
      playCount: item.playCount,
      cid: item.cid,
      page: item.page,
      partTitle: item.partTitle,
    },
  };
};

// 队列 id 不是收藏 rid；已有分集必须按 bvid + cid 回到原条目，不能按稿件 aid 再存一份。
export const findPlaybackLocalFavorite = (playItem: PlayData, items: LocalFavItem[]) => {
  const rid = getFavoriteResourceRid(playItem);
  const sameSource = items.filter(item => isLocalSourceItem(item) === (playItem.source === "local"));
  if (playItem.source === "local" || playItem.type === "audio") {
    return sameSource.find(item => item.type === 12 && rid !== undefined && String(item.rid) === rid);
  }
  const videos = sameSource.filter(
    item =>
      item.type === 2 &&
      (playItem.bvid && item.bvid
        ? item.bvid === playItem.bvid
        : !item.cid && rid !== undefined && String(item.rid) === rid),
  );
  const part = playItem.cid ? videos.find(item => item.cid && String(item.cid) === String(playItem.cid)) : undefined;
  return part ?? videos.find(item => !item.cid);
};

export const toPlaybackFavoriteModalData = (
  playItem: PlayData,
  items: LocalFavItem[],
): FavSelectModalData | undefined => {
  const existing = findPlaybackLocalFavorite(playItem, items);
  if (existing) return toLocalFavoriteModalData(existing);
  const rid = getFavoriteResourceRid(playItem);
  if (rid === undefined) return undefined;
  const isLocal = playItem.source === "local";
  return {
    rid,
    type: playItem.type === "mv" ? 2 : 12,
    isLocal,
    title: "收藏",
    itemInfo: {
      title: playItem.title,
      cover: playItem.cover,
      bvid: playItem.bvid,
      audioUrl: isLocal ? playItem.audioUrl : undefined,
      source: isLocal ? "local" : "online",
      ownerName: playItem.ownerName,
      ownerMid: playItem.ownerMid,
      cid: playItem.cid,
      duration: playItem.duration,
      playCount: playItem.playCount,
    },
  };
};

interface FavPageSelection {
  cid: string | number;
  page: number;
  part?: string;
  duration?: number;
}

/**
 * 计算收藏弹窗最终写入本地歌单的条目身份与显示字段。
 * `preserveExistingPage` 只给“来自本地歌单”的路径使用，避免普通全网收藏在选择“整个视频”时误把当前播放 cid 带进去。
 */
export const resolveLocalFavoriteSelection = ({
  rid,
  itemInfo,
  pageInfo,
  preserveExistingPage,
}: {
  rid: string | number;
  itemInfo: {
    title: string;
    duration?: number | string;
    cid?: string;
    page?: number;
    partTitle?: string;
  };
  pageInfo?: FavPageSelection | null;
  preserveExistingPage: boolean;
}) => {
  const cid = pageInfo ? String(pageInfo.cid) : preserveExistingPage && itemInfo.cid ? String(itemInfo.cid) : undefined;

  return {
    localRid: cid ?? rid,
    title: pageInfo ? `${itemInfo.title}-P${pageInfo.page}` : itemInfo.title,
    duration: pageInfo?.duration ?? itemInfo.duration,
    cid,
    page: pageInfo?.page ?? (preserveExistingPage ? itemInfo.page : undefined),
    partTitle: pageInfo?.part ?? (preserveExistingPage ? itemInfo.partTitle : undefined),
  };
};

/** 本地歌单封面：取最新收藏的一首的封面，而非创建/迁移时写死的 favorite.cover */
export const getLocalFolderLatestCover = (items?: LocalFavItem[]): string | undefined => {
  if (!items?.length) return undefined;
  return items.reduce((latest, item) => (item.fav_time > latest.fav_time ? item : latest)).cover;
};

type InfoBatch = ReturnType<typeof getFavResourceInfos>;
const recentChecks = new WeakMap<
  ReturnType<typeof usePlaylistSession.getState>,
  Map<string, { job: InfoBatch; expires: number }>
>();

// 只复用同一登录周期、同一批资源的成功响应。失效标志仍由调用方按实际返回的资源更新。
function checkBatch(session: ReturnType<typeof usePlaylistSession.getState>, resources: string) {
  const load = () => getFavResourceInfos({ resources, platform: "web" });
  if (!session.ready || !session.mid) return load();
  let cache = recentChecks.get(session);
  if (!cache) {
    cache = new Map();
    recentChecks.set(session, cache);
  }
  const hit = cache.get(resources);
  if (hit && hit.expires > Date.now()) return hit.job;
  const entry = { job: load(), expires: Infinity };
  cache.set(resources, entry);
  if (cache.size > 100) cache.delete(cache.keys().next().value!);
  entry.job.then(
    result => {
      entry.expires = result?.code === 0 ? Date.now() + 30000 : 0;
    },
    () => {
      entry.expires = 0;
    },
  );
  return entry.job;
}

export const detectInvalidLocalFavItems = async (items: LocalFavItem[]) => {
  // resource key（"avid:2" / "auid:12"）-> 该资源对应的所有 rid（分集会多对一）
  const owner = usePlaylistSession.getState();
  const resourceToRids = new Map<string, string[]>();
  for (const item of items) {
    if (isLocalSourceItem(item)) continue;
    let key: string | null = null;
    if (item.type === 2) {
      const avid = item.bvid ? bv2av(item.bvid) : Number(item.rid);
      if (Number.isFinite(avid)) key = `${avid}:2`;
    } else if (item.type === 12 && Number.isFinite(Number(item.rid))) {
      key = `${item.rid}:12`;
    }
    if (!key) continue;
    const rids = resourceToRids.get(key) ?? [];
    rids.push(String(item.rid));
    resourceToRids.set(key, rids);
  }

  const checked = new Set<string>();
  const invalid = new Set<string>();
  const playByRid = new Map<string, number>();
  const durationByRid = new Map<string, number>();
  const chunks = chunk([...resourceToRids.keys()], 50);
  const results: Array<Awaited<ReturnType<typeof getFavResourceInfos>> | null> = [];
  // 本地歌单打开时的后台检测按分片顺序执行，避免大歌单一次并发打满 B 站接口。
  for (const keys of chunks) {
    try {
      if (owner !== usePlaylistSession.getState()) break;
      results.push(await checkBatch(owner, keys.join(",")));
    } catch {
      results.push(null);
    }
  }

  results.forEach((result, i) => {
    if (!result || result.code !== 0) return;
    const infos = result.data ?? [];
    // attr 是位掩码而非单纯 0/1：仅第 0 位（attr & 1）表示「已失效」，其余位是分P/推广等无关标记，
    // 实测存在 attr=4 但视频本身完全正常可播的情况，不能按 attr !== 0 整体判定失效。
    // 接口对部分资源（尤其老视频）可能整条不返回，这未必代表已失效，也可能是接口本身的疏漏，
    // 因此缺席的条目本次不计入 checked，留待下次重试，避免把接口的偶发缺失误判成永久失效。
    const returnedKeys = new Set(infos.map(info => `${info.id}:${info.type}`));
    const invalidKeys = new Set(
      infos.filter(info => isInvalidFavResource(info.attr)).map(info => `${info.id}:${info.type}`),
    );
    // 资源 -> 播放量（同一资源的所有分集 rid 共享此值）
    const playByKey = new Map<string, number>();
    const durationByKey = new Map<string, number>();
    for (const info of infos) {
      if (isInvalidFavResource(info.attr)) continue;
      const play = resolvePlayCount(info.cnt_info?.play, info.cnt_info?.vt);
      if (play > 0) playByKey.set(`${info.id}:${info.type}`, play);
      const duration = parseDuration(info.duration);
      if (duration !== undefined) durationByKey.set(`${info.id}:${info.type}`, duration);
    }
    for (const key of chunks[i]) {
      if (!returnedKeys.has(key)) continue;
      const play = playByKey.get(key);
      const duration = durationByKey.get(key);
      for (const rid of resourceToRids.get(key) ?? []) {
        checked.add(rid);
        if (invalidKeys.has(key)) invalid.add(rid);
        if (play !== undefined) playByRid.set(rid, play);
        if (duration !== undefined) durationByRid.set(rid, duration);
      }
    }
  });

  return { checked, invalid, playByRid, durationByRid };
};

/**
 * 补全收藏夹列表的播放量。
 *
 * B 站列表接口 `/x/v3/fav/resource/list` 对部分视频返回 `cnt_info.play=0`（接口反规范化数据缺失，
 * 并非真实 0 播放，实测同一视频 `/x/v3/fav/resource/infos` 与稿件 stat 都能拿到正确播放量），
 * 导致这些视频在列表里播放量显示为「-」。这里仅对 play / vt 都为 0 的项批量回查 infos 接口补全：
 * - 正常列表：零额外请求；
 * - 存在异常项的页：每页最多触发一次 infos（≤50 个一批），与「打开收藏夹批量查失效」同等量级，不会放大风控。
 */
export const fillFavMediaPlayCount = async (medias: FavMedia[]): Promise<FavMedia[]> => {
  const playMap = new Map<string, number>();
  const missing = medias.filter(m => {
    if (![2, 12].includes(m.type) || m.cnt_info?.play || m.cnt_info?.vt) return false;
    const cached = getCachedPlayCount(m);
    if (cached) playMap.set(favMediaKey(m), cached);
    return !cached;
  });
  if (missing.length === 0 && playMap.size === 0) return medias;

  const chunks = chunk(missing, 50);
  const results = await Promise.allSettled(
    chunks.map(items =>
      getFavResourceInfos({ resources: items.map(m => `${m.id}:${m.type}`).join(","), platform: "web" }),
    ),
  );
  for (const result of results) {
    if (result.status !== "fulfilled" || result.value.code !== 0 || !result.value.data) continue;
    for (const info of result.value.data) {
      // infos 侧同样可能把播放量放在 vt（老视频取 play、新视频取 vt），两者都认
      const play = resolvePlayCount(info.cnt_info?.play, info.cnt_info?.vt);
      if (play > 0) playMap.set(`${info.id}:${info.type}`, play);
      rememberPlayCount(info, play);
    }
  }
  if (playMap.size === 0) return medias;

  return medias.map(m => {
    const play = playMap.get(`${m.id}:${m.type}`);
    return play ? { ...m, cnt_info: { ...m.cnt_info, play } } : m;
  });
};

interface LocalFavRemoteInfo {
  playCount: number;
  duration?: number;
}

/**
 * 拉取单个在线收藏项的播放量与时长（拿不到返回空值）。
 * type 2 优先用 bvid 转 avid（兼容分集收藏时 rid 为 cid 的情况），type 12 用 rid（auid）。
 */
const fetchLocalFavRemoteInfo = async (item: {
  rid: string | number;
  type: number;
  bvid?: string;
}): Promise<LocalFavRemoteInfo> => {
  let resourceId: number | null = null;
  if (item.type === 2) {
    const avid = item.bvid ? bv2av(item.bvid) : Number(item.rid);
    if (Number.isFinite(avid)) resourceId = avid;
  } else if (item.type === 12 && Number.isFinite(Number(item.rid))) {
    resourceId = Number(item.rid);
  }
  if (resourceId == null) return { playCount: 0 };
  try {
    const res = await getFavResourceInfos({ resources: `${resourceId}:${item.type}`, platform: "web" });
    const info = (res.data ?? []).find(i => !isInvalidFavResource(i.attr));
    return info
      ? {
          playCount: resolvePlayCount(info.cnt_info?.play, info.cnt_info?.vt),
          duration: parseDuration(info.duration),
        }
      : { playCount: 0 };
  } catch {
    return { playCount: 0 };
  }
};

/** 拉取单个在线收藏项的真实播放量（拿不到返回 0）。 */
export const fetchLocalFavPlayCount = async (item: {
  rid: string | number;
  type: number;
  bvid?: string;
}): Promise<number> => (await fetchLocalFavRemoteInfo(item)).playCount;

/**
 * 收藏在线资源到本地歌单：立刻入库（UI 即时响应），若该项没带播放量或时长则**异步回查补上**，
 * 不必等下次重开歌单。播放栏星标 / 心动收藏走的是 `PlayItem`，应经此入口而非直接 `addItem`。
 * 回查失败（私密/删除/限流）则保持为空，留待下次打开歌单时兜底补全。
 */
export const addOnlineItemToLocalFav = (folderId: number, item: Omit<LocalFavItem, "fav_time">): void => {
  useLocalFavItemsStore.getState().addItem(folderId, item);
  if ((item.playCount && item.duration) || item.source === "local" || ![2, 12].includes(item.type)) return;
  const session = usePlaylistSession.getState();
  void fetchLocalFavRemoteInfo(item).then(({ playCount, duration }) => {
    if (usePlaylistSession.getState() !== session) return;
    const store = useLocalFavItemsStore.getState();
    if (playCount > 0) {
      store.updatePlayCounts(folderId, new Map([[String(item.rid), playCount]]));
    }
    if (duration !== undefined) {
      store.updateDurations(folderId, new Map([[String(item.rid), duration]]));
    }
  });
};

export const itemToPlayItem = (item: LocalFavItem) => {
  if (isLocalSourceItem(item)) {
    return {
      type: "audio" as const,
      source: "local" as const,
      id: String(item.rid),
      title: item.title,
      cover: item.cover,
      audioUrl: item.audioUrl,
      duration: parseDuration(item.duration),
    };
  }
  if (item.type === 2) {
    return {
      type: "mv" as const,
      bvid: item.bvid!,
      cid: item.cid,
      // 收藏夹里显示的名字（收藏时调整的「原歌名-P1」或重命名后的名字），
      // 播放时作为显示标题，保证播放栏与列表一致
      title: item.title,
      cover: item.cover,
      ownerMid: item.ownerMid,
      ownerName: item.ownerName,
      playCount: item.playCount,
      duration: parseDuration(item.duration),
    };
  }
  return {
    type: "audio" as const,
    sid: Number(item.rid),
    title: item.title,
    cover: item.cover,
    ownerMid: item.ownerMid,
    ownerName: item.ownerName,
    playCount: item.playCount,
    duration: parseDuration(item.duration),
  };
};

export const getLocalFavMedia = (folderId: number) => {
  // 存储顺序可能与歌单页默认的收藏时间倒序不同，同时间的歌曲沿用原顺序。
  return useLocalFavItemsStore
    .getState()
    .getItems(folderId)
    .filter(item => !item.invalid && (item.type !== 2 || item.bvid))
    .sort((a, b) => b.fav_time - a.fav_time)
    .map(itemToPlayItem)
    .filter(item => item.source !== "local" || item.audioUrl);
};

export const getAllFavMedia = async ({ id: favFolderId }: { id: string }) => {
  const idsRes = await getFavResourceIds({
    media_id: Number(favFolderId),
    platform: "web",
  });

  if (idsRes.code !== 0 || !idsRes.data) {
    return [];
  }

  const allIds = idsRes.data;
  if (allIds.length === 0) {
    return [];
  }

  const validIds = allIds.filter(item => item.type === 2 || item.type === 12);
  if (validIds.length === 0) {
    return [];
  }

  const chunkSize = 50;
  const chunks = chunk(validIds, chunkSize);
  const results = await Promise.allSettled(
    chunks.map(items => {
      const resources = items.map(item => `${item.id}:${item.type}`).join(",");
      return getFavResourceInfos({ resources, platform: "web" });
    }),
  );

  const allInfos: FavResourceInfo[] = [];

  for (const result of results) {
    if (result.status === "fulfilled" && result.value.code === 0 && result.value.data) {
      allInfos.push(...result.value.data);
    }
  }

  // 详情接口返回的顺序和请求的顺序不保证一致；按 ids 接口给的顺序（收藏夹里的顺序）还原
  const order = new Map(validIds.map((item, index) => [`${item.id}:${item.type}`, index]));
  const rank = (item: FavResourceInfo) => order.get(`${item.id}:${item.type}`) ?? Number.MAX_SAFE_INTEGER;
  allInfos.sort((a, b) => rank(a) - rank(b));

  return allInfos
    .filter(item => [2, 12].includes(item.type) && !isInvalidFavResource(item.attr))
    .map(item => {
      if (item.type === 2) {
        return {
          type: "mv" as const,
          bvid: item.bvid || item.bv_id,
          title: item.title,
          cover: item.cover,
          ownerMid: item.upper?.mid,
          ownerName: item.upper?.name,
          playCount: resolvePlayCount(item.cnt_info?.play, item.cnt_info?.vt),
          duration: parseDuration(item.duration),
        };
      }
      return {
        type: "audio" as const,
        sid: item.id,
        title: item.title,
        cover: item.cover,
        ownerMid: item.upper?.mid,
        ownerName: item.upper?.name,
        playCount: resolvePlayCount(item.cnt_info?.play, item.cnt_info?.vt),
        duration: parseDuration(item.duration),
      };
    });
};
