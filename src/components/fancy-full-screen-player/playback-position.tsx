import { type CSSProperties, memo } from "react";

import { formatDuration } from "@/common/utils/time";
import { usePlayList } from "@/store/play-list";
import { usePlayProgress } from "@/store/play-progress";

const useElapsedSeconds = (duration: number | undefined) =>
  usePlayProgress(s => Math.floor(Math.min(duration ?? Infinity, Math.max(0, s.currentTime || 0))));

export const FancyPlaybackTime = memo(({ duration }: { duration?: number }) => {
  const elapsed = formatDuration(useElapsedSeconds(duration));
  const total = duration === undefined ? "–:––" : formatDuration(Math.floor(duration));
  const widestTime = total.length < elapsed.length ? elapsed : total;
  const digits = widestTime.replaceAll(":", "").length;
  const colonWidth = (widestTime.length - digits) * 0.27;
  return (
    <div
      className="fancy-player-time"
      style={{ "--fancy-time-width": `calc(${digits}ch + ${colonWidth}em)` } as CSSProperties}
    >
      <span className="fancy-player-time-current">{elapsed}</span>
      <span className="fancy-player-time-divider">/</span>
      <span className="fancy-player-time-total">{total}</span>
    </div>
  );
});

export const FancyPlaybackSeek = memo(({ duration, showSpectrum }: { duration?: number; showSpectrum: boolean }) => {
  const elapsed = useElapsedSeconds(duration);
  const seek = usePlayList(s => s.seek);
  return (
    <div className="fancy-player-seek window-no-drag" data-spectrum={showSpectrum}>
      <input
        type="range"
        aria-label="播放进度"
        aria-valuetext={formatDuration(elapsed)}
        min={0}
        max={duration ?? 1}
        step={1}
        value={duration === undefined ? 0 : elapsed}
        disabled={duration === undefined}
        onChange={event => seek(event.currentTarget.valueAsNumber)}
      />
    </div>
  );
});
