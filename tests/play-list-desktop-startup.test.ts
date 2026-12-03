import { afterEach, beforeEach, expect, test, vi } from "vitest";

const requests = vi.hoisted(() => ({ dash: vi.fn(), checkVideo: vi.fn() }));
vi.mock("@/common/utils/audio", async importOriginal => ({
  ...(await importOriginal<typeof import("@/common/utils/audio")>()),
  getDashUrl: requests.dash,
}));
vi.mock("@/service/web-interface-view", () => ({ getWebInterfaceView: requests.checkVideo }));
vi.mock("@/platform", async importOriginal => ({
  ...(await importOriginal<typeof import("@/platform")>()),
  isElectron: true,
  isWeb: false,
}));

beforeEach(() => {
  localStorage.clear();
  vi.resetModules();
  vi.resetAllMocks();
});

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

const time = 212.5;
const id = "saved-track";
const deadline = () => Math.floor(Date.now() / 1000) + 3600;
const savedTrack = (extra: object) => {
  localStorage.setItem(
    "play-list-store",
    JSON.stringify({
      state: {
        playId: id,
        duration: 250,
        list: [{ id, type: "mv", title: "测试歌曲", duration: 250, cover: "https://cover.test/track.png", ...extra }],
      },
      version: 2,
    }),
  );
  localStorage.setItem("play-current-time", String(time));
};

test.each(["local", "online"] as const)("preloads %s audio at the saved position and keeps it paused", async source => {
  const audioUrl =
    source === "local" ? "file:///C:/music/test-song.mp3" : "https://video.test/a.m4a?deadline=" + deadline();
  savedTrack({ source, audioUrl });
  const { usePlayList } = await import("@/store/play-list");
  const { usePlayProgress } = await import("@/store/play-progress");
  const store = usePlayList.getState();
  const audio = store.getAudio();
  const play = vi.spyOn(audio, "play");

  await store.init();
  audio.dispatchEvent(new Event("loadedmetadata"));
  expect(usePlayList.getState()).toMatchObject({ playId: id, duration: 250, isPlaying: false });
  expect(usePlayProgress.getState().currentTime).toBe(time);
  expect(audio.paused).toBe(true);
  expect(audio.getAttribute("src")).toBe(audioUrl);
  expect(audio.currentTime).toBe(time);
  expect(play).not.toHaveBeenCalled();

  const load = vi.spyOn(audio, "load");
  await store.togglePlay();
  expect(play).toHaveBeenCalledTimes(1);
  expect(load).not.toHaveBeenCalled();
  expect(audio.src).toBe(audioUrl);
  expect(audio.currentTime).toBe(time);
});

test("a failed preload stays paused at the saved position without probing or switching sources", async () => {
  const audioUrl = "https://video.test/broken.m4a?deadline=" + deadline();
  savedTrack({
    source: "online",
    audioUrl,
    audioUrlCandidates: ["https://video.test/backup.m4a?deadline=" + deadline()],
  });
  const { usePlayList } = await import("@/store/play-list");
  const { usePlayProgress } = await import("@/store/play-progress");
  const store = usePlayList.getState();
  const audio = store.getAudio();
  const play = vi.spyOn(audio, "play");
  const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 410 }));

  await store.init();
  Object.defineProperty(audio, "error", {
    value: { code: MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED },
    configurable: true,
  });
  audio.onerror?.(new Event("error"));
  await Promise.resolve();
  expect(fetch).not.toHaveBeenCalled();
  expect(play).not.toHaveBeenCalled();
  expect(audio.src).toBe(audioUrl);
  expect(usePlayList.getState()).toMatchObject({ playId: id, isPlaying: false });
  expect(usePlayProgress.getState().currentTime).toBe(time);
});

test("pressing Play during preload uses the same source lookup and starts once", async () => {
  savedTrack({ source: "online", bvid: "BV1Q5411c7D6", cid: "101" });
  const pending = Promise.withResolvers<{ isLossless: boolean; audioUrl: string }>();
  requests.dash.mockReturnValueOnce(pending.promise);
  const { usePlayList } = await import("@/store/play-list");
  const store = usePlayList.getState();
  const audio = store.getAudio();
  const play = vi.spyOn(audio, "play");

  const initialized = store.init();
  const clicked = store.togglePlay();
  expect(requests.dash).toHaveBeenCalledTimes(1);
  expect(play).not.toHaveBeenCalled();
  pending.resolve({ isLossless: false, audioUrl: "https://video.test/a.m4a?deadline=" + deadline() });
  await Promise.all([initialized, clicked]);
  audio.dispatchEvent(new Event("loadedmetadata"));
  expect(play).toHaveBeenCalledTimes(1);
  expect(audio.currentTime).toBe(time);
  expect(usePlayList.getState().isPlaying).toBe(true);
});

test("missing online source metadata does not auto-remove the saved track during preload", async () => {
  savedTrack({ source: "online", bvid: "BV1Q5411c7D6", cid: "101" });
  requests.dash.mockResolvedValueOnce({ isLossless: false });
  requests.checkVideo.mockResolvedValue({ code: -404 });
  const { usePlayList } = await import("@/store/play-list");
  await usePlayList.getState().init();
  expect(requests.checkVideo).not.toHaveBeenCalled();
  expect(usePlayList.getState()).toMatchObject({ playId: id, isPlaying: false, list: [{ id }] });
});
