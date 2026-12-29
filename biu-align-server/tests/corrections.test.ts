import { expect, it } from "vitest";

import { correctAlignment } from "../src/lib/corrections.js";
import { type Alignment, toLrc } from "../src/lib/result.js";
import { workerFailure } from "../src/lib/worker.js";

const lines: Alignment["lines"] = [
  {
    text: "标记",
    start: 16.823,
    words: [
      { text: "标", start: 16.823 },
      { text: "记", start: 16.95 },
    ],
    score: 0.02,
  },
  {
    text: "arrival",
    start: 16.983,
    words: [
      { text: "arri", start: 16.983 },
      { text: "val", start: 17.245, continuesWord: true },
    ],
    score: 0.7,
    end: 18.253,
    repaired: true,
    translation: "到达",
    romanization: "ar",
  },
  {
    text: "标记",
    start: 267.67,
    words: [
      { text: "标", start: 267.67 },
      { text: "记", start: 268.3 },
    ],
    score: 0.46,
  },
];
const base: Alignment = {
  alignerVersion: 2,
  bvid: "BV13LFNzmEHG",
  cid: "1",
  lyricsHash: "aabbccdd11223344",
  video: { title: "测试", part: "", durationSec: 358 },
  lines,
  quality: { lang: "ja", medianScore: 0.46, lowScoreLines: 1, repairedLines: 1, timelineMatch: 1 },
  offsetSec: 0.225,
  lrc: toLrc(lines),
  createdAt: 3,
};

it("160 毫秒小间隔不触发自动删除；只移动指定行，保留词内边界、尾音和其他轨道", () => {
  const edited = correctAlignment(base, [{ index: 1, startMs: 17083, translation: "抵达" }]);
  expect(edited.lines[0]).toEqual(lines[0]);
  expect(edited.lines[1]).toEqual({
    ...lines[1],
    start: 17.083,
    end: 18.353,
    translation: "抵达",
    words: [
      { text: "arri", start: 17.083 },
      { text: "val", start: 17.345, continuesWord: true },
    ],
  });
  expect(edited.lines[2]).toEqual(lines[2]);
  expect(base.lines[1].start).toBe(16.983);
  expect(edited.lrc).toContain("[00:17.08]<00:17.08>arri<00:17.34>val");
  expect(edited.quality.timelineMatch).toBeNull();
  expect(() => correctAlignment(base, [{ index: 1, startMs: 16945 }])).toThrow(/重叠/);
  expect(() => correctAlignment(base, [{ index: 2, startMs: 357900 }])).toThrow(/歌曲范围/);
});

it("同名歌词按行号排除并重算统计，不能把原文当作校时数据直接注入", () => {
  const edited = correctAlignment(base, [{ index: 0, omit: true }]);
  expect(edited.lines).toEqual(base.lines.slice(1));
  expect(edited.quality).toMatchObject({ medianScore: 0.58, lowScoreLines: 0, repairedLines: 1 });
  expect(() => correctAlignment(base, [{ index: 1, text: "替换" }])).toThrow(/修订/);
});

it("区分磁盘写满、音频解码、分离、未知错误，不向播放器暴露 stderr", () => {
  const err = workerFailure(
    2,
    "ALIGN_ERROR SEPARATION_FAILED 音频解码失败：Error submitting a packet to the muxer: No space left on device",
  );
  expect(err.code).toBe("STORAGE_FULL");
  expect(err.toJSON().message).not.toContain("muxer");
  expect(workerFailure(2, "OSError: [Errno 28] /tmp/private").code).toBe("STORAGE_FULL");
  expect(workerFailure(2, "ALIGN_ERROR SEPARATION_FAILED soundfile.LibsndfileError: System error.").code).toBe(
    "SEPARATION_FAILED",
  );
  expect(workerFailure(2, "ALIGN_ERROR AUDIO_DECODE_FAILED 无效音轨").code).toBe("AUDIO_DECODE_FAILED");
  expect(workerFailure(1, "/Users/user/private").toJSON()).toEqual({
    code: "ALIGN_FAILED",
    message: expect.not.stringContaining("private"),
  });
});
