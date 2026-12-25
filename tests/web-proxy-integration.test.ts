// @vitest-environment node

import type { AddressInfo } from "node:net";

import { once } from "node:events";
import http, { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  BILIBILI_MEDIA_PROXY_PREFIX,
  BILIBILI_MEDIA_SOURCE_REJECTED_HEADER,
  BILIBILI_MEDIA_TOKEN_MISS_HEADER,
  BILIBILI_UPSTREAMS,
} from "@shared/bilibili-web-proxy";

import { isPairedDashRedirect } from "../web-server/media-proxy";
import { createBilibiliProxyHandler } from "../web-server/proxy";

interface RecordedRequest {
  body: Buffer;
  headers: IncomingHttpHeaders;
  url: string;
}

const ONLY_MCDN =
  "https://xy123x14x15x16xy.mcdn.bilivideo.cn:8082/v1/resource/upgcxcode/45/23/12345/12345-1-30280.m4s?os=mcdn&mcdnid=12345678&sign=abcdef&deadline=4102444800&upsig=" +
  "a".repeat(32);
const ONLY_EDGE_NB3 = ONLY_MCDN.replace(
  "xy123x14x15x16xy.mcdn.bilivideo.cn",
  "xy113x207x85x214xy.edge.mountaintoys.cn",
).replace("12345-1-30280.m4s", "12345_nb3-1-30280.m4s");
const ONLY_EDGE_4483 = ONLY_EDGE_NB3.replace(
  "xy113x207x85x214xy.edge.mountaintoys.cn:8082/v1/resource",
  "lnn8313b.edge.mountaintoys.cn:4483",
).replace("&sign=abcdef", "");
const ONLY_4483_ONLY = ONLY_EDGE_4483;
const FILE_BYTES = Buffer.from("0123456789");
const RANGE_TARGET = "https://upos-sz-mirror08h.bilivideo.com/upgcxcode/range.m4s";
const REGIONAL_TARGET = "https://cn-gdjm-cm-01-01.bilivideo.com/upgcxcode/range.m4s";
const DASH_PATH = "/upgcxcode/10/46/1596394610/1596394610-1-30280.m4s?sign=test";
const DASH_SOURCE = "https://upos-sz-mirrorhw.bilivideo.com";
const DASH_EDGE = "https://zz12.yirujs.com";
const REDIRECT_TARGET = "https://upos-sz-mirror08h.bilivideo.com/upgcxcode/redirect.m4s";
const ALLOWED_REDIRECT_TARGET = "https://upos-sz-mirror08h.bilivideo.com/upgcxcode/allowed-redirect.m4s";
const UPSTREAM_ERROR_TARGET = "https://upos-sz-mirror08h.bilivideo.com/upgcxcode/upstream-error.m4s";
const SLOW_TARGET = "https://upos-sz-mirror08h.bilivideo.com/upgcxcode/slow.m4s";
const PCDN_TARGET = "https://xy123.mcdn.bilivideo.cn:8082/upgcxcode/pcdn.m4s";

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

async function close(server: Server) {
  if (!server.listening) return;
  server.close();
  await once(server, "close");
}

