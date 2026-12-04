import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { UserInfo } from "@/service/user-info";

import { getDashUrl } from "@/common/utils/audio";
import { playbackMemoryKey, type PlaybackHosts } from "@/common/utils/playback-memory";
import { readWebPlaybackHosts, updateWebPlaybackHosts } from "@/platform/web";
import { audio, usePlayList, type PlayData } from "@/store/play-list";
import { getUserSessionSignal, useUser } from "@/store/user";
import { preferWebPlaybackSource } from "@/store/web-playback-memory";
import { BILIBILI_MEDIA_PROXY_PREFIX } from "@shared/bilibili-web-proxy";

vi.mock("@/platform/web", async importOriginal => ({
  ...(await importOriginal<typeof import("@/platform/web")>()),
  readWebPlaybackHosts: vi.fn(),
  updateWebPlaybackHosts: vi.fn(),
}));
vi.mock("@/common/utils/audio", async importOriginal => ({
  ...(await importOriginal<typeof import("@/common/utils/audio")>()),
  getDashUrl: vi.fn(),
}));

const endpoint = (host: string, id: string) => `${BILIBILI_MEDIA_PROXY_PREFIX}/s1_${host}_${id.repeat(43)}`;
const hostA = "a".repeat(16);
const hostB = "b".repeat(16);
const oldA = endpoint(hostA, "a");
const freshA = endpoint(hostA, "x");
const freshB = endpoint(hostB, "y");
const track: PlayData = { id: "song", type: "mv", bvid: "BV-song", cid: "1", title: "测试曲目", cover: "/cover.png" };
const sources = { audioUrl: freshB, audioUrlCandidates: [freshA], isLossless: false };
const getAccountKey = (mid: number, client: string) => `${mid}:${client}`;
const signIn = (mid: number) => useUser.setState({ user: { mid } as UserInfo });
const disk = new Map<string, PlaybackHosts>();

describe("网页播放源记忆", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    await useUser.persist.rehydrate();
    vi.mocked(readWebPlaybackHosts).mockImplementation(async (mid, client) => disk.get(getAccountKey(mid, client)));
    vi.mocked(updateWebPlaybackHosts).mockImplementation(async (mid, client, update) => {
      const key = getAccountKey(mid, client);
      disk.set(key, update(disk.get(key) ?? {}));
    });
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Chrome");
    signIn(11);
    usePlayList.getState().clear();
    await usePlayList.getState().init();
    audio.currentTime = 0;
  });

  afterEach(() => {
    usePlayList.getState().clear();
    useUser.getState().clear();
    disk.clear();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("实际走过播放时间才记住线路，下次取址优先用同线路的新 token", async () => {
    usePlayList.setState({ list: [{ ...track, audioUrl: oldA }], playId: track.id });
    audio.onplaying?.(new Event("playing"));
    audio.ontimeupdate?.(new Event("timeupdate"));
    expect(updateWebPlaybackHosts).not.toHaveBeenCalled();

    audio.currentTime = 1;
    audio.ontimeupdate?.(new Event("timeupdate"));
    const key = playbackMemoryKey(track, track, 11)!;
    expect(disk.get("11:desktop")?.[key]?.host).toBe(hostA);
    expect(JSON.stringify(disk.get("11:desktop"))).not.toContain(oldA);

    usePlayList.getState().clear();
    vi.mocked(getDashUrl).mockResolvedValue(sources);
    usePlayList.setState({ list: [track], playId: track.id });
    await vi.advanceTimersByTimeAsync(0);
    expect(audio.src).toBe(freshA);

    const probe = vi.fn(async () => new Response(null, { status: 422 }));
    vi.stubGlobal("fetch", probe);
    Object.defineProperty(audio, "error", {
      configurable: true,
      value: { code: MediaError.MEDIA_ERR_NETWORK, message: "media request failed" },
    });
    audio.onerror?.(new Event("error"));
    await vi.advanceTimersByTimeAsync(3000);
    Object.defineProperty(audio, "error", { configurable: true, value: null });
    expect(audio.src).toBe(freshB);
    expect(Object.keys(disk.get("11:desktop") ?? {})).toEqual([]);
  });

  it("手机网页、PC 网页、另一账号和游客各走自己的记录", async () => {
    const key = playbackMemoryKey(track, track, 11)!;
    disk.set("11:desktop", { [key]: { host: hostA, playedAt: Date.now() } });
    await expect(preferWebPlaybackSource(sources, track)).resolves.toMatchObject({ audioUrl: freshA });

    vi.mocked(Object.getOwnPropertyDescriptor(navigator, "userAgent")!.get!).mockReturnValue(
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) CriOS/143 Mobile",
    );
    await expect(preferWebPlaybackSource(sources, track)).resolves.toBe(sources);
    const mobileSources = { ...sources, audioUrl: freshA, audioUrlCandidates: [freshB] };
    disk.set("11:mobile", { [key]: { host: hostB, playedAt: Date.now() } });
    await expect(preferWebPlaybackSource(mobileSources, track)).resolves.toMatchObject({ audioUrl: freshB });

    signIn(12);
    await expect(preferWebPlaybackSource(mobileSources, track)).resolves.toBe(mobileSources);
    useUser.getState().clear();
    const reads = vi.mocked(readWebPlaybackHosts).mock.calls.length;
    await expect(preferWebPlaybackSource(mobileSources, track)).resolves.toBe(mobileSources);
    expect(readWebPlaybackHosts).toHaveBeenCalledTimes(reads);
  });

  it("换账号时清掉队列中旧地址，放弃未完成的旧账号偏好读取", async () => {
    let finish!: (value: PlaybackHosts) => void;
    vi.mocked(readWebPlaybackHosts).mockReturnValueOnce(new Promise(resolve => (finish = resolve)));
    const key = playbackMemoryKey(track, track, 11)!;
    const oldSession = getUserSessionSignal();
    const reading = preferWebPlaybackSource(sources, track);
    usePlayList.setState({ list: [{ ...track, audioUrl: oldA }], playId: track.id });
    expect(audio.src).toBe(oldA);
    signIn(12);
    expect(oldSession.aborted).toBe(true);
    expect(usePlayList.getState().list[0].audioUrl).toBeUndefined();
    expect(audio.src).toBe("");
    expect(usePlayList.getState().isPlaying).toBe(false);
    finish({ [key]: { host: hostA, playedAt: Date.now() } });
    await expect(reading).resolves.toBe(sources);
  });
});
