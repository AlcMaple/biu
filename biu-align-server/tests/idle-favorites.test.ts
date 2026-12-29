import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { AlignmentCache, FailureCache } from "../src/lib/alignment-cache.js";
import { DraftStore, InputStore } from "../src/lib/drafts.js";
import { IdleFavorites, type ServerMatcher } from "../src/lib/idle-favorites.js";
import { IdleGate } from "../src/lib/idle.js";
import { writeJsonAtomic } from "../src/lib/json-file.js";
import { mockGetVideoPage, mockDownloadAudio, mockDownloadVideo, mockRunWorker } from "../src/lib/mock.js";
import { AlignQueue } from "../src/lib/queue.js";
import { RecognizedStore } from "../src/lib/recognized.js";
import { ScreenQueue } from "../src/lib/screen-queue.js";
import { SubmissionStore } from "../src/lib/submissions.js";

const bv = "BV13LFNzmEHG";
const lyrics = "[00:01.00]第一句歌词\n[00:04.00]第二句歌词\n[00:08.00]第三句歌词";
const found = { hit: { lyrics, from: "netease" as const }, exhausted: false };
const row = (cid?: string, extra: object = {}) => ({
  updatedAt: 1,
  payload: { folderId: 1, item: { rid: cid ?? 8, type: 2, bvid: bv, cid, title: "不应外发的私人标题", ...extra } },
});
const wait = (fn: () => void | Promise<void>) => vi.waitFor(fn, { interval: 10, timeout: 3000 });
const pause = (ms = 50) => new Promise(r => setTimeout(r, ms));
const clean: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of clean.splice(0)) await fn();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function setup() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "biu-idle-tests-"));
  const root = path.join(dir, "sync");
  await mkdir(root);
  const cache = new AlignmentCache(dir);
  const recognized = new RecognizedStore(dir);
  const submissions = new SubmissionStore(dir);
  const runWorker = vi.fn(mockRunWorker(2));
  const queue = new AlignQueue({
    cache,
    failures: new FailureCache(dir),
    drafts: new DraftStore(dir),
    inputs: new InputStore(dir),
    runWorker,
    getVideoPage: mockGetVideoPage,
    downloadAudio: mockDownloadAudio,
    workDir: path.join(dir, "work"),
    onAligned: async ({ bvid, cid, lyricsHash }) => {
      await submissions.publishIfEmpty({ bvid, cid, lyricsHash, source: "auto" });
    },
  });
  const runScreen = vi.fn(async () => ({
    from: "screen" as const,
    confident: true,
    lines: [1, 4, 8].map(t => ({ t, text: "画面歌词" + t })),
  }));
  const screen = new ScreenQueue({
    recognized,
    runScreen,
    getVideoPage: mockGetVideoPage,
    downloadVideo: mockDownloadVideo,
    workDir: path.join(dir, "work"),
  });
  const idle = new IdleGate(() => queue.foregroundBusy || screen.foregroundBusy);
  const resolve = vi.fn(async (_bv: string, cid?: string, page?: number) => ({
    cid: cid ?? String(page ?? 1),
    title: "公开标题" + (cid ?? page ?? 1),
    duration: 180,
  }));
  const search = vi.fn<ServerMatcher["search"]>(async () => found);
  const matcher = { search, version: 6, looksLikeTianci: () => false };
  const newRunner = () =>
    new IdleFavorites(root, { queue, screen, cache, submissions, recognized, idle, resolve, matcher }, 5);
  let runner = newRunner();
  const start = () => runner.start();
  const restart = async () => {
    runner.stop();
    runner = newRunner();
    await runner.start();
  };
  const file = (mid = "1") => path.join(root, mid, "fav-items.json");
  const save = async (data: Record<string, unknown>, mid = "1") => writeJsonAtomic(file(mid), { version: 1, data });
  const published = async (cid: string) => expect(await submissions.getPublished(bv, cid)).toBeDefined();
  clean.push(async () => {
    runner.stop();
    await pause(20);
    await rm(dir, { recursive: true, force: true });
  });
  return {
    root,
    save,
    file,
    search,
    start,
    restart,
    idle,
    recognized,
    runWorker,
    runScreen,
    published,
    resolve,
    matcher,
    submissions,
    queue,
  };
}

