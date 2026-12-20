import { addToast } from "@heroui/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { getDashUrl } from "@/common/utils/audio";
import { log } from "@/platform";
import { getPlayerPagelist } from "@/service/player-pagelist";
import { audio, usePlayList, type PlayData } from "@/store/play-list";
import { useUser } from "@/store/user";

const { probe } = vi.hoisted(() => ({
  probe: vi.fn<(url: string) => Promise<PlaybackSourceProbe | undefined>>(),
}));

vi.mock("@/platform", async importOriginal => {
  const actual = await importOriginal<typeof import("@/platform")>();
  return {
    ...actual,
    default: { ...actual.default, probePlaybackSource: probe },
    log: { ...actual.log, error: vi.fn() },
    isElectron: true,
    isWeb: false,
  };
});
vi.mock("@heroui/react", () => ({ addToast: vi.fn() }));
vi.mock("@/service/player-pagelist", () => ({ getPlayerPagelist: vi.fn() }));
vi.mock("@/service/web-interface-view", () => ({ getWebInterfaceView: vi.fn(async () => ({ code: 0, data: {} })) }));
vi.mock("@/store/play-ranking", () => ({ recordPlayCount: vi.fn() }));
vi.mock("@/common/utils/audio", async importOriginal => {
  const { isUrlValid } = await importOriginal<typeof import("@/common/utils/audio")>();
  return { getDashUrl: vi.fn(), getAudioUrl: vi.fn(), isUrlValid, isResourceGoneCode: () => false };
});

const defaultProbeGapMs = 1500;
const media = (name: string, deadline = 9_999_999_999) =>
  `https://upos-sz-${name}.bilivideo.com/upgcxcode/01/02.m4s?deadline=${deadline}`;
const primary = media("estghw");
const firstBackup = media("mirrorhw");
const good = media("mirrorhwb");
const nextSource = { audioUrl: primary, audioUrlCandidates: [primary, firstBackup, good], isLossless: false };
const healthy = { httpStatus: 206, reachable: true };
const track = (id: string, source?: Partial<PlayData>): PlayData => ({
  id,
  type: "mv",
  bvid: "BV_" + id,
  cid: id,
  title: id,
  duration: 123,
  ...source,
});

