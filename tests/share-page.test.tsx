import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

import Share from "@/pages/share";
import { useModalStore } from "@/store/modal";
import { usePlayList } from "@/store/play-list";

const mocks = vi.hoisted(() => ({ view: vi.fn(), demo: false }));
vi.mock("@/service/web-interface-view", () => ({ getWebInterfaceView: mocks.view }));
vi.mock("@/common/offline-demo", () => ({
  get isStaticDemo() {
    return mocks.demo;
  },
  isOfflineDemo: false,
  isSandbox: false,
}));
vi.mock("@/components/image", () => ({ default: () => null }));
vi.mock("@/common/utils/audio", async importOriginal => ({
  ...(await importOriginal<typeof import("@/common/utils/audio")>()),
  getDashUrl: vi.fn(async () => ({ audioUrl: "https://video.test/a.mp3", isLossless: false })),
}));

const bv = "BV1DEMO00001";
let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  root = createRoot(host);
  mocks.demo = false;
  mocks.view.mockReset();
  useModalStore.getState().closeFullScreenPlayer();
  usePlayList.setState({ list: [], playId: undefined, isPlaying: false });
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

async function visit(query: string, bvid = bv) {
  mocks.view
    .mockResolvedValueOnce({
      code: 0,
      data: {
        bvid,
        aid: 1,
        title: "分享歌曲",
        pic: "https://video.test/a.jpg",
        owner: { name: "owner", mid: 1 },
        pages: [11, 12].map((cid, i) => ({ cid, page: i + 1, part: String(cid), duration: 60 })),
      },
    })
    .mockRejectedValue({ response: { status: 503 } });
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={["/share/" + bv + query]}>
        <Routes>
          <Route path="/share/:bvid" element={<Share />} />
        </Routes>
      </MemoryRouter>,
    );
  });
  expect(mocks.view).toHaveBeenCalledTimes(1);
}

test.each([
  ["?cid=12&p=1", "12"],
  ["?p=2", "12"],
  ["", "11"],
])("分享页只请求一次详情并只加入目标分集 %s", async (query, cid) => {
  await visit(query);
  expect(usePlayList.getState().list).toMatchObject([{ bvid: bv, cid }]);
  expect(usePlayList.getState().getPlayItem()?.cid).toBe(cid);
});
test.each(["?cid=999", "?cid=999&p=2", "?cid=x", "?cid="])("显式分集失效时停止 %s", async query => {
  await visit(query);
  expect(host.textContent).toContain("分集不存在");
  expect(usePlayList.getState().list).toHaveLength(0);
});
test("返回不同视频时停止", async () => {
  await visit("?cid=11", "BV1DEMO00002");
  expect(host.textContent).toContain("视频信息与分享链接不符");
  expect(usePlayList.getState().list).toHaveLength(0);
});
test("离线同步起播也展开歌词", async () => {
  mocks.demo = true;
  await visit("?cid=11");
  expect(usePlayList.getState().isPlaying).toBe(true);
  expect(useModalStore.getState().isFullScreenPlayerOpen).toBe(true);
});
test("上一首仍在播放时等待分享歌曲真正起播", async () => {
  usePlayList.setState({ isPlaying: true });
  await visit("?cid=12");
  expect(useModalStore.getState().isFullScreenPlayerOpen).toBe(false);
  act(() => {
    usePlayList.setState({ isPlaying: false });
    usePlayList.setState({ isPlaying: true });
  });
  expect(useModalStore.getState().isFullScreenPlayerOpen).toBe(true);
});
test("第二次详情请求会失败时仍能用首次详情起播", async () => {
  await usePlayList.getState().init();
  await visit("?cid=12");
  await vi.waitFor(() => expect(usePlayList.getState().isPlaying).toBe(true));
  expect(useModalStore.getState().isFullScreenPlayerOpen).toBe(true);
  expect(mocks.view).toHaveBeenCalledTimes(1);
});

function playbackButton() {
  const button = Array.from(host.querySelectorAll("button")).find(
    b => b.textContent === "播放" || b.textContent === "暂停",
  );
  if (!button) throw new Error("缺少分享页播放按钮");
  return button;
}

async function listenToShare() {
  await usePlayList.getState().init();
  await visit("?cid=12");
  await vi.waitFor(() => expect(usePlayList.getState().isPlaying).toBe(true));
  useModalStore.getState().closeFullScreenPlayer();
  usePlayList.getState().seek(30);
}

test("浏览器拦下自动播放后，主按钮仍能用首次详情起播", async () => {
  await usePlayList.getState().init();
  const audio = usePlayList.getState().getAudio();
  audio.pause();
  const play = vi.spyOn(audio, "play").mockRejectedValueOnce(new DOMException("需要手势", "NotAllowedError"));
  await visit("?cid=12");
  expect(play).toHaveBeenCalledTimes(1);
  expect(audio.paused).toBe(true);
  expect(useModalStore.getState().isFullScreenPlayerOpen).toBe(false);
  await act(async () => playbackButton().click());
  expect(audio.paused).toBe(false);
  expect(playbackButton().textContent).toBe("暂停");
  expect(mocks.view).toHaveBeenCalledTimes(1);
});

test("新打开分享链接仍从头播放，不沿用本机同一分集的旧进度", async () => {
  const player = usePlayList.getState();
  await player.init();
  await player.playList([{ type: "mv", title: "此前听过", bvid: bv, cid: "12", cover: "https://video.test/a.jpg" }]);
  await vi.waitFor(() => expect(usePlayList.getState().isPlaying).toBe(true));
  player.seek(30);
  await player.togglePlay();
  expect(player.getAudio().currentTime).toBe(30);
  await visit("?cid=12");
  expect(player.getAudio().currentTime).toBe(0);
  expect(player.getAudio().paused).toBe(false);
});

test("从播放栏暂停后，分享页主按钮从同一分集的断点继续", async () => {
  await listenToShare();
  await act(async () => usePlayList.getState().togglePlay());
  expect(usePlayList.getState().getAudio().paused).toBe(true);
  expect(playbackButton().textContent).toBe("播放");

  await act(async () => playbackButton().click());
  expect(usePlayList.getState().getAudio().paused).toBe(false);
  expect(usePlayList.getState().getAudio().currentTime).toBe(30);
  expect(useModalStore.getState().isFullScreenPlayerOpen).toBe(true);
  expect(mocks.view).toHaveBeenCalledTimes(1);
});

test("分享页主按钮能直接暂停，不归零也不重新弹出歌词", async () => {
  await listenToShare();
  expect(playbackButton().textContent).toBe("暂停");
  await act(async () => playbackButton().click());
  expect(usePlayList.getState().getAudio().paused).toBe(true);
  expect(usePlayList.getState().getAudio().currentTime).toBe(30);
  expect(playbackButton().textContent).toBe("播放");
  expect(useModalStore.getState().isFullScreenPlayerOpen).toBe(false);
});

test.each([
  [bv, "11"],
  ["BV1DEMO00002", "12"],
])("其他曲目 %s / %s 在播时，点击仍选回分享目标", async (bvid, cid) => {
  mocks.demo = true;
  await visit("?cid=12");
  await act(async () => usePlayList.getState().playList([{ type: "mv", title: "其他曲目", bvid, cid }]));
  expect(playbackButton().textContent).toBe("播放");
  await act(async () => playbackButton().click());
  expect(usePlayList.getState().getPlayItem()).toMatchObject({ bvid: bv, cid: "12" });
  expect(usePlayList.getState().isPlaying).toBe(true);
  expect(mocks.view).toHaveBeenCalledTimes(1);
});
