import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { createTestUser } from "@/common/constants/test-account";
import { itemToPlayItem } from "@/common/utils/fav";
import FavoritesSelectModal from "@/components/favorites-select-modal";
import SearchInput from "@/layout/navbar/search";
import Search from "@/pages/search";
import { collectPlaylistSongs, searchPlaylistSongs, type PlaylistSong } from "@/pages/search/playlist-list/songs";
import platform, { isWeb } from "@/platform";
import { getSearchSuggestMain } from "@/service/main-suggest";
import { encodeFavItems } from "@/service/sync/codec";
import { useFavoritesStore } from "@/store/favorite";
import { type LocalFavItem, useLocalFavItemsStore as store } from "@/store/local-fav-items";
import { useModalStore } from "@/store/modal";
import { usePlayList } from "@/store/play-list";
import { searchPlaylists, usePlaylistSearch } from "@/store/playlist-search";
import { usePlaylistSession } from "@/store/playlist-session";
import { useSearchHistory } from "@/store/search-history";
import { useSettings } from "@/store/settings";
import { getItemTagKey, useTagStore } from "@/store/tags";
import { useUser } from "@/store/user";

vi.mock("@/service/main-suggest", () => ({ getSearchSuggestMain: vi.fn(async () => ({ result: { tag: [] } })) }));
vi.mock("@/components/virtual-page-list", () => ({
  default: ({
    items,
    renderItem,
  }: {
    items: PlaylistSong[];
    renderItem: (item: PlaylistSong, index: number) => ReactNode;
  }) => (
    <ul>
      {items.map((item, index) => (
        <li key={item.key}>{renderItem(item, index)}</li>
      ))}
    </ul>
  ),
}));
vi.mock("@/pages/search/video-list", () => ({
  default: ({ keyword }: { keyword: string }) => <div>全网视频：{keyword}</div>,
}));
vi.mock("@/pages/search/user-list", () => ({ default: () => <div>全网用户</div> }));

const folders = [
  { id: -1, title: "我喜欢的音乐", isLocal: true, isDefault: true },
  { id: -2, title: "通勤", isLocal: true },
  { id: -3, title: "开车", isLocal: true },
  { id: 1, title: "在线收藏夹" },
];
const song: LocalFavItem = {
  rid: "202",
  bvid: "BV1DEMO00001",
  type: 2,
  title: "夏夜漫游",
  publicTitle: "Summer Night",
  partTitle: "第二乐章",
  customArtist: "阿遥",
  ownerName: "乐队现场",
  page: 2,
  cid: "202",
  source: "online",
  cover: "https://i0.hdslb.com/bfs/test.jpg",
  duration: 188,
  playCount: 123,
  fav_time: 50,
};
const other = { ...song, rid: "203", cid: "203", page: 3, partTitle: "第三乐章", fav_time: 40 };
const file: LocalFavItem = {
  type: 12,
  title: "夏夜漫游",
  rid: "202",
  source: "local",
  audioUrl: "file:///C:/music/test.flac",
  cover: "file:///C:/music/cover.jpg",
  fav_time: 5,
};

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    },
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  useSearchHistory.setState({ keyword: "", items: [], searchRevision: 0 });
  useUser.setState({ user: createTestUser() });
  usePlaylistSession.setState({ mid: 1, ready: true, error: "" });
  useModalStore.getState().onCloseFavSelectModal();
  useTagStore.setState({ tags: [], itemTags: {} });
  useSettings.setState({ hiddenMenuKeys: [] });
  useFavoritesStore.setState({ createdFavorites: folders });
  store.setState({ folderItems: { [-1]: [song, other], [-2]: [{ ...song, rid: 202 }], [-3]: [] }, localAudioUrls: {} });
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  usePlaylistSearch.setState(usePlaylistSearch.getInitialState(), true);
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("同一首歌列出所有本地来源，按完整投稿、分集、音频和文件区分同名项", () => {
  const songs = collectPlaylistSongs(folders, {
    [-1]: [song, other, { ...song, rid: 1, cid: undefined, page: undefined, partTitle: undefined }],
    [-2]: [
      { ...song, rid: 202, ownerName: "原投稿人" },
      { ...file, source: "online", audioUrl: undefined },
    ],
    [-3]: [file],
    [1]: [{ ...other, title: "在线曲目" }],
    [-9]: [{ ...song, title: "已删除歌单曲目" }],
  });
  expect(searchPlaylistSongs(songs, " 夏夜 ")).toHaveLength(5);
  expect(searchPlaylistSongs(songs, "曲目")).toEqual([]);
  expect(searchPlaylistSongs(songs, "00001")).toEqual([]);
  for (const query of ["第二乐章", "原投稿人", "  阿遥  SUMMER   第二乐章  ", "bv1demo00001 第二", "乐队现场 第二"]) {
    const matches = searchPlaylistSongs(songs, query);
    expect(matches).toHaveLength(1);
    expect(matches[0].folders.map(f => f.id)).toEqual([-1, -2]);
  }
});

