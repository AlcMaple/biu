import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { create, type StoreApi, type UseBoundStore } from "zustand";

import type { AutoLyricsResult } from "@/components/lyrics/auto-match";

import searches from "./fixtures/lyrics-auto-match-search.json";

interface Item {
  id: string;
  bvid?: string;
  cid?: string;
  title: string;
  duration?: number;
}

const mocks = vi.hoisted(() => ({
  getStore: vi.fn<() => Promise<Record<string, MusicLyrics>>>(),
  setStore: vi.fn<(name: string, value: Record<string, MusicLyrics>) => Promise<void>>(),
  getPublishedLyrics: vi.fn(async () => ({ alignment: null, source: null })),
  getRecognizedLyrics: vi.fn<() => Promise<AlignRecognized>>(),
  putRecognizedLyrics: vi.fn(async () => ({ stored: true })),
  autoMatchLyrics:
    vi.fn<
      (
        title: string,
        duration?: number,
        isCanceled?: () => boolean,
        outcome?: { exhausted: boolean },
      ) => Promise<AutoLyricsResult | null>
    >(),
  autoAlign: vi.fn(),
  idleRequest: vi.fn(),
  sendPlayback: vi.fn(),
  createAlignJob: vi.fn(),
  getAlignJob: vi.fn(),
  getPlayerPagelist: vi.fn(),
  searchNeteaseSongs: vi.fn<(params: SearchSongByNeteaseParams) => Promise<SearchSongByNeteaseResponse>>(),
  getNeteaseLyrics: vi.fn<(params: GetLyricsByNeteaseParams) => Promise<GetLyricsByNeteaseResponse>>(),
  searchLrclibLyrics: vi.fn(async () => []),
  getAiSubtitle: vi.fn<() => Promise<import("@/service/ai-subtitle").AiSubtitleOutcome>>(),
  createScreenJob: vi.fn<() => Promise<ScreenJobView>>(),
  getScreenJob: vi.fn<() => Promise<ScreenJobView>>(),
}));

interface PlayListState {
  playId?: string;
  list: Item[];
  isPlaying: boolean;
  getPlayItem: () => Item | undefined;
}

const usePlayListMock = vi.hoisted(() => ({ store: undefined as unknown as UseBoundStore<StoreApi<PlayListState>> }));
const audioMock = vi.hoisted(() =>
  Object.assign(new EventTarget(), { paused: true, seeking: false, ended: false, currentTime: 0, readyState: 0 }),
);

vi.mock("@/store/play-list", () => {
  usePlayListMock.store = create<PlayListState>()((_set, get) => ({
    playId: undefined,
    list: [],
    isPlaying: true,
    getPlayItem: () => get().list.find(item => item.id === get().playId),
  }));
  return { audio: audioMock, usePlayList: usePlayListMock.store };
});
vi.mock("@/platform", () => ({
  default: {
    getStore: mocks.getStore,
    setStore: mocks.setStore,
    searchNeteaseSongs: mocks.searchNeteaseSongs,
    getNeteaseLyrics: mocks.getNeteaseLyrics,
    searchLrclibLyrics: mocks.searchLrclibLyrics,
  },
  log: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
}));
vi.mock("@/service/lyrics-align", () => ({
  idleRequest: mocks.idleRequest,
  sendPlayback: mocks.sendPlayback,
  createAlignJob: mocks.createAlignJob,
  getAlignJob: mocks.getAlignJob,
  getPublishedLyrics: mocks.getPublishedLyrics,
  getRecognizedLyrics: mocks.getRecognizedLyrics,
  putRecognizedLyrics: mocks.putRecognizedLyrics,
  createScreenJob: mocks.createScreenJob,
  getScreenJob: mocks.getScreenJob,
  AlignApiError: class extends Error {},
}));
vi.mock("@/service/player-pagelist", () => ({ getPlayerPagelist: mocks.getPlayerPagelist }));
vi.mock("@/service/ai-subtitle", () => ({ getAiSubtitle: mocks.getAiSubtitle }));
const userMock = vi.hoisted(() => ({ user: { mid: 1 } as unknown }));
vi.mock("@/store/user", () => ({ useUser: { subscribe: () => () => {}, getState: () => ({ user: userMock.user }) } }));
vi.mock("@/components/lyrics/auto-match", async importOriginal => ({
  ...(await importOriginal<typeof import("@/components/lyrics/auto-match")>()),
  autoMatchLyrics: mocks.autoMatchLyrics,
}));
vi.mock("@/store/lyrics-align-session", () => ({
  alignInputOf: (entry?: MusicLyrics) => entry?.lyrics ?? "",
  useLyricsAlignSession: { getState: () => ({ auto: mocks.autoAlign, restoreDraft: async () => {} }) },
}));
vi.mock("@/pages/desktop-lyrics", () => ({ DESKTOP_LYRICS_CHANNEL: "test-desktop-lyrics" }));

import { AUTO_MATCH_VERSION } from "@/components/lyrics/auto-match";
import LyricsBroadcaster from "@/components/lyrics/broadcaster";
import { startIdleLyrics } from "@/components/lyrics/idle";
import { useLocalFavItemsStore as fav } from "@/store/local-fav-items";
import { useLyricsState } from "@/store/lyrics-state";
import { usePlaylistSession as session } from "@/store/playlist-session";
import { StoreNameMap } from "@shared/store";

