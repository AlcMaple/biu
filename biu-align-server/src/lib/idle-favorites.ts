import { watch, type FSWatcher } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";

import type { RouteDeps } from "../routes.js";
import type { resolveFavorite } from "./bilibili.js";
import type { IdleGate } from "./idle.js";
import type { RecognizedFrom, RecognizedWordTimings } from "./recognized.js";

import { AlignError } from "./errors.js";
import { readJson } from "./json-file.js";
import { BVID_RE, lyricsHash, parseLyrics } from "./lyrics.js";
import { cacheKey } from "./queue.js";

export interface ServerMatcher {
  version: number;
  looksLikeTianci: (title: string) => boolean;
  search: (
    title: string,
    duration: number,
    signal: AbortSignal,
  ) => Promise<{
    exhausted: boolean;
    hit: null | {
      lyrics: string;
      tLyrics?: string;
      from: RecognizedFrom;
      nativeTiming?: { lines: RecognizedWordTimings };
    };
  }>;
}

type Deps = Pick<RouteDeps, "queue" | "screen" | "recognized" | "cache" | "submissions"> & {
  idle: IdleGate;
  resolve: typeof resolveFavorite;
  matcher: ServerMatcher;
};
type Candidate = { mid: string; bvid: string; cid?: string; page?: number; id: string };
type Slot = NonNullable<ReturnType<IdleGate["reserve"]>>;
type Row = {
  __deleted?: boolean;
  payload?: {
    folderId?: number;
    item?: { type?: number; source?: string; invalid?: boolean; bvid?: string; cid?: string | number; page?: number };
  };
};
type Outcome = { reason: string; until?: number };

async function snapshot(dir: string, file: string) {
  const name = path.join(dir, file);
  const stat = await lstat(name).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") throw err;
  });
  if (!stat?.isFile()) return;
  return (await readJson<{ data: Record<string, Row> }>(name))?.data;
}

// 只取同步快照中的公开投稿身份。不同设备的歌词偏移、手选版本和文件路径不参与全服发布。
export async function readFavorites(root: string, mid: string) {
  const result = new Map<string, Candidate>();
  if (!/^\d+$/.test(mid)) return result;
  const dir = path.join(root, mid);
  const stat = await lstat(dir).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") throw err;
  });
  if (!stat?.isDirectory()) return result;
  const [rows, folders] = await Promise.all([snapshot(dir, "fav-items.json"), snapshot(dir, "favorites.json")]);
  for (const row of Object.values(rows ?? {})) {
    const item = row?.payload?.item;
    if (
      row?.__deleted ||
      folders?.[String(row?.payload?.folderId)]?.__deleted ||
      !item ||
      item.invalid ||
      item.source === "local" ||
      item.type !== 2
    )
      continue;
    const { bvid, page } = item;
    if (typeof bvid !== "string" || !BVID_RE.test(bvid)) continue;
    const cid = item.cid == null || item.cid === "" ? undefined : String(item.cid);
    if (cid && !/^[1-9]\d{0,14}$/.test(cid)) continue;
    if (!cid && page != null && (!Number.isSafeInteger(page) || page < 1)) continue;
    const id = bvid + "/" + (cid ?? "p" + (page ?? 1));
    result.set(id, { mid, bvid, cid, page, id });
  }
  return result;
}

export class IdleFavorites {
  private pending = new Map<string, Map<string, Candidate>>();
  private known = new Map<string, Map<string, Candidate>>();
  private completed = new Map<string, Outcome>();
  private resolved = new Map<string, string>();
  private active?: { candidate: Candidate; slot: Slot; aligning?: boolean };
  private timer?: NodeJS.Timeout;
  private watcher?: FSWatcher;
  private refreshes = new Map<string, number>();
  private stopped = false;
  private paused = false;
  private started = false;
  constructor(
    private root: string,
    private deps: Deps,
    private gap = 2500,
  ) {}

