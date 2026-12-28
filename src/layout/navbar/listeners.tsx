import React, { memo, useEffect, useRef, useState } from "react";

import { RiHeadphoneLine } from "@remixicon/react";

import { observeListeners } from "@/platform/web-listeners";
import { audio } from "@/store/play-list";

export default memo(function Listeners() {
  const ref = useRef<HTMLSpanElement>(null);
  const [count, setCount] = useState<number | null>(null);
  useEffect(() => {
    let last: number | null = null;
    let dispose: (() => void) | undefined;
    const start = () => {
      if (!ref.current) return;
      try {
        dispose = observeListeners(audio, ref.current, value => {
          if (value === last) return;
          last = value;
          setCount(value);
        });
      } catch {
        // 缺少浏览器能力时仅保留占位。
      }
    };
    const idle = typeof window.requestIdleCallback === "function";
    const id = idle ? window.requestIdleCallback(start) : window.setTimeout(start, 1000);
    return () => {
      if (idle) window.cancelIdleCallback(id);
      else clearTimeout(id);
      dispose?.();
    };
  }, []);
  return (
    <span
      ref={ref}
      role="img"
      aria-label={count === null ? "在听人数暂不可用" : `${count} 人在听`}
      className="text-default-500 inline-flex w-[calc(5ch+22px)] shrink-0 items-center justify-end gap-1.5 text-[13px] whitespace-nowrap tabular-nums min-[1051px]:w-[calc(5ch+3em+26px)]"
    >
      <RiHeadphoneLine size={16} className="text-primary shrink-0" aria-hidden="true" />
      <span className="inline-flex items-baseline gap-1">
        <span className="text-foreground font-semibold">{count ?? "—"}</span>
        <span className="hidden min-[1051px]:inline">{count === null ? "" : "人在听"}</span>
      </span>
    </span>
  );
});
