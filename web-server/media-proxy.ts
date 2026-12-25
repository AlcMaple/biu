import type { IncomingMessage, ServerResponse } from "node:http";

import type { ApiResponseTransformer } from "./api-proxy.js";
import type { PlaybackMemoryDatabase } from "./playback-memory-db.js";

import {
  BILIBILI_MEDIA_PROXY_PREFIX,
  BILIBILI_MEDIA_SOURCE_REJECTED_HEADER,
  BILIBILI_MEDIA_TOKEN_MISS_HEADER,
} from "../shared/bilibili-web-proxy.js";
import { createDashReporter } from "./dash-diagnostics.js";
import { lastResortTracks, lookupDashNode } from "./dash-last-resort.js";
import { resolveMediaRate } from "./media-pacer.js";
import { isBilibiliMediaResponse, rewriteBilibiliMediaPayload } from "./media-response.js";
import { MediaSessionStore } from "./media-session-store.js";
import { MediaTokenStore } from "./media-token-store.js";
import { measureTransfer } from "./media-transfer.js";
import { preferRememberedMedia } from "./playback-memory.js";
import {
  ProxyRequestError,
  RejectedMediaRedirect,
  createUpstreamRequestHeaders,
  requestAndRelayStream,
  sendProxyJson,
  type ProxyLogger,
  type ProxyNext,
  type UpstreamMapper,
  type UpstreamRequestInput,
} from "./proxy-common.js";
import { isAllowedBilibiliMediaUrl, matchBilibiliMediaProxyToken } from "./routes.js";

const MEDIA_METHODS = new Set(["GET", "HEAD"]);
const MAX_MEDIA_JSON_BYTES = 4 * 1024 * 1024;
const MAX_MEDIA_REDIRECTS = 3;
// 3 Mbps 部署机的约 40%；单条流再快也只是让浏览器多囤缓冲，换来的是接口被挤超时
const DEFAULT_MAX_MEDIA_RATE_BYTES = 160 * 1024;

// 生产 UPOS 的 302 只换主机。边缘节点不可直接签发 token，也不能作为下一次跳转的起点。
const dashEdges = new Map([
  ["upos-sz-mirrorhw.bilivideo.com", "zz12.yirujs.com"],
  ["upos-sz-mirrorhwo1.bilivideo.com", "zz13.yirujs.com"],
  ["upos-sz-estghw.bilivideo.com", "zz10.yirujs.com"],
]);

export function isPairedDashRedirect(source: URL, target: URL) {
  return (
    isAllowedBilibiliMediaUrl(source) &&
    source.pathname.startsWith("/upgcxcode/") &&
    source.pathname.endsWith(".m4s") &&
    target.protocol === "https:" &&
    !target.username &&
    !target.password &&
    !target.port &&
    !target.hash &&
    dashEdges.get(source.hostname) === target.hostname &&
    target.pathname === source.pathname &&
    target.search === source.search
  );
}

function sendRejectedSource(response: ServerResponse) {
  response.setHeader(BILIBILI_MEDIA_SOURCE_REJECTED_HEADER, "1");
  sendProxyJson(response, 422, { code: -422, message: "Media source redirect rejected" });
}

export interface MediaProxyRuntime {
  mediaSessions: MediaSessionStore;
  mediaTokens: MediaTokenStore;
  playbackMemory?: PlaybackMemoryDatabase;
}

export interface BilibiliMediaProxyHandlerOptions extends MediaProxyRuntime {
  logger?: ProxyLogger;
  /** 单条媒体流的速率上限（字节/秒）；0 关闭限速 */
  maxMediaRateBytes?: number;
  mapUpstreamForTest?: UpstreamMapper;
  resolveAuthSessionId: (
    request: IncomingMessage,
    response: ServerResponse,
  ) => string | undefined | Promise<string | undefined>;
}

export type BilibiliMediaProxyHandler = (
  request: IncomingMessage,
  response: ServerResponse,
  next?: ProxyNext,
) => Promise<boolean>;

