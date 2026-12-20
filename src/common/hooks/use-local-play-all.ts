import { useLayoutEffect } from "react";

type PlayAll = () => Promise<void>;

// 排序、筛选和打乱只属于本次详情页访问，离开后不保留歌曲快照。
let active: { folderId: number; playAll: PlayAll } | undefined;

export function useLocalPlayAll(folderId: number, playAll: PlayAll) {
  useLayoutEffect(() => {
    const current = { folderId, playAll };
    active = current;
    return () => {
      if (active === current) active = undefined;
    };
  }, [folderId, playAll]);
}

export function getLocalPlayAll(folderId: number) {
  return active?.folderId === folderId ? active.playAll : undefined;
}
