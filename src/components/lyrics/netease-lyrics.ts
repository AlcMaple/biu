import { classifyLyricText } from "@shared/instrumental-lyrics";
import { parseYrcText, toLrc } from "@shared/lyrics-format";

import { parseLrc, retimeTranslation } from "./parse-lrc";
import { nativeTimingOf } from "./provider-lyrics";

// 空结果可以换关键词，业务错误或残缺响应则必须停止这一轮网易云搜索。
export function neteaseSearchResults(response?: SearchSongByNeteaseResponse): NeteaseSong[] {
  if (response?.code !== undefined && response.code !== 200) {
    throw new Error("网易云搜索失败（业务码 " + response.code + "）");
  }
  if (Array.isArray(response?.result?.songs)) return response.result.songs;
  if (response?.result?.songCount === 0) return [];
  throw new Error("网易云搜索结果不完整");
}

export type NeteaseLyricsSelection = Pick<MusicLyrics, "tLyrics" | "nativeTiming"> & { lyrics: string };

type NeteaseLyricsResult =
  | { selection: NeteaseLyricsSelection }
  | { untimed: true }
  | { empty: "instrumental" | "missing" };

export function neteaseLyricsSelection(response?: GetLyricsByNeteaseResponse): NeteaseLyricsResult {
  const translation = response?.tlyric?.lyric?.trim() || undefined;
  const candidates = [response?.lrc?.lyric, response?.klyric?.lyric].map(raw => ({
    text: raw?.trim(),
    kind: classifyLyricText(raw),
  }));
  const lineLyrics = candidates.find(value => value.kind === "text" && parseLrc(value.text).length)?.text;
  const yrc = parseYrcText(response?.yrc?.lyric);
  if (yrc) {
    const lyrics = toLrc(yrc);
    if (classifyLyricText(lyrics) === "text") {
      const fallback = retimeTranslation(parseLrc(lineLyrics), parseLrc(translation), parseLrc(lyrics));
      const translated = new Map(
        [...fallback, ...parseLrc(response?.ytlrc?.lyric)].map(line => [line.time, line.text]),
      );
      const lines = yrc.lines.map(line => ({ ...line, translation: translated.get(line.startMs) }));
      return {
        selection: {
          lyrics,
          tLyrics: toLrc({ ...yrc, lines }, "translation") || undefined,
          nativeTiming: nativeTimingOf(yrc, lyrics),
        },
      };
    }
  }
  if (lineLyrics) return { selection: { lyrics: lineLyrics, tLyrics: translation } };
  if (candidates.some(value => value.kind === "text")) return { untimed: true };
  return { empty: candidates.some(value => value.kind === "instrumental") ? "instrumental" : "missing" };
}
