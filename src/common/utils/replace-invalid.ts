import { isOfflineDemo } from "@/common/offline-demo";
import { lookupReplacements, verifyReplacement } from "@/service/lyrics-align";
import { type LocalFavItem, type ReplaceLog, useLocalFavItemsStore as store } from "@/store/local-fav-items";
import { usePlaylistSession } from "@/store/playlist-session";

import { identity, compatible, extractTitleCandidates } from "../../../biu-align-server/src/lib/song-identity";
import { tryBv2av } from "./bv";
import { stripHtml } from "./str";
import { parseDuration } from "./time";

export const getSongKeyword = (raw: string) => {
  const title = stripHtml(raw);
  return /[-－—–]/.test(title) && !title.includes("《")
    ? title
        .replace(/[-－—–]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
    : (extractTitleCandidates(title)[0] ?? title);
};
const key = (c: ReplacementCandidate) => c.bvid + ":" + (c.cid ?? "");
const logs = (id: number) => store.getState().replaceLogs[id] ?? [];
const items = (id: number) => store.getState().folderItems[id] ?? [];
const actual = (id: number, l: ReplaceLog) => {
  const x = l.current ?? l.original;
  return items(id).find(
    i =>
      String(i.rid) === String(x.rid) &&
      i.bvid === x.bvid &&
      (i.title === x.title || i.publicTitle === x.title) &&
      (!x.cid || x.cid === i.cid),
  );
};
const eligible = (i: LocalFavItem) => i.type === 2 && i.source !== "local" && !!i.bvid;
const save = (id: number, l: ReplaceLog) => store.getState().upsertReplaceLog(id, { ...l, time: Date.now() });
export function getOrCreateLog(id: number, item: LocalFavItem): ReplaceLog {
  return (
    logs(id).find(l => l.id === String(item.rid) || String(l.current?.rid) === String(item.rid)) ?? {
      id: String(item.rid),
      status: "pending",
      original: item,
      tried: [],
      time: Date.now(),
      mode: "manual",
    }
  );
}
const available = (id: number, l: ReplaceLog, c: ReplacementCandidate) =>
  c.bvid !== l.original.bvid &&
  !l.tried.includes(c.bvid) &&
  !l.tried.includes(key(c)) &&
  !items(id).some(i => i.bvid === c.bvid || String(i.rid) === String(c.cid ?? c.aid));
const rank = (id: number, l: ReplaceLog, pool: ReplacementCandidate[]) => {
  const o = l.original,
    d = parseDuration(o.duration);
  if (!d) return [];
  const info = identity(o.publicTitle ?? o.title, o.partTitle);
  return [...new Map(pool.map(c => [key(c), c])).values()]
    .filter(
      c =>
        c.cid &&
        c.lyricsHash &&
        c.duration > 0 &&
        Math.abs(c.duration - d) <= 15 &&
        available(id, l, c) &&
        compatible(info, identity(c.title, c.partTitle)),
    )
    .sort((a, b) => Math.abs(a.duration - d) - Math.abs(b.duration - d));
};
function propose(id: number, l: ReplaceLog, pool: ReplacementCandidate[], reason?: string) {
  const item = actual(id, l);
  if (!item) return;
  const [proposal, ...rest] = pool;
  save(id, {
    ...l,
    proposal,
    pool: rest,
    paused: false,
    expectedInvalid: !!item.invalid,
    reviewedRid: String(item.rid),
    status: reason ? "error" : proposal ? "pending" : l.current ? "replaced" : "pending",
    reason: reason ?? (proposal ? undefined : "没有更多可信的候选，可以自己搜索"),
  });
}
async function collect(id: number, targets: ReplaceLog[]) {
  if (!targets.length) return;
  const session = usePlaylistSession.getState();
  const cached = Object.values(store.getState().replaceLogs).flatMap(group =>
    group.flatMap(x => [...(x.pool ?? []), ...(x.proposal ? [x.proposal] : [])]),
  );
  const pending: ReplaceLog[] = [];
  for (const l of targets) {
    const hit = rank(id, l, cached);
    if (hit.length) propose(id, l, hit);
    else pending.push(l);
  }
  for (let n = 0; n < pending.length; n += 50) {
    const batch = pending.slice(n, n + 50);
    const before = batch.map(l => actual(id, l));
    const valid = (l: ReplaceLog, i: number) =>
      session === usePlaylistSession.getState() &&
      logs(id).includes(l) &&
      before[i] &&
      (before[i] === actual(id, l) ||
        (!!before[i]?.invalid && !!actual(id, l)?.invalid && before[i]?.fav_time === actual(id, l)?.fav_time));
    if (!session.mid || isOfflineDemo) {
      batch.forEach((l, i) => {
        if (valid(l, i)) propose(id, l, [], "请登录后重查");
      });
      continue;
    }
    try {
      const result = await lookupReplacements(
        batch.map(l => {
          const { original: o } = l;
          const title = o.publicTitle ?? o.title;
          if ([title, o.partTitle ?? ""].some(t => /(?:file:|https?:|[a-z]:[\\/]|^[/~])/i.test(t))) return [];
          return identity(title, o.partTitle).tokens;
        }),
      );
      if (!Array.isArray(result) || result.length !== batch.length) throw Error("推荐服务返回不完整");
      batch.forEach((l, i) => {
        if (valid(l, i)) propose(id, l, rank(id, l, result[i]));
      });
    } catch (e) {
      batch.forEach((l, i) => {
        if (valid(l, i)) propose(id, l, [], e instanceof Error ? e.message : "推荐查询失败");
      });
      if (session === usePlaylistSession.getState()) {
        for (const left of pending.slice(n + 50))
          if (logs(id).includes(left)) propose(id, left, [], "本批查询中断，请手动重试");
      }
      return;
    }
    if (session !== usePlaylistSession.getState()) return;
  }
}
export async function autoReplaceFolder(id: number) {
  if (!usePlaylistSession.getState().ready || isOfflineDemo) return;
  store.getState().pruneReplaceLogs(id);
  const targets: ReplaceLog[] = [];
  for (const item of items(id)) {
    if (!item.invalid || !eligible(item) || item.bvid?.startsWith("BVdebug")) continue;
    const l = getOrCreateLog(id, item);
    if (l.paused || actual(id, l) !== item) continue;
    if (l.proposal) {
      if (l.expectedInvalid === false) save(id, { ...l, expectedInvalid: true });
      continue;
    }
    if (l.reviewedRid === String(item.rid) && l.expectedInvalid !== false) continue;
    const next = { ...l, reviewedRid: String(item.rid), expectedInvalid: true };
    targets.push(next);
  }
  if (!targets.length) return;
  const ids = new Set(targets.map(l => l.id));
  store.setState(s => ({
    replaceLogs: { ...s.replaceLogs, [id]: [...targets, ...logs(id).filter(l => !ids.has(l.id))] },
  }));
  await collect(id, targets);
}
const skip = (l: ReplaceLog) => ({
  ...l,
  tried: l.proposal ? [...new Set([...l.tried, key(l.proposal)])] : l.tried,
  proposal: undefined,
});
export function pauseReplacement(id: number, l: ReplaceLog) {
  if (logs(id).includes(l))
    save(id, { ...skip(l), paused: true, status: l.current ? "replaced" : "pending", reason: "暂不替换" });
}
export async function findAnother(id: number, l: ReplaceLog) {
  if (!logs(id).includes(l) || !actual(id, l) || l.original.bvid?.startsWith("BVdebug")) return;
  const next = skip(l);
  const pool = rank(id, next, l.pool ?? []);
  if (l.proposal || pool.length) return propose(id, next, pool);
  await collect(id, [l]);
}
export function selectManual(id: number, target: LocalFavItem, c: ReplacementCandidate, expected?: ReplaceLog) {
  const l = getOrCreateLog(id, target);
  if (
    (expected && expected !== l) ||
    !eligible(target) ||
    !actual(id, l) ||
    (!l.current && !actual(id, l)?.invalid) ||
    !available(id, l, c) ||
    !c.duration ||
    !c.aid
  )
    return false;
  propose(id, l, [c, ...(l.pool ?? []).filter(x => x.bvid !== c.bvid)]);
  return true;
}

// 不让上一次弹窗的核验覆盖新候选；记录与收藏在同一次状态更新中提交。
const locks = new WeakSet<ReplaceLog>();
function commit(id: number, l: ReplaceLog, old: LocalFavItem, next: LocalFavItem, record: ReplaceLog) {
  let done = false;
  store.setState(s => {
    const folder = s.folderItems[id];
    if (
      !s.replaceLogs[id]?.includes(l) ||
      actual(id, l) !== old ||
      folder.some(i => i !== old && (String(i.rid) === String(next.rid) || i.bvid === next.bvid))
    )
      return s;
    done = true;
    return {
      folderItems: {
        ...s.folderItems,
        [id]: folder.map(i => (i === old ? { ...next, fav_time: i.fav_time, customArtist: i.customArtist } : i)),
      },
      replaceLogs: { ...s.replaceLogs, [id]: s.replaceLogs[id].map(x => (x === l ? record : x)) },
    };
  });
  return done;
}
export async function confirmReplacement(id: number, l: ReplaceLog, active = () => true) {
  const session = usePlaylistSession.getState(),
    old = actual(id, l),
    c = l.proposal;
  if (
    isOfflineDemo ||
    !session.ready ||
    !session.mid ||
    !old ||
    !c ||
    locks.has(l) ||
    !logs(id).includes(l) ||
    !active()
  )
    return false;
  if (!available(id, l, c) || !!old.invalid !== l.expectedInvalid || (!l.current && !old.invalid))
    throw Error("歌单已变化，请重新选择");
  locks.add(l);
  try {
    const v = await verifyReplacement(c);
    if (!active() || usePlaylistSession.getState() !== session || !logs(id).includes(l) || actual(id, l) !== old)
      return false;
    if (
      tryBv2av(c.bvid) !== v.aid ||
      !Number.isSafeInteger(v.aid) ||
      !v.aid ||
      v.aid <= 0 ||
      typeof v.cid !== "string" ||
      !Number(v.cid) ||
      !Number.isFinite(v.duration) ||
      v.duration <= 0 ||
      !v.title ||
      !/^\d{1,15}$/.test(v.cid) ||
      !v.page ||
      !Number.isSafeInteger(v.page) ||
      v.page < 1 ||
      v.bvid !== c.bvid ||
      v.title !== c.title ||
      v.duration !== c.duration ||
      v.lyricsHash !== c.lyricsHash ||
      v.approvedAt !== c.approvedAt ||
      (c.cid && v.cid !== c.cid) ||
      (c.aid && c.aid !== v.aid) ||
      (c.page && c.page !== v.page) ||
      (c.partTitle !== undefined && c.partTitle !== v.partTitle) ||
      (c.ownerName && v.ownerName !== c.ownerName)
    ) {
      save(id, { ...skip(l), status: "error", reason: "候选信息发生变化，请重新选择" });
      throw Error("候选信息发生变化，请重新选择");
    }
    const next: LocalFavItem = {
      rid: v.cid,
      type: 2,
      source: "online",
      title: (v.pageCount ?? 1) > 1 ? [v.title + " · P" + v.page, v.partTitle].filter(Boolean).join(" ") : v.title,
      bvid: v.bvid,
      ownerName: v.ownerName ?? c.ownerName,
      duration: v.duration,
      fav_time: old.fav_time,
      cid: v.cid,
      page: v.page,
      partTitle: v.partTitle,
    };
    if (
      !commit(id, l, old, next, {
        ...skip(l),
        current: next,
        expectedInvalid: false,
        status: "replaced",
        mode: "manual",
        time: Date.now(),
        reason: undefined,
        reviewedRid: undefined,
      })
    )
      throw Error("歌单已有该版本或内容已变更");
    return true;
  } catch (e) {
    if (
      active() &&
      session === usePlaylistSession.getState() &&
      logs(id).includes(l) &&
      actual(id, l) === old &&
      e instanceof Error
    ) {
      const code = "code" in e ? e.code : undefined;
      const stale = [
        "VIDEO_DELETED",
        "VIDEO_NOT_FOUND",
        "ALIGNMENT_WITHDRAWN",
        "SEARCH_EXPIRED",
        "PART_REQUIRED",
      ].includes(String(code));
      save(id, { ...(stale ? { ...l, proposal: undefined } : l), reason: e.message, status: "error" });
    }
    throw e;
  } finally {
    locks.delete(l);
  }
}
export function undoReplacement(id: number, l: ReplaceLog) {
  const old = actual(id, l);
  return (
    !!old &&
    !!l.current &&
    commit(id, l, old, l.original, {
      ...l,
      current: undefined,
      proposal: undefined,
      paused: true,
      status: "pending",
      reason: "已撤销",
      time: Date.now(),
    })
  );
}
export function removeInvalidItem(id: number, l: ReplaceLog) {
  const old = actual(id, l);
  if (!old?.invalid || !logs(id).includes(l)) return;
  store.getState().removeItem(id, old.rid);
}
export function seedDebugInvalidLogs(id: number, source: LocalFavItem) {
  if (!import.meta.env.DEV) return;
  const item = {
    ...source,
    rid: Date.now(),
    bvid: "BVdebug" + Date.now(),
    cid: undefined,
    title: "周杰伦《晴天》",
    invalid: true,
  };
  store.getState().addItem(id, item);
  save(id, { ...getOrCreateLog(id, item), paused: true, reason: "演示 · 暂不替换" });
}
