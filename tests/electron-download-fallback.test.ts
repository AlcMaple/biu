import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { DownloadQueue } from "../electron/ipc/download/download-queue";

const { convert, getDashurl, settings, wait } = vi.hoisted(() => ({
  convert: vi.fn(),
  getDashurl: vi.fn(),
  settings: { downloadPath: "" },
  wait: vi.fn(),
}));

vi.mock("electron", () => ({ app: { getPath: () => settings.downloadPath } }));
vi.mock("electron-log", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../electron/store", () => ({
  appSettingsStore: { get: () => settings.downloadPath },
  mediaDownloadsStore: { store: {}, clear: vi.fn() },
}));
vi.mock("../electron/utils", () => ({ sanitizeFilename: (filename: string) => filename }));
vi.mock("../electron/ipc/api/dash-url", () => ({ getDashurl }));
vi.mock("../electron/ipc/api/audio-stream-url", () => ({ getAudioWebStreamUrl: vi.fn() }));
vi.mock("../electron/ipc/api/web-interface-view", () => ({ getWebInterfaceView: vi.fn() }));
vi.mock("../electron/ipc/download/ffmpeg-processor", () => ({ convert }));
vi.mock("@shared/playback-source-probe", () => ({ waitForPlaybackSourceSwitch: wait }));

const audio = Buffer.from("test-audio");
let queue: DownloadQueue;
let server: Server;
let origin: string;
let requests: string[];
let replies: Record<string, number | "reset">;

beforeEach(async () => {
  requests = [];
  replies = {};
  settings.downloadPath = await mkdtemp(path.join(os.tmpdir(), "biu-download-test-"));
  queue = new DownloadQueue(() => null);
  server = createServer((request, response) => {
    const url = new URL(request.url!, origin);
    const range = request.headers.range!;
    const key = `${url.pathname}${url.searchParams.get("generation") ?? ""} ${range}`;
    requests.push(key);
    const reply = replies[key];
    if (reply === "reset") {
      request.socket.destroy();
      return;
    }
    if (reply === 200) {
      response.writeHead(200, { "Content-Type": "audio/mp4", "Content-Length": audio.length }).end(audio);
      return;
    }
    if (reply) {
      response.writeHead(reply).end();
      return;
    }
    const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(range)!;
    const body = audio.subarray(Number(start), Number(end) + 1);
    response
      .writeHead(206, {
        "Content-Range": `bytes ${start}-${end}/${audio.length}`,
        "Content-Length": body.length,
      })
      .end(body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("test CDN did not start");
  origin = `http://127.0.0.1:${address.port}`;
  convert.mockImplementation(async ({ audioTempPath, outputPath }) => {
    expect(await readFile(audioTempPath)).toEqual(audio);
    return outputPath;
  });
  wait.mockImplementation(async () => {
    requests.push("wait");
  });
});

afterEach(async () => {
  await queue.clearTasks();
  await new Promise<void>(resolve => server.close(() => resolve()));
  await rm(settings.downloadPath, { recursive: true, force: true });
});

function playurl(generation: number, ...sources: string[]) {
  const urls = sources.map(source => `${origin}/${source}?generation=${generation}&deadline=4102444800`);
  return {
    code: 0,
    data: {
      dash: {
        audio: [{ id: 30280, codecs: "mp4a.40.2", bandwidth: 250664, baseUrl: urls[0], backupUrl: urls.slice(1) }],
      },
    },
  };
}

function addTask() {
  queue.addTask({ title: randomUUID(), bvid: "BV1Rs421c7gL", cid: 1548820988, outputFileType: "audio" });
  return queue.getTaskList()[0].id;
}

async function expectStatus(status: MediaDownloadStatus) {
  await vi.waitFor(() => expect(queue.getTaskList()[0]).toMatchObject({ status }));
}

it("串行尝试三条线路，换源后验证下载字节并进入转换", async () => {
  getDashurl.mockResolvedValue(playurl(1, "primary", "backup-a", "backup-b", "unused"));
  replies["/primary1 bytes=0-0"] = "reset";
  replies["/backup-a1 bytes=0-0"] = 403;
  addTask();
  await expectStatus("completed");
  expect(requests).toEqual([
    "/primary1 bytes=0-0",
    "wait",
    "/backup-a1 bytes=0-0",
    "wait",
    "/backup-b1 bytes=0-0",
    "/backup-b1 bytes=0-9",
  ]);
  expect(convert).toHaveBeenCalledTimes(1);
});

it("同一线路探测通过后传输遇到错误时继续切换", async () => {
  getDashurl.mockResolvedValue(playurl(1, "primary", "backup"));
  replies["/primary1 bytes=0-9"] = "reset";
  addTask();
  await expectStatus("completed");
  expect(requests).toEqual([
    "/primary1 bytes=0-0",
    "/primary1 bytes=0-9",
    "wait",
    "/backup1 bytes=0-0",
    "/backup1 bytes=0-9",
  ]);
});

it("支持只能整文件下载的媒体线路", async () => {
  getDashurl.mockResolvedValue(playurl(1, "primary", "unused"));
  replies["/primary1 bytes=0-0"] = 200;
  replies["/primary1 bytes=0-9"] = 200;
  addTask();
  await expectStatus("completed");
  expect(requests).toEqual(["/primary1 bytes=0-0", "/primary1 bytes=0-9"]);
});

it("全部失败后通过下载记录重试，用重新获取的签名地址", async () => {
  getDashurl
    .mockResolvedValueOnce(playurl(1, "primary", "backup"))
    .mockResolvedValueOnce(playurl(2, "primary", "backup"));
  replies["/primary1 bytes=0-0"] = 403;
  replies["/backup1 bytes=0-0"] = 404;
  const id = addTask();
  await expectStatus("failed");
  expect(queue.getTaskList()[0].error).toBe("音频线路均不可用（HTTP 404），请重试");
  queue.retryTask(id);
  await expectStatus("completed");
  expect(getDashurl).toHaveBeenCalledTimes(2);
  expect(requests).toEqual([
    "/primary1 bytes=0-0",
    "wait",
    "/backup1 bytes=0-0",
    "/primary2 bytes=0-0",
    "/primary2 bytes=0-9",
  ]);
});

it.each([412, 429, 503])("遇到 HTTP %s 时结束自动切换", async status => {
  getDashurl.mockResolvedValue(playurl(1, "primary", "backup"));
  replies["/primary1 bytes=0-0"] = status;
  addTask();
  await expectStatus("failed");
  expect(queue.getTaskList()[0].error).toContain(`HTTP ${status}`);
  expect(requests).toEqual(["/primary1 bytes=0-0"]);
});

it("在换源等待期间暂停时，取消下一条线路请求", async () => {
  getDashurl.mockResolvedValue(playurl(1, "primary", "backup"));
  replies["/primary1 bytes=0-0"] = 403;
  wait.mockImplementationOnce((signal: AbortSignal) => {
    requests.push("wait");
    return new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
  });
  const id = addTask();
  await vi.waitFor(() => expect(requests).toContain("wait"));
  queue.pauseTask(id);
  await expectStatus("downloadPaused");
  expect(requests).toEqual(["/primary1 bytes=0-0", "wait"]);
  expect(convert).not.toHaveBeenCalled();
});
