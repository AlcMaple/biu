import { useLayoutEffect, useRef } from "react";

import { animate, type Transition } from "framer-motion";

import type { LyricLine } from "@/store/lyrics-state";

export const lyricTransition = { duration: 0.28, ease: [0.25, 0.75, 0.3, 1] } satisfies Transition;
export const lyricScrollTransition = { ...lyricTransition, duration: 0.32 };
export const fancyLyricTransition = { duration: 0.46, ease: [0.42, 0, 0.22, 1] } satisfies Transition;

export function areAdjacentLyricLines(lines: LyricLine[], from: number, to: number) {
  if (from < 0 || to < 0 || from === to) return false;
  const [earlier, later] = from < to ? [from, to] : [to, from];
  // 同一时间戳可能有多行原文或译文，播放时会一次越过这几行。
  const next = lines[earlier + 1];
  return next !== undefined && lines[later]?.time === next.time;
}

export function useFollowLyric(
  getViewport: () => HTMLElement | null | undefined,
  lines: LyricLine[],
  activeIndex: number,
  reduceMotion: boolean | null,
  { enabled = true, transition = lyricScrollTransition }: { enabled?: boolean; transition?: Transition } = {},
) {
  const previous = useRef({ lines, index: -1 });

  useLayoutEffect(() => {
    if (!enabled) return;
    const last = previous.current;
    previous.current = { lines, index: activeIndex };
    const viewport = getViewport();
    const row = viewport?.querySelector<HTMLElement>(`[data-lyric-index="${activeIndex}"]`);
    if (!viewport || !row) return;

    const centeredTop = () => {
      const offset = row.getBoundingClientRect().top - viewport.getBoundingClientRect().top - viewport.clientTop;
      const top = viewport.scrollTop + offset + (row.offsetHeight - viewport.clientHeight) / 2;
      return Math.min(Math.max(0, top), Math.max(0, viewport.scrollHeight - viewport.clientHeight));
    };
    let target = centeredTop();
    const adjacent = last.lines === lines && areAdjacentLyricLines(lines, last.index, activeIndex);
    const animation =
      !reduceMotion && adjacent && Math.abs(viewport.scrollTop - target) >= 1
        ? animate(viewport.scrollTop, target, {
            ...transition,
            onUpdate: top => {
              viewport.scrollTop = top;
            },
          })
        : null;
    if (!animation) viewport.scrollTop = target;

    const stop = () => animation?.stop();
    const resize =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => {
            const next = centeredTop();
            if (Math.abs(next - target) < 1) return;
            stop();
            target = next;
            viewport.scrollTop = target;
          });
    resize?.observe(viewport);
    resize?.observe(row);
    if (row.parentElement !== viewport && row.parentElement) resize?.observe(row.parentElement);
    viewport.addEventListener("wheel", stop, { passive: true });
    viewport.addEventListener("pointerdown", stop, { passive: true });

    return () => {
      stop();
      resize?.disconnect();
      viewport.removeEventListener("wheel", stop);
      viewport.removeEventListener("pointerdown", stop);
    };
  }, [getViewport, lines, activeIndex, reduceMotion, enabled, transition]);
}
