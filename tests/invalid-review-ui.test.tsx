import { act } from "react";
import { createRoot } from "react-dom/client";

import { vi, expect, it } from "vitest";

import { autoReplaceFolder } from "@/common/utils/replace-invalid";
import InvalidLogModal from "@/components/invalid-log";
import ManualSearchModal from "@/components/invalid-log/manual-search";
import platform from "@/platform";
import { getReplacementParts, lookupReplacements, searchVideoPage, verifyReplacement } from "@/service/lyrics-align";
import { useLocalFavItemsStore as store } from "@/store/local-fav-items";
import { usePlaylistSession } from "@/store/playlist-session";
vi.mock("@/common/hooks/use-responsive", () => ({
  useIsMobileLayout: vi.fn(() => window.innerWidth <= 767),
  useIsTabletLayout: vi.fn(() => false),
}));
vi.mock("@/platform", () => ({
  log: console,
  isWeb: true,
  default: { getStore: vi.fn(), setStore: vi.fn(), openExternal: vi.fn() },
}));
vi.mock("@/service/lyrics-align", () => ({
  getReplacementParts: vi.fn(),
  lookupReplacements: vi.fn(),
  verifyReplacement: vi.fn(),
  searchVideoPage: vi.fn(),
}));
const original = {
  rid: 1,
  bvid: "BV1xx411c7mD",
  type: 2,
  title: "周杰伦《晴天》",
  duration: 260,
  invalid: true,
  fav_time: 1,
};
const wrong = {
  bvid: "BV17x411w7KC",
  aid: 170001,
  cid: "22",
  page: 2,
  title: "晴天 - 周杰伦",
  partTitle: "P2",
  duration: 260,
  lyricsHash: "1234567890abcdef",
  approvedAt: 1,
};
const click = async (label: string) => {
  const button = Array.from(document.querySelectorAll("button")).find(b => b.textContent === label);
  expect(button, label).toBeTruthy();
  await act(async () => button!.click());
};
it.each([390, 1280])("宽度 %i：误排第一不写，手搜点选仅送审，逐首确认才写", async width => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("innerWidth", width);
  const root = createRoot(document.createElement("div"));
  try {
    usePlaylistSession.setState({ mid: 1, ready: true });
    store.setState({ folderItems: { 1: [original] }, replaceLogs: {} });
    vi.mocked(lookupReplacements).mockResolvedValue([[wrong]]);
    vi.mocked(verifyReplacement)
      .mockClear()
      .mockImplementation(async c => ({ ...c, cid: "44", page: 1 }));
    vi.mocked(searchVideoPage)
      .mockClear()
      .mockResolvedValue({
        list: [{ aid: 455017605, bvid: "BV1Q541167Qg", author: "UP", duration: "4:20", title: "手选投稿" }],
        numPages: 1,
      });
    vi.mocked(getReplacementParts).mockResolvedValue([
      {
        aid: 455017605,
        bvid: "BV1Q541167Qg",
        ownerName: "UP",
        duration: 260,
        title: "手选投稿",
        cid: "44",
        page: 1,
        pageCount: 1,
      },
    ]);
    await autoReplaceFolder(1);
    const review = <InvalidLogModal isOpen folderId={1} onManualSearch={vi.fn()} onClose={vi.fn()} />;
    await act(async () => root.render(review));
    expect(document.body.textContent).toContain("待确认");
    expect(document.body.textContent).toContain("搜索");
    expect(document.body.textContent).not.toContain("自己搜索");
    expect(document.body.textContent?.includes("在 B 站打开")).toBe(width >= 768);
    if (width < 768) await click("更多");
    await click("在 B 站打开");
    expect(platform.openExternal).toHaveBeenLastCalledWith("https://www.bilibili.com/video/BV17x411w7KC?p=2");
    if (width >= 768) await click("更多");
    expect(document.body.textContent?.match(/在 B 站打开/g)).toHaveLength(1);
    await click("暂不替换");
    await act(async () =>
      root.render(<ManualSearchModal folderId={1} target={original} onClose={vi.fn()} onReview={vi.fn()} />),
    );
    expect(searchVideoPage).not.toHaveBeenCalled();
    await click("搜索 B 站");
    expect(searchVideoPage).toHaveBeenCalledTimes(1);
    await click("选择此版本");
    await act(async () => root.render(review));
    expect(document.querySelectorAll("img")).toHaveLength(0);
    expect(store.getState().folderItems[1]).toEqual([original]);
    expect(verifyReplacement).not.toHaveBeenCalled();
    if (width < 768) await click("更多");
    await click("在 B 站打开");
    expect(platform.openExternal).toHaveBeenLastCalledWith("https://www.bilibili.com/video/BV1Q541167Qg");
    await click("替换");
    expect(store.getState().folderItems[1][0].title).toBe("手选投稿");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

vi.mock("@/common/utils/audio", () => ({ getDashUrl: vi.fn() }));
vi.mock("@/store/play-list", async () => {
  const { create } = await import("zustand");
  return {
    audio: new Audio(),
    usePlayList: create(() => ({ list: [], init: vi.fn(), duration: 0, isPlaying: false })),
  };
});
vi.mock("@/store/heartbeat", () => ({ restoreSession: vi.fn() }));
vi.mock("@/store/settings", () => ({ useSettings: vi.fn(() => 100) }));
vi.mock("@/store/user", () => ({ useUser: vi.fn() }));
vi.mock("@/store/modal", () => ({ useModalStore: vi.fn(() => vi.fn()) }));
vi.mock("@/components/music-play-mode", () => ({ default: () => null }));
vi.mock("@/components/open-playlist-drawer-button", () => ({ default: () => null }));
vi.mock("@/components/sleep-timer", () => ({ default: () => null }));
vi.mock("@/components/image", () => ({ default: () => null }));
vi.mock("@/components/music-fav-button", () => ({ default: () => null }));
vi.mock("@/components/music-thumb", () => ({ default: () => null }));
vi.mock("@/layout/playbar/right", () => ({ default: () => null }));
vi.mock("@/common/utils/audio-graph", () => ({ setVolumeBoost: vi.fn() }));

it("试听指定分 P 不改歌单，换一个原位更新并停止试听，关闭后丢弃迟到的音源", async () => {
  const { getDashUrl } = await import("@/common/utils/audio");
  const { audio } = await import("@/store/play-list");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  const play = vi.spyOn(Audio.prototype, "play");
  try {
    usePlaylistSession.setState({ mid: 1, ready: true });
    store.setState({ folderItems: { 1: [original] }, replaceLogs: {} });
    const next = { ...wrong, cid: "23", title: "晴天 - 周杰伦｜高清版" };
    vi.mocked(lookupReplacements).mockResolvedValue([[wrong, next]]);
    await autoReplaceFolder(1);
    const first = store.getState().replaceLogs[1][0];
    const prefix = { ...first, id: "other", proposal: undefined, paused: true };
    store.setState({ replaceLogs: { 1: [prefix, first] } });
    const view = (open: boolean) => (
      <InvalidLogModal isOpen={open} folderId={1} onManualSearch={vi.fn()} onClose={vi.fn()} />
    );
    await act(async () => root.render(view(true)));
    const body = document.querySelector('[role="dialog"]')!;
    body.scrollTop = 140;
    vi.mocked(getDashUrl).mockResolvedValue({ audioUrl: "/media/sample", isLossless: false });
    await audio.play();
    await click("试听");
    expect(getDashUrl).toHaveBeenCalledWith(wrong.bvid, "22", "high", { signal: expect.any(AbortSignal) });
    expect(audio.paused).toBe(true);
    const preview = play.mock.instances.at(-1) as unknown as HTMLAudioElement;
    expect(preview.paused).toBe(false);
    expect(store.getState().folderItems[1]).toEqual([original]);
    await click("换一个");
    expect(preview.paused).toBe(true);
    expect(preview.src).toBe("");
    expect(store.getState().replaceLogs[1].map(l => l.id)).toEqual(["other", first.id]);
    expect(store.getState().replaceLogs[1][1].proposal?.cid).toBe("23");
    expect(body.scrollTop).toBe(140);
    let finish!: () => void;
    vi.mocked(getDashUrl).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finish = () => resolve({ audioUrl: "/media/late", isLossless: false });
        }),
    );
    await click("试听");
    await act(async () => root.render(view(false)));
    await act(async () => finish());
    expect(play).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    play.mockRestore();
    vi.unstubAllGlobals();
  }
});

