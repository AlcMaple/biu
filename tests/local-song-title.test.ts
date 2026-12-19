import { afterEach, expect, test } from "vitest";

import { itemToPlayItem } from "@/common/utils/fav";
import { reconcileLocalTitles } from "@/common/utils/local-song-title";
import { lyricsCacheKey } from "@/components/lyrics/alignment";
import { type LocalFavItem, useLocalFavItemsStore } from "@/store/local-fav-items";

const song: LocalFavItem = { type: 2, bvid: "BVabc", cid: "11", rid: 11, title: "专辑-P1", fav_time: 1 };
const other = { ...song, cid: "12", rid: 12, title: "专辑-P2" };
const store = useLocalFavItemsStore;
afterEach(() => {
  store.setState({ folderItems: {} });
});

test("改名同步已有和后来收藏的同一分 P，收藏时间独立，歌词对齐键不变", () => {
  store.setState({ folderItems: { [-1]: [song], [-2]: [{ ...song, rid: "11", fav_time: 2 }, other] } });
  const { renameItem, getItems, addItem } = store.getState();
  renameItem(-2, "11", "主题曲");
  addItem(-3, song);
  for (const id of [-1, -2, -3]) {
    const item = getItems(id)[0];
    expect(item).toMatchObject({ title: "主题曲", publicTitle: "专辑-P1" });
    expect(lyricsCacheKey(itemToPlayItem(item))).toBe("BVabc-11");
  }
  expect(getItems(-1)[0].fav_time).toBe(1);
  expect(getItems(-2)[0].fav_time).toBe(2);
  expect(getItems(-2)[1]).toBe(other);
  renameItem(-1, 11, "再次修改");
  expect(getItems(-3)[0]).toMatchObject({ title: "再次修改", publicTitle: "专辑-P1" });
});

test("历史数据以明确改过的歌名为准，冲突不按收藏时间猜测", () => {
  const edited = { ...song, publicTitle: song.title, title: "主题曲" };
  const folders = { 1: [edited], 2: [{ ...song, fav_time: 100 }] };
  expect(reconcileLocalTitles(folders)[2][0].title).toBe("主题曲");
  const conflict = { ...folders, 3: [{ ...edited, title: "另一个名字" }] };
  expect(reconcileLocalTitles(conflict)).toEqual(conflict);
});

test("同编号的本地文件、在线音频和其他视频互不影响", () => {
  const local = { ...song, type: 12, source: "local" as const, bvid: undefined, cid: undefined };
  const online = { ...local, source: "online" as const };
  store.setState({ folderItems: { 1: [local], 2: [online], 3: [song], 4: [{ ...local, rid: "11" }] } });
  store.getState().renameItem(1, 11, "本地文件");
  expect(store.getState().getItems(4)[0].title).toBe("本地文件");
  expect(store.getState().getItems(2)[0]).toBe(online);
  expect(store.getState().getItems(3)[0]).toBe(song);
});
