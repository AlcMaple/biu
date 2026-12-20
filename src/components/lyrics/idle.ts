import { isOfflineDemo } from "@/common/offline-demo";
import { isBiliRateLimitError } from "@/common/utils/bili-rate-limit";
import platform, { log } from "@/platform";
import { idleRequest, sendPlayback } from "@/service/lyrics-align";
import { useLocalFavItemsStore, type LocalFavItem } from "@/store/local-fav-items";
import { audio, usePlayList } from "@/store/play-list";
import { usePlaylistSession } from "@/store/playlist-session";
import { useUser } from "@/store/user";
import { StoreNameMap } from "@shared/store";

import { lyricsCacheKey } from "./alignment";
import { onLyricsWrite } from "./cache";
import { candidateKey, needsWork, prepareLocalTrack } from "./idle-track";
import { hasForegroundSearch, onForegroundSearch } from "./search-track";

function failure(error: unknown) {
  const e = error as { status?: number; response?: { status?: number }; code?: string; message?: string };
  const status = e?.status ?? e?.response?.status;
  const code = String(e?.code ?? e?.message ?? "UNKNOWN");
  const halt =
    isBiliRateLimitError(error) ||
    status === 401 ||
    status === 403 ||
    status === 412 ||
    status === 429 ||
    (status ?? 0) >= 500 ||
    /429|(?:^|\D)5\d\d\b|限流|频繁|RATE_LIMITED|PROVIDER_STOP|SCREEN_LIMITED|DOWNLOAD_FAILED/.test(
      code + " " + (e?.message ?? ""),
    );
  return { halt, code: status ? "HTTP_" + status : /^[A-Z_]{2,40}$/.test(code) ? code : "REQUEST_FAILED" };
}

const playing = () => !audio.paused && !audio.ended;
const folders = () => useLocalFavItemsStore.getState().folderItems;
const currentKey = () => lyricsCacheKey(usePlayList.getState().getPlayItem());

