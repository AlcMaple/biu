import { describe, expect, it } from "vitest";

import {
  karaokeTiming,
  SHORT_TAIL_MAX_MS,
  splitUnits,
  SYNTH_LAST_LINE_MS,
  wordProgress,
} from "@/components/lyrics/karaoke";

describe("splitting a lyric line into karaoke units", () => {
  it("splits CJK per character and Latin per word, folding spaces and punctuation into the previous unit", () => {
    expect(splitUnits("在东京铁塔")).toEqual(["在", "东", "京", "铁", "塔"]);
    expect(splitUnits("Hello world, 你好！")).toEqual(["Hello ", "world, ", "你", "好！"]);
    expect(splitUnits("「第一次」眺望")).toEqual(["「第", "一", "次」", "眺", "望"]);
    expect(splitUnits("   ")).toEqual([]);
  });
});

describe("timing for lines without per-word data", () => {
  it("spreads the line evenly up to the next line", () => {
    const { words, end } = karaokeTiming({ time: 1000, text: "一二三四" }, 3000);
    expect(words.map(w => w.time)).toEqual([1000, 1500, 2000, 2500]);
    expect(end).toBe(3000);
  });

  it("keeps filling until the next line even before a long interlude, like the original line timing", () => {
    const { words, end } = karaokeTiming({ time: 0, text: "一二三" }, 21_000);
    expect(words.map(w => w.time)).toEqual([0, 7000, 14_000]);
    expect(end).toBe(21_000);
  });

  it("gives the last line, which has no next line, a fixed span", () => {
    expect(karaokeTiming({ time: 1000, text: "一二" }).end).toBe(1000 + SYNTH_LAST_LINE_MS);
  });
});

describe("timing for aligned lines", () => {
  const line = {
    time: 0,
    text: "你好",
    words: [
      { text: "你", time: 0 },
      { text: "好", time: 400 },
    ],
  };

  it("keeps the real word starts and fills the last word for at most a fixed time", () => {
    expect(karaokeTiming(line, 10_000).end).toBe(400 + SHORT_TAIL_MAX_MS);
    expect(karaokeTiming(line, 550).end).toBe(550);
  });

  it("fills each word from its start to the next word's start", () => {
    const timing = karaokeTiming(line, 10_000);
    expect(wordProgress(timing, 200)).toEqual([0.5, 0]);
    expect(wordProgress(timing, 400 + SHORT_TAIL_MAX_MS / 2)).toEqual([1, 0.75]);
  });

  it("reveals text sharing an onset together, without jumping or moving the next onset", () => {
    const words = [
      { text: "(", time: 20_269 },
      { text: "き", time: 20_269 },
      { text: "っ", time: 20_269 },
      { text: "と", time: 20_589 },
    ];
    const timing = karaokeTiming({ text: "(きっと", time: 20_269, words }, 21_000);

    expect(timing.words).toEqual([
      { text: "(きっ", time: 20_269 },
      { text: "と", time: 20_589 },
    ]);
    expect(wordProgress(timing, 20_269)).toEqual([0, 0]);
    expect(wordProgress(timing, 20_349)).toEqual([0.25, 0]);
    expect(wordProgress(timing, 20_429)).toEqual([0.5, 0]);
    expect(wordProgress(timing, 20_589)).toEqual([1, 0]);
    expect(words.map(word => word.text)).toEqual(["(", "き", "っ", "と"]);
  });

  it("keeps distinct nearby onsets and the existing end of a grouped last word", () => {
    const timing = karaokeTiming(
      {
        time: 0,
        end: 120,
        text: "てウェ",
        words: [
          { text: "て", time: 0 },
          { text: "ウ", time: 40 },
          { text: "ェ", time: 40 },
        ],
      },
      120,
    );

    expect(timing.words).toEqual([
      { text: "て", time: 0 },
      { text: "ウェ", time: 40 },
    ]);
    expect(timing.end).toBe(120);
    expect(wordProgress(timing, 20)).toEqual([0.5, 0]);
    expect(wordProgress(timing, 80)).toEqual([1, 0.75]);
  });

  it("uses the recent pace for an unmeasured short tail and leaves a known long note gradual", () => {
    const words = [
      { text: "い", time: 0 },
      { text: "ま", time: 110 },
      { text: "す", time: 240 },
      { text: "ぐ", time: 330 },
    ];
    const line = { time: 0, text: "いますぐ", words };
    const estimated = karaokeTiming(line, 1500);
    expect(estimated.end).toBe(440);
    expect(wordProgress(estimated, 385)).toEqual([1, 1, 1, 0.75]);
    expect(wordProgress(estimated, 440)).toEqual([1, 1, 1, 1]);

    const known = karaokeTiming({ ...line, end: 1130 }, 1500);
    expect(known.end).toBe(1130);
    expect(wordProgress(known, 530)).toEqual([1, 1, 1, 0.25]);
    expect(wordProgress(known, 1130)).toEqual([1, 1, 1, 1]);

    const short = karaokeTiming({ ...line, end: 410 }, 1500);
    expect(wordProgress(short, 370)).toEqual([1, 1, 1, 0.75]);
  });

  it("holds the second part of a sung compound until its acoustic onset", () => {
    const timing = karaokeTiming(
      {
        time: 68_406,
        end: 70_043,
        text: "Fireflies",
        words: [
          { text: "Fire", time: 68_406 },
          { text: "flies", time: 69_346, continuesWord: true },
        ],
      },
      70_391,
    );
    expect(wordProgress(timing, 68_876)).toEqual([0.5, 0]);
    expect(wordProgress(timing, 69_346)).toEqual([1, 0]);
    expect(wordProgress(timing, 69_694)[1]).toBeCloseTo(0.5);
    expect(wordProgress(timing, 70_043)).toEqual([1, 1]);
  });

  it("does not treat a legacy English compound with only a word onset as a short syllable", () => {
    const timing = karaokeTiming(
      { time: 68_371, text: "Fireflies", words: [{ text: "Fireflies", time: 68_371 }] },
      70_322,
    );
    expect(wordProgress(timing, 68_611)[0]).toBeLessThan(0.2);
    expect(wordProgress(timing, 70_322)).toEqual([1]);
  });
});

it("uses platform word durations and leaves a pause before the next word", () => {
  const timing = karaokeTiming(
    {
      time: 1000,
      end: 2400,
      text: "きっと",
      nativeWords: true,
      words: [
        { text: "き", time: 1000, end: 1200 },
        { text: "っ", time: 1000, end: 1300 },
        { text: "と", time: 1500, end: 2400 },
      ],
    },
    4000,
  );
  expect(wordProgress(timing, 1150)).toEqual([0.5, 0]);
  expect(wordProgress(timing, 1400)).toEqual([1, 0]);
  expect(wordProgress(timing, 1950)).toEqual([1, 0.5]);
  expect(wordProgress(timing, 2400)).toEqual([1, 1]);
});
