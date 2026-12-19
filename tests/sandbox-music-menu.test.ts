import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import type { SandboxMusicAction } from "../shared/sandbox";

import { loadSandboxLocalSongs } from "../scripts/sandbox-bilibili/local-songs";
import { createSandboxBilibiliServer } from "../scripts/sandbox-bilibili/server";
import { prepareMusic, stageMusic } from "../scripts/sandbox-music.mjs";

const options = { dataRoot: "test", bilibiliPort: 3010 };
const key = "test-music-control";
let home: string;
let server: Server;
let origin: string;
let selection: string[] | null;
let picked: SandboxMusicAction[];

async function start() {
  server = createSandboxBilibiliServer({
    musicManifest: await prepareMusic(options, home),
    musicControl: {
      key,
      stage: async action => {
        picked.push(action);
        if (action === "builtin") return stageMusic({ ...options, musicMode: action }, home);
        if (!selection) return null;
        return stageMusic({ ...options, musicPaths: selection }, home);
      },
    },
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw Error();
  origin = "http://127.0.0.1:" + address.port;
}

const stop = () => new Promise<void>(done => server.close(() => done()));
function request(body?: unknown, token = key) {
  return fetch(origin + "/__sandbox/music", {
    method: body ? "POST" : "GET",
    headers: { "Content-Type": "application/json", "x-biu-music-key": token },
    body: JSON.stringify(body),
  });
}
async function status(action?: SandboxMusicAction) {
  const response = await request(action && { action });
  expect(response.status).toBe(200);
  return response.json();
}
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "biu-menu-"));
  selection = null;
  picked = [];
  await start();
});
afterEach(async () => {
  if (server.listening) await stop();
  rmSync(home, { recursive: true, force: true });
});

it("切换文件、目录、恢复内置都跨重启保留，取消和失败不覆盖选择", async () => {
  const original = { source: "builtin", count: 3 };
  const single = { source: "custom", count: 1 };
  const folder = { source: "custom", count: 2 };
  expect(await status()).toEqual(original);
  const expectedDuration = loadSandboxLocalSongs(await prepareMusic(options, home))[1].duration;
  const dir = join(home, "自选");
  mkdirSync(dir);
  for (const name of ["01.m4a", "02.m4a"])
    copyFileSync(resolve("scripts/sandbox-bilibili/music", name), join(dir, name));
  selection = [join(dir, "02.m4a")];
  expect(await status("pick-music")).toEqual(single);
  const play = await fetch(origin + "/__host/api.bilibili.com/x/player/wbi/playurl?bvid=BV1DEMO00001");
  const result = (await play.json()) as { data: { dash: { duration: number } } };
  expect(result.data.dash.duration).toBe(expectedDuration);
  selection = null;
  expect(await status("pick-folder")).toEqual({ ...single, cancelled: true });
  selection = [join(dir, "missing.mp3")];
  const failed = await request({ action: "pick-music" });
  expect(failed.status).toBe(422);
  expect(await failed.text()).not.toContain(home);
  expect(await status()).toEqual(single);
  await stop();
  await start();
  expect(await status()).toEqual(single);
  selection = [dir];
  expect(await status("pick-folder")).toEqual(folder);
  await stop();
  await start();
  expect(await status()).toEqual(folder);
  expect(await status("builtin")).toEqual(original);
  await stop();
  await start();
  expect(await status()).toEqual(original);
});

it("未通过本机控制面或由网页指定文件路径时，不打开选择器", async () => {
  expect((await request({ action: "pick-music" }, "bad")).status).toBe(403);
  expect((await request({ action: "pick-folder", path: home })).status).toBe(400);
  expect((await request({ action: "unknown" })).status).toBe(400);
  expect(picked).toEqual([]);
});