  async start() {
    const { idle, queue, screen, recognized } = this.deps;
    idle.onChange = () => this.wake();
    queue.onForeground = screen.onForeground = () => idle.interrupt();
    queue.onDrained = screen.onDrained = () => this.wake();
    recognized.onStored = (bvid, cid) => {
      const key = bvid + "/" + cid;
      if (this.active && this.key(this.active.candidate) === key) {
        // 搜词自身的保存无需唤醒；已经送去对齐后才换词则取消旧版，下一轮按新输入重算。
        if (this.active.aligning) this.active.slot.release();
        return;
      }
      this.reopen(key);
    };
    // 监听目录而不是单个文件：同步服务用 rename 原子替换快照。先监听再读，避免启动窗口漏掉新增。
    this.watcher = watch(this.root, { recursive: true }, (_event, file) => {
      if (!file) {
        this.stop();
        console.error("[idle] 同步目录事件缺少文件名，已暂停");
        return;
      }
      const match = /^(\d+)(?:[/\\](?:fav-items|favorites)\.json)?$/.exec(file);
      if (match) void this.refresh(match[1]);
    });
    this.watcher.on("error", () => {
      this.stop();
      console.error("[idle] 同步目录监听中断，已暂停");
    });
    for (const dir of await readdir(this.root, { withFileTypes: true })) {
      if (dir.isDirectory() && /^\d+$/.test(dir.name)) await this.refresh(dir.name);
    }
    this.started = true;
    this.wake();
  }

  stop() {
    this.stopped = true;
    this.watcher?.close();
    clearTimeout(this.timer);
    this.active?.slot.release();
    this.deps.idle.onChange = undefined;
    this.deps.recognized.onStored = undefined;
  }

  async refresh(mid: string) {
    const generation = (this.refreshes.get(mid) ?? 0) + 1;
    this.refreshes.set(mid, generation);
    let songs: Map<string, Candidate>;
    try {
      songs = await readFavorites(this.root, mid);
    } catch {
      console.warn("[idle] 快照读取失败，暂停该账号");
      songs = new Map();
    }
    if (this.stopped || generation !== this.refreshes.get(mid)) return;
    const current = this.active;
    if (current?.candidate.mid === mid && !songs.has(current.candidate.id)) current.slot.release();
    if (songs.size) this.known.set(mid, songs);
    else this.known.delete(mid);
    const next = new Map([...songs].filter(([, song]) => !this.completed.has(this.key(song))));
    if (next.size) this.pending.set(mid, next);
    else this.pending.delete(mid);
    this.wake();
  }

  private key(song: Candidate) {
    return this.resolved.get(song.id) ?? song.id;
  }

  private reopen(key: string) {
    if (!this.completed.delete(key)) return;
    for (const [mid, songs] of this.known)
      for (const song of songs.values()) {
        if (this.key(song) !== key) continue;
        if (!this.pending.has(mid)) this.pending.set(mid, new Map());
        this.pending.get(mid)!.set(song.id, song);
      }
    this.wake();
  }

  private wake() {
    if (!this.started || this.active || this.stopped || this.paused) return;
    clearTimeout(this.timer);
    let delay = this.pending.size ? this.gap : Infinity;
    if (!this.pending.size)
      for (const item of this.completed.values())
        if (item.until) delay = Math.min(delay, Math.max(1, item.until - Date.now()));
    if (Number.isFinite(delay)) this.timer = setTimeout(() => void this.step(), delay).unref();
  }

  private async step() {
    if (this.active || this.stopped || this.paused) return;
    for (const [key, item] of this.completed) if (item.until && item.until <= Date.now()) this.reopen(key);
    clearTimeout(this.timer);
    for (const [mid, list] of this.pending) {
      const candidate = list.values().next().value;
      if (!candidate) {
        this.pending.delete(mid);
        continue;
      }
      const slot = this.deps.idle.reserve(mid);
      if (!slot) return;
      // 每次只取一首，轮到过的账号移到末尾。中断不标完成。
      this.pending.delete(mid);
      this.pending.set(mid, list);
      this.active = { candidate, slot };
      try {
        const outcome = await this.prepare(candidate, slot);
        if (this.known.get(mid)?.has(candidate.id)) this.finish(candidate, outcome);
      } catch (error) {
        const code = error instanceof AlignError ? error.code : error instanceof Error ? error.message : "UNKNOWN";
        if (code === "STORAGE_FULL") {
          this.paused = true;
          console.warn("[idle] 对齐工作盘空间不足，已暂停后台任务，释放空间后请重启服务");
        } else if (
          /UPSTREAM_STOP|PROVIDER_STOP|RATE_LIMITED|BILIBILI_UNAVAILABLE|NETEASE_(429|5\d\d)|业务码 (429|5\d\d)/.test(
            code,
          )
        ) {
          this.paused = true;
          console.warn("[idle] 上游受限或服务异常，已停止后台请求");
        } else if (!slot.signal.aborted && code !== "IDLE_INTERRUPTED") {
          const reason = /^[A-Z_]{2,50}$/.test(code) ? code : "TEMPORARY_FAILURE";
          this.finish(candidate, { reason });
          console.warn("[idle] 跳过", this.key(candidate), reason);
        }
      } finally {
        slot.release();
        this.active = undefined;
        this.wake();
      }
      return;
    }
    this.wake();
  }