class TestChannel {
  static current: TestChannel;
  listeners = new Set<(event: MessageEvent) => void>();
  postMessage = vi.fn();
  close = vi.fn();
  constructor() {
    TestChannel.current = this;
  }
  addEventListener(_type: string, listener: (event: MessageEvent) => void) {
    this.listeners.add(listener);
  }
  removeEventListener(_type: string, listener: (event: MessageEvent) => void) {
    this.listeners.delete(listener);
  }
  request() {
    for (const listener of this.listeners) listener(new MessageEvent("message", { data: { type: "request" } }));
  }
}

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => {
    resolve = done;
  });
  return { promise, resolve };
};

const hit: AutoLyricsResult = { lyrics: "[00:00.00]当前歌曲\n[00:04.00]下一行\n[00:08.00]最后一行", from: "netease" };
let sequence = 0;
const track = (): Item => ({
  id: `track-${++sequence}`,
  bvid: `BV-fixture-${sequence}`,
  cid: String(sequence),
  title: `歌曲${sequence}`,
  duration: 180,
});
const cacheKey = (item: Item) => `${item.bvid}-${item.cid}`;
const select = async (item: Item) => {
  await act(async () => usePlayListMock.store.setState({ playId: item.id, list: [item] }));
};
const advance = async (ms = 2000) => {
  await act(async () => vi.advanceTimersByTimeAsync(ms));
};

let root: Root;
let host: HTMLDivElement;
let cache: Record<string, MusicLyrics>;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("BroadcastChannel", TestChannel);
  Object.assign(audioMock, { paused: true, seeking: false, ended: false, currentTime: 0, readyState: 0 });
  usePlayListMock.store.setState({ playId: undefined, list: [], isPlaying: true });
  useLyricsState.getState().reset();
  cache = {};
  mocks.getStore.mockImplementation(async () => cache);
  mocks.setStore.mockImplementation(async (_name, value) => {
    cache = value;
  });
  mocks.autoMatchLyrics.mockResolvedValue(null);
  mocks.getPublishedLyrics.mockResolvedValue({ alignment: null, source: null });
  mocks.getRecognizedLyrics.mockResolvedValue({ recognized: null, missingUntil: null, v: null });
  mocks.putRecognizedLyrics.mockClear();
  mocks.getAiSubtitle.mockResolvedValue({ kind: "none" });
  userMock.user = { mid: 1 };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

// 从搜索结果点播：先以无 cid 的状态切歌，取播放地址时才在同一个 playId 上补 cid
it("loads lyrics once the current track's cid is filled in after the switch", async () => {
  await act(async () => root.render(<LyricsBroadcaster />));
  await act(async () =>
    usePlayListMock.store.setState({ playId: "a", list: [{ id: "a", bvid: "BV1za41197Y9", title: "背对背拥抱" }] }),
  );
  expect(mocks.getStore).not.toHaveBeenCalled();

  await act(async () =>
    usePlayListMock.store.setState({
      list: [{ id: "a", bvid: "BV1za41197Y9", cid: "813345505", title: "背对背拥抱", duration: 236 }],
    }),
  );
  await act(async () => vi.advanceTimersByTimeAsync(2000));

  expect(mocks.getPublishedLyrics).toHaveBeenCalledWith("BV1za41197Y9", "813345505");
  expect(mocks.autoMatchLyrics).toHaveBeenCalledWith("背对背拥抱", 236, expect.any(Function), expect.anything());
});

it("matches and broadcasts lyrics with no lyrics panel mounted", async () => {
  mocks.autoMatchLyrics.mockResolvedValue(hit);
  await act(async () => root.render(<LyricsBroadcaster />));
  const item = track();
  await select(item);
  await advance();

  expect(useLyricsState.getState().lyrics[0].text).toBe("当前歌曲");
  expect(TestChannel.current.postMessage).toHaveBeenLastCalledWith(
    expect.objectContaining({ type: "update", lines: useLyricsState.getState().lyrics, activeIndex: 0 }),
  );
  expect(cache[cacheKey(item)]).toMatchObject({ lyrics: hit.lyrics, source: "auto" });
});

it("preserves negative elapsed time at the first line throughout the intro", async () => {
  audioMock.paused = false;
  audioMock.readyState = HTMLMediaElement.HAVE_FUTURE_DATA;
  audioMock.currentTime = 2;
  await act(async () => root.render(<LyricsBroadcaster />));
  await act(async () => {
    useLyricsState.getState().setLyrics([{ time: 8000, text: "第一句歌词" }]);
    useLyricsState.getState().setOffset(-500);
  });
  const { postMessage } = TestChannel.current;
  expect(postMessage).toHaveBeenLastCalledWith(
    expect.objectContaining({ activeIndex: 0, lineElapsedMs: -6500, clockRunning: true }),
  );
  audioMock.currentTime = 3;
  TestChannel.current.request();
  expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ lineElapsedMs: -5500, instrumental: false }));
});

it("updates the desktop clock immediately when audio waits or resumes", async () => {
  audioMock.paused = false;
  audioMock.readyState = HTMLMediaElement.HAVE_FUTURE_DATA;
  audioMock.currentTime = 8.12;
  await act(async () => root.render(<LyricsBroadcaster />));
  await act(async () => useLyricsState.getState().setLyrics([{ time: 8000, text: "第一句歌词" }]));
  const { postMessage } = TestChannel.current;
  audioMock.readyState = HTMLMediaElement.HAVE_CURRENT_DATA;
  audioMock.dispatchEvent(new Event("waiting"));
  expect(postMessage).toHaveBeenLastCalledWith(
    expect.objectContaining({ isPlaying: true, lineElapsedMs: expect.closeTo(120), clockRunning: false }),
  );
  audioMock.readyState = HTMLMediaElement.HAVE_FUTURE_DATA;
  audioMock.dispatchEvent(new Event("playing"));
  expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ clockRunning: true }));
});

