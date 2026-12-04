import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

import Share from "@/pages/share";

const actions = vi.hoisted(() => ({
  getDetails: vi.fn(),
  play: vi.fn(),
  setProgress: vi.fn(),
  openPlayer: vi.fn(),
  suppressBlockedToast: vi.fn(),
}));

vi.mock("@/service/web-interface-view", () => ({ getWebInterfaceView: actions.getDetails }));
vi.mock("@/store/modal", () => ({
  useModalStore: { getState: () => ({ openFullScreenPlayer: actions.openPlayer }) },
}));
vi.mock("@/store/play-progress", () => ({
  usePlayProgress: { getState: () => ({ setCurrentTime: actions.setProgress }) },
}));
vi.mock("@/store/play-list", () => {
  const audio = new Audio();
  return {
    usePlayList: {
      getState: () => ({ play: actions.play, getAudio: () => audio, getPlayItem: () => undefined }),
      subscribe: () => () => undefined,
    },
    setSuppressAutoplayBlockedToast: actions.suppressBlockedToast,
  };
});

const bvid = "BV1xx411c7mD";
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  actions.play.mockResolvedValue(undefined);
  actions.getDetails.mockResolvedValue({
    code: 0,
    data: {
      bvid,
      title: "分享视频",
      pic: "https://cover.test/cover.png",
      owner: { name: "UP 主", mid: 1 },
      pages: [
        { page: 1, cid: 11, duration: 80 },
        { page: 2, cid: 12, duration: 90 },
        { page: 3, cid: 13, duration: 100 },
      ],
    },
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function openShare(query: string) {
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={[`/share/${bvid}${query}`]}>
        <Routes>
          <Route path="/share/:bvid" element={<Share />} />
        </Routes>
      </MemoryRouter>,
    );
  });
}

test.each(["?cid=99", "?p=9", "?cid=99&p=9"])("分享分集找不到时保持当前播放进度 %s", async query => {
  await openShare(query);

  expect(host).toHaveTextContent("找不到链接指定的分集，请向分享的人确认链接");
  expect(host).toHaveTextContent("去首页逛逛");
  expect(actions.play).not.toHaveBeenCalled();
  expect(actions.setProgress).not.toHaveBeenCalled();
  expect(actions.openPlayer).not.toHaveBeenCalled();
  expect(actions.suppressBlockedToast).not.toHaveBeenCalled();
});

test.each([
  ["", "11"],
  ["?from=分享", "11"],
  ["?p=3", "13"],
  ["?cid=12&p=3", "12"],
  ["?cid=99&p=2", "12"],
])("有效分享 %s 起播分集 %s", async (query, cid) => {
  await openShare(query);

  expect(host.querySelector("h1")).toHaveTextContent("分享视频");
  expect(actions.play).toHaveBeenCalledTimes(1);
  expect(actions.play.mock.calls[0][0]).toMatchObject({ bvid, cid });
});