it("同一首歌有失效和可用两份时保留所有来源，复制可用条目", () => {
  const songs = collectPlaylistSongs(folders, { [-1]: [{ ...song, invalid: true }], [-2]: [song] });
  const rows = searchPlaylistSongs(songs, "");
  expect(rows[0]).toMatchObject({ item: song, fromId: -2, folders: [folders[0], folders[1]] });
  expect(rows[0].item.invalid).toBeFalsy();
});

it("旧歌单使用不同自定义名时，展示并复制关键词命中的那份", () => {
  const renamed = { ...song, title: "夜跑专用", customArtist: "另一个艺名" };
  store.setState({ folderItems: { [-1]: [song], [-2]: [renamed] } });
  const songs = collectPlaylistSongs(folders, store.getState().folderItems);
  expect(searchPlaylistSongs(songs, "夜跑 阿遥")).toEqual([]);
  const [row] = searchPlaylistSongs(songs, "夜跑");
  expect(row.item).toBe(renamed);
  expect(row.folders).toEqual(folders.slice(0, 2));
  expect(store.getState().updateItemFolders(row.fromId, row.item, [-3], [])).toBe(true);
  expect(store.getState().getItems(-3)[0].title).toBe("夜跑专用");
  expect(store.getState().getItems(-1)[0]).toBe(song);
});

it("沿用分集和自定义信息，只新增一个副本，重复点击、旧结果及编号冲突都不覆盖", () => {
  const { updateItemFolders, getItems } = store.getState();
  const origin = getItems(-1);
  expect(updateItemFolders(-1, song, [-3], [])).toBe(true);
  expect(getItems(-3)[0]).toEqual({ ...song, fav_time: expect.any(Number) });
  expect(getItems(-3)[0].fav_time).toBeGreaterThan(song.fav_time);
  expect(getItems(-1)).toBe(origin);
  expect(updateItemFolders(-1, song, [-3], [])).toBe(false);
  expect(updateItemFolders(-1, song, [-2], [])).toBe(false);
  expect(updateItemFolders(-1, other, [-3], [])).toBe(true);
  expect(getItems(-3).map(i => i.cid)).toEqual(["203", "202"]);
  store.setState({ folderItems: { [-1]: [file], [-2]: [song], [-3]: [{ ...song, rid: "旧编号" }] } });
  expect(updateItemFolders(-1, file, [-2], [])).toBe(false);
  expect(updateItemFolders(-2, song, [-3], [])).toBe(false);
  expect(updateItemFolders(-1, other, [-3], [])).toBe(false);
  expect(getItems(-2)).toEqual([song]);
});

it("本机文件不向副本同步路径，删掉原收藏后副本仍可解析到音频", () => {
  store.setState({ folderItems: { [-1]: [file] } });
  const { updateItemFolders, getItems } = store.getState();
  expect(updateItemFolders(-1, file, [-2], [-1])).toBe(true);
  expect(getItems(-1)).toHaveLength(0);
  const saved = getItems(-2)[0];
  expect(itemToPlayItem(saved).audioUrl).toEqual(file.audioUrl);
  expect(JSON.stringify(encodeFavItems(store.getState().folderItems))).not.toContain("file:");
  expect(updateItemFolders(-2, saved, [-3], [])).toBe(true);
  expect(itemToPlayItem(getItems(-3)[0]).audioUrl).toEqual(file.audioUrl);
});

