import { useLayoutEffect, useRef, useState } from "react";

import { wrapFancyLyric } from "./fancy-lyrics";

type Track = "main" | "translation" | "romanization";

export default function FancyLyricLine({ text, scale, track }: { text: string; scale: number; track: Track }) {
  const line = useRef<HTMLParagraphElement>(null);
  const [layout, setLayout] = useState<{ text: string; wrapped: string }>();
  useLayoutEffect(() => {
    const element = line.current;
    if (!element || typeof CanvasRenderingContext2D === "undefined") return;
    const context = element.ownerDocument.createElement("canvas").getContext("2d");
    if (!context) return;
    const fit = () => {
      const width = element.clientWidth;
      if (!width) return;
      const style = getComputedStyle(element);
      context.font = [style.fontStyle, style.fontWeight, style.fontSize, style.fontFamily].join(" ");
      context.letterSpacing = style.letterSpacing === "normal" ? "0px" : style.letterSpacing;
      const wrapped = wrapFancyLyric(text, Math.max(1, width - 2), row => context.measureText(row).width).join("\n");
      setLayout(previous => (previous?.text === text && previous.wrapped === wrapped ? previous : { text, wrapped }));
    };
    fit();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(fit);
    observer?.observe(element);
    element.ownerDocument.fonts?.addEventListener("loadingdone", fit);
    return () => {
      observer?.disconnect();
      element.ownerDocument.fonts?.removeEventListener("loadingdone", fit);
    };
  }, [text, scale, track]);
  return (
    <p className={"fancy-player-lyric-" + track} ref={line}>
      {layout?.text === text ? layout.wrapped : text}
    </p>
  );
}
