import { beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({ data: {} as Record<string, unknown> }));

vi.mock("@/platform", () => ({
  default: {
    getStore: vi.fn(async (name: string) => store.data[name]),
    setStore: vi.fn(async (name: string, value: unknown) => {
      // 与 electron-store / Preferences 一样按 JSON 落盘，undefined 字段会消失
      store.data[name] = JSON.parse(JSON.stringify(value));
    }),
  },
}));

import { adoptAlignment, alignmentToLines, isUserChosen, restorePreAlign } from "@/components/lyrics/alignment";
import { updateLyricsEntry } from "@/components/lyrics/cache";
import { findActiveIndex } from "@/components/lyrics/playback-clock";
import { matchAlignRoute, normalizeAlignServerUrl } from "@shared/lyrics-align";
import { StoreNameMap } from "@shared/store";

const alignment = (lines: [number, string][]): LyricsAlignment => ({
  alignerVersion: 1,
  bvid: "BV13LFNzmEHG",
  cid: "1",
  lyricsHash: "h1",
  video: { title: "跳楼机", durationSec: 200 },
  lines: lines.map(([start, text]) => ({
    start,
    text,
    score: 0.5,
    words: [...text].map((c, i) => ({ text: c, start: start + i * 0.2 })),
  })),
  quality: { medianScore: 0.5, lowScoreLines: 0, repairedLines: 0 },
  offsetSec: 0.3,
  lrc: "",
  createdAt: 0,
});

const cache = () => store.data[StoreNameMap.LyricsCache] as Record<string, MusicLyrics>;

it("carries an available sung line ending to the playback timeline in milliseconds", () => {
  const [previous, next] = alignment([
    [79.592, "歌"],
    [86.302, "次"],
  ]).lines;
  expect(alignmentToLines([{ ...previous, end: 84.48 }, next])).toEqual([
    { time: 79_592, end: 84_480, text: "歌", words: [{ text: "歌", time: 79_592 }] },
    { time: 86_302, text: "次", words: [{ text: "次", time: 86_302 }] },
  ]);
});

describe("align route whitelist", () => {
  it("only lets known paths through, with auth where the server requires it", () => {
    expect(matchAlignRoute("GET", "/lyrics/BV13LFNzmEHG/123")).toEqual({ auth: false });
    expect(matchAlignRoute("POST", "/align/jobs")).toEqual({ auth: true });
    expect(matchAlignRoute("GET", "/align/jobs/0b5e7f3a-1c2d-4e5f-8a9b-0c1d2e3f4a5b")).toEqual({ auth: true });
    expect(matchAlignRoute("GET", "/admin/submissions?status=pending")).toEqual({ auth: true });
    expect(matchAlignRoute("GET", "/align/jobs/../../health")).toBeUndefined();
    expect(matchAlignRoute("GET", "/admin/submissions?status=pending&x=1")).toBeUndefined();
    expect(matchAlignRoute("POST", "/me")).toBeUndefined();
    expect(matchAlignRoute("POST", "/lyrics/reports")).toEqual({ auth: true });
    expect(matchAlignRoute("GET", "/lyrics/reports/mine")).toEqual({ auth: true });
    expect(matchAlignRoute("GET", "/admin/drafts/BV13LFNzmEHG/123")).toEqual({ auth: true });
    expect(matchAlignRoute("GET", "/admin/drafts/BV13LFNzmEHG/123/../x")).toBeUndefined();
    expect(matchAlignRoute("POST", "/admin/drafts/discard")).toEqual({ auth: true });
    expect(matchAlignRoute("POST", "/admin/drafts/correct")).toEqual({ auth: true });
    expect(matchAlignRoute("GET", "/admin/drafts/correct")).toBeUndefined();
    expect(matchAlignRoute("POST", "/admin/drafts/correct?admin=1")).toBeUndefined();
    expect(matchAlignRoute("POST", "/admin/realign")).toEqual({ auth: true });
    expect(matchAlignRoute("GET", "/admin/reports?status=pending")).toEqual({ auth: true });
    expect(matchAlignRoute("POST", "/admin/reports/0b5e7f3a-1c2d-4e5f-8a9b-0c1d2e3f4a5b/resolve")).toEqual({
      auth: true,
    });
    expect(matchAlignRoute("POST", "/admin/published")).toEqual({ auth: true });
    expect(matchAlignRoute("POST", "/admin/reports/../submissions")).toBeUndefined();
  });

  it("falls back to the default server for bad or plain-HTTP remote addresses", () => {
    expect(normalizeAlignServerUrl("")).toBe("https://biu.alcmaple.cn/align");
    expect(normalizeAlignServerUrl("http://127.0.0.1:3003/api/")).toBe("http://127.0.0.1:3003/api");
    expect(normalizeAlignServerUrl("http://evil.example/api")).toBe("https://biu.alcmaple.cn/align");
  });
});

