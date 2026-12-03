import type { PlayData } from "@/store/play-list";

import { isAllowedBilibiliMediaUrl, PLAYBACK_SOURCE_PROBE_MIN_INTERVAL_MS } from "@shared/bilibili-media-source";

const HOST_MEMORY_SLOTS = 128;
const HOST_MEMORY_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const DURATION_SAMPLE_LIMIT = 8;
const DURATION_SAMPLE_LIFETIME_MS = 24 * 60 * 60 * 1000;
const PREFETCH_MARGIN_SECONDS = 3;
const MAX_PREFETCH_LEAD_SECONDS = 60;
export const DEFAULT_PREFETCH_LEAD_SECONDS = 25;

type TrackIdentity = Pick<PlayData, "type" | "bvid" | "cid" | "sid" | "source">;
type AudioRepresentation = Pick<PlayData, "audioCodecs" | "audioBandwidth" | "isLossless" | "isDolby">;

interface LastPlaybackHost {
  host: string;
  playedAt: number;
}

export type DesktopPlaybackHosts = Record<string, LastPlaybackHost>;

export interface DesktopPreparationSample {
  elapsedMs: number;
  measuredAt: number;
}

export function desktopPlaybackKey(track: TrackIdentity, representation: AudioRepresentation, mid: number) {
  if (track.source === "local") return undefined;
  const identity =
    track.type === "mv" ? track.bvid && track.cid && [track.bvid, String(track.cid)] : track.sid && [track.sid];
  if (!identity) return undefined;
  return JSON.stringify([
    mid,
    track.type,
    ...identity,
    representation.audioCodecs ?? "",
    representation.audioBandwidth ?? 0,
    Boolean(representation.isLossless),
    Boolean(representation.isDolby),
  ]);
}

function playbackHost(url: string) {
  return isAllowedBilibiliMediaUrl(url) ? new URL(url).hostname : undefined;
}

export function rememberedDesktopUrl(hosts: DesktopPlaybackHosts, key: string, candidates: string[]) {
  const remembered = hosts[key];
  if (!remembered || Date.now() - remembered.playedAt >= HOST_MEMORY_LIFETIME_MS) return undefined;
  return candidates.find(url => playbackHost(url) === remembered.host);
}

export function rememberDesktopHost(hosts: DesktopPlaybackHosts, key: string, url: string) {
  const host = playbackHost(url);
  if (!host) return hosts;
  const playedAt = Date.now();
  const recent = Object.entries(hosts)
    .filter(([other, entry]) => other !== key && playedAt - entry.playedAt < HOST_MEMORY_LIFETIME_MS)
    .slice(-(HOST_MEMORY_SLOTS - 1));
  return Object.fromEntries([...recent, [key, { host, playedAt }]]);
}

export function forgetDesktopHost(hosts: DesktopPlaybackHosts, key: string, url: string) {
  if (!hosts[key] || hosts[key].host !== playbackHost(url)) return hosts;
  return Object.fromEntries(Object.entries(hosts).filter(([other]) => other !== key));
}

export function rememberDesktopPreparation(samples: DesktopPreparationSample[], elapsedMs: number) {
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return samples;
  const measuredAt = Date.now();
  const recent = samples
    .filter(sample => measuredAt - sample.measuredAt < DURATION_SAMPLE_LIFETIME_MS)
    .slice(-(DURATION_SAMPLE_LIMIT - 1));
  return [...recent, { elapsedMs, measuredAt }];
}

export function desktopPrefetchLeadSeconds(samples: DesktopPreparationSample[]) {
  const cutoff = Date.now() - DURATION_SAMPLE_LIFETIME_MS;
  const longest = samples.reduce(
    (max, sample) => (sample.measuredAt > cutoff ? Math.max(max, sample.elapsedMs) : max),
    0,
  );
  return Math.min(
    MAX_PREFETCH_LEAD_SECONDS,
    Math.max(DEFAULT_PREFETCH_LEAD_SECONDS, longest / 1000 + PREFETCH_MARGIN_SECONDS),
  );
}

const MAX_PROBE_INTERVAL_MS = 3000;

let nextProbeAt = 0;
let queuedProbe: Promise<PlaybackSourceProbe | undefined> = Promise.resolve(undefined);

export function scheduleDesktopPlaybackProbe(
  probe: () => Promise<PlaybackSourceProbe | undefined>,
  canProbe: () => boolean,
) {
  const result = queuedProbe.then(async () => {
    if (!canProbe()) return undefined;
    const waitMs = Math.ceil(nextProbeAt - performance.now());
    if (waitMs > 0) await new Promise<void>(resolve => setTimeout(resolve, waitMs));
    if (!canProbe()) return undefined;
    try {
      return await probe();
    } finally {
      const range = MAX_PROBE_INTERVAL_MS - PLAYBACK_SOURCE_PROBE_MIN_INTERVAL_MS + 1;
      const intervalMs = PLAYBACK_SOURCE_PROBE_MIN_INTERVAL_MS + Math.floor(Math.random() * range);
      nextProbeAt = performance.now() + intervalMs;
    }
  });
  queuedProbe = result.catch(() => undefined);
  return result;
}
