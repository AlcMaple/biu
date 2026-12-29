import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import type { WorkerOutput } from "../src/lib/result.js";

import { AlignmentCache, FailureCache } from "../src/lib/alignment-cache.js";
import { DraftStore, InputStore } from "../src/lib/drafts.js";
import { AlignError } from "../src/lib/errors.js";
import { AlignQueue, type JobOrigin, type QueueDeps } from "../src/lib/queue.js";

const page = { bvid: "BV13LFNzmEHG", cid: "1", title: "跳楼机", part: "", durationSec: 200 };
const goodOutput: WorkerOutput = {
  lang: "zh",
  lines: [{ text: "你好", chars: ["你", "好"], t: [1, 1.5], score: 0.4 }],
  offset: 0,
  frameMs: 20,
  timelineMatch: null,
};

async function setup(over: Partial<QueueDeps> = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "biu-align-test-"));
  const release: (() => void)[] = [];
  const runWorker = vi.fn(
    () =>
      new Promise<WorkerOutput>(resolve => {
        release.push(() => resolve(goodOutput));
      }),
  );
  const deps: QueueDeps = {
    cache: new AlignmentCache(dir),
    failures: new FailureCache(dir),
    drafts: new DraftStore(dir),
    inputs: new InputStore(dir),
    runWorker,
    getVideoPage: vi.fn(async () => page),
    downloadAudio: vi.fn(async () => {}),
    workDir: path.join(dir, "work"),
    ...over,
  };
  return { queue: new AlignQueue(deps), deps, release, runWorker };
}

const job = (mid: string, lyricsHash: string, origin: JobOrigin = "auto") => ({
  mid,
  origin,
  bvid: page.bvid,
  cid: "1",
  lyricsHash,
  lines: [{ t: 0, text: "你好" }],
});

const waitWorker = (release: Array<() => void>) => vi.waitFor(() => expect(release.length).toBeGreaterThan(0));
const waitIdle = (queue: AlignQueue) => vi.waitFor(() => expect(queue.foregroundBusy).toBe(false));