it("broadcasts explicit and legacy instrumental notices without treating a mixed lyric as instrumental", async () => {
  await act(async () => root.render(<LyricsBroadcaster />));
  const { postMessage } = TestChannel.current;
  await act(async () => useLyricsState.getState().setEmptySelection("instrumental"));
  expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ lines: [], instrumental: true }));
  await act(async () => {
    useLyricsState.getState().setEmptySelection(null);
    useLyricsState.getState().setLyrics([{ time: 0, text: "纯音乐，请欣赏" }]);
  });
  expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ instrumental: true }));
  await act(async () =>
    useLyricsState.getState().setLyrics([
      { time: 0, text: "纯音乐，请欣赏" },
      { time: 5000, text: "开始唱歌" },
    ]),
  );
  expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ instrumental: false }));
});

const login = hit;
const wordTimings = [
  { startMs: 0, endMs: 1400, words: [{ startMs: 250, endMs: 1400, text: "当前歌曲" }] },
  { startMs: 4000, endMs: 5000, words: [] },
  { startMs: 8000, endMs: 9000, words: [] },
];

it("uses lyrics already recognized by someone else, without matching or re-reporting", async () => {
  mocks.getRecognizedLyrics.mockResolvedValue({
    recognized: { lyrics: hit.lyrics, tLyrics: null, from: "netease", wordTimings },
    missingUntil: null,
    v: AUTO_MATCH_VERSION,
  });
  await act(async () => root.render(<LyricsBroadcaster />));
  const item = track();
  await select(item);
  await advance();

  expect(mocks.autoMatchLyrics).not.toHaveBeenCalled();
  expect(mocks.putRecognizedLyrics).not.toHaveBeenCalled();
  expect(cache[cacheKey(item)]).toMatchObject({ lyrics: hit.lyrics, source: "auto", autoVersion: AUTO_MATCH_VERSION });
  expect(useLyricsState.getState().lyrics[0]).toMatchObject({
    nativeWords: true,
    words: [{ time: 250, end: 1400, text: "当前歌曲" }],
  });
  expect(mocks.autoAlign).toHaveBeenCalled();
});

it("ignores recognized lyrics from an older matching version and matches again", async () => {
  mocks.getRecognizedLyrics.mockResolvedValue({
    recognized: { lyrics: "[00:00.00]旧", tLyrics: null, from: "qq" },
    missingUntil: null,
    v: AUTO_MATCH_VERSION - 1,
  });
  mocks.autoMatchLyrics.mockResolvedValue({ ...login, nativeTiming: { lyrics: login.lyrics, lines: wordTimings } });
  await act(async () => root.render(<LyricsBroadcaster />));
  await select(track());
  await advance();

  expect(mocks.autoMatchLyrics).toHaveBeenCalledTimes(1);
  expect(mocks.putRecognizedLyrics).toHaveBeenCalledWith(
    expect.objectContaining({ v: AUTO_MATCH_VERSION, lyrics: hit.lyrics, from: "netease", wordTimings }),
  );
});

it("skips matching when the server says no channel has this song", async () => {
  mocks.getRecognizedLyrics.mockResolvedValue({
    recognized: null,
    missingUntil: Date.now() + 60_000,
    v: AUTO_MATCH_VERSION,
  });
  await act(async () => root.render(<LyricsBroadcaster />));
  await select(track());
  await advance();

  expect(mocks.autoMatchLyrics).not.toHaveBeenCalled();
  expect(useLyricsState.getState().lyrics).toEqual([]);
});

it("reports a miss for non-tianci videos without recognizing the video frames", async () => {
  mocks.autoMatchLyrics.mockImplementation(async (_t, _d, _c, outcome) => {
    if (outcome) outcome.exhausted = true;
    return null;
  });
  await act(async () => root.render(<LyricsBroadcaster />));
  const item = track();
  await select(item);
  await advance();
  expect(mocks.putRecognizedLyrics).toHaveBeenCalledExactlyOnceWith({
    bvid: item.bvid,
    cid: item.cid,
    v: AUTO_MATCH_VERSION,
    missing: true,
  });
  expect(mocks.getAiSubtitle).not.toHaveBeenCalled();
  expect(mocks.createScreenJob).not.toHaveBeenCalled();

  mocks.putRecognizedLyrics.mockClear();
  mocks.autoMatchLyrics.mockResolvedValue(null);
  await select(track());
  await advance();
  expect(mocks.putRecognizedLyrics).not.toHaveBeenCalled();
});

it("still matches locally when the server lookup fails", async () => {
  mocks.getRecognizedLyrics.mockRejectedValue(new Error("down"));
  mocks.autoMatchLyrics.mockResolvedValue(hit);
  await act(async () => root.render(<LyricsBroadcaster />));
  const item = track();
  await select(item);
  await advance();
  expect(cache[cacheKey(item)]).toMatchObject({ lyrics: hit.lyrics });
});

