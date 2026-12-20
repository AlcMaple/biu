import { Card, Slider } from "@heroui/react";
import {
  RiCloseLine,
  RiMusic2Line,
  RiPauseCircleFill,
  RiPlayCircleFill,
  RiSkipBackFill,
  RiSkipForwardFill,
} from "@remixicon/react";

import IconButton from "@/components/icon-button";
import Image from "@/components/image";
import MusicPlayMode from "@/components/music-play-mode";
import OpenPlaylistDrawerButton from "@/components/open-playlist-drawer-button";
import SleepTimerButton from "@/components/sleep-timer";
import { useModalStore } from "@/store/modal";
import { usePlayList } from "@/store/play-list";
import { usePlayProgress } from "@/store/play-progress";
import { useReplacementPreview } from "@/store/replacement-preview";

import { useBarTrack } from "./use-bar-track";

const MobilePlayBar = () => {
  const list = usePlayList(s => s.list);
  const preview = useReplacementPreview(s => s.active);
  const togglePlay = usePlayList(s => preview?.toggle ?? s.togglePlay);
  const next = usePlayList(s => s.next);
  const prev = usePlayList(s => s.prev);
  const isPlaying = usePlayList(s => preview?.playing ?? s.isPlaying);
  const duration = usePlayList(s => preview?.duration ?? s.duration);
  const seek = usePlayList(s => preview?.seek ?? s.seek);
  const currentTime = usePlayProgress(s => preview?.position ?? s.currentTime);
  const openFullScreen = useModalStore(s => s.openFullScreenPlayer);

  const { playItem, stop } = useBarTrack();
  const isEmptyPlayList = list.length === 0;
  const isSingle = list.length === 1;

  // 底部安全区留白放在卡片内：放在外层的话卡片底边和阴影会在屏幕底上方画出一条线，看着和浏览器工具栏断开
  return (
    <Card
      radius="none"
      shadow="sm"
      className="bg-background flex h-full flex-col gap-1 px-2 pt-1 pb-[var(--safe-bottom)]"
    >
      <Slider
        aria-label="播放进度"
        hideThumb
        minValue={0}
        maxValue={duration || 0}
        value={currentTime}
        onChange={v => seek(v as number)}
        isDisabled={preview ? preview.loading : isEmptyPlayList}
        size="sm"
        className="px-1"
        classNames={{
          track: "h-[2px]",
        }}
      />
      <div className="flex min-h-0 flex-1 items-center gap-2">
        <div
          className="flex min-w-0 flex-1 items-center gap-2"
          onClick={() => {
            if (playItem && !stop) openFullScreen();
          }}
        >
          <div className="relative shrink-0">
            <Image
              src={playItem?.pageCover || playItem?.cover}
              width={44}
              height={44}
              radius="md"
              emptyPlaceholder={<RiMusic2Line />}
              params="672w_378h_1c.avif"
            />
            {stop && (
              <IconButton
                aria-label="结束试听"
                className="absolute inset-0 z-10 size-11 bg-black/40 text-white"
                onPress={stop}
              >
                <RiCloseLine size={18} />
              </IconButton>
            )}
          </div>
          <div className="flex min-w-0 flex-1 flex-col">
            <span className="truncate text-sm">{playItem?.pageTitle || playItem?.title || "未在播放"}</span>
            <span className="text-foreground-500 truncate text-xs">
              {playItem?.source === "local" ? "本地音乐" : playItem?.ownerName || ""}
            </span>
          </div>
        </div>
        {/* 顺序：上一首 / 播放 / 下一首 / 定时关闭 / 播放顺序 / 播放列表 */}
        <div className="flex flex-none items-center">
          <IconButton
            radius="md"
            onPress={() => {
              stop?.();
              prev();
            }}
            isDisabled={isEmptyPlayList || isSingle}
            aria-label="上一首"
          >
            <RiSkipBackFill size={22} />
          </IconButton>
          <IconButton
            isDisabled={preview ? preview.loading : isEmptyPlayList}
            radius="full"
            onPress={togglePlay}
            className="size-11 min-w-11"
            aria-label={isPlaying ? "暂停" : "播放"}
          >
            {isPlaying ? <RiPauseCircleFill size={40} /> : <RiPlayCircleFill size={40} />}
          </IconButton>
          <IconButton
            radius="md"
            onPress={() => {
              stop?.();
              next();
            }}
            isDisabled={isEmptyPlayList || isSingle}
            aria-label="下一首"
          >
            <RiSkipForwardFill size={22} />
          </IconButton>
          <SleepTimerButton />
          <MusicPlayMode />
          <OpenPlaylistDrawerButton />
        </div>
      </div>
    </Card>
  );
};

export default MobilePlayBar;
