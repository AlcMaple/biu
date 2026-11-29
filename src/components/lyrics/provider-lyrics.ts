import type { LyricLine } from "@/store/lyrics-state";
import type { NormalizedLyrics } from "@shared/lyrics-format";
import type { ProviderLyricsCandidate, ProviderLyricsError, TimedProviderLyrics } from "@shared/lyrics-providers";

import { parseLrc } from "@/components/lyrics/parse-lrc";
import { toLrc } from "@shared/lyrics-format";

export const PROVIDER_LABELS = { qq: "QQ 音乐", kugou: "酷狗", amll: "AMLL" } as const;

export interface ProviderAdoption {
  lyrics: string;
  tLyrics?: string;
  origin: LyricsOrigin;
  nativeTiming?: NativeLyricsTiming;
}

export function buildProviderAdoption(
  document: TimedProviderLyrics,
  candidate: ProviderLyricsCandidate,
  now = Date.now(),
): ProviderAdoption {
  const { lyrics } = document;
  const lrc = toLrc(lyrics);
  const tLrc = toLrc(lyrics, "translation");
  return {
    lyrics: lrc,
    tLyrics: tLrc || undefined,
    origin: {
      provider: document.provider,
      sourceId: document.sourceId,
      title: candidate.title,
      artists: candidate.artists,
      author: document.author ?? candidate.author,
      format: lyrics.format,
      timing: lyrics.timing,
      adoptedAt: now,
    },
    nativeTiming: lyrics.timing === "word" ? nativeTimingOf(lyrics, lrc) : undefined,
  };
}

export function nativeTimingOf(lyrics: NormalizedLyrics, lrc: string): NativeLyricsTiming {
  return {
    lyrics: lrc,
    lines: lyrics.lines.map(line => ({
      startMs: line.startMs,
      endMs: line.endMs,
      words: (line.words ?? []).map(word => ({ startMs: word.startMs, endMs: word.endMs, text: word.text })),
    })),
  };
}

const normalizeSpaces = (text: string) => text.replace(/\s+/g, " ").trim();

// 逐字时间只与同一份歌词配套，还原后也能重新使用。
export function nativeLinesOf(
  entry: Pick<MusicLyrics, "lyrics" | "nativeTiming"> | undefined,
): LyricLine[] | undefined {
  const timing = entry?.nativeTiming;
  if (!timing || !entry.lyrics || timing.lyrics !== entry.lyrics) return undefined;
  const lines = parseLrc(entry.lyrics);
  if (lines.length !== timing.lines.length) return undefined;
  return lines.map((line, index) => {
    const { startMs, words } = timing.lines[index];
    const last = words.at(-1);
    const matching =
      startMs === line.time && normalizeSpaces(words.map(word => word.text).join("")) === normalizeSpaces(line.text);
    return last && matching && words.every((word, i) => word.startMs >= (words[i - 1]?.startMs ?? 0))
      ? {
          ...line,
          end: last.endMs,
          words: words.map(word => ({ text: word.text, time: word.startMs, end: word.endMs })),
          nativeWords: true as const,
        }
      : line;
  });
}

// 每类错误给能让用户判断「该不该再点」的话：限流 / 服务异常明说别连点，未收录建议换来源
const waitText = (ms: number) => (ms >= 60_000 ? `约 ${Math.ceil(ms / 60_000)} 分钟` : `约 ${Math.ceil(ms / 1000)} 秒`);

export function describeProviderError(error: ProviderLyricsError): string {
  const wait = error.retryAfterMs ? waitText(error.retryAfterMs) : undefined;
  switch (error.kind) {
    case "rate_limited":
      return `${error.message}，${wait ? `${wait}后` : "过几分钟"}再试；期间可以先用其他来源。连续重试会延长限制`;
    case "upstream":
      return `${error.message}，${wait ? `${wait}后` : "稍后"}再试，或换个来源`;
    case "timeout":
    case "network":
      return `${error.message}，可以换个来源或稍后再试`;
    case "not_found":
      return `${error.message}，可以换个来源试试`;
    default:
      return error.message;
  }
}
