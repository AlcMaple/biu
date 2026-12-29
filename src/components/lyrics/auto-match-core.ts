import type platform from "@/platform";
import type { LyricsProvider } from "@shared/lyrics-format";
import type { ProviderLyricsCandidate } from "@shared/lyrics-providers";

import { classifyLyricText } from "@shared/instrumental-lyrics";

import {
  extractTitleCandidates,
  normalize,
  extractThemeTitle,
  songTitleKey,
} from "../../../biu-align-server/src/lib/song-identity";
import { neteaseLyricsSelection, neteaseSearchResults } from "./netease-lyrics";
import { parseLrc } from "./parse-lrc";
import { buildProviderAdoption, PROVIDER_LABELS } from "./provider-lyrics";
export { extractTitleCandidates };

// 改动提取或打分后升级，只重匹配自动缓存；手动采用的歌词保留。案例见 docs/lyrics/自动匹配歌词-错误案例.md。
// 4：标题像填词歌的不再按标题搜（会配上原曲歌词），改从视频画面识别；旧版本按原曲配错的共享结果随之作废
// 5：没有 AI 字幕的填词歌也从画面识别、双语画面带翻译；4 版因为没字幕记下的「查无歌词」要重新识别
// 6：歌名里的 Redo 不再被噪声词清洗成「R o」，纯符号歌名（$・¥・€）能匹配；这两类此前记下的「查无歌词」要重新匹配
// 7：作品名和歌名并列时，按标题中重复出现的中日歌名和原声专辑重新匹配。
export const AUTO_MATCH_VERSION = 7;

const NETEASE_TYPE_SONG = 1;
/** 视频时长与曲库时长允许的最大差距（秒）：翻唱/搬运常有前后奏差异，过严会漏，过松会配错歌 */
const MAX_DURATION_DIFF = 12;
const SEARCH_LIMIT = 15;

const MAX_LYRICS_TRIES = 3;
/** 同一首歌的相邻两次外部请求之间的最小间隔（毫秒），避免触发上游限流 */
const REQUEST_GAP_MS = 700;
// QQ / 酷狗 / AMLL 只在网易云、LrcLib 都没命中时兜底，顺序即优先级：QQ、酷狗有时长可校验，AMLL 没有，放最后
const FALLBACK_PROVIDERS: readonly LyricsProvider[] = ["qq", "kugou", "amll"];
const PROVIDER_MAX_SEARCHES = 2;
const PROVIDER_MAX_LYRICS_TRIES = 2;
// 渠道的每分钟 30 次预算（Web BFF 上是所有用户共用）要留一半给用户手动搜索，自动匹配最多占这个数
const AUTO_PROVIDER_REQUESTS_PER_MINUTE = 12;
const PROVIDER_WINDOW_MS = 60_000;
const DEFAULT_PROVIDER_COOLDOWN_MS = 60_000;
// 没有曲库时长的候选（AMLL）靠歌词末行兜底：末行不该晚于视频结束，也不该只占视频的一小段
const MIN_LAST_LINE_RATIO = 0.5;

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

type Guard = { check: () => Promise<void>; signal: AbortSignal };
export type MatchSources = Pick<
  typeof platform,
  "searchNeteaseSongs" | "getNeteaseLyrics" | "searchLrclibLyrics" | "searchProviderLyrics" | "getProviderLyrics"
>;
type IsCanceled = (() => boolean) & { guard?: Guard; sources: MatchSources };

/** 全局串行队列：快速切歌时，不同歌曲的自动匹配也排队执行，请求间隔始终 >= REQUEST_GAP_MS */
let queue: Promise<unknown> = Promise.resolve();
const enqueue = <T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
  const start = async () => {
    if (!signal) return task();
    signal.throwIfAborted();
    // IPC 已发送的请求不能撤回；让出串行位，晚到的响应只走取消检查。
    let cancel!: () => void;
    const canceled = new Promise<never>((_, reject) => {
      cancel = () => reject(signal.reason);
    });
    signal.addEventListener("abort", cancel, { once: true });
    try {
      return await Promise.race([task(), canceled]);
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  };
  const run = queue.then(start, start);
  queue = run.catch(() => undefined);
  return run;
};
// 短歌名的同名歧义多，一字歌名仍只接受歌手证据。
const SHORT_TITLE_LEN = 2;
// 明确主题歌语境只能补足两字歌名的证据，时差要求比一般匹配更严（秒）。
const THEME_DURATION_DIFF = 2;
/** 命中此分数以下视为足够可信，不再继续试下一个候选 */
const CONFIDENT_SCORE = -3;