it("未登录、账号未就绪和切换期间不读取歌单", () => {
  useUser.setState({ user: null });
  expect(searchPlaylists("私有")).toContain("登录");
  useUser.setState({ user: createTestUser() });
  usePlaylistSession.setState({ ready: false });
  expect(searchPlaylists("私有")).toContain("读取");
  usePlaylistSession.setState({ mid: 2, ready: true });
  expect(searchPlaylists("私有")).toContain("读取");
  expect(usePlaylistSearch.getState().query).toBeNull();
});

const chooseScope = async (key: "web" | "local") => {
  const trigger = container.querySelector<HTMLButtonElement>('button[aria-label^="搜索范围"]')!;
  await act(async () => trigger.click());
  const option = document.querySelector<HTMLElement>(`[role="menuitemradio"][data-key="${key}"]`)!;
  expect(option).toBeTruthy();
  await act(async () => option.click());
};

const typeKeyword = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

it("游客只搜全网，登录后可切换范围，退出时清掉歌单关键词", async () => {
  useUser.setState({ user: null });
  await act(async () =>
    root.render(
      <MemoryRouter>
        <SearchInput />
      </MemoryRouter>,
    ),
  );
  expect(container.querySelector('button[aria-label^="搜索范围"]')).toBeNull();
  expect(container.querySelector('button[aria-label="全网搜索"]')).toBeTruthy();
  await act(async () => useUser.setState({ user: createTestUser() }));
  expect(container.querySelector('button[aria-label^="搜索范围"]')).toHaveTextContent("全网");
  await chooseScope("local");
  const input = container.querySelector("input")!;
  await act(async () => input.focus());
  await typeKeyword(input, "私人收藏");
  await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(input).not.toHaveFocus();
  await act(async () => useUser.setState({ user: null }));
  expect(container.querySelector("input")).toHaveValue("");
  expect(container.querySelector('button[aria-label^="搜索范围"]')).toBeNull();
  expect(getSearchSuggestMain).not.toHaveBeenCalled();
});

it("顶栏回车仍提交全网搜索，输入法确认不提交", async () => {
  useSearchHistory.setState({ keyword: "夏夜" });
  await act(async () =>
    root.render(
      <MemoryRouter>
        <SearchInput />
      </MemoryRouter>,
    ),
  );
  const input = container.querySelector("input")!;
  const enter = (isComposing: boolean) =>
    act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, isComposing }));
    });
  await act(async () => input.focus());
  await enter(true);
  expect(useSearchHistory.getState().items).toHaveLength(0);
  await enter(false);
  expect(useSearchHistory.getState().items.map(item => item.value)).toEqual(["夏夜"]);
  expect(usePlaylistSearch.getState().query).toBeNull();
});

it("切换范围保留输入，歌单词不触发全网联想，切回后继续输入才联想", async () => {
  vi.useFakeTimers();
  await act(async () =>
    root.render(
      <MemoryRouter>
        <SearchInput />
      </MemoryRouter>,
    ),
  );
  const input = container.querySelector("input")!;
  await typeKeyword(input, "夏天");
  await chooseScope("local");
  expect(input).toHaveValue("夏天");
  expect(usePlaylistSearch.getState().query).toBeNull();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(500);
  });
  expect(getSearchSuggestMain).not.toHaveBeenCalled();
  await typeKeyword(input, "歌单内的词");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(500);
  });
  await chooseScope("web");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(500);
  });
  expect(input).toHaveValue("歌单内的词");
  expect(getSearchSuggestMain).not.toHaveBeenCalled();
  await typeKeyword(input, "公开的词");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(500);
  });
  expect(getSearchSuggestMain).toHaveBeenCalledExactlyOnceWith({ term: "公开的词", userid: 1 });
  expect(useSearchHistory.getState().items).toEqual([]);
});

function RouteInfo() {
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <button type="button" data-route={location.pathname + location.search} onClick={() => navigate(-1)}>
      返回
    </button>
  );
}