it("客户端为零：启动扫现有收藏，跨账号去重、按人轮转、分 P 不串，重启复用", async () => {
  const x = await setup();
  await x.save({
    a: row("1"),
    b: row("1"),
    c: row("2"),
    d: row("4", { invalid: true }),
    e: row("5", { source: "local", audioUrl: "file:///secret" }),
    f: { __deleted: true },
    g: row(undefined, { page: 2 }),
  });
  await x.save({ x: row("3"), y: row("1") }, "2");
  const before = await readFile(x.file(), "utf8");
  await x.start();
  await wait(() => x.published("2"));
  await wait(() => x.published("3"));
  await pause();
  expect(x.search.mock.calls.map(c => c[0])).toEqual(["公开标题1", "公开标题3", "公开标题2"]);
  expect(x.runWorker).toHaveBeenCalledTimes(3);
  expect(await readFile(x.file(), "utf8")).toBe(before);
  await x.restart();
  await pause(125);
  expect(x.search).toHaveBeenCalledTimes(3);
  expect(x.runWorker).toHaveBeenCalledTimes(3);
});

it("空目录停止工作，原子替换快照后唤醒，缺 cid 按首 P，已识别只补对齐", async () => {
  const x = await setup();
  await mkdir(path.dirname(x.file()));
  await x.recognized.put({ bvid: bv, cid: "1", v: 6, by: "7", lyrics, from: "qq" });
  await x.start();
  await pause();
  expect(x.resolve).not.toHaveBeenCalled();
  await x.save({ a: row() });
  await wait(() => x.published("1"));
  expect(x.search).not.toHaveBeenCalled();
  expect(x.runWorker).toHaveBeenCalledTimes(1);
});

it("有播放时不领取；不同曲打断搜索，暂停后续做，无误标", async () => {
  const x = await setup();
  await x.save({ a: row("1") });
  x.idle.play("a", "other");
  x.idle.play("b", "other");
  x.idle.play("a");
  x.search.mockImplementationOnce(
    async (_title, _duration, signal) =>
      new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
  );
  await x.start();
  await pause();
  expect(x.resolve).not.toHaveBeenCalled();
  x.idle.play("b");
  await wait(() => expect(x.search).toHaveBeenCalledTimes(1));
  x.idle.play("c", "other");
  await pause();
  expect(x.search.mock.calls[0][2].aborted).toBe(true);
  expect((await x.recognized.get(bv, "1")).missingUntil).toBeNull();
  x.idle.play("c");
  await wait(() => x.published("1"));
  expect(x.search).toHaveBeenCalledTimes(2);
});

it("播放同曲接手搜索，停止领取，暂停后只做剩余对齐", async () => {
  const x = await setup();
  await x.save({ a: row("1") });
  let finish!: () => void;
  x.search.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finish = () => resolve(found);
      }),
  );
  await x.start();
  await wait(() => expect(x.search).toHaveBeenCalledTimes(1));
  x.idle.play("b", bv + "/1");
  finish();
  await wait(async () => expect((await x.recognized.get(bv, "1")).recognized).toBeTruthy());
  expect(x.runWorker).not.toHaveBeenCalled();
  x.idle.play("b");
  await wait(() => x.published("1"));
  expect(x.search).toHaveBeenCalledTimes(1);
});

it("删除候选时取消正在进行的搜索，晚到结果不保存", async () => {
  const x = await setup();
  await x.save({ a: row("1") });
  let end!: () => void;
  x.search.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        end = () => resolve(found);
      }),
  );
  await x.start();
  await wait(() => expect(x.search).toHaveBeenCalledTimes(1));
  await x.save({ a: { __deleted: true } });
  await wait(() => expect(x.search.mock.calls[0][2].aborted).toBe(true));
  end();
  await pause();
  expect((await x.recognized.get(bv, "1")).recognized).toBeNull();
  expect(x.runWorker).not.toHaveBeenCalled();
});

it("查无跨重启跳过，下一首正常；新歌词到达后自动补齐", async () => {
  const x = await setup();
  await x.save({ a: row("1"), b: row("2") });
  x.search.mockResolvedValueOnce({ hit: null, exhausted: true });
  await x.start();
  await wait(() => x.published("2"));
  expect((await x.recognized.get(bv, "1")).missingUntil).toBeGreaterThan(Date.now());
  await x.restart();
  await pause();
  expect(x.search).toHaveBeenCalledTimes(2);
  await x.recognized.put({ bvid: bv, cid: "1", v: 6, by: "7", lyrics, from: "qq" });
  await wait(() => x.published("1"));
  expect(x.search).toHaveBeenCalledTimes(2);
});

it("超时不误标，填词歌只走画面识别，普通歌继续", async () => {
  const x = await setup();
  await x.save({ a: row("1"), b: row("2"), c: row("3") });
  x.search.mockRejectedValueOnce(new Error("TIMEOUT"));
  x.matcher.looksLikeTianci = vi.fn((title?: string) => title === "公开标题2");
  await x.start();
  await wait(() => x.published("3"));
  expect(x.runScreen).toHaveBeenCalledTimes(1);
  expect((await x.recognized.get(bv, "1")).missingUntil).toBeNull();
  expect((await x.recognized.get(bv, "2")).recognized?.from).toBe("screen");
  expect(x.search).toHaveBeenCalledTimes(2);
});

