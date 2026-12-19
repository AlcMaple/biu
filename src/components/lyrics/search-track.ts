import { isEqual } from "es-toolkit";

import { log } from "@/platform";
import { getRecognizedLyrics, putRecognizedLyrics } from "@/service/lyrics-align";

import { AUTO_MATCH_VERSION, autoMatchLyrics, type AutoLyricsResult, type AutoMatchOutcome } from "./auto-match";
import { emptySelectionOf, updateLyricsEntry } from "./cache";
import { recognizeFromScreen, screenOriginOf } from "./tianci";

// 别的用户（含别的设备）已经识别过的歌词，或「五个渠道都查过确实没有」的标记。查不到只记日志、照常自己匹配
async function fetchRecognized(bvid: string | undefined, cid: string) {
  if (!bvid) return undefined;
  try {
    return await getRecognizedLyrics(bvid, cid);
  } catch (err) {
    log.warn("[lyrics] 查询已识别的歌词失败", err);
    return undefined;
  }
}

// 只有登录用户写得进去；失败不重试，下一首歌再说
async function reportRecognized(body: Parameters<typeof putRecognizedLyrics>[0]) {
  try {
    await putRecognizedLyrics(body);
  } catch (err) {
    log.warn("[lyrics] 上报识别结果失败", err);
  }
}

const MISSING_TTL_MS = 3 * 24 * 60 * 60_000;
export const localMissUntil = (entry?: MusicLyrics) => {
  const miss = entry?.autoMissing;
  if (!entry?.lyrics && !entry?.tLyrics && miss && miss.v >= AUTO_MATCH_VERSION && miss.missingUntil > Date.now())
    return miss.missingUntil;
};

export interface SearchOutcome {
  retryAt?: number;
  incomplete?: boolean;
}
export interface IdleSearch {
  check: () => Promise<void>;
  signal: AbortSignal;
}
interface Search {
  cacheKey: string;
  bvid?: string;
  cid: string;
  title: string;
  duration?: number;
  isLocal: boolean;
  tianci: boolean;
  staleAuto: boolean;
  previous?: MusicLyrics;
  stopped: () => boolean;
  result: SearchOutcome;
  idle?: IdleSearch;
}
// 暂停后已发出的前台搜词仍要算忙，直到它真正释放串行位。
let foregroundCount = 0;
const watchers = new Set<() => void>();
export const hasForegroundSearch = () => foregroundCount > 0;
export function onForegroundSearch(change: () => void) {
  watchers.add(change);
  return () => watchers.delete(change);
}
function changeForeground(delta: number) {
  foregroundCount += delta;
  for (const change of watchers) change();
}

const pending = new Map<
  string,
  { task: Promise<MusicLyrics | undefined>; stopped: () => boolean; previous?: MusicLyrics }
>();
export function searchTrack(args: Search) {
  const key = args.cacheKey;
  const active = pending.get(key);
  if (active && !active.stopped() && isEqual(active.previous, args.previous)) return active.task;
  if (!args.idle) changeForeground(1);
  const task = run(args).finally(() => {
    if (!args.idle) changeForeground(-1);
    if (pending.get(key)?.task === task) pending.delete(key);
  });
  pending.set(key, { task, stopped: args.stopped, previous: args.previous });
  return task;
}