const renderPage = async (initial = "/local-collection/-3") => {
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={[initial]}>
        <SearchInput />
        <RouteInfo />
        <FavoritesSelectModal />
        <Routes>
          <Route path="/search" element={<Search />} />
          <Route path="*" element={<div>原页面</div>} />
        </Routes>
      </MemoryRouter>,
    ),
  );
  return container.querySelector("input")!;
};

const submit = async (input: HTMLInputElement, value: string) => {
  await typeKeyword(input, value);
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
};

const openMenu = async (index = 0) => {
  const entry = container.querySelectorAll<HTMLButtonElement>('button[aria-label^="操作菜单"]')[index];
  await act(async () => entry.click());
  return Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
};
const manage = async (index = 0) => {
  const options = await openMenu(index);
  await act(async () => options.find(o => o.textContent === "收藏")!.click());
  return document.querySelector<HTMLElement>('[role="dialog"]')!;
};
const checkbox = (name: string) =>
  document.querySelector<HTMLInputElement>(`[role="dialog"] input[type="checkbox"][aria-label="${name}"]`)!;
const toggle = async (name: string) => act(async () => checkbox(name).click());
const modalButton = (name: string) =>
  Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find(
    button => button.textContent === name,
  )!;
const confirm = async () => act(async () => modalButton("确认").click());

it("空关键词直接进入歌单里的全部歌曲，返回原页不经过弹窗", async () => {
  const input = await renderPage();
  await chooseScope("local");
  await submit(input, "");
  expect(container.querySelector("[data-route]")).toHaveAttribute("data-route", "/search?scope=local");
  expect(container.querySelector("h1")).toHaveTextContent("歌单里的全部歌曲");
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(container.querySelectorAll("li")).toHaveLength(2);
  expect(useSearchHistory.getState().items).toEqual([]);
  await act(async () => container.querySelector<HTMLButtonElement>("[data-route]")!.click());
  expect(container).toHaveTextContent("原页面");
});

it("搜索结果的收藏弹窗预选全部来源，取消不修改，勾选可添加和移除分集", async () => {
  const input = await renderPage();
  await chooseScope("local");
  await typeKeyword(input, " 夏夜 ");
  const entry = container.querySelector<HTMLButtonElement>('button[aria-label="搜索歌单里的歌"]')!;
  await act(async () => entry.click());
  expect(useSearchHistory.getState().items).toEqual([]);
  expect(getSearchSuggestMain).not.toHaveBeenCalled();
  expect(input).toHaveValue("夏夜");
  expect(container.querySelector("h1")).toHaveTextContent("搜索【夏夜】的结果");
  expect(container.querySelector("select")).toBeNull();
  expect(container).not.toHaveTextContent("已添加");
  expect(container).not.toHaveTextContent("添加到");
  expect(container).toHaveTextContent("2 首 · 2 个歌单");
  const rows = container.querySelectorAll("li");
  expect(rows).toHaveLength(2);
  expect(rows[0]).toHaveTextContent("我喜欢的音乐");
  expect(rows[0].querySelector(".keyword")).toHaveTextContent("夏夜");
  const expand = rows[0].querySelector<HTMLButtonElement>('button[aria-label^="查看"]')!;
  await act(async () => expand.click());
  const details = document.querySelector('[role="dialog"]')!;
  expect(details).toHaveTextContent("BV1DEMO00001");
  expect(details).toHaveTextContent("第二乐章");
  expect(details).toHaveTextContent("通勤");
  expect(details.querySelector('a[href="/local-collection/-2"]')).toBeTruthy();
  await act(async () => expand.click());
  const dialog = await manage();
  expect(dialog).toHaveTextContent("收藏「夏夜漫游」");
  expect(checkbox("我喜欢的音乐")).toBeChecked();
  expect(checkbox("通勤")).toBeChecked();
  expect(checkbox("开车")).not.toBeChecked();
  expect(checkbox("在线收藏夹")).toBeNull();
  expect(modalButton("确认")).toBeDisabled();
  await toggle("开车");
  await toggle("我喜欢的音乐");
  await act(async () => modalButton("取消").click());
  expect(store.getState().getItems(-3)).toEqual([]);
  expect(store.getState().getItems(-1)).toEqual([song, other]);
  await manage();
  await toggle("开车");
  await toggle("我喜欢的音乐");
  await confirm();
  expect(store.getState().getItems(-1)).toEqual([other]);
  expect(store.getState().getItems(-2)).toHaveLength(1);
  expect(store.getState().getItems(-3)).toEqual([{ ...song, fav_time: expect.any(Number) }]);
  expect(container).toHaveTextContent("2 首 · 3 个歌单");
  await manage();
  expect(checkbox("我喜欢的音乐")).not.toBeChecked();
  expect(checkbox("通勤")).toBeChecked();
  expect(checkbox("开车")).toBeChecked();
  await toggle("通勤");
  await toggle("开车");
  await confirm();
  expect(store.getState().getItems(-2)).toEqual([]);
  expect(store.getState().getItems(-3)).toEqual([]);
  expect(container.querySelectorAll("li")).toHaveLength(1);
  expect(container).toHaveTextContent("1 首 · 1 个歌单");
});

