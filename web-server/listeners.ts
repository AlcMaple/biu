import type { IncomingMessage, ServerResponse } from "node:http";

import { randomUUID } from "node:crypto";

import { parseCookieHeader, type WebSessionStore } from "./auth/session-store.js";
import { isCrossSiteRequest, sendProxyJson } from "./proxy-common.js";

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const cookie = "biu_listener";

export function createListenerHandler(sessions: WebSessionStore, publicOrigin?: string) {
  const pages = new Map<string, { identity: string; expires: number }>();
  const counts = new Map<string, number>();

  function remove(page: string) {
    const entry = pages.get(page);
    if (!entry) return;
    pages.delete(page);
    const remaining = (counts.get(entry.identity) ?? 1) - 1;
    if (remaining) counts.set(entry.identity, remaining);
    else counts.delete(entry.identity);
  }

  return (req: IncomingMessage, res: ServerResponse) => {
    const action = req.headers["x-biu-listener"];
    const page = req.headers["x-biu-page"];
    if (isCrossSiteRequest(req, publicOrigin)) return sendProxyJson(res, 403, {});
    if (req.method !== "GET" || action !== "read") {
      if (
        req.method !== "POST" ||
        (action !== "play" && action !== "stop") ||
        typeof page !== "string" ||
        !uuid.test(page)
      )
        return sendProxyJson(res, 400, {});
    }

    const now = Date.now();
    // 每次续期都移到队末，按过期顺序惰性清理，不为统计常驻定时器。
    for (const [key, entry] of pages) {
      if (entry.expires > now) break;
      remove(key);
    }
    if (typeof page === "string" && action !== "read") {
      remove(page);
      if (action === "play" && pages.size < 10000) {
        const user = sessions.peekUserId(req);
        let visitor = parseCookieHeader(req.headers.cookie ?? "").get(cookie);
        if (!user && (!visitor || !uuid.test(visitor))) {
          visitor = randomUUID();
          const secure = publicOrigin?.startsWith("https:") || "encrypted" in req.socket;
          res.setHeader(
            "Set-Cookie",
            `${cookie}=${visitor}; Path=/__biu_listeners; HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}`,
          );
        }
        const identity = user ? "u:" + user : "a:" + visitor;
        pages.set(page, { identity, expires: now + 90000 });
        counts.set(identity, (counts.get(identity) ?? 0) + 1);
      }
    }
    sendProxyJson(res, 200, { count: counts.size });
  };
}
