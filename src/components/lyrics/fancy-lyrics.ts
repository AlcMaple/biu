import type { LyricLine } from "@/store/lyrics-state";

const credit = /^(?:作[词詞曲]|[词詞]曲|[编編]曲|lyricist|composer|arranger)(?:\s*\/\s*作[词詞曲])?\s*[:：]\s*\S/i;
const words = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "word" }) : null;
const characters = words ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;
const avoidLineStart = /^[\p{Pe}\p{Pf}、。，．！？：；…,.!?;:%ーっッ]/u;
const avoidLineEnd = /[\p{Ps}\p{Pi}]$/u;
const pauseAtEnd = /[\s、。，．！？：；,.!?;:]$/u;

export function splitFancyLyrics(lyrics: LyricLine[]) {
  const firstLine = lyrics.findIndex(line => !credit.test(line.text.trim()));
  const creditCount = firstLine < 0 ? lyrics.length : firstLine;
  return {
    lines: lyrics.slice(creditCount),
    credits: [...new Set(lyrics.slice(0, creditCount).map(line => line.text.trim()))],
  };
}

export function wrapFancyLyric(text: string, width: number, measure: (row: string) => number) {
  const lines = text.split(/\r?\n/u);
  if (!words || !characters) return lines;
  const rows: string[] = [];
  for (const line of lines) {
    let remaining = line;
    while (remaining && measure(remaining) > width) {
      let lastBreak = 0;
      let balancedBreak = 0;
      let bestScore = Infinity;
      for (const { index } of words.segment(remaining)) {
        if (index === 0) continue;
        const before = remaining.slice(0, index);
        const after = remaining.slice(index);
        const left = before.trimEnd();
        const right = after.trimStart();
        const leftWidth = measure(left);
        if (leftWidth > width) break;
        if (!left || !right || avoidLineEnd.test(left) || avoidLineStart.test(right)) continue;
        lastBreak = index;
        const rightWidth = measure(right);
        if (rightWidth > width) continue;
        const pause = pauseAtEnd.test(before) || /^\s/u.test(after);
        const score = Math.abs(leftWidth - rightWidth) + (pause ? 0 : width * 0.18);
        if (score >= bestScore) continue;
        bestScore = score;
        balancedBreak = index;
      }
      let end = balancedBreak || lastBreak;
      if (!end) {
        for (const { index, segment } of characters.segment(remaining)) {
          if (index > 0 && measure(remaining.slice(0, index + segment.length)) > width) break;
          end = index + segment.length;
        }
      }
      rows.push(remaining.slice(0, end).trimEnd());
      remaining = remaining.slice(end).trimStart();
    }
    if (remaining || !line) rows.push(remaining);
  }
  return rows;
}
