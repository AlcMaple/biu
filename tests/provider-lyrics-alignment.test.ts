import { beforeEach, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({ data: {} as Record<string, MusicLyrics> }));

vi.mock("@/platform", () => ({
  default: {
    getStore: vi.fn(async () => store.data),
    setStore: vi.fn(async (_name: string, value: Record<string, MusicLyrics>) => {
      store.data = value;
    }),
  },
}));

import { adoptAlignment, linesOfEntry, restorePreAlign } from "@/components/lyrics/alignment";
import { karaokeTiming, wordProgress } from "@/components/lyrics/karaoke";
import { buildProviderAdoption } from "@/components/lyrics/provider-lyrics";
import { parseKrcText } from "@shared/lyrics-format";

const KEY = "BV1xx411c7mD-1";
const adoption = buildProviderAdoption(
  { provider: "kugou", sourceId: "1", lyrics: parseKrcText("[1000,800]<0,300,0>晴<300,500,0>天") },
  { provider: "kugou", id: "H", title: "晴天", artists: ["周杰伦"] },
);
const alignment = {
  lyricsHash: "h",
  lines: [
    {
      start: 1.2,
      text: "晴天",
      score: 1,
      words: [
        { text: "晴", start: 1.2 },
        { text: "天", start: 1.6 },
      ],
    },
  ],
} as unknown as LyricsAlignment;

beforeEach(() => {
  store.data = { [KEY]: { ...adoption, source: "manual" } };
});

it("按当前录音对齐后优先显示对齐结果，来源元数据保留；还原后回到平台逐字时间", async () => {
  expect(linesOfEntry(store.data[KEY])[0]).toMatchObject({ time: 1000, nativeWords: true });
  await adoptAlignment(KEY, alignment, "aligned");
  const aligned = store.data[KEY];
  expect(aligned.origin?.provider).toBe("kugou");
  expect(aligned.alignment).toBeDefined();
  // 即使新旧 LRC 恰好相同，按当前录音对齐的字时间也优先。
  const [line] = linesOfEntry({ ...aligned, lyrics: adoption.lyrics });
  expect(line.nativeWords).toBeUndefined();
  expect(line.time).toBe(1200);
  expect(line.words?.map(word => word.time)).toEqual([1200, 1600]);

  const restored = await restorePreAlign(KEY);
  expect(restored?.lines[0]).toMatchObject({ time: 1000, nativeWords: true });
  expect(store.data[KEY].noAutoAlign).toBe(true);
});

it("只有行时间时，从本行起点匀速亮到下一行，沿用末行 5 秒", () => {
  const [line, last] = linesOfEntry({ ...adoption, lyrics: "[00:05.000]你好\n[00:07.000]再见" });
  expect(line.words).toBeUndefined();
  const timing = karaokeTiming(line, last.time);
  expect(wordProgress(timing, 5500)).toEqual([0.5, 0]);
  expect(wordProgress(timing, last.time)).toEqual([1, 1]);
  expect(karaokeTiming(last).end).toBe(12000);
  expect(linesOfEntry({ lyrics: "用户上传的纯文本" })).toEqual([]);
});
