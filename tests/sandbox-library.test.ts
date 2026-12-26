import { execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import { loadSandboxLocalSongs } from "../scripts/sandbox-bilibili/local-songs";
import { createSandboxBilibiliServer } from "../scripts/sandbox-bilibili/server";
import { prepareMusic } from "../scripts/sandbox-music.mjs";
import { DEMO_VIDEOS } from "../src/common/offline-demo-fixtures";

const bundled = resolve("scripts/sandbox-bilibili/music");
let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "biu-library-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const prepare = (args = {}) => prepareMusic({ dataRoot: "primary", bilibiliPort: 3010, ...args }, home);

it("首次启动提供同一套内置音频，切换目录后只记住已选文件，恢复内置不删除原件", async () => {
  const initial = loadSandboxLocalSongs(await prepare());
  expect(initial.map(s => s.title)).toEqual(["雨后站台", "橘色单车", "潮汐信笺"]);
  expect(initial.every(s => s.duration > 45 && s.artist === "Biu Studio")).toBe(true);
  const dir = join(home, "我的 音乐");
  mkdirSync(dir);
  const song = join(dir, "single.m4a");
  copyFileSync(initial[1].file, song);
  const custom = loadSandboxLocalSongs(await prepare({ musicPaths: [dir, song] }));
  expect(custom.map(s => s.bvid)).toEqual([initial[1].bvid]);
  copyFileSync(initial[0].file, join(dir, "later.m4a"));
  expect(await prepare({ musicMode: "synthetic" })).toBe("");
  expect(loadSandboxLocalSongs(await prepare())).toEqual(custom);
  expect(loadSandboxLocalSongs(await prepare({ dataRoot: "secondary" }))).toEqual(initial);
  await expect(prepare({ musicPaths: [join(dir, "missing.wav")] })).rejects.toThrow();
  expect(loadSandboxLocalSongs(await prepare())).toEqual(custom);
  await prepare({ musicMode: "builtin" });
  expect(loadSandboxLocalSongs(await prepare())).toEqual(initial);
  expect(loadSandboxLocalSongs(await prepare({ musicPaths: [song] }))).toEqual(custom);
});

it.each([1, 2, 31])("音源库有 %i 首时，模拟歌单数量不变，抽取不越界", async count => {
  const manifest = join(home, "songs.json");
  const songs = Array.from({ length: count }, (_, i) => {
    const file = join(home, i + ".m4a");
    writeFileSync(file, "sample " + i);
    return { file, artist: "Biu", duration: 40 + i, title: "歌曲" + i };
  });
  writeFileSync(manifest, JSON.stringify({ songs }));
  const server = createSandboxBilibiliServer({ musicManifest: manifest }).listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw Error();
    const api = "http://127.0.0.1:" + address.port + "/__host/api.bilibili.com/x/";
    const res = await fetch(api + "web-interface/ranking/v2");
    const result = (await res.json()) as { data: { list: { title: string }[] } };
    expect(result.data.list.map(entry => entry.title)).toEqual(DEMO_VIDEOS.map(v => v.title));
    if (count === 2) {
      const pick = async (session: string) => {
        const response = await fetch(api + "player/wbi/playurl?bvid=BV1DEMO00001&session=" + session);
        const result = (await response.json()) as { data: { dash: { duration: number } } };
        return result.data.dash.duration;
      };
      const playing = await pick("playing");
      const prefetch = await pick("prefetch.playing");
      expect(prefetch).not.toBe(playing);
      expect(await pick("manual.playing")).toBe(prefetch);
      expect(await pick("playing")).toBe(playing);
    }
    let previous = -1;
    for (let i = 0; i < 10; i++) {
      const play = await fetch(api + "player/wbi/playurl?bvid=" + DEMO_VIDEOS[i].bvid);
      const { data } = (await play.json()) as { data: { dash: { duration: number } } };
      const index = data.dash.duration - 40;
      expect(index).toBeGreaterThanOrEqual(0);
      expect(index).toBeLessThan(count);
      if (count > 1) expect(index).not.toBe(previous);
      previous = index;
    }
  } finally {
    server.close();
  }
});

it.skipIf(["ffmpeg", "ffprobe"].some(tool => spawnSync(tool, ["-version"]).status !== 0))(
  "混合格式自动转码，保留中文信息并复用缓存",
  async () => {
    for (const ext of ["mp3", "flac", "wav"]) {
      execFileSync("ffmpeg", [
        "-v",
        "error",
        "-i",
        join(bundled, "01.m4a"),
        "-t",
        "2",
        "-metadata",
        "title=雨声" + ext,
        "-metadata",
        "artist=演奏者",
        join(home, "test." + ext),
      ]);
    }
    const songs = loadSandboxLocalSongs(await prepare({ musicPaths: [home] }));
    expect(songs.map(song => song.title)).toEqual(["雨声flac", "雨声mp3", "雨声wav"]);
    expect(songs.every(song => song.artist === "演奏者" && song.file.endsWith(".m4a"))).toBe(true);
    expect(loadSandboxLocalSongs(await prepare())).toEqual(songs);
  },
);

it("合成音模式的匿名榜单首曲与播放详情使用同一分集和时长", async () => {
  const server = createSandboxBilibiliServer().listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw Error();
    const api = "http://127.0.0.1:" + address.port + "/__host/api.bilibili.com/x/web-interface/";
    const ranking = await fetch(api + "ranking/v2?rid=3&type=all");
    const { data } = (await ranking.json()) as { data: { list: { bvid: string; cid: number; duration: number }[] } };
    expect(data.list).toHaveLength(DEMO_VIDEOS.length);
    const first = data.list[0];
    const detail = await fetch(api + "view?bvid=" + first.bvid);
    expect(await detail.json()).toMatchObject({
      data: { bvid: first.bvid, pages: [{ cid: first.cid, duration: first.duration }] },
    });
  } finally {
    server.close();
  }
});