export function createMediaApiResponseTransformer(
  runtime: MediaProxyRuntime,
  logger: ProxyLogger = console,
): ApiResponseTransformer {
  const report = createDashReporter(detail => logger.warn("[web-media] playurl", detail));
  return {
    matches: isBilibiliMediaResponse,
    maxBytes: MAX_MEDIA_JSON_BYTES,
    transform(body, context) {
      const { request, response, session, status } = context;
      // 风控 412 / 限流 429 回的是 HTML，不是 JSON；原样带着上游状态码交给前端，前端才能认出限流并停手，
      // 改成 502 会被当成普通故障继续重试
      if (status < 200 || status >= 300) return body;
      let payload: unknown;
      try {
        payload = JSON.parse(body.toString("utf8"));
      } catch {
        throw new ProxyRequestError("Bilibili play URL response was not valid JSON", 502);
      }

      const reserve = lastResortTracks(payload, context.target);
      let mediaSessionId: string | undefined;
      const rewritten = rewriteBilibiliMediaPayload(payload, (target, bandwidth) => {
        mediaSessionId ??= runtime.mediaSessions.resolveOrCreate(request, response);
        return runtime.mediaTokens.register(target, mediaSessionId, bandwidth, session?.sessionId);
      });
      for (const { track, values, cid, id } of reserve) {
        mediaSessionId ??= runtime.mediaSessions.resolveOrCreate(request, response);
        const tokens = values
          .map(value =>
            runtime.mediaTokens.registerLastResort(
              value,
              cid,
              id,
              mediaSessionId!,
              typeof track.bandwidth === "number" ? track.bandwidth : undefined,
              session?.sessionId,
            ),
          )
          .filter((token): token is string => Boolean(token));
        if (tokens.length > 0) {
          track.baseUrl = track.base_url = tokens[0];
          track.backupUrl = track.backup_url = tokens.slice(1);
        }
      }
      report(context.target, rewritten.payload, body, reserve.length);
      if (runtime.playbackMemory) {
        try {
          preferRememberedMedia(rewritten.payload, context, runtime.playbackMemory);
        } catch (error) {
          console.warn("[playback-memory] unable to read SQLite", error);
        }
      }
      return Buffer.from(JSON.stringify(rewritten.payload));
    },
  };
}