it("搜索合集先选分集，返回不改收藏，试听和替换均只使用 OP", async () => {
  const { getDashUrl } = await import("@/common/utils/audio");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  try {
    usePlaylistSession.setState({ mid: 1, ready: true });
    store.setState({ folderItems: { 1: [original] }, replaceLogs: {} });
    const video = { bvid: wrong.bvid, aid: wrong.aid, title: "OP & ED 合集" };
    const op = { ...video, pageCount: 2, page: 1, cid: "11", duration: 250, partTitle: "OP" };
    const ed = { ...video, pageCount: 2, page: 2, cid: "12", duration: 241, partTitle: "ED" };
    vi.mocked(searchVideoPage).mockResolvedValue({ list: [{ ...video, author: "UP", duration: "8:11" }], numPages: 1 });
    vi.mocked(getReplacementParts).mockClear().mockResolvedValue([op, ed]);
    vi.mocked(verifyReplacement).mockClear().mockResolvedValue(op);
    vi.mocked(getDashUrl).mockClear().mockResolvedValue({ audioUrl: "/media/op", isLossless: false });
    await act(async () =>
      root.render(<ManualSearchModal folderId={1} target={original} onClose={vi.fn()} onReview={vi.fn()} />),
    );
    await click("搜索 B 站");
    expect(getReplacementParts).not.toHaveBeenCalled();
    await click("选择此版本");
    expect(document.body.textContent).toContain("选择分集");
    expect(document.body.textContent).toContain("P2ED04:01");
    await click("返回搜索结果");
    expect(store.getState().replaceLogs[1]).toBeUndefined();
    await click("选择此版本");
    await click("P1OP04:10");
    expect(store.getState().replaceLogs[1][0].proposal).toEqual(op);
    await act(async () =>
      root.render(<InvalidLogModal isOpen folderId={1} onClose={vi.fn()} onManualSearch={vi.fn()} />),
    );
    await click("试听");
    expect(getDashUrl).toHaveBeenCalledWith(video.bvid, "11", "high", { signal: expect.any(AbortSignal) });
    expect(store.getState().folderItems[1]).toEqual([original]);
    await click("替换");
    expect(verifyReplacement).toHaveBeenCalledWith(op);
    expect(document.body.textContent).toContain("已替换");
    expect(document.body.textContent).toContain("当前");
    expect(store.getState().folderItems[1]).toMatchObject([
      { rid: "11", cid: "11", page: 1, partTitle: "OP", duration: 250 },
    ]);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it.each([390, 1280])("宽度 %i：推荐切到 P1，原播放栏同步暂停、进度和停止", async width => {
  const { getDashUrl } = await import("@/common/utils/audio");
  const { useReplacementPreview } = await import("@/store/replacement-preview");
  const { togglePreview } = await import("@/components/invalid-log/use-preview");
  const { default: PlayBar } = await import("@/layout/playbar");
  const { MemoryRouter } = await import("react-router");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("innerWidth", width);
  const root = createRoot(document.createElement("div"));
  const play = vi.spyOn(Audio.prototype, "play");
  try {
    usePlaylistSession.setState({ mid: 1, ready: true });
    store.setState({ folderItems: { 1: [original] }, replaceLogs: {} });
    vi.mocked(lookupReplacements).mockResolvedValue([[wrong]]);
    const op = {
      bvid: wrong.bvid,
      aid: wrong.aid,
      title: wrong.title,
      cid: "11",
      page: 1,
      partTitle: "OP",
      duration: 250,
      pageCount: 2,
    };
    vi.mocked(getReplacementParts).mockResolvedValue([op, { ...op, cid: "22", page: 2, partTitle: "ED" }]);
    vi.mocked(getDashUrl).mockResolvedValue({ audioUrl: "/media/op", isLossless: false });
    await autoReplaceFolder(1);
    await act(async () =>
      root.render(
        <>
          <InvalidLogModal folderId={1} isOpen onClose={vi.fn()} onManualSearch={vi.fn()} />
          <MemoryRouter>
            <PlayBar />
          </MemoryRouter>
        </>,
      ),
    );
    await click("选集");
    await click("P1OP04:10");
    const selected = store.getState().replaceLogs[1][0];
    expect(selected.proposal).toEqual(op);
    await act(async () => togglePreview(selected));
    const sound = play.mock.instances.at(-1) as unknown as HTMLAudioElement;
    const bar = useReplacementPreview.getState().host!;
    expect(bar.querySelector('[aria-label="上一首"]')).toBeTruthy();
    expect(bar.querySelector('[aria-label="下一首"]')).toBeTruthy();
    expect(bar.textContent).toContain("OP");
    expect(getDashUrl).toHaveBeenLastCalledWith(op.bvid, "11", "high", { signal: expect.any(AbortSignal) });
    await act(async () => {
      sound.currentTime = 31;
      sound.ontimeupdate?.(new Event("timeupdate"));
    });
    if (width > 767) expect(bar.textContent).toContain("00:31");
    expect(bar.querySelector("input[type=range]")?.getAttribute("value")).toBe("31");
    await act(async () => bar.querySelector<HTMLButtonElement>('[aria-label="暂停"]')!.click());
    expect(sound.paused).toBe(true);
    await click("继续");
    expect(sound.paused).toBe(false);
    await act(async () => useReplacementPreview.getState().active?.seek(61));
    expect(sound.currentTime).toBe(61);
    await act(async () => bar.querySelector<HTMLButtonElement>('[aria-label="结束试听"]')!.click());
    expect(sound.paused).toBe(true);
    expect(store.getState().folderItems[1]).toEqual([original]);
  } finally {
    await act(async () => root.unmount());
    play.mockRestore();
    vi.unstubAllGlobals();
  }
});
