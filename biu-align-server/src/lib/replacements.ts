import { readdir } from "node:fs/promises";
import path from "node:path";

import type { AlignmentCache } from "./alignment-cache.js";
import type { SubmissionStore } from "./submissions.js";

import { singlePublicRequest, type ViewData as View } from "./bilibili.js";
import { AlignError } from "./errors.js";
import { readJson, writeJsonAtomic } from "./json-file.js";
import { cacheKey } from "./queue.js";
import { ALIGNER_VERSION } from "./result.js";
import { identity } from "./song-identity.js";

type Resource = {
  bvid: string;
  cid: string;
  title: string;
  partTitle: string;
  duration: number;
  lyricsHash: string;
  source: string;
  approvedAt: number;
};
type Search = {
  result: { bvid: string; aid: number; title: string; duration: string; author: string }[];
  numPages: number;
};
const bv = /^BV[a-zA-Z0-9]{10}$/;
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const valid = (v: View, bvid: string) =>
  v?.bvid === bvid &&
  positive(v.aid) &&
  typeof v.title === "string" &&
  v.title &&
  Array.isArray(v.pages) &&
  positive(v.videos) &&
  v.videos === v.pages.length &&
  new Set(v.pages.map(p => p.cid)).size === v.videos &&
  v.pages.every((p, i) => positive(p.cid) && p.page === i + 1 && typeof p.part === "string" && positive(p.duration));