it("sends the current snapshot when the desktop lyrics window reopens", async () => {
  mocks.autoMatchLyrics.mockResolvedValue(hit);
  await act(async () => root.render(<LyricsBroadcaster />));
  await select(track());
  await advance();
  TestChannel.current.postMessage.mockClear();

  await act(async () => TestChannel.current.request());

  expect(TestChannel.current.postMessage).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      type: "update",
      lines: useLyricsState.getState().lyrics,
      activeIndex: 0,
      isPlaying: true,
    }),
  );
  expect(mocks.autoMatchLyrics).toHaveBeenCalledTimes(1);
});

it("clears the previous lyrics while the next track's cache is loading", async () => {
  const a = track();
  const b = track();
  cache[cacheKey(a)] = { lyrics: "[00:00.00]上一首", source: "manual" };
  await act(async () => root.render(<LyricsBroadcaster />));
  await select(a);
  expect(useLyricsState.getState().lyrics[0].text).toBe("上一首");
  const loading = deferred<Record<string, MusicLyrics>>();
  mocks.getStore.mockReturnValueOnce(loading.promise);
  await select(b);

  expect(useLyricsState.getState().lyrics).toEqual([]);
  expect(TestChannel.current.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ lines: [] }));
  await act(async () => loading.resolve({ [cacheKey(b)]: { lyrics: "[00:00.00]下一首", source: "manual" } }));
  expect(useLyricsState.getState().lyrics[0].text).toBe("下一首");
});

it("does not send matching requests for tracks skipped during the debounce", async () => {
  await act(async () => root.render(<LyricsBroadcaster />));
  const a = track();
  await select(a);
  await advance(1000);
  const b = track();
  await select(b);
  await advance(1000);
  expect(mocks.autoMatchLyrics).not.toHaveBeenCalled();
  await advance(600);
  expect(mocks.autoMatchLyrics).toHaveBeenCalledExactlyOnceWith(b.title, 180, expect.any(Function), expect.anything());
});

it("matches again when returning to a track whose in-flight match was canceled", async () => {
  const pending = deferred<AutoLyricsResult | null>();
  mocks.autoMatchLyrics.mockReturnValueOnce(pending.promise).mockResolvedValue(hit);
  await act(async () => root.render(<LyricsBroadcaster />));
  const a = track();
  await select(a);
  await advance();
  const isCanceled = mocks.autoMatchLyrics.mock.calls[0][2];
  await select(track());
  await select(a);
  await act(async () => pending.resolve(null));
  await advance();

  expect(isCanceled?.()).toBe(true);
  expect(mocks.autoMatchLyrics).toHaveBeenCalledTimes(2);
  expect(useLyricsState.getState().lyrics[0]?.text).toBe("当前歌曲");
});

it("does not mark a canceled cache reread as a completed match", async () => {
  mocks.autoMatchLyrics.mockResolvedValue(hit);
  const reread = deferred<Record<string, MusicLyrics>>();
  mocks.getStore.mockResolvedValueOnce({}).mockReturnValueOnce(reread.promise);
  await act(async () => root.render(<LyricsBroadcaster />));
  const a = track();
  await select(a);
  await advance();
  await select(track());
  await select(a);
  await act(async () => reread.resolve({}));
  await advance();

  expect(mocks.autoMatchLyrics).toHaveBeenCalledTimes(2);
  expect(useLyricsState.getState().lyrics[0]?.text).toBe("当前歌曲");
});

it("does not align the previous track's lyrics after a slow cache write", async () => {
  const writing = deferred<void>();
  mocks.autoMatchLyrics.mockResolvedValue(hit);
  mocks.setStore.mockReturnValueOnce(writing.promise);
  await act(async () => root.render(<LyricsBroadcaster />));
  await select(track());
  await advance();
  expect(mocks.setStore).toHaveBeenCalledTimes(1);
  await select(track());
  await act(async () => writing.resolve());

  expect(mocks.autoAlign).not.toHaveBeenCalled();
  expect(useLyricsState.getState().lyrics).toEqual([]);
});

it("still loads lyrics when returning while an earlier successful cache write finishes", async () => {
  const writing = deferred<void>();
  const published = deferred<{ alignment: null; source: null }>();
  mocks.autoMatchLyrics.mockResolvedValue(hit);
  mocks.setStore.mockImplementationOnce(async (_name, value) => {
    await writing.promise;
    cache = value;
  });
  await act(async () => root.render(<LyricsBroadcaster />));
  const a = track();
  await select(a);
  await advance();
  await select(track());
  mocks.getPublishedLyrics.mockReturnValueOnce(published.promise);
  await select(a);
  await act(async () => writing.resolve());
  await act(async () => published.resolve({ alignment: null, source: null }));
  await advance();

  expect(useLyricsState.getState().lyrics[0]?.text).toBe("当前歌曲");
});

it("keeps completed misses from repeatedly requesting on revisits", async () => {
  await act(async () => root.render(<LyricsBroadcaster />));
  const a = track();
  await select(a);
  await advance();
  await select(track());
  await select(a);
  await advance();

  expect(mocks.autoMatchLyrics).toHaveBeenCalledTimes(1);
  expect(useLyricsState.getState().isLoading).toBe(false);
});

it("preserves manual lyrics adopted while automatic matching is in flight", async () => {
  const pending = deferred<AutoLyricsResult | null>();
  mocks.autoMatchLyrics.mockReturnValueOnce(pending.promise);
  await act(async () => root.render(<LyricsBroadcaster />));
  const a = track();
  await select(a);
  await advance();
  cache[cacheKey(a)] = { lyrics: "[00:00.00]手动选择", source: "manual" };
  await act(async () => useLyricsState.getState().setLyrics([{ time: 0, text: "手动选择" }]));
  await act(async () => pending.resolve(hit));

  expect(useLyricsState.getState().lyrics[0].text).toBe("手动选择");
  expect(mocks.setStore).not.toHaveBeenCalled();
});