export interface AutoLyricsResult {
  lyrics: string;
  tLyrics?: string;
  from: "netease" | "lrclib" | LyricsProvider;
  origin?: LyricsOrigin;
  nativeTiming?: NativeLyricsTiming;
}

// 渠道冷却与自动预算只在渲染端记：真正的限流闸在各端的 provider client 里，这里是让自动匹配比手动搜索更早收手
const providerCooldownUntil = new Map<LyricsProvider, number>();
const providerSentAt = new Map<LyricsProvider, number[]>();

// 五个渠道都完整查过且都没有，才算「确实没有」：被取消、限流冷却、预算用完、任何一步出错都不算，
// 否则一次网络抖动就会被当成这首歌没歌词、让所有用户几天内都不再查
export interface AutoMatchOutcome {
  exhausted: boolean;
}

const providerAvailable = (provider: LyricsProvider) => {
  const now = Date.now();
  if ((providerCooldownUntil.get(provider) ?? 0) > now) return false;
  const recent = (providerSentAt.get(provider) ?? []).filter(t => t > now - PROVIDER_WINDOW_MS);
  providerSentAt.set(provider, recent);
  return recent.length < AUTO_PROVIDER_REQUESTS_PER_MINUTE;
};

const markProviderSent = (provider: LyricsProvider) => providerSentAt.get(provider)?.push(Date.now());

export const extractSongInfo = (rawTitle: string) => {
  const candidates = extractTitleCandidates(rawTitle);
  const [title = rawTitle.trim(), alternate] = candidates;
  // 两种写法已经互相印证时，别让同名同长的番名歌曲截走下一渠道的原曲。其他词仍可手选。
  const aliases =
    alternate && normalize(title) !== normalize(alternate) && songTitleKey(title) === songTitleKey(alternate)
      ? [title, alternate]
      : undefined;
  return { title, candidates, aliases };
};

/** 视频标题是否含有该歌名（忽略大小写、标点、繁简） */
export const titleIncludesSong = (videoTitle: string, songName: string) => {
  const song = normalize(songName);
  return song.length > 0 && normalize(videoTitle).includes(song);
};

/** 曲库结果里是否有歌名对得上关键词：全是歌手的其他作品（歌名对不上）说明关键词是歌手，不是歌名 */
export const songsMatchTitle = (songs: NeteaseSong[], title: string) =>
  songs.some(song =>
    [song.name ?? "", ...(song.alias ?? []), ...(song.transNames ?? [])].some(n => titleMatches(n, title)),
  );

// 只把原版标注视为可省略的后缀。泛删括号会把伴奏、角色版也当成精确同名。
const ORIGINAL_VERSION = /[（(]\s*original\s+ver(?:sion|\.)?\s*[）)]\s*$/i;
const exactSongTitle = (name: string, title: string) => {
  const key = songTitleKey(title);
  if (!key) return false;
  if (songTitleKey(name) === key) return true;
  const base = name.replace(ORIGINAL_VERSION, "");
  return base !== name && songTitleKey(base) === key;
};

const titleMatches = (songName: string, title: string) => {
  if (exactSongTitle(songName, title)) return true;
  const a = normalize(songName);
  const b = normalize(title);
  if (!a || !b) return false;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length >= 2 && long.includes(short) && short.length / long.length >= 0.35;
};

const matchBonus = (name: string, title: string, rawNorm: string, artistHit: boolean, album?: string) => {
  const artistBonus = artistHit ? 6 : 0;
  if (!exactSongTitle(name, title)) return artistBonus;
  // 同长翻唱可能比原声更贴近视频时长。专辑中的作品名要在歌名之外得到印证，才额外抵扣 3 秒时差。
  const work = normalize(album?.match(/^(.+?)\s+(?:original\s+sound\s*track|ost)\b/i)?.[1] ?? "");
  const soundtrack =
    work.length > SHORT_TITLE_LEN && rawNorm.includes(work) && !songTitleKey(title).includes(songTitleKey(work));
  return artistBonus + 3 + (soundtrack ? 3 : 0);
};

const hasArtistEvidence = (artistNames: string[], rawNorm: string) =>
  artistNames.some(n => {
    const na = normalize(n);
    return na.length >= 2 && rawNorm.includes(na);
  });

interface Scored {
  song: NeteaseSong;
  score: number;
}

interface MatchTrack {
  name: string;
  artists: string[];
  duration?: number;
}

const closeThemeDuration = (trackDuration?: number, duration?: number) =>
  !!duration &&
  !!trackDuration &&
  duration > 0 &&
  trackDuration > 0 &&
  Math.abs(trackDuration - duration) <= THEME_DURATION_DIFF;

