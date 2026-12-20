import { isOfflineDemo } from "@/common/offline-demo";
import { playbackMemoryKey } from "@/common/utils/playback-memory";
import { webPlaybackClient } from "@/common/utils/web-playback-client";
import { isWeb } from "@/platform/detect";
import { markWebPlaybackHostsImported, readLegacyWebPlaybackHosts } from "@/platform/web";
import { getBilibiliMediaSourceId } from "@shared/bilibili-web-proxy";
import { WEB_PLAYBACK_MEMORY_PATH, type WebPlaybackUpdate } from "@shared/web-playback-memory";

import type { PlayData } from "./play-list";

import { getUserSessionSignal, useUser } from "./user";

function webPlaybackAccount() {
  const mid = useUser.getState().user?.mid;
  if (!isWeb || isOfflineDemo || !mid || !useUser.persist.hasHydrated()) return undefined;
  return { mid, client: webPlaybackClient(), session: getUserSessionSignal() };
}

type PlaybackAccount = NonNullable<ReturnType<typeof webPlaybackAccount>>;

async function sendPlaybackUpdate(account: PlaybackAccount, update: WebPlaybackUpdate) {
  if (account.session.aborted) return false;
  try {
    const response = await fetch(WEB_PLAYBACK_MEMORY_PATH, {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mid: String(account.mid), client: account.client, update }),
      signal: account.session,
    });
    if (response.status !== 200) {
      console.warn("[playback-memory] 线路记忆写入失败", { status: response.status });
      return false;
    }
    const result: unknown = await response.json();
    return typeof result === "object" && result !== null && "code" in result && result.code === 0;
  } catch (error) {
    if (!account.session.aborted) console.warn("[playback-memory] 无法写入线路记忆", error);
    return false;
  }
}

const attemptedImports = new WeakSet<AbortSignal>();

async function importLegacyPlaybackMemory() {
  const account = webPlaybackAccount();
  if (!account || attemptedImports.has(account.session)) return;
  attemptedImports.add(account.session);
  const hosts = await readLegacyWebPlaybackHosts(account.mid, account.client);
  if (!hosts || account.session.aborted) return;
  const records = Object.entries(hosts).flatMap(([key, entry]) =>
    typeof entry?.host === "string" ? [{ key, host: entry.host }] : [],
  );
  if (records.length && (await sendPlaybackUpdate(account, { action: "import", records }))) {
    await markWebPlaybackHostsImported(account.mid, account.client);
  }
}

let watchingForLegacyPlaybackMemory = false;

export function initWebPlaybackMemoryMigration() {
  if (!isWeb || isOfflineDemo || watchingForLegacyPlaybackMemory) return;
  watchingForLegacyPlaybackMemory = true;
  useUser.persist.onFinishHydration(() => void importLegacyPlaybackMemory());
  useUser.subscribe(() => void importLegacyPlaybackMemory());
  void importLegacyPlaybackMemory();
}

function updateWebPlaybackHost(track: PlayData, host: string, session: AbortSignal, action: "played" | "forget") {
  const account = webPlaybackAccount();
  if (!account || account.session !== session) return false;
  const key = playbackMemoryKey(track, track, account.mid);
  if (!key) return false;
  void sendPlaybackUpdate(account, { action, key, host });
  return true;
}

export function rememberWebPlaybackHost(track: PlayData, host: string, session: AbortSignal) {
  return updateWebPlaybackHost(track, host, session, "played");
}

export function forgetWebPlaybackHost(track: PlayData, url: string, session: AbortSignal) {
  const host = getBilibiliMediaSourceId(url);
  if (host) updateWebPlaybackHost(track, host, session, "forget");
}
