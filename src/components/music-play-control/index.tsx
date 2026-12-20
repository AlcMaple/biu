import React from "react";

import {
  RiPauseCircleFill,
  RiPauseFill,
  RiPlayCircleFill,
  RiPlayFill,
  RiSkipBackFill,
  RiSkipForwardFill,
} from "@remixicon/react";
import clsx from "classnames";

import IconButton from "@/components/icon-button";
import { usePlayList } from "@/store/play-list";

const MusicPlayControl = ({
  appearance = "default",
  preview,
}: {
  appearance?: "default" | "fancy";
  preview?: { playing: boolean; loading: boolean; toggle: () => void; stop: () => void };
}) => {
  const prev = usePlayList(state => state.prev);
  const next = usePlayList(state => state.next);
  const list = usePlayList(state => state.list);
  const togglePlay = usePlayList(state => state.togglePlay);
  const isPlaying = usePlayList(state => preview?.playing ?? state.isPlaying);

  const isEmptyPlayList = list.length === 0;
  const isSingle = list.length === 1;
  const fancy = appearance === "fancy";
  const PlayIcon = fancy ? RiPlayFill : RiPlayCircleFill;
  const PauseIcon = fancy ? RiPauseFill : RiPauseCircleFill;

  return (
    <div className={clsx("flex items-center justify-center", fancy ? "fancy-player-controls" : "space-x-6")}>
      <IconButton
        radius="md"
        onPress={() => {
          preview?.stop();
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
        onPress={preview?.toggle ?? togglePlay}
        className={fancy ? "fancy-player-control-play" : "size-12 min-w-12"}
        aria-label={isPlaying ? "暂停" : "播放"}
      >
        {isPlaying ? <PauseIcon size={fancy ? 28 : 48} /> : <PlayIcon size={fancy ? 28 : 48} />}
      </IconButton>
      <IconButton
        radius="md"
        onPress={() => {
          preview?.stop();
          next();
        }}
        isDisabled={isEmptyPlayList || isSingle}
        aria-label="下一首"
      >
        <RiSkipForwardFill size={22} />
      </IconButton>
    </div>
  );
};

export default MusicPlayControl;