describe("AlignQueue", () => {
  it("只有管理员手动重跑和上传才允许 worker 忽略对不上的原时间；自动对齐不放宽", async () => {
    const { queue, release, runWorker } = await setup();
    await queue.submit(job("1", "loose-auto"));
    await vi.waitFor(() => expect(runWorker).toHaveBeenCalledTimes(1));
    expect(runWorker.mock.calls[0][3]).toEqual({ looseTimes: false });
    release.shift()!();
    await queue.submit(job("1", "loose-manual", "manual"));
    await vi.waitFor(() => expect(runWorker).toHaveBeenCalledTimes(2));
    expect(runWorker.mock.calls[1][3]).toEqual({ looseTimes: true });
    release.shift()!();
    await queue.submit(job("1", "loose-upload", "upload"));
    await vi.waitFor(() => expect(runWorker).toHaveBeenCalledTimes(3));
    expect(runWorker.mock.calls[2][3]).toEqual({ looseTimes: true });
    release.shift()!();
  });

  it("同时只跑一个；同一份歌词重复提交复用同一任务；完成后命中缓存不再排队", async () => {
    const { queue, release, runWorker } = await setup();
    const a = await queue.submit(job("1", "h1"));
    const again = await queue.submit(job("2", "h1"));
    expect(again.id).toBe(a.id);
    const b = await queue.submit(job("2", "h2"));
    await waitWorker(release);
    expect(runWorker).toHaveBeenCalledTimes(1);
    expect(queue.get(b.id!)).toMatchObject({ state: "queued", position: 1 });

    release.shift()!();
    // 完成要落盘，固定等 20 ms 在机器忙时会偶发不够
    await vi.waitFor(() => expect(runWorker).toHaveBeenCalledTimes(2));
    expect(queue.get(a.id!).state).toBe("done");

    const cached = await queue.submit(job("3", "h1"));
    expect(cached).toMatchObject({ id: null, state: "done" });
    expect(cached.alignment?.lines[0].words.map(w => w.text)).toEqual(["你", "好"]);
  });

  it("不设上限：同一人可以排很多首；出队按人轮转，每人先跑最近点的那首", async () => {
    const { queue, release } = await setup();
    await queue.submit(job("0", "running"));
    await waitWorker(release);
    const a1 = await queue.submit(job("A", "a1"));
    await new Promise(r => setTimeout(r, 2));
    const a2 = await queue.submit(job("A", "a2"));
    await new Promise(r => setTimeout(r, 2));
    const a3 = await queue.submit(job("A", "a3"));
    const b1 = await queue.submit(job("B", "b1"));
    // A 最近点的 a3 先，然后轮到 B，再回到 A 的更早的歌
    expect([a3, b1, a2, a1].map(v => queue.get(v.id!).position)).toEqual([1, 2, 3, 4]);
    release.shift()!();
    await waitWorker(release);
    expect(queue.get(a3.id!).state).toBe("running");
  });

  it("管理员手动对齐插到队首，并跳过成功缓存重跑", async () => {
    const { queue, release, runWorker } = await setup();
    const first = await queue.submit(job("1", "h1"));
    await queue.submit(job("2", "h2"));
    const m = await queue.submit(job("900", "h3", "manual"));
    expect(queue.get(m.id!).position).toBe(1);
    await waitWorker(release);
    release.shift()!();
    await waitWorker(release);
    expect(queue.get(m.id!).state).toBe("running");
    release.shift()!();
    await waitWorker(release);
    release.shift()!();
    await waitIdle(queue);
    expect(queue.get(first.id!).state).toBe("done");
    const rerun = await queue.submit(job("900", "h1", "manual"));
    expect(rerun.id).not.toBeNull();
    await waitWorker(release);
    expect(runWorker).toHaveBeenCalledTimes(4);
  });

  it("歌词对不上记下来，后面的人直接拿到失败不再排队；服务器侧失败不记", async () => {
    let fail: AlignError = new AlignError("BILIBILI_RATE_LIMITED");
    const { queue } = await setup({
      getVideoPage: vi.fn(async () => {
        throw fail;
      }),
    });
    const a = await queue.submit(job("1", "h1"));
    await waitIdle(queue);
    expect(queue.get(a.id!).error?.code).toBe("BILIBILI_RATE_LIMITED");
    expect((await queue.submit(job("2", "h1"))).id).not.toBeNull();
    await waitIdle(queue);

    fail = new AlignError("LYRICS_MISMATCH");
    const b = await queue.submit(job("1", "h2"));
    await waitIdle(queue);
    expect(queue.get(b.id!).error?.code).toBe("LYRICS_MISMATCH");
    expect(await queue.submit(job("3", "h2"))).toMatchObject({
      id: null,
      state: "failed",
      error: { code: "LYRICS_MISMATCH" },
    });
    // 管理员手动对齐不吃这层记录，用来复查
    expect((await queue.submit(job("900", "h2", "manual"))).id).not.toBeNull();
  });

  it("自动对齐成功后回调，带上来源", async () => {
    const onAligned = vi.fn(async () => {});
    const { queue, release } = await setup({ onAligned });
    await queue.submit(job("1", "h1"));
    await waitWorker(release);
    release.shift()!();
    await waitIdle(queue);
    expect(onAligned).toHaveBeenCalledWith(expect.objectContaining({ origin: "auto", lyricsHash: "h1" }));
  });

  it("查不到的任务给 JOB_NOT_FOUND", async () => {
    const { queue } = await setup();
    expect(() => queue.get("nope")).toThrow(AlignError);
  });

  it("管理员手动对齐的结果只进草稿，不碰所有人在用的缓存；再提交直接给回草稿，force 才重跑", async () => {
    const { queue, deps, release, runWorker } = await setup();
    const auto = await queue.submit(job("1", "h1"));
    await waitWorker(release);
    release.shift()!();
    await waitIdle(queue);
    const live = await deps.cache.get(`${page.bvid}/1/h1`);
    expect(live).toBeDefined();
    expect(queue.get(auto.id!).state).toBe("done");

    const m = await queue.submit(job("900", "h1", "manual"));
    await waitWorker(release);
    release.shift()!();
    await vi.waitFor(() => expect(queue.get(m.id!)).toMatchObject({ state: "done", draft: true }));
    expect(await deps.cache.get(`${page.bvid}/1/h1`)).toEqual(live);
    expect(await deps.drafts.get({ bvid: page.bvid, cid: "1", lyricsHash: "h1" })).toMatchObject({ by: "900" });
    expect(await deps.inputs.get(`${page.bvid}/1/h1`)).toEqual([{ t: 0, text: "你好" }]);

    expect(await queue.submit(job("900", "h1", "manual"))).toMatchObject({ id: null, state: "done", draft: true });
    expect(runWorker).toHaveBeenCalledTimes(2);
    const forced = await queue.submit({ ...job("900", "h1", "manual"), force: true });
    expect(forced.id).not.toBeNull();
    await waitWorker(release);
    expect(runWorker).toHaveBeenCalledTimes(3);
  });

  it("手动重跑和同一份歌词的自动任务不合并，手动的失败也不记成粘滞失败", async () => {
    const { queue, deps } = await setup({
      getVideoPage: vi.fn(async () => {
        throw new AlignError("LYRICS_MISMATCH");
      }),
    });
    const a = await queue.submit(job("1", "h1"));
    const m = await queue.submit(job("900", "h1", "manual"));
    expect(m.id).not.toBe(a.id);
    await waitIdle(queue);
    expect(queue.get(m.id!).error?.code).toBe("LYRICS_MISMATCH");
    const m2 = await queue.submit(job("900", "h2", "manual"));
    await waitIdle(queue);
    expect(queue.get(m2.id!).state).toBe("failed");
    expect(await deps.failures.get(`${page.bvid}/1/h2`)).toBeUndefined();
  });
});

