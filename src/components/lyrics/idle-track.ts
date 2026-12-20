import type { LocalFavItem } from "@/store/local-fav-items";

import { parseDuration } from "@/common/utils/time";
import platform from "@/platform";
import { StoreNameMap } from "@shared/store";

import { AUTO_MATCH_VERSION } from "./auto-match";
import { emptySelectionOf } from "./cache";
import { localMissUntil, searchTrack, type IdleSearch, type SearchOutcome } from "./search-track";

// 在线收藏由常驻服务从同步快照处理。只有本机音频需要客户端利用本地标题找词。
export const candidateKey = (item: LocalFavItem) =>
  item.source === "local" && !item.invalid ? "local-" + item.rid : undefined;
export const needsWork = (entry?: MusicLyrics) =>
  !emptySelectionOf(entry) &&
  !entry?.noAutoAlign &&
  !entry?.alignment &&
  (!entry?.lyrics || (entry.source === "auto" && (entry.autoVersion ?? 0) < AUTO_MATCH_VERSION));

export async function prepareLocalTrack(
  item: LocalFavItem,
  key: string,
  idle: IdleSearch & { stopped: () => boolean },
) {
  const entry = (await platform.getStore(StoreNameMap.LyricsCache))?.[key];
  if (candidateKey(item) !== key || !needsWork(entry) || idle.stopped()) return { reason: "cached" };
  const until = localMissUntil(entry);
  if (until) return { reason: "missing", retryAt: until };
  const title = item.title.trim();
  if (!title || /(?:file:|[/\\])/.test(title)) return { reason: "no-title" };
  await idle.check();
  const result: SearchOutcome = {};
  const hit = await searchTrack({
    cacheKey: key,
    cid: "",
    title,
    duration: parseDuration(item.duration),
    isLocal: true,
    tianci: false,
    staleAuto: Boolean(entry?.lyrics),
    previous: entry,
    stopped: idle.stopped,
    result,
    idle,
  });
  return { reason: hit ? "lyrics-only" : result.retryAt ? "missing" : "incomplete", retryAt: result.retryAt };
}
