import { create } from "zustand";
import { persist } from "zustand/middleware";

import {
  isLocalSourceItem,
  localSongKey,
  reconcileLocalTitles,
  renameLocalSong,
} from "@/common/utils/local-song-title";
import { StoreNameMap } from "@shared/store";

import { clearPlaylistStore, mergePlaylistState, readPlaylistState, writePlaylistStore } from "./playlist-session";

/** 本地收藏夹中的媒体项 */
export interface LocalFavItem {
  /** 资源 id（视频为 aid，音频为 sid；本地音乐为文件 id；分集收藏时为 cid） */
  rid: string | number;
  /** 2=视频 12=音频 */
  type: number;
  /** 来源：local=本地文件 online=B站在线资源 */
  source?: "local" | "online";
  title: string;
  publicTitle?: string;
  cover?: string;
  /** 视频 bvid（type=2 且 online 时用于播放） */
  bvid?: string;
  /** 本地音频文件 URL（source=local 时用于播放） */
  audioUrl?: string;
  ownerName?: string;
  ownerMid?: number;
  fav_time: number;
  /** 时长（秒数或格式化字符串） */
  duration?: number | string;
  /** 播放量 */
  playCount?: number;
  /** 分集 cid（仅当收藏的是多P视频的某一集时存在，rid 也会设为该 cid） */
  cid?: string;
  /** 分集序号（从 1 开始） */
  page?: number;
  /** 分集标题 */
  partTitle?: string;
  /** 用户自定义歌手（覆盖 ownerName 显示，目前仅作用于精美播放器） */
  customArtist?: string;
  /**
   * 资源已失效（B站侧被删除/下架）。检测时机为打开收藏夹时后台批量查询。
   * 失效项保留在收藏夹中供用户辨认，但会被各播放入口跳过，避免播放卡住。
   */
  invalid?: boolean;
}

/** 失效视频的处理记录：实际替换与尚未确认的建议分别保存 */
export interface ReplaceLog {
  /** 原失效项的 rid，同时是记录在歌单内的唯一键 */
  id: string;
  status: "replaced" | "pending" | "error";
  /** 失效项的原样快照，仅显式撤销时据此还原 */
  original: LocalFavItem;
  // 再次失效时，仍要保留上一次实际替换的版本。
  current?: Pick<LocalFavItem, "rid" | "title" | "bvid" | "cid" | "page" | "partTitle" | "duration" | "ownerName">;
  proposal?: ReplacementCandidate;
  pool?: ReplacementCandidate[];
  reviewedRid?: string;
  expectedInvalid?: boolean;
  paused?: boolean;
  /** 已经看过的候选 bvid，「换一个」不会重复给出 */
  tried: string[];
  time: number;
  mode: "auto" | "manual";
  reason?: string;
}

export function unavailableReason(item: LocalFavItem, localAudioUrls: Record<string, string>) {
  if (item.invalid || (item.type === 2 && !item.bvid)) return "已失效";
  if (isLocalSourceItem(item) && !item.audioUrl && !localAudioUrls[item.rid]) return "缺少文件";
}

interface State {
  /** folderId -> items */
  folderItems: Record<number, LocalFavItem[]>;
  /** folderId -> 失效处理记录 */
  replaceLogs: Record<number, ReplaceLog[]>;
  // 副本会参与跨设备同步，文件位置只随当前账号保存在本机。
  localAudioUrls: Record<string, string>;
}