import { IdleGate } from "../src/lib/idle.js";
describe("idle gate", () => {
  it("另一台仍在播放、本机暂停、过期、公平轮转和单一领取", () => {
    let now = 0;
    const gate = new IdleGate(
      () => false,
      () => now,
    );
    gate.play("one", "A");
    gate.play("two", "B");
    gate.play("one");
    expect(gate.request("1", "one").token).toBeUndefined();
    now += 18001;
    const lease = gate.request("1", "one").token!;
    expect(lease).toBeTruthy();
    expect(gate.request("1", "other").token).toBeUndefined();
    expect(gate.request("2", "two").token).toBeUndefined();
    gate.request("1", "one", lease, true);
    expect(gate.request("1", "one").token).toBeUndefined();
    expect(gate.request("2", "two").token).toBeTruthy();
    gate.interrupt();
  });
  it("运行或等待前台任务时禁止领取，前台全部完成才放行", async () => {
    const { queue, release } = await setup();
    const gate = new IdleGate(() => queue.foregroundBusy);
    await queue.submit(job("1", "a"));
    await queue.submit(job("2", "b"));
    await vi.waitFor(() => expect(release).toHaveLength(1));
    expect(gate.request("3", "D").token).toBeUndefined();
    release[0]();
    await vi.waitFor(() => expect(release).toHaveLength(2));
    expect(gate.request("3", "D").token).toBeUndefined();
    release[1]();
    await vi.waitFor(() => expect(queue.foregroundBusy).toBe(false));
    expect(gate.request("3", "D").token).toBeTruthy();
    gate.interrupt();
  });
  it("运行中的 A 收到取消，B 先完成，A 重新领取；同版提升不重复计算", async () => {
    const events: string[] = [];
    const { queue, deps } = await setup({
      runWorker: async (_a, _l, _d, opts) => {
        events.push("run");
        if (events.length === 1)
          await new Promise<void>(resolve =>
            opts!.signal!.addEventListener("abort", () => {
              events.push("abort");
              resolve();
            }),
          );
        return goodOutput;
      },
    });
    const gate = new IdleGate(() => queue.foregroundBusy);
    queue.onForeground = () => gate.interrupt();
    const track = page.bvid + "/1";
    const issue = () => gate.ticket("1", gate.request("1", "D").token, track)!;
    const a = await queue.submit({ ...job("1", "a"), ticket: issue() });
    await vi.waitFor(() => expect(events).toEqual(["run"]));
    gate.play("D2", page.bvid + "/2");
    const b = await queue.submit({ ...job("2", "b"), cid: "2" });
    await vi.waitFor(() => expect(queue.get(b.id!).state).toBe("done"));
    expect(queue.get(a.id!).error?.code).toBe("IDLE_INTERRUPTED");
    expect(events).toEqual(["run", "abort", "run"]);
    gate.play("D2");
    const resumed = await queue.submit({ ...job("1", "a"), ticket: issue() });
    gate.play("D2", track);
    const joined = await queue.submit(job("2", "a"));
    await vi.waitFor(() => expect(queue.get(resumed.id!).state).toBe("done"));
    expect(joined.id === resumed.id || joined.state === "done").toBe(true);
    expect(deps.downloadAudio).toHaveBeenCalledTimes(3);
    expect(events).toEqual(["run", "abort", "run", "run"]);
  });
});

