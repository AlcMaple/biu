import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Link, MemoryRouter, Route, Routes } from "react-router";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

import Share from "@/pages/share";
import { type PlayData, usePlayList } from "@/store/play-list";

const actions = vi.hoisted(() => ({
  view: vi.fn(),
  play: vi.fn(),
  openFullscreen: vi.fn(),
  suppressToast: vi.fn(),
}));

vi.mock("@/service/web-interface-view", () => ({ getWebInterfaceView: actions.view }));
vi.mock("@/store/modal", () => ({
  useModalStore: { getState: () => ({ openFullScreenPlayer: actions.openFullscreen }) },
}));
vi.mock("@/store/play-progress", () => ({
  usePlayProgress: { getState: () => ({ setCurrentTime: vi.fn() }) },
}));
vi.mock("@/store/play-list", async () => {
  const { createStore } = await import("zustand/vanilla");
  const audio = new Audio();
  const usePlayList = createStore<{
    list: PlayData[];
    playId?: string;
    isPlaying: boolean;
    getAudio: () => HTMLAudioElement;
    getPlayItem: () => PlayData | undefined;
    play: typeof actions.play;
  }>()((_, get) => ({
    list: [],
    isPlaying: false,
    getAudio: () => audio,
    getPlayItem: () => get().list.find(item => item.id === get().playId),
    play: actions.play,
  }));
  return { usePlayList, setSuppressAutoplayBlockedToast: actions.suppressToast };
});

const sharedVideo = "BV1xx411c7mD";
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  usePlayList.setState({ list: [], playId: undefined, isPlaying: false });
  actions.play.mockResolvedValue(undefined);
  actions.view.mockResolvedValue({
    code: 0,
    data: {
      bvid: sharedVideo,
      title: "分享歌曲",
      owner: { name: "UP 主", mid: 1 },
      pic: "https://cover.test/cover.png",
      pages: [{ page: 2, cid: 12, duration: 90 }],
    },
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function renderShare() {
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={[`/share/${sharedVideo}?cid=12`]}>
        <Link to="/">回到推荐</Link>
        <Routes>
          <Route path="/" element={<h1>推荐音乐</h1>} />
          <Route path="/share/:bvid" element={<Share />} />
        </Routes>
      </MemoryRouter>,
    ),
  );
  expect(host.querySelector("h1")).toHaveTextContent("分享歌曲");
  expect(actions.play).toHaveBeenCalledTimes(1);
}

function selectPlayingTrack(bvid: string, cid: string) {
  usePlayList.setState({
    list: [{ id: "current", type: "mv", title: "当前歌曲", bvid, cid }],
    playId: "current",
    isPlaying: true,
  });
}

function audioPlaying() {
  usePlayList.getState().getAudio().dispatchEvent(new Event("playing"));
}

test("离开分享页后，分享曲目迟到的起播不会展开全屏", async () => {
  await renderShare();
  await act(async () => host.querySelector<HTMLAnchorElement>('a[href="/"]')?.click());
  expect(host.querySelector("h1")).toHaveTextContent("推荐音乐");

  act(() => {
    selectPlayingTrack(sharedVideo, "12");
    audioPlaying();
  });

  expect(actions.openFullscreen).not.toHaveBeenCalled();
  expect(actions.suppressToast).toHaveBeenLastCalledWith(false);
});

test.each([
  { description: "其他视频", bvid: "BV1ab411c7mD", cid: "12" },
  { description: "同视频的其他分集", bvid: sharedVideo, cid: "11" },
])("$description 起播时，当前分享页不会展开全屏", async ({ bvid, cid }) => {
  await renderShare();

  act(() => {
    selectPlayingTrack(bvid, cid);
    audioPlaying();
  });

  expect(actions.openFullscreen).not.toHaveBeenCalled();
});

test("分享的目标分集真正起播后只展开一次全屏", async () => {
  await renderShare();
  act(() => selectPlayingTrack(sharedVideo, "12"));
  expect(actions.openFullscreen).not.toHaveBeenCalled();

  act(() => {
    audioPlaying();
    audioPlaying();
  });

  expect(actions.openFullscreen).toHaveBeenCalledTimes(1);
  expect(actions.suppressToast).toHaveBeenLastCalledWith(false);
});
