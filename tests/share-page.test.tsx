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
  host = document.createElement("div");
  root = createRoot(host);
  mocks.demo = false;
  mocks.view.mockReset();
  useModalStore.getState().closeFullScreenPlayer();
  usePlayList.setState({ list: [], playId: undefined, isPlaying: false });
});
afterEach(() => act(() => root.unmount()));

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
  usePlayList.setState({ isPlaying: false });
  usePlayList.setState({ isPlaying: true });
  expect(useModalStore.getState().isFullScreenPlayerOpen).toBe(true);
});
test("第二次详情请求会失败时仍能用首次详情起播", async () => {
  await usePlayList.getState().init();
  await visit("?cid=12");
  await vi.waitFor(() => expect(usePlayList.getState().isPlaying).toBe(true));
  expect(useModalStore.getState().isFullScreenPlayerOpen).toBe(true);
  expect(mocks.view).toHaveBeenCalledTimes(1);
});
