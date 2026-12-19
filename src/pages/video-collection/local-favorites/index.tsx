import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router";

import {
  addToast,
  Button,
  Dropdown,
  DropdownItem,
  DropdownMenu,
  DropdownTrigger,
  Input,
  Modal,
  ModalBody,
  ModalContent,
  ModalFooter,
  ModalHeader,
  useDisclosure,
} from "@heroui/react";
import {
  RiArrowGoBackLine,
  RiDeleteBinLine,
  RiEraserLine,
  RiErrorWarningLine,
  RiExternalLinkLine,
  RiShareForwardLine,
  RiFileMusicLine,
  RiMoreLine,
  RiPencilLine,
  RiPlayCircleLine,
  RiPlayFill,
  RiFocus3Line,
  RiPlayListAddLine,
  RiSearchLine,
  RiShuffleLine,
  RiStarLine,
  RiStarOffLine,
} from "@remixicon/react";

import { CollectionType } from "@/common/constants/collection";
import { useIsMobileLayout } from "@/common/hooks/use-responsive";
import { useRowFlash } from "@/common/hooks/use-row-flash";
import {
  detectInvalidLocalFavItems,
  getLocalFolderLatestCover,
  isLocalSourceItem,
  toLocalFavoriteModalData,
} from "@/common/utils/fav";
import { resolveLocateIndex } from "@/common/utils/locate-playing";
import { autoReplaceFolder, seedDebugInvalidLogs } from "@/common/utils/replace-invalid";
import { shareLocalFolder, shareSong } from "@/common/utils/share";
import { formatMillisecond, parseDuration } from "@/common/utils/time";
import { openBiliVideoLink } from "@/common/utils/url";
import AsyncButton from "@/components/async-button";
import IconButton from "@/components/icon-button";
import InvalidLogModal from "@/components/invalid-log";
import ManualSearchModal from "@/components/invalid-log/manual-search";
import { togglePreview } from "@/components/invalid-log/use-preview";
import MusicListItem from "@/components/music-list-item";
import MusicListHeader, { type MusicListSortKey } from "@/components/music-list-item/header";
import RowPlayButton from "@/components/row-play-button";
import ScrollContainer, { type ScrollRefObject } from "@/components/scroll-container";
import SearchWithSort from "@/components/search-with-sort";
import { TagFilterPopover } from "@/components/tag-popover";
import VirtualPageList from "@/components/virtual-page-list";
import platform from "@/platform";
import { useFavoritesStore } from "@/store/favorite";
import { useHeartbeat } from "@/store/heartbeat";
import { type LocalFavItem, useLocalFavItemsStore } from "@/store/local-fav-items";
import { useModalStore } from "@/store/modal";
import { isSame, usePlayList } from "@/store/play-list";
import { usePlaylistSession } from "@/store/playlist-session";
import { useReplacementPreview } from "@/store/replacement-preview";
import { useSettings } from "@/store/settings";
import { getItemTagIdsFromMap, useTagStore } from "@/store/tags";

import Header from "../header";
import { applyShuffleOrder, createShuffleRanks } from "./shuffle-order";

const durationToSeconds = (d: number | string | undefined): number => {
  return parseDuration(d) ?? 0;
};

// 本次启动内已后台检测过失效状态的收藏夹，避免来回切换页面时反复请求
const ReviewTools =
  process.env.BIU_SANDBOX === "true" ? React.lazy(() => import("@/components/sandbox-identity/review-tools")) : null;
const invalidCheckedFolders = new Set<string>();
const EMPTY_LOCAL_FAV_ITEMS: LocalFavItem[] = [];

const getLocalItemTagTarget = (item: LocalFavItem) => ({
  rid: item.rid,
  type: item.type,
  source: isLocalSourceItem(item) ? ("local" as const) : ("online" as const),
  bvid: item.bvid,
  cid: item.cid,
});

