import { addToast } from "@heroui/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getDashUrl } from "@/common/utils/audio";
import { InvalidMediaRange } from "@/common/utils/media-byte-stream";
import * as mediaSource from "@/common/utils/media-source";
import { getWebInterfaceView } from "@/service/web-interface-view";
import { audio, refreshCurrentAudioSource, usePlayList, type PlayData } from "@/store/play-list";
import { usePlayProgress } from "@/store/play-progress";
import { BILIBILI_MEDIA_SOURCE_REJECTED_HEADER, BILIBILI_MEDIA_TOKEN_MISS_HEADER } from "@shared/bilibili-web-proxy";

vi.mock("@heroui/react", () => ({ addToast: vi.fn() }));
vi.mock("@/platform/web-log-transport", () => ({ reportWebLog: vi.fn(), installWebLogTransport: vi.fn() }));
vi.mock("@/common/utils/audio", () => ({
  getDashUrl: vi.fn(),
  getAudioUrl: vi.fn(),
  isUrlValid: (url?: string) => Boolean(url),
  isResourceGoneCode: (code?: number) => code === -404,
}));
vi.mock("@/service/web-interface-view", () => ({ getWebInterfaceView: vi.fn() }));

const mediaUrl = (name: string) => "/__biu_proxy/bilibili/media/" + name.padEnd(32, "_");
const primary = mediaUrl("primary");
const backup = mediaUrl("backup");
const fresh = mediaUrl("fresh");
const next = mediaUrl("next");
const segmentBase = { initializationEnd: 933, indexStart: 934, indexEnd: 1481 };
const track = (id: string, url: string, audioUrlCandidates?: string[]): PlayData => ({
  id,
  type: "mv",
  bvid: `BV-${id}`,
  cid: "1",
  title: id,
  cover: "/cover.png",
  duration: 140,
  audioUrl: url,
  audioUrlCandidates,
});
let status: number;
let tokenMiss: boolean;
let probeClock = 0;
const probe = vi.fn<typeof fetch>(
  async () =>
    new Response(null, {
      status,
      headers: tokenMiss ? { [BILIBILI_MEDIA_TOKEN_MISS_HEADER]: "1" } : {},
    }),
);
const mediaError = () => {
  Object.defineProperty(audio, "error", {
    configurable: true,
    value: { code: MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED, message: "MEDIA_ELEMENT_ERROR: Format error" },
  });
  audio.onerror?.(new Event("error"));
};

function mockMse() {
  vi.spyOn(mediaSource, "shouldUseMediaSource").mockReturnValue(true);
  return vi.spyOn(mediaSource, "attachMediaSourceAudio").mockImplementation((element, url) => {
    element.src = "blob:mounted-media";
    return { url, abort: vi.fn() };
  });
}

