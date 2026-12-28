import type { IncomingMessage, ServerResponse } from "node:http";

import type { PlaybackMemoryDatabase } from "./playback-memory-db.js";

import { createAcmeChallengeProxyHandler, type AcmeChallengeProxyHandler } from "./acme-challenge-proxy.js";
import { createBiuAlignProxyHandler, type BiuAlignProxyHandler } from "./align-proxy.js";
import { defaultWebSessionStore, createWebAuthHandler, type WebAuthHandler } from "./auth/handler.js";
import { createClientLogHandler, type ClientLogHandler } from "./client-log.js";
import { createListenerHandler } from "./listeners.js";
import { createWebLyricsProxyHandler, type WebLyricsProxyHandler } from "./lyrics-proxy.js";
import { sendProxyJson, type ProxyNext } from "./proxy-common.js";
import { createBilibiliProxyHandler, type BilibiliProxyHandler } from "./proxy.js";
import { createBiuSyncProxyHandler, type BiuSyncProxyHandler } from "./sync-proxy.js";

export const WEB_HEALTH_PATH = "/__biu_health";

export interface WebApplicationHandlerOptions {
  acmeChallengeHandler?: AcmeChallengeProxyHandler;
  alignProxyHandler?: BiuAlignProxyHandler;
  authHandler?: WebAuthHandler;
  clientIpHeader?: string;
  clientLogHandler?: ClientLogHandler;
  /** 网页端日志落盘目录；未配置则不接收回传日志 */
  clientLogDir?: string;
  clientLogMaxTotalBytes?: number;
  clientLogRetentionDays?: number;
  lyricsProxyHandler?: WebLyricsProxyHandler;
  playbackMemory?: PlaybackMemoryDatabase;
  proxyHandler?: BilibiliProxyHandler;
  publicOrigin?: string;
  syncProxyHandler?: BiuSyncProxyHandler;
}

export type WebApplicationHandler = (
  request: IncomingMessage,
  response: ServerResponse,
  next?: ProxyNext,
) => Promise<boolean>;

export function createWebApplicationHandler(options: WebApplicationHandlerOptions = {}): WebApplicationHandler {
  const publicOrigin = options.publicOrigin ?? process.env.BIU_WEB_PUBLIC_ORIGIN;
  const listeners = createListenerHandler(defaultWebSessionStore, publicOrigin);
  const acmeChallengeHandler = options.acmeChallengeHandler ?? createAcmeChallengeProxyHandler();
  const authHandler =
    options.authHandler ?? createWebAuthHandler({ clientIpHeader: options.clientIpHeader, publicOrigin });
  const proxyHandler =
    options.proxyHandler ?? createBilibiliProxyHandler({ publicOrigin, playbackMemory: options.playbackMemory });
  const clientLogHandler =
    options.clientLogHandler ??
    (options.clientLogDir
      ? createClientLogHandler({
          clientIpHeader: options.clientIpHeader,
          dir: options.clientLogDir,
          maxTotalBytes: options.clientLogMaxTotalBytes,
          publicOrigin,
          retentionDays: options.clientLogRetentionDays,
        })
      : undefined);
  const lyricsProxyHandler = options.lyricsProxyHandler ?? createWebLyricsProxyHandler();
  const syncProxyHandler = options.syncProxyHandler ?? createBiuSyncProxyHandler({ publicOrigin });
  const alignProxyHandler = options.alignProxyHandler ?? createBiuAlignProxyHandler({ publicOrigin });

  return async (request, response, next) => {
    response.setHeader("Referrer-Policy", "no-referrer");

    const url = new URL(request.url ?? "/", "http://biu.local");
    if (url.pathname === "/__biu_listeners") {
      listeners(request, response);
      return true;
    }
    if (url.pathname === WEB_HEALTH_PATH) {
      if (request.method !== "GET" && request.method !== "HEAD") {
        response.setHeader("Allow", "GET, HEAD");
        sendProxyJson(response, 405, { code: -405, message: "health check method is not allowed" });
        return true;
      }
      sendProxyJson(response, 200, { code: 0, status: "ok" });
      return true;
    }

    if (await acmeChallengeHandler(request, response)) return true;
    if (clientLogHandler && (await clientLogHandler(request, response))) return true;
    if (await lyricsProxyHandler(request, response)) return true;
    if (await authHandler(request, response)) return true;
    if (await syncProxyHandler(request, response)) return true;
    if (await alignProxyHandler(request, response)) return true;
    if (await proxyHandler(request, response)) return true;

    next?.();
    return false;
  };
}
