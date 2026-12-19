import { isAppleMobileWebKit, isWeb } from "@/platform/detect";
import { WEB_PLAYBACK_CLIENT_HEADER, type WebPlaybackClient } from "@shared/web-playback-memory";

export function webPlaybackClient(): WebPlaybackClient {
  const userAgent = typeof navigator === "undefined" ? "" : navigator.userAgent;
  return isAppleMobileWebKit() || /Android|Mobile/i.test(userAgent) ? "mobile" : "desktop";
}

export function webPlaybackClientHeaders() {
  return isWeb ? { [WEB_PLAYBACK_CLIENT_HEADER]: webPlaybackClient() } : undefined;
}
