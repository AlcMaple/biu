import { useCallback, useEffect, useMemo, useState } from "react";

import clsx from "classnames";
import { motion, useReducedMotion } from "framer-motion";

import { alignmentToLines } from "@/components/lyrics/alignment";
import { lyricTransition, useFollowLyric } from "@/components/lyrics/lyric-motion";
import { subscribePlaybackClock, useActiveLyricIndex } from "@/components/lyrics/playback-clock";
import TimedLyricText from "@/components/lyrics/timed-lyric-text";
import { usePlayList } from "@/store/play-list";

import ScrollContainer from "../scroll-container";

const fmt = (sec: number) => `${Math.floor(sec / 60)}:${(sec % 60).toFixed(1).padStart(4, "0")}`;

interface Props {
  alignment: Pick<LyricsAlignment, "bvid" | "cid" | "lines">;
  /** 报错人选的那一段（从 1 数，含两端）：高亮并滚到它 */
  range?: { from: number; to: number };
  className?: string;
}

// 只有当前播放的正是这首投稿时才跟随播放点亮，否则时间轴对不上，点亮反而误导
const AlignmentPreview = ({ alignment, range, className }: Props) => {
  const playItem = usePlayList(s => s.list.find(i => i.id === s.playId));
  const isCurrent = playItem?.bvid === alignment.bvid && String(playItem?.cid) === String(alignment.cid);
  const lines = useMemo(() => alignmentToLines(alignment.lines), [alignment.lines]);
  const tracked = useMemo(() => (isCurrent ? lines : []), [isCurrent, lines]);
  const activeIndex = useActiveLyricIndex(tracked, 0);
  const [viewport, setViewport] = useState<HTMLElement>();
  const reduceMotion = useReducedMotion();
  const getViewport = useCallback(() => viewport, [viewport]);
  // 审核员往下找「通过 / 打回」时，自动跟随只滚歌词列表。
  useFollowLyric(getViewport, tracked, activeIndex, reduceMotion, { enabled: isCurrent });
  const inRange = (index: number) => Boolean(range && index + 1 >= range.from && index + 1 <= range.to);

  useEffect(() => {
    if (!range) return;
    const el = viewport?.querySelector<HTMLElement>(`[data-lyric-index="${range.from - 1}"]`);
    if (!el || !viewport) return;
    viewport.scrollTo({
      top: viewport.scrollTop + el.getBoundingClientRect().top - viewport.getBoundingClientRect().top - 8,
    });
  }, [range, viewport]);

  return (
    <div className={className}>
      <div className="text-foreground/60 mb-2 text-xs">
        {isCurrent ? "跟着当前播放逐字填色，点某一行可以跳过去听" : "现在播放的不是这首，先播放它才能边听边对照"}
      </div>
      <ScrollContainer
        className="max-h-[360px] pr-2"
        events={{ initialized: instance => setViewport(instance.elements().viewport) }}
      >
        {lines.map((line, index) => (
          <div
            key={`${line.time}-${index}`}
            data-lyric-index={index}
            aria-current={isCurrent && index === activeIndex ? "true" : undefined}
            role={isCurrent ? "button" : undefined}
            tabIndex={isCurrent ? 0 : undefined}
            onClick={isCurrent ? () => usePlayList.getState().seek(line.time / 1000) : undefined}
            className={clsx(
              "relative isolate flex gap-3 rounded-md px-2 py-1 text-sm leading-relaxed",
              isCurrent && "cursor-pointer",
              "text-foreground",
              inRange(index) && "ring-warning/60 bg-warning/10 ring-1",
            )}
          >
            <motion.span
              aria-hidden
              className="bg-primary/10 pointer-events-none absolute inset-0 -z-10 rounded-md"
              initial={false}
              animate={{ opacity: isCurrent && index === activeIndex ? 1 : 0 }}
              transition={reduceMotion ? { duration: 0 } : lyricTransition}
            />
            <span className="text-foreground/40 w-12 shrink-0 font-mono text-xs leading-6 tabular-nums">
              {fmt(line.time / 1000)}
            </span>
            <motion.span
              className="min-w-0 [overflow-wrap:anywhere] whitespace-pre-wrap"
              initial={false}
              animate={{ opacity: isCurrent && index === activeIndex ? 1 : 0.75 }}
              transition={reduceMotion ? { duration: 0 } : lyricTransition}
            >
              <TimedLyricText
                line={line}
                nextTime={lines[index + 1]?.time}
                state={isCurrent && index === activeIndex ? "active" : "past"}
                subscribe={subscribePlaybackClock}
              />
              {/* 译文 / 罗马音一起列出来：报错常常就是它们和原文错了位 */}
              {alignment.lines[index]?.romanization ? (
                <span className="text-foreground/50 block text-xs">{alignment.lines[index].romanization}</span>
              ) : null}
              {alignment.lines[index]?.translation ? (
                <span className="text-foreground/50 block text-xs">{alignment.lines[index].translation}</span>
              ) : null}
            </motion.span>
            {alignment.lines[index]?.repaired ? (
              <span className="text-warning shrink-0 text-xs leading-6">二次校准过</span>
            ) : null}
          </div>
        ))}
      </ScrollContainer>
    </div>
  );
};

export default AlignmentPreview;