it("收藏按歌曲和分集识别，能改标签及隐藏歌单，不会碰到同编号的本机文件", async () => {
  useSettings.setState({ hiddenMenuKeys: ["-2"] });
  useTagStore.setState({
    tags: [
      { id: 7, name: "现场", color: "red" },
      { id: 8, name: "日语", color: "blue" },
    ],
    itemTags: { [getItemTagKey(song)]: [7] },
  });
  store.setState({ folderItems: { [-1]: [song, other], [-2]: [{ ...song, rid: "旧编号" }], [-3]: [file] } });
  const input = await renderPage();
  await chooseScope("local");
  await submit(input, "第二乐章");
  const dialog = await manage();
  expect(checkbox("通勤")).toBeChecked();
  expect(checkbox("开车")).not.toBeChecked();
  expect(checkbox("开车")).toBeDisabled();
  expect(dialog).toHaveTextContent("编号冲突");
  const tag = Array.from(dialog.querySelectorAll<HTMLElement>('[role="button"]')).find(
    el => el.textContent === "日语",
  )!;
  await act(async () => tag.click());
  await toggle("通勤");
  await confirm();
  expect(store.getState().getItems(-2)).toHaveLength(0);
  expect(store.getState().getItems(-3)).toEqual([file]);
  expect(useTagStore.getState().getItemTagIds(song)).toEqual([7, 8]);
  expect(useTagStore.getState().getItemTagIds(other)).toEqual([]);
});

it("移动前目标被删除或编号冲突时，旧收藏保留，不留下部分副本", async () => {
  const input = await renderPage();
  await chooseScope("local");
  await submit(input, "第二乐章");
  await manage();
  await toggle("我喜欢的音乐");
  await toggle("开车");
  await act(async () => useFavoritesStore.getState().rmCreatedFavorite(-3));
  await confirm();
  expect(store.getState().getItems(-1)).toEqual([song, other]);
  expect(store.getState().getItems(-3)).toEqual([]);
  const original = { [-1]: [song], [-2]: [file], [-3]: [] };
  await act(async () => store.setState({ folderItems: original }));
  expect(store.getState().updateItemFolders(-1, song, [-3, -2], [-1])).toBe(false);
  expect(store.getState().folderItems).toBe(original);
});

it("弹窗打开后别处新增的收藏不会被未勾选的旧状态删除", async () => {
  const input = await renderPage();
  await chooseScope("local");
  await submit(input, "第二乐章");
  await manage();
  await toggle("我喜欢的音乐");
  await act(async () => store.getState().addItem(-3, song));
  await confirm();
  expect(store.getState().getItems(-3)).toHaveLength(1);
  expect(store.getState().getItems(-1)).toEqual([other]);
});