it.each([429, 503])("真实打包的匹配器收到 %i 后停止，不能换歌继续请求", async status => {
  const x = await setup();
  await x.save({ a: row("1"), b: row("2") });
  const api: ServerMatcher = await import("../dist/matcher.js");
  const upstream = vi.fn(async () => new Response("busy", { status }));
  vi.stubGlobal("fetch", upstream);
  x.search.mockImplementation(api.search);
  await x.start();
  await wait(() => expect(upstream).toHaveBeenCalledTimes(1));
  await pause(120);
  expect(upstream).toHaveBeenCalledTimes(1);
  expect(x.search).toHaveBeenCalledTimes(1);
  expect((await x.recognized.get(bv, "1")).missingUntil).toBeNull();
});

it("运行打包后的同一套评分：公开标题命中一次，零秒开头的歌词独立检查对齐质量", async () => {
  const x = await setup();
  await x.save({ a: row("1") });
  const api: ServerMatcher = await import("../dist/matcher.js");
  const urls: URL[] = [];
  vi.stubGlobal("fetch", async (target: URL) => {
    urls.push(target);
    return Response.json(
      target.pathname.includes("/search/")
        ? { code: 200, result: { songs: [{ id: 42, name: "公开标题1", duration: 180000 }] } }
        : { code: 200, lrc: { lyric: lyrics.replace("01.00", "00.00") } },
    );
  });
  x.search.mockImplementation(api.search);
  await x.start();
  await wait(() => x.published("1"));
  expect(urls[0].searchParams.get("s")).toBe("公开标题1");
  expect(urls[1].searchParams.get("id")).toBe("42");
  expect(urls).toHaveLength(2);
  expect(x.runWorker).toHaveBeenCalledTimes(1);
  expect((await x.recognized.get(bv, "1")).recognized).toBeNull();
});

it("同首重新产生更高版本的匹配策略，旧查无失效", async () => {
  const x = await setup();
  await x.save({ a: row("1") });
  await x.recognized.put({ bvid: bv, cid: "1", v: 5, by: "7", missing: true });
  await x.start();
  await wait(() => x.published("1"));
  expect(x.search).toHaveBeenCalledTimes(1);
});

it("对齐中的任务遇到另一首播放立即让路，重新闲置后从已识别歌词继续", async () => {
  const x = await setup();
  await x.save({ a: row("1") });
  let aborted = false;
  x.runWorker.mockImplementationOnce(
    async (_a, _b, _c, opts) =>
      new Promise((_resolve, reject) => {
        opts!.signal!.addEventListener("abort", () => {
          aborted = true;
          reject(opts!.signal!.reason);
        });
      }),
  );
  await x.start();
  await wait(() => expect(x.runWorker).toHaveBeenCalledTimes(1));
  x.idle.play("d", "other");
  await wait(() => expect(aborted).toBe(true));
  expect(await x.submissions.getPublished(bv, "1")).toBeUndefined();
  x.idle.play("d");
  await wait(() => x.published("1"));
  expect(x.search).toHaveBeenCalledTimes(1);
  expect(x.runWorker).toHaveBeenCalledTimes(2);
});

it("后台对齐期间新识别版本到达，旧 worker 让出资源并按新内容重算", async () => {
  const x = await setup();
  await x.save({ a: row("1") });
  x.runWorker.mockImplementationOnce(
    async (_a, _b, _c, opts) =>
      new Promise((_resolve, reject) => {
        opts!.signal!.addEventListener("abort", () => reject(opts!.signal!.reason));
      }),
  );
  await x.start();
  await wait(() => expect(x.runWorker).toHaveBeenCalledTimes(1));
  await x.recognized.put({
    bvid: bv,
    cid: "1",
    v: 7,
    lyrics: lyrics.replace("第一句歌词", "手工核实新歌词"),
    from: "qq",
    by: "7",
  });
  await wait(() => x.published("1"));
  expect(x.runWorker).toHaveBeenCalledTimes(2);
  expect(x.runWorker.mock.calls[1][1][0].text).toBe("手工核实新歌词");
});

it("磁盘空间不足时停止后台取词与对齐，不接着拉下一首", async () => {
  const x = await setup();
  await x.save({ a: row("1"), b: row("2") });
  x.runWorker.mockRejectedValueOnce(Object.assign(new Error("No space left on device"), { code: "ENOSPC" }));
  await x.start();
  await wait(() => expect(x.runWorker).toHaveBeenCalledTimes(1));
  await pause(100);
  expect(x.runWorker).toHaveBeenCalledTimes(1);
  expect(x.search).toHaveBeenCalledTimes(1);
  expect(await x.submissions.getPublished(bv, "1")).toBeUndefined();
});
