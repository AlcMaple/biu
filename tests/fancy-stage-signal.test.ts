import { expect, it } from "vitest";

import { createSpectrumSignal } from "@/components/fancy-full-screen-player/stage-signal";

function spread(path: string, axis: number) {
  const values = [...path.matchAll(/(-?\d+\.\d+|-?\d+) (-?\d+\.\d+|-?\d+)/g)].map(match => Number(match[axis]));
  return Math.max(...values) - Math.min(...values);
}

function sample(amplitude: number, decibels: number) {
  const signal = createSpectrumSignal();
  const bins = new Float32Array(256).fill(decibels);
  const waveform = Float32Array.from({ length: 512 }, (_, i) => amplitude * Math.sin(i / 8));
  for (let i = 1; i < 40; i++) signal.update(bins, waveform, 117, 0.02, i * 0.02);
  return signal.paths();
}

it("responds to real signal strength while silence falls back to a line", () => {
  const quiet = sample(0.065, -46);
  const loud = sample(0.65, -29);
  const silent = sample(0, -Infinity);
  expect(spread(silent.horizontal, 2)).toBe(0);
  expect(spread(silent.vertical, 1)).toBe(0);
  expect(spread(loud.horizontal, 2)).toBeGreaterThan(spread(quiet.horizontal, 2) * 2);
  expect(spread(loud.vertical, 1)).toBeGreaterThan(spread(quiet.vertical, 1) * 2);
});

it("does not change geometry on a frame without elapsed playback", () => {
  const signal = createSpectrumSignal();
  const baseline = signal.paths();
  signal.update(new Float32Array(256).fill(-15), new Float32Array(512).fill(0.7), 117, 0, 0);
  expect(signal.paths()).toEqual(baseline);
});
