import type { LyricLine } from "@/store/lyrics-state";

import { parseLrc, retimeTranslation } from "@/components/lyrics/parse-lrc";
import { nativeLinesOf } from "@/components/lyrics/provider-lyrics";

import { emptySelectionOf, updateLyricsEntry } from "./cache";

type PlayItemLike = { source?: string; id?: string; bvid?: string; cid?: string | number } | undefined | null;

export const lyricsCacheKey = (item: PlayItemLike) =>
  item?.source === "local"
    ? item.id
      ? `local-${item.id}`
      : null
    : item?.bvid && item?.cid
      ? `${item.bvid}-${item.cid}`
      : null;

const sec = (ms: number) => ms / 1000;

export const alignmentToLines = (lines: AlignedLyricLine[]): LyricLine[] =>
  lines.map(l => ({
    time: Math.round(l.start * 1000),
    ...(l.end !== undefined ? { end: Math.round(l.end * 1000) } : {}),
    text: l.text,
    words: l.words.map(w => ({
      text: w.text,
      time: Math.round(w.start * 1000),
      ...(w.continuesWord ? { continuesWord: true as const } : {}),
    })),
  }));

export const linesOfEntry = (entry?: MusicLyrics): LyricLine[] =>
  entry?.alignment ? alignmentToLines(entry.alignment.lines) : (nativeLinesOf(entry) ?? parseLrc(entry?.lyrics));

// 上传歌词里带的译文 / 罗马音随对齐结果走，按对齐后的行时间挂靠
export const alignmentTrack = (lines: AlignedLyricLine[], field: "translation" | "romanization"): LyricLine[] =>
  lines.flatMap(l => (l[field] ? [{ time: Math.round(l.start * 1000), text: l[field] }] : []));

const fmt = (ms: number) => {
  const m = Math.floor(ms / 60000);
  return `${String(m).padStart(2, "0")}:${(sec(ms) - m * 60).toFixed(2).padStart(5, "0")}`;
};

// 行级 LRC：桌面歌词、导出等只认行时间的地方仍读 lyrics 字段
const toLineLrc = (lines: LyricLine[]) => lines.map(l => `[${fmt(l.time)}]${l.text}`).join("\n");

function translationOf(alignment: LyricsAlignment, original: LyricLine[], translated: LyricLine[], lines: LyricLine[]) {
  const own = alignmentTrack(alignment.lines, "translation");
  if (!alignment.correctionOf && own.length) return own;
  const fallback = retimeTranslation(original, translated, lines);
  if (!alignment.correctionOf) return fallback;
  // 单行勘误只替换该行。渠道译文只保存在本机，一句新译文不能让其他行的翻译消失。
  const byTime = new Map(fallback.map(l => [l.time, l.text]));
  return lines.flatMap(({ time }, index) => {
    const text = alignment.lines[index].translation ?? byTime.get(time);
    return text ? [{ time, text }] : [];
  });
}

// 试听用：不读写缓存，翻译按当前在显示的原歌词搬到对齐后的时间上
export const previewAlignment = (alignment: LyricsAlignment, original: LyricLine[], translated: LyricLine[]) => {
  const lines = alignmentToLines(alignment.lines);
  return {
    lyrics: lines,
    translatedLyrics: translationOf(alignment, original, translated, lines),
    romanizedLyrics: alignmentTrack(alignment.lines, "romanization"),
  };
};

export type AlignedSource = "aligned" | "approved";

export const isUserChosen = (entry: MusicLyrics | undefined) =>
  Boolean(
    entry &&
    (emptySelectionOf(entry) || entry.lyrics || entry.tLyrics) &&
    (entry.source ?? "manual") !== "auto" &&
    entry.source !== "approved",
  );

