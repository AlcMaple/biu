import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { registerFancyPlayerThumbHandlers } from "../electron/ipc/api/fancy-player-thumb";
import { channel } from "../electron/ipc/channel";

const handlers = vi.hoisted(() => new Map<string, (event: unknown, input: unknown) => Promise<unknown>>());
vi.mock("electron", () => ({
  app: {},
  ipcMain: {
    handle: (name: string, handler: (event: unknown, input: unknown) => Promise<unknown>) =>
      handlers.set(name, handler),
  },
}));
vi.mock("electron-log", () => ({ default: { warn: vi.fn(), error: vi.fn() } }));

let folder: string;

beforeEach(async () => {
  folder = await fs.mkdtemp(path.join(os.tmpdir(), "biu-fancy-image-"));
  registerFancyPlayerThumbHandlers();
});

afterEach(async () => {
  await fs.rm(folder, { recursive: true, force: true });
});

const readImage = (input: unknown) => handlers.get(channel.fancyPlayer.readSourceFile)!(undefined, input);

it("reads an original PNG selected from disk", async () => {
  const original = await fs.readFile(path.join(process.cwd(), "public/pwa/favicon-192.png"));
  const image = path.join(folder, "cover.PNG");
  await fs.writeFile(image, original);
  expect(await readImage(image)).toEqual(new Uint8Array(original));
});

it("rejects unsupported file types and content that does not match the image extension", async () => {
  const notes = path.join(folder, "cover-notes.txt");
  const wrongFormat = path.join(folder, "cover.png");
  await fs.writeFile(notes, "Cover album notes");
  await fs.copyFile(notes, wrongFormat);
  await expect(readImage(notes)).resolves.toBeNull();
  await expect(readImage(wrongFormat)).resolves.toBeNull();
});
