import { isAllowedBilibiliMediaUrl } from "@shared/bilibili-media-source";

const DURATION_SAMPLE_LIMIT = 8;
const DURATION_SAMPLE_LIFETIME_MS = 24 * 60 * 60 * 1000;
const PREFETCH_MARGIN_SECONDS = 3;
const MAX_PREFETCH_LEAD_SECONDS = 60;
export const DEFAULT_PREFETCH_LEAD_SECONDS = 25;

export interface DesktopPreparationSample {
  elapsedMs: number;
  measuredAt: number;
}

export function desktopPlaybackHost(url: string) {
  return isAllowedBilibiliMediaUrl(url) ? new URL(url).hostname : undefined;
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
