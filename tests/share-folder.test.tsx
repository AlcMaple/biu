import { act, type PropsWithChildren } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { getAllFavMedia } from "@/common/utils/fav";
import ShareFolder from "@/pages/share/folder";

const responses = vi.hoisted(() => ({ folder: vi.fn(), ids: vi.fn(), infos: vi.fn(), play: vi.fn() }));

vi.mock("@/service/fav-folder-info", () => ({ getFavFolderInfo: responses.folder }));
vi.mock("@/service/fav-resource", () => ({ getFavResourceIds: responses.ids }));
vi.mock("@/service/fav-resource-infos", () => ({ getFavResourceInfos: responses.infos }));
vi.mock("@/components/scroll-container", () => ({
  default: ({ children }: PropsWithChildren) => <div>{children}</div>,
}));
vi.mock("@/store/play-list", () => ({
  usePlayList: Object.assign(() => undefined, { getState: () => ({ play: responses.play }) }),
}));
vi.mock("@/store/play-progress", () => ({
  usePlayProgress: { getState: () => ({ setCurrentTime: vi.fn() }) },
}));

const emptyMessage = "这个歌单里没有可播放的内容";
const serviceMessage = "服务暂时不可用，稍后再打开链接试试";
const rateLimitMessage = "请求过于频繁被限流，请等一两分钟后再打开链接，不要连续刷新";
const multipleBatches = Array.from({ length: 53 }, (_, index) => ({ id: index + 1, type: 2 }));
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  responses.folder.mockResolvedValue({ code: 0, data: { title: "分享歌单" } });
  responses.ids.mockResolvedValue({ code: 0, data: [{ id: 1, type: 2 }] });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function openSharedFolder() {
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={["/share/folder/102"]}>
        <Routes>
          <Route path="/share/folder/:id" element={<ShareFolder />} />
        </Routes>
      </MemoryRouter>,
    );
  });
}

test.each([
  [503, serviceMessage],
  [429, rateLimitMessage],
])("曲目详情 HTTP %s 失败时显示对应提示，且只请求一次", async (status, message) => {
  responses.infos.mockRejectedValue({ response: { status } });

  await openSharedFolder();

  expect(host).toHaveTextContent(message);
  expect(host).toHaveTextContent("去首页逛逛");
  expect(responses.infos).toHaveBeenCalledTimes(1);
});

test.each([
  [-412, rateLimitMessage],
  [-403, "这个歌单是私密的，无法收听。请让分享的人把它设为公开"],
])("曲目编号返回业务码 %s 时显示具体原因", async (code, message) => {
  responses.ids.mockResolvedValue({ code, data: null });

  await openSharedFolder();

  expect(host).toHaveTextContent(message);
  expect(responses.ids).toHaveBeenCalledTimes(1);
  expect(responses.infos).not.toHaveBeenCalled();
});

test("曲目详情返回风控业务码时显示限流提示", async () => {
  responses.infos.mockResolvedValue({ code: -352, data: null });

  await openSharedFolder();

  expect(host).toHaveTextContent(rateLimitMessage);
  expect(responses.infos).toHaveBeenCalledTimes(1);
});

test("编号列表成功返回空数组时显示没有可播放内容", async () => {
  responses.ids.mockResolvedValue({ code: 0, data: [] });

  await openSharedFolder();

  expect(host).toHaveTextContent(emptyMessage);
  expect(responses.infos).not.toHaveBeenCalled();
});

test("详情已读完且所有条目都失效时显示没有可播放内容", async () => {
  responses.infos.mockResolvedValue({ code: 0, data: [{ id: 1, type: 2, attr: 1 }] });

  await openSharedFolder();

  expect(host).toHaveTextContent(emptyMessage);
});

test.each([{}, undefined])("详情数据格式为 %j 时提示歌单暂时无法打开", async data => {
  responses.infos.mockResolvedValue({ code: 0, data });

  await openSharedFolder();

  expect(host).toHaveTextContent("歌单暂时无法打开，稍后再打开链接试试");
});

test("成功批次只有失效歌曲时继续显示另一批的加载错误", async () => {
  responses.ids.mockResolvedValue({ code: 0, data: multipleBatches });
  responses.infos
    .mockResolvedValueOnce({ code: 0, data: [{ id: 1, type: 2, attr: 1 }] })
    .mockRejectedValueOnce({ response: { status: 503 } });

  await openSharedFolder();

  expect(host).toHaveTextContent(serviceMessage);
  expect(responses.infos).toHaveBeenCalledTimes(2);
});

test("一批详情暂时失败时仍能点播成功批次的曲目", async () => {
  responses.ids.mockResolvedValue({ code: 0, data: multipleBatches });
  responses.infos.mockRejectedValueOnce({ response: { status: 503 } }).mockResolvedValueOnce({
    code: 0,
    data: [
      { id: 53, type: 2, bvid: "BV1Q541167Qg", title: "第二首", attr: 4 },
      { id: 52, type: 2, title: "已失效", attr: 1 },
      { id: 51, type: 2, bvid: "BV1xx411c7mD", title: "第一首", attr: 0 },
    ],
  });

  await openSharedFolder();

  const songs = host.querySelectorAll<HTMLButtonElement>("li button");
  expect(songs).toHaveLength(2);
  expect(songs[0]).toHaveTextContent("第一首");
  expect(songs[1]).toHaveTextContent("第二首");
  await act(async () => songs[0].click());
  expect(responses.play).toHaveBeenCalledWith(expect.objectContaining({ bvid: "BV1xx411c7mD" }));
  expect(responses.infos).toHaveBeenCalledTimes(2);
});

test("其他仅消费曲目列表的调用可继续读取空结果", async () => {
  responses.infos.mockRejectedValue({ response: { status: 503 } });

  await expect(getAllFavMedia({ id: "102" })).resolves.toEqual([]);
});
