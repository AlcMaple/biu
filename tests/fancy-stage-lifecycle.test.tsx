import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

const audio = vi.hoisted(() => ({ currentTime: 0, paused: false, seeking: false, muted: false, volume: 1 }));
const readFrequency = vi.hoisted(() => vi.fn((bins: Float32Array) => bins.fill(-26)));
const readWaveform = vi.hoisted(() =>
  vi.fn((samples: Float32Array) => samples.forEach((_, i) => (samples[i] = 0.5 * Math.sin(i / 8)))),
);
const getAnalyser = vi.hoisted(() => vi.fn());
vi.mock("@/common/utils/audio-graph", () => ({ getAnalyser, resumeAudioGraph: vi.fn() }));
vi.mock("@/store/play-list", () => ({ audio }));

import PlayerSpectrum from "@/components/fancy-full-screen-player/cinematic-stage";

let root: Root;
let host: HTMLDivElement;
let frames: Map<number, FrameRequestCallback>;
let media: {
  matches: boolean;
  addEventListener: ReturnType<typeof vi.fn>;
  removeEventListener: ReturnType<typeof vi.fn>;
};
let mediaChange: () => void;
let id: number;

const tick = async (time: number) => {
  audio.currentTime = time / 1000;
  const callbacks = [...frames.values()];
  frames.clear();
  await act(async () => callbacks.forEach(callback => callback(time)));
};

const paths = () =>
  [".fancy-player-spectrum-contour", ".fancy-player-spectrum-line"].map(query =>
    host.querySelector(query)?.getAttribute("d"),
  );

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.assign(audio, { currentTime: 0, paused: false, seeking: false, muted: false, volume: 1 });
  id = 0;
  frames = new Map();
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.set(++id, callback);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (frame: number) => frames.delete(frame));
  media = {
    matches: false,
    addEventListener: vi.fn((_event, callback) => {
      mediaChange = callback;
    }),
    removeEventListener: vi.fn(),
  };
  vi.stubGlobal("matchMedia", () => media);
  getAnalyser.mockReturnValue({
    context: { sampleRate: 48000 },
    frequencyBinCount: 256,
    fftSize: 512,
    getFloatFrequencyData: readFrequency,
    getFloatTimeDomainData: readWaveform,
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("draws both spectra with a single animation loop and freezes them while paused", async () => {
  await act(async () => root.render(<PlayerSpectrum running />));
  const initial = paths();
  await tick(100);
  await tick(120);
  expect(paths()[0]).not.toBe(initial[0]);
  expect(paths()[1]).not.toBe(initial[1]);
  expect(frames.size).toBe(1);
  expect(getAnalyser).toHaveBeenCalledTimes(1);

  const paused = paths();
  await act(async () => root.render(<PlayerSpectrum running={false} />));
  readFrequency.mockClear();
  await tick(400);
  expect(readFrequency).not.toHaveBeenCalled();
  expect(frames.size).toBe(0);
  expect(paths()).toEqual(paused);

  await act(async () => root.render(<PlayerSpectrum running />));
  await tick(500);
  expect(paths()).toEqual(paused);
  await tick(520);
  expect(paths()).not.toEqual(paused);

  await act(async () => root.render(null));
  expect(frames.size).toBe(0);
  expect(media.removeEventListener).toHaveBeenCalled();
});

it("avoids stale waveform samples after seeking", async () => {
  await act(async () => root.render(<PlayerSpectrum running />));
  await tick(100);
  await tick(120);
  const before = paths();
  audio.seeking = true;
  await tick(10000);
  audio.seeking = false;
  await tick(10020);
  expect(paths()).toEqual(before);
  await tick(10040);
  expect(paths()).not.toEqual(before);
});

it("uses flat paths for reduced motion and only reads data after motion is enabled", async () => {
  media.matches = true;
  await act(async () => root.render(<PlayerSpectrum running />));
  const rest = paths();
  await tick(100);
  expect(getAnalyser).not.toHaveBeenCalled();
  expect(frames.size).toBe(0);
  media.matches = false;
  await act(async () => mediaChange());
  await tick(140);
  await tick(160);
  expect(getAnalyser).toHaveBeenCalledTimes(1);
  expect(paths()).not.toEqual(rest);
  expect(frames.size).toBe(1);
});
