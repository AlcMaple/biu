import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { UserInfo } from "@/service/user-info";

import { playbackMemoryKey, type PlaybackHosts } from "@/common/utils/playback-memory";
import { log } from "@/platform";
import { audio, usePlayList, type PlayData } from "@/store/play-list";
import { getUserSessionSignal, useUser } from "@/store/user";
import { BILIBILI_MEDIA_PROXY_PREFIX } from "@shared/bilibili-web-proxy";
import { WEB_PLAYBACK_MEMORY_PATH } from "@shared/web-playback-memory";

const host = "a".repeat(16);
const oldUrl = `${BILIBILI_MEDIA_PROXY_PREFIX}/s1_${host}_${"x".repeat(43)}`;
const backupUrl = `${BILIBILI_MEDIA_PROXY_PREFIX}/s1_${"b".repeat(16)}_${"y".repeat(43)}`;
const track: PlayData = {
  id: "song",
  type: "mv",
  bvid: "BV1FQQNByE1J",
  cid: "1",
  title: "测试曲目",
  cover: "/cover.png",
};
const signIn = (mid: number) => useUser.setState({ user: { mid } as UserInfo });
const fetchRequest = vi.fn<typeof fetch>();

function updates() {
  return fetchRequest.mock.calls
    .filter(([url]) => url === WEB_PLAYBACK_MEMORY_PATH)
    .map(([, init]) => JSON.parse(String(init?.body)));
}

describe("网页线路记忆回写", () => {
  let webStorage: typeof import("@/platform/web");

  beforeEach(async () => {
    vi.useFakeTimers();
    webStorage = await import("@/platform/web");
    vi.spyOn(webStorage, "readLegacyWebPlaybackHosts").mockResolvedValue(undefined);
    vi.spyOn(webStorage, "markWebPlaybackHostsImported").mockResolvedValue(undefined);
    fetchRequest.mockImplementation(async input =>
      input === WEB_PLAYBACK_MEMORY_PATH ? Response.json({ code: 0 }) : new Response(null, { status: 422 }),
    );
    vi.stubGlobal("fetch", fetchRequest);
    await useUser.persist.rehydrate();
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Chrome");
    signIn(11);
    usePlayList.getState().clear();
    await usePlayList.getState().init();
    audio.currentTime = 0;
  });

  afterEach(() => {
    usePlayList.getState().clear();
    useUser.getState().clear();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("等待时只计算播放头所在的连续缓冲，排除拖动和重复事件", () => {
    usePlayList.setState({ list: [{ ...track, audioUrl: oldUrl }], playId: track.id });
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    const original = Object.getOwnPropertyDescriptors(audio);
    try {
      Object.defineProperties(audio, {
        buffered: {
          configurable: true,
          value: { length: 2, start: (i: number) => [0, 90][i], end: (i: number) => [12, 100][i] },
        },
        paused: { configurable: true, value: false },
        seeking: { configurable: true, writable: true, value: true },
      });
      audio.currentTime = 10;
      audio.onplaying?.(new Event("playing"));
      const wait = () => audio.onwaiting?.(new Event("waiting"));
      wait();
      expect(warn).not.toHaveBeenCalledWith("网页播放等待数据", expect.anything());
      Object.defineProperty(audio, "seeking", { value: false });
      wait();
      wait();
      const events = warn.mock.calls.filter(([name]) => name === "网页播放等待数据");
      expect(events).toHaveLength(1);
      expect(events[0][1]).toMatchObject({ bufferedAheadSeconds: 2, bufferedEnd: 100, cid: "1" });
      expect(JSON.stringify(events)).not.toContain(oldUrl);
    } finally {
      for (const key of ["paused", "seeking", "buffered"] as const) {
        if (original[key]) Object.defineProperty(audio, key, original[key]);
        else Reflect.deleteProperty(audio, key);
      }
      warn.mockRestore();
    }
  });

  it("播放进度前进才记录线路，失败时只移除失败的线路偏好", async () => {
    usePlayList.setState({
      list: [{ ...track, audioUrl: oldUrl, audioUrlCandidates: [oldUrl, backupUrl] }],
      playId: track.id,
    });
    audio.onplaying?.(new Event("playing"));
    audio.ontimeupdate?.(new Event("timeupdate"));
    expect(updates()).toEqual([]);

    audio.currentTime = 1;
    audio.ontimeupdate?.(new Event("timeupdate"));
    audio.currentTime = 2;
    audio.ontimeupdate?.(new Event("timeupdate"));
    const key = playbackMemoryKey(track, track, 11);
    expect(updates()).toEqual([{ mid: "11", client: "desktop", update: { action: "played", key, host } }]);

    Object.defineProperty(audio, "error", {
      configurable: true,
      value: { code: MediaError.MEDIA_ERR_NETWORK, message: "media request failed" },
    });
    audio.onerror?.(new Event("error"));
    await vi.advanceTimersByTimeAsync(3000);
    Object.defineProperty(audio, "error", { configurable: true, value: null });
    expect(audio.src).toBe(backupUrl);
    expect(updates()).toHaveLength(2);
    expect(updates()[1]).toEqual({ mid: "11", client: "desktop", update: { action: "forget", key, host } });
  });

  it("迁移已登录账号的手机记录，保留超过七天的条目，确认回执后才标记完成", async () => {
    vi.mocked(Object.getOwnPropertyDescriptor(navigator, "userAgent")!.get!).mockReturnValue("iPhone Mobile");
    const key = playbackMemoryKey(track, track, 12)!;
    vi.mocked(webStorage.readLegacyWebPlaybackHosts).mockResolvedValueOnce({
      [key]: { host, playedAt: Date.now() - 30 * 86400_000 },
    });
    signIn(12);
    expect(webStorage.markWebPlaybackHostsImported).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0);
    expect(updates()).toEqual([
      { mid: "12", client: "mobile", update: { action: "import", records: [{ key, host }] } },
    ]);
    expect(webStorage.markWebPlaybackHostsImported).toHaveBeenCalledExactlyOnceWith(12, "mobile");
  });

  it("换账号时清掉旧的媒体地址，放弃尚未读取完成的旧账号记录", async () => {
    let finish!: (value: PlaybackHosts) => void;
    vi.mocked(webStorage.readLegacyWebPlaybackHosts).mockReturnValueOnce(new Promise(resolve => (finish = resolve)));
    signIn(12);
    const oldSession = getUserSessionSignal();
    usePlayList.setState({ list: [{ ...track, audioUrl: oldUrl }], playId: track.id });
    expect(audio.src).toBe(oldUrl);
    signIn(13);
    expect(oldSession.aborted).toBe(true);
    expect(usePlayList.getState().list[0].audioUrl).toBeUndefined();
    expect(audio.src).toBe("");
    expect(usePlayList.getState().isPlaying).toBe(false);
    finish({ [playbackMemoryKey(track, track, 12)!]: { host, playedAt: Date.now() } });
    await vi.advanceTimersByTimeAsync(0);
    expect(updates()).toEqual([]);
    expect(webStorage.markWebPlaybackHostsImported).not.toHaveBeenCalled();
  });
});
