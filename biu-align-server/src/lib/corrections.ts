import { createHash } from "node:crypto";

import { AlignError } from "./errors.js";
import { type LyricLine, MAX_CHARS, MAX_LINES } from "./lyrics.js";
import { type AlignedLine, type Alignment, LOW_LINE_SCORE, median, toLrc } from "./result.js";

type Edit = { index: number; omit?: true; startMs?: number; translation?: string; romanization?: string };

function readEdits(value: unknown, count: number) {
  const edits = new Map<number, Edit>();
  if (!Array.isArray(value) || !value.length || value.length > Math.min(MAX_LINES, count))
    throw new AlignError("INVALID_CORRECTION");
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new AlignError("INVALID_CORRECTION");
    const { index, omit, startMs, translation, romanization } = item as Edit;
    if (
      !Number.isSafeInteger(index) ||
      index < 0 ||
      index >= count ||
      edits.has(index) ||
      Object.keys(item).some(k => !["index", "omit", "startMs", "translation", "romanization"].includes(k)) ||
      (omit !== undefined && (omit !== true || Object.keys(item).length !== 2)) ||
      (startMs !== undefined && (!Number.isSafeInteger(startMs) || startMs < 0))
    )
      throw new AlignError("INVALID_CORRECTION");
    for (const extra of [translation, romanization]) {
      if (
        extra !== undefined &&
        (typeof extra !== "string" || /[\r\n]/.test(extra) || extra.includes("\0") || extra.length > MAX_CHARS)
      )
        throw new AlignError("INVALID_CORRECTION");
    }
    edits.set(index, { index, omit, startMs, translation, romanization });
  }
  return edits;
}

function changeLine(original: AlignedLine, edit: Edit) {
  const line = { ...original };
  for (const field of ["translation", "romanization"] as const) {
    const value = edit[field]?.trim();
    // 空字符串是管理员明确清空，缺少字段才允许播放器沿用渠道译文。
    if (value !== undefined) line[field] = value;
  }
  if (edit.startMs !== undefined) {
    const delta = edit.startMs - Math.round(original.start * 1000);
    const move = (t: number) => (Math.round(t * 1000) + delta) / 1000;
    line.start = move(original.start);
    line.words = original.words.map(word => ({ ...word, start: move(word.start) }));
    if (original.end !== undefined) line.end = move(original.end);
  }
  return line;
}

const lastPoint = (line: AlignedLine) => Math.max(line.end ?? line.start, ...line.words.map(w => w.start));

// 只信服务端保存的逐字时间。行号绑定具体版本，按文字删除会连副歌里真正唱过的同一句一起删掉。
export function correctAlignment(base: Alignment, value: unknown): Alignment {
  const edits = readEdits(value, base.lines.length);
  const lines: AlignedLine[] = [];
  let previousMoved = false;
  for (const [i, original] of base.lines.entries()) {
    const edit = edits.get(i);
    if (edit?.omit) continue;
    const line = edit ? changeLine(original, edit) : original;
    const moved = line.start !== original.start;
    const previous = lines.at(-1);
    if (
      (moved && (line.start >= base.video.durationSec || lastPoint(line) > base.video.durationSec)) ||
      ((moved || previousMoved) && previous && (previous.start >= line.start || lastPoint(previous) > line.start))
    )
      throw new AlignError("INVALID_LINE_TIME");
    lines.push(line);
    previousMoved = moved;
  }
  const content = JSON.stringify(lines);
  if (
    !lines.length ||
    content === JSON.stringify(base.lines) ||
    lines.reduce((n, l) => n + (l.translation?.length ?? 0) + (l.romanization?.length ?? 0), 0) > MAX_CHARS * 2
  )
    throw new AlignError("INVALID_CORRECTION");
  // 修订与模型重跑不能共用缓存键：即使文字和行时间相同，逐字时间也可能不同。
  const hash = createHash("sha256")
    .update(`correction:${base.lyricsHash}:${base.createdAt}:${content}`)
    .digest("hex")
    .slice(0, 16);
  return {
    ...base,
    correctionOf: { lyricsHash: base.lyricsHash, createdAt: base.createdAt },
    lyricsHash: hash,
    lines,
    quality: {
      lang: base.quality.lang,
      medianScore: Number(median(lines.map(l => l.score)).toFixed(4)),
      lowScoreLines: lines.filter(l => l.score < LOW_LINE_SCORE).length,
      repairedLines: lines.filter(l => l.repaired).length,
      timelineMatch: null,
    },
    offsetSec: 0,
    lrc: toLrc(lines),
    createdAt: Date.now(),
  };
}

// 下次从审核页重跑也要用修订后的原文，不能把被排除的行带回来。
export function correctedInput(alignment: Alignment, previous: LyricLine[] | undefined): LyricLine[] {
  const tags = new Map(previous?.filter(l => l.tag).map(l => [l.text, l.tag]));
  return alignment.lines.map(({ start, text, translation, romanization }) => ({
    t: start,
    text,
    ...(tags.get(text) ? { tag: tags.get(text) } : {}),
    ...(translation ? { translation } : {}),
    ...(romanization ? { romanization } : {}),
  }));
}