async function startQueue(second: PlayData = track("b", nextSource)) {
  audio.currentTime = 0;
  usePlayList.setState({
    list: [track("a", { audioUrl: media("opening") }), second, track("c", { audioUrl: media("last") })],
    playId: "a",
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(audio.src).toBe(media("opening"));
  expect(audio.paused).toBe(false);
}

function reachPrefetchWindow() {
  audio.currentTime = 101;
  audio.ontimeupdate?.(new Event("timeupdate"));
}

let testClock = 0;

beforeEach(async () => {
  vi.useFakeTimers();
  testClock += 180_000;
  await vi.advanceTimersByTimeAsync(testClock);
  vi.clearAllMocks();
  vi.spyOn(Math, "random").mockReturnValue(0.25);
  probe.mockReset();
  vi.mocked(getDashUrl).mockReset();
  vi.mocked(getPlayerPagelist).mockReset();
  useUser.getState().clear();
  usePlayList.getState().clear();
  usePlayList.setState({ desktopPlaybackHosts: {}, desktopPreparationSamples: [] });
  await usePlayList.getState().togglePlay();
  await usePlayList.getState().init();
});

afterEach(async () => {
  usePlayList.getState().clear();
  await vi.advanceTimersByTimeAsync(3001);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it.each([true, false])("上一首在播时选好第三条地址，切歌时直接开播（已有地址：%s）", async cached => {
  vi.mocked(getDashUrl).mockResolvedValue(nextSource);
  probe.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined).mockResolvedValueOnce(healthy);
  await startQueue(cached ? track("b", nextSource) : track("b"));
  reachPrefetchWindow();
  await vi.advanceTimersByTimeAsync(0);

  expect(probe).toHaveBeenCalledExactlyOnceWith(primary);
  await vi.advanceTimersByTimeAsync(defaultProbeGapMs - 1);
  expect(probe).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(probe.mock.calls.map(([url]) => url)).toEqual([primary, firstBackup]);
  await vi.advanceTimersByTimeAsync(defaultProbeGapMs);
  expect(probe.mock.calls.map(([url]) => url)).toEqual([primary, firstBackup, good]);
  expect(usePlayList.getState().list[1].audioUrl).toBe(good);
  expect(usePlayList.getState().playId).toBe("a");
  expect(audio.src).toBe(media("opening"));
  expect(audio.currentTime).toBe(101);

  audio.onended?.(new Event("ended"));
  await vi.advanceTimersByTimeAsync(0);
  expect(usePlayList.getState().playId).toBe("b");
  expect(audio.src).toBe(good);
  expect(audio.paused).toBe(false);
  expect(getDashUrl).toHaveBeenCalledTimes(cached ? 0 : 1);
  expect(addToast).not.toHaveBeenCalled();
});

it("第一条检查通过后不再发备用源请求，重复进度事件也只检查一次", async () => {
  probe.mockResolvedValue(healthy);
  await startQueue();
  reachPrefetchWindow();
  await vi.advanceTimersByTimeAsync(0);
  reachPrefetchWindow();
  await vi.advanceTimersByTimeAsync(0);

  expect(probe).toHaveBeenCalledExactlyOnceWith(primary);
  expect(usePlayList.getState().list[1].audioUrl).toBe(primary);
});

it.each([412, 429, 503])("预取媒体返回 HTTP %i 时停止其他检查，当前曲目播完后暂停", async httpStatus => {
  probe.mockResolvedValueOnce({ httpStatus, reachable: false });
  await startQueue();
  reachPrefetchWindow();
  await vi.advanceTimersByTimeAsync(0);

  expect(probe).toHaveBeenCalledExactlyOnceWith(primary);
  expect(audio.paused).toBe(false);

  audio.onended?.(new Event("ended"));
  await vi.advanceTimersByTimeAsync(0);
  expect(usePlayList.getState().playId).toBe("a");
  expect(audio.paused).toBe(true);
  expect(getDashUrl).not.toHaveBeenCalled();
});

it("手动切到下一首后，迟到的检查结果不会覆盖已挂载的地址", async () => {
  const late = Promise.withResolvers<PlaybackSourceProbe | undefined>();
  probe.mockResolvedValueOnce(undefined).mockReturnValueOnce(late.promise);
  await startQueue();
  reachPrefetchWindow();
  await vi.advanceTimersByTimeAsync(defaultProbeGapMs);
  expect(probe).toHaveBeenCalledTimes(2);

  await usePlayList.getState().next();
  expect(audio.src).toBe(primary);
  late.resolve(healthy);
  await vi.advanceTimersByTimeAsync(0);
  expect(audio.src).toBe(primary);
  expect(usePlayList.getState().getPlayItem()?.audioUrl).toBe(primary);
  expect(probe).toHaveBeenCalledTimes(2);
});

it("可用源是第十条备用时，检查完整候选列表并在切歌时直接使用", async () => {
  const backups = Array.from({ length: 10 }, (_, index) => media(`backup-${index + 1}`));
  const chosen = backups.at(-1);
  vi.mocked(getDashUrl).mockResolvedValue({
    ...nextSource,
    audioUrlCandidates: [primary, backups[0], media("foreign").replace(".bilivideo.com", ".example.org"), ...backups],
  });
  probe.mockImplementation(async url => (url === chosen ? healthy : undefined));
  await startQueue(track("b"));
  reachPrefetchWindow();
  await vi.advanceTimersByTimeAsync(10 * defaultProbeGapMs);

  expect(probe.mock.calls.map(([url]) => url)).toEqual([primary, ...backups]);
  expect(usePlayList.getState().list[1].audioUrl).toBe(chosen);
  expect(usePlayList.getState().playId).toBe("a");
  audio.onended?.(new Event("ended"));
  await vi.advanceTimersByTimeAsync(0);
  expect(getDashUrl).toHaveBeenCalledTimes(1);
  expect(audio.src).toBe(chosen);
  expect(audio.paused).toBe(false);
  expect(addToast).not.toHaveBeenCalled();
});

it("所有候选都检查完仍不可用时，保留原地址且不再额外取址", async () => {
  probe.mockResolvedValue(undefined);
  await startQueue();
  reachPrefetchWindow();
  await vi.advanceTimersByTimeAsync(10 * defaultProbeGapMs);
  reachPrefetchWindow();
  await vi.advanceTimersByTimeAsync(0);

  expect(probe.mock.calls.map(([url]) => url)).toEqual([primary, firstBackup, good]);
  expect(usePlayList.getState().list[1].audioUrl).toBe(primary);
  expect(usePlayList.getState().playId).toBe("a");
  expect(getDashUrl).not.toHaveBeenCalled();
});

it("候选源等待期间进入到期余量时，直接检查下一条有效地址", async () => {
  const now = Math.floor(Date.now() / 1000);
  vi.setSystemTime(now * 1000);
  const expiring = media("expiring", now + 301);
  probe.mockResolvedValueOnce(undefined).mockResolvedValueOnce(healthy);
  await startQueue(track("b", { ...nextSource, audioUrlCandidates: [primary, expiring, good] }));
  reachPrefetchWindow();
  await vi.advanceTimersByTimeAsync(defaultProbeGapMs);

  expect(probe.mock.calls.map(([url]) => url)).toEqual([primary, good]);
  expect(usePlayList.getState().list[1].audioUrl).toBe(good);
});

it("手动切歌后，等待中的下一笔探测不会发出", async () => {
  probe.mockResolvedValue(undefined);
  await startQueue();
  reachPrefetchWindow();
  await vi.advanceTimersByTimeAsync(defaultProbeGapMs - 1);

  await usePlayList.getState().next();
  await vi.advanceTimersByTimeAsync(defaultProbeGapMs);
  expect(probe).toHaveBeenCalledExactlyOnceWith(primary);
  expect(audio.src).toBe(primary);
});

it("歌尾暂停再继续时接着检查还没试过的候选地址", async () => {
  probe.mockResolvedValueOnce(undefined).mockResolvedValueOnce(healthy);
  await startQueue();
  reachPrefetchWindow();
  await vi.advanceTimersByTimeAsync(0);
  expect(probe).toHaveBeenCalledExactlyOnceWith(primary);

  await usePlayList.getState().togglePlay();
  expect(audio.paused).toBe(true);
  await vi.advanceTimersByTimeAsync(defaultProbeGapMs);
  reachPrefetchWindow();
  await vi.advanceTimersByTimeAsync(0);
  expect(probe).toHaveBeenCalledExactlyOnceWith(primary);

  await usePlayList.getState().togglePlay();
  reachPrefetchWindow();
  await vi.advanceTimersByTimeAsync(0);
  expect(probe.mock.calls.map(([url]) => url)).toEqual([primary, firstBackup]);
  expect(getDashUrl).not.toHaveBeenCalled();

  audio.onended?.(new Event("ended"));
  await vi.advanceTimersByTimeAsync(0);
  expect(audio.src).toBe(firstBackup);
  expect(audio.paused).toBe(false);
});

it("暂停期间返回的成功检查在继续播放时复用", async () => {
  const checked = Promise.withResolvers<PlaybackSourceProbe | undefined>();
  probe.mockResolvedValueOnce(undefined).mockReturnValueOnce(checked.promise);
  await startQueue();
  reachPrefetchWindow();
  await vi.advanceTimersByTimeAsync(defaultProbeGapMs);
  expect(probe.mock.calls.map(([url]) => url)).toEqual([primary, firstBackup]);

  await usePlayList.getState().togglePlay();
  checked.resolve(healthy);
  await vi.advanceTimersByTimeAsync(0);
  expect(usePlayList.getState().list[1].audioUrl).toBe(primary);

  await usePlayList.getState().togglePlay();
  reachPrefetchWindow();
  await vi.advanceTimersByTimeAsync(0);
  expect(usePlayList.getState().list[1].audioUrl).toBe(firstBackup);
  expect(probe).toHaveBeenCalledTimes(2);
});

it("同一曲目只在实际起播后记住主机，下次取址优先用新签名的同一路线", async () => {
  const played = good + "&sign=old";
  await startQueue(track("b", { ...nextSource, audioUrl: played }));
  await usePlayList.getState().next();
  expect(audio.src).toBe(played);
  expect(usePlayList.getState().desktopPlaybackHosts).toEqual({});
  audio.onplaying?.(new Event("playing"));
  expect(Object.values(usePlayList.getState().desktopPlaybackHosts).map(entry => entry.host)).toEqual([
    "upos-sz-mirrorhwb.bilivideo.com",
  ]);
  expect(JSON.stringify(usePlayList.getState().desktopPlaybackHosts)).not.toContain("sign=");

  const renewed = good + "&sign=new";
  vi.mocked(getDashUrl).mockResolvedValue({ ...nextSource, audioUrlCandidates: [primary, firstBackup, renewed] });
  probe.mockResolvedValue(healthy);
  await startQueue(track("b"));
  reachPrefetchWindow();
  await vi.advanceTimersByTimeAsync(0);
  expect(getDashUrl).toHaveBeenCalledTimes(1);
  expect(probe).toHaveBeenCalledExactlyOnceWith(renewed);
  await usePlayList.getState().next();
  expect(audio.src).toBe(renewed);
});

it("已记住的源不通时，确认的备用源用于切歌，随后起播才更新记忆", async () => {
  await startQueue(track("b", { ...nextSource, audioUrl: good }));
  await usePlayList.getState().next();
  audio.onplaying?.(new Event("playing"));

  probe.mockResolvedValueOnce(undefined).mockResolvedValueOnce(healthy);
  await startQueue();
  reachPrefetchWindow();
  await vi.advanceTimersByTimeAsync(defaultProbeGapMs);
  expect(probe.mock.calls.map(([url]) => url)).toEqual([good, primary]);
  expect(usePlayList.getState().list[1].audioUrl).toBe(primary);
  expect(Object.values(usePlayList.getState().desktopPlaybackHosts)[0].host).toContain("mirrorhwb");

  await usePlayList.getState().next();
  expect(audio.src).toBe(primary);
  audio.onplaying?.(new Event("playing"));
  expect(Object.values(usePlayList.getState().desktopPlaybackHosts)[0].host).toContain("estghw");
});

it("每条探测完成后重新随机取等待时长，等待中不发请求", async () => {
  const first = Promise.withResolvers<PlaybackSourceProbe | undefined>();
  const second = Promise.withResolvers<PlaybackSourceProbe | undefined>();
  probe.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise).mockResolvedValueOnce(healthy);
  await startQueue();
  reachPrefetchWindow();
  await vi.advanceTimersByTimeAsync(1600);
  expect(probe).toHaveBeenCalledExactlyOnceWith(primary);

  vi.mocked(Math.random).mockReturnValueOnce(0.1875);
  first.resolve(undefined);
  await vi.advanceTimersByTimeAsync(1374);
  expect(probe).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(probe.mock.calls.map(([url]) => url)).toEqual([primary, firstBackup]);
  await vi.advanceTimersByTimeAsync(3100);
  expect(probe).toHaveBeenCalledTimes(2);

  vi.mocked(Math.random).mockReturnValueOnce(0.8125);
  second.resolve(undefined);
  await vi.advanceTimersByTimeAsync(2624);
  expect(probe).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(probe.mock.calls.map(([url]) => url)).toEqual([primary, firstBackup, good]);
});

it("同会话收到迟到的 429 时，让手动切换后的曲目播完再停", async () => {
  const late = Promise.withResolvers<PlaybackSourceProbe | undefined>();
  probe.mockReturnValueOnce(late.promise);
  await startQueue();
  reachPrefetchWindow();
  await vi.advanceTimersByTimeAsync(0);
  expect(probe).toHaveBeenCalledExactlyOnceWith(primary);

  await usePlayList.getState().next();
  late.resolve({ httpStatus: 429, reachable: false });
  await vi.advanceTimersByTimeAsync(defaultProbeGapMs);
  expect(usePlayList.getState().playId).toBe("b");
  expect(audio.paused).toBe(false);
  audio.onended?.(new Event("ended"));
  await vi.advanceTimersByTimeAsync(0);
  expect(usePlayList.getState().playId).toBe("b");
  expect(audio.paused).toBe(true);
  expect(probe).toHaveBeenCalledTimes(1);
});

it.each([412, 429, 503])("自动切歌取址期间收到迟到的 HTTP %i 时不加载媒体，手动播放后恢复", async httpStatus => {
  const oldProbe = Promise.withResolvers<PlaybackSourceProbe | undefined>();
  const nextUrl = Promise.withResolvers<Awaited<ReturnType<typeof getDashUrl>>>();
  probe.mockReturnValueOnce(oldProbe.promise);
  vi.mocked(getDashUrl).mockReturnValueOnce(nextUrl.promise).mockResolvedValueOnce(nextSource);
  await startQueue();
  reachPrefetchWindow();
  await vi.advanceTimersByTimeAsync(0);
  expect(probe).toHaveBeenCalledExactlyOnceWith(primary);

  usePlayList.setState(state => {
    state.nextId = "c";
    state.list[2].audioUrl = undefined;
  });
  audio.onended?.(new Event("ended"));
  await vi.advanceTimersByTimeAsync(0);
  expect(usePlayList.getState().playId).toBe("c");
  expect(getDashUrl).toHaveBeenCalledTimes(1);

  oldProbe.resolve({ httpStatus, reachable: false });
  await vi.advanceTimersByTimeAsync(0);
  nextUrl.resolve(nextSource);
  await vi.advanceTimersByTimeAsync(0);
  expect(audio.getAttribute("src")).toBeNull();
  expect(audio.paused).toBe(true);
  expect(usePlayList.getState().playId).toBe("c");
  expect(addToast).toHaveBeenCalledOnce();

  await usePlayList.getState().togglePlay();
  expect(audio.src).toBe(primary);
  expect(audio.paused).toBe(false);
  expect(getDashUrl).toHaveBeenCalledTimes(2);
});

it("自动切歌正在查分集时收到 429，分集返回后不再取址", async () => {
  const oldProbe = Promise.withResolvers<PlaybackSourceProbe | undefined>();
  const pages = Promise.withResolvers<Awaited<ReturnType<typeof getPlayerPagelist>>>();
  probe.mockReturnValueOnce(oldProbe.promise);
  vi.mocked(getPlayerPagelist).mockReturnValueOnce(pages.promise);
  await startQueue();
  reachPrefetchWindow();
  await vi.advanceTimersByTimeAsync(0);
  expect(probe).toHaveBeenCalledExactlyOnceWith(primary);

  usePlayList.setState(state => {
    state.nextId = "c";
    state.list[2].cid = undefined;
    state.list[2].audioUrl = undefined;
  });
  audio.onended?.(new Event("ended"));
  await vi.advanceTimersByTimeAsync(0);
  expect(getPlayerPagelist).toHaveBeenCalledTimes(1);
  oldProbe.resolve({ httpStatus: 429, reachable: false });
  await vi.advanceTimersByTimeAsync(0);
  pages.resolve({
    code: 0,
    ttl: 1,
    message: "",
    data: [
      {
        cid: 123,
        page: 1,
        from: "vupload",
        part: "c",
        duration: 123,
        vid: "",
        weblink: "",
        dimension: { width: 0, height: 0, rotate: 0 },
        first_frame: "",
      },
    ],
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(getDashUrl).not.toHaveBeenCalled();
  expect(audio.getAttribute("src")).toBeNull();
  expect(addToast).toHaveBeenCalledOnce();
});

it("登录会话改变后，旧探测迟到的 429 不影响后续播放", async () => {
  const oldProbe = Promise.withResolvers<PlaybackSourceProbe | undefined>();
  probe.mockReturnValueOnce(oldProbe.promise);
  await startQueue();
  reachPrefetchWindow();
  await vi.advanceTimersByTimeAsync(0);
  expect(probe).toHaveBeenCalledExactlyOnceWith(primary);

  useUser.getState().clear();
  oldProbe.resolve({ httpStatus: 429, reachable: false });
  await vi.advanceTimersByTimeAsync(0);
  audio.onended?.(new Event("ended"));
  await vi.advanceTimersByTimeAsync(0);
  expect(usePlayList.getState().playId).toBe("b");
  expect(audio.src).toBe(primary);
  expect(addToast).not.toHaveBeenCalled();
});

it("只有视频播放地址时，切歌和手动重试的错误日志都不含签名地址", async () => {
  const signedUrl = media("video") + "&sign=fixture-signature";
  vi.mocked(getDashUrl).mockResolvedValue({
    audioUrl: "",
    audioUrlCandidates: [],
    videoUrl: signedUrl,
    isLossless: false,
  });
  await startQueue(track("b"));
  await usePlayList.getState().next();
  await vi.advanceTimersByTimeAsync(0);
  await usePlayList.getState().togglePlay();

  const entries = vi.mocked(log.error).mock.calls.filter(([message]) => message === "无法获取音频播放链接");
  expect(entries).toHaveLength(2);
  expect(entries[0]?.[1]).toMatchObject({ bvid: "BV_b", cid: "b", hasVideo: true, candidateCount: 0 });
  expect(JSON.stringify(entries)).not.toContain("fixture-signature");
});

it("切歌时仍在等待的 40 秒取址也计入历史，倍速下按实际剩余时间提前", async () => {
  const slow = Promise.withResolvers<Awaited<ReturnType<typeof getDashUrl>>>();
  vi.mocked(getDashUrl).mockReturnValueOnce(slow.promise).mockResolvedValueOnce(nextSource);
  await startQueue(track("b"));
  reachPrefetchWindow();
  await vi.advanceTimersByTimeAsync(25000);
  audio.onended?.(new Event("ended"));
  await vi.advanceTimersByTimeAsync(15000);
  slow.resolve(nextSource);
  await vi.advanceTimersByTimeAsync(0);
  expect(getDashUrl).toHaveBeenCalledTimes(1);
  expect(usePlayList.getState().desktopPreparationSamples.map(sample => sample.elapsedMs)).toEqual([40000]);

  usePlayList.setState({ list: [track("d", { audioUrl: media("opening") }), track("e")], playId: "d" });
  await vi.advanceTimersByTimeAsync(0);
  audio.playbackRate = 2;
  audio.currentTime = 35;
  audio.ontimeupdate?.(new Event("timeupdate"));
  await vi.advanceTimersByTimeAsync(0);
  expect(getDashUrl).toHaveBeenCalledTimes(1);
  audio.currentTime = 37;
  audio.ontimeupdate?.(new Event("timeupdate"));
  await vi.advanceTimersByTimeAsync(0);
  expect(getDashUrl).toHaveBeenCalledTimes(2);
});
