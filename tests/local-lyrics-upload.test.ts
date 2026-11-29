// @vitest-environment node

import type { AddressInfo } from "node:net";

import { mkdtemp, rm, rmdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";

const settings = vi.hoisted(() => ({ localMusicDirs: [] as string[], alignServerUrl: "" }));

vi.mock("electron", () => ({ BrowserWindow: {}, dialog: {}, ipcMain: {}, session: {} }));
vi.mock("../electron/store", () => ({ appSettingsStore: { get: () => settings } }));

import { alignLocalSong } from "../electron/ipc/lyrics-align";

afterEach(() => vi.unstubAllEnvs());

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
    const confirm = vi.fn(async () => false);
    expect((await alignLocalSong({ audioUrl: pathToFileURL(other).href, lyrics }, confirm)).status).toBe(400);
    expect(confirm).not.toHaveBeenCalled();
    expect((await alignLocalSong({ audioUrl: pathToFileURL(file).href, lyrics }, confirm)).status).toBe(204);
    expect(received).toHaveLength(0);
    confirm.mockResolvedValue(true);
    const response = await alignLocalSong({ audioUrl: pathToFileURL(file).href, lyrics }, confirm);
    expect(confirm).toHaveBeenLastCalledWith("试听 & 符号.wav", `127.0.0.1:${port}`);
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
    expect((await alignLocalSong({ audioUrl: pathToFileURL(file).href, lyrics }, changeFile)).status).toBe(409);
    expect(received).toHaveLength(1);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await Promise.all([rm(file, { force: true }), rm(other, { force: true })]);
    await Promise.all([rmdir(library), rmdir(outside)]);
  }
});
