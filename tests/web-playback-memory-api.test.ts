// @vitest-environment node

import type { AddressInfo } from "node:net";

import { once } from "node:events";
import { mkdtemp, rm, rmdir } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BILIBILI_UPSTREAMS, getBilibiliMediaSourceId } from "@shared/bilibili-web-proxy";
import { playbackMemoryKey } from "@shared/playback-memory-key";
import {
  WEB_PLAYBACK_CLIENT_HEADER,
  WEB_PLAYBACK_MEMORY_PATH,
  type WebPlaybackClient,
  type WebPlaybackUpdate,
} from "@shared/web-playback-memory";

import { defaultWebSessionStore } from "../web-server/auth/handler";
import { PlaybackMemoryDatabase } from "../web-server/playback-memory-db";
import { createBilibiliProxyHandler } from "../web-server/proxy";

const first = "https://upos-first.bilivideo.com/upgcxcode/first.m4s";
const second = "https://upos-second.bilivideo.com/upgcxcode/second.m4s";
const other = "https://upos-other.bilivideo.com/upgcxcode/other.m4s";
const track = { type: "mv" as const, bvid: "BV1FQQNByE1J", cid: "345" };
const representation = { audioCodecs: "mp4a.40.2", audioBandwidth: 128000 };

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function stop(server: Server) {
  if (!server.listening) return;
  const closed = once(server, "close");
  server.close();
  await closed;
}

const login = (id: string) =>
  defaultWebSessionStore.createSession({ cookies: [], user: { id } }).cookieHeader.split(";", 1)[0];