const hasUniqueThemeArtist = (tracks: MatchTrack[], themeTitle: string, duration?: number) => {
  if (themeTitle.length !== SHORT_TITLE_LEN) return false;
  const matching = tracks.filter(t => normalize(t.name) === themeTitle && closeThemeDuration(t.duration, duration));
  const artists = matching.map(t => t.artists.map(normalize).filter(Boolean).toSorted().join("/"));
  return artists.length > 0 && artists.every(Boolean) && new Set(artists).size === 1;
};

const pickNetease = (
  songs: NeteaseSong[],
  title: string,
  rawNorm: string,
  themeTitle: string,
  duration?: number,
): Scored[] => {
  const themeAllowed =
    normalize(title) === themeTitle &&
    hasUniqueThemeArtist(
      songs.map(song => ({
        name: song.name ?? "",
        artists: (song.artists ?? []).map(a => a.name ?? ""),
        duration: song.duration ? song.duration / 1000 : undefined,
      })),
      themeTitle,
      duration,
    );
  const scored: Scored[] = [];
  for (const song of songs) {
    if (!song.id || !song.name) continue;
    const names = [song.name, ...(song.alias ?? []), ...(song.transNames ?? [])];
    if (!names.some(n => titleMatches(n, title))) continue;
    const artistHit = hasArtistEvidence(
      (song.artists ?? []).map(a => a.name ?? ""),
      rawNorm,
    );
    const shortTitle =
      normalize(title).length <= SHORT_TITLE_LEN ||
      (themeTitle.length === SHORT_TITLE_LEN && normalize(song.name) === themeTitle);
    const themeHit =
      themeAllowed && normalize(song.name) === themeTitle && closeThemeDuration((song.duration ?? 0) / 1000, duration);
    if (shortTitle && !artistHit && !themeHit) continue;
    let score = 0;
    if (duration && song.duration) {
      const diff = Math.abs(song.duration / 1000 - duration);
      if (diff > MAX_DURATION_DIFF) continue;
      score += diff;
    }
    score -= matchBonus(song.name, title, rawNorm, artistHit, song.album?.name);
    scored.push({ song, score });
  }
  return scored;
};

const fromNetease = async (
  candidates: string[],
  rawNorm: string,
  themeTitle: string,
  isCanceled: IsCanceled,
  duration?: number,
) => {
  const pool = new Map<number, Scored>();
  for (const [i, title] of candidates.entries()) {
    if (i > 0) await sleep(REQUEST_GAP_MS);
    await isCanceled.guard?.check();
    if (isCanceled()) return null;
    const res = await isCanceled.sources.searchNeteaseSongs({
      s: title,
      type: NETEASE_TYPE_SONG,
      limit: SEARCH_LIMIT,
      offset: 0,
    });
    for (const hit of pickNetease(neteaseSearchResults(res), title, rawNorm, themeTitle, duration)) {
      const prev = pool.get(hit.song.id!);
      if (!prev || hit.score < prev.score) pool.set(hit.song.id!, hit);
    }
    if ([...pool.values()].some(h => h.score <= CONFIDENT_SCORE)) break;
  }
  // 最优的那首可能没有歌词（纯音乐/无词版本），依次尝试前几名
  const ranked = [...pool.values()].toSorted((x, y) => x.score - y.score).slice(0, MAX_LYRICS_TRIES);
  for (const { song } of ranked) {
    await sleep(REQUEST_GAP_MS);
    await isCanceled.guard?.check();
    if (isCanceled()) return null;
    const response = await isCanceled.sources.getNeteaseLyrics({ id: song.id! });
    if (response?.code !== undefined && response.code !== 200) {
      throw new Error(`网易云歌词请求失败（业务码 ${response.code}）`);
    }
    const result = neteaseLyricsSelection(response);
    if (!("selection" in result) || parseLrc(result.selection.lyrics).length < 3) continue;
    return { ...result.selection, from: "netease" as const };
  }
  return null;
};