  private finish(song: Candidate, outcome: Outcome) {
    const key = this.key(song);
    this.completed.set(key, outcome);
    for (const [mid, list] of this.pending) {
      list.delete(song.id);
      list.delete(key);
      if (!list.size) this.pending.delete(mid);
    }
  }

  private async prepare(song: Candidate, slot: Slot): Promise<Outcome> {
    const { matcher, resolve, queue, screen, recognized, submissions, cache } = this.deps;
    const { bvid, mid } = song;
    const v = matcher.version;
    const load = () => resolve(bvid, song.cid, song.page, slot.signal);
    slot.check();
    const page = song.cid ? undefined : await load();
    const cid = song.cid ?? page!.cid;
    const track = bvid + "/" + cid;
    this.resolved.set(song.id, track);
    const completed = this.completed.get(track);
    if (completed) return completed;
    const published = await submissions.getPublished(bvid, cid);
    if (published && (await cache.get(cacheKey({ bvid, cid, lyricsHash: published.lyricsHash }))))
      return { reason: "published" };
    let shortLyrics: string | undefined;
    let shared = await recognized.get(bvid, cid);
    if ((shared.v ?? 0) >= v && shared.missingUntil) return { reason: "missing", until: shared.missingUntil };
    if (!shared.recognized || (shared.v ?? 0) < v) {
      slot.check();
      const meta = page ?? (await load());
      if (!meta.title?.trim() || !meta.duration || meta.cid !== cid) throw new Error("INVALID_METADATA");
      slot.check();
      if (matcher.looksLikeTianci(meta.title)) {
        const ticket = slot.ticket(track);
        const job = await screen.submit({ mid, bvid, cid, v, subtitle: [], ticket });
        if (job.id) {
          await ticket.done;
          const view = screen.get(job.id);
          if (view.error) throw new Error(view.error.code);
        }
      } else {
        slot.search(track, v);
        const { hit, exhausted } = await matcher.search(meta.title, meta.duration, slot.signal);
        slot.signal.throwIfAborted();
        if (hit) {
          const lines = parseLyrics(hit.lyrics);
          // 与前台一致：三行歌词但首行为零秒时，不降低共享收录标准，单独交给对齐质量检查。
          if (lines.filter(line => line.t > 0).length < 3) shortLyrics = hit.lyrics;
          else
            await recognized.put({
              bvid,
              cid,
              v,
              by: mid,
              lyrics: hit.lyrics,
              tLyrics: hit.tLyrics,
              from: hit.from,
              wordTimings: hit.nativeTiming?.lines,
            });
        } else if (exhausted) await recognized.put({ bvid, cid, v, by: mid, missing: true });
        else throw new Error("INCOMPLETE_SEARCH");
      }
      shared = await recognized.get(bvid, cid);
      if (shared.missingUntil && (shared.v ?? 0) >= v) return { reason: "missing", until: shared.missingUntil };
    }
    if (this.active) this.active.aligning = true;
    const input = ((shared.v ?? 0) >= v ? shared.recognized?.lyrics : undefined) ?? shortLyrics;
    if (!input) throw new Error("NO_CURRENT_INPUT");
    const lines = parseLyrics(input);
    const hash = lyricsHash(lines);
    const latest = await submissions.getPublished(bvid, cid);
    if (latest && latest.lyricsHash !== published?.lyricsHash) return { reason: "new-publication" };
    const ticket = slot.ticket(track);
    const job = await queue.submit({ mid, bvid, cid, origin: "auto", lyricsHash: hash, lines, ticket });
    if (job.id) await ticket.done;
    const result = job.id ? queue.get(job.id) : job;
    if (result.error) throw new Error(result.error.code);
    if (result.state !== "done" || !result.alignment || result.draft) throw new Error("ALIGN_INCOMPLETE");
    return { reason: "aligned" };
  }
}
