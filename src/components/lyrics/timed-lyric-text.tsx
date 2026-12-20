import { memo, useLayoutEffect, useMemo, useRef } from "react";

import clsx from "classnames";

import type { LyricLine } from "@/store/lyrics-state";

import { karaokeTiming, wordProgress } from "./karaoke";

interface Props {
  line: LyricLine;
  nextTime?: number;
  state: "active" | "past" | "upcoming";
  subscribe: (onTick: (ms: number) => void) => () => void;
  baseClassName?: string;
}

const TimedLyricText = memo(({ line, nextTime, state, subscribe, baseClassName }: Props) => {
  const active = state === "active";
  const timing = useMemo(() => karaokeTiming(line, nextTime), [line, nextTime]);
  const wordGroups = useMemo(() => {
    const groups: number[][] = [];
    timing.words.forEach((word, index) => {
      const previous = groups.at(-1);
      if (previous && word.continuesWord) previous.push(index);
      else groups.push([index]);
    });
    return groups;
  }, [timing.words]);
  const fills = useRef<(HTMLSpanElement | null)[]>([]);

  useLayoutEffect(() => {
    if (!active || !timing.words.length) return;
    return subscribe(ms => {
      wordProgress(timing, ms).forEach((progress, i) => {
        const fill = fills.current[i];
        const clip = `inset(0 ${((1 - progress) * 100).toFixed(2)}% 0 0)`;
        if (fill && fill.style.clipPath !== clip) fill.style.clipPath = clip;
      });
    });
  }, [active, timing, subscribe]);

  if (!timing.words.length) return <span className={baseClassName}>{line.text}</span>;

  // 词块始终参与同一套排版，换行时只增减覆盖层，避免长句和下方的译文被挤动。
  return (
    <>
      <span aria-hidden="true">
        {wordGroups.map(group => {
          const parts = group.map(i => {
            const { text } = timing.words[i];
            return (
              <span key={i} className="relative inline-block max-w-full">
                <span className={clsx(baseClassName, state !== "past" && "opacity-75")}>{text}</span>
                {active && (
                  <span
                    ref={node => {
                      fills.current[i] = node;
                    }}
                    className="karaoke-fill pointer-events-none absolute inset-0 select-none"
                    style={{ clipPath: "inset(0 100% 0 0)" }}
                  >
                    {text}
                  </span>
                )}
              </span>
            );
          });
          // 分段只影响点亮时机，同一个英文单词不能在音节之间换行。
          return parts.length === 1 ? (
            parts[0]
          ) : (
            <span key={group[0]} className="inline-block whitespace-pre">
              {parts}
            </span>
          );
        })}
      </span>
      <span className="sr-only select-none">{line.text}</span>
    </>
  );
});

export default TimedLyricText;