describe("播放源故障恢复", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    probeClock += 120_000;
    await vi.advanceTimersByTimeAsync(probeClock);
    vi.stubGlobal("fetch", probe);
    status = 206;
    tokenMiss = false;
    usePlayList.getState().clear();
    await usePlayList.getState().togglePlay();
    await usePlayList.getState().init();
    audio.currentTime = 0;
    Object.defineProperty(audio, "error", { configurable: true, value: null });
  });

  afterEach(() => {
    usePlayList.getState().clear();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("同一次挂载的 error 和 play 拒绝只触发一次恢复，有效备用地址先续播", async () => {
    vi.mocked(getDashUrl).mockResolvedValue({ audioUrl: fresh, isLossless: false });
    const play = audio.play.bind(audio);
    vi.spyOn(audio, "play").mockImplementation(async () => {
      await play();
      if (audio.src === primary) {
        audio.currentTime = 60.84;
        audio.ontimeupdate?.(new Event("timeupdate"));
        mediaError();
        throw new DOMException("Failed to load because no supported source was found.", "NotSupportedError");
      }
    });
    usePlayList.setState({ list: [track("a", primary, [primary, backup]), track("b", next)], playId: "a" });
    await vi.advanceTimersByTimeAsync(5000);

    expect(probe.mock.calls.map(([url]) => url).filter(url => url === primary || url === backup)).toEqual([primary]);
    expect(getDashUrl).not.toHaveBeenCalled();
    expect(audio.src).toBe(backup);
    audio.currentTime = 0;
    audio.dispatchEvent(new Event("loadedmetadata"));
    expect(audio.currentTime).toBe(60.84);
    expect(usePlayList.getState().playId).toBe("a");
  });

  it.each([false, true])("媒体 404 按 token 状态选择恢复动作（token 失效：%s）", async missingToken => {
    status = 404;
    tokenMiss = missingToken;
    vi.mocked(getDashUrl).mockResolvedValue({ audioUrl: fresh, isLossless: false });
    usePlayList.setState({ list: [track("a", primary, [primary, backup])], playId: "a" });
    mediaError();
    await vi.advanceTimersByTimeAsync(5000);

    expect(getDashUrl).toHaveBeenCalledTimes(missingToken ? 1 : 0);
    expect(audio.src).toBe(missingToken ? fresh : backup);
  });

  it.each(["原生", "iPhone 分段"])("%s播放跳过被 BFF 拒绝的源并保留断点", async mode => {
    const attach = mode === "原生" ? undefined : mockMse();
    usePlayList.setState({ list: [track("a", primary, [primary, backup])], playId: "a" });
    audio.currentTime = 60.84;

    const rejected = new Response(null, { status: 422, headers: { [BILIBILI_MEDIA_SOURCE_REJECTED_HEADER]: "1" } });
    if (attach) {
      const options = attach.mock.calls[0][2];
      options?.onError?.(new mediaSource.MediaFetchError(rejected.status));
    } else {
      probe.mockResolvedValueOnce(rejected);
      mediaError();
    }
    await vi.advanceTimersByTimeAsync(4000);

    expect(getDashUrl).not.toHaveBeenCalled();
    expect(usePlayList.getState().getPlayItem()?.audioUrl).toBe(backup);
    if (attach) {
      expect(attach).toHaveBeenLastCalledWith(audio, backup, expect.objectContaining({ startTime: 60.84 }));
    } else {
      audio.currentTime = 0;
      audio.dispatchEvent(new Event("loadedmetadata"));
      expect(audio.currentTime).toBe(60.84);
    }
  });

  it("Web 歌尾只检查同源候选，跳过被拒绝的源并切到已确认的备用源", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.25);
    probe
      .mockResolvedValueOnce(new Response(null, { status: 422 }))
      .mockResolvedValueOnce(
        new Response(new Uint8Array([1]), { status: 206, headers: { "Content-Range": "bytes 0-0/9" } }),
      );
    usePlayList.setState({
      list: [track("a", primary), track("b", next, [next, "https://media.example.com/track", backup, fresh])],
      playId: "a",
    });

    audio.currentTime = 101;
    audio.ontimeupdate?.(new Event("timeupdate"));
    await vi.advanceTimersByTimeAsync(1499);
    expect(probe.mock.calls).toEqual([
      [next, expect.objectContaining({ credentials: "same-origin", headers: { Range: "bytes=0-0" } })],
    ]);
    await vi.advanceTimersByTimeAsync(1);
    expect(probe.mock.calls.map(([url]) => url)).toEqual([next, backup]);
    expect(audio.src).toBe(primary);

    audio.onended?.(new Event("ended"));
    expect(usePlayList.getState().playId).toBe("b");
    expect(audio.src).toBe(backup);
    expect(getDashUrl).not.toHaveBeenCalled();
  });

  it.each([412, 429, 503])("Web 提前检查收到 HTTP %i 后停止检查，上一首播完后暂停", async httpStatus => {
    probe.mockResolvedValueOnce(new Response(null, { status: httpStatus }));
    usePlayList.setState({ list: [track("a", primary), track("b", next, [next, backup])], playId: "a" });
    audio.currentTime = 101;
    audio.ontimeupdate?.(new Event("timeupdate"));
    await vi.advanceTimersByTimeAsync(3500);
    expect(probe.mock.calls.map(([url]) => url)).toEqual([next]);
    expect(audio.paused).toBe(false);

    audio.onended?.(new Event("ended"));
    expect(audio.paused).toBe(true);
    expect(usePlayList.getState().playId).toBe("a");
  });

  it("iOS 首次取址和拖到缓冲区外时使用选中音轨的分段索引", async () => {
    const mse = mockMse();
    vi.mocked(getDashUrl).mockResolvedValue({ audioUrl: primary, audioSegmentBase: segmentBase, isLossless: false });
    usePlayList.setState({ list: [{ ...track("a", primary), audioUrl: undefined }], playId: "a" });
    await vi.advanceTimersByTimeAsync(0);
    expect(mse).toHaveBeenLastCalledWith(audio, primary, expect.objectContaining({ segmentBase }));

    usePlayList.getState().seek(60.84);
    await vi.advanceTimersByTimeAsync(500);
    expect(mse).toHaveBeenLastCalledWith(audio, primary, expect.objectContaining({ segmentBase, startTime: 60.84 }));
    expect(getDashUrl).toHaveBeenCalledTimes(1);
  });

  it("精确续播还只有初始化数据时断流，保留待恢复的位置", async () => {
    const mse = mockMse();
    vi.mocked(getDashUrl).mockResolvedValue({ audioUrl: fresh, audioSegmentBase: segmentBase, isLossless: false });
    usePlayList.setState({ list: [track("a", primary)], playId: "a" });
    audio.currentTime = 60.84;
    expect(await refreshCurrentAudioSource()).toBe(true);

    const readyState = Object.getOwnPropertyDescriptor(audio, "readyState");
    Object.defineProperty(audio, "readyState", { configurable: true, value: 1 });
    try {
      audio.currentTime = 0;
      mse.mock.lastCall?.[2]?.onError?.(new mediaSource.MediaFetchError(503));
      expect(usePlayProgress.getState().currentTime).toBe(60.84);
      expect(usePlayList.getState().playId).toBe("a");
      expect(getDashUrl).toHaveBeenCalledTimes(1);
    } finally {
      if (readyState) Object.defineProperty(audio, "readyState", readyState);
      else Reflect.deleteProperty(audio, "readyState");
    }
  });

  it("旧换源请求在用户切走再切回时不能覆盖当前挂载", async () => {
    let finish: (value: { audioUrl: string; isLossless: boolean }) => void = () => undefined;
    const request = new Promise<{ audioUrl: string; isLossless: boolean }>(resolve => {
      finish = resolve;
    });
    vi.mocked(getDashUrl).mockReturnValue(request);
    usePlayList.setState({ list: [track("a", primary), track("b", next)], playId: "a" });
    mediaError();
    await vi.advanceTimersByTimeAsync(5000);
    expect(getDashUrl).toHaveBeenCalledTimes(1);

    usePlayList.setState({ playId: "b" });
    usePlayList.setState({ playId: "a" });
    const signal = vi.mocked(getDashUrl).mock.calls[0][3]?.signal;
    expect(signal?.aborted).toBe(true);
    finish({ audioUrl: fresh, isLossless: false });
    await vi.advanceTimersByTimeAsync(5000);
    expect(audio.src).toBe(primary);
  });

  it("iOS 分段播放验证备用镜像之后，记录真实在播地址但不重挂", () => {
    const attach = mockMse();
    usePlayList.setState({ list: [track("a", primary, [primary, backup])], playId: "a" });
    const options = attach.mock.calls[0][2];
    expect(options?.nextMirror?.(primary)).toBe(backup);
    options?.onMirrorReady?.(backup);

    expect(audio.src).toBe("blob:mounted-media");
    expect(usePlayList.getState().getPlayItem()?.audioUrl).toBe(backup);
    expect(attach).toHaveBeenCalledTimes(1);
    expect(getDashUrl).not.toHaveBeenCalled();
  });

  it("备用镜像无法按字节拼接时，独立挂载并从原播放时间恢复", async () => {
    const attach = mockMse();
    const expiring = mediaUrl("near-expiry") + "?e=" + (Math.floor(Date.now() / 1000) + 60);
    usePlayList.setState({ list: [track("a", primary, [primary, expiring, backup]), track("b", next)], playId: "a" });
    audio.currentTime = 65.27;
    const options = attach.mock.calls[0][2];
    expect(options?.nextMirror?.(primary)).toBe(backup);
    options?.onError?.(new InvalidMediaRange("续流接缝的音频内容已变化"));
    await vi.advanceTimersByTimeAsync(3000);

    expect(attach.mock.calls[1][1]).toBe(backup);
    expect(attach.mock.calls[1][2]?.startTime).toBe(65.27);
    expect(usePlayList.getState().playId).toBe("a");
    expect(getDashUrl).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
  });

  it("iOS 分段请求收到令牌失效响应，直接新取址并保留断点", async () => {
    const attach = mockMse();
    vi.mocked(getDashUrl).mockResolvedValue({ audioUrl: fresh, isLossless: false });
    usePlayList.setState({ list: [track("a", primary, [primary, backup])], playId: "a" });
    audio.currentTime = 60.84;
    attach.mock.calls[0][2]?.onError?.(new mediaSource.MediaFetchError(404, true));
    await vi.advanceTimersByTimeAsync(3000);

    expect(attach.mock.calls[1][1]).toBe(fresh);
    expect(attach.mock.calls[1][2]?.startTime).toBe(60.84);
    expect(getDashUrl).toHaveBeenCalledTimes(1);
    expect(probe).not.toHaveBeenCalled();
  });

  it("换源用尽后留在当前歌曲的断点，用户可以再次播放", async () => {
    vi.mocked(getDashUrl).mockResolvedValue({ audioUrl: primary, isLossless: false });
    usePlayList.setState({ list: [track("a", primary), track("b", next)], playId: "a" });
    audio.currentTime = 60.84;
    audio.ontimeupdate?.(new Event("timeupdate"));
    mediaError();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(getDashUrl).toHaveBeenCalledTimes(1);
    expect(getWebInterfaceView).not.toHaveBeenCalled();
    expect(usePlayList.getState().playId).toBe("a");
    expect(usePlayList.getState().list).toHaveLength(2);
    expect(usePlayList.getState().isPlaying).toBe(false);
    expect(usePlayProgress.getState().currentTime).toBe(60.84);
    expect(vi.mocked(addToast).mock.calls.some(([toast]) => String(toast.title).includes("断点"))).toBe(true);

    await usePlayList.getState().togglePlay();
    audio.currentTime = 0;
    audio.dispatchEvent(new Event("loadedmetadata"));
    expect(audio.currentTime).toBe(60.84);
    expect(usePlayList.getState().isPlaying).toBe(true);
  });
});
