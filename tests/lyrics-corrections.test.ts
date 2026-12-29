import { expect, it } from "vitest";

import { correctionPlan, correctionRows, rowWarning, stamp } from "@/components/lyrics-align-modal/correction";
import { alignmentToLines, isRevisionOf, previewAlignment } from "@/components/lyrics/alignment";

const base: LyricsAlignment = {
  alignerVersion: 2,
  bvid: "BV1DEMO00001",
  cid: "1",
  video: { title: "测试", durationSec: 358 },
  lyricsHash: "h0",
  createdAt: 123,
  offsetSec: 0,
  lrc: "",
  quality: { lang: "ja", medianScore: 0.45, lowScoreLines: 0, repairedLines: 1 },
  lines: [
    { text: "標題", start: 16.823, score: 0.12, words: [{ text: "標題", start: 16.823 }] },
    { text: "最初の一行", start: 16.983, score: 0.7, words: [{ text: "最初の一行", start: 16.983 }], repaired: true },
    { text: "標題", start: 267.67, score: 0.48, words: [{ text: "標題", start: 267.67 }] },
  ],
};
const shown = alignmentToLines(base.lines);
const translation = [
  { time: 16983, text: "第一行" },
  { time: 267670, text: "结尾同名" },
];
const initial = correctionRows(shown, translation, []);
const revision = {
  ...base,
  lyricsHash: "h1",
  correctionOf: { lyricsHash: base.lyricsHash, createdAt: base.createdAt },
  lines: base.lines.slice(1),
};

it("把短间隔和二次校准标出来，不预选排除；时间用毫秒，保留同名尾句", () => {
  expect(stamp(59999)).toBe("00:59.999");
  expect(stamp(60000)).toBe("01:00.000");
  expect(rowWarning(initial, 0, base.lines[0])).toBe("下句仅隔 160 ms");
  expect(rowWarning(initial, 1, base.lines[1])).toBe("二次校准");
  expect(rowWarning(initial, 2, base.lines[2])).toBeUndefined();
  expect(correctionPlan(initial, initial, base).edits).toEqual([]);
  const edited = initial.map((l, i) => (i === 0 ? { ...l, omit: true } : l));
  const plan = correctionPlan(initial, edited, base);
  expect(plan).toMatchObject({ edits: [{ index: 0, omit: true }], error: "", rerun: false, omitted: 1 });
  expect(plan.lyrics.split("\n")).toEqual([
    "[00:16.983]最初の一行",
    "[00:16.983]第一行",
    "[04:27.670]標題",
    "[04:27.670]结尾同名",
  ]);
  expect(correctionPlan(initial, edited).rerun).toBe(true);
  expect(
    correctionPlan(
      initial,
      initial.map(l => ({ ...l, omit: true })),
      base,
    ).error,
  ).toMatch(/至少保留/);
});

it("校时与只改副轨走精确修订，改原文走手动对齐，阻止时间倒退", () => {
  const change = (patch: Partial<(typeof initial)[number]>) =>
    correctionPlan(
      initial,
      initial.map((l, i) => (i === 1 ? { ...l, ...patch } : l)),
      base,
    );
  expect(change({ translation: "翻译", romanization: "romaji", startMs: 17052 })).toMatchObject({
    edits: [{ index: 1, translation: "翻译", romanization: "romaji", startMs: 17052 }],
    rerun: false,
  });
  expect(change({ text: "新歌词" })).toMatchObject({
    rerun: true,
    lyrics: expect.stringContaining("[00:16.983]新歌词"),
  });
  expect(change({ startMs: 1000 }).error).toMatch(/上一行/);
  expect(change({ text: "   " }).error).toMatch(/为空/);
});

it("排除后原译文跟随，修订一行译文不抹掉其他行，也不复活已清空的翻译", () => {
  expect(previewAlignment(revision, shown, translation).translatedLyrics).toEqual(translation);
  for (const text of ["修订", ""]) {
    const changed = { ...revision, lines: [{ ...revision.lines[0], translation: text }, revision.lines[1]] };
    expect(previewAlignment(changed, shown, translation).translatedLyrics).toEqual([
      ...(text ? [{ time: 16983, text }] : []),
      translation[1],
    ]);
  }
});

it("只更新同一份逐字版本，保留其他手选歌词、还原和无歌词选择", () => {
  const entry: MusicLyrics = {
    source: "aligned",
    alignment: { lyricsHash: base.lyricsHash, lines: base.lines, createdAt: 123 },
  };
  expect(isRevisionOf(entry, revision)).toBe(true);
  expect(isRevisionOf({ ...entry, alignment: { lyricsHash: "another", lines: base.lines } }, revision)).toBe(false);
  expect(isRevisionOf({ ...entry, alignment: { lyricsHash: "h0", lines: base.lines, createdAt: 321 } }, revision)).toBe(
    false,
  );
  expect(isRevisionOf({ ...entry, noAutoAlign: true }, revision)).toBe(false);
  expect(isRevisionOf({ ...entry, source: "manual" }, revision)).toBe(false);
  expect(isRevisionOf({ instrumental: true, source: "manual" }, revision)).toBe(false);
});
