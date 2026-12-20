import React from "react";

import MusicPlayControl from "@/components/music-play-control";
import MusicPlayProgress from "@/components/music-play-progress";
import { usePlayList } from "@/store/play-list";
import { useReplacementPreview } from "@/store/replacement-preview";

const Control = () => {
  const preview = useReplacementPreview(s => s.active);
  const list = usePlayList(state => state.list);
  const isEmptyPlayList = list.length === 0;

  return (
    <div className="flex h-full flex-col items-center justify-center space-y-0.5 overflow-hidden px-6">
      <MusicPlayControl preview={preview} />
      <MusicPlayProgress preview={preview} isDisabled={preview ? preview.loading : isEmptyPlayList} />
    </div>
  );
};

export default Control;