it("keeps manually adopted lyrics even when the server has a published version", async () => {
  const item = track();
  cache[cacheKey(item)] = { lyrics: "[00:00.00]手动选择", source: "manual" };
  mocks.getPublishedLyrics.mockResolvedValue({
    alignment: { lyricsHash: "h", lines: [{ time: 0, text: "生效版本", words: [] }] },
    source: "approved",
  } as never);
  await act(async () => root.render(<LyricsBroadcaster />));
  await select(item);
  await advance();

  expect(useLyricsState.getState().lyrics[0].text).toBe("手动选择");
  expect(mocks.setStore).not.toHaveBeenCalled();
});

it("updates published word times with the same lyrics hash and keeps the user's offset", async () => {
  const item = track();
  const oldLine = { start: 68.371, text: "Fireflies", words: [{ text: "Fireflies", start: 68.371 }], score: 0.28 };
  const updatedLine: AlignedLyricLine = {
    ...oldLine,
    start: 68.406,
    end: 70.043,
    words: [
      { text: "Fire", start: 68.406 },
      { text: "flies", start: 69.346, continuesWord: true },
    ],
  };
  cache[cacheKey(item)] = {
    lyrics: "[01:08.37]Fireflies",
    source: "approved",
    offset: 120,
    alignment: { lyricsHash: "h", lines: [oldLine] },
  };
  mocks.getPublishedLyrics.mockResolvedValue({
    alignment: { lyricsHash: "h", lines: [updatedLine] },
    source: "approved",
  } as never);

  await act(async () => root.render(<LyricsBroadcaster />));
  await select(item);

  const updated = cache[cacheKey(item)];
  expect(updated.alignment?.lines).toEqual([updatedLine]);
  expect(updated.preAlign).toBeUndefined();
  expect(updated.offset).toBe(120);
  expect(useLyricsState.getState().offset).toBe(120);
  expect(TestChannel.current.postMessage).toHaveBeenLastCalledWith(
    expect.objectContaining({
      lines: [
        {
          time: 68_406,
          end: 70_043,
          text: "Fireflies",
          words: [
            { text: "Fire", time: 68_406 },
            { text: "flies", time: 69_346, continuesWord: true },
          ],
        },
      ],
    }),
  );

  mocks.getPublishedLyrics.mockResolvedValueOnce({ alignment: null, source: null });
  await select(track());
  mocks.getPublishedLyrics.mockResolvedValue({
    alignment: { lyricsHash: "h", lines: [oldLine] },
    source: "approved",
  } as never);
  await select(item);
  expect(cache[cacheKey(item)].alignment?.lines).toEqual([updatedLine]);
  expect(mocks.setStore).toHaveBeenCalledTimes(1);
});

it.each(["manual", "aligned", undefined] as const)(
  "preserves existing user-chosen lyrics (%s) on matcher upgrades",
  async source => {
    const item = track();
    cache[cacheKey(item)] = { lyrics: "[00:00.00]用户选择", source, autoVersion: 1 };
    await act(async () => root.render(<LyricsBroadcaster />));
    await select(item);
    await advance();
    expect(useLyricsState.getState().lyrics[0].text).toBe("用户选择");
    expect(mocks.autoMatchLyrics).not.toHaveBeenCalled();
    expect(mocks.setStore).not.toHaveBeenCalled();
  },
);

it.each([
  ["邪神酱 / 神保町哀歌 完整版 （CV： 铃木爱奈 ）", 607, 1439125412],
  ["冰之城墙 ED主题歌 逆様", 172, 3367822213],
  ["《天使的心跳》「一番的宝物」，Angel Beats! 一番の宝物", 358, 471987],
] as const)(
  "runs real matching through the broadcaster, cache and desktop broadcast: %s",
  async (title, duration, id) => {
    const real = await vi.importActual<typeof import("@/components/lyrics/auto-match")>(
      "@/components/lyrics/auto-match",
    );
    mocks.autoMatchLyrics.mockImplementation(real.autoMatchLyrics);
    const results: Record<string, NeteaseSong[]> = searches;
    mocks.searchNeteaseSongs.mockImplementation(async ({ s }) => ({ result: { songs: results[s] ?? [] } }));
    mocks.getNeteaseLyrics.mockResolvedValue({ lrc: { lyric: hit.lyrics } });
    const item = { ...track(), title, duration };
    cache[cacheKey(item)] = { lyrics: "[00:00.00]旧自动缓存", source: "auto", autoVersion: AUTO_MATCH_VERSION - 1 };
    await act(async () => root.render(<LyricsBroadcaster />));
    await select(item);
    await advance(10000);

    expect(mocks.getNeteaseLyrics).toHaveBeenCalledExactlyOnceWith({ id });
    expect(cache[cacheKey(item)]).toMatchObject({
      lyrics: hit.lyrics,
      source: "auto",
      autoVersion: AUTO_MATCH_VERSION,
    });
    expect(useLyricsState.getState().lyrics[0].text).toBe("当前歌曲");
    expect(TestChannel.current.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ lines: useLyricsState.getState().lyrics }),
    );
    expect(mocks.autoAlign).toHaveBeenLastCalledWith(hit.lyrics, { userChosen: false });
  },
);

