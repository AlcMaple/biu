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
        {timing.words.map((word, i) => (
          <span key={i} className="relative inline-block max-w-full">
            <span className={clsx(baseClassName, state !== "past" && "opacity-75")}>{word.text}</span>
            {active && (
              <span
                ref={node => {
                  fills.current[i] = node;
                }}
                className="karaoke-fill pointer-events-none absolute inset-0 select-none"
                style={{ clipPath: "inset(0 100% 0 0)" }}
              >
                {word.text}
              </span>
            )}
          </span>
        ))}
      </span>
      <span className="sr-only select-none">{line.text}</span>
    </>
  );
});

export default TimedLyricText;