const fromLrclib = async (
  candidates: string[],
  rawNorm: string,
  themeTitle: string,
  isCanceled: IsCanceled,
  duration?: number,
) => {
  // lrclib 的 duration 单位为秒；视频时长未知时不敢自动采用
  if (!duration) return null;
  for (const [i, title] of candidates.entries()) {
    if (i > 0) await sleep(REQUEST_GAP_MS);
    await isCanceled.guard?.check();
    if (isCanceled()) return null;
    const response = await isCanceled.sources.searchLrclibLyrics({ q: title });
    if (isCanceled.guard && !Array.isArray(response)) throw new Error("LRCLIB_INCOMPLETE");
    const list = response ?? [];
    const themeAllowed =
      normalize(title) === themeTitle &&
      hasUniqueThemeArtist(
        list.map(x => ({ name: x.trackName || x.name || "", artists: [x.artistName ?? ""], duration: x.duration })),
        themeTitle,
        duration,
      );
    let best: { text: string; score: number } | null = null;
    for (const x of list) {
      const name = x.trackName || x.name || "";
      if (!x.syncedLyrics || !x.duration || x.instrumental || !titleMatches(name, title)) continue;
      const shortTitle =
        normalize(title).length <= SHORT_TITLE_LEN ||
        (themeTitle.length === SHORT_TITLE_LEN && normalize(name) === themeTitle);
      const themeHit = themeAllowed && normalize(name) === themeTitle && closeThemeDuration(x.duration, duration);
      const artistHit = hasArtistEvidence([x.artistName ?? ""], rawNorm);
      if (shortTitle && !artistHit && !themeHit) continue;
      const diff = Math.abs(x.duration - duration);
      if (diff > MAX_DURATION_DIFF) continue;
      if (classifyLyricText(x.syncedLyrics) !== "text" || parseLrc(x.syncedLyrics).length < 3) continue;
      const score = diff - matchBonus(name, title, rawNorm, artistHit, x.albumName);
      if (!best || score < best.score) best = { text: x.syncedLyrics, score };
    }
    if (best) return { lyrics: best.text, from: "lrclib" as const };
  }
  return null;
};

interface ProviderFailure {
  kind: string;
  retryAfterMs?: number;
}

// 限流 / 服务异常之后这个渠道本轮不再碰；其他错误只放弃当前这次，不重试。都留一条日志，免得「没匹配到」看不出原因
const stopProvider = (provider: LyricsProvider, error: ProviderFailure) => {
  console.warn(`[auto-match] ${PROVIDER_LABELS[provider]}跳过：${error.kind}`);
  if (error.kind === "rate_limited" || error.kind === "upstream") {
    providerCooldownUntil.set(provider, Date.now() + (error.retryAfterMs ?? DEFAULT_PROVIDER_COOLDOWN_MS));
  }
};

const pickProvider = (
  list: ProviderLyricsCandidate[],
  title: string,
  rawNorm: string,
  themeTitle: string,
  duration: number,
) => {
  const themeAllowed =
    normalize(title) === themeTitle &&
    hasUniqueThemeArtist(
      list.map(c => ({
        name: c.title,
        artists: c.artists,
        duration: c.durationMs ? c.durationMs / 1000 : undefined,
      })),
      themeTitle,
      duration,
    );
  const scored: { candidate: ProviderLyricsCandidate; score: number }[] = [];
  for (const candidate of list) {
    if (!candidate.title || !titleMatches(candidate.title, title)) continue;
    const artistHit = hasArtistEvidence(candidate.artists, rawNorm);
    const trackDuration = candidate.durationMs ? candidate.durationMs / 1000 : undefined;
    const shortTitle =
      normalize(title).length <= SHORT_TITLE_LEN ||
      (themeTitle.length === SHORT_TITLE_LEN && normalize(candidate.title) === themeTitle);
    const themeHit =
      themeAllowed && normalize(candidate.title) === themeTitle && closeThemeDuration(trackDuration, duration);
    if (shortTitle && !artistHit && !themeHit) continue;
    let score = 0;
    if (trackDuration) {
      const diff = Math.abs(trackDuration - duration);
      if (diff > MAX_DURATION_DIFF) continue;
      score += diff;
    } else if (!artistHit) {
      // 没有时长可校验时，同名歌太多，只接受视频标题里出现了歌手的
      continue;
    }
    score -= matchBonus(candidate.title, title, rawNorm, artistHit, candidate.album);
    scored.push({ candidate, score });
  }
  return scored;
};

