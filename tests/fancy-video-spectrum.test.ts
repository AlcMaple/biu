import { expect, it } from "vitest";

import { artworkPoseAt, artworkRoamDuration } from "@/components/fancy-full-screen-player/artwork-motion";
import { createVideoSpectrum } from "@/components/fancy-full-screen-player/video-spectrum";
import { fancyVideoFps, fancyVideoSampleRate } from "@shared/fancy-video";

it("renders reproducible wave shapes that respond to decoded audio and decay during silence", () => {
  const samples = new Float32Array(fancyVideoSampleRate * 3);
  for (let i = 0; i < fancyVideoSampleRate; i++) {
    samples[i] = 0.7 * Math.sin((2 * Math.PI * 330 * i) / fancyVideoSampleRate);
  }
  const sampleRun = () => {
    const spectrum = createVideoSpectrum(samples);
    return Array.from({ length: 3 * fancyVideoFps }, (_, i) => spectrum(i / fancyVideoFps));
  };
  const frames = sampleRun();
  const weak = frames.at(-1)!;
  const strong = frames[fancyVideoFps - 1];
  expect(strong.glowOpacity).toBeGreaterThan(weak.glowOpacity + 0.1);
  expect(strong.horizontal).not.toEqual(weak.horizontal);
  expect(strong.vertical).not.toEqual(weak.vertical);
  expect(sampleRun()).toEqual(frames);
});

it("reaches both artwork edges and returns to the same centered pose", () => {
  expect(artworkPoseAt(artworkRoamDuration / 4)).toEqual({ pan: 1, scale: 1 });
  expect(artworkPoseAt((artworkRoamDuration * 3) / 4)).toEqual({ pan: -1, scale: 1 });
  expect(artworkPoseAt(artworkRoamDuration)).toEqual(artworkPoseAt(0));
});