const SUBTITLE = [{ from: 1, to: 3, content: "字幕第一句" }];
const SCREEN_LRC = "[00:01.00]画面第一句\n[00:04.00]画面第二句\n[00:07.00]画面第三句";

it("skips title search for tianci songs and uses lyrics recognized from the video frames", async () => {
  mocks.getAiSubtitle.mockResolvedValue({ kind: "ok", lines: SUBTITLE });
  mocks.createScreenJob.mockResolvedValue({ id: "job", state: "queued", position: 1 });
  mocks.getScreenJob.mockResolvedValue({ id: "job", state: "done" });
  mocks.getRecognizedLyrics.mockResolvedValueOnce({ recognized: null, missingUntil: null, v: null }).mockResolvedValue({
    recognized: { lyrics: SCREEN_LRC, tLyrics: null, from: "screen", confident: false },
    missingUntil: null,
    v: AUTO_MATCH_VERSION,
  });
  await act(async () => root.render(<LyricsBroadcaster />));
  const item = { ...track(), title: "【原神】欧气分你一半（原曲：xxx）" };
  await select(item);
  await advance(2000);
  expect(useLyricsState.getState().screenStatus).toEqual({ kind: "working" });
  await advance(4000);

  expect(mocks.autoMatchLyrics).not.toHaveBeenCalled();
  expect(mocks.createScreenJob).toHaveBeenCalledWith({
    bvid: item.bvid,
    cid: item.cid,
    v: AUTO_MATCH_VERSION,
    subtitle: SUBTITLE,
  });
  expect(useLyricsState.getState().lyrics.map(l => l.text)).toEqual(["画面第一句", "画面第二句", "画面第三句"]);
  expect(useLyricsState.getState().screenStatus).toBeNull();
  expect(useLyricsState.getState().screenOrigin).toEqual({
    kind: "screen-unsure",
    text: "画面第一句画面第二句画面第三句",
  });
  expect(cache[cacheKey(item)]).toMatchObject({ lyrics: SCREEN_LRC, screenOrigin: { kind: "screen-unsure" } });
  // 结果服务端已经存了，不再上报；照常自动对齐
  expect(mocks.putRecognizedLyrics).not.toHaveBeenCalled();
  expect(mocks.autoAlign).toHaveBeenLastCalledWith(SCREEN_LRC, { userChosen: false });
});

it("recognizes tianci videos without an AI subtitle from the frames alone, keeping the translation", async () => {
  mocks.getAiSubtitle.mockResolvedValue({ kind: "none" });
  mocks.createScreenJob.mockResolvedValue({ id: "job", state: "done" });
  mocks.getRecognizedLyrics.mockResolvedValueOnce({ recognized: null, missingUntil: null, v: null }).mockResolvedValue({
    recognized: {
      lyrics: "[00:01.00]I let you go\n[00:04.00]Walked away\n[00:07.00]Now",
      tLyrics: "[00:01.00]那时我放开了的手\n[00:04.00]转过身只剩了保重",
      from: "screen",
      confident: false,
    },
    missingUntil: null,
    v: AUTO_MATCH_VERSION,
  });
  await act(async () => root.render(<LyricsBroadcaster />));
  const item = { ...track(), title: "徐良《坏女孩》，但是英文填词" };
  await select(item);
  await advance(6000);

  expect(mocks.createScreenJob).toHaveBeenCalledWith({
    bvid: item.bvid,
    cid: item.cid,
    v: AUTO_MATCH_VERSION,
    subtitle: [],
  });
  expect(mocks.putRecognizedLyrics).not.toHaveBeenCalled();
  expect(useLyricsState.getState().lyrics.map(l => l.text)).toEqual(["I let you go", "Walked away", "Now"]);
  expect(useLyricsState.getState().translatedLyrics.map(l => l.text)).toEqual(["那时我放开了的手", "转过身只剩了保重"]);
  expect(cache[cacheKey(item)]).toMatchObject({ tLyrics: "[00:01.00]那时我放开了的手\n[00:04.00]转过身只剩了保重" });
});

it("tells logged-out users that tianci recognition needs login, without requesting anything", async () => {
  userMock.user = undefined;
  await act(async () => root.render(<LyricsBroadcaster />));
  await select({ ...track(), title: "【填词】某某" });
  await advance();

  expect(mocks.getAiSubtitle).not.toHaveBeenCalled();
  expect(useLyricsState.getState().screenStatus).toEqual({
    kind: "failed",
    message: "登录后可自动识别填词歌歌词。",
  });
});

it("shows the server's specific reason when recognition fails, and does not retry", async () => {
  mocks.getAiSubtitle.mockResolvedValue({ kind: "ok", lines: SUBTITLE });
  mocks.createScreenJob.mockResolvedValue({
    id: "job",
    state: "failed",
    error: { code: "VIDEO_PCDN_ONLY", message: "视频画面下载失败，暂时无法识别歌词。" },
  });
  await act(async () => root.render(<LyricsBroadcaster />));
  await select({ ...track(), title: "【填词】某某" });
  await advance(10000);

  expect(mocks.createScreenJob).toHaveBeenCalledTimes(1);
  expect(useLyricsState.getState().screenStatus).toEqual({
    kind: "failed",
    message: "视频画面下载失败，暂时无法识别歌词。",
  });
});

it("maps rate limiting to the dedicated message", async () => {
  mocks.getAiSubtitle.mockResolvedValue({ kind: "rate-limited" });
  await act(async () => root.render(<LyricsBroadcaster />));
  await select({ ...track(), title: "【填词】某某" });
  await advance();
  expect(useLyricsState.getState().screenStatus).toEqual({ kind: "failed", message: "识别请求太频繁，请稍后再试。" });
});

