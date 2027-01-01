import React, { useEffect, useRef, useState } from "react";

import {
  addToast,
  Button,
  Checkbox,
  Input,
  Modal,
  ModalBody,
  ModalContent,
  ModalFooter,
  ModalHeader,
  Radio,
  RadioGroup,
} from "@heroui/react";
import { RiSearchLine, RiTimeLine } from "@remixicon/react";
import { useRequest } from "ahooks";

import type { Page } from "@/service/web-interface-view";

import { useIsMobileLayout } from "@/common/hooks/use-responsive";
import { addOnlineItemToLocalFav, resolveLocalFavoriteSelection } from "@/common/utils/fav";
import { formatDuration } from "@/common/utils/time";
import { TagPanel } from "@/components/tag-popover";
import { getFavFolderCreatedListAll } from "@/service/fav-folder-created-list-all";
import { postFavFolderDeal } from "@/service/fav-folder-deal";
import { getAudioCreatedFavList } from "@/service/medialist-gateway-base-created";
import { postCollResourceDeal } from "@/service/medialist-gateway-coll-resource-deal";
import { getCachedVideoPages, getVideoPages } from "@/service/web-interface-view";
import { useFavoritesStore } from "@/store/favorite";
import { useHeartbeat } from "@/store/heartbeat";
import { unavailableReason, useLocalFavItemsStore } from "@/store/local-fav-items";
import { useModalStore } from "@/store/modal";
import { useMusicFavStore } from "@/store/music-fav";
import { usePlayList } from "@/store/play-list";
import { usePlaylistSession } from "@/store/playlist-session";
import { playlistWriteIssue } from "@/store/playlist-write";
import { useSettings } from "@/store/settings";
import { type TagItemTarget, useTagStore } from "@/store/tags";
import { useUser } from "@/store/user";

import AsyncButton from "../async-button";
import ScrollContainer from "../scroll-container";

const createTagTarget = ({
  rid,
  type,
  source,
  bvid,
  cid,
}: {
  rid?: string | number;
  type: number;
  source?: TagItemTarget["source"];
  bvid?: string;
  cid?: string | number;
}): TagItemTarget | undefined => {
  if (rid === undefined || rid === null || rid === "") return undefined;
  return { rid, type, source, bvid, cid };
};

const hasSameIds = (arr1: number[], arr2: number[]) => {
  if (arr1.length !== arr2.length) {
    return false;
  }
  const set2 = new Set(arr2);
  return arr1.every(item => set2.has(item));
};

