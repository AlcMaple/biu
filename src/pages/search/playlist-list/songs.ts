import type { FavoriteItem } from "@/store/favorite";
import type { LocalFavItem } from "@/store/local-fav-items";

import { localSongKey } from "@/common/utils/local-song-title";

interface SongSource {
  item: LocalFavItem;
  fromId: number;
  searchText: string;
}

interface SongGroup {
  key: string;
  folders: FavoriteItem[];
  firstSaved: number;
  sources: SongSource[];
}

export type PlaylistSong = Pick<SongGroup, "key" | "folders"> & Pick<SongSource, "item" | "fromId">;

function fields(item: LocalFavItem) {
  return [item.title, item.publicTitle, item.partTitle, item.customArtist, item.ownerName]
    .filter(Boolean)
    .join("\n")
    .toLowerCase();
}

export function collectPlaylistSongs(folders: FavoriteItem[], folderItems: Record<number, LocalFavItem[]>) {
  const songs = new Map<string, SongGroup>();
  for (const folder of folders) {
    if (!folder.isLocal) continue;
    for (const item of folderItems[folder.id] ?? []) {
      const key = localSongKey(item);
      let song = songs.get(key);
      if (!song) {
        song = { key, folders: [], firstSaved: item.fav_time, sources: [] };
        songs.set(key, song);
      }
      if (song.folders.at(-1)?.id !== folder.id) song.folders.push(folder);
      song.sources.push({ item, fromId: folder.id, searchText: fields(item) });
      song.firstSaved = Math.min(song.firstSaved, item.fav_time);
    }
  }
  // 按首次收藏排序，连续添加时原来的结果不会跳到列表最前面。
  return Array.from(songs.values()).sort((a, b) => b.firstSaved - a.firstSaved || a.key.localeCompare(b.key));
}

export function searchPlaylistSongs(songs: SongGroup[], keyword: string) {
  const terms = keyword.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const results: PlaylistSong[] = [];
  for (const { key, folders, sources } of songs) {
    // 旧歌单可能保留了不同的自定义名。列出所有来源，但只从真正命中的那份复制。
    let match: SongSource | undefined;
    for (const source of sources) {
      const { item, searchText } = source;
      if (
        !terms.every(
          term => searchText.includes(term) || (term.startsWith("bv") && item.bvid?.toLowerCase().startsWith(term)),
        )
      )
        continue;
      if (!match || (!item.invalid && (match.item.invalid || (!match.item.audioUrl && item.audioUrl)))) match = source;
    }
    if (match) results.push({ key, folders, item: match.item, fromId: match.fromId });
  }
  return results;
}