export function startIdleLyrics() {
  if (isOfflineDemo) return;
  // HTTP 局域网 Web 也有 getRandomValues，但可能没有 randomUUID。
  const device =
    crypto.randomUUID?.() ??
    Array.from(crypto.getRandomValues(new Uint8Array(18)), byte => byte.toString(16).padStart(2, "0")).join("");
  let closed = false,
    held = false,
    busy = false,
    hidden = false,
    activityFailed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pulse: ReturnType<typeof setTimeout> | undefined;
  let active: { abort: AbortController; key: string; searching: boolean; item: LocalFavItem } | undefined;
  let pending = new Map<string, LocalFavItem>();
  const completed = new Map<string, string>();
  const expiry = new Map<string, number>();
  let owner = usePlaylistSession.getState();
  const ready = () =>
    !closed &&
    !hidden &&
    !held &&
    navigator.onLine &&
    owner.ready &&
    owner.mid &&
    owner === usePlaylistSession.getState() &&
    useUser.getState().user?.isLogin &&
    useUser.getState().user?.mid === owner.mid;
  const canRun = () => ready() && !playing() && !hasForegroundSearch();
  const wake = (delay = 2500) => {
    clearTimeout(timer);
    if (!canRun() || busy) return;
    let next = Infinity;
    for (const until of expiry.values()) next = Math.min(next, until);
    if (pending.size || Number.isFinite(next))
      timer = setTimeout(
        () => void step(),
        pending.size ? delay : Math.min(2147483647, Math.max(1, next - Date.now())),
      );
  };
  const rebuild = () => {
    if (owner !== usePlaylistSession.getState()) {
      owner = usePlaylistSession.getState();
      completed.clear();
      expiry.clear();
      active?.abort.abort();
    }
    pending = new Map();
    const all = Object.values(folders()).flat();
    if (active && !all.includes(active.item)) active.abort.abort();
    if (!ready()) return;
    for (const item of all) {
      const key = candidateKey(item);
      if (key && !completed.has(key)) pending.set(key, item);
    }
    wake();
  };
  const stop = (error: unknown) => {
    held = true;
    active?.abort.abort();
    clearTimeout(timer);
    log.warn("[idle-lyrics] 暂停", failure(error).code);
  };
  async function step() {
    if (!canRun() || busy) return;
    let expired = false;
    for (const [key, until] of expiry)
      if (until <= Date.now()) {
        expiry.delete(key);
        completed.delete(key);
        expired = true;
      }
    if (expired) rebuild();
    if (!pending.size) return wake();
    busy = true;
    const session = owner;
    const abort = new AbortController();
    const { signal } = abort;
    let key = "",
      token: string | undefined,
      renew: ReturnType<typeof setInterval> | undefined;
    let retry = 2500;
    const mid = session.mid!;
    const promoted = () => active?.searching && playing() && currentKey() === key;
    const stopped = () => signal.aborted || session !== owner || !ready() || (playing() && !promoted());
    const check = async () => {
      if (stopped()) throw new Error("IDLE_INTERRUPTED");
      if (promoted()) return;
      if (!token) throw new Error("IDLE_INTERRUPTED");
      let result;
      try {
        result = await idleRequest({ device, mid, token });
      } catch (error) {
        stop(error);
        throw error;
      }
      if (promoted()) return;
      if (result.token !== token || stopped()) {
        abort.abort();
        throw new Error("IDLE_INTERRUPTED");
      }
    };
    const finish = (reason: string, until?: number) => {
      pending.delete(key);
      completed.set(key, reason);
      if (until) expiry.set(key, until);
    };
    try {
      const cache = await platform.getStore(StoreNameMap.LyricsCache);
      if (stopped()) return;
      let first: [string, LocalFavItem] | undefined;
      for (const candidate of pending) {
        const [id] = candidate;
        if (needsWork(cache?.[id])) {
          first = candidate;
          break;
        }
        completed.set(id, "cached");
        pending.delete(id);
      }
      if (!first) return;
      const [id, item] = first;
      key = id;
      active = { abort, key, item, searching: false };
      try {
        token = (await idleRequest({ device, mid })).token;
      } catch (error) {
        stop(error);
        return;
      }
      if (!token) {
        retry = 6000;
        return;
      }
      if (stopped()) return;
      let renewing = false;
      renew = setInterval(() => {
        if (renewing) return;
        renewing = true;
        void check()
          .catch(() => abort.abort())
          .finally(() => {
            renewing = false;
          });
      }, 5000);
      active.searching = true;
      const result = await prepareLocalTrack(item, key, { signal, check, stopped });
      if (!stopped()) {
        finish(result.reason, result.retryAt);
        if (result.reason === "incomplete") log.info("[idle-lyrics] 渠道未查全");
      }
    } catch (error) {
      const { halt, code } = failure(error);
      if (halt) stop(error);
      else if (!stopped() && code !== "IDLE_INTERRUPTED") {
        if (!key) stop(error);
        else {
          finish(code);
          log.warn("[idle-lyrics] 跳过", code);
        }
      }
    } finally {
      clearInterval(renew);
      active = undefined;
      if (token && !held && session === owner && navigator.onLine) {
        try {
          if (playing()) await reporting;
          if (session === owner && !held) await idleRequest({ device, mid, token, release: true });
        } catch (error) {
          stop(error);
        }
      }
      busy = false;
      wake(retry);
    }
  }
  let reporting = Promise.resolve();
  const report = () => {
    clearTimeout(pulse);
    const on = playing() && !closed && !hidden;
    const searching = hasForegroundSearch() && !closed && !hidden;
    if (searching && !on) active?.abort.abort();
    if (on && (!active?.searching || active.key !== currentKey())) active?.abort.abort();
    if (!navigator.onLine || activityFailed) return;
    const item = usePlayList.getState().getPlayItem();
    const target =
      (on || searching) && item?.source !== "local" && item?.bvid && item.cid
        ? { bvid: item.bvid, cid: String(item.cid) }
        : {};
    reporting = reporting
      .then(async () => {
        if (!activityFailed) await sendPlayback({ device, playing: on, searching, ...target });
      })
      .catch(error => {
        activityFailed = true;
        clearTimeout(pulse);
        stop(error);
      });
    if (on || searching) pulse = setTimeout(report, 5000);
    else wake();
  };
  const suspend = () => {
    hidden = true;
    active?.abort.abort();
    report();
  };
  const resume = () => {
    hidden = false;
    rebuild();
    if (playing() || hasForegroundSearch()) report();
  };
  const events = ["play", "playing", "pause", "ended", "emptied"];
  for (const name of events) audio.addEventListener(name, report);
  window.addEventListener("pagehide", suspend);
  window.addEventListener("pageshow", resume);
  window.addEventListener("offline", suspend);
  window.addEventListener("online", resume);
  const off = [
    onForegroundSearch(report),
    usePlaylistSession.subscribe(rebuild),
    useLocalFavItemsStore.subscribe(rebuild),
    useUser.subscribe((s, p) => {
      if (s.user?.mid !== p.user?.mid || s.user?.isLogin !== p.user?.isLogin) {
        active?.abort.abort();
        rebuild();
      }
    }),
    onLyricsWrite(key => {
      if (active?.key !== key && completed.delete(key)) {
        expiry.delete(key);
        rebuild();
      }
    }),
  ];
  resume();
  return () => {
    closed = true;
    clearTimeout(timer);
    clearTimeout(pulse);
    active?.abort.abort();
    if (playing() || hasForegroundSearch()) report();
    off.forEach(fn => fn());
    for (const name of events) audio.removeEventListener(name, report);
    window.removeEventListener("pagehide", suspend);
    window.removeEventListener("pageshow", resume);
    window.removeEventListener("offline", suspend);
    window.removeEventListener("online", resume);
  };
}
