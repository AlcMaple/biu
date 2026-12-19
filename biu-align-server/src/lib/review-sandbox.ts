import type { AlignmentCache } from "./alignment-cache.js";
import type { SubmissionStore } from "./submissions.js";

import { AlignError } from "./errors.js";
import { lyricsHash, parseLyrics } from "./lyrics.js";
import { mockRunWorker } from "./mock.js";
import { cacheKey } from "./queue.js";
import { Replacements } from "./replacements.js";
import { buildAlignment } from "./result.js";
import { reviewVideos } from "./review-catalog.js";

class ReviewSandbox extends Replacements {
  // 演示故障需要一次冷核验，仍要保留刚刚手搜命中的账号授权。
  reset() {
    this.clearEvidence();
  }
}
export async function createReviewSandbox(origin: string, store: SubmissionStore, cache: AlignmentCache) {
  if (
    process.env.NODE_ENV !== "development" ||
    !process.argv.includes("--mock") ||
    !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)
  )
    throw Error("仅允许本机开发沙盒");
  const request = async <T>(path: string, known?: () => Promise<T | undefined>): Promise<T> => {
    const existing = await known?.();
    if (existing) return existing;
    const res = await fetch(origin + "/__host/api.bilibili.com" + path, {
      headers: { "x-biu-review": "1" },
      redirect: "error",
      signal: AbortSignal.timeout(2500),
    }).catch(() => {
      throw new AlignError("CHECK_UNKNOWN");
    });
    if (res.status === 429) throw new AlignError("BILIBILI_RATE_LIMITED");
    if (!res.ok) throw new AlignError("CHECK_UNKNOWN");
    const body = (await res.json()) as { code: number; data: T };
    if (body.code === 62002) throw new AlignError("VIDEO_NOT_FOUND");
    if (body.code !== 0 || !body.data) throw new AlignError("CHECK_UNKNOWN");
    return body.data;
  };
  for (const v of reviewVideos) {
    if (v.version === 0 || v.version > 3 || v.song === 3) continue;
    const lines = parseLyrics("[00:01.00]沙盒演示\n[00:04.00]逐字歌词");
    const target = { bvid: v.bvid, cid: String(v.cid), lyricsHash: lyricsHash(lines) };
    const alignment = buildAlignment(
      target,
      { ...target, title: v.title, part: v.part, durationSec: v.duration },
      lines,
      await mockRunWorker(0)("", lines, ""),
    );
    await cache.put(cacheKey(target), alignment);
    await store.publishIfEmpty({ ...target, source: "auto" });
  }
  return new ReviewSandbox(store, cache, request);
}
