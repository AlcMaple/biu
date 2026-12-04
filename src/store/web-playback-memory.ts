import { isAppleMobileWebKit } from "@/common/utils/media-source";
import {
  forgetPlaybackHost,
  playbackMemoryKey,
  rememberedPlaybackUrl,
  rememberPlaybackHost,
} from "@/common/utils/playback-memory";
import { isPlaybackUrlExpiring } from "@/common/utils/playback-url";
import { readWebPlaybackHosts, updateWebPlaybackHosts, type WebPlaybackClient } from "@/platform/web";
import { getBilibiliMediaSourceId } from "@shared/bilibili-web-proxy";

import type { PlayData } from "./play-list";

import { getUserSessionSignal, useUser } from "./user";

export function webPlaybackClient(): WebPlaybackClient {
  const userAgent = typeof navigator === "undefined" ? "" : navigator.userAgent;
  return isAppleMobileWebKit() || /Android|Mobile/i.test(userAgent) ? "mobile" : "desktop";
}

export function webPlaybackAccount() {
  const mid = useUser.getState().user?.mid;
  if (!mid || !useUser.persist.hasHydrated()) return undefined;
  return { mid, client: webPlaybackClient(), session: getUserSessionSignal() };
}

export async function preferWebPlaybackSource<
  T extends Pick<
    PlayData,
    "audioUrl" | "audioUrlCandidates" | "audioCodecs" | "audioBandwidth" | "isLossless" | "isDolby"
  >,
>(source: T, track: Parameters<typeof playbackMemoryKey>[0], account = webPlaybackAccount()): Promise<T> {
  if (!source || !account || account.session.aborted) return source;
  const key = playbackMemoryKey(track, source, account.mid);
  if (!key) return source;
  const candidates = [...new Set([source.audioUrl, ...(source.audioUrlCandidates ?? [])])].filter(
    (url): url is string => Boolean(url && !isPlaybackUrlExpiring(url)),
  );
  if (candidates.length < 2 || !candidates.some(getBilibiliMediaSourceId)) return source;
  const hosts = await readWebPlaybackHosts(account.mid, account.client);
  if (!hosts || account.session.aborted) return source;
  const preferred = rememberedPlaybackUrl(hosts, key, candidates, getBilibiliMediaSourceId);
  return preferred && preferred !== source.audioUrl
    ? { ...source, audioUrl: preferred, audioUrlCandidates: candidates }
    : source;
}

export function rememberWebPlaybackHost(track: PlayData, host: string, session: AbortSignal) {
  const account = webPlaybackAccount();
  if (!account || account.session !== session) return false;
  const key = playbackMemoryKey(track, track, account.mid);
  if (!key) return false;
  const playedAt = Date.now();
  void updateWebPlaybackHosts(account.mid, account.client, hosts => rememberPlaybackHost(hosts, key, host, playedAt));
  return true;
}

export function forgetWebPlaybackHost(track: PlayData, url: string, session: AbortSignal) {
  const account = webPlaybackAccount();
  const host = getBilibiliMediaSourceId(url);
  if (!account || account.session !== session || !host) return;
  const key = playbackMemoryKey(track, track, account.mid);
  if (key) void updateWebPlaybackHosts(account.mid, account.client, hosts => forgetPlaybackHost(hosts, key, host));
}
