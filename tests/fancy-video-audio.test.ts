import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { prepareFancyVideoAudio } from "../electron/ipc/fancy-video-audio";

const upstream = vi.hoisted(() => ({
  dash: vi.fn(),
  music: vi.fn(),
  stream: vi.fn(),
}));

vi.mock("../electron/ipc/api/dash-url", () => ({ getDashurl: upstream.dash }));
vi.mock("../electron/ipc/api/audio-stream-url", () => ({ getAudioWebStreamUrl: upstream.music }));
vi.mock("../electron/ipc/local-audio", () => ({ openVerifiedAudio: vi.fn(), resolveLocalAudioFile: vi.fn() }));
vi.mock("got", () => ({ default: { stream: upstream.stream }, HTTPError: class extends Error {} }));

const media = "https://upos-example.bilivideo.com/upgcxcode/demo/audio.m4s";
const readFavorites = vi.fn();
let folder: string;

beforeEach(async () => {
  vi.resetAllMocks();
  folder = await fs.mkdtemp(path.join(os.tmpdir(), "biu-video-source-"));
});

afterEach(async () => {
  await fs.rm(path.join(folder, "audio"), { force: true });
  await fs.rmdir(folder);
});

it("resolves the requested Bilibili part through the desktop API and downloads the normal media source once", async () => {
  upstream.dash.mockResolvedValue({
    code: 0,
    data: {
      dash: {
        audio: [
          {
            baseUrl: "https://upos-example.bilivideo.com/upgcxcode/demo/audio.m4s?os=mcdn",
            backupUrl: [media],
            bandwidth: 192000,
          },
        ],
      },
    },
  });
  upstream.stream.mockReturnValue(Readable.from([Buffer.from("fixture audio")]));
  const signal = new AbortController().signal;
  const destination = path.join(folder, "audio");
  await prepareFancyVideoAudio(
    { kind: "video", bvid: "BV1xm411z7T9", cid: "23", bandwidth: 192000 },
    destination,
    readFavorites,
    signal,
  );
  expect(upstream.dash).toHaveBeenCalledExactlyOnceWith({ bvid: "BV1xm411z7T9", cid: "23", fnval: 4048 }, signal);
  expect(upstream.stream).toHaveBeenCalledExactlyOnceWith(
    media,
    expect.objectContaining({
      followRedirect: false,
      retry: { limit: 0 },
    }),
  );
  expect(await fs.readFile(destination, "utf8")).toBe("fixture audio");
});

it("stops on a Bilibili rate limit before trying any media source", async () => {
  upstream.music.mockResolvedValue({ code: -412 });
  await expect(
    prepareFancyVideoAudio(
      { kind: "music", sid: 45 },
      path.join(folder, "audio"),
      readFavorites,
      new AbortController().signal,
    ),
  ).rejects.toThrow("限制了音频请求");
  expect(upstream.music).toHaveBeenCalledTimes(1);
  expect(upstream.stream).not.toHaveBeenCalled();
});
