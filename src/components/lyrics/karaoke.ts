import type { LyricLine } from "@/store/lyrics-state";

type KaraokeWord = NonNullable<LyricLine["words"]>[number];

export interface KaraokeTiming {
  words: KaraokeWord[];
  /** 最后一个单元填满的时刻（毫秒） */
  end: number;
  accelerateLastWord?: true;
}

// 只有行时间时，从本行时间匀速摊到下一行开始，和接入对齐前桌面歌词的整行填色同一口径：
// 填色和原歌词的行时间一一对应，下一行开始时本行正好填满。
// 曾按 0.6 s/字封顶防长间奏前慢慢爬，结果约一半的行提前填满后整行亮着干等，看起来和原歌词对不上，已去掉。
// 最后一行没有下一行可参照，沿用当时的 5 s
export const SYNTH_LAST_LINE_MS = 5000;

// 短字尾没有量到结束时，避免把下句前的停顿整段算进填色。
export const SHORT_TAIL_MAX_MS = 240;
const LATIN = /\p{Script=Latin}/u;

const CJK = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}";
const ATTACHED = "\\s\\p{P}\\p{S}";
const TOKEN = new RegExp(`[${CJK}]|[^${CJK}${ATTACHED}]+|[${ATTACHED}]+`, "gu");
const IS_ATTACHED = new RegExp(`^[${ATTACHED}]+$`, "u");

// 中日韩按字、拉丁文按词切分；空格和标点并进前一个单元（开头的并进第一个），不单独占时间
export function splitUnits(text: string): string[] {
  const units: string[] = [];
  let leading = "";
  for (const token of text.match(TOKEN) ?? []) {
    if (!IS_ATTACHED.test(token)) {
      units.push(leading + token);
      leading = "";
    } else if (units.length) {
      units[units.length - 1] += token;
    } else {
      leading += token;
    }
  }
  return units;
}

export function karaokeTiming(line: LyricLine, nextTime?: number): KaraokeTiming {
  const limit = nextTime !== undefined && nextTime > line.time ? nextTime : Infinity;
  if (line.words?.length) {
    // 促音、拗音等会共享音频起点，分开填色会把同起点的前几个字符挤进 1 ms。
    const words: KaraokeWord[] = [];
    for (const word of line.words) {
      const previous = words.at(-1);
      if (previous?.time === word.time) {
        const end = Math.max(previous.end ?? word.time, word.end ?? word.time);
        words[words.length - 1] = {
          text: previous.text + word.text,
          time: word.time,
          ...(end > word.time ? { end } : {}),
          ...(previous.continuesWord ? { continuesWord: true as const } : {}),
        };
      } else {
        words.push(word);
      }
    }
    const last = words.at(-1)!;
    const recent = words.slice(-4);
    const intervals = recent
      .slice(1)
      .map((word, i) => word.time - recent[i].time)
      .filter(ms => ms > 0)
      .sort((a, b) => a - b);
    const pace = intervals[Math.floor(intervals.length / 2)] ?? SHORT_TAIL_MAX_MS;
    const latinTail = LATIN.test(last.text);
    const knownEnds = [last.end, line.end].filter(
      (t): t is number => t !== undefined && Number.isFinite(t) && t > last.time,
    );
    // 旧英文结果只有整词起点，缺少音素时间时按当前行的窗口渐亮。
    const duration = latinTail ? SYNTH_LAST_LINE_MS : Math.min(pace, SHORT_TAIL_MAX_MS);
    const end = Math.min(limit, ...(knownEnds.length ? knownEnds : [last.time + duration]));
    return { words, end, ...(!latinTail && end - last.time <= SHORT_TAIL_MAX_MS ? { accelerateLastWord: true } : {}) };
  }
  const units = splitUnits(line.text);
  if (!units.length) return { words: [], end: line.time };
  const span = Number.isFinite(limit) ? limit - line.time : SYNTH_LAST_LINE_MS;
  const per = span / units.length;
  return {
    words: units.map((text, i) => ({ text, time: line.time + Math.round(i * per) })),
    end: line.time + Math.round(units.length * per),
  };
}

// 平台给出的词尾与下一词之间可以有停顿，不能把这段时间算成当前词的时长。
export function wordProgress({ words, end, accelerateLastWord }: KaraokeTiming, ms: number): number[] {
  return words.map((word, i) => {
    const next = words[i + 1];
    const until = next ? Math.min(word.end ?? next.time, end) : end;
    const progress = Math.min(1, Math.max(0, (ms - word.time) / Math.max(1, until - word.time)));
    return !next && accelerateLastWord ? progress * (2 - progress) : progress;
  });
}
