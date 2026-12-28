import type { AddressInfo } from "node:net";

// @vitest-environment node
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { expect, it, vi } from "vitest";

import { createWebApplicationHandler } from "../web-server/application";
import { defaultWebSessionStore as sessions } from "../web-server/auth/handler";

const clock = vi.hoisted(() => {
  const original = Date.now;
  let time = original();
  Date.now = () => time;
  return {
    restore: () => {
      Date.now = original;
    },
    set: (next: number) => {
      time = next;
    },
  };
});
it("匿名、多端播放、切号、退出、过期均只读本地会话", async () => {
  const local = fetch;
  const upstream = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected upstream"));
  const resolve = vi.spyOn(sessions, "resolveSessionRecord");
  const proxy = vi.fn(async () => false);
  const handle = createWebApplicationHandler({ proxyHandler: proxy, authHandler: proxy });
  const server = createServer((req, res) => void handle(req, res));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/__biu_listeners";

  const login = (id: string) => sessions.createSession({ cookies: [], user: { id } });
  const a = login("42"),
    b = login("42"),
    c = login("43");
  const first = randomUUID(),
    second = randomUUID();
  async function request(expected: number, page = first, cookie = "", action = "play") {
    const response = await local(url, {
      method: action === "read" ? "GET" : "POST",
      headers: { cookie, "x-biu-listener": action, "x-biu-page": page },
    });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ count: expected });
    return response.headers.get("set-cookie")?.split(";")[0] ?? "";
  }
  try {
    await request(0, first, "", "read");
    const anon = await request(1);
    expect(anon).toContain("biu_listener=");
    await request(1, second, anon);
    await request(2, second);
    await request(2, first, a.cookieHeader);
    await request(1, second, b.cookieHeader);
    await request(1, first, a.cookieHeader, "stop");
    await request(0, second, b.cookieHeader, "stop");
    await request(1, first, a.cookieHeader);
    await request(1, first, c.cookieHeader);
    sessions.destroySessionById(c.sessionId);
    expect(await request(1, first, c.cookieHeader)).toContain("biu_listener=");
    clock.set(Date.now() + 90001);
    await request(0, first, "", "read");
    clock.set(Date.now() + 181 * 86400000);
    expect(await request(1, first, a.cookieHeader)).toContain("biu_listener=");
    expect(resolve).not.toHaveBeenCalled();
    expect(proxy).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
  } finally {
    server.close();
    server.closeAllConnections();
    for (const session of [a, b, c]) sessions.destroySessionById(session.sessionId);
    clock.restore();
    vi.restoreAllMocks();
  }
});
