import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { AlignmentCache } from "../src/lib/alignment-cache.js";
import { config } from "../src/lib/config.js";
import { cacheKey } from "../src/lib/queue.js";
import { Replacements } from "../src/lib/replacements.js";
import { ALIGNER_VERSION, type Alignment } from "../src/lib/result.js";
import { SubmissionStore } from "../src/lib/submissions.js";

const bvid = "BV17x411w7KC",
  title = "晴天 - 周杰伦",
  lyricsHash = "0123456789abcdef";
const pages = [1, 2].map(page => ({ cid: page, page, part: "P" + page, duration: 260 }));
const view = { aid: 170001, bvid, title, videos: 2, pages };
let dir: string, store: SubmissionStore, cache: AlignmentCache, service: Replacements;
let paths: string[], status: number, code: number, server: ReturnType<typeof createServer>;
let response = view;
const target = (cid: string) => ({ bvid, cid, lyricsHash });
async function publish(cid: string) {
  const t = target(cid);
  await cache.put(cacheKey(t), {
    ...t,
    alignerVersion: ALIGNER_VERSION,
    video: { title, part: "P" + cid, durationSec: 260 },
    lines: [{ text: "不该公开的歌词", start: 0, score: 1, words: [] }],
  } as Alignment);
  await store.publish({ ...t, source: "auto", by: "private" });
}
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "biu-replacement-"));
  store = new SubmissionStore(dir);
  cache = new AlignmentCache(dir);
  paths = [];
  status = 200;
  code = 0;
  response = view;
  config.bilibiliMinIntervalMs = 0;
  config.alignWorker = "python";
  server = createServer((req, res) => {
    paths.push(req.url!);
    res.writeHead(status, { Location: "/forbidden", "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        code,
        data: req.url?.includes("search/type")
          ? { result: [{ bvid, title, aid: 170001, author: "UP", duration: "4:20" }], numPages: 3 }
          : response,
      }),
    );
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw Error();
  const send = globalThis.fetch;
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    const u = new URL(url);
    expect(u.hostname).toBe("api.bilibili.com");
    return send("http://127.0.0.1:" + address.port + u.pathname + u.search, init);
  });
  service = new Replacements(store, cache);
  await publish("1");
  await publish("2");
});
afterEach(async () => {
  vi.unstubAllGlobals();
  server.close();
  await rm(dir, { recursive: true, force: true });
});
const hits = async () => (await service.lookup([["晴天"]]))[0];
it("重建、命中及未命中零出站；同 BV 两个分 P 冷核验共一次，热核验零次", async () => {
  service = new Replacements(store, new AlignmentCache(dir));
  expect(await service.lookup([["另一首"]])).toEqual([[]]);
  const rows = await hits();
  expect(rows).toHaveLength(2);
  expect(JSON.stringify(rows)).not.toMatch(/不该公开|private/);
  expect(paths).toEqual([]);
  const got = await Promise.all(rows.map(r => service.verify("2", r)));
  expect(got.map(r => r.page).sort()).toEqual([1, 2]);
  await service.verify("3", rows[0]);
  expect(paths).toEqual(["/x/web-interface/view?bvid=" + bvid]);
  await store.unpublish(bvid, "1", lyricsHash);
  expect(await hits()).toHaveLength(1);
  await expect(service.verify("2", rows.find(x => x.cid === "1")!)).rejects.toMatchObject({
    code: "ALIGNMENT_WITHDRAWN",
  });
  expect(paths).toHaveLength(1);
});
it("手搜连点及同页只出站一次，其他账号不得用结果核验", async () => {
  response = { ...view, videos: 1, pages: pages.slice(0, 1) };
  const [r] = await Promise.all([service.search("1", "晴天", 1), service.search("1", "晴天", 1)]);
  await service.search("1", "晴天", 1);
  expect(paths).toHaveLength(1);
  await expect(service.verify("2", r.list[0])).rejects.toMatchObject({ code: "SEARCH_EXPIRED" });
  await service.verify("1", r.list[0]);
  expect(paths).toHaveLength(2);
});
it.each([302, 412, 429, 500])("HTTP %s 没有跳转、重试或误隔离", async s => {
  status = s;
  await expect(service.verify("2", (await hits())[0])).rejects.toThrow();
  expect(paths).toHaveLength(1);
  expect(await hits()).toHaveLength(2);
});
it.each([-403, 62004, -404])("未知状态 %s 不删除", async n => {
  code = n;
  await expect(service.verify("2", (await hits())[0])).rejects.toThrow();
  expect(await hits()).toHaveLength(2);
  expect(paths).toHaveLength(1);
});
it("完整分 P 缺页只隔离该页，重启仍生效", async () => {
  response = { ...view, videos: 1, pages: pages.slice(0, 1) };
  await expect(service.verify("2", (await hits()).find(x => x.cid === "2")!)).rejects.toThrow();
  service = new Replacements(store, cache);
  expect((await hits()).map(x => x.cid)).toEqual(["1"]);
  expect(paths).toHaveLength(1);
});
it("正常对齐的详情证据复用，不查 B 站", async () => {
  service.remember(view);
  await service.verify("2", (await hits())[0]);
  expect(paths).toHaveLength(0);
});
it("无缓存的发布、撤回后旧指针与换版不放行", async () => {
  const first = (await hits()).find(r => r.cid === "1")!;
  await store.publish({ ...target("1"), lyricsHash: "ffffffffffffffff", source: "admin" });
  expect((await hits()).map(r => r.cid)).toEqual(["2"]);
  await expect(service.verify("2", first)).rejects.toMatchObject({ code: "ALIGNMENT_WITHDRAWN" });
  expect(paths).toHaveLength(0);
});
it("不完整分 P 列表停止核验，不隔离原记录", async () => {
  response = { ...view, pages: pages.slice(0, 1) };
  await expect(service.verify("2", (await hits())[0])).rejects.toMatchObject({ code: "CHECK_UNKNOWN" });
  expect(await hits()).toHaveLength(2);
  expect(paths).toHaveLength(1);
});

