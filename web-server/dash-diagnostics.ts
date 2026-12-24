import { isAllowedBilibiliMediaUrl, normalizeBilibiliMediaSource } from "./routes.js";

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

const array = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

function tracks(payload: unknown) {
  const dash = record(record(record(payload)?.data)?.dash);
  return [
    ...array(dash?.audio).map(value => ({ kind: "standard", value })),
    { kind: "flac", value: record(dash?.flac)?.audio },
    ...array(record(dash?.dolby)?.audio).map(value => ({ kind: "dolby", value })),
  ].flatMap(({ kind, value }) => {
    const track = record(value);
    if (!track) return [];
    const urls = new Set(
      [track.baseUrl, track.base_url, ...array(track.backupUrl), ...array(track.backup_url)].filter(
        (url): url is string => typeof url === "string" && !!url,
      ),
    );
    return [{ kind, urls }];
  });
}

export function createDashReporter(warn: (detail: object) => void) {
  const recent = new Map<string, number>();
  return (target: URL, payload: unknown, body: Buffer, reserveCount = 0) => {
    if (target.pathname === "/audio/music-service-c/url") return;
    const rawCode = record(payload)?.code;
    const code = typeof rawCode === "number" ? rawCode : undefined;
    const after = tracks(payload);
    if (!reserveCount && !code && after.some(t => t.kind === "standard" && t.urls.size)) return;
    const bvid = target.searchParams.get("bvid") ?? "";
    const cid = target.searchParams.get("cid") ?? "";
    if (!/^BV[a-zA-Z0-9]{10}$/.test(bvid) || !/^\d{1,20}$/.test(cid)) return;
    // 重写会原地清空地址，只在异常时重读原响应，避免正常播放复制整份 DASH。
    const before = tracks(JSON.parse(body.toString("utf8")));
    const counts = { invalid: 0, rejected: 0, registration: 0 };
    for (const [i, track] of before.entries()) {
      if (!reserveCount && after[i]?.urls.size) continue;
      for (const url of track.urls) {
        const normalized = normalizeBilibiliMediaSource(url);
        if (!normalized) counts.invalid++;
        else if (!isAllowedBilibiliMediaUrl(normalized)) counts.rejected++;
        else counts.registration++;
      }
    }
    // 备用分支只在所有常规地址均被拒时启用，按有令牌的音轨计数，不重复计算字段别名。
    const reserveIssued = reserveCount ? after.filter(track => track.urls.size).length : 0;
    const stage = reserveCount
      ? reserveIssued
        ? "reserve-issued"
        : "reserve-failed"
      : code
        ? "business"
        : !before.length
          ? "no-tracks"
          : after.some(t => t.urls.size)
            ? "standard-empty"
            : "no-candidates";
    const key = [
      bvid,
      cid,
      stage,
      code,
      reserveCount,
      reserveIssued,
      counts.invalid,
      counts.rejected,
      counts.registration,
    ].join(":");
    const now = Date.now();
    if ((recent.get(key) ?? 0) > now) return;
    if (recent.size >= 256) recent.delete(recent.keys().next().value ?? "");
    recent.set(key, now + 60000);
    warn({
      stage,
      ...(reserveCount && { reserveCount, reserveIssued }),
      bvid,
      cid,
      code,
      ...counts,
      trackCount: before.length,
      tracks: before
        .slice(0, 12)
        .map(({ kind, urls }, i) => ({ kind, before: urls.size, after: after[i]?.urls.size ?? 0 })),
    });
  };
}