const fromProvider = async (
  provider: LyricsProvider,
  candidates: string[],
  rawNorm: string,
  themeTitle: string,
  isCanceled: IsCanceled,
  duration: number,
): Promise<AutoLyricsResult | "incomplete" | null> => {
  const pool = new Map<string, { candidate: ProviderLyricsCandidate; score: number }>();
  for (const [i, title] of candidates.slice(0, PROVIDER_MAX_SEARCHES).entries()) {
    if (i > 0) await sleep(REQUEST_GAP_MS);
    await isCanceled.guard?.check();
    if (isCanceled() || !providerAvailable(provider)) return "incomplete";
    markProviderSent(provider);
    const res = await isCanceled.sources.searchProviderLyrics({ provider, title });
    if (!res.ok) {
      stopProvider(provider, res.error);
      if (isCanceled.guard && ["rate_limited", "upstream"].includes(res.error.kind)) throw new Error("PROVIDER_STOP");
      return "incomplete";
    }
    for (const hit of pickProvider(res.data, title, rawNorm, themeTitle, duration)) {
      const prev = pool.get(hit.candidate.id);
      if (!prev || hit.score < prev.score) pool.set(hit.candidate.id, hit);
    }
    if ([...pool.values()].some(h => h.score <= CONFIDENT_SCORE)) break;
  }
  const ranked = [...pool.values()].toSorted((x, y) => x.score - y.score).slice(0, PROVIDER_MAX_LYRICS_TRIES);
  for (const { candidate } of ranked) {
    await sleep(REQUEST_GAP_MS);
    await isCanceled.guard?.check();
    if (isCanceled() || !providerAvailable(provider)) return "incomplete";
    // 酷狗取词是两次串行请求，按两次计预算
    markProviderSent(provider);
    if (provider === "kugou") markProviderSent(provider);
    const res = await isCanceled.sources.getProviderLyrics({
      provider,
      id: candidate.id,
      durationMs: candidate.durationMs,
      title: candidate.title,
      artist: candidate.artists.join("、"),
    });
    if (!res.ok) {
      if (res.error.kind === "not_found") continue;
      stopProvider(provider, res.error);
      if (isCanceled.guard && ["rate_limited", "upstream"].includes(res.error.kind)) throw new Error("PROVIDER_STOP");
      return "incomplete";
    }
    if (res.data.instrumental) continue;
    const adoption = buildProviderAdoption(res.data, candidate);
    const lines = parseLrc(adoption.lyrics);
    if (lines.length < 3) continue;
    if (!candidate.durationMs) {
      const lastSec = lines[lines.length - 1].time / 1000;
      if (lastSec > duration + MAX_DURATION_DIFF || lastSec < duration * MIN_LAST_LINE_RATIO) continue;
    }
    return { ...adoption, from: provider };
  }
  return null;
};

// 短歌名通常需要歌手证据；明确主题歌的两字歌名，仅在精确同名、时差极小且无不同歌手歧义时补足证据。
export const matchWithSources = (
  sources: MatchSources,
  rawTitle: string,
  duration?: number,
  canceled: () => boolean = () => false,
  outcome?: AutoMatchOutcome,
  guard?: Guard,
): Promise<AutoLyricsResult | null> =>
  enqueue(async () => {
    const isCanceled = Object.assign(() => canceled(), { guard, sources });
    if (outcome) outcome.exhausted = false;
    // 视频时长未知时 LrcLib 与三个渠道都不敢采用，查不全
    let exhausted = Boolean(duration);
    const info = extractSongInfo(rawTitle);
    const candidates = info.aliases ?? info.candidates;
    if (!candidates.length || isCanceled()) return null;
    const rawNorm = normalize(rawTitle);
    const themeTitle = normalize(extractThemeTitle(rawTitle));
    try {
      const hit = await fromNetease(candidates, rawNorm, themeTitle, isCanceled, duration);
      if (hit) return hit;
    } catch (error) {
      if (guard) throw error;
      console.warn("[auto-match] 网易云异常", error);
      exhausted = false;
    }
    if (isCanceled()) return null;
    await sleep(REQUEST_GAP_MS);
    try {
      const hit = await fromLrclib(candidates, rawNorm, themeTitle, isCanceled, duration);
      if (hit) return hit;
    } catch (error) {
      if (guard) throw error;
      // LrcLib 失败则继续走 QQ / 酷狗 / AMLL
      exhausted = false;
    }
    // 视频时长未知时不敢自动采用，与 LrcLib 一致
    if (!duration) return null;
    for (const provider of FALLBACK_PROVIDERS) {
      if (isCanceled()) return null;
      if (!providerAvailable(provider)) {
        exhausted = false;
        continue;
      }
      await sleep(REQUEST_GAP_MS);
      try {
        const hit = await fromProvider(provider, candidates, rawNorm, themeTitle, isCanceled, duration);
        if (hit === "incomplete") exhausted = false;
        else if (hit) return hit;
      } catch (error) {
        if (guard) throw error;
        console.warn(`[auto-match] ${PROVIDER_LABELS[provider]}异常`, error);
        exhausted = false;
      }
    }
    if (outcome) outcome.exhausted = exhausted && !isCanceled();
    return null;
  }, guard?.signal);