it("同曲仅提优搜词，别人切到另一首立即撤销；未提交的旧领取权过期失效", () => {
  let now = 0;
  const gate = new IdleGate(
    () => false,
    () => now,
  );
  const token = gate.request("1", "a").token!;
  const search = { track: "A/1", v: 6 };
  gate.request("1", "a", token, false, search);
  gate.play("b", search.track);
  expect(gate.searching(search.track)).toBe(6);
  expect(gate.request("1", "a", token, false, search).token).toBe(token);
  expect(() => gate.ticket("1", token, search.track)).toThrow();
  gate.play("b", "A/2");
  expect(gate.searching(search.track)).toBeUndefined();
  gate.play("b");
  const expired = gate.request("1", "a").token!;
  now = 18001;
  expect(() => gate.ticket("1", expired, "A/1")).toThrow();
});

it("工作盘不足在下载前即停止，不写粘滞失败，释放空间后能手动重跑", async () => {
  let freeMiB = 5;
  const { queue, deps, runWorker, release } = await setup({
    availableWorkBytes: async () => freeMiB * 1024 ** 2,
    getVideoPage: async () => ({ ...page, durationSec: 358 }),
  });
  const failed = await queue.submit(job("1", "space"));
  await waitIdle(queue);
  expect(queue.get(failed.id!)).toMatchObject({
    state: "failed",
    error: { code: "STORAGE_FULL" },
    diagnostics: { step: "prepare", availableMiB: 5, requiredMiB: 305, durationSec: 358, inputLines: 1 },
  });
  expect(deps.downloadAudio).not.toHaveBeenCalled();
  expect(runWorker).not.toHaveBeenCalled();
  expect(await deps.failures.get(`${page.bvid}/1/space`)).toBeUndefined();
  freeMiB = 1024;
  const retried = await queue.submit(job("900", "space", "manual"));
  await waitWorker(release);
  release.shift()!();
  await waitIdle(queue);
  expect(queue.get(retried.id!)).toMatchObject({ state: "done", draft: true });
  expect(runWorker).toHaveBeenCalledTimes(1);
});

it("匹配检查失败和缓存命中时都保留统计，失败不产生可发布的草稿", async () => {
  const { queue, deps } = await setup({ runWorker: async () => ({ ...goodOutput, lang: "ja", timelineMatch: 0.12 }) });
  const input = { ...job("1", "mismatch"), lines: [{ t: 1, text: "音符" }] };
  const result = await queue.submit(input);
  await waitIdle(queue);
  expect(queue.get(result.id!)).toMatchObject({
    error: { code: "LYRICS_MISMATCH" },
    diagnostics: { step: "verify", quality: { timelineMatch: 0.12 } },
  });
  expect(await queue.submit(input)).toMatchObject({
    id: null,
    diagnostics: { step: "cache", cachedAt: expect.any(Number), quality: { timelineMatch: 0.12 } },
  });
  expect(await deps.drafts.latest(page.bvid, "1")).toBeUndefined();
});
