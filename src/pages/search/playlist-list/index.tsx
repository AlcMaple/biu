import { useMemo } from "react";

import { addToast } from "@heroui/react";
import { RiPlayFill } from "@remixicon/react";

import { useIsMobileLayout } from "@/common/hooks/use-responsive";
import { isOfflineDemo } from "@/common/offline-demo";
import { isLocalSourceItem, itemToPlayItem, toLocalFavoriteModalData } from "@/common/utils/fav";
import { copyShareUrl, isValidBvid, shareSong } from "@/common/utils/share";
import { getBiliVideoLink, openBiliVideoLink } from "@/common/utils/url";
import AsyncButton from "@/components/async-button";
import Empty from "@/components/empty";
import MusicListItem from "@/components/music-list-item";
import MusicListHeader from "@/components/music-list-item/header";
import VirtualPageList from "@/components/virtual-page-list";
import platform, { isWeb } from "@/platform";
import { useFavoritesStore } from "@/store/favorite";
import { useHeartbeat } from "@/store/heartbeat";
import { unavailableReason, useLocalFavItemsStore } from "@/store/local-fav-items";
import { useModalStore } from "@/store/modal";
import { usePlayList } from "@/store/play-list";
import { usePlaylistSession } from "@/store/playlist-session";
import { useSettings } from "@/store/settings";

import { getContextMenus } from "../video-list/menu";
import { songInfo } from "./song-info";
import { collectPlaylistSongs, searchPlaylistSongs, type PlaylistSong } from "./songs";

function songMenus({ item }: PlaylistSong, unavailable: boolean) {
  const file = isLocalSourceItem(item);
  const video = !file && item.type === 2 && isValidBvid(item.bvid);
  const audio = !file && item.type === 12 && /^[1-9]\d*$/.test(String(item.rid));
  const online = (video || audio) && !unavailable;
  // 缺少分集编号时下载器会默认取第一集。
  const downloadable = online && !isOfflineDemo && !(video && item.page && item.page > 1 && !item.cid);
  return getContextMenus().filter(({ key }) => {
    switch (key) {
      case "favorite":
        return true;
      case "play-next":
      case "add-to-playlist":
        return !unavailable;
      case "download-audio":
        return downloadable;
      case "download-video":
        return downloadable && video && !isWeb;
      case "bililink":
      case "share":
        return online;
      default:
        return false;
    }
  });
}

interface Props {
  keyword: string;
  getScrollElement: () => HTMLElement | null;
  session: ReturnType<typeof usePlaylistSession.getState>;
  backToTopRef: (el: HTMLDivElement | null) => void;
}