describe("adopting and restoring an alignment", () => {
  beforeEach(() => {
    store.data = {
      [StoreNameMap.LyricsCache]: {
        "BV13LFNzmEHG-1": {
          offset: 120,
          lyrics: "[00:10.00]第一句\n[00:15.00]第二句",
          tLyrics: "[00:10.00]first\n[00:15.00]second",
          source: "manual",
        },
      },
    };
  });

  it("keeps an instrumental mark when another whole-cache update is concurrent", async () => {
    const trackEntry = "BV13LFNzmEHG-1";
    await Promise.all([
      updateLyricsEntry(trackEntry, () => ({ source: "manual", instrumental: true })),
      updateLyricsEntry("an-unrelated-track", () => ({ lyrics: "[00:01]另一首歌" })),
    ]);
    expect(cache()[trackEntry]).toEqual({ source: "manual", instrumental: true });
    expect(cache()["an-unrelated-track"].lyrics).toBe("[00:01]另一首歌");
  });

  it("keeps the original for restore and moves translations to the aligned times", async () => {
    const result = await adoptAlignment(
      "BV13LFNzmEHG-1",
      alignment([
        [10.3, "第一句"],
        [15.42, "第二句"],
      ]),
      "aligned",
    );
    expect(result).toBeDefined();
    const { lines, tLines } = result!;
    expect(lines.map(l => l.time)).toEqual([10300, 15420]);
    expect(lines[1].words?.[1]).toEqual({ text: "二", time: 15620 });
    expect(tLines).toEqual([
      { time: 10300, text: "first" },
      { time: 15420, text: "second" },
    ]);
    const entry = cache()["BV13LFNzmEHG-1"];
    // 手动偏移是在补原歌词的误差，对齐后归零；原值留给还原
    expect(entry).toMatchObject({ source: "aligned", offset: 0, alignment: { lyricsHash: "h1" } });
    expect(entry.preAlign).toMatchObject({ offset: 120 });
    expect(entry.preAlign?.lyrics).toContain("[00:10.00]第一句");
    expect(isUserChosen(entry)).toBe(true);

    // 再采用一次（比如审核版本）也不能把 preAlign 覆盖成上一次的对齐结果
    await adoptAlignment("BV13LFNzmEHG-1", alignment([[11, "第一句"]]), "approved");
    expect(cache()["BV13LFNzmEHG-1"].preAlign?.lyrics).toContain("[00:10.00]第一句");

    const restored = await restorePreAlign("BV13LFNzmEHG-1");
    expect(restored?.lines.map(l => l.time)).toEqual([10000, 15000]);
    expect(restored?.offset).toBe(120);
    const after = cache()["BV13LFNzmEHG-1"];
    expect(after.alignment).toBeUndefined();
    expect(after.preAlign).toBeUndefined();
    expect(after.source).toBe("manual");
    expect(after.offset).toBe(120);
    // 用户主动还原：之后不再自动对齐这份，否则下次打开又被换回来
    expect(after.noAutoAlign).toBe(true);
  });

  it("falls back to the pre-align lyrics with their original source when the published version is withdrawn", async () => {
    store.data[StoreNameMap.LyricsCache] = {
      "BV13LFNzmEHG-1": { lyrics: "[00:10.00]第一句", source: "auto", autoVersion: 3, offset: 50 },
    };
    await adoptAlignment("BV13LFNzmEHG-1", alignment([[10.3, "第一句"]]), "approved");
    const restored = await restorePreAlign("BV13LFNzmEHG-1", { byUser: false });
    expect(restored?.entry).toMatchObject({ source: "auto", autoVersion: 3, offset: 50 });
    expect(restored?.entry.noAutoAlign).toBeUndefined();
    expect(restored?.entry.alignment).toBeUndefined();
  });

  it("treats approved and auto-matched lyrics as replaceable, user choices as not", () => {
    expect(isUserChosen(undefined)).toBe(false);
    expect(isUserChosen({ lyrics: "x", source: "auto" })).toBe(false);
    expect(isUserChosen({ lyrics: "x", source: "approved" })).toBe(false);
    expect(isUserChosen({ lyrics: "x" })).toBe(true);
    expect(isUserChosen({ offset: 100 })).toBe(false);
  });
});

describe("active lyric line", () => {
  it("switches exactly at the line start", () => {
    const lines = [
      { time: 1000, text: "a" },
      { time: 2000, text: "b" },
    ];
    expect(findActiveIndex(lines, 1999)).toBe(0);
    expect(findActiveIndex(lines, 2000)).toBe(1);
    expect(findActiveIndex([], 2000)).toBe(-1);
  });
});