it("筛选多个收藏位置时保留未显示的勾选，确认只提交选中的差异", async () => {
  useFavoritesStore.setState({
    createdFavorites: [
      ...folders,
      ...Array.from({ length: 10 }, (_, i) => ({ id: -10 - i, title: "歌单" + i, isLocal: true })),
    ],
  });
  const input = await renderPage();
  await chooseScope("local");
  await submit(input, "第二乐章");
  const dialog = await manage();
  const filter = dialog.querySelector<HTMLInputElement>('input[aria-label="筛选歌单"]')!;
  await typeKeyword(filter, "歌单9");
  expect(checkbox("通勤")).toBeNull();
  await toggle("歌单9");
  await typeKeyword(filter, "通勤");
  await toggle("通勤");
  await typeKeyword(filter, "");
  expect(checkbox("歌单9")).toBeChecked();
  expect(checkbox("通勤")).not.toBeChecked();
  expect(checkbox("我喜欢的音乐")).toBeChecked();
  await confirm();
  expect(store.getState().getItems(-19)).toEqual([{ ...song, fav_time: expect.any(Number) }]);
  expect(store.getState().getItems(-1)).toEqual([song, other]);
  expect(store.getState().getItems(-2)).toHaveLength(0);
});

it("失效条目允许移除最后一份，其他歌单不可勾选", async () => {
  store.setState({ folderItems: { [-1]: [{ ...song, invalid: true }] } });
  const input = await renderPage();
  await chooseScope("local");
  await submit(input, "夏夜");
  await manage();
  expect(checkbox("通勤")).toBeDisabled();
  await toggle("我喜欢的音乐");
  await confirm();
  expect(store.getState().getItems(-1)).toHaveLength(0);
  expect(container).toHaveTextContent("本地歌单里还没有歌曲");
});

it("歌单连续搜索，切全网后按返回恢复范围、关键词和收藏管理", async () => {
  const input = await renderPage();
  await chooseScope("local");
  await submit(input, "夏夜");
  await submit(input, "第三乐章");
  expect(container).toHaveTextContent("1 首 · 1 个歌单");
  expect(container.querySelector('button[aria-label^="操作菜单"]')).toBeTruthy();
  expect(container).not.toHaveTextContent("全网视频");
  await chooseScope("web");
  expect(container).not.toHaveTextContent("全网视频");
  await submit(input, "公开");
  expect(container).toHaveTextContent("全网视频：公开");
  expect(container.querySelector("select")).toBeNull();
  expect(useSearchHistory.getState().items.map(i => i.value)).toEqual(["公开"]);
  await act(async () => container.querySelector<HTMLButtonElement>("[data-route]")!.click());
  expect(input).toHaveValue("第三乐章");
  expect(container.querySelector('button[aria-label^="操作菜单"]')).toBeTruthy();
  expect(container.querySelector('button[aria-label="搜索范围，歌单内"]')).toBeTruthy();
  expect(container).not.toHaveTextContent("全网视频");
});

it("当前账号变化立即隐藏旧关键词和结果，歌单地址不触发外网搜索", async () => {
  const input = await renderPage();
  await chooseScope("local");
  await submit(input, "第二乐章");
  expect(container.querySelector("li")).toBeTruthy();
  await act(async () => useUser.setState({ user: { ...createTestUser(), mid: 2 } }));
  expect(container.querySelector("li")).toBeNull();
  expect(container).not.toHaveTextContent("第二乐章");
  expect(container.querySelector("input")).toHaveValue("");
  expect(container).not.toHaveTextContent("全网视频");
  expect(getSearchSuggestMain).not.toHaveBeenCalled();
});

it("重新加载歌单搜索页不恢复私有关键词，也不自动切回上次全网搜索", async () => {
  useSearchHistory.getState().add("上次全网搜索");
  const input = await renderPage("/search?scope=local");
  expect(input).toHaveValue("");
  expect(container.querySelector('button[aria-label="搜索范围，歌单内"]')).toBeTruthy();
  expect(container).toHaveTextContent("请重新搜索");
  expect(container).not.toHaveTextContent("全网视频");
  await submit(input, "第二乐章");
  expect(container).toHaveTextContent("1 首 · 2 个歌单");
  expect(useSearchHistory.getState().items.map(i => i.value)).toEqual(["上次全网搜索"]);
});

