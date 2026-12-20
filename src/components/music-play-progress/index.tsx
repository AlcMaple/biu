import { memo, useState } from "react";

import { Slider } from "@heroui/react";
import { twMerge } from "tailwind-merge";

import { formatDuration } from "@/common/utils/time";
import { isWeb } from "@/platform";
import { usePlayList } from "@/store/play-list";
import { usePlayProgress } from "@/store/play-progress";

interface Props {
  preview?: { position: number; duration: number; seek: (time: number) => void };
  isDisabled?: boolean;
  className?: string;
  trackClassName?: string;
}

const MusicPlayProgress = memo(({ isDisabled, className, trackClassName, preview }: Props) => {
  const [hovered, setHovered] = useState(false);
  const currentTime = usePlayProgress(s => preview?.position ?? s.currentTime);
  const duration = usePlayList(s => preview?.duration ?? s.duration);
  const seek = usePlayList(s => preview?.seek ?? s.seek);

  const showThumb = !isDisabled && (isWeb || hovered);

  return (
    <div className={twMerge("flex w-3/4 items-center space-x-2", className)}>
      <div className="flex justify-center text-sm whitespace-nowrap opacity-70">
        {preview || currentTime ? formatDuration(currentTime) : "-:--"}
      </div>
      <Slider
        aria-label="播放进度"
        hideThumb={!showThumb}
        minValue={0}
        maxValue={duration}
        value={currentTime}
        onChange={v => seek(v as number)}
        isDisabled={isDisabled}
        size="sm"
        color={showThumb ? "primary" : "foreground"}
        onMouseEnter={isWeb ? undefined : () => setHovered(true)}
        onMouseLeave={isWeb ? undefined : () => setHovered(false)}
        className="flex-1"
        classNames={{
          track: twMerge("h-[4px] cursor-pointer", trackClassName),
          thumb: "w-4 h-4 bg-primary after:hidden",
        }}
      />
      <span className="flex justify-center text-sm whitespace-nowrap opacity-70">
        {duration ? formatDuration(duration) : "-:--"}
      </span>
    </div>
  );
});

export default MusicPlayProgress;
