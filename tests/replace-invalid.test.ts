import { beforeEach, expect, test, vi } from "vitest";

import {
  autoReplaceFolder,
  confirmReplacement,
  findAnother,
  getSongKeyword,
  pauseReplacement,
  selectManual,
  undoReplacement,
} from "@/common/utils/replace-invalid";
import { lookupReplacements, verifyReplacement } from "@/service/lyrics-align";
import { encodeFavItems } from "@/service/sync/codec";
import { useLocalFavItemsStore as store, type LocalFavItem } from "@/store/local-fav-items";
import { usePlaylistSession } from "@/store/playlist-session";
vi.mock("@/platform", () => ({ default: { getStore: vi.fn(), setStore: vi.fn() } }));
vi.mock("@/service/lyrics-align", () => ({ lookupReplacements: vi.fn(), verifyReplacement: vi.fn() }));
const a: LocalFavItem = {
  rid: 100,
  bvid: "BV1xx411c7mD",
  type: 2,
  title: "周杰伦《晴天》",
  duration: 260,
  invalid: true,
  fav_time: 5,
  customArtist: "私人备注",
};
const b: ReplacementCandidate = {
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
const c = { ...b, bvid: "BV1Q541167Qg", aid: 455017605, cid: "33", duration: 261 };
const state = store.getState;
const log = () => state().replaceLogs[1][0];
const list = () => state().folderItems[1];
const lookup = vi.mocked(lookupReplacements);
const verify = vi.mocked(verifyReplacement);
beforeEach(() => {
  usePlaylistSession.setState({ mid: 1, ready: true });
  store.setState({ folderItems: { 1: [a] }, replaceLogs: {} });
  lookup.mockReset().mockResolvedValue([[b, c]]);
  verify.mockReset().mockImplementation(async v => v);
});
test("错歌排名第一、切换、暂停、重新打开、手选都不改收藏或同步", async () => {
  const before = state().folderItems;
  const snapshot = encodeFavItems(before);
  await autoReplaceFolder(1);
  expect(log().proposal).toEqual(b);
  expect(JSON.stringify(lookup.mock.calls)).not.toContain("私人");
  await findAnother(1, log());
  expect(log().proposal).toEqual(c);
  pauseReplacement(1, log());
  await autoReplaceFolder(1);
  expect(log().proposal).toBeUndefined();
  expect(selectManual(1, a, { aid: 5, bvid: "BVwrong", title: "另一首", duration: 80 })).toBe(true);
  expect(state().folderItems).toBe(before);
  expect(encodeFavItems(state().folderItems)).toEqual(snapshot);
  expect(verify).not.toHaveBeenCalled();
});
test("连续确认只保留一条记录，候选耗尽不还原，撤销回 A", async () => {
  await autoReplaceFolder(1);
  expect(await Promise.all([confirmReplacement(1, log()), confirmReplacement(1, log())])).toEqual([true, false]);
  expect(list()[0]).toMatchObject({
    rid: "22",
    cid: "22",
    page: 2,
    partTitle: "P2",
    fav_time: 5,
    customArtist: "私人备注",
  });
  state().markInvalidByPlayback({ type: "mv", bvid: b.bvid });
  await autoReplaceFolder(1);
  expect(state().replaceLogs[1]).toHaveLength(1);
  expect(log().proposal).toEqual(c);
  expect(list()[0].bvid).toBe(b.bvid);
  expect(await confirmReplacement(1, log())).toBe(true);
  await findAnother(1, log());
  expect(list()[0].bvid).toBe(c.bvid);
  expect(log().tried).toHaveLength(2);
  expect(undoReplacement(1, log())).toBe(true);
  expect(list()).toEqual([a]);
});
test.each(["切账号", "撤销意图", "恢复", "移除", "换候选", "同步变更"])("核验期间%s", async action => {
  await autoReplaceFolder(1);
  let active = true;
  const job = confirmReplacement(1, log(), () => active);
  if (action === "切账号") usePlaylistSession.setState({ mid: 2 });
  if (action === "撤销意图") active = false;
  if (action === "恢复") state().updateInvalidFlags(1, new Set(), new Set(["100"]));
  if (action === "移除") state().removeItem(1, 100);
  if (action === "换候选") await findAnother(1, log());
  if (action === "同步变更") store.setState({ folderItems: { 1: [{ ...a, fav_time: 44 }] } });
  expect(await job).toBe(false);
  expect(list().some(i => i.bvid === b.bvid)).toBe(false);
});
test.each(["翻唱", "Live", "填词", "伴奏", "Remix", "加速", "串烧"])("排除%s和单独歌手命中", async version => {
  lookup.mockResolvedValue([
    [
      { ...b, title: b.title + "【" + version + "】" },
      { ...c, title: "稻香 - 周杰伦" },
    ],
  ]);
  await autoReplaceFolder(1);
  expect(log().proposal).toBeUndefined();
});
test.each([{ duration: 0 }, { duration: 276 }, { title: "张三《晴天》" }, { title: "周杰伦《稻香》" }])(
  "弱证据 %j",
  async diff => {
    lookup.mockResolvedValue([[{ ...b, ...diff }]]);
    await autoReplaceFolder(1);
    expect(log().proposal).toBeUndefined();
  },
);
test("过期详情、重复目标不删除原项", async () => {
  await autoReplaceFolder(1);
  verify.mockResolvedValue({ ...b, cid: "23" });
  await expect(confirmReplacement(1, log())).rejects.toThrow();
  await findAnother(1, log());
  state().addItem(1, { ...a, bvid: c.bvid, rid: 33 });
  await expect(confirmReplacement(1, log())).rejects.toThrow();
  expect(list()).toHaveLength(2);
  expect(verify).toHaveBeenCalledTimes(1);
});
test("避免只预填歌手", () => expect(getSongKeyword("晴天 - 周杰伦")).toContain("晴天"));

test("旧版自动记录保留，手动撤销遇重复时两项都留下", async () => {
  const current = { ...a, rid: "22", bvid: b.bvid, title: b.title, invalid: false };
  store.setState({
    folderItems: { 1: [a, current] },
    replaceLogs: {
      1: [{ id: "100", original: a, current, status: "replaced", time: 1, tried: [b.bvid], mode: "auto" }],
    },
  });
  expect(undoReplacement(1, log())).toBe(false);
  expect(list()).toEqual([a, current]);
  expect(log().mode).toBe("auto");
});
test("查询失败不外搜，迟到的推荐不覆盖手选", async () => {
  lookup.mockRejectedValueOnce(Error("旧服务"));
  await autoReplaceFolder(1);
  expect(log().status).toBe("error");
  const pending = findAnother(1, log());
  expect(selectManual(1, a, { ...c, cid: undefined, lyricsHash: undefined })).toBe(true);
  await pending;
  expect(log().proposal?.bvid).toBe(c.bvid);
  expect(list()).toEqual([a]);
});
test("私人改名不参与共享检索", async () => {
  state().renameItem(1, 100, "私人改名");
  await autoReplaceFolder(1);
  expect(JSON.stringify(lookup.mock.calls)).not.toContain("私人");
  expect(log().proposal).toEqual(b);
});

test.each([
  ["周杰伦 - 晴天", "晴天 - 周杰伦", true],
  ["歌手《愛戀》", "爱恋 - 歌手", true],
  ["歌手《愛》", "爱 - 歌手", false],
  ["歌手《晴天》", "晴天 - 歌手【填翻】", false],
  ["歌手《晴天》", "晴天 - 歌手【改词】", false],
  ["歌手《晴天》", "晴天 - 歌手【原曲】", false],
  ["歌手《晴天》", "晴天 - 其他歌手", false],
] as const)("分 P 优先：%s / %s", async (partTitle, target, hit) => {
  store.setState({ folderItems: { 1: [{ ...a, title: "精选合集", partTitle, cid: "100" }] } });
  lookup.mockResolvedValue([[{ ...b, title: "另一张合集", partTitle: target }]]);
  await autoReplaceFolder(1);
  expect(!!log().proposal).toBe(hit);
  expect(list()[0].rid).toBe(100);
});
test("未就绪不读取或写入待确认，已恢复不采用旧确认", async () => {
  usePlaylistSession.setState({ ready: false });
  await autoReplaceFolder(1);
  expect(lookup).not.toHaveBeenCalled();
  expect(state().replaceLogs).toEqual({});
  usePlaylistSession.setState({ ready: true });
  await autoReplaceFolder(1);
  const stale = log();
  state().updateInvalidFlags(1, new Set(), new Set(["100"]));
  await autoReplaceFolder(1);
  expect(await confirmReplacement(1, stale)).toBe(false);
  expect(verify).not.toHaveBeenCalled();
});
test("保留两侧顺序，确认前无人写入其他存储", async () => {
  const left = { ...a, rid: 5, bvid: "BVleft", invalid: false },
    right = { ...left, rid: 6, bvid: "BVright" };
  store.setState({ folderItems: { 1: [left, a, right] } });
  const changed: string[] = [];
  const stop = store.subscribe((s, old) => {
    if (s.folderItems !== old.folderItems) changed.push("收藏");
  });
  try {
    await autoReplaceFolder(1);
    await findAnother(1, log());
    expect(changed).toEqual([]);
    expect(await confirmReplacement(1, log())).toBe(true);
    expect(changed).toEqual(["收藏"]);
    expect(list().map(x => x.rid)).toEqual([5, "33", 6]);
  } finally {
    stop();
  }
});