it("分集保留下载、打开与分享目标，音频走 au 链接，本机文件仅提供队列与收藏", async () => {
  const download = vi.spyOn(platform, "addMediaDownloadTask").mockResolvedValue(undefined);
  const open = vi.spyOn(platform, "openExternal").mockResolvedValue(true);
  const writeText = vi.fn().mockResolvedValue(undefined);
  const previous = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  try {
    const audio = {
      ...file,
      source: "online" as const,
      audioUrl: undefined,
      cover: undefined,
      title: "纯音频",
      rid: "789",
    };
    store.setState({
      folderItems: {
        [-1]: [song, audio, { ...file, title: "本机文件" }, { ...other, title: "已下架", invalid: true }],
      },
    });
    const input = await renderPage();
    await chooseScope("local");
    const select = async (label: string) => {
      const options = await openMenu();
      await act(async () => options.find(o => o.textContent === label)!.click());
    };
    await submit(input, "第二乐章");
    await select("下载音乐");
    expect(download).toHaveBeenCalledWith(
      expect.objectContaining({ outputFileType: "audio", bvid: song.bvid, cid: song.cid }),
    );
    await select("在 B 站打开");
    expect(open).toHaveBeenCalledWith("https://www.bilibili.com/video/BV1DEMO00001?p=2");
    await select("分享");
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining("/#/share/BV1DEMO00001?cid=202&p=2"));
    await submit(input, "纯音频");
    await select("下载音乐");
    expect(download).toHaveBeenCalledWith(expect.objectContaining({ sid: 789, outputFileType: "audio" }));
    await select("在 B 站打开");
    expect(open).toHaveBeenCalledWith("https://www.bilibili.com/audio/au789");
    await select("分享");
    expect(writeText).toHaveBeenCalledWith("https://www.bilibili.com/audio/au789");
    await submit(input, "已下架");
    const invalid = await openMenu();
    expect(invalid.map(o => o.textContent)).toEqual(["收藏"]);
    await act(async () => invalid[0].click());
    await act(async () => modalButton("取消").click());
    await submit(input, "本机文件");
    expect((await openMenu()).map(o => o.textContent)).toEqual(["下一首播放", "添加到播放列表", "收藏"]);
  } finally {
    if (previous) Object.defineProperty(navigator, "clipboard", previous);
    else Reflect.deleteProperty(navigator, "clipboard");
  }
});

it("单曲和全部播放使用去重后的匹配版本，跳过失效歌曲与缺失的本机文件", async () => {
  const play = vi.spyOn(usePlayList.getState(), "play").mockResolvedValue(undefined);
  const playList = vi.spyOn(usePlayList.getState(), "playList").mockResolvedValue(undefined);
  store.setState({
    folderItems: { [-1]: [song, { ...other, invalid: true }], [-2]: [song], [-3]: [{ ...file, audioUrl: undefined }] },
  });
  const input = await renderPage();
  await chooseScope("local");
  await submit(input, "夏夜");
  expect(container.querySelectorAll("li")).toHaveLength(3);
  const next = vi.spyOn(usePlayList.getState(), "addToNext").mockImplementation(() => {});
  const append = vi.spyOn(usePlayList.getState(), "addList").mockImplementation(() => {});
  const options = await openMenu();
  expect(options.map(o => o.textContent)).toEqual([
    "下一首播放",
    "添加到播放列表",
    "收藏",
    "下载音乐",
    ...(isWeb ? [] : ["下载视频"]),
    "在 B 站打开",
    "分享",
  ]);
  await act(async () => options[0].click());
  expect(next).toHaveBeenCalledExactlyOnceWith(itemToPlayItem(song));
  const reopened = await openMenu();
  await act(async () => reopened[1].click());
  expect(append).toHaveBeenCalledExactlyOnceWith([itemToPlayItem(song)]);
  expect(play).not.toHaveBeenCalled();
  expect(container.querySelectorAll('button[aria-label="播放"]')).toHaveLength(1);
  await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="播放"]')!.click());
  expect(play).toHaveBeenCalledExactlyOnceWith(itemToPlayItem(song));
  const all = Array.from(container.querySelectorAll("button")).find(b => b.textContent === "全部播放")!;
  await act(async () => all.click());
  expect(playList).toHaveBeenCalledExactlyOnceWith([itemToPlayItem(song)]);
  await submit(input, "第三乐章");
  expect(all).toBeDisabled();
  await submit(input, "没有的词");
  expect(container).toHaveTextContent("没有找到匹配的歌曲");
  expect(container.querySelectorAll("li")).toHaveLength(0);
});