interface Action {
  addItem: (folderId: number, item: Omit<LocalFavItem, "fav_time">) => void;
  updateItemFolders: (fromId: number, item: LocalFavItem, addIds: number[], removeIds: number[]) => boolean;
  removeItem: (folderId: number, rid: string | number) => void;
  renameItem: (folderId: number, rid: string | number, newTitle: string) => void;
  hasItem: (folderId: number, rid: string | number) => boolean;
  getItems: (folderId: number) => LocalFavItem[];
  getItemCount: (folderId: number) => number;
  clearFolder: (folderId: number) => void;
  /** 将 fromId 收藏夹的条目并入 toId（按 rid 去重、保留各自原 fav_time），并移除 fromId */
  mergeFolder: (fromId: number, toId: number) => void;
  /** 跨所有收藏夹按 rid 设置自定义歌手 */
  setCustomArtistByRid: (rid: string | number, artist: string | undefined) => void;
  upsertReplaceLog: (folderId: number, log: ReplaceLog) => void;
  removeReplaceLog: (folderId: number, id: string) => void;
  /** 清掉对应视频已不在歌单里、或失效项已恢复有效的记录 */
  pruneReplaceLogs: (folderId: number) => void;
  /**
   * 按检测结果刷新失效标记：checkedRids 中的项，命中 invalidRids 则标记失效，
   * 否则清除标记（资源恢复有效时摘掉旧标记）；未检测到的项保持原状。
   */
  updateInvalidFlags: (folderId: number, invalidRids: Set<string>, checkedRids: Set<string>) => void;
  /** 播放器明确确认资源已删除/下架时，给所有匹配的本地收藏项打失效标记，但不删除它们。 */
  markInvalidByPlayback: (target: { type: "mv" | "audio"; bvid?: string; sid?: number }) => number;
  /**
   * 补全缺失的播放量：仅对当前 playCount 为空/0 的项写入 playByRid 中的值，
   * 不覆盖已有快照。用于「点心动/播放栏收藏」入口存入时未带播放量的历史数据。
   */
  updatePlayCounts: (folderId: number, playByRid: Map<string, number>) => void;
  /**
   * 补全缺失的时长：仅对当前 duration 为空的项写入 durationByRid 中的值，
   * 不覆盖已有快照。用于修复旧版播放栏收藏未保存时长的数据。
   */
  updateDurations: (folderId: number, durationByRid: Map<string, number>) => void;
}

