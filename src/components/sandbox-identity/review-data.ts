import { getAlignMe, lookupReplacements } from "@/service/lyrics-align";
import { useFavoritesStore } from "@/store/favorite";
import { useLocalFavItemsStore as store, type LocalFavItem, type ReplaceLog } from "@/store/local-fav-items";
import { usePlaylistSession } from "@/store/playlist-session";
import { SANDBOX_CONTROL_ROOT, SANDBOX_IDENTITIES, type ReviewStats } from "@shared/sandbox";

import {
  reviewFolderId as id,
  reviewFolderTitle,
  reviewSongs,
  reviewVideo,
  reviewVideos,
} from "../../../biu-align-server/src/lib/review-catalog";

export async function reviewControl(action?: Partial<ReviewStats> & { clear?: boolean }): Promise<ReviewStats> {
  const res = await fetch(SANDBOX_CONTROL_ROOT + "/review", {
    method: action ? "POST" : "GET",
    cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: action ? JSON.stringify(action) : undefined,
  });
  if (!res.ok) throw Error("本地沙盒控制面未就绪");
  return (await res.json()) as ReviewStats;
}

export function makeReviewData(groups: ReplacementCandidate[][]) {
  const now = Date.now();
  function resource(song: number, version: number) {
    const video = reviewVideo(song, version);
    const row = groups[song].find(c => c.bvid === video.bvid && c.cid === String(video.cid));
    if (!row) throw Error("缺少演示投稿：" + video.title + "，请检查沙盒对齐服务");
    return { ...row, aid: video.aid, page: video.page, pageCount: video.pages.length, ownerName: video.owner.name };
  }
  function track(i: number, version = 0): LocalFavItem {
    const v = reviewVideo(i, version);
    return {
      rid: version ? String(v.cid) : v.aid,
      bvid: v.bvid,
      title: v.title,
      ownerName: v.owner.name,
      duration: v.duration,
      type: 2,
      source: "online",
      invalid: !version || (i === 6 && version === 1) || undefined,
      fav_time: now - i * 1000,
      ...(version ? { cid: String(v.cid), partTitle: v.part, page: v.page } : {}),
    };
  }
  const items: LocalFavItem[] = [];
  const logs = reviewSongs.map((_, i): ReplaceLog => {
    const original = track(i);
    const current = i === 5 || i === 6 ? track(i, 1) : undefined;
    const actual = current ?? original;
    items.push(actual);
    const pool = [3, 4, 5].includes(i)
      ? []
      : i === 2
        ? [resource(4, 3), resource(2, 1)]
        : i === 6
          ? [resource(i, 2), resource(i, 3)]
          : [resource(i, 1), resource(i, 2), resource(i, 3)];
    const [proposal, ...rest] = pool;
    return {
      id: String(original.rid),
      original,
      current,
      proposal,
      pool: rest,
      mode: i === 5 ? "auto" : "manual",
      status: i === 4 ? "error" : i === 5 ? "replaced" : "pending",
      time: original.fav_time,
      tried: current ? [current.bvid + ":" + current.cid] : [],
      expectedInvalid: !!actual.invalid,
      reviewedRid: String(actual.rid),
      reason: i === 4 ? "演示：上次查询中断" : i === 3 ? "没有更多可信的候选，可以自己搜索" : undefined,
    };
  });
  items.push(track(8, 1));
  return { items, logs };
}

export async function seedReview() {
  const session = usePlaylistSession.getState();
  if (!session.ready || !session.mid || !SANDBOX_IDENTITIES.some(i => i.mid === String(session.mid)))
    throw Error("请先切换到沙盒用户");
  const old = store.getState().folderItems[id];
  const previous = useFavoritesStore.getState().createdFavorites.find(f => f.id === id);
  if (
    (previous && (!previous.isLocal || previous.title !== reviewFolderTitle)) ||
    old?.some(i => !reviewVideos.some(v => v.bvid === i.bvid))
  )
    throw Error("检测到非演示内容，已停止重置");
  const me = await getAlignMe();
  if (session !== usePlaylistSession.getState() || me.mid !== String(session.mid)) throw Error("账号已切换");
  await reviewControl({ clear: true });
  if (session !== usePlaylistSession.getState()) throw Error("账号已切换");
  const data = makeReviewData(await lookupReplacements(reviewSongs.map(s => [s])));
  if (
    session !== usePlaylistSession.getState() ||
    store.getState().folderItems[id] !== old ||
    useFavoritesStore.getState().createdFavorites.find(f => f.id === id) !== previous
  )
    throw Error("歌单已变化，请重新打开测试");
  if (!previous) useFavoritesStore.getState().addCreatedFavorite({ id, title: reviewFolderTitle, isLocal: true });
  store.setState(s => ({
    folderItems: { ...s.folderItems, [id]: data.items },
    replaceLogs: { ...s.replaceLogs, [id]: data.logs },
  }));
  window.dispatchEvent(new Event("review-counts"));
}