it.each(["instrumental", "missing"] as const)(
  "loads a saved %s selection without fetching or aligning, and clears it on the next song",
  async selection => {
    const first = track();
    const second = track();
    cache[cacheKey(first)] =
      selection === "instrumental" ? { source: "manual", instrumental: true } : { source: "manual", noLyrics: true };
    cache[cacheKey(second)] = { source: "manual", lyrics: "[00:01]隔壁曲目的歌词" };
    await act(async () => root.render(<LyricsBroadcaster />));
    await select(first);
    await advance(10000);
    expect(useLyricsState.getState()).toMatchObject({ emptySelection: selection, isLoading: false, lyrics: [] });
    expect(mocks.getPublishedLyrics).not.toHaveBeenCalled();
    expect(mocks.autoMatchLyrics).not.toHaveBeenCalled();
    expect(mocks.autoAlign).not.toHaveBeenCalled();

    await select(second);
    expect(useLyricsState.getState().emptySelection).toBeNull();
    expect(useLyricsState.getState().lyrics[0].text).toBe("隔壁曲目的歌词");
    expect(mocks.autoAlign).toHaveBeenCalledTimes(1);

    await select(first);
    expect(useLyricsState.getState()).toMatchObject({ emptySelection: selection, lyrics: [] });
    expect(mocks.autoAlign).toHaveBeenCalledTimes(1);
  },
);

it("a lyric match already in flight never replaces an instrumental mark", async () => {
  const pending = deferred<AutoLyricsResult>();
  mocks.autoMatchLyrics.mockReturnValue(pending.promise);
  await act(async () => root.render(<LyricsBroadcaster />));
  const item = track();
  await select(item);
  await advance();
  expect(mocks.autoMatchLyrics).toHaveBeenCalledTimes(1);

  cache[cacheKey(item)] = { source: "manual", instrumental: true };
  await act(async () => pending.resolve(hit));
  expect(cache[cacheKey(item)]).toEqual({ source: "manual", instrumental: true });
  expect(mocks.setStore).not.toHaveBeenCalled();
  expect(mocks.autoAlign).not.toHaveBeenCalled();
  expect(useLyricsState.getState().lyrics).toEqual([]);
});

