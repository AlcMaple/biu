import type { AddressInfo } from "node:net";

import { once } from "node:events";
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, get as httpGet, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { reviewVideo } from "../biu-align-server/src/lib/review-catalog";
import { loadSandboxLocalSongs } from "../scripts/sandbox-bilibili/local-songs";
import { createSandboxBilibiliServer } from "../scripts/sandbox-bilibili/server";
import { createWebApplicationHandler } from "../web-server/application";

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const close = (server: Server) => new Promise<void>(resolve => server.close(() => resolve()));

describe("sandbox local songs", () => {
  const directory = mkdtempSync(join(tmpdir(), "biu-sandbox-local-"));
  const paths = [join(directory, "one.m4a"), join(directory, "two.m4a"), join(directory, "three.m4a")];
  const manifest = join(directory, "songs.json");
  const contents = [Buffer.from("mp4-first-song"), Buffer.from("mp4-second-song"), Buffer.from("mp4-third-song")];
  const entries = paths.map((file, index) => ({
    file,
    title: `本机歌曲 ${index + 1}`,
    artist: `歌手 ${index + 1}`,
    duration: 120 + index,
  }));
  let upstream: Server;
  let app: Server;
  let upstreamOrigin = "";
  let appOrigin = "";
  const cookies = new Map<string, string>();

  async function call(path: string, init: RequestInit = {}) {
    const response = await fetch(`${appOrigin}${path}`, {
      ...init,
      headers: {
        Origin: appOrigin,
        Cookie: [...cookies].map(([key, value]) => `${key}=${value}`).join("; "),
        ...init.headers,
      },
    });
    for (const line of response.headers.getSetCookie()) {
      const pair = line.split(";")[0];
      const index = pair.indexOf("=");
      cookies.set(pair.slice(0, index), pair.slice(index + 1));
    }
    return response;
  }

  beforeAll(async () => {
    paths.forEach((path, index) => writeFileSync(path, contents[index]));
    writeFileSync(manifest, JSON.stringify({ songs: entries }));
    upstream = createSandboxBilibiliServer({ musicManifest: manifest });
    upstreamOrigin = await listen(upstream);
    vi.stubEnv("BIU_SANDBOX_UPSTREAM_ORIGIN", upstreamOrigin);
    const handler = createWebApplicationHandler();
    app = createServer((request, response) => {
      void handler(request, response, () => {
        response.statusCode = 404;
        response.end();
      });
    });
    appOrigin = await listen(app);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await Promise.all([close(app), close(upstream)]);
    for (const path of [...paths, manifest]) unlinkSync(path);
    rmdirSync(directory);
  });

  it("exposes only the configured titles and searches them without returning file paths", async () => {
    const recommend = await fetch(`${upstreamOrigin}/__host/api.bilibili.com/x/web-interface/region/feed/rcmd`);
    const text = await recommend.text();
    const result = JSON.parse(text) as { data: { archives: { title: string; duration: number }[] } };
    expect(result.data.archives.map(item => item.title)).toEqual(entries.map(item => item.title));
    expect(result.data.archives.map(item => item.duration)).toEqual([120, 121, 122]);
    expect(text).not.toContain(directory);

    const search = await fetch(
      `${upstreamOrigin}/__host/api.bilibili.com/x/web-interface/wbi/search/type?search_type=video&keyword=${encodeURIComponent("歌曲 2")}`,
    );
    const found = (await search.json()) as { data: { result: { title: string }[]; numResults: number } };
    expect(found.data.result.map(item => item.title)).toEqual(["本机歌曲 2"]);
    expect(found.data.numResults).toBe(1);

    const history = await fetch(`${upstreamOrigin}/__host/api.bilibili.com/x/web-interface/history/search`);
    const viewed = (await history.json()) as {
      data: { list: { title: string; author_name: string; history: { bvid: string; cid: number } }[] };
    };
    const configured = loadSandboxLocalSongs(manifest);
    expect(viewed.data.list.map(item => item.title)).toEqual(entries.map(item => item.title));
    expect(viewed.data.list.map(item => item.author_name)).toEqual(entries.map(item => item.artist));
    expect(viewed.data.list.map(item => item.history.bvid)).toEqual(configured.map(item => item.bvid));
    expect(viewed.data.list.map(item => item.history.cid)).toEqual(configured.map(item => item.aid + 10));

    const favorites = await fetch(`${upstreamOrigin}/__host/api.bilibili.com/x/v3/fav/resource/list?media_id=101`);
    const saved = (await favorites.json()) as { data: { medias: { title: string; id: number }[] } };
    expect(saved.data.medias.map(item => item.title)).toEqual(entries.map(item => item.title));
    expect(saved.data.medias.map(item => item.id)).toEqual(configured.map(item => item.aid));
  });

  it("启用本机歌曲后，替换试听仍按分集返回不同的合成音", async () => {
    const video = reviewVideo(9, 4);
    const api = upstreamOrigin + "/__host/api.bilibili.com/x/player/";
    const pages = await fetch(api + "pagelist?bvid=" + video.bvid);
    expect(await pages.json()).toMatchObject({ data: video.pages });
    const samples: Buffer[] = [];
    for (const page of video.pages) {
      const play = await fetch(api + "wbi/playurl?bvid=" + video.bvid + "&cid=" + page.cid);
      const result = (await play.json()) as { data: { dash: { audio: { baseUrl: string }[] } } };
      const url = new URL(result.data.dash.audio[0].baseUrl);
      const media = await fetch(upstreamOrigin + "/__host/" + url.host + url.pathname, {
        headers: { Range: "bytes=0-4095" },
      });
      expect(media.status).toBe(206);
      const bytes = Buffer.from(await media.arrayBuffer());
      expect(bytes.toString("ascii", 0, 4)).toBe("RIFF");
      samples.push(bytes);
    }
    expect(samples).toHaveLength(2);
    expect(samples[0].equals(samples[1])).toBe(false);
  });

  it("streams the selected file through the real BFF with Range and rejects unknown ids", async () => {
    const songs = loadSandboxLocalSongs(manifest);
    const upstreamPlay = await fetch(
      `${upstreamOrigin}/__host/api.bilibili.com/x/player/wbi/playurl?bvid=${songs[0].bvid}&cid=${songs[0].aid + 10}`,
    );
    const upstreamData = (await upstreamPlay.json()) as { data: { dash: { audio: { baseUrl: string }[] } } };
    const privatePath = new URL(upstreamData.data.dash.audio[0].baseUrl).pathname;
    const privateKey = privatePath.split("/")[3];
    expect(privateKey).toMatch(/^[a-f0-9]{48}$/);
    const play = await call(
      `/__biu_proxy/bilibili/api/x/player/wbi/playurl?bvid=${songs[0].bvid}&cid=${songs[0].aid + 10}`,
    );
    const raw = await play.text();
    expect(raw).not.toContain(directory);
    expect(raw).not.toContain(privatePath);
    expect(raw).not.toContain(privateKey);
    const data = JSON.parse(raw) as { data: { dash: { audio: { baseUrl: string }[] } } };
    const streamUrl = data.data.dash.audio[0].baseUrl;
    expect(streamUrl).toMatch(/^\/__biu_proxy\/bilibili\/media\//);
    const partial = await call(streamUrl, { headers: { Range: "bytes=0-2" } });
    expect(partial.status).toBe(206);
    expect(partial.headers.get("content-type")).toContain("audio/mp4");
    expect(partial.headers.get("content-range")).toBe(`bytes 0-2/${contents[0].length}`);
    expect(Buffer.from(await partial.arrayBuffer())).toEqual(contents[0].subarray(0, 3));

    const tail = await call(streamUrl, { headers: { Range: "bytes=-4" } });
    expect(tail.status).toBe(206);
    expect(Buffer.from(await tail.arrayBuffer())).toEqual(contents[0].subarray(-4));
    const head = await call(streamUrl, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(String(contents[0].length));

    const badRange = await call(streamUrl, { headers: { Range: "bytes=9999-" } });
    expect(badRange.status).toBe(416);
    const unknown = await fetch(`${upstreamOrigin}/__host/upos-sz-mirrorcos.bilivideo.com/upgcxcode/sandbox/123.m4s`);
    expect(unknown.status).toBe(404);
  });

  it("does not expose the three local files through predictable paths", async () => {
    const song = loadSandboxLocalSongs(manifest)[0];
    const guessed = await fetch(
      `${upstreamOrigin}/__host/upos-sz-mirrorcos.bilivideo.com/upgcxcode/sandbox/${song.aid}.m4s`,
    );
    expect(guessed.status).toBe(404);
    const wrongKey = await fetch(
      `${upstreamOrigin}/__host/upos-sz-mirrorcos.bilivideo.com/upgcxcode/sandbox/${"0".repeat(48)}/${song.aid}.m4s`,
    );
    expect(wrongKey.status).toBe(404);
  });

  it("rejects a rebound host before returning local catalog data", async () => {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const request = httpGet(
        `${upstreamOrigin}/__host/api.bilibili.com/x/web-interface/region/feed/rcmd`,
        { headers: { Host: "example.invalid" } },
        response => {
          response.resume();
          response.once("end", () => resolve(response.statusCode));
        },
      );
      request.once("error", reject);
    });
    expect(status).toBe(403);
  });

  it("invalidates the previous sandbox's private media path after a restart", async () => {
    const song = loadSandboxLocalSongs(manifest)[0];
    const playPath = `/__host/api.bilibili.com/x/player/wbi/playurl?bvid=${song.bvid}&cid=${song.aid + 10}`;
    const first = await fetch(`${upstreamOrigin}${playPath}`);
    const firstData = (await first.json()) as { data: { dash: { audio: { baseUrl: string }[] } } };
    const oldUrl = new URL(firstData.data.dash.audio[0].baseUrl);
    const restarted = createSandboxBilibiliServer({ musicManifest: manifest });
    const newOrigin = await listen(restarted);
    try {
      const oldMedia = await fetch(`${newOrigin}/__host/${oldUrl.host}${oldUrl.pathname}${oldUrl.search}`);
      expect(oldMedia.status).toBe(404);
      const next = await fetch(`${newOrigin}${playPath}`);
      const nextData = (await next.json()) as { data: { dash: { audio: { baseUrl: string }[] } } };
      const newUrl = new URL(nextData.data.dash.audio[0].baseUrl);
      const newMedia = await fetch(`${newOrigin}/__host/${newUrl.host}${newUrl.pathname}${newUrl.search}`, {
        headers: { Range: "bytes=0-2" },
      });
      expect(newMedia.status).toBe(206);
      expect(Buffer.from(await newMedia.arrayBuffer())).toEqual(contents[0].subarray(0, 3));
    } finally {
      await close(restarted);
    }
  });

  it("rejects incomplete configuration instead of silently returning synthetic audio", () => {
    writeFileSync(manifest, JSON.stringify({ songs: entries.slice(0, 2) }));
    try {
      expect(() => loadSandboxLocalSongs(manifest)).toThrow("三首");
    } finally {
      writeFileSync(manifest, JSON.stringify({ songs: entries }));
    }
  });

  it("refuses a file replaced after startup rather than playing it under the old title", async () => {
    const song = loadSandboxLocalSongs(manifest)[2];
    const play = await fetch(
      `${upstreamOrigin}/__host/api.bilibili.com/x/player/wbi/playurl?bvid=${song.bvid}&cid=${song.aid + 10}`,
    );
    const data = (await play.json()) as { data: { dash: { audio: { baseUrl: string }[] } } };
    const source = new URL(data.data.dash.audio[0].baseUrl);
    writeFileSync(paths[2], Buffer.from("different local content"));
    const response = await fetch(`${upstreamOrigin}/__host/${source.host}${source.pathname}${source.search}`);
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain(directory);
  });
});
