import { useEffect, useId, useRef, useState } from "react";

import { getAnalyser, resumeAudioGraph } from "@/common/utils/audio-graph";
import { readPlaybackMs } from "@/components/lyrics/playback-clock";
import { audio } from "@/store/play-list";

import { createSpectrumSignal, horizontalRest, verticalRest } from "./stage-signal";

export default function PlayerSpectrum({ running, color }: { running: boolean; color?: string }) {
  const [signal] = useState(createSpectrumSignal);
  const inkId = useId();
  const washId = useId();
  const horizontalRef = useRef<SVGPathElement>(null);
  const fillRef = useRef<SVGPathElement>(null);
  const verticalRef = useRef<SVGPathElement>(null);
  const shadowRef = useRef<SVGPathElement>(null);
  const glowRef = useRef<SVGPathElement>(null);
  const echoRef = useRef<SVGPathElement>(null);
  const customInk = color === "currentColor" ? undefined : color;
  const ink = customInk ?? "var(--fancy-spectrum, #fff0de)";
  const highlight = customInk ?? "var(--fancy-text, #fff9ee)";
  const softInk = customInk ?? "var(--fancy-focus, #ffd4ba)";

  useEffect(() => {
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let frame = 0;

    const draw = () => {
      const { horizontal, vertical, echo, glowOpacity } = signal.paths();
      horizontalRef.current?.setAttribute("d", horizontal);
      fillRef.current?.setAttribute("d", horizontal);
      verticalRef.current?.setAttribute("d", vertical);
      shadowRef.current?.setAttribute("d", vertical);
      glowRef.current?.setAttribute("d", vertical);
      glowRef.current?.setAttribute("opacity", String(glowOpacity));
      echoRef.current?.setAttribute("d", echo);
    };

    const restart = () => {
      cancelAnimationFrame(frame);
      if (reducedMotion.matches) {
        signal.reset();
        draw();
        return;
      }
      if (!running) return;
      const analyser = getAnalyser();
      if (!analyser) return;
      resumeAudioGraph();

      const frequencies = new Float32Array(analyser.frequencyBinCount);
      const waveform = new Float32Array(analyser.fftSize);
      const maxBin = Math.min(
        frequencies.length - 2,
        Math.round((11_000 * waveform.length) / analyser.context.sampleRate),
      );
      let previousMs: number | undefined;
      let resumedFor = 0;

      const tick = () => {
        frame = requestAnimationFrame(tick);
        if (audio.paused || audio.seeking) {
          previousMs = undefined;
          resumedFor = 0;
          return;
        }
        const ms = readPlaybackMs();
        const delta = previousMs === undefined ? 0 : (ms - previousMs) / 1000;
        previousMs = ms;
        // 续播或跳转后的第一帧只对齐播放时钟，避免轮廓突然跳到另一个形状。
        if (delta <= 0 || delta > 0.2) {
          if (delta < 0 || delta > 0.2) resumedFor = 0;
          return;
        }
        if (audio.muted || audio.volume === 0) {
          frequencies.fill(-Infinity);
          waveform.fill(0);
        } else {
          analyser.getFloatFrequencyData(frequencies);
          analyser.getFloatTimeDomainData(waveform);
        }
        resumedFor += delta;
        signal.update(frequencies, waveform, maxBin, delta, resumedFor);
        draw();
      };
      frame = requestAnimationFrame(tick);
    };

    reducedMotion.addEventListener("change", restart);
    restart();
    return () => {
      cancelAnimationFrame(frame);
      reducedMotion.removeEventListener("change", restart);
    };
  }, [running, signal]);

  return (
    <>
      <svg
        className="fancy-player-spectrum-horizontal"
        viewBox="0 0 600 52"
        preserveAspectRatio="none"
        aria-hidden="true"
      >
        <defs>
          <linearGradient id={inkId} gradientUnits="userSpaceOnUse" x1="0" x2="600" y1="0" y2="0">
            <stop stopColor={ink} stopOpacity={0} />
            <stop offset="8%" stopColor={highlight} />
            <stop offset="60%" stopColor={ink} />
            <stop offset="92%" stopColor={softInk} />
            <stop offset="100%" stopColor={softInk} stopOpacity={0} />
          </linearGradient>
          <linearGradient id={washId} gradientUnits="userSpaceOnUse" x1="0" y1="7" x2="0" y2="41">
            <stop stopColor={softInk} stopOpacity={0.66} />
            <stop offset="65%" stopColor={softInk} stopOpacity={0.32} />
            <stop offset="100%" stopColor={softInk} stopOpacity={0} />
          </linearGradient>
        </defs>
        <path ref={fillRef} d={horizontalRest} fill={`url(#${washId})`} />
        <path
          ref={horizontalRef}
          className="fancy-player-spectrum-contour"
          d={horizontalRest}
          fill="none"
          stroke={`url(#${inkId})`}
          strokeWidth={2.8}
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
      </svg>
      <svg className="fancy-player-spectrum-vertical" viewBox="0 0 40 210" fill="none" aria-hidden="true">
        <g strokeLinecap="round" strokeLinejoin="round">
          <path
            ref={shadowRef}
            d={verticalRest}
            stroke="var(--fancy-surface, #32151e)"
            strokeWidth={7.6}
            opacity={0.78}
            vectorEffect="non-scaling-stroke"
          />
          <path
            ref={glowRef}
            className="fancy-player-spectrum-glow"
            d={verticalRest}
            stroke={ink}
            strokeWidth={8}
            opacity={0.34}
            vectorEffect="non-scaling-stroke"
          />
          <path
            ref={echoRef}
            d={verticalRest}
            stroke={ink}
            strokeWidth={1.7}
            opacity={0.85}
            strokeDasharray=".7 9.3"
            vectorEffect="non-scaling-stroke"
          />
          <path
            ref={verticalRef}
            className="fancy-player-spectrum-line"
            d={verticalRest}
            stroke={highlight}
            strokeWidth={3.8}
            vectorEffect="non-scaling-stroke"
          />
        </g>
      </svg>
    </>
  );
}