export default function PlaylistList({ keyword, getScrollElement, session, backToTopRef }: Props) {
  const mobile = useIsMobileLayout();
  const compact = useSettings(s => s.displayMode === "compact");
  const created = useFavoritesStore(s => s.createdFavorites);
  const folderItems = useLocalFavItemsStore(s => s.folderItems);
  const localAudioUrls = useLocalFavItemsStore(s => s.localAudioUrls);
  const folders = useMemo(() => created.filter(f => f.isLocal), [created]);
  const terms = keyword.toLowerCase().split(/\s+/).filter(Boolean);
  const songs = useMemo(() => collectPlaylistSongs(folders, folderItems), [folders, folderItems]);
  const results = useMemo(() => searchPlaylistSongs(songs, keyword), [songs, keyword]);
  const sourceCount = useMemo(() => {
    const ids = new Set<number>();
    for (const song of results) for (const folder of song.folders) ids.add(folder.id);
    return ids.size;
  }, [results]);
  const playable = useMemo(
    () => results.filter(song => !unavailableReason(song.item, localAudioUrls)),
    [results, localAudioUrls],
  );
  const media = () => playable.map(song => itemToPlayItem(song.item));

  const play = ({ item }: PlaylistSong) => {
    const track = itemToPlayItem(item);
    const heartbeat = useHeartbeat.getState();
    if (heartbeat.active) heartbeat.stopAndReplace(media(), track);
    else void usePlayList.getState().play(track);
  };

  const playAll = async () => {
    if (!playable.length) return;
    const heartbeat = useHeartbeat.getState();
    if (heartbeat.active) heartbeat.stopAndReplace(media());
    else await usePlayList.getState().playList(media());
  };

  const onAction = async (key: string, song: PlaylistSong) => {
    const { fromId, item, folders } = song;
    if (session !== usePlaylistSession.getState()) return;
    if (key === "play-next" || key === "add-to-playlist") {
      const reason = unavailableReason(item, useLocalFavItemsStore.getState().localAudioUrls);
      if (reason) {
        addToast({ title: reason, color: "warning" });
        return;
      }
      const track = itemToPlayItem(item);
      if (key === "play-next") usePlayList.getState().addToNext(track);
      else usePlayList.getState().addList([track]);
      addToast({ title: key === "play-next" ? "已添加到下一首播放" : "已添加到播放列表", color: "success" });
      return;
    }
    if (key !== "favorite") {
      const reason = unavailableReason(item, useLocalFavItemsStore.getState().localAudioUrls);
      if (!songMenus(song, Boolean(reason)).some(menu => menu.key === key)) return;
      const target =
        item.type === 2
          ? { type: "mv" as const, bvid: item.bvid, pageIndex: item.page, cid: item.cid }
          : { type: "audio" as const, sid: Number(item.rid) };
      if (key === "bililink") return openBiliVideoLink(target);
      if (key === "share") {
        return target.type === "mv" ? shareSong(target) : copyShareUrl(getBiliVideoLink(target));
      }
      try {
        await platform.addMediaDownloadTask({
          outputFileType: key === "download-video" ? "video" : "audio",
          title: item.title,
          cover: item.cover,
          bvid: target.bvid,
          cid: target.cid,
          sid: target.sid,
        });
        addToast({ title: isWeb ? "已发起浏览器下载" : "已添加下载任务", color: "success" });
      } catch (error) {
        addToast({
          title: "发起下载失败",
          description: error instanceof Error ? error.message : "请检查媒体是否可用",
          color: "danger",
        });
      }
      return;
    }
    useModalStore.getState().onOpenFavSelectModal({
      ...toLocalFavoriteModalData(item),
      playlistEntry: { fromId, item, folderIds: folders.map(folder => folder.id) },
    });
  };

  return (
    <div className="w-full px-4">
      <div className="bg-background has-[.back-to-top:not(:empty)]:border-divider/60 sticky top-0 z-20 flex flex-wrap items-center justify-between gap-x-2 gap-y-2 border-b border-transparent py-4 max-md:pt-1 [[data-scroll=document]_&]:top-[calc(4rem+env(safe-area-inset-top))]">
        <div className="flex items-center gap-2">
          <span role="status" className="text-foreground-500 text-sm tabular-nums">
            {results.length} 首 · {sourceCount} 个歌单
          </span>
          <div ref={backToTopRef} className="back-to-top flex size-7 items-center" />
        </div>
        <AsyncButton
          color="primary"
          size="sm"
          startContent={<RiPlayFill size={18} />}
          isDisabled={!playable.length}
          onPress={playAll}
          className="shrink-0 max-[360px]:gap-1 max-[360px]:px-2 dark:text-black"
        >
          全部播放
        </AsyncButton>
      </div>
      {!results.length ? (
        <Empty title={songs.length ? "没有找到匹配的歌曲" : "本地歌单里还没有歌曲"} />
      ) : (
        <>
          <MusicListHeader playlist />
          <VirtualPageList
            items={results}
            getScrollElement={getScrollElement}
            loading={false}
            rowHeight={mobile ? (compact ? 56 : 80) : compact ? 36 : 64}
            renderItem={(song, index) => {
              const { item } = song;
              const unavailable = unavailableReason(item, localAudioUrls);
              const file = isLocalSourceItem(item);
              const { title, subtitle, sources } = songInfo(song, terms);
              return (
                <MusicListItem
                  key={song.key}
                  index={index + 1}
                  title={title}
                  type={item.type === 2 ? "mv" : "audio"}
                  bvid={item.bvid}
                  cid={item.cid}
                  sid={!file && item.type === 12 ? Number(item.rid) : undefined}
                  itemId={file ? String(item.rid) : undefined}
                  source={file ? "local" : item.source}
                  upName={subtitle}
                  upMid={file || item.customArtist ? undefined : item.ownerMid}
                  duration={item.duration}
                  cover={item.cover}
                  invalid={Boolean(item.invalid)}
                  onPress={unavailable ? undefined : () => play(song)}
                  playCount={file ? undefined : item.playCount}
                  playlist={{ sources }}
                  menus={songMenus(song, Boolean(unavailable))}
                  onMenuAction={key => onAction(key, song)}
                />
              );
            }}
          />
        </>
      )}
    </div>
  );
}