export const useLocalFavItemsStore = create<State & Action>()(
  persist(
    (set, get) => ({
      folderItems: {},
      replaceLogs: {},
      localAudioUrls: {},
      updateItemFolders: (fromId, item, addIds, removeIds) => {
        const { folderItems, localAudioUrls, replaceLogs } = get();
        if (!folderItems[fromId]?.includes(item)) return false;
        if (!addIds.length && !removeIds.length) return true;
        if (addIds.length && unavailableReason(item, localAudioUrls)) return false;
        // 同一分集可能有不同的旧 rid，反过来不同类型也可能撞上相同的同步键。
        const key = localSongKey(item);
        const next = { ...folderItems };
        const logs = { ...replaceLogs };
        const { audioUrl, ...copy } = item;
        if (copy.cover && !/^(?:https?:\/\/|\/\/|data:image\/)/i.test(copy.cover)) delete copy.cover;
        for (const id of addIds) {
          const current = next[id] ?? [];
          if (current.some(i => String(i.rid) === String(item.rid) || localSongKey(i) === key)) return false;
          next[id] = [{ ...copy, fav_time: Date.now() }, ...current];
        }
        for (const id of removeIds) {
          const current = folderItems[id] ?? [];
          const removed = new Set(current.filter(i => localSongKey(i) === key).map(i => String(i.rid)));
          if (!removed.size) return false;
          next[id] = current.filter(i => localSongKey(i) !== key);
          if (logs[id]) logs[id] = logs[id].filter(log => !removed.has(String(log.current?.rid ?? log.id)));
        }
        // 全部歌单都验证过再写入，防止移动时新歌单写入失败却删掉了旧收藏。
        set({
          folderItems: next,
          replaceLogs: logs,
          localAudioUrls:
            addIds.length && isLocalSourceItem(item) && audioUrl
              ? { ...localAudioUrls, [item.rid]: audioUrl }
              : localAudioUrls,
        });
        return true;
      },
      addItem: (folderId, item) =>
        set(state => {
          const current = state.folderItems[folderId] ?? [];
          const existingIndex = current.findIndex(i => String(i.rid) === String(item.rid));
          if (existingIndex !== -1) {
            // 已存在时，更新 source/audioUrl 等可能缺失的字段（兼容旧数据）
            const updated = [...current];
            updated[existingIndex] = { ...updated[existingIndex], source: item.source, audioUrl: item.audioUrl };
            return { folderItems: { ...state.folderItems, [folderId]: updated } };
          }
          return {
            folderItems: reconcileLocalTitles({
              ...state.folderItems,
              [folderId]: [{ ...item, fav_time: Date.now() }, ...current],
            }),
          };
        }),
      removeItem: (folderId, rid) =>
        set(state => ({
          replaceLogs: {
            ...state.replaceLogs,
            [folderId]: (state.replaceLogs[folderId] ?? []).filter(l => String(l.current?.rid ?? l.id) !== String(rid)),
          },
          folderItems: {
            ...state.folderItems,
            [folderId]: (state.folderItems[folderId] ?? []).filter(i => String(i.rid) !== String(rid)),
          },
        })),
      renameItem: (folderId, rid, newTitle) =>
        set(state => {
          const target = state.folderItems[folderId]?.find(item => String(item.rid) === String(rid));
          return target ? { folderItems: renameLocalSong(state.folderItems, target, newTitle) } : state;
        }),
      hasItem: (folderId, rid) => {
        const items = get().folderItems[folderId] ?? [];
        return items.some(i => String(i.rid) === String(rid));
      },
      getItems: folderId => get().folderItems[folderId] ?? [],
      getItemCount: folderId => (get().folderItems[folderId] ?? []).length,
      clearFolder: folderId =>
        set(state => {
          const next = { ...state.folderItems };
          delete next[folderId];
          const replaceLogs = { ...state.replaceLogs };
          delete replaceLogs[folderId];
          return { folderItems: next, replaceLogs };
        }),
      mergeFolder: (fromId, toId) =>
        set(state => {
          if (fromId === toId) return {};
          const from = state.folderItems[fromId];
          if (!from) return {};
          const to = state.folderItems[toId] ?? [];
          const seen = new Set(to.map(i => String(i.rid)));
          const merged = [...to, ...from.filter(i => !seen.has(String(i.rid)))];
          const next = { ...state.folderItems, [toId]: merged };
          delete next[fromId];
          const replaceLogs = { ...state.replaceLogs };
          const existing = replaceLogs[toId] ?? [];
          replaceLogs[toId] = [
            ...existing,
            ...(replaceLogs[fromId] ?? []).filter(
              l => !seen.has(String(l.current?.rid ?? l.id)) && !existing.some(other => other.id === l.id),
            ),
          ];
          delete replaceLogs[fromId];
          return { folderItems: next, replaceLogs };
        }),
      upsertReplaceLog: (folderId, log) =>
        set(state => {
          const current = state.replaceLogs?.[folderId] ?? [];
          const index = current.findIndex(l => l.id === log.id);
          const next = index < 0 ? [log, ...current] : current.map((row, i) => (i === index ? log : row));
          return { replaceLogs: { ...state.replaceLogs, [folderId]: next } };
        }),
      removeReplaceLog: (folderId, id) =>
        set(state => ({
          replaceLogs: {
            ...state.replaceLogs,
            [folderId]: (state.replaceLogs?.[folderId] ?? []).filter(l => l.id !== id),
          },
        })),
      pruneReplaceLogs: folderId =>
        set(state => {
          const logs = state.replaceLogs?.[folderId];
          if (!logs?.length) return {};
          const items = state.folderItems[folderId] ?? [];
          const kept = logs.filter(log => {
            if (log.current)
              return items.some(i => String(i.rid) === String(log.current?.rid) && i.bvid === log.current?.bvid);
            const origin = items.find(i => String(i.rid) === log.id);
            return Boolean(origin?.invalid && origin.bvid === log.original.bvid);
          });
          if (kept.length === logs.length) return {};
          return { replaceLogs: { ...state.replaceLogs, [folderId]: kept } };
        }),
      updateInvalidFlags: (folderId, invalidRids, checkedRids) =>
        set(state => {
          const current = state.folderItems[folderId];
          if (!current?.length) return {};
          let changed = false;
          const updated = current.map(item => {
            const rid = String(item.rid);
            if (!checkedRids.has(rid)) return item;
            const invalid = invalidRids.has(rid) ? true : undefined;
            if (item.invalid === invalid) return item;
            changed = true;
            return { ...item, invalid };
          });
          if (!changed) return {};
          return { folderItems: { ...state.folderItems, [folderId]: updated } };
        }),
      markInvalidByPlayback: target => {
        let marked = 0;
        set(state => {
          let changed = false;
          const folderItems = Object.fromEntries(
            Object.entries(state.folderItems).map(([folderId, items]) => [
              folderId,
              items.map(item => {
                const isLocal = item.source === "local" || (item.type === 12 && !item.ownerMid && !item.ownerName);
                const matches =
                  (target.type === "mv" && Boolean(target.bvid) && item.type === 2 && item.bvid === target.bvid) ||
                  (target.type === "audio" &&
                    target.sid !== undefined &&
                    item.type === 12 &&
                    !isLocal &&
                    Number(item.rid) === target.sid);
                if (!matches || item.invalid) return item;
                changed = true;
                marked += 1;
                return { ...item, invalid: true };
              }),
            ]),
          );
          return changed ? { folderItems } : {};
        });
        return marked;
      },
      updatePlayCounts: (folderId, playByRid) =>
        set(state => {
          const current = state.folderItems[folderId];
          if (!current?.length || !playByRid.size) return {};
          let changed = false;
          const updated = current.map(item => {
            if (item.playCount) return item; // 已有播放量则保留原快照，不覆盖
            const play = playByRid.get(String(item.rid));
            if (!play) return item;
            changed = true;
            return { ...item, playCount: play };
          });
          if (!changed) return {};
          return { folderItems: { ...state.folderItems, [folderId]: updated } };
        }),
      updateDurations: (folderId, durationByRid) =>
        set(state => {
          const current = state.folderItems[folderId];
          if (!current?.length || !durationByRid.size) return {};
          let changed = false;
          const updated = current.map(item => {
            if (item.duration) return item; // 已有时长则保留原快照，不覆盖
            const duration = durationByRid.get(String(item.rid));
            if (!duration) return item;
            changed = true;
            return { ...item, duration };
          });
          if (!changed) return {};
          return { folderItems: { ...state.folderItems, [folderId]: updated } };
        }),
      setCustomArtistByRid: (rid, artist) =>
        set(state => {
          let changed = false;
          const next: Record<number, LocalFavItem[]> = {};
          for (const [folderIdStr, items] of Object.entries(state.folderItems)) {
            next[Number(folderIdStr)] = items.map(i => {
              if (String(i.rid) === String(rid)) {
                changed = true;
                return { ...i, customArtist: artist };
              }
              return i;
            });
          }
          return changed ? { folderItems: next } : {};
        }),
    }),
    {
      name: "local-fav-items",
      merge: (saved, current) => {
        const merged = mergePlaylistState(saved, current);
        if (merged === current) return current;
        return { ...merged, folderItems: reconcileLocalTitles(merged.folderItems) };
      },
      storage: {
        getItem: () => readPlaylistState(StoreNameMap.LocalFavItems),
        setItem: async (_, value) => {
          if (value.state) {
            await writePlaylistStore(StoreNameMap.LocalFavItems, value.state);
          }
        },
        removeItem: async () => {
          await clearPlaylistStore(StoreNameMap.LocalFavItems);
        },
      },
      partialize: ({ folderItems, replaceLogs, localAudioUrls }) => {
        const paths: Record<string, string> = {};
        if (Object.keys(localAudioUrls).length) {
          for (const items of Object.values(folderItems)) {
            for (const item of items) {
              if (isLocalSourceItem(item) && !item.audioUrl && localAudioUrls[item.rid])
                paths[item.rid] = localAudioUrls[item.rid];
            }
          }
        }
        return { folderItems, replaceLogs, localAudioUrls: paths };
      },
    },
  ),
);
