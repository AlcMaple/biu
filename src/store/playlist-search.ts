import { create } from "zustand";

import { playlistWriteIssue } from "./playlist-write";
import { useUser } from "./user";

export const playlistSearchPath = "/search?scope=local";

interface PlaylistSearchState {
  query: { mid: number; keyword: string } | null;
}

// 路由只记录搜索范围，歌单关键词不进入地址、联想或全网搜索历史。
export const usePlaylistSearch = create<PlaylistSearchState>(() => ({ query: null }));

export function searchPlaylists(keyword: string) {
  const mid = useUser.getState().user?.mid;
  const issue = playlistWriteIssue("搜索本地歌单");
  if (issue || !mid) return issue || "登录后才能搜索本地歌单";

  usePlaylistSearch.setState({ query: { mid, keyword: keyword.trim() } });
}
