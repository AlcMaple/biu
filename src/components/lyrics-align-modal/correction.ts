import type { LyricLine } from "@/store/lyrics-state";

export interface CorrectionRow {
  startMs: number;
  text: string;
  translation: string;
  romanization: string;
  omit: boolean;
}

export function correctionRows(lyrics: LyricLine[], translated: LyricLine[], romanized: LyricLine[]): CorrectionRow[] {
  const translations = new Map(translated.map(l => [l.time, l.text]));
  const romanizations = new Map(romanized.map(l => [l.time, l.text]));
  return lyrics.map(l => ({
    startMs: l.time,
    text: l.text,
    translation: translations.get(l.time) ?? "",
    romanization: romanizations.get(l.time) ?? "",
    omit: false,
  }));
}

export function stamp(ms: number) {
  const minutes = Math.floor(ms / 60000);
  const seconds = Math.floor(ms / 1000) % 60;
  return (
    String(minutes).padStart(2, "0") + ":" + String(seconds).padStart(2, "0") + "." + String(ms % 1000).padStart(3, "0")
  );
}

// 挤在一起只能提示复听。合唱、快歌、短促拟声也会共用一小段时间，不能自动删掉。
export function rowWarning(rows: CorrectionRow[], index: number, line?: AlignedLyricLine) {
  const next = rows[index + 1];
  if (next) {
    const gap = next.startMs - rows[index].startMs;
    if (gap >= 0 && gap <= 500) return `下句仅隔 ${gap} ms`;
  }
  if (line && line.score < 0.05) return "低置信度";
  if (line?.repaired) return "二次校准";
  return undefined;
}

export function correctionPlan(original: CorrectionRow[], rows: CorrectionRow[], base?: LyricsAlignment) {
  const edits: AlignLineEdit[] = [];
  const lyrics: string[] = [];
  let error = "";
  let rerun = !base;
  let last = -1;
  let omitted = 0;
  for (const [index, row] of rows.entries()) {
    const before = original[index];
    if (row.omit) {
      edits.push({ index, omit: true });
      omitted++;
      continue;
    }
    const start = row.startMs;
    if (!row.text.trim()) error ||= `第 ${index + 1} 行为空，请填写或排除这一行`;
    if (start < 0 || !Number.isSafeInteger(start) || (base && start >= base.video.durationSec * 1000))
      error ||= `第 ${index + 1} 行超出歌曲范围`;
    if (
      last >= 0 &&
      start <= rows[last].startMs &&
      (start !== before.startMs || rows[last].startMs !== original[last].startMs)
    )
      error ||= `第 ${index + 1} 行不能早于或等于上一行`;
    last = index;
    const edit: AlignLineEdit = { index };
    if (start !== before.startMs) edit.startMs = start;
    if (row.translation.trim() !== before.translation) edit.translation = row.translation.trim();
    if (row.romanization.trim() !== before.romanization) edit.romanization = row.romanization.trim();
    const changedText = row.text.trim() !== before.text;
    if (changedText) rerun = true;
    if (changedText || Object.keys(edit).length > 1) edits.push(edit);
    for (const part of [row.text, row.translation, row.romanization]) {
      if (part.trim()) lyrics.push(`[${stamp(start)}]${part.trim()}`);
    }
  }
  if (!lyrics.length) error = "至少保留一行歌词";
  return { edits, omitted, error, rerun, lyrics: lyrics.join("\n") };
}