const getLocalItemMenus = (isBiliItem: boolean, invalid?: boolean) => [
  { key: "find-replacement", label: "搜索替代视频", icon: <RiSearchLine size={18} />, hidden: !invalid },
  { key: "favorite", label: "移动", icon: <RiStarLine size={18} /> },
  { key: "remove", label: "取消收藏", icon: <RiStarOffLine size={18} /> },
  { key: "play-next", label: "下一首播放", icon: <RiPlayCircleLine size={18} /> },
  { key: "add-to-playlist", label: "添加到播放列表", icon: <RiPlayListAddLine size={18} /> },
  { key: "download-audio", label: "下载音乐", icon: <RiFileMusicLine size={18} />, hidden: !isBiliItem },
  { key: "rename", label: "重命名", icon: <RiPencilLine size={18} /> },
  { key: "share", label: "分享", icon: <RiShareForwardLine size={18} />, hidden: !isBiliItem },
  { key: "bililink", label: "在 B 站打开", icon: <RiExternalLinkLine size={18} />, hidden: !isBiliItem },
];

const LocalFavorites = () => {
  const session = usePlaylistSession();
  const { id: folderIdStr } = useParams();
  const folderId = Number(folderIdStr);
  const { key: locationKey, pathname } = useLocation();
  // 直接更改地址栏的 hash 时，不同歌单可能共用路由的默认 key。
  const visitKey = `${pathname}:${locationKey}`;
  const navigate = useNavigate();

  const scrollRef = useRef<ScrollRefObject>(null);
  const scrollToIndexRef = useRef<((index: number) => void) | null>(null);
  const { flashIndex, flash } = useRowFlash();

  const [keyword, setKeyword] = useState("");
  const [sortKey, setSortKey] = useState<MusicListSortKey>("time");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");
  const [shuffleState, setShuffleState] = useState<{
    visitKey: string;
    ranks: ReadonlyMap<string, number>;
    active: boolean;
  } | null>(null);
  const [activeTagIds, setActiveTagIds] = useState<number[]>([]);
  const [isLogOpen, setIsLogOpen] = useState(false);
  const [manualTarget, setManualTarget] = useState<LocalFavItem | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [renameTarget, setRenameTarget] = useState<LocalFavItem | null>(null);
  const { isOpen: isRenameOpen, onOpen: onRenameOpen, onClose: onRenameClose } = useDisclosure();

  const itemTags = useTagStore(s => s.itemTags);
  const displayMode = useSettings(s => s.displayMode);
  const isCompact = displayMode === "compact";
  const isMobileLayout = useIsMobileLayout();

  const folder = useFavoritesStore(s => s.createdFavorites.find(f => f.id === folderId));
  const rawItems = useLocalFavItemsStore(s => s.folderItems[folderId]) ?? EMPTY_LOCAL_FAV_ITEMS;
  const removeItem = useLocalFavItemsStore(s => s.removeItem);
  const renameItem = useLocalFavItemsStore(s => s.renameItem);
  const updateInvalidFlags = useLocalFavItemsStore(s => s.updateInvalidFlags);
  const updatePlayCounts = useLocalFavItemsStore(s => s.updatePlayCounts);
  const updateDurations = useLocalFavItemsStore(s => s.updateDurations);
  const clearFolder = useLocalFavItemsStore(s => s.clearFolder);
  const rmCreatedFavorite = useFavoritesStore(s => s.rmCreatedFavorite);

  const onOpenConfirmModal = useModalStore(s => s.onOpenConfirmModal);

  // 封面始终跟随歌单内最新收藏的一首，而非创建/迁移时写死的 folder.cover（否则增删歌曲后封面不再同步）
  const latestCover = useMemo(() => getLocalFolderLatestCover(rawItems), [rawItems]);

  const sortedItems = useMemo(() => {
    let result = rawItems;
    if (keyword.trim()) {
      const kw = keyword.trim().toLowerCase();
      result = result.filter(i => i.title.toLowerCase().includes(kw));
    }
    if (activeTagIds.length > 0) {
      result = result.filter(i => {
        const tags = getItemTagIdsFromMap(itemTags, getLocalItemTagTarget(i));
        return activeTagIds.some(tid => tags.includes(tid));
      });
    }
    const sign = sortDir === "asc" ? 1 : -1;
    return [...result].sort((a, b) => {
      let diff = 0;
      switch (sortKey) {
        case "title":
          diff = a.title.localeCompare(b.title, "zh-CN");
          break;
        case "playCount":
          diff = (a.playCount ?? 0) - (b.playCount ?? 0);
          break;
        case "duration":
          diff = durationToSeconds(a.duration) - durationToSeconds(b.duration);
          break;
        case "time":
        default:
          diff = a.fav_time - b.fav_time;
          break;
      }
      return sign * diff;
    });
  }, [rawItems, keyword, sortKey, sortDir, activeTagIds, itemTags]);

  const currentShuffle = shuffleState?.visitKey === visitKey ? shuffleState : null;
  const shuffleRanks = currentShuffle?.ranks;
  const isShuffled = Boolean(currentShuffle?.active);
  const lastShuffledItems = useMemo(
    () => (shuffleRanks ? applyShuffleOrder(sortedItems, shuffleRanks) : sortedItems),
    [sortedItems, shuffleRanks],
  );
  const items = isShuffled ? lastShuffledItems : sortedItems;

  const handleShuffle = () => {
    if (items.length < 2) return;
    const previousItems = items.length > 2 ? lastShuffledItems : items;
    setShuffleState({ visitKey, ranks: createShuffleRanks(rawItems, sortedItems, previousItems), active: true });
  };

  const handleRestoreOrder = useCallback(() => {
    setShuffleState(previous => (previous?.active ? { ...previous, active: false } : previous));
  }, []);

  const handleLocate = useCallback(() => {
    const playItem = usePlayList.getState().getPlayItem();
    const isCurrent = (item: LocalFavItem) =>
      isSame(playItem, {
        type: item.type === 2 ? "mv" : "audio",
        bvid: item.type === 2 ? item.bvid : undefined,
        sid: isLocalSourceItem(item) ? undefined : item.type === 12 ? Number(item.rid) : undefined,
        source: isLocalSourceItem(item) ? "local" : item.source,
        id: isLocalSourceItem(item) ? String(item.rid) : undefined,
      }) &&
      // 与行高亮一致：有 cid 时精确到分集
      (item.type !== 2 || !item.cid || !playItem?.cid || item.cid === playItem.cid);
    const result = resolveLocateIndex({
      playItem,
      allItems: rawItems,
      shownItems: items,
      isCurrent,
      folderLabel: "歌单",
    });
    if ("message" in result) {
      addToast({ title: result.message, color: "warning" });
      return;
    }
    scrollToIndexRef.current?.(result.index);
    flash(result.index);
  }, [flash, items, rawItems]);

  const logs = useLocalFavItemsStore(s => s.replaceLogs[folderId]);
  const proposals = useMemo(
    () => new Map(logs?.filter(l => l.proposal).map(l => [String(l.current?.rid ?? l.id), l])),
    [logs],
  );
  const logCount = proposals.size;
  const previewLog = useReplacementPreview(s => s.active?.log);
  const previewPlaying = useReplacementPreview(s => s.active?.playing);
  const previewLoading = useReplacementPreview(s => s.active?.loading);
  const previewButton = (item: LocalFavItem) => {
    const log = proposals.get(String(item.rid));
    const active = !!log && log === previewLog;
    return (
      <RowPlayButton
        isCurrent={active}
        preview={
          !log ? "unavailable" : !active ? "idle" : previewLoading ? "loading" : previewPlaying ? "playing" : "paused"
        }
        onPlay={() => {
          if (log) void togglePreview(log);
        }}
      />
    );
  };

  // 当前歌单内实际用到的标签（标签筛选只针对歌单内部）
  const availableTagIds = useMemo(() => {
    const set = new Set<number>();
    for (const item of rawItems) {
      for (const tid of getItemTagIdsFromMap(itemTags, getLocalItemTagTarget(item))) set.add(tid);
    }
    return [...set];
  }, [rawItems, itemTags]);

  useEffect(() => {
    setSortKey("time");
    setSortDir("desc");
    setActiveTagIds([]);
    setIsLogOpen(false);
  }, [folderIdStr]);

  useEffect(() => {
    setShuffleState(null);
  }, [visitKey]);

  // 打开收藏夹时后台检测 B 站资源失效状态并打标记，顺带补全缺失的播放量和时长
  // （二者共用同一批 infos 请求；每次启动每个收藏夹只检测一次）
  useEffect(() => {
    const key = String(session.mid) + ":" + folderId;
    if (!session.ready || !folderId) return;
    void autoReplaceFolder(folderId);
    if (invalidCheckedFolders.has(key)) return;
    const allItems = useLocalFavItemsStore.getState().folderItems[folderId];
    if (!allItems?.length) return;
    invalidCheckedFolders.add(key);
    detectInvalidLocalFavItems(allItems)
      .then(({ checked, invalid, playByRid, durationByRid }) => {
        if (session !== usePlaylistSession.getState()) {
          invalidCheckedFolders.delete(key);
          return;
        }
        // 一个都没检测成功（如断网）时允许下次进入重试
        if (!checked.size) {
          invalidCheckedFolders.delete(key);
          return;
        }
        if (process.env.BIU_SANDBOX === "true") window.dispatchEvent(new Event("review-counts"));
        updateInvalidFlags(folderId, invalid, checked);
        // 「点播放栏收藏」入口存入时没有播放量，这里用 infos 的真实播放量补全「-」
        updatePlayCounts(folderId, playByRid);
        // 旧版播放栏收藏入口没有把时长写入本地歌单，这里用同一批 infos 数据补全
        updateDurations(folderId, durationByRid);
        return autoReplaceFolder(folderId);
      })
      .catch(() => invalidCheckedFolders.delete(key));
  }, [folderId, session, updateInvalidFlags, updatePlayCounts, updateDurations]);

  const handleSort = useCallback(
    (key: MusicListSortKey) => {
      handleRestoreOrder();
      if (!isShuffled && sortKey === key) {
        setSortDir(dir => (dir === "asc" ? "desc" : "asc"));
        return;
      }
      setSortKey(key);
      setSortDir("desc");
    },
    [handleRestoreOrder, isShuffled, sortKey],
  );

  const itemToPlayItem = useCallback((item: LocalFavItem) => {
    if (item.source === "local") {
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
    // 兼容旧数据：type=12 且无 ownerMid/ownerName 的项是添加 source 字段前存入的本地歌曲
    if (item.type === 12 && !item.ownerMid && !item.ownerName) {
      return {
        type: "audio" as const,
        source: "local" as const,
        id: String(item.rid),
        title: item.title,
        cover: item.cover,
        audioUrl: item.audioUrl, // 旧数据无 audioUrl，播放时会提示重新收藏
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
  }, []);

  const handleItemPress = useCallback(
    (item: LocalFavItem) => {
      if (item.invalid) {
        setIsLogOpen(true);
        return;
      }
      const playItem = itemToPlayItem(item);
      if (playItem.source === "local" && !playItem.audioUrl) {
        addToast({ title: "本地文件路径丢失，请重新收藏该曲目", color: "warning" });
        return;
      }
      // 心动模式进行中：从歌单点歌视为「转去播放这个歌单」——结束私人FM，整队替换成本歌单
      if (useHeartbeat.getState().active) {
        const medias = items
          .filter(i => !i.invalid)
          .map(itemToPlayItem)
          .filter(m => !(m.source === "local" && !m.audioUrl));
        useHeartbeat.getState().stopAndReplace(medias, playItem);
        return;
      }
      usePlayList.getState().play(playItem);
    },
    [itemToPlayItem, items],
  );

  const handlePlayAll = useCallback(async () => {
    const medias = items
      .filter(i => !i.invalid)
      .map(itemToPlayItem)
      .filter(m => !(m.source === "local" && !m.audioUrl));
    if (!medias.length) {
      addToast({ title: "暂无可播放内容", color: "warning" });
      return;
    }
    await usePlayList.getState().playList(medias);
  }, [items, itemToPlayItem]);

  const handleAddToPlayList = useCallback(() => {
    const medias = items
      .filter(i => !i.invalid)
      .map(itemToPlayItem)
      .filter(m => !(m.source === "local" && !m.audioUrl));
    if (!medias.length) {
      addToast({ title: "暂无可播放内容", color: "warning" });
      return;
    }
    usePlayList.getState().addList(medias);
    addToast({ title: `已添加 ${medias.length} 首到播放列表`, color: "success" });
  }, [items, itemToPlayItem]);

  const handleClearInvalid = useCallback(async () => {
    const allItems = useLocalFavItemsStore.getState().folderItems[folderId] ?? [];
    if (!allItems.some(i => !isLocalSourceItem(i))) {
      addToast({ title: "暂无可检测内容", color: "warning" });
      return;
    }

    const { invalid } = await detectInvalidLocalFavItems(allItems);
    if (session !== usePlaylistSession.getState()) return;
    // 本次检测到的失效项 + 之前后台检测已打标的失效项
    const invalidRids = allItems.filter(i => invalid.has(String(i.rid)) || i.invalid).map(i => i.rid);

    if (!invalidRids.length) {
      addToast({ title: "没有失效内容", color: "success" });
      return;
    }

    invalidRids.forEach(rid => removeItem(folderId, rid));
    addToast({ title: `已清除 ${invalidRids.length} 个失效内容`, color: "success" });
  }, [folderId, removeItem, session]);

  const handleDeleteFolder = useCallback(() => {
    if (folder?.isDefault) {
      addToast({ title: "默认歌单不可删除", color: "warning" });
      return;
    }
    onOpenConfirmModal({
      title: folder?.title ? `确认删除「${folder.title}」吗？` : "确认删除该收藏夹吗？",
      type: "danger",
      onConfirm: async () => {
        clearFolder(folderId);
        rmCreatedFavorite(folderId);
        navigate("/empty");
        return true;
      },
    });
  }, [clearFolder, folder?.isDefault, folder?.title, folderId, navigate, onOpenConfirmModal, rmCreatedFavorite]);

  const handleMenuAction = useCallback(
    async (key: string, item: LocalFavItem) => {
      const playItem = itemToPlayItem(item);
      const isUnplayableLocal = playItem.source === "local" && !playItem.audioUrl;
      switch (key) {
        case "favorite":
          useModalStore.getState().onOpenFavSelectModal(toLocalFavoriteModalData(item));
          break;
        case "play-next":
          if (item.invalid) {
            addToast({ title: "该内容已失效，无法播放", color: "warning" });
          } else if (isUnplayableLocal) {
            addToast({ title: "本地文件路径丢失，请重新收藏该曲目", color: "warning" });
          } else {
            usePlayList.getState().addToNext(playItem);
            addToast({ title: "已添加到下一首播放", color: "success" });
          }
          break;
        case "add-to-playlist":
          if (item.invalid) {
            addToast({ title: "该内容已失效，无法播放", color: "warning" });
          } else if (isUnplayableLocal) {
            addToast({ title: "本地文件路径丢失，请重新收藏该曲目", color: "warning" });
          } else {
            usePlayList.getState().addList([playItem]);
            addToast({ title: "已添加到播放列表", color: "success" });
          }
          break;
        case "find-replacement":
          setManualTarget(item);
          break;
        case "rename":
          setRenameTarget(item);
          setRenameValue(item.title);
          onRenameOpen();
          break;
        case "download-audio":
          await platform.addMediaDownloadTask({
            outputFileType: "audio",
            title: item.title,
            cover: item.cover,
            bvid: item.bvid,
            cid: item.type === 2 ? item.cid : undefined,
            sid: item.type === 12 ? Number(item.rid) : undefined,
          });
          addToast({ title: "已添加下载任务", color: "success" });
          break;
        case "share":
          void shareSong({ bvid: item.bvid, cid: item.type === 2 ? item.cid : undefined });
          break;
        case "bililink":
          openBiliVideoLink({
            type: item.type === 2 ? "mv" : "audio",
            bvid: item.bvid,
            sid: item.type === 12 ? Number(item.rid) : undefined,
          });
          break;
        case "remove":
          onOpenConfirmModal({
            title: `确认取消收藏${item.title}？`,
            onConfirm: async () => {
              removeItem(folderId, item.rid);
              addToast({ title: "已取消收藏", color: "success" });
              return true;
            },
          });
          break;
        default:
          break;
      }
    },
    [folderId, itemToPlayItem, onOpenConfirmModal, onRenameOpen, removeItem],
  );

  const handleRenameConfirm = useCallback(() => {
    const trimmed = renameValue.trim();
    if (!trimmed || !renameTarget || trimmed === renameTarget.title) return;
    renameItem(folderId, renameTarget.rid, trimmed);
    // 同步播放队列/播放栏中同一曲目的显示名，否则该曲目正在播放时播放栏仍显示旧名
    usePlayList.getState().renameTrack(itemToPlayItem(renameTarget), trimmed);
    onRenameClose();
  }, [renameValue, renameTarget, renameItem, folderId, itemToPlayItem, onRenameClose]);

  const openLog = useCallback(() => setIsLogOpen(true), []);
  useEffect(() => {
    setManualTarget(null);
    setIsLogOpen(false);
  }, [session, folderId]);
  const handleSimulateInvalid = useCallback(() => {
    const source = rawItems.find(i => i.type === 2 && !i.invalid && !isLocalSourceItem(i));
    if (!source) {
      addToast({ title: "歌单里没有可用来模拟的在线视频", color: "warning" });
      return;
    }
    seedDebugInvalidLogs(folderId, source);
    setIsLogOpen(true);
  }, [folderId, rawItems]);

  const dropdownMenuItems = [
    {
      key: "shuffle-order",
      label: isShuffled ? "重新打乱" : "打乱顺序",
      startContent: <RiShuffleLine size={18} />,
      onPress: handleShuffle,
    },
    {
      key: "restore-order",
      label: "恢复原顺序",
      hidden: !isShuffled,
      startContent: <RiArrowGoBackLine size={18} />,
      onPress: handleRestoreOrder,
    },
    {
      key: "share-folder",
      label: "分享歌单",
      hidden: !rawItems.some(item => item.source !== "local" && !item.invalid),
      startContent: <RiShareForwardLine size={18} />,
      className: undefined as string | undefined,
      color: undefined as "danger" | undefined,
      onPress: () => void shareLocalFolder(folderId),
    },
    {
      key: "simulate-invalid",
      label: "【调试】生成失效记录演示数据",
      hidden: !import.meta.env.DEV || process.env.BIU_SANDBOX === "true",
      startContent: <RiErrorWarningLine size={18} />,
      className: undefined as string | undefined,
      color: undefined as "danger" | undefined,
      onPress: handleSimulateInvalid,
    },
    {
      key: "filter-invalid",
      label: logCount ? `替换失效歌曲 · ${logCount} 首待确认` : "失效歌曲",
      hidden: !isMobileLayout,
      startContent: <RiErrorWarningLine size={18} />,
      className: undefined as string | undefined,
      color: undefined as "danger" | undefined,
      onPress: openLog,
    },
    {
      key: "clear-invalid",
      label: "清除失效内容",
      startContent: <RiEraserLine size={18} />,
      className: undefined as string | undefined,
      color: undefined as "danger" | undefined,
      onPress: () => {
        onOpenConfirmModal({
          title: "确认检测并清除失效内容吗？",
          type: "warning",
          onConfirm: async () => {
            await handleClearInvalid();
            return true;
          },
        });
      },
    },
    {
      key: "delete",
      label: "删除收藏夹",
      startContent: <RiDeleteBinLine size={18} />,
      className: "text-danger",
      color: "danger" as const,
      onPress: handleDeleteFolder,
    },
  ].filter(m => !(m.key === "delete" && folder?.isDefault));

  const invalidButton = (
    <Button
      variant="flat"
      color={logCount ? "primary" : "default"}
      startContent={<RiErrorWarningLine size={16} />}
      onPress={openLog}
      className="shrink-0"
    >
      {logCount ? `替换失效歌曲 · ${logCount} 首待确认` : "失效歌曲"}
    </Button>
  );
  const tagFilter = (
    <TagFilterPopover activeTagIds={activeTagIds} availableTagIds={availableTagIds} onChange={setActiveTagIds} />
  );

  return (
    <ScrollContainer
      pageScroll
      enableBackToTop
      ref={scrollRef}
      resetOnChange={folderIdStr}
      className="h-full w-full px-4 pb-6"
    >
      {ReviewTools && (
        <React.Suspense>
          <ReviewTools folderId={folderId} open={openLog} />
        </React.Suspense>
      )}
      <Header
        type={CollectionType.Favorite}
        cover={latestCover ?? folder?.cover}
        title={folder?.title}
        desc={folder?.intro}
        mediaCount={rawItems.length}
      />

      <div className={isMobileLayout ? "mb-3 flex flex-col gap-2" : "mb-4 flex items-center justify-between"}>
        <div className={isMobileLayout ? "flex flex-wrap items-center gap-2" : "flex items-center space-x-2"}>
          <AsyncButton
            color="primary"
            startContent={<RiPlayFill size={22} />}
            onPress={handlePlayAll}
            className="dark:text-black"
          >
            播放全部
          </AsyncButton>
          {!isMobileLayout && (
            <IconButton size="md" variant="flat" tooltip="添加到播放列表" onPress={handleAddToPlayList}>
              <RiPlayListAddLine size={18} />
            </IconButton>
          )}
          <IconButton size="md" variant="flat" tooltip="定位当前播放" onPress={handleLocate}>
            <RiFocus3Line size={18} />
          </IconButton>
          <Dropdown
            disableAnimation
            placement="bottom-start"
            shouldBlockScroll={false}
            trigger="press"
            classNames={{ content: "min-w-[120px]" }}
          >
            <DropdownTrigger>
              <Button isIconOnly variant="flat" className="hover:text-primary" aria-label="收藏夹操作">
                <RiMoreLine />
              </Button>
            </DropdownTrigger>
            <DropdownMenu
              aria-label="收藏夹操作"
              disabledKeys={items.length < 2 ? ["shuffle-order"] : []}
              items={dropdownMenuItems.filter(item => !item.hidden)}
            >
              {item => (
                <DropdownItem
                  key={item.key}
                  className={item.className}
                  color={item.color}
                  startContent={item.startContent}
                  onPress={item.onPress}
                >
                  {item.label}
                </DropdownItem>
              )}
            </DropdownMenu>
          </Dropdown>
        </div>
        <div
          className={
            isMobileLayout ? "flex w-full min-w-0 flex-wrap items-center gap-2" : "flex items-center space-x-2"
          }
        >
          {isMobileLayout && tagFilter}
          {(!isMobileLayout || logCount > 0) && invalidButton}
          {!isMobileLayout && tagFilter}
          <SearchWithSort onKeywordSearch={setKeyword} />
        </div>
      </div>

      <div className="w-full">
        <MusicListHeader
          hidePubTime={false}
          timeTitle="收藏时间"
          sortable={["title", "playCount", "time", "duration"]}
          sortBy={isShuffled ? null : sortKey}
          sortDir={sortDir}
          onSort={handleSort}
        />
        {items.length > 0 && (
          <VirtualPageList
            items={items}
            hasMore={false}
            loading={false}
            scrollToIndexRef={scrollToIndexRef}
            highlightIndex={flashIndex}
            rowHeight={isCompact ? 36 : 64}
            getScrollElement={() => (scrollRef.current?.getViewport() as HTMLElement | null) ?? null}
            renderItem={(item, index) => (
              <MusicListItem
                key={String(item.rid)}
                index={index + 1}
                title={item.title}
                type={item.type === 2 ? "mv" : "audio"}
                bvid={item.type === 2 ? item.bvid : undefined}
                cid={item.type === 2 ? item.cid : undefined}
                sid={isLocalSourceItem(item) ? undefined : item.type === 12 ? Number(item.rid) : undefined}
                itemId={isLocalSourceItem(item) ? String(item.rid) : undefined}
                source={isLocalSourceItem(item) ? "local" : item.source}
                cover={item.cover}
                upName={isLocalSourceItem(item) ? undefined : item.ownerName}
                upMid={isLocalSourceItem(item) ? undefined : item.ownerMid}
                playCount={item.playCount}
                duration={item.duration}
                pubTime={formatMillisecond(item.fav_time)}
                invalid={item.invalid}
                previewButton={item.invalid && previewButton(item)}
                menus={getLocalItemMenus(!isLocalSourceItem(item), item.invalid)}
                onMenuAction={key => handleMenuAction(key, item)}
                onPress={() => handleItemPress(item)}
              />
            )}
          />
        )}
        {items.length === 0 && rawItems.length === 0 && (
          <div className="py-16 text-center text-sm text-zinc-400">
            暂无内容，可通过音乐收藏按钮将内容添加到此收藏夹
          </div>
        )}
        {items.length === 0 && rawItems.length > 0 && (
          <div className="py-16 text-center text-sm text-zinc-400">没有符合搜索条件的内容</div>
        )}
      </div>
      <InvalidLogModal
        folderId={folderId}
        isOpen={isLogOpen}
        onClose={() => setIsLogOpen(false)}
        onManualSearch={entry => setManualTarget(entry.original)}
      />
      <ManualSearchModal
        onReview={openLog}
        folderId={folderId}
        target={manualTarget}
        onClose={() => setManualTarget(null)}
      />
      <Modal isOpen={isRenameOpen} onClose={onRenameClose} size="sm">
        <ModalContent>
          <ModalHeader className="flex items-center gap-2">
            <RiPencilLine size={18} />
            重命名
          </ModalHeader>
          <ModalBody>
            <Input
              value={renameValue}
              onValueChange={setRenameValue}
              onKeyDown={(e: React.KeyboardEvent) => {
                if (e.key === "Enter") handleRenameConfirm();
              }}
              placeholder="输入新标题"
              size="sm"
            />
          </ModalBody>
          <ModalFooter>
            <Button variant="light" onPress={onRenameClose}>
              取消
            </Button>
            <Button
              color="primary"
              isDisabled={!renameValue.trim() || renameValue.trim() === renameTarget?.title}
              onPress={handleRenameConfirm}
            >
              确认
            </Button>
          </ModalFooter>
        </ModalContent>
      </Modal>
    </ScrollContainer>
  );
};

export default function AccountLocalFavorites() {
  const account = usePlaylistSession(s => s.mid);
  return <LocalFavorites key={account} />;
}