// 只缓存成功结果五分钟；权限错误、限流等不能当作全局下架。
class Recent<T> {
  private entries = new Map<string, { expires: number; value: T }>();
  private pending = new Map<string, Promise<T>>();
  peek(k: string) {
    const e = this.entries.get(k);
    if (e && e.expires > Date.now()) return e.value;
    this.entries.delete(k);
  }
  put(k: string, value: T) {
    this.entries.set(k, { value, expires: Date.now() + 300000 });
    if (this.entries.size > 256) this.entries.delete(this.entries.keys().next().value!);
  }
  async get(k: string, load: () => Promise<T>) {
    const hit = this.peek(k) ?? this.pending.get(k);
    if (hit) return hit;
    const job = load()
      .then(v => {
        this.put(k, v);
        return v;
      })
      .finally(() => this.pending.delete(k));
    this.pending.set(k, job);
    return job;
  }
}
export class Replacements {
  private resources = new Map<string, Resource>();
  private index = new Map<string, Set<string>>();
  protected clearEvidence() {
    this.views = new Recent<View>();
    this.searches = new Recent<Search>();
  }
  private views = new Recent<View>();
  private searches = new Recent<Search>();
  private allowed = new Recent<number>();
  private blocked = new Map<string, number>();
  private ready: Promise<void>;
  private chain: Promise<unknown> = Promise.resolve();
  private file: string;
  constructor(
    private store: SubmissionStore,
    private cache: AlignmentCache,
    private request = singlePublicRequest,
  ) {
    this.file = path.join(store.dataDir, "replacement-blocks.json");
    store.onPublication = (b, c) => this.refresh(b, c);
    this.ready = this.rebuild().catch(e => {
      console.error("推荐索引重建失败", e);
      this.failed = true;
    });
  }
  private failed = false;
  remember(v: View) {
    if (v && valid(v, v.bvid)) this.views.put(v.bvid, this.project(v));
  }
  private project(v: View): View {
    const { bvid, aid, title, videos } = v;
    return {
      bvid,
      aid,
      title,
      videos,
      owner: v.owner ? { name: v.owner.name } : undefined,
      pages: v.pages.map(({ cid, page, part, duration }) => ({ cid, page, part, duration })),
    };
  }
  private async rebuild() {
    for (const [k, t] of (await readJson<[string, number][]>(this.file)) ?? [])
      if (t > Date.now()) this.blocked.set(k, t);
    const names = await readdir(path.join(this.store.dataDir, "approved")).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return [];
      throw e;
    });
    for (const name of names) {
      const m = /^(BV[a-zA-Z0-9]{10})_(\d{1,15})\.json$/.exec(name);
      if (m) await this.refresh(m[1], m[2]).catch(e => console.error("跳过无法读取的发布记录", e));
    }
  }
  // 重建与发布共用串行队列，每次重新读取指针，避免旧快照覆盖刚发布的版本。
  private refresh(b: string, c: string) {
    const job = this.chain.then(async () => {
      const k = b + ":" + c;
      const old = this.resources.get(k);
      if (old)
        for (const t of identity(old.title, old.partTitle).tokens) {
          const set = this.index.get(t);
          set?.delete(k);
          if (!set?.size) this.index.delete(t);
        }
      this.resources.delete(k);
      const r = await this.read(b, c);
      if (!r) return;
      this.resources.set(k, r);
      for (const t of identity(r.title, r.partTitle).tokens) {
        const set = this.index.get(t) ?? new Set<string>();
        set.add(k);
        this.index.set(t, set);
      }
    });
    this.chain = job.catch(() => undefined);
    return job;
  }
  private async read(bvid: string, cid: string) {
    if (!bv.test(bvid) || !/^\d{1,15}$/.test(cid)) return;
    const p = await this.store.getPublished(bvid, cid);
    if (
      !p ||
      p.bvid !== bvid ||
      p.cid !== cid ||
      !["auto", "admin", "upload"].includes(p.source ?? "upload") ||
      !/^[a-f0-9]{16}$/.test(p.lyricsHash)
    )
      return;
    const a = await this.cache.get(cacheKey(p));
    if (
      !a ||
      a.alignerVersion !== ALIGNER_VERSION ||
      a.bvid !== bvid ||
      a.cid !== cid ||
      a.lyricsHash !== p.lyricsHash ||
      !a.lines?.length ||
      !a.video?.title ||
      typeof a.video.part !== "string" ||
      !positive(a.video.durationSec)
    )
      return;
    const latest = await this.store.getPublished(bvid, cid);
    if (!latest || latest.approvedAt !== p.approvedAt || latest.lyricsHash !== p.lyricsHash) return;
    const { title, part, durationSec } = a.video;
    return {
      bvid,
      cid,
      title,
      partTitle: part,
      duration: durationSec,
      lyricsHash: p.lyricsHash,
      source: p.source ?? "upload",
      approvedAt: p.approvedAt,
    };
  }
  private isolated(b: string, c: string) {
    return [b, b + ":" + c].some(k => (this.blocked.get(k) ?? 0) > Date.now());
  }
  private async isolate(k: string) {
    this.blocked.set(k, Date.now() + 3600000);
    for (const [key, t] of this.blocked) if (t <= Date.now() || this.blocked.size > 2000) this.blocked.delete(key);
    const job = this.chain.then(() => writeJsonAtomic(this.file, [...this.blocked]));
    this.chain = job.catch(() => undefined);
    await job;
  }
  async lookup(groups: unknown) {
    if (
      !Array.isArray(groups) ||
      groups.length > 50 ||
      !groups.every(
        (g): g is string[] =>
          Array.isArray(g) && g.length <= 6 && g.every(t => typeof t === "string" && t.length <= 64),
      )
    )
      throw new AlignError("BAD_REQUEST");
    await this.ready;
    if (this.failed) throw new AlignError("INDEX_UNAVAILABLE");
    return Promise.all(
      groups.map(async (tokens: string[]) => {
        const hits = new Map<string, number>();
        for (const token of new Set(tokens)) {
          let count = 0;
          for (const key of this.index.get(token) ?? []) {
            if (++count > 128) break;
            hits.set(key, (hits.get(key) ?? 0) + 1);
          }
        }
        const out: (Resource & { aid?: number; page?: number; pageCount?: number; ownerName?: string })[] = [];
        for (const [key] of [...hits].sort((a, b) => b[1] - a[1]).slice(0, 20)) {
          const r = this.resources.get(key);
          if (!r || this.isolated(r.bvid, r.cid)) continue;
          const fresh = await this.read(r.bvid, r.cid);
          if (
            this.resources.get(key) !== r ||
            !fresh ||
            fresh.lyricsHash !== r.lyricsHash ||
            fresh.approvedAt !== r.approvedAt
          )
            continue;
          const v = this.views.peek(r.bvid),
            p = v?.pages.find(p => String(p.cid) === r.cid);
          if (v && (!p || p.duration !== r.duration || v.title !== r.title || p.part !== r.partTitle)) continue;
          out.push({ ...fresh, aid: v?.aid, page: p?.page, pageCount: v?.pages.length, ownerName: v?.owner?.name });
          if (out.length === 8) break;
        }
        return out;
      }),
    );
  }
  async search(mid: string, keyword: unknown, page: number) {
    if (typeof keyword !== "string" || !keyword.trim() || keyword.length > 80 || !positive(page) || page > 50)
      throw new AlignError("BAD_REQUEST");
    const result = await this.searches.get(JSON.stringify([mid, keyword, page]), async () => {
      const data = await this.request<Search>(
        "/x/web-interface/search/type?" + new URLSearchParams({ search_type: "video", keyword, page: String(page) }),
      );
      if (!Array.isArray(data?.result)) throw new AlignError("CHECK_UNKNOWN");
      return {
        numPages: data.numPages,
        result: data.result
          .slice(0, 20)
          .filter(
            i => bv.test(i.bvid) && positive(i.aid) && typeof i.title === "string" && typeof i.duration === "string",
          )
          .map(({ aid, bvid, title, duration, author }) => ({ aid, bvid, title, duration, author })),
      };
    });
    return {
      numPages: result.numPages,
      list: result.result.map(({ aid, bvid, title, duration, author }) => {
        this.allowed.put(mid + ":" + bvid, aid);
        return { aid, bvid, title, duration, author };
      }),
    };
  }
  private async loadView(bvid: string, check: () => Promise<void>) {
    await check();
    if (this.isolated(bvid, "")) throw new AlignError("VIDEO_NOT_FOUND");
    const v = await this.views.get(bvid, async () => {
      const data = await this.request<View>("/x/web-interface/view?bvid=" + bvid, async () => {
        await check();
        return this.views.peek(bvid);
      }).catch(async e => {
        if (e instanceof AlignError && e.code === "VIDEO_DELETED") await this.isolate(bvid);
        throw e;
      });
      if (!valid(data, bvid)) throw new AlignError("CHECK_UNKNOWN");
      return this.project(data);
    });
    await check();
    return v;
  }
  private checkSearch(mid: string, bvid: string, aid?: number) {
    if (!aid || this.allowed.peek(mid + ":" + bvid) !== aid) throw new AlignError("SEARCH_EXPIRED");
  }
  private part(v: View, p: View["pages"][number]) {
    return {
      aid: v.aid,
      bvid: v.bvid,
      title: v.title,
      duration: p.duration,
      cid: String(p.cid),
      page: p.page,
      partTitle: p.part,
      ownerName: v.owner?.name,
      pageCount: v.pages.length,
    };
  }
  async parts(
    mid: string,
    input: { bvid: string; aid?: number; cid?: string; lyricsHash?: string; approvedAt?: number },
  ) {
    const { bvid } = input;
    let { aid } = input;
    if (typeof bvid !== "string" || !bv.test(bvid)) throw new AlignError("BAD_REQUEST");
    await this.ready;
    // 用户主动选集时才核验已发布的推荐，不能让任意 BV 变成查询入口。
    if (input.cid !== undefined) {
      const recommended = await this.verify(mid, input);
      aid = recommended.aid;
      this.allowed.put(mid + ":" + bvid, aid);
    }
    const v = await this.loadView(bvid, async () => this.checkSearch(mid, bvid, aid));
    if (v.aid !== aid) throw new AlignError("CHECK_UNKNOWN");
    return v.pages.map(p => this.part(v, p));
  }
  async verify(
    mid: string,
    input: { bvid: string; cid?: string; manualCid?: string; lyricsHash?: string; approvedAt?: number; aid?: number },
  ) {
    const { bvid, cid, manualCid, lyricsHash, approvedAt, aid } = input;
    if (
      manualCid !== undefined &&
      (cid !== undefined ||
        lyricsHash !== undefined ||
        approvedAt !== undefined ||
        typeof manualCid !== "string" ||
        !/^[1-9]\d{0,14}$/.test(manualCid))
    )
      throw new AlignError("BAD_REQUEST");
    if (typeof bvid !== "string" || !bv.test(bvid)) throw new AlignError("BAD_REQUEST");
    await this.ready;
    const check = async () => {
      if (cid === undefined) {
        this.checkSearch(mid, bvid, aid);
        return;
      }
      if (typeof cid !== "string" || !lyricsHash || !this.resources.has(bvid + ":" + cid))
        throw new AlignError("ALIGNMENT_WITHDRAWN");
      const r = await this.read(bvid, cid);
      if (!r || r.lyricsHash !== lyricsHash || r.approvedAt !== approvedAt) throw new AlignError("ALIGNMENT_WITHDRAWN");
    };
    const selected = cid ?? manualCid;
    if (this.isolated(bvid, selected ?? "")) throw new AlignError("VIDEO_NOT_FOUND");
    const v = await this.loadView(bvid, check);
    if (this.isolated(bvid, selected ?? "")) throw new AlignError("VIDEO_NOT_FOUND");
    if (aid !== undefined && v.aid !== aid) throw new AlignError("CHECK_UNKNOWN");
    const p = selected ? v.pages.find(x => String(x.cid) === selected) : v.pages.length === 1 ? v.pages[0] : undefined;
    if (!p) {
      if (cid) await this.isolate(bvid + ":" + cid);
      throw new AlignError(selected ? "VIDEO_NOT_FOUND" : "PART_REQUIRED");
    }
    return { ...this.part(v, p), lyricsHash, approvedAt };
  }
}