it("核验请求已发出后撤回发布，响应不再生效", async () => {
  const row = (await hits())[0];
  const request = globalThis.fetch;
  let release!: () => void;
  const hold = new Promise<void>(resolve => {
    release = resolve;
  });
  vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
    const r = await request(url, options);
    await hold;
    return r;
  });
  const job = service.verify("2", row);
  await vi.waitFor(() => expect(paths).toHaveLength(1));
  await store.unpublish(row.bvid, row.cid, row.lyricsHash);
  release();
  await expect(job).rejects.toMatchObject({ code: "ALIGNMENT_WITHDRAWN" });
  expect(paths).toHaveLength(1);
});
it("缓存经过五分钟后才按需核验，过期本身不发请求", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() - 301000);
  try {
    service.remember(view);
  } finally {
    clock.mockRestore();
  }
  const row = (await hits())[0];
  expect(paths).toHaveLength(0);
  await service.verify("2", row);
  expect(paths).toHaveLength(1);
});
it("模拟超时后不重发", async () => {
  const request = globalThis.fetch;
  vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
    const r = await request(url, options);
    await r.body?.cancel();
    throw new DOMException("timeout", "TimeoutError");
  });
  await expect(service.verify("2", (await hits())[0])).rejects.toMatchObject({ code: "CHECK_UNKNOWN" });
  expect(paths).toHaveLength(1);
  expect(await hits()).toHaveLength(2);
});

it("手搜多分 P 必须选集，复用同一份详情，跨账号和无效分集不可用", async () => {
  const item = (await service.search("1", "合集", 1)).list[0];
  await expect(service.parts("2", item)).rejects.toMatchObject({ code: "SEARCH_EXPIRED" });
  const parts = await service.parts("1", item);
  expect(parts.map(p => p.cid)).toEqual(["1", "2"]);
  await expect(service.verify("1", item)).rejects.toMatchObject({ code: "PART_REQUIRED" });
  await expect(service.verify("2", { ...item, manualCid: "2" })).rejects.toMatchObject({ code: "SEARCH_EXPIRED" });
  await expect(service.verify("1", { ...item, manualCid: "3" })).rejects.toMatchObject({ code: "VIDEO_NOT_FOUND" });
  await expect(service.verify("1", { ...item, manualCid: "2" })).resolves.toMatchObject({
    page: 2,
    cid: "2",
    duration: 260,
  });
  expect(paths).toHaveLength(2);
});

it("自动推荐按需选集，凭有效发布信息读同一投稿，切换分集不重复出站", async () => {
  const row = (await hits()).find(r => r.cid === "2")!;
  await expect(service.parts("1", { ...row, lyricsHash: "bad" })).rejects.toMatchObject({
    code: "ALIGNMENT_WITHDRAWN",
  });
  expect(paths).toHaveLength(0);
  const parts = await service.parts("1", row);
  expect(parts.map(p => p.cid)).toEqual(["1", "2"]);
  expect((await hits())[0].pageCount).toBe(2);
  const selected = { bvid, aid: view.aid, manualCid: parts[0].cid };
  await expect(service.verify("2", selected)).rejects.toMatchObject({ code: "SEARCH_EXPIRED" });
  await expect(service.verify("1", selected)).resolves.toMatchObject({ cid: "1", page: 1 });
  expect(paths).toHaveLength(1);
});
