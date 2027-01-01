// @vitest-environment node

import type { AddressInfo } from "node:net";

import { mkdtemp, realpath, rm, rmdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";

import { StoreNameMap } from "@shared/store";

const settings = vi.hoisted(() => ({ localMusicDirs: [] as string[], alignServerUrl: "" }));
const desktop = vi.hoisted(() => ({
  mid: 0,
  root: "",
  paths: new Map<string, Record<string, string>>(),
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  showMessageBox: vi.fn(),
}));

vi.mock("electron", () => ({
  BrowserWindow: { fromWebContents: () => ({}) },
  dialog: { showMessageBox: desktop.showMessageBox },
  ipcMain: { handle: (name: string, handler: (...args: unknown[]) => unknown) => desktop.handlers.set(name, handler) },
  session: {},
}));
vi.mock("../electron/store", () => ({
  appSettingsStore: { get: () => settings },
  userStore: { get: (key: string) => (key === "mid" ? desktop.mid : Boolean(desktop.mid)) },
  legacyPlaylistSyncMeta: { store: {} },
  playlistSyncBackupsStore: { store: {} },
  localAudioUrlsStore: desktop.paths,
  get localDataPath() {
    return desktop.root;
  },
}));

import { channel } from "../electron/ipc/channel";
import { localMusicFileId } from "../electron/ipc/local-music";
import { alignLocalSong, registerLyricsAlignHandlers } from "../electron/ipc/lyrics-align";

afterEach(() => {
  vi.unstubAllEnvs();
  desktop.mid = 0;
  desktop.handlers.clear();
  desktop.paths.clear();
  desktop.showMessageBox.mockReset();
  settings.localMusicDirs = [];
});

it("sends only the confirmed library file to the configured alignment endpoint", async () => {
  const received: { url?: string; body: Buffer; auth?: string; format?: string | string[] }[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    received.push({
      url: req.url,
      body: Buffer.concat(chunks),
      auth: req.headers.authorization,
      format: req.headers["x-biu-audio-format"],
    });
    res.writeHead(202, { "content-type": "application/json" }).end('{"id":"job","state":"queued"}');
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  settings.alignServerUrl = `http://127.0.0.1:${port}/api`;
  const library = await mkdtemp(path.join(os.tmpdir(), "biu-local-align-library-"));
  const outside = await mkdtemp(path.join(os.tmpdir(), "biu-local-align-outside-"));
  const file = path.join(library, "试听 & 符号.wav");
  const other = path.join(outside, "另一首.wav");
  const bytes = Buffer.from([1, 4, 0, 255]);
  const lyrics = "[00:01.00]音频测试";
  settings.localMusicDirs = [library];
  vi.stubEnv("BIU_ALIGN_TOKEN", "synthetic-test-token");
  try {
    await Promise.all([writeFile(file, bytes), writeFile(other, bytes)]);
    const readFavorites = vi.fn(async () => ({}));
    const confirm = vi.fn(async () => false);
    expect((await alignLocalSong({ audioUrl: pathToFileURL(other).href, lyrics }, confirm, readFavorites)).status).toBe(
      400,
    );
    expect(confirm).not.toHaveBeenCalled();
    const request = { audioUrl: pathToFileURL(file).href, lyrics };
    expect((await alignLocalSong(request, confirm, readFavorites)).status).toBe(204);
    expect(received).toHaveLength(0);
    confirm.mockResolvedValue(true);
    const response = await alignLocalSong(request, confirm, readFavorites);
    expect(confirm).toHaveBeenLastCalledWith(await realpath(file), `127.0.0.1:${port}`);
    expect(readFavorites).not.toHaveBeenCalled();
    expect(response).toMatchObject({ status: 202, data: { id: "job", state: "queued" } });
    expect(received).toEqual([
      {
        url: "/api/align/local-jobs",
        auth: "Bearer synthetic-test-token",
        format: "wav",
        body: Buffer.concat([Buffer.from(lyrics), bytes]),
      },
    ]);
    const changeFile = async () => {
      await writeFile(file, Buffer.concat([bytes, bytes]));
      return true;
    };
    expect((await alignLocalSong(request, changeFile, readFavorites)).status).toBe(409);
    expect(received).toHaveLength(1);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await Promise.all([rm(file, { force: true }), rm(other, { force: true })]);
    await Promise.all([rmdir(library), rmdir(outside)]);
  }
});

it("uploads the exact saved local song through desktop IPC with an empty music library", async () => {
  desktop.root = await mkdtemp(path.join(os.tmpdir(), "biu-align-favorites-"));
  desktop.mid = 42;
  vi.stubEnv("ELECTRON_OVERRIDE_DIST_PATH", desktop.root);
  vi.stubEnv("BIU_ALIGN_TOKEN", "synthetic-test-token");
  const audio = Buffer.from([1, 4, 0, 255]);
  const lyrics = "[00:01.00]音频测试";
  const received: Buffer[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    received.push(Buffer.concat(chunks));
    res.writeHead(202, { "content-type": "application/json" }).end('{"id":"favorite-job","state":"queued"}');
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  settings.alignServerUrl = `http://127.0.0.1:${port}/api`;
  try {
    const { registerStoreHandlers } = await import("../electron/ipc/store");
    const readFavorites = registerStoreHandlers();
    registerLyricsAlignHandlers(readFavorites);
    const invoke = (name: string, ...args: unknown[]) => desktop.handlers.get(name)!({ sender: {} }, ...args);
    const file = path.join(desktop.root, "はじまる & ウェルカム.wav");
    const other = path.join(desktop.root, "其他歌曲.wav");
    await Promise.all([writeFile(file, audio), writeFile(other, Buffer.alloc(audio.length, 2))]);
    const canonical = await realpath(file);
    const audioUrl = `file://${file.replace(/\\/g, "/")}`;
    const favorite = {
      type: 12,
      rid: localMusicFileId(canonical),
      title: "已收藏",
      audioUrl,
      fav_time: 1,
    };
    const otherUrl = pathToFileURL(other).href;
    const saveFavorites = (item: typeof favorite & { source?: "local" | "online" }) =>
      invoke(channel.store.set, StoreNameMap.LocalFavItems, { folderItems: { "-1": [item] } }, 42);
    const align = (url: string) => invoke(channel.lyrics.alignLocalSong, { audioUrl: url, lyrics });

    await saveFavorites(favorite);
    expect(await align(otherUrl)).toMatchObject({ status: 400 });
    desktop.mid = 99;
    expect(await align(audioUrl)).toMatchObject({ status: 400 });
    desktop.mid = 42;
    await saveFavorites({ ...favorite, source: "online" });
    expect(await align(audioUrl)).toMatchObject({ status: 400 });
    await saveFavorites({ ...favorite, audioUrl: otherUrl });
    expect(await align(otherUrl)).toMatchObject({ status: 400 });
    expect(desktop.showMessageBox).not.toHaveBeenCalled();

    await saveFavorites(favorite);
    desktop.showMessageBox.mockResolvedValueOnce({ response: 0 });
    expect(await align(audioUrl)).toMatchObject({ status: 204 });
    desktop.showMessageBox.mockImplementationOnce(async () => {
      desktop.mid = 99;
      return { response: 1 };
    });
    expect(await align(audioUrl)).toMatchObject({ status: 409 });
    expect(received).toHaveLength(0);

    desktop.mid = 42;
    await saveFavorites({ ...favorite, source: "local" });
    desktop.showMessageBox.mockResolvedValueOnce({ response: 1 });
    expect(await align(audioUrl)).toMatchObject({ status: 202, data: { id: "favorite-job" } });
    expect(desktop.showMessageBox).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ detail: expect.stringContaining(canonical) }),
    );
    expect(received).toEqual([Buffer.concat([Buffer.from(lyrics), audio])]);

    desktop.paths.set("42", { [favorite.rid]: audioUrl });
    await invoke(
      channel.store.set,
      StoreNameMap.LocalFavItems,
      {
        folderItems: { "-2": [{ ...favorite, audioUrl: undefined, source: "local" }] },
      },
      42,
    );
    expect(await align(otherUrl)).toMatchObject({ status: 400 });
    const { resolveLocalAudioFile } = await import("../electron/ipc/local-audio");
    await expect(resolveLocalAudioFile(audioUrl, readFavorites, 1024, "对齐")).resolves.toMatchObject({
      file: canonical,
      fromFavorite: true,
    });

    await rm(file);
    expect(await align(audioUrl)).toMatchObject({
      status: 400,
      data: { error: { message: "无法读取原音频，请检查文件是否已移动或删除" } },
    });
    expect(desktop.showMessageBox).toHaveBeenCalledTimes(3);
    expect(received).toHaveLength(1);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(desktop.root, { recursive: true, force: true });
  }
});