async function run({
  cacheKey,
  bvid,
  cid,
  title,
  duration,
  isLocal,
  tianci,
  staleAuto,
  previous,
  stopped,
  result,
  idle,
}: Search) {
  let shared = isLocal ? undefined : await fetchRecognized(bvid, cid);
  // 服务端正处理同版时等共享结果；客户端不再领取在线收藏。
  const deadline = Date.now() + 18000;
  while (
    !idle &&
    bvid &&
    shared?.searching === AUTO_MATCH_VERSION &&
    !shared.recognized &&
    !shared.missingUntil &&
    Date.now() < deadline
  ) {
    await new Promise(resolve => setTimeout(resolve, 1000));
    if (stopped()) return;
    shared = await getRecognizedLyrics(bvid, cid);
  }
  await idle?.check();
  if (stopped()) return;
  // 版本低于当前算法的服务端结果不用，自己重新匹配后会覆盖它
  const fresh = (shared?.v ?? 0) >= AUTO_MATCH_VERSION;
  let hit: Omit<AutoLyricsResult, "from"> | null = null;
  let from: AutoLyricsResult["from"] | undefined;
  let screenOrigin: ScreenOrigin | undefined;
  let fromServer = false;
  if (shared?.recognized && fresh) {
    const rec = shared.recognized;
    hit = {
      lyrics: rec.lyrics,
      tLyrics: rec.tLyrics ?? undefined,
      nativeTiming: rec.wordTimings ? { lyrics: rec.lyrics, lines: rec.wordTimings } : undefined,
    };
    if (rec.from === "screen" || rec.from === "subtitle") {
      const kind = rec.from === "subtitle" ? "subtitle" : rec.confident ? "screen" : "screen-unsure";
      screenOrigin = screenOriginOf(kind, rec.lyrics);
    }
    fromServer = true;
  } else if (shared?.missingUntil && shared.missingUntil > Date.now() && fresh) {
    result.retryAt = shared.missingUntil;
    return;
  } else {
    const outcome: AutoMatchOutcome = { exhausted: false };
    const matched = tianci
      ? null
      : idle
        ? await autoMatchLyrics(title, duration, stopped, outcome, idle)
        : await autoMatchLyrics(title, duration, stopped, outcome);
    if (stopped()) return;
    hit = matched;
    from = matched?.from;
    if (!hit && outcome.exhausted && !staleAuto && isLocal) {
      const missingUntil = Date.now() + MISSING_TTL_MS;
      await idle?.check();
      const saved = await updateLyricsEntry(cacheKey, now =>
        !stopped() && isEqual(now, previous) && !emptySelectionOf(now)
          ? { ...now, autoMissing: { v: AUTO_MATCH_VERSION, missingUntil } }
          : undefined,
      );
      if (saved) result.retryAt = missingUntil;
    }
    if (!tianci && !hit && outcome.exhausted && !staleAuto && !isLocal && bvid) {
      void reportRecognized({ bvid, cid, v: AUTO_MATCH_VERSION, missing: true });
      result.retryAt = Date.now() + MISSING_TTL_MS;
    }
    // 只有填词歌才识别画面：普通视频按标题搜不到就是暂无歌词，画面上的说话字幕（采访、小剧场）
    // 和歌词长得一样，识别了只会给人看假歌词。识别任务自己会在服务端记「查无歌词」
    if (!hit && !isLocal && bvid && tianci) {
      const screen = await recognizeFromScreen(bvid, cid, AUTO_MATCH_VERSION, stopped);
      if (stopped()) return;
      if (screen) {
        hit = { lyrics: screen.lyrics, tLyrics: screen.tLyrics };
        screenOrigin = screenOriginOf(screen.kind, screen.lyrics);
        fromServer = true;
      }
    }
  }
  if (!hit) {
    result.incomplete = !result.retryAt;
    return;
  }
  await idle?.check();
  const matched = hit;
  const entryOfHit = await updateLyricsEntry(cacheKey, now => {
    // 用户可能在匹配期间手动换词或标记纯音乐。
    if (
      !isEqual(now, previous) ||
      stopped() ||
      emptySelectionOf(now) ||
      (now?.source !== "auto" && (now?.lyrics || now?.tLyrics))
    )
      return;
    return {
      ...now,
      autoMissing: undefined,
      lyrics: matched.lyrics,
      tLyrics: matched.tLyrics,
      source: "auto",
      autoVersion: AUTO_MATCH_VERSION,
      origin: matched.origin,
      nativeTiming: matched.nativeTiming,
      screenOrigin,
    };
  });
  if (!entryOfHit || stopped()) return;

  if (!fromServer && !isLocal && bvid && from) {
    void reportRecognized({
      bvid,
      cid,
      v: AUTO_MATCH_VERSION,
      lyrics: hit.lyrics,
      tLyrics: hit.tLyrics,
      from,
      ...(hit.nativeTiming ? { wordTimings: hit.nativeTiming.lines } : {}),
    });
  }

  return entryOfHit;
}