// 只接收对本人所选同一版歌词的逐行勘误，另一份自动匹配或用户明确还原的版本都不替换。
export const isRevisionOf = (entry: MusicLyrics | undefined, next: LyricsAlignment) => {
  const base = next.correctionOf;
  const prev = entry?.alignment;
  return Boolean(
    base &&
    prev &&
    !entry?.noAutoAlign &&
    (entry?.source === "approved" || entry?.source === "aligned") &&
    prev.lyricsHash === base.lyricsHash &&
    (prev.createdAt === undefined || prev.createdAt === base.createdAt),
  );
};

// 采用对齐结果：写进歌词缓存（Electron 的 electron-store / Web 的 IndexedDB 都走 platform.setStore）。
// 第一次采用时把原来的歌词留进 preAlign，之后可以还原；连续采用不覆盖它，否则还原只能回到上一次对齐结果。
// 首次采用时偏移归零并随原歌词备份；同一份生效歌词更新音节时间时沿用用户调好的偏移。
export async function adoptAlignment(
  key: string,
  alignment: LyricsAlignment,
  source: AlignedSource,
  canAdopt: (previous?: MusicLyrics) => boolean = () => true,
  preserveOffset = false,
) {
  const lines = alignmentToLines(alignment.lines);
  let tLines: LyricLine[] = [];
  let offset = 0;
  const next = await updateLyricsEntry(key, previous => {
    if (!canAdopt(previous)) return;
    const prev = previous ?? {};
    const refreshing =
      source === "approved" && prev.source === "approved" && prev.alignment?.lyricsHash === alignment.lyricsHash;
    offset = (preserveOffset || refreshing) && typeof prev.offset === "number" ? prev.offset : 0;
    const preAlign =
      prev.preAlign ??
      (!refreshing && (prev.lyrics || prev.tLyrics)
        ? {
            lyrics: prev.lyrics,
            tLyrics: prev.tLyrics,
            source: prev.source,
            autoVersion: prev.autoVersion,
            offset: prev.offset,
          }
        : undefined);
    const base = preAlign ?? prev;
    tLines = translationOf(alignment, parseLrc(base.lyrics), parseLrc(base.tLyrics), lines);
    return {
      ...prev,
      lyrics: toLineLrc(lines),
      tLyrics: tLines.length ? toLineLrc(tLines) : undefined,
      instrumental: undefined,
      noLyrics: undefined,
      source,
      autoVersion: undefined,
      alignment: {
        lyricsHash: alignment.lyricsHash,
        lines: alignment.lines,
        createdAt: alignment.createdAt,
        correctionOf: alignment.correctionOf,
      },
      preAlign,
      offset,
      noAutoAlign: undefined,
    };
  });
  if (!next) return;
  return {
    lines,
    tLines,
    rLines: alignmentTrack(alignment.lines, "romanization"),
    offset,
    hasPreAlign: Boolean(next.preAlign),
    screenOrigin: next.screenOrigin,
  };
}

// byUser：用户点「还原」，标成手动选择，否则打开时会再被生效版本覆盖、自动对齐又换回来，点了等于没点。
// 否则是生效版本被管理员下线了，退回对齐前的样子，来源也照旧（自动匹配的还是自动匹配）
export async function restorePreAlign(key: string, { byUser = true }: { byUser?: boolean } = {}) {
  const next = await updateLyricsEntry(key, prev => {
    if (!prev?.alignment || !prev.preAlign || emptySelectionOf(prev)) return;
    return {
      ...prev,
      alignment: undefined,
      preAlign: undefined,
      lyrics: prev.preAlign.lyrics,
      tLyrics: prev.preAlign.tLyrics,
      source: byUser ? "manual" : prev.preAlign.source,
      autoVersion: byUser ? undefined : prev.preAlign.autoVersion,
      ...(byUser ? { noAutoAlign: true as const } : {}),
      offset: prev.preAlign.offset ?? 0,
    };
  });
  if (!next) return;
  return { entry: next, lines: linesOfEntry(next), tLines: parseLrc(next.tLyrics), offset: next.offset ?? 0 };
}