describe("闲时处理真实收藏 store → 缓存 → 首播", () => {
  const song = { bvid: "BV13LFNzmEHG", cid: "1", title: "未播放的歌", duration: 180, type: 2, rid: 1 };
  const key = cacheKey({ ...song, id: "1" });
  const aligned = {
    lyricsHash: "h1",
    lines: [{ start: 1, score: 0.7, text: "当前歌曲", words: [{ start: 1, text: "当前歌曲" }] }],
  };
  let dispose: (() => void) | undefined;
  const add = (cid = "1", folder = 1) => fav.getState().addItem(folder, { ...song, cid, rid: cid });
  beforeEach(async () => {
    session.setState({ mid: 1, ready: false });
    fav.setState({ folderItems: {} });
    userMock.user = { mid: 1, isLogin: true };
    mocks.setStore.mockImplementation(async (name, value) => {
      if (name === StoreNameMap.LyricsCache) cache = JSON.parse(JSON.stringify(value)) as Record<string, MusicLyrics>;
    });
    mocks.idleRequest.mockResolvedValue({ token: "lease" });
    mocks.sendPlayback.mockResolvedValue({ ok: true });
    mocks.createAlignJob.mockResolvedValue({ id: "j", state: "running" });
    mocks.getAlignJob.mockResolvedValue({ state: "done", alignment: aligned });
    mocks.autoMatchLyrics.mockResolvedValue(hit);
    await advance(1);
    dispose = startIdleLyrics();
  });
  afterEach(() => {
    dispose?.();
    session.setState({ mid: null, ready: false });
  });
  it("在线收藏不由客户端领取，空缓存首次播放直接采用服务端提前发布的版本", async () => {
    add();
    add("1", 2);
    session.setState({ ready: true });
    await advance(30000);
    expect(mocks.idleRequest).not.toHaveBeenCalled();
    expect(mocks.getPlayerPagelist).not.toHaveBeenCalled();
    expect(cache[key]).toBeUndefined();
    mocks.getPublishedLyrics.mockResolvedValue({ alignment: aligned, source: "auto" } as unknown as {
      alignment: null;
      source: null;
    });
    await act(async () => root.render(<LyricsBroadcaster />));
    await select({ ...song, id: "first" });
    audioMock.paused = false;
    audioMock.dispatchEvent(new Event("play"));
    await advance(10000);
    expect(useLyricsState.getState().lyrics[0]).toMatchObject({ time: 1000, text: "当前歌曲" });
    expect(mocks.autoMatchLyrics).not.toHaveBeenCalled();
    expect(mocks.createAlignJob).not.toHaveBeenCalled();
    expect(mocks.autoAlign).not.toHaveBeenCalled();
    expect(cache[key].alignment).toEqual(aligned);
    expect(mocks.sendPlayback).toHaveBeenCalledWith(
      expect.objectContaining({ playing: true, bvid: song.bvid, cid: "1" }),
    );
  });
  it.each(["手选", "还原", "改偏移", "纯音乐", "无歌词"])("等待共享版本时%s，晚到结果不覆盖", async action => {
    const delayed = deferred<{ alignment: null; source: null }>();
    mocks.getPublishedLyrics.mockReturnValueOnce(delayed.promise);
    await act(async () => root.render(<LyricsBroadcaster />));
    await select({ ...song, id: "first" });
    if (action === "手选") cache[key] = { lyrics: "自己选", source: "manual" };
    if (action === "还原") cache[key] = { lyrics: "还原", noAutoAlign: true };
    if (action === "改偏移") cache[key] = { offset: 600 };
    if (action === "纯音乐") cache[key] = { instrumental: true };
    if (action === "无歌词") cache[key] = { noLyrics: true };
    const snapshot = JSON.stringify(cache);
    await act(async () =>
      delayed.resolve({ alignment: aligned, source: "auto" } as unknown as { alignment: null; source: null }),
    );
    await advance(5000);
    expect(JSON.stringify(cache)).toBe(snapshot);
  });
  it("本地文件仅查标题，不提交文件和路径", async () => {
    fav.getState().addItem(1, { ...song, source: "local", audioUrl: "file:///private/secret.wav" });
    session.setState({ ready: true });
    await advance(10000);
    expect(cache["local-1"].lyrics).toBe(hit.lyrics);
    expect(mocks.createAlignJob).not.toHaveBeenCalled();
    expect(mocks.getRecognizedLyrics).not.toHaveBeenCalled();
    expect(JSON.stringify(mocks.idleRequest.mock.calls)).not.toContain("secret");
  });
  it.each(["删除", "换账号"])("搜本机文件时%s，晚到结果不覆盖", async action => {
    const pending = deferred<AutoLyricsResult>();
    mocks.autoMatchLyrics.mockReturnValueOnce(pending.promise);
    fav.getState().addItem(1, { ...song, source: "local" });
    session.setState({ ready: true });
    await advance(2600);
    expect(mocks.autoMatchLyrics).toHaveBeenCalledTimes(1);
    if (action === "删除") fav.getState().removeItem(1, 1);
    else session.setState({ mid: 2, ready: false });
    pending.resolve(hit);
    await advance(5000);
    expect(cache["local-1"]).toBeUndefined();
  });
  it("本机查无写平台缓存，重启后不搜，到期恢复", async () => {
    mocks.autoMatchLyrics.mockImplementationOnce(async (_t, _d, _c, outcome) => {
      outcome!.exhausted = true;
      return null;
    });
    fav.getState().addItem(1, { ...song, source: "local" });
    session.setState({ ready: true });
    await advance(3000);
    expect(cache["local-1"].autoMissing?.v).toBe(AUTO_MATCH_VERSION);
    expect(cache["local-1"].noLyrics).toBeUndefined();
    dispose?.();
    dispose = startIdleLyrics();
    await advance(10000);
    expect(mocks.autoMatchLyrics).toHaveBeenCalledTimes(1);
    await advance(3 * 86400000);
    expect(mocks.autoMatchLyrics).toHaveBeenCalledTimes(2);
    expect(cache["local-1"].autoMissing).toBeUndefined();
  });
  it("远端已有同版搜词，首播复用它的结果", async () => {
    mocks.getRecognizedLyrics
      .mockResolvedValueOnce({ recognized: null, v: null, missingUntil: null, searching: AUTO_MATCH_VERSION })
      .mockResolvedValue({
        recognized: { from: "netease", lyrics: hit.lyrics, tLyrics: null },
        v: AUTO_MATCH_VERSION,
        missingUntil: null,
      });
    await act(async () => root.render(<LyricsBroadcaster />));
    await select({ ...song, id: "join" });
    await advance(4000);
    expect(mocks.autoMatchLyrics).not.toHaveBeenCalled();
    expect(useLyricsState.getState().lyrics[0].text).toBe("当前歌曲");
  });
});

it("勘误能更新自己手选并已对齐的同一份歌词，保留末句和偏移；另选的歌词仍不动", async () => {
  const item = track();
  const original = [
    { text: "标题", start: 16.823, score: 0.12, words: [{ text: "标题", start: 16.823 }] },
    { text: "第一句", start: 16.983, score: 0.72, words: [{ text: "第一句", start: 16.983 }] },
    { text: "标题", start: 267.67, score: 0.49, words: [{ text: "标题", start: 267.67 }] },
  ];
  const selected: MusicLyrics = {
    source: "aligned",
    offset: 250,
    lyrics: "[00:16.823]标题\n[00:16.983]第一句\n[04:27.67]标题",
    tLyrics: "[00:16.983]首句翻译\n[04:27.67]尾句翻译",
    alignment: { lyricsHash: "original", lines: original },
  };
  cache[cacheKey(item)] = selected;
  mocks.getPublishedLyrics.mockResolvedValue({
    alignment: {
      lyricsHash: "corrected",
      createdAt: 456,
      correctionOf: { lyricsHash: "original", createdAt: 123 },
      lines: original.slice(1),
    },
    source: "admin",
  } as never);
  await act(async () => root.render(<LyricsBroadcaster />));
  await select(item);
  const current = cache[cacheKey(item)];
  expect(current.alignment?.lines).toEqual(original.slice(1));
  expect(current.offset).toBe(250);
  expect(current.tLyrics).toContain("尾句翻译");
  expect(current.source).toBe("aligned");
  const other = track();
  const otherChoice = { ...selected, alignment: { lyricsHash: "another", lines: original } };
  cache[cacheKey(other)] = otherChoice;
  await select(other);
  expect(cache[cacheKey(other)]).toEqual(otherChoice);
});
