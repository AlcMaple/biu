import type { LyricLine } from "@/store/lyrics-state";

const timeTagPattern = /\[(\d{1,2}):(\d{1,2})(?:\.(\d{1,3}))?\]/g;

export const parseLrc = (raw?: string | null): LyricLine[] => {
  if (!raw) return [];

  const result: LyricLine[] = [];
  const lines = raw.split(/\r?\n/);

  lines.forEach(line => {
    const text = line.replace(timeTagPattern, "").trim();
    if (!text) return;

    let match: RegExpExecArray | null;
    while ((match = timeTagPattern.exec(line)) !== null) {
      const minutes = Number(match[1]);
      const seconds = Number(match[2]);
      const millis = match[3] ? Number(match[3].padEnd(3, "0")) : 0;

      if (Number.isNaN(minutes) || Number.isNaN(seconds) || Number.isNaN(millis)) continue;

      const time = Math.max(0, minutes * 60 * 1000 + seconds * 1000 + millis);
      result.push({ time, text });
    }

    timeTagPattern.lastIndex = 0;
  });

  return result.toSorted((a, b) => a.time - b.time);
};

const normalize = (text: string) => text.replace(/[\s\p{P}\p{S}]/gu, "").toLowerCase();

// 译文按原歌词的行时间挂靠；换了时间轴后按歌词文字和顺序搬到新的行时间。
export const retimeTranslation = (original: LyricLine[], translated: LyricLine[], target: LyricLine[]): LyricLine[] => {
  if (!translated.length) return [];
  const byTime = new Map(translated.map(line => [line.time, line.text]));
  const result: LyricLine[] = [];
  let cursor = 0;
  for (const line of target) {
    const key = normalize(line.text);
    for (let i = cursor; i < original.length; i += 1) {
      if (normalize(original[i].text) !== key) continue;
      const text = byTime.get(original[i].time);
      if (text) result.push({ time: line.time, text });
      cursor = i + 1;
      break;
    }
  }
  return result;
};