describe("BFF 网页线路记忆", () => {
  let directory: string;
  let proxy: Server;
  let upstream: Server;
  let upstreamOrigin: string;
  let origin: string;
  let db: PlaybackMemoryDatabase;
  let cookie: string;

  async function startProxy() {
    db = new PlaybackMemoryDatabase(path.join(directory, "sources.sqlite"));
    const handler = createBilibiliProxyHandler({
      playbackMemory: db,
      mapUpstreamForTest: target => new URL(target.pathname + target.search, upstreamOrigin),
    });
    proxy = createServer((request, response) => {
      void handler(request, response);
    });
    origin = await listen(proxy);
  }

  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "biu-web-memory-"));
    upstream = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://upstream.local");
      const two = url.searchParams.get("miss") ? other : second;
      if (url.pathname.startsWith("/upgcxcode/")) {
        response.writeHead(206, { "Content-Range": "bytes 0-0/2", "Content-Type": "audio/mp4" });
        response.end(url.pathname.includes("second") ? "B" : "A");
        return;
      }
      const stream = { codecs: "MP4A.40.2", bandwidth: 128000, base_url: first, backup_url: [two] };
      const data = url.pathname.startsWith("/audio/")
        ? { type: 3, cdns: [first, two] }
        : { dash: { audio: [stream, { ...stream, bandwidth: 256000 }], flac: { audio: { ...stream } } } };
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ code: 0, data }));
    });
    upstreamOrigin = await listen(upstream);
    await startProxy();
    cookie = login("11");
  });

  afterEach(async () => {
    try {
      await Promise.all([stop(proxy), stop(upstream)]);
      db.close();
    } finally {
      await rm(path.join(directory, "sources.sqlite"), { force: true });
      await rmdir(directory);
    }
  });

  const requestUpdate = (
    update: WebPlaybackUpdate,
    client: WebPlaybackClient = "desktop",
    options: { cookie?: string; mid?: string; origin?: string } = {},
  ) =>
    fetch(origin + WEB_PLAYBACK_MEMORY_PATH, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: options.cookie ?? cookie,
        Origin: options.origin ?? origin,
      },
      body: JSON.stringify({ mid: options.mid ?? "11", client, update }),
    });

  const getDash = async (client: WebPlaybackClient = "desktop", auth?: string, miss = false) => {
    const response = await fetch(
      `${origin}${BILIBILI_UPSTREAMS.api.proxyPrefix}/x/player/wbi/playurl?bvid=${track.bvid}&cid=${track.cid}${miss ? "&miss=1" : ""}`,
      { headers: { Cookie: auth ?? cookie, [WEB_PLAYBACK_CLIENT_HEADER]: client } },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const { data } = (await response.json()) as {
      data: { dash: { audio: { base_url: string; backup_url: string[] }[]; flac: { audio: { base_url: string } } } };
    };
    expect(JSON.stringify(data)).not.toContain("bilivideo.com");
    return { dash: data.dash, mediaCookie: response.headers.get("set-cookie")?.split(";", 1)[0] ?? "" };
  };

  it("同账号换浏览器仍使用同 CDN 的新令牌，手机、其他账号、游客和不同音轨分别选源", async () => {
    const old = (await getDash()).dash.audio[0];
    const host = getBilibiliMediaSourceId(old.backup_url[0])!;
    const key = playbackMemoryKey(track, representation, 11)!;
    expect((await requestUpdate({ action: "played", key, host })).status).toBe(200);

    const newBrowser = login("11");
    const { dash, mediaCookie } = await getDash("desktop", newBrowser);
    expect(getBilibiliMediaSourceId(dash.audio[0].base_url)).toBe(host);
    expect(dash.audio[0].base_url).not.toBe(old.backup_url[0]);
    expect(dash.audio[0].backup_url).toHaveLength(1);
    expect(getBilibiliMediaSourceId(dash.audio[1].base_url)).not.toBe(host);
    expect(getBilibiliMediaSourceId(dash.flac.audio.base_url)).not.toBe(host);
    const media = await fetch(origin + dash.audio[0].base_url, {
      headers: { Cookie: `${newBrowser}; ${mediaCookie}`, Range: "bytes=0-0" },
    });
    expect(media.status).toBe(206);
    expect(await media.text()).toBe("B");
    for (const [client, auth, miss] of [
      ["mobile", cookie, false],
      ["desktop", login("12"), false],
      ["desktop", "", false],
      ["desktop", cookie, true],
    ] as const) {
      expect(getBilibiliMediaSourceId((await getDash(client, auth, miss)).dash.audio[0].base_url)).not.toBe(host);
    }
  });

  it("写入 130 条后重启数据库，八天前的线路仍在新候选中优先", async () => {
    const host = getBilibiliMediaSourceId((await getDash()).dash.audio[0].backup_url[0])!;
    const records = Array.from({ length: 130 }, (_, index) => ({
      key: playbackMemoryKey({ ...track, cid: Number(track.cid) + index }, representation, 11)!,
      host,
    }));
    expect((await requestUpdate({ action: "import", records })).status).toBe(200);
    await stop(proxy);
    db.close();
    const later = Date.now() + 8 * 86400_000;
    vi.spyOn(Date, "now").mockReturnValue(later);
    await startProxy();
    expect(getBilibiliMediaSourceId((await getDash()).dash.audio[0].base_url)).toBe(host);
    expect(db.preferredHost("11", "desktop", records[129].key)).toBe(host);
  });

  it("校验账号与跨站请求，旧记录导入不会覆盖已确认的线路状态", async () => {
    const old = (await getDash()).dash.audio[0];
    const key = playbackMemoryKey(track, representation, 11)!;
    const hostA = getBilibiliMediaSourceId(old.base_url)!;
    const hostB = getBilibiliMediaSourceId(old.backup_url[0])!;
    const played = { action: "played", key, host: hostB } as const;
    expect((await requestUpdate(played, "desktop", { cookie: "" })).status).toBe(401);
    expect((await requestUpdate(played, "desktop", { cookie: login("12") })).status).toBe(409);
    expect((await requestUpdate(played, "desktop", { origin: "https://other.example" })).status).toBe(403);
    expect((await requestUpdate(played)).status).toBe(200);
    await requestUpdate({ action: "import", records: [{ key, host: hostA }] });
    await requestUpdate({ action: "forget", key, host: hostA });
    expect(getBilibiliMediaSourceId((await getDash()).dash.audio[0].base_url)).toBe(hostB);
    await requestUpdate({ action: "forget", key, host: hostB });
    await requestUpdate({ action: "import", records: [{ key, host: hostB }] });
    expect(getBilibiliMediaSourceId((await getDash()).dash.audio[0].base_url)).toBe(hostA);
  });

  it("独立音频的记忆按音频 ID 和音质排序", async () => {
    const read = async () => {
      const res = await fetch(`${origin}${BILIBILI_UPSTREAMS.api.proxyPrefix}/audio/music-service-c/url?songid=456`, {
        headers: { Cookie: cookie, [WEB_PLAYBACK_CLIENT_HEADER]: "mobile" },
      });
      return ((await res.json()) as { data: { cdns: string[] } }).data.cdns;
    };
    const host = getBilibiliMediaSourceId((await read())[1])!;
    const key = playbackMemoryKey({ type: "audio", sid: 456 }, { audioCodecs: "flac", isLossless: true }, 11)!;
    expect((await requestUpdate({ action: "played", key, host }, "mobile")).status).toBe(200);
    expect(getBilibiliMediaSourceId((await read())[0])).toBe(host);
  });
});
