import { AUTO_MATCH_VERSION, matchWithSources, type MatchSources } from "../src/components/lyrics/auto-match-core";
import { matchLyricsRoute, readResponseBody, upstreamHeaders } from "../web-server/lyrics-proxy";
import { createProviderClient } from "./lyrics-provider-guard";
import { WEB_LYRICS_PROXY_PATHS as paths } from "./web-lyrics-proxy";

export { looksLikeTianci } from "./tianci";
export const version = AUTO_MATCH_VERSION;
const client = createProviderClient();

export async function search(title: string, duration: number, signal: AbortSignal) {
  const request = async <T>(path: string, params: object): Promise<T> => {
    const url = new URL(path, "http://biu.local");
    for (const [name, value] of Object.entries(params))
      if (value !== undefined && value !== "") url.searchParams.set(name, String(value));
    const route = matchLyricsRoute(url);
    if (!route) throw new Error("UNKNOWN_CHANNEL");
    const send = async (target: string | URL, options: RequestInit) => {
      signal.throwIfAborted();
      const response = await fetch(target, {
        ...options,
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      });
      if (response.status === 412 || response.status === 429 || response.status >= 500) {
        await response.body?.cancel();
        throw new Error("UPSTREAM_STOP");
      }
      return response;
    };
    if ("provider" in route) {
      let limited = false;
      const result = await route.provider(client, async req => {
        try {
          const response = await send(req.url, { method: req.method, headers: req.headers, body: req.body });
          return { status: response.status, text: await readResponseBody(response, 2 * 1024 * 1024) };
        } catch (err) {
          if (err instanceof Error && err.message === "UPSTREAM_STOP") limited = true;
          throw err;
        }
      });
      if (limited) throw new Error("UPSTREAM_STOP");
      return result as T;
    }
    const res = await send(route.target, { headers: upstreamHeaders(route.target) });
    if (!res.ok) throw new Error("CHANNEL_FAILED");
    return JSON.parse(await readResponseBody(res, 2 * 1024 * 1024)) as T;
  };
  const sources: MatchSources = {
    searchNeteaseSongs: p => request(paths.neteaseSearch, p),
    getNeteaseLyrics: p => request(paths.neteaseLyrics, p),
    searchLrclibLyrics: p => request(paths.lrclibSearch, p),
    searchProviderLyrics: p => request(paths.providerSearch, p),
    getProviderLyrics: p => request(paths.providerGet, p),
  };
  const outcome = { exhausted: false };
  const hit = await matchWithSources(sources, title, duration, () => signal.aborted, outcome, {
    signal,
    check: async () => signal.throwIfAborted(),
  });
  return { hit, exhausted: outcome.exhausted };
}
