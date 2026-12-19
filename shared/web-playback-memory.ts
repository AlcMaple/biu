export const WEB_PLAYBACK_MEMORY_PATH = "/__biu_proxy/bilibili/playback-memory";
export const WEB_PLAYBACK_CLIENT_HEADER = "X-Biu-Playback-Client";

export type WebPlaybackClient = "desktop" | "mobile";

export type WebPlaybackUpdate =
  | { action: "played" | "forget"; key: string; host: string }
  | { action: "import"; records: { key: string; host: string }[] };

export function isWebPlaybackClient(value: unknown): value is WebPlaybackClient {
  return value === "desktop" || value === "mobile";
}
