import type { LocalFavItem } from "@/store/local-fav-items";

type Folders = Record<number, LocalFavItem[]>;

export const isLocalSourceItem = (item: LocalFavItem) =>
  item.source === "local" || (!item.source && item.type === 12 && !item.ownerMid && !item.ownerName);

export function localSongKey(item: LocalFavItem) {
  if (isLocalSourceItem(item)) return "local:" + item.rid;
  if (item.type === 2 && item.bvid) return "video:" + item.bvid + ":" + (item.cid ?? "");
  return "resource:" + item.type + ":" + item.rid + ":" + (item.cid ?? "");
}

function applyTitles(folders: Folders, titles: Map<string, string | null>) {
  if (!titles.size) return folders;
  const next = { ...folders };
  for (const [id, items] of Object.entries(folders)) {
    let changed: LocalFavItem[] | undefined;
    items.forEach((item, index) => {
      const title = titles.get(localSongKey(item));
      if (!title || item.title === title) return;
      changed ??= items.slice();
      changed[index] = { ...item, publicTitle: item.publicTitle ?? item.title, title };
    });
    if (changed) next[Number(id)] = changed;
  }
  return next;
}

export function renameLocalSong(folders: Folders, target: LocalFavItem, title: string) {
  return applyTitles(folders, new Map([[localSongKey(target), title]]));
}

export function reconcileLocalTitles(folders: Folders) {
  const titles = new Map<string, string | null>();
  for (const items of Object.values(folders)) {
    for (const item of items) {
      if (item.publicTitle === undefined || item.title === item.publicTitle) continue;
      const key = localSongKey(item);
      // 收藏时间不是改名时间。多个自定义名冲突时保留原值，等用户主动改名。
      if (!titles.has(key)) titles.set(key, item.title);
      else if (titles.get(key) !== item.title) titles.set(key, null);
    }
  }
  return applyTitles(folders, titles);
}
