export { playbackMemoryKey } from "@shared/playback-memory-key";

const HOST_MEMORY_SLOTS = 128;
const HOST_MEMORY_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

interface LastPlaybackHost {
  host: string;
  playedAt: number;
}

export type PlaybackHosts = Record<string, LastPlaybackHost>;

export function rememberedPlaybackUrl(
  hosts: PlaybackHosts,
  key: string,
  candidates: readonly string[],
  sourceId: (url: string) => string | undefined,
) {
  const remembered = hosts[key];
  if (!remembered || Date.now() - remembered.playedAt >= HOST_MEMORY_LIFETIME_MS) return undefined;
  return candidates.find(url => sourceId(url) === remembered.host);
}

export function rememberPlaybackHost(hosts: PlaybackHosts, key: string, host: string, playedAt = Date.now()) {
  if ((hosts[key]?.playedAt ?? 0) > playedAt) return hosts;
  const recent = Object.entries(hosts)
    .filter(([other, entry]) => other !== key && playedAt - entry.playedAt < HOST_MEMORY_LIFETIME_MS)
    .slice(-(HOST_MEMORY_SLOTS - 1));
  return Object.fromEntries([...recent, [key, { host, playedAt }]]);
}

export function forgetPlaybackHost(hosts: PlaybackHosts, key: string, host: string) {
  if (!hosts[key] || hosts[key].host !== host) return hosts;
  return Object.fromEntries(Object.entries(hosts).filter(([other]) => other !== key));
}