async function readBody(request: NodeJS.ReadableStream) {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

describe("Web Bilibili BFF integration", () => {
  const requests: RecordedRequest[] = [];
  const warn = vi.fn();
  const mappedTargets: Array<{ kind: string; target: string }> = [];
  const updateFromSetCookie = vi.fn();
  let upstreamCancelled: (() => void) | undefined;
  let authenticated = true;
  let authSessionId = "auth-session";
  let mockOrigin = "";
  let proxyOrigin = "";
  let mockServer: Server;
  let proxyServer: Server;

  beforeAll(async () => {
    mockServer = createServer(async (request, response) => {
      const body = await readBody(request);
      requests.push({ body, headers: request.headers, url: request.url ?? "/" });
      const url = new URL(request.url ?? "/", "http://mock.local");

      if (url.pathname === "/x/player/playurl") {
        const scenario = url.searchParams.get("case") ?? "";
        if (scenario.startsWith("only-")) {
          const baseUrl =
            scenario === "only-port"
              ? ONLY_MCDN.replace(":8082", ":22")
              : scenario === "only-host"
                ? ONLY_MCDN.replace(".cn:", ".cn.invalid:")
                : scenario === "only-expired"
                  ? ONLY_MCDN.replace("4102444800", "1000000000")
                  : scenario === "only-chain"
                    ? ONLY_MCDN + "&chain=1"
                    : scenario === "only-slow"
                      ? ONLY_MCDN + "&slow=1"
                      : scenario === "only-broken"
                        ? ONLY_MCDN + "&broken=1"
                        : scenario === "only-edge-nb3"
                          ? ONLY_EDGE_NB3
                          : scenario === "only-4483-only"
                            ? ONLY_4483_ONLY
                            : ONLY_MCDN;
          const audio = [
            {
              id: 30280,
              mimeType: "audio/mp4",
              bandwidth: 231719,
              baseUrl,
              base_url: baseUrl,
              backupUrl: [
                scenario === "only-backup" ? RANGE_TARGET : scenario === "only-edge-nb3" ? ONLY_EDGE_4483 : PCDN_TARGET,
              ],
            },
          ];
          response.setHeader("Content-Type", "application/json");
          response.end(
            JSON.stringify({
              code: scenario === "only-error" ? -412 : 0,
              data: { dash: { audio, video: [{ baseUrl }] } },
            }),
          );
          return;
        }
        const cases = new Map([
          ["dash-chain", DASH_SOURCE + DASH_PATH + "&chain=1"],
          ["dash-edge", DASH_SOURCE + DASH_PATH],
          ["redirect", REDIRECT_TARGET],
          ["allowed-redirect", ALLOWED_REDIRECT_TARGET],
          ["slow", SLOW_TARGET],
          ["regional", REGIONAL_TARGET],
          ["upstream-error", UPSTREAM_ERROR_TARGET],
        ]);
        const target = cases.get(url.searchParams.get("case") ?? "") ?? RANGE_TARGET;
        response.setHeader("Content-Type", "application/json");
        response.setHeader("Set-Cookie", ["SESSDATA=rotated-secret; HttpOnly", "bili_jct=rotated-csrf; HttpOnly"]);
        response.end(
          JSON.stringify({
            code: 0,
            data: {
              dash: {
                audio: [{ baseUrl: PCDN_TARGET, backupUrl: [target] }],
              },
            },
          }),
        );
        return;
      }

      if (url.pathname === "/x/test/write") {
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify({ code: 0 }));
        return;
      }

      if (url.pathname === "/x/gaia-vgate/v1/validate") {
        response.setHeader("Content-Type", "application/json");
        response.end(
          url.searchParams.has("invalid")
            ? '{"code":0,"data":{"is_valid":1,"grisk_id":"bad;token"}}'
            : '{"code":0,"data":{"is_valid":1,"grisk_id":"gaia-token-safe"}}',
        );
        return;
      }

      if (url.pathname + url.search === DASH_PATH + "&chain=1") {
        response.writeHead(302, { Location: DASH_EDGE + DASH_PATH + "&chain=1" });
        response.end();
        return;
      }

      if (url.pathname + url.search === DASH_PATH) {
        response.writeHead(302, { Location: DASH_EDGE + DASH_PATH });
        response.end();
        return;
      }

      if (url.pathname === "/upgcxcode/redirect.m4s") {
        response.statusCode = 302;
        response.setHeader("Location", "https://evil.example/private/file.m4s");
        response.end();
        return;
      }

      if (url.pathname === "/upgcxcode/allowed-redirect.m4s") {
        response.writeHead(302, { Location: REGIONAL_TARGET });
        response.end();
        return;
      }

      if (url.pathname === "/upgcxcode/upstream-error.m4s") {
        response.writeHead(503, { [BILIBILI_MEDIA_SOURCE_REJECTED_HEADER]: "1" });
        response.end();
        return;
      }

      if (url.searchParams.has("broken")) {
        response.writeHead(206, { "Content-Length": 10000 });
        response.write("abc");
        setTimeout(() => response.destroy(), 30);
        return;
      }
      if (url.pathname === "/upgcxcode/slow.m4s" || url.searchParams.has("slow")) {
        response.statusCode = 206;
        response.setHeader("Accept-Ranges", "bytes");
        response.setHeader("Content-Range", "bytes 0-999999/1000000");
        const interval = setInterval(() => response.write(Buffer.alloc(16 * 1024, 1)), 5);
        response.once("close", () => {
          clearInterval(interval);
          upstreamCancelled?.();
        });
        return;
      }

      if (url.pathname === "/upgcxcode/range.m4s") {
        expect(request.headers.cookie).toBeUndefined();
        expect(request.headers.referer).toBe("https://www.bilibili.com/");
        expect(request.headers.origin).toBe("https://www.bilibili.com");
        expect(request.headers["accept-encoding"]).toBe("identity");
        const match = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? "");
        const start = Number(match?.[1] ?? 0);
        const end = match?.[2] ? Number(match[2]) : FILE_BYTES.length - 1;
        const ranged = FILE_BYTES.subarray(start, end + 1);
        response.statusCode = 206;
        response.setHeader("Accept-Ranges", "bytes");
        response.setHeader("Content-Length", ranged.length);
        response.setHeader("Cache-Control", "public, max-age=600");
        response.setHeader("Content-Range", `bytes ${start}-${end}/${FILE_BYTES.length}`);
        // B 站 CDN 实际把音频 m4s 标成 octet-stream；代理应将其改写为 audio/mp4 供 iOS 播放
        response.setHeader("Content-Type", "application/octet-stream");
        response.end(ranged);
        return;
      }

      response.statusCode = 404;
      response.end("not found");
    });
    mockOrigin = await listen(mockServer);

    const handler = createBilibiliProxyHandler({
      logger: { error: vi.fn(), warn },
      mapUpstreamForTest(target, kind) {
        mappedTargets.push({ kind, target: target.toString() });
        const mapped = new URL(mockOrigin);
        mapped.pathname = target.pathname;
        if (target.hostname.endsWith(".mcdn.bilivideo.cn") || target.hostname.endsWith(".edge.mountaintoys.cn"))
          mapped.pathname = target.searchParams.has("chain")
            ? "/upgcxcode/allowed-redirect.m4s"
            : "/upgcxcode/range.m4s";
        if (target.origin === DASH_EDGE) {
          mapped.pathname = target.searchParams.has("chain")
            ? "/upgcxcode/allowed-redirect.m4s"
            : "/upgcxcode/range.m4s";
        }
        mapped.search = target.search;
        return mapped;
      },
      sessionProvider: async () =>
        authenticated
          ? {
              cookieHeaderFor: () => "SESSDATA=server-only-session; bili_jct=server-csrf",
              sessionId: authSessionId,
              updateFromSetCookie,
            }
          : undefined,
    });
    proxyServer = createServer((request, response) => {
      void handler(request, response).then(handled => {
        if (!handled && !response.writableEnded) {
          response.statusCode = 404;
          response.end("not found");
        }
      });
    });
    proxyOrigin = await listen(proxyServer);
  });

  afterAll(async () => {
    await Promise.all([close(proxyServer), close(mockServer)]);
  });

  async function issueMediaToken(mediaCase = "range") {
    const response = await fetch(
      `${proxyOrigin}${BILIBILI_UPSTREAMS.api.proxyPrefix}/x/player/playurl?bvid=BV1&cid=${mediaCase === "only-cid" ? 99 : 12345}&case=${mediaCase}`,
    );
    const payload = (await response.json()) as {
      data: { dash: { audio: Array<{ backupUrl: string[]; baseUrl: string }> } };
    };
    const mediaCookie = response.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
    return { mediaCookie, response, stream: payload.data.dash.audio[0] };
  }

  it("injects only the server Cookie, captures upstream Set-Cookie, and returns opaque stream tokens", async () => {
    const { mediaCookie, response, stream } = await issueMediaToken();
    const upstream = requests.find(item => item.url.startsWith("/x/player/playurl"));

    expect(response.status).toBe(200);
    expect(mediaCookie).toMatch(/^__Host-biu_media_session=[-_0-9A-Za-z]{32,128}$/);
    expect(response.headers.get("set-cookie")).not.toContain("rotated-secret");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(upstream?.headers.cookie).toBe("SESSDATA=server-only-session; bili_jct=server-csrf");
    expect(updateFromSetCookie).toHaveBeenCalledWith(
      ["SESSDATA=rotated-secret; HttpOnly", "bili_jct=rotated-csrf; HttpOnly"],
      expect.objectContaining({ href: expect.stringContaining("https://api.bilibili.com/x/player/playurl") }),
    );
    expect(stream.baseUrl).toBe("");
    expect(stream.backupUrl).toHaveLength(1);
    expect(stream.backupUrl[0]).toMatch(new RegExp(`^${BILIBILI_MEDIA_PROXY_PREFIX}/[-_0-9A-Za-z]{32,128}\\?e=\\d+$`));
    expect(JSON.stringify(stream)).not.toContain("bilivideo.com");
  });

  it("injects CSRF into multipart writes without forwarding the internal marker or browser cookies", async () => {
    const boundary = "----BiuIntegrationBoundary";
    const body = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="csrf"\r\n\r\nbrowser-csrf\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="message"\r\n\r\nhello\r\n` +
        `--${boundary}--\r\n`,
    );
    const response = await fetch(`${proxyOrigin}${BILIBILI_UPSTREAMS.api.proxyPrefix}/x/test/write`, {
      body,
      headers: {
        "Content-Type": `multipart/form-data; boundary=${boundary}`,
        Cookie: "__Host-biu_session=browser-opaque; attacker=browser-cookie",
        Origin: proxyOrigin,
        "X-Biu-Csrf": "inject",
      },
      method: "POST",
    });
    const upstream = requests.findLast(item => item.url === "/x/test/write");

    expect(response.status).toBe(200);
    expect(upstream?.body.toString()).toContain("server-csrf");
    expect(upstream?.body.toString()).not.toContain("browser-csrf");
    expect(upstream?.headers["x-biu-csrf"]).toBeUndefined();
    expect(upstream?.headers.cookie).toBe("SESSDATA=server-only-session; bili_jct=server-csrf");
    expect(Number(upstream?.headers["content-length"])).toBe(upstream?.body.length);
  });

  it("lets anonymous Gaia writes use inject-if-present while keeping strict injection authenticated", async () => {
    authenticated = false;
    try {
      const before = requests.length;
      const optional = await fetch(`${proxyOrigin}${BILIBILI_UPSTREAMS.api.proxyPrefix}/x/test/write`, {
        body: "message=hello",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Origin: proxyOrigin,
          "X-Biu-Csrf": "inject-if-present",
        },
        method: "POST",
      });
      const upstream = requests.at(-1);
      const strict = await fetch(`${proxyOrigin}${BILIBILI_UPSTREAMS.api.proxyPrefix}/x/test/write`, {
        body: "message=hello",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Origin: proxyOrigin,
          "X-Biu-Csrf": "inject",
        },
        method: "POST",
      });

      expect(optional.status).toBe(200);
      expect(upstream?.body.toString()).toBe("message=hello");
      expect(upstream?.headers.cookie).toBeUndefined();
      expect(upstream?.headers["x-biu-csrf"]).toBeUndefined();
      expect(strict.status).toBe(401);
      expect(requests).toHaveLength(before + 1);
    } finally {
      authenticated = true;
    }
  });

  it("stores a successful Gaia token only in the server jar and leaves the JSON response unchanged", async () => {
    const response = await fetch(`${proxyOrigin}${BILIBILI_UPSTREAMS.api.proxyPrefix}/x/gaia-vgate/v1/validate`, {
      body: "challenge=ok",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: proxyOrigin },
      method: "POST",
    });

    expect(await response.text()).toBe('{"code":0,"data":{"is_valid":1,"grisk_id":"gaia-token-safe"}}');
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(updateFromSetCookie).toHaveBeenLastCalledWith(
      [expect.stringContaining("x-bili-gaia-vtoken=gaia-token-safe; Domain=.bilibili.com; Path=/")],
      expect.objectContaining({ pathname: "/x/gaia-vgate/v1/validate" }),
    );

    const callsBeforeInvalid = updateFromSetCookie.mock.calls.length;
    await fetch(`${proxyOrigin}${BILIBILI_UPSTREAMS.api.proxyPrefix}/x/gaia-vgate/v1/validate?invalid=1`, {
      body: "challenge=bad",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: proxyOrigin },
      method: "POST",
    });
    expect(updateFromSetCookie).toHaveBeenCalledTimes(callsBeforeInvalid);
  });

  it("rejects forwarded-host spoofing and generic authentication routes before upstream", async () => {
    const before = mappedTargets.length;
    const crossSite = await fetch(`${proxyOrigin}${BILIBILI_UPSTREAMS.api.proxyPrefix}/x/test/write`, {
      body: "message=hello",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: "http://evil.example",
        "X-Forwarded-Host": "evil.example",
      },
      method: "POST",
    });
    const auth = await fetch(`${proxyOrigin}${BILIBILI_UPSTREAMS.passport.proxyPrefix}/x/passport-login/web/login`);

    expect(crossSite.status).toBe(403);
    expect(auth.status).toBe(404);
    expect(mappedTargets).toHaveLength(before);
  });

  it("records only real reserve transfers, distinguishes seeks and never leaks the signed target", async () => {
    const { mediaCookie, stream } = await issueMediaToken("only-mcdn");
    warn.mockClear();
    const read = async (range: string) => {
      const response = await fetch(proxyOrigin + stream.baseUrl, { headers: { Cookie: mediaCookie, Range: range } });
      await response.arrayBuffer();
    };
    await read("bytes=0-0");
    expect(warn).not.toHaveBeenCalled();
    await read("bytes=0-9");
    await read("bytes=4-7");
    await read("bytes=4-7");
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(
      "[web-media] transfer",
      expect.objectContaining({
        cid: "12345",
        id: 30280,
        kind: "start",
        status: 206,
        outcome: "complete",
        bytes: 10,
        firstByteMs: expect.any(Number),
      }),
    );
    expect(warn).toHaveBeenCalledWith("[web-media] transfer", expect.objectContaining({ kind: "range", bytes: 4 }));
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/https:|upsig|mcdnid|session|token/i);
  });

  it("serves the signed audio-only last resort with session-bound seek and no redirect", async () => {
    const { mediaCookie, stream } = await issueMediaToken("only-mcdn");
    expect(stream.baseUrl).toMatch(/^\//);
    expect(JSON.stringify(stream)).not.toContain("upsig");
    const url = proxyOrigin + stream.baseUrl;
    expect((await fetch(url)).status).toBe(404);
    const res = await fetch(url, { headers: { Cookie: mediaCookie, Range: "bytes=4-7" } });
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe("bytes 4-7/10");
    expect(await res.text()).toBe("4567");
    expect(mappedTargets.at(-1)?.target).toBe(ONLY_MCDN);
    const edge = await issueMediaToken("only-edge-nb3");
    expect(edge.stream.baseUrl).toMatch(/^\//);
    expect(edge.stream.backupUrl).toHaveLength(1);
    expect(JSON.stringify(edge.stream)).not.toContain("upsig");
    const edgeRes = await fetch(proxyOrigin + edge.stream.baseUrl, {
      headers: { Cookie: edge.mediaCookie, Range: "bytes=4-7" },
    });
    expect(edgeRes.status).toBe(206);
    expect(await edgeRes.text()).toBe("4567");
    expect(mappedTargets.at(-1)?.target).toBe(ONLY_EDGE_NB3);
    const edgeBackupRes = await fetch(proxyOrigin + edge.stream.backupUrl[0], {
      headers: { Cookie: edge.mediaCookie, Range: "bytes=4-7" },
    });
    expect(edgeBackupRes.status).toBe(206);
    expect(mappedTargets.at(-1)?.target).toBe(ONLY_EDGE_4483);
    const only4483 = await issueMediaToken("only-4483-only");
    expect(only4483.stream.baseUrl).toMatch(/^\//);
    expect(
      (
        await fetch(proxyOrigin + only4483.stream.baseUrl, {
          headers: { Cookie: only4483.mediaCookie, Range: "bytes=0-3" },
        })
      ).status,
    ).toBe(206);
    const chain = await issueMediaToken("only-chain");
    expect((await fetch(proxyOrigin + chain.stream.baseUrl, { headers: { Cookie: chain.mediaCookie } })).status).toBe(
      422,
    );
  });

  it.each(["only-host", "only-port", "only-cid", "only-expired", "only-error", "only-backup"])(
    "keeps restrictions for %s",
    async name => {
      const { stream } = await issueMediaToken(name);
      expect(stream.baseUrl).toBe("");
      expect(stream.backupUrl).toHaveLength(name === "only-backup" ? 1 : 0);
    },
  );

  it.each(["range", "regional"])(
    "relays byte ranges and Content-Range through %s CDN without exposing the target URL",
    async mediaCase => {
      const { mediaCookie, stream } = await issueMediaToken(mediaCase);
      expect(stream.backupUrl).toHaveLength(1);
      const response = await fetch(`${proxyOrigin}${stream.backupUrl[0]}`, {
        headers: { Cookie: mediaCookie, Range: "bytes=4-7" },
      });

      expect(response.status).toBe(206);
      expect(response.headers.get("accept-ranges")).toBe("bytes");
      expect(response.headers.get("content-range")).toBe("bytes 4-7/10");
      expect(response.headers.get("cache-control")).toBe("no-store");
      // 关键：iOS 的 <audio> 靠这个正确的音频类型才肯解码（上游是 octet-stream）
      expect(response.headers.get("content-type")).toBe("audio/mp4");
      expect(Buffer.from(await response.arrayBuffer()).toString()).toBe("4567");
    },
  );

  it("keeps authenticated media scoped to the issuing login and supports guest streams", async () => {
    const { mediaCookie, stream } = await issueMediaToken();
    const read = (url: string, cookie: string) =>
      fetch(`${proxyOrigin}${url}`, { headers: { Cookie: cookie, Range: "bytes=0-0" } });
    const initial = await read(stream.backupUrl[0], mediaCookie);
    expect(initial.status).toBe(206);
    await initial.arrayBuffer();

    const beforeLogout = mappedTargets.length;
    try {
      authenticated = false;
      const signedOut = await read(stream.backupUrl[0], mediaCookie);
      expect(signedOut.status).toBe(404);
      expect(signedOut.headers.get(BILIBILI_MEDIA_TOKEN_MISS_HEADER)).toBe("1");

      authenticated = true;
      authSessionId = "another-auth-session";
      const switched = await read(stream.backupUrl[0], mediaCookie);
      expect(switched.status).toBe(404);
      expect(switched.headers.get(BILIBILI_MEDIA_TOKEN_MISS_HEADER)).toBe("1");
      expect(mappedTargets).toHaveLength(beforeLogout);

      const renewed = await issueMediaToken();
      const fresh = await read(renewed.stream.backupUrl[0], renewed.mediaCookie);
      expect(fresh.status).toBe(206);
      await fresh.arrayBuffer();

      authenticated = false;
      const guest = await issueMediaToken();
      const anonymous = await read(guest.stream.backupUrl[0], guest.mediaCookie);
      expect(anonymous.status).toBe(206);
      await anonymous.arrayBuffer();
    } finally {
      authenticated = true;
      authSessionId = "auth-session";
    }
  });

  it("rejects URL query proxies, wrong media sessions, and non-UPOS redirects", async () => {
    const { mediaCookie, stream } = await issueMediaToken("redirect");
    const beforeArbitrary = mappedTargets.length;
    const arbitrary = await fetch(
      `${proxyOrigin}${BILIBILI_MEDIA_PROXY_PREFIX}?url=${encodeURIComponent(RANGE_TARGET)}`,
    );
    expect(arbitrary.status).toBe(404);
    expect(mappedTargets).toHaveLength(beforeArbitrary);

    const wrongSession = await fetch(`${proxyOrigin}${stream.backupUrl[0]}`, {
      headers: { Cookie: "__Host-biu_media_session=w" + "x".repeat(42) },
    });
    expect(wrongSession.status).toBe(404);
    expect(wrongSession.headers.get(BILIBILI_MEDIA_TOKEN_MISS_HEADER)).toBe("1");

    const beforeRedirect = mappedTargets.length;
    const redirected = await fetch(`${proxyOrigin}${stream.backupUrl[0]}`, { headers: { Cookie: mediaCookie } });
    expect(redirected.status).toBe(422);
    expect(redirected.headers.get(BILIBILI_MEDIA_SOURCE_REJECTED_HEADER)).toBe("1");
    expect(redirected.headers.has(BILIBILI_MEDIA_TOKEN_MISS_HEADER)).toBe(false);
    expect(redirected.headers.has("location")).toBe(false);

    const statusProbe = await fetch(`${proxyOrigin}${stream.backupUrl[0]}`, {
      headers: { Cookie: mediaCookie, Range: "bytes=0-0" },
    });
    expect(statusProbe.status).toBe(422);
    expect(statusProbe.headers.get(BILIBILI_MEDIA_SOURCE_REJECTED_HEADER)).toBe("1");
    expect(mappedTargets.slice(beforeRedirect)).toEqual([{ kind: "media", target: REDIRECT_TARGET }]);
  });

  it("preserves an upstream 503 and reserves the candidate rejection marker for the BFF", async () => {
    const { mediaCookie, stream } = await issueMediaToken("upstream-error");
    const response = await fetch(`${proxyOrigin}${stream.backupUrl[0]}`, { headers: { Cookie: mediaCookie } });
    expect(response.status).toBe(503);
    expect(response.headers.has(BILIBILI_MEDIA_SOURCE_REJECTED_HEADER)).toBe(false);
  });

  it("only accepts the exact UPOS pair and unchanged DASH file", () => {
    const source = new URL(DASH_SOURCE + DASH_PATH);
    for (const [from, to] of [
      ["mirrorhw", "zz12"],
      ["mirrorhwo1", "zz13"],
      ["estghw", "zz10"],
    ] as const) {
      const initial = new URL(DASH_SOURCE.replace("mirrorhw", from) + DASH_PATH);
      const edge = new URL(DASH_EDGE.replace("zz12", to) + DASH_PATH);
      expect(isPairedDashRedirect(initial, edge)).toBe(true);
      expect(isPairedDashRedirect(edge, initial)).toBe(false);
    }
    for (const url of [
      "https://zz13.yirujs.com" + DASH_PATH,
      "https://zz12.yirujs.com.example.org" + DASH_PATH,
      "http://zz12.yirujs.com" + DASH_PATH,
      "https://user@zz12.yirujs.com" + DASH_PATH,
      DASH_EDGE + ":8443" + DASH_PATH,
      DASH_EDGE + DASH_PATH.replace("30280", "30232"),
      DASH_EDGE + DASH_PATH + "&extra=1",
    ]) {
      expect(isPairedDashRedirect(source, new URL(url))).toBe(false);
    }
  });

  it("stops at the paired edge even if it redirects back to an allowed host", async () => {
    const { mediaCookie, stream } = await issueMediaToken("dash-chain");
    const before = mappedTargets.length;
    const response = await fetch(`${proxyOrigin}${stream.backupUrl[0]}`, { headers: { Cookie: mediaCookie } });
    expect(response.status).toBe(422);
    expect(mappedTargets.slice(before).map(entry => new URL(entry.target).origin)).toEqual([DASH_SOURCE, DASH_EDGE]);
  });

  it("relays the original 30280 audio range through its paired HTTPS edge without exposing the URL", async () => {
    const { mediaCookie, stream } = await issueMediaToken("dash-edge");
    const before = mappedTargets.length;
    const response = await fetch(`${proxyOrigin}${stream.backupUrl[0]}`, {
      headers: { Cookie: mediaCookie, Range: "bytes=2-4" },
    });
    expect(response.status).toBe(206);
    expect(response.headers.has("location")).toBe(false);
    expect(response.headers.get("content-range")).toBe("bytes 2-4/10");
    expect(await response.text()).toBe("234");
    expect(mappedTargets.slice(before).map(entry => entry.target)).toEqual([
      DASH_SOURCE + DASH_PATH,
      DASH_EDGE + DASH_PATH,
    ]);
  });

  it("follows an allowed CDN redirect and relays the one-byte range", async () => {
    const { mediaCookie, stream } = await issueMediaToken("allowed-redirect");
    const before = mappedTargets.length;
    const response = await fetch(`${proxyOrigin}${stream.backupUrl[0]}`, {
      headers: { Cookie: mediaCookie, Range: "bytes=0-0" },
    });
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe("bytes 0-0/10");
    expect(await response.text()).toBe("0");
    expect(mappedTargets.slice(before).map(entry => entry.target)).toEqual([ALLOWED_REDIRECT_TARGET, REGIONAL_TARGET]);
  });

  it("records an upstream disconnect as failure rather than a skip", async () => {
    const { mediaCookie, stream } = await issueMediaToken("only-broken");
    warn.mockClear();
    const response = await fetch(proxyOrigin + stream.baseUrl, { headers: { Cookie: mediaCookie } });
    await expect(response.arrayBuffer()).rejects.toThrow();
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith(
        "[web-media] transfer",
        expect.objectContaining({ outcome: "failed", upstreamAborted: true }),
      ),
    );
  });

  it.each(["slow", "only-slow"])("cancels upstream when the browser disconnects: %s", async name => {
    const { mediaCookie, stream } = await issueMediaToken(name);
    warn.mockClear();
    const cancelled = new Promise<void>(resolve => {
      upstreamCancelled = resolve;
    });

    await new Promise<void>((resolve, reject) => {
      const request = http.get(
        `${proxyOrigin}${stream.baseUrl || stream.backupUrl[0]}`,
        { headers: { Cookie: mediaCookie } },
        response => {
          response.once("data", () => {
            request.destroy();
            resolve();
          });
        },
      );
      request.once("error", error => {
        if ((error as NodeJS.ErrnoException).code === "ECONNRESET") resolve();
        else reject(error);
      });
    });

    await expect(
      Promise.race([
        cancelled.then(() => true),
        new Promise<boolean>(resolve => setTimeout(() => resolve(false), 2_000)),
      ]),
    ).resolves.toBe(true);
    if (name === "only-slow")
      await vi.waitFor(() =>
        expect(warn).toHaveBeenCalledWith("[web-media] transfer", expect.objectContaining({ outcome: "cancelled" })),
      );
  });
});
