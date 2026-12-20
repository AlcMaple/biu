import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getDashUrl } from "@/common/utils/audio";
import { audio, usePlayList } from "@/store/play-list";
import { usePlayProgress } from "@/store/play-progress";

const { readStatus } = vi.hoisted(() => ({
  readStatus: vi.fn<() => Promise<PlaybackMediaStatus | undefined>>(),
}));

vi.mock("@/platform", async importOriginal => {
  const actual = await importOriginal<typeof import("@/platform")>();
  return {
    ...actual,
    default: { ...actual.default, getPlaybackMediaStatus: readStatus },
    isElectron: true,
    isWeb: false,
  };
});

vi.mock("@heroui/react", () => ({ addToast: vi.fn() }));
vi.mock("@/store/play-ranking", () => ({ recordPlayCount: vi.fn() }));
vi.mock("@/common/utils/audio", () => ({
  getDashUrl: vi.fn(),
  getAudioUrl: vi.fn(),
  isUrlValid: (url?: string) => Boolean(url),
  isResourceGoneCode: () => false,
}));

const primary = "https://primary.bilivideo.com/audio.m4s";
const backup = "https://backup.bilivideo.com/audio.m4s";
const position = 65.27;
const interrupted: PlaybackMediaStatus = { httpStatus: 206, netError: "net::ERR_CONNECTION_RESET" };

function waitForBuffer() {
  audio.onwaiting?.(new Event("waiting"));
}

describe("桌面播放中断流", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    usePlayList.getState().clear();
    await usePlayList.getState().togglePlay();
    await usePlayList.getState().init();
    usePlayList.setState({
      playId: "current",
      list: [
        {
          id: "current",
          type: "mv",
          title: "Current song",
          duration: 240,
          cover: "/cover.png",
          audioUrl: primary,
          audioUrlCandidates: [primary, backup],
        },
        {
          id: "next",
          type: "mv",
          title: "Next song",
          duration: 240,
          cover: "/cover.png",
          audioUrl: "https://next.bilivideo.com/audio.m4s",
        },
      ],
    });
    await vi.advanceTimersByTimeAsync(0);
    audio.onplaying?.(new Event("playing"));
    audio.currentTime = position;
    Object.assign(audio, { error: null, readyState: 2, networkState: 2, seeking: false });
  });

  afterEach(() => {
    usePlayList.getState().clear();
    vi.useRealTimers();
  });

  it("已经收到 206 的连接仍可断开，进度停滞后直接从备用源续播", async () => {
    readStatus.mockResolvedValue(interrupted);
    waitForBuffer();
    await vi.advanceTimersByTimeAsync(1000);
    expect(audio.src).toBe(primary);

    await vi.advanceTimersByTimeAsync(250);
    expect(readStatus).toHaveBeenCalledExactlyOnceWith(primary);
    await vi.advanceTimersByTimeAsync(999);
    expect(audio.src).toBe(primary);
    await vi.advanceTimersByTimeAsync(1);
    expect(audio.src).toBe(backup);
    expect(getDashUrl).not.toHaveBeenCalled();
    audio.currentTime = 0;
    audio.dispatchEvent(new Event("loadedmetadata"));
    expect(audio.currentTime).toBe(position);
    expect(usePlayList.getState().playId).toBe("current");
  });

  it("首轮仍在加载就继续等，长超时会读取后来出现的连接错误", async () => {
    readStatus.mockResolvedValueOnce({ httpStatus: 206 }).mockResolvedValue(interrupted);
    waitForBuffer();
    await vi.advanceTimersByTimeAsync(11_999);
    expect(audio.src).toBe(primary);
    expect(readStatus).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1001);
    expect(audio.src).toBe(backup);
    expect(readStatus).toHaveBeenCalledTimes(2);
  });

  it("等待期间播放进度已经前进就保留原播放源", async () => {
    readStatus.mockResolvedValue(interrupted);
    waitForBuffer();
    await vi.advanceTimersByTimeAsync(1000);
    audio.currentTime += 0.5;

    await vi.advanceTimersByTimeAsync(500);
    expect(readStatus).not.toHaveBeenCalled();
    expect(audio.src).toBe(primary);
  });

  it("暂停后返回的连接状态不会再触发换源", async () => {
    const status = Promise.withResolvers<PlaybackMediaStatus>();
    readStatus.mockReturnValue(status.promise);
    waitForBuffer();
    await vi.advanceTimersByTimeAsync(1500);
    expect(readStatus).toHaveBeenCalledTimes(1);

    await usePlayList.getState().togglePlay();
    status.resolve(interrupted);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(audio.paused).toBe(true);
    expect(audio.src).toBe(primary);
    expect(getDashUrl).not.toHaveBeenCalled();
  });

  it.each([412, 429, 503])("状态为 HTTP %i 时直接暂停并保留断点", async httpStatus => {
    readStatus.mockResolvedValue({ httpStatus });
    waitForBuffer();
    await vi.advanceTimersByTimeAsync(1500);
    expect(audio.paused).toBe(true);
    expect(audio.src).toBe(primary);
    expect(usePlayList.getState().playId).toBe("current");
    expect(usePlayProgress.getState().currentTime).toBe(position);
    expect(getDashUrl).not.toHaveBeenCalled();
  });
});