export function createBilibiliMediaProxyHandler(options: BilibiliMediaProxyHandlerOptions): BilibiliMediaProxyHandler {
  const logger = options.logger ?? console;
  const samples = new WeakMap<object, Map<string, number>>();
  const maxMediaRate = options.maxMediaRateBytes ?? DEFAULT_MAX_MEDIA_RATE_BYTES;

  return async (request, response, next) => {
    const requestUrl = new URL(request.url ?? "/", "http://biu.local");
    const isMediaRoute =
      requestUrl.pathname === BILIBILI_MEDIA_PROXY_PREFIX ||
      requestUrl.pathname.startsWith(`${BILIBILI_MEDIA_PROXY_PREFIX}/`);
    if (!isMediaRoute) {
      next?.();
      return false;
    }

    const controller = new AbortController();
    const abortUpstream = () => controller.abort();
    const abortOnPrematureClose = () => {
      if (!response.writableEnded) abortUpstream();
    };
    request.once("aborted", abortUpstream);
    response.once("close", abortOnPrematureClose);
    const token = matchBilibiliMediaProxyToken(request.url ?? "/");
    const mediaSessionId = options.mediaSessions.resolve(request);
    let summarize: (() => void) | undefined;
    let failed = false;
    let authSessionId: string | undefined;

    try {
      const method = request.method ?? "GET";
      if (!MEDIA_METHODS.has(method)) throw new ProxyRequestError("Bilibili media method is not allowed", 405);

      if (token && mediaSessionId) authSessionId = await options.resolveAuthSessionId(request, response);
      const record =
        token && mediaSessionId ? options.mediaTokens.resolveRecord(token, mediaSessionId, authSessionId) : undefined;
      if (!record) {
        response.setHeader(BILIBILI_MEDIA_TOKEN_MISS_HEADER, "1");
        throw new ProxyRequestError("Bilibili media token was not found", 404);
      }
      if (record.redirectRejected) {
        sendRejectedSource(response);
        return true;
      }

      const input: UpstreamRequestInput = {
        body: Buffer.alloc(0),
        headers: createUpstreamRequestHeaders(request, { body: Buffer.alloc(0), includeRange: true }),
        kind: "media",
        mediaLookup: record.lastResort ? lookupDashNode : undefined,
        mapUpstreamForTest: options.mapUpstreamForTest,
        method,
        mediaRateBytes: maxMediaRate > 0 ? resolveMediaRate(record.bandwidth, maxMediaRate) : undefined,
        signal: controller.signal,
        target: record.target,
      };
      const reserve = record.lastResort;
      if (reserve && method === "GET" && request.headers.range !== "bytes=0-0") {
        const transfer = measureTransfer();
        input.transfer = transfer;
        const kind = /^bytes=[1-9]/.test(request.headers.range ?? "") ? "range" : "start";
        summarize = () => {
          const stats = transfer.result();
          const status = response.headersSent ? response.statusCode : null;
          const outcome =
            failed || stats.upstreamAborted
              ? "failed"
              : controller.signal.aborted
                ? "cancelled"
                : status !== null && status >= 400
                  ? "http-error"
                  : "complete";
          // 长空窗单独留样，避免被同一分钟内的正常分段去重；不作为换源条件。
          const key = [kind, outcome, status, stats.maxReadGapMs >= 2000].join(":");
          const recent = samples.get(reserve) ?? new Map<string, number>();
          const now = Date.now();
          if ((recent.get(key) ?? 0) > now) return;
          recent.set(key, now + 60000);
          samples.set(reserve, recent);
          logger.warn("[web-media] transfer", {
            ...reserve,
            endedAt: new Date(now).toISOString(),
            kind,
            status,
            outcome,
            bitrateBps: record.bandwidth,
            rateLimitBytesPerSec: input.mediaRateBytes,
            ...stats,
          });
        };
      }
      await requestAndRelayStream(input, response, {
        redirectsLeft: record.lastResort ? 0 : MAX_MEDIA_REDIRECTS,
        validateRedirect: (target, source) =>
          isAllowedBilibiliMediaUrl(source) &&
          (isAllowedBilibiliMediaUrl(target) || (source === record.target && isPairedDashRedirect(source, target))),
      });
    } catch (error) {
      failed = !controller.signal.aborted;
      if (controller.signal.aborted || response.writableEnded) return true;
      if (response.headersSent) {
        response.destroy(error instanceof Error ? error : undefined);
        return true;
      }
      if (error instanceof RejectedMediaRedirect) {
        // 原生媒体失败后会再读一次状态，复用拦截结果以免为同一个 token 再请求上游。
        if (token && mediaSessionId) options.mediaTokens.rejectRedirect(token, mediaSessionId, authSessionId);
        logger.warn("[web-media] blocked CDN redirect", {
          timestamp: new Date().toISOString(),
          reason: error.reason,
          sourceHost: error.sourceHost,
          destination: error.destination,
        });
        sendRejectedSource(response);
        return true;
      }
      if (error instanceof ProxyRequestError) {
        sendProxyJson(response, error.status, { code: -error.status, message: error.message });
        return true;
      }

      logger.error(
        "[web-proxy] Bilibili media request failed",
        summarize ? { name: error instanceof Error ? error.name : "unknown" } : error,
      );
      sendProxyJson(response, 502, { code: -502, message: "Bilibili media request failed" });
    } finally {
      request.off("aborted", abortUpstream);
      response.off("close", abortOnPrematureClose);
      summarize?.();
    }

    return true;
  };
}
