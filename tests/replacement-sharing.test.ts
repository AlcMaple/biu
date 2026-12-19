// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { autoReplaceFolder, confirmReplacement } from "@/common/utils/replace-invalid";
import { lyricsCacheKey, alignmentToLines } from "@/components/lyrics/alignment";
import { getPublishedLyrics } from "@/service/lyrics-align";
import { useLocalFavItemsStore as store } from "@/store/local-fav-items";
import { usePlaylistSession } from "@/store/playlist-session";
const transport = vi.hoisted(() => vi.fn<(req: AlignRequest) => Promise<AlignResponse>>());
vi.mock("@/platform", () => ({
  default: { getStore: vi.fn(), setStore: vi.fn(), alignRequest: transport },
  log: console,
}));
it("甲自动发布，乙确认目标 P2 后复用其逐字歌词，不再调用对齐或外搜", async () => {
  vi.stubEnv("JWT_SECRET", "test-only");
  vi.stubEnv("ALIGN_WORKER", "mock");
  const dir = await mkdtemp(join(tmpdir(), "biu-sharing-"));
  try {
    const { AlignmentCache, FailureCache } = await import("../biu-align-server/src/lib/alignment-cache");
    const { DraftStore, InputStore } = await import("../biu-align-server/src/lib/drafts");
    const { SubmissionStore } = await import("../biu-align-server/src/lib/submissions");
    const { AlignQueue, cacheKey } = await import("../biu-align-server/src/lib/queue");
    const { Replacements } = await import("../biu-align-server/src/lib/replacements");
    const { parseLyrics, lyricsHash } = await import("../biu-align-server/src/lib/lyrics");
    const cache = new AlignmentCache(dir, "mock");
    const submissions = new SubmissionStore(dir);
    const service = new Replacements(submissions, cache);
    const bvid = "BV17x411w7KC",
      cid = "22",
      title = "晴天 - 周杰伦";
    const worker = vi.fn();
    const queue = new AlignQueue({
      cache,
      failures: new FailureCache(dir),
      drafts: new DraftStore(dir),
      inputs: new InputStore(dir),
      workDir: dir,
      getVideoPage: async () => {
        service.remember({
          bvid,
          title,
          aid: 170001,
          videos: 2,
          pages: [
            { page: 1, cid: 11, duration: 20, part: "介绍" },
            { page: 2, cid: 22, duration: 260, part: "P2" },
          ],
        });
        return { bvid, cid, title, part: "P2", durationSec: 260 };
      },
      downloadAudio: async () => {},
      runWorker: async (_, lines) => {
        worker();
        return {
          lang: "zh",
          lines: lines.map((l, i) => ({
            text: l.text,
            chars: [...l.text],
            t: [...l.text].map((_, k) => 1 + i * 2 + k * 0.3),
            score: 0.4,
          })),
          offset: 0,
          frameMs: 20,
          timelineMatch: null,
        };
      },
      onAligned: async job => {
        if (job.origin === "auto")
          await submissions.publishIfEmpty({ bvid, cid, lyricsHash: job.lyricsHash, source: "auto" });
      },
    });
    const lines = parseLyrics("[00:01.00]你好\n[00:03.00]世界");
    const job = await queue.submit({ mid: "1", origin: "auto", bvid, cid, lyricsHash: lyricsHash(lines), lines });
    await expect.poll(() => queue.get(job.id!).state).toBe("done");
    transport.mockImplementation(async req => {
      const body = req.body as { groups: string[][]; bvid: string; cid: string };
      if (req.path === "/replacements/lookup") return { status: 200, data: await service.lookup(body.groups) };
      if (req.path === "/replacements/verify") return { status: 200, data: await service.verify("2", body) };
      if (req.path === "/lyrics/" + bvid + "/" + cid) {
        const p = await submissions.getPublished(bvid, cid);
        return { status: 200, data: { source: p?.source, alignment: p && (await cache.get(cacheKey(p))) } };
      }
      throw Error("意外请求 " + req.path);
    });
    usePlaylistSession.setState({ mid: 2, ready: true });
    const original = {
      type: 2,
      bvid: "BV1xx411c7mD",
      rid: 2,
      title: "周杰伦《晴天》",
      invalid: true,
      duration: 260,
      fav_time: 7,
    };
    store.setState({ folderItems: { 1: [original] }, replaceLogs: {} });
    await autoReplaceFolder(1);
    expect(store.getState().folderItems[1]).toEqual([original]);
    const record = store.getState().replaceLogs[1][0];
    expect(record.proposal?.cid).toBe(cid);
    expect(await confirmReplacement(1, record)).toBe(true);
    const item = store.getState().folderItems[1][0];
    expect(lyricsCacheKey(item)).toBe(bvid + "-" + cid);
    const pub = await getPublishedLyrics(item.bvid!, item.cid!);
    expect(alignmentToLines(pub.alignment!.lines)[0].words?.[0]).toMatchObject({ text: "你", time: 1000 });
    expect(worker).toHaveBeenCalledTimes(1);
    expect(transport).toHaveBeenCalledTimes(3);
  } finally {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
});