/** 将视频添加到收藏夹或从收藏夹中移除 */
const FavoritesSelectModal = () => {
  const isMobileLayout = useIsMobileLayout();
  const user = useUser(s => s.user);
  const isFavSelectModalOpen = useModalStore(s => s.isFavSelectModalOpen);
  const onFavSelectModalOpenChange = useModalStore(s => s.onFavSelectModalOpenChange);
  const favSelectModalData = useModalStore(s => s.favSelectModalData);
  const {
    rid,
    type = 2,
    title,
    itemInfo,
    isLocal,
    fromLocalFavorite,
    playlistEntry,
    onSuccess,
  } = favSelectModalData || {};

  // 用 createdFavorites（引用稳定）再在 render 里 filter，避免 selector 每次返回新数组引用导致无限渲染
  const createdFavorites = useFavoritesStore(s => s.createdFavorites);
  const hiddenMenuKeys = useSettings(s => s.hiddenMenuKeys);
  // 搜索结果包含已在侧栏隐藏的歌单，编辑时也应能看到这些已勾选的位置。
  const localFolders = createdFavorites.filter(
    f => f.isLocal && (playlistEntry || !hiddenMenuKeys.includes(String(f.id))),
  );

  // 用具体 selector 避免订阅整个 store 导致不必要的重渲染
  const folderItems = useLocalFavItemsStore(s => s.folderItems);
  const localAudioUrls = useLocalFavItemsStore(s => s.localAudioUrls);
  const removeLocalItem = useLocalFavItemsStore(s => s.removeItem);

  const allTags = useTagStore(s => s.tags);
  const getItemTagIds = useTagStore(s => s.getItemTagIds);
  const setItemTagsInStore = useTagStore(s => s.setItemTags);

  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [folderFilter, setFolderFilter] = useState("");
  const [selectedTagIds, setSelectedTagIds] = useState<number[]>([]);
  const [submitting, setSubmitting] = useState(false);

  const prevSelectedRef = useRef<number[]>([]);
  const initialTags = useRef<number[]>([]);

  // 分集选择状态（仅 type=2 多P视频时有效）
  // "whole" = 收藏整个视频，数字字符串 = 收藏指定分集的 cid
  const [videoPages, setVideoPages] = useState<Page[]>([]);
  const [pickedCid, setPickedCid] = useState<string>("whole");
  // 本地入口第一次打开就使用原条目的身份，避免沿用上次弹窗的选集状态读错标签。
  const selectedCid = fromLocalFavorite ? (itemInfo?.cid ?? "whole") : pickedCid;
  // step 0: 选集 step 1: 选收藏夹
  const [step, setStep] = useState<0 | 1>(1);
  const showPagePicker = step === 0;
  // 正在请求分集数据时为 true，避免先闪现收藏夹列表再切换到选集步骤
  const needsFetchPages = Boolean(type === 2 && !isLocal && !fromLocalFavorite && itemInfo?.bvid);
  const [isPagesLoading, setIsPagesLoading] = useState(false);
  const [pagesError, setPagesError] = useState(false);
  const [pagesRetry, setPagesRetry] = useState(0);

  useEffect(() => {
    if (!isFavSelectModalOpen) {
      setFolderFilter("");
      setSelectedIds([]);
      setSelectedTagIds([]);
      setVideoPages([]);
      setPickedCid(fromLocalFavorite ? (itemInfo?.cid ?? "whole") : "whole");
      setStep(1);
      setIsPagesLoading(false);
      setPagesError(false);
      prevSelectedRef.current = [];
      initialTags.current = [];
    } else {
      // 对多P视频提前进入加载态，防止收藏夹列表闪现
      setIsPagesLoading(Boolean(needsFetchPages && itemInfo?.bvid && !getCachedVideoPages(itemInfo.bvid)));
    }
  }, [fromLocalFavorite, isFavSelectModalOpen, itemInfo?.bvid, itemInfo?.cid, needsFetchPages, rid]);

  // 标签初始状态：分集使用 bvid + cid，整稿使用 bvid/aid。
  useEffect(() => {
    if (!isFavSelectModalOpen || !rid || showPagePicker) return;
    const tagTarget = createTagTarget({
      rid: selectedCid !== "whole" ? selectedCid : rid,
      type,
      source: itemInfo?.source ?? (isLocal ? "local" : "online"),
      bvid: itemInfo?.bvid,
      cid: selectedCid !== "whole" ? selectedCid : undefined,
    });
    if (tagTarget) {
      initialTags.current = getItemTagIds(tagTarget);
      setSelectedTagIds(initialTags.current);
    }
  }, [
    getItemTagIds,
    isFavSelectModalOpen,
    isLocal,
    itemInfo?.bvid,
    itemInfo?.source,
    selectedCid,
    rid,
    showPagePicker,
    type,
  ]);

  // 命中播放/上次收藏留下的元数据时，直接进入对应步骤；冷请求关闭后不再更新弹窗。
  useEffect(() => {
    if (!isFavSelectModalOpen || !needsFetchPages || !itemInfo?.bvid) return;
    let active = true;
    const applyPages = (pages: Page[]) => {
      if (!active) return;
      setVideoPages(pages);
      setPickedCid(pages.length > 1 ? (itemInfo.cid ?? "whole") : "whole");
      setStep(pages.length > 1 ? 0 : 1);
      setIsPagesLoading(false);
    };
    setPagesError(false);
    const cached = getCachedVideoPages(itemInfo.bvid);
    if (cached) {
      applyPages(cached);
    } else {
      setIsPagesLoading(true);
      void getVideoPages(itemInfo.bvid).then(applyPages, () => {
        if (!active) return;
        setIsPagesLoading(false);
        setPagesError(true);
      });
    }
    return () => {
      active = false;
    };
  }, [isFavSelectModalOpen, needsFetchPages, itemInfo?.bvid, itemInfo?.cid, pagesRetry]);

  // 本地收藏夹的初始选中状态（选集步骤完成后再初始化）
  useEffect(() => {
    if (!isFavSelectModalOpen || !rid || showPagePicker) return;
    if (playlistEntry) {
      prevSelectedRef.current = playlistEntry.folderIds;
      setSelectedIds(playlistEntry.folderIds);
      return;
    }
    // 当有选集时，使用分集 cid 作为 localRid；本地歌单来源即使状态尚未切到 cid，也优先读原条目的 cid。
    const localRid = selectedCid !== "whole" ? selectedCid : fromLocalFavorite ? (itemInfo?.cid ?? rid) : rid;
    const localSelectedIds = localFolders
      .filter(f => (folderItems[f.id] ?? []).some(i => String(i.rid) === String(localRid)))
      .map(f => f.id);
    if (localSelectedIds.length) {
      setSelectedIds(prev => {
        const merged = Array.from(new Set([...prev, ...localSelectedIds]));
        prevSelectedRef.current = Array.from(new Set([...prevSelectedRef.current, ...localSelectedIds]));
        return merged;
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fromLocalFavorite, isFavSelectModalOpen, itemInfo?.cid, rid, showPagePicker, selectedCid, playlistEntry]);

  const { data } = useRequest(
    async () => {
      if (!rid || fromLocalFavorite) return [];

      let list: any[] = [];
      if (type === 12) {
        const res = await getAudioCreatedFavList({
          rid: Number(rid),
          type: 12,
          up_mid: user?.mid as number,
          pn: 1,
          ps: 100,
        });
        list = res?.data?.list || [];
      } else {
        const res = await getFavFolderCreatedListAll({
          rid: Number(rid),
          type,
          up_mid: user?.mid as number,
        });
        list = res?.data?.list || [];
      }

      if (useModalStore.getState().favSelectModalData !== favSelectModalData) return [];
      const selectedFavs = list.filter(item => item.fav_state === 1) || [];
      if (selectedFavs?.length) {
        const biliSelectedIds = selectedFavs.map(item => item.id);
        prevSelectedRef.current = Array.from(new Set([...prevSelectedRef.current, ...biliSelectedIds]));
        setSelectedIds(prev => Array.from(new Set([...prev, ...biliSelectedIds])));
      }

      return list;
    },
    {
      ready: Boolean(isFavSelectModalOpen && user?.mid && rid && !isLocal && !fromLocalFavorite),
      refreshDeps: [isFavSelectModalOpen, rid, fromLocalFavorite],
    },
  );

  const toggle = (id: number) => {
    setSelectedIds(prev => (prev.includes(id) ? prev.filter(item => item !== id) : [...prev, id]));
  };

  const handleCancel = () => {
    onFavSelectModalOpenChange(false);
  };

  const handleConfirm = async () => {
    const issue = playlistWriteIssue("收藏");
    if (issue) {
      addToast({ title: issue, color: "warning" });
      return;
    }
    const session = usePlaylistSession.getState();
    if (!rid) return;

    // 区分 B站 收藏夹 ID（正数）和本地收藏夹 ID（负数）
    const localFolderIdSet = new Set(localFolders.map(f => f.id));

    // 计算分集信息（选了具体分集时生效）。本地歌单来源没有重新请求 pages，直接沿用已有 cid/page/title。
    const pageInfo = selectedCid !== "whole" ? videoPages.find(p => String(p.cid) === selectedCid) : null;
    const selection = resolveLocalFavoriteSelection({
      rid: rid as string | number,
      itemInfo: {
        title: itemInfo?.title ?? "",
        duration: itemInfo?.duration,
        cid: itemInfo?.cid,
        page: itemInfo?.page,
        partTitle: itemInfo?.partTitle,
      },
      pageInfo,
      preserveExistingPage: Boolean(fromLocalFavorite),
    });
    // 本地存储用的 rid：分集收藏时用 cid，整个视频时用 aid；本地歌单来源优先沿用原条目身份。
    const { localRid } = selection;

    const biliPrevIds = playlistEntry ? [] : prevSelectedRef.current.filter(id => !localFolderIdSet.has(id));
    // 只应用本次勾选的差异，避免把弹窗打开后同步进来的新收藏当成用户取消了勾选。
    const localPrevIds =
      playlistEntry?.folderIds ??
      localFolders.filter(f => (folderItems[f.id] ?? []).some(i => String(i.rid) === String(localRid))).map(f => f.id);

    const biliSelectedIds = playlistEntry ? [] : selectedIds.filter(id => !localFolderIdSet.has(id));
    const localSelectedIds = playlistEntry ? selectedIds : selectedIds.filter(id => localFolderIdSet.has(id));

    const biliDelIds = biliPrevIds.filter(id => !biliSelectedIds.includes(id)).join(",");
    const biliAddIds = biliSelectedIds.filter(id => !biliPrevIds.includes(id)).join(",");

    const localToAdd = localSelectedIds.filter(id => !localPrevIds.includes(id));
    const localToDel = localPrevIds.filter(id => !localSelectedIds.includes(id));

    try {
      setSubmitting(true);

      // 处理 B站 收藏夹（本地歌曲跳过）
      if (!isLocal && !fromLocalFavorite && (biliAddIds || biliDelIds)) {
        let res: any;
        if (type === 12) {
          res = await postCollResourceDeal({
            rid,
            type: 12,
            add_media_ids: biliAddIds,
            del_media_ids: biliDelIds,
          });
        } else {
          res = await postFavFolderDeal({
            rid,
            add_media_ids: biliAddIds,
            del_media_ids: biliDelIds,
            type,
            platform: "web",
            ga: 1,
            gaia_source: "web_normal",
          });
        }
        if (res.code !== 0) {
          addToast({ title: res.message, color: "danger" });
          return;
        }
      }

      if (usePlaylistSession.getState() !== session) return;
      if (playlistEntry) {
        const { fromId, item } = playlistEntry;
        const currentIds = new Set(
          useFavoritesStore
            .getState()
            .createdFavorites.filter(f => f.isLocal)
            .map(f => f.id),
        );
        if (
          ![fromId, ...localToAdd, ...localToDel].every(id => currentIds.has(id)) ||
          !useLocalFavItemsStore.getState().updateItemFolders(fromId, item, localToAdd, localToDel)
        ) {
          addToast({ title: "歌曲或歌单已变化，请重新选择", color: "warning" });
          onFavSelectModalOpenChange(false);
          return;
        }
      } else {
        for (const folderId of localToAdd) {
          if (itemInfo) {
            addOnlineItemToLocalFav(folderId, {
              rid: localRid,
              type,
              source: itemInfo.source,
              title: selection.title,
              cover: itemInfo.cover,
              bvid: itemInfo.bvid,
              audioUrl: itemInfo.audioUrl,
              ownerName: itemInfo.ownerName,
              ownerMid: itemInfo.ownerMid,
              duration: selection.duration,
              playCount: itemInfo.playCount,
              // 分集信息
              cid: selection.cid,
              page: selection.page,
              partTitle: selection.partTitle,
            });
            // 更新收藏夹封面为最新添加的内容封面
            if (itemInfo.cover && !pageInfo) {
              const folder = useFavoritesStore.getState().createdFavorites.find(f => f.id === folderId);
              if (folder) {
                useFavoritesStore.getState().modifyCreatedFavorite({ ...folder, cover: itemInfo.cover });
              }
            }
          }
        }
        for (const folderId of localToDel) {
          removeLocalItem(folderId, localRid);
        }
      }

      // 收藏动作 → 私人FM 二度扩展种子：仅当「FM 播放中 + 收藏的是 FM 推荐过的歌」才记（门槛在 store 里判）
      if ((biliAddIds || localToAdd.length) && itemInfo?.bvid) {
        useHeartbeat.getState().noteFavoriteFromFm({
          bvid: itemInfo.bvid,
          title: itemInfo.title,
          ownerMid: itemInfo.ownerMid,
        });
      }

      const tagTarget = createTagTarget({
        rid: localRid,
        type,
        source: itemInfo?.source ?? (isLocal ? "local" : "online"),
        bvid: itemInfo?.bvid,
        cid: selection.cid,
      });
      if (tagTarget && (!playlistEntry || !hasSameIds(initialTags.current, selectedTagIds))) {
        setItemTagsInStore(tagTarget, selectedTagIds);
      }

      onFavSelectModalOpenChange(false);

      const totalPrevCount = biliPrevIds.length + localPrevIds.length;
      const totalSelectedCount = selectedIds.length;
      if (totalPrevCount === 0 && totalSelectedCount) {
        addToast({ title: "已添加到收藏夹", color: "success" });
      } else if (!totalSelectedCount) {
        addToast({ title: "已从收藏夹中移除", color: "success" });
      } else {
        addToast({ title: "修改成功", color: "success" });
      }

      // 刷新当前播放项的收藏状态
      const playItem = usePlayList.getState().getPlayItem();
      if (
        (playItem?.source === "local" && String(playItem?.id) === String(rid)) ||
        (playItem?.type === "audio" && String(playItem?.sid) === String(rid)) ||
        (playItem?.type === "mv" && String(playItem?.aid) === String(rid)) ||
        (playlistEntry && itemInfo?.bvid && playItem?.bvid === itemInfo.bvid && playItem.cid === itemInfo.cid)
      ) {
        useMusicFavStore.getState().refreshIsFav();
      }

      onSuccess?.(selectedIds);
    } finally {
      setSubmitting(false);
    }
  };

  const tagTarget = createTagTarget({
    rid: selectedCid !== "whole" ? selectedCid : rid,
    type,
    source: itemInfo?.source ?? (isLocal ? "local" : "online"),
    bvid: itemInfo?.bvid,
    cid: selectedCid !== "whole" ? selectedCid : undefined,
  });

  const allItems = [
    // 收藏具体分集时不显示 B站收藏夹（分集仅允许存入本地收藏夹）
    ...(pickedCid === "whole" && !fromLocalFavorite
      ? (data ?? [])
          .filter(item => !hiddenMenuKeys.includes(String(item.id)))
          .map(item => ({ ...item, isLocal: false }))
      : []),
    ...localFolders.map(f => ({
      id: f.id,
      title: f.title,
      media_count: (folderItems[f.id] ?? []).length,
      isLocal: true,
    })),
  ];

  const showFilter = Boolean(playlistEntry && localFolders.length > 8);
  const filter = showFilter ? folderFilter.trim().toLowerCase() : "";
  const shown = filter ? allItems.filter(folder => folder.title.toLowerCase().includes(filter)) : allItems;
  const unavailable = playlistEntry && unavailableReason(playlistEntry.item, localAudioUrls);

  return (
    <Modal
      disableAnimation
      hideCloseButton
      backdrop="opaque"
      scrollBehavior="inside"
      shouldBlockScroll={false}
      isOpen={isFavSelectModalOpen}
      onOpenChange={onFavSelectModalOpenChange}
      isDismissable={false}
      size={isMobileLayout ? "md" : allTags.length > 0 ? "xl" : "md"}
      radius="md"
      classNames={{
        backdrop: "z-200",
        wrapper: "z-200",
      }}
    >
      <ModalContent>
        <ModalHeader className="text-base font-medium">
          {playlistEntry ? <span className="line-clamp-2 [overflow-wrap:anywhere]">{title}</span> : title}
        </ModalHeader>
        <ModalBody className="px-0">
          {pagesError ? (
            <div role="alert" className="px-4 py-10 text-sm text-zinc-400">
              分集信息加载失败，请重试
            </div>
          ) : isPagesLoading ? (
            /* 等待分集数据，避免收藏夹列表闪现 */
            <div className="flex items-center justify-center py-10 text-sm text-zinc-400">加载中…</div>
          ) : showPagePicker ? (
            /* 选集步骤 */
            <ScrollContainer style={{ height: "100%" }} className="os-thin">
              <div className="flex flex-col gap-1 px-4">
                <RadioGroup value={selectedCid} onValueChange={setPickedCid}>
                  <Radio value="whole">
                    <span className="text-sm">收藏整个视频（共 {videoPages.length} 集）</span>
                  </Radio>
                  <div className="mt-1 flex flex-col gap-0.5">
                    {videoPages.map(p => {
                      const isCurrentPage = itemInfo?.cid === String(p.cid);
                      return (
                        <Radio key={p.cid} value={String(p.cid)}>
                          <div className="flex min-w-0 items-center gap-2 py-0.5">
                            <span className="w-7 shrink-0 text-right text-xs text-zinc-400 tabular-nums">
                              P{p.page}
                            </span>
                            <span className="min-w-0 truncate text-sm">{p.part || itemInfo?.title}</span>
                            {isCurrentPage && (
                              <span className="bg-primary/15 text-primary ml-auto shrink-0 rounded px-1.5 py-0.5 text-xs">
                                正在播放
                              </span>
                            )}
                            <span className="ml-auto shrink-0 text-xs text-zinc-400 tabular-nums">
                              <RiTimeLine size={11} className="mr-0.5 inline-block" />
                              {formatDuration(p.duration)}
                            </span>
                          </div>
                        </Radio>
                      );
                    })}
                  </div>
                </RadioGroup>
              </div>
            </ScrollContainer>
          ) : (
            /* 选收藏夹步骤：有标签时右侧多一栏标签面板（左右独立滚动），无标签时保持单栏 */
            <div
              className={
                allTags.length > 0
                  ? isMobileLayout
                    ? "flex h-[min(420px,55dvh)] flex-col"
                    : "flex h-[min(340px,56dvh)]"
                  : showFilter
                    ? "h-[min(400px,55dvh)]"
                    : "h-full"
              }
            >
              <ScrollContainer
                style={{ height: "100%" }}
                resetOnChange={filter}
                options={{ scrollbars: { visibility: "hidden" } }}
                className="min-h-0 min-w-0 flex-1"
              >
                {showFilter && (
                  <div className="bg-content1 sticky top-0 z-10 px-5 pt-1 pb-2">
                    <Input
                      size="sm"
                      isClearable
                      aria-label="筛选歌单"
                      placeholder="筛选歌单"
                      startContent={<RiSearchLine size={15} className="text-default-500" />}
                      value={folderFilter}
                      onValueChange={setFolderFilter}
                    />
                  </div>
                )}
                <div className="flex flex-col gap-1 px-4">
                  {filter && !shown.length && (
                    <div className="text-default-500 px-2 py-6 text-center text-sm">没有匹配的歌单</div>
                  )}
                  {shown.map(item => {
                    const checked = selectedIds.includes(item.id);
                    const blocked =
                      playlistEntry && !playlistEntry.folderIds.includes(item.id)
                        ? unavailable ||
                          ((folderItems[item.id] ?? []).some(i => String(i.rid) === String(rid)) && "编号冲突")
                        : null;
                    return (
                      <Checkbox
                        key={item.id}
                        color="primary"
                        isSelected={checked}
                        onChange={() => toggle(item.id)}
                        aria-label={item.title}
                        isDisabled={Boolean(blocked || (item.isLocal && !itemInfo))}
                        classNames={{
                          base: "m-0 w-full max-w-full gap-1 rounded px-2 py-2 hover:bg-zinc-100 dark:hover:bg-zinc-800",
                          label: "min-w-0 flex-1",
                        }}
                      >
                        <div className="flex min-w-0 flex-1 items-center justify-between">
                          <div className="min-w-0">
                            <div className="truncate text-sm font-medium">{item.title}</div>
                            <div className="mt-0.5 text-xs text-zinc-500">
                              {item.media_count ?? 0} 个内容
                              {item.isLocal && (
                                <span className="ml-1 rounded bg-zinc-200 px-1 py-0.5 text-xs dark:bg-zinc-700">
                                  本地
                                </span>
                              )}
                              {blocked && <span className="ml-2">{blocked}</span>}
                            </div>
                          </div>
                        </div>
                      </Checkbox>
                    );
                  })}
                </div>
              </ScrollContainer>
              {allTags.length > 0 && (
                <div
                  className={
                    isMobileLayout
                      ? "border-divider flex h-[138px] max-h-[45%] shrink-0 flex-col border-t pt-2"
                      : "border-divider flex w-60 flex-none flex-col border-l pt-2"
                  }
                >
                  <div className="text-foreground-500 px-4 pb-1.5 text-sm font-medium">标签</div>
                  <TagPanel
                    twoColumns={isMobileLayout}
                    selectedIds={selectedTagIds}
                    onChange={setSelectedTagIds}
                    className="min-h-0 flex-1"
                    listClassName="min-h-0 flex-1"
                  />
                </div>
              )}
            </div>
          )}
        </ModalBody>
        <ModalFooter>
          <Button variant="light" onPress={handleCancel} isDisabled={submitting}>
            取消
          </Button>
          {pagesError ? (
            <Button color="primary" onPress={() => setPagesRetry(value => value + 1)}>
              重试
            </Button>
          ) : isPagesLoading ? (
            <Button color="primary" isDisabled>
              下一步
            </Button>
          ) : showPagePicker ? (
            <Button color="primary" onPress={() => setStep(1)}>
              下一步
            </Button>
          ) : (
            <AsyncButton
              color="primary"
              onPress={handleConfirm}
              isDisabled={
                hasSameIds(selectedIds, prevSelectedRef.current) &&
                hasSameIds(
                  selectedTagIds,
                  playlistEntry ? initialTags.current : tagTarget ? getItemTagIds(tagTarget) : [],
                )
              }
            >
              确认
            </AsyncButton>
          )}
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
};

export default FavoritesSelectModal;
