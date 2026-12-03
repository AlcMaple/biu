import type { Session } from "electron";

import { expect, it, vi } from "vitest";

import { probePlaybackSource } from "../electron/network/playback-source-probe";

const source = "https://upos-sz-mirrorhwb.bilivideo.com/upgcxcode/01/02/03/01.m4s";

it("只在 Chromium 会话读取已校验 Range 的第一个字节", async () => {
  const fetch = vi.fn<Session["fetch"]>().mockResolvedValue(
    new Response(new Uint8Array([0]), {
      status: 206,
      headers: { "Content-Range": "bytes 0-0/100" },
    }),
  );
  await expect(probePlaybackSource({ fetch }, source)).resolves.toEqual({ httpStatus: 206, reachable: true });
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    source,
    expect.objectContaining({
      headers: { Range: "bytes=0-0" },
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      signal: expect.any(AbortSignal),
    }),
  );
});

it("拒绝非允许的地址、端口和路径，不发起请求", async () => {
  const fetch = vi.fn<Session["fetch"]>();
  const untrusted = [
    source.replace("https:", "file:"),
    source.replace(".bilivideo.com", ".example.net"),
    source.replace(".bilivideo.com", ".bilivideo.com:8080"),
    source.replace("/upgcxcode/", "/proxy/"),
    source.replace("https://", "https://user@example.org@"),
    "https://127.0.0.1/upgcxcode/track.m4s",
  ];
  for (const url of untrusted) await expect(probePlaybackSource({ fetch }, url)).resolves.toBeUndefined();
  expect(fetch).not.toHaveBeenCalled();
});

it.each([200, 412, 429, 503])("HTTP %i 的响应体直接取消，并保留状态码", async status => {
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({ cancel });
  const fetch = vi.fn<Session["fetch"]>().mockResolvedValue(new Response(body, { status }));
  await expect(probePlaybackSource({ fetch }, source)).resolves.toEqual({ httpStatus: status, reachable: false });
  expect(cancel).toHaveBeenCalledOnce();
});

it("拒绝起始位置对不上或没有收到首字节的 206", async () => {
  const fetch = vi
    .fn<Session["fetch"]>()
    .mockResolvedValueOnce(
      new Response(new Uint8Array([0]), { status: 206, headers: { "Content-Range": "bytes 1-1/100" } }),
    )
    .mockResolvedValueOnce(
      new Response(new Uint8Array(), { status: 206, headers: { "Content-Range": "bytes 0-0/100" } }),
    );
  for (const entry of [1, 2]) {
    await expect(probePlaybackSource({ fetch }, source)).resolves.toEqual({ httpStatus: 206, reachable: false });
    expect(fetch).toHaveBeenCalledTimes(entry);
  }
});

it("共用 Chromium 会话只能有一笔检查，上一笔结束满一秒才接收下一笔", async () => {
  vi.useFakeTimers();
  try {
    const first = Promise.withResolvers<Response>();
    const fetch = vi
      .fn<Session["fetch"]>()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(new Response(null, { status: 429 }));
    const shared = { fetch };
    const pending = probePlaybackSource(shared, source);
    await expect(probePlaybackSource(shared, source)).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);
    first.resolve(new Response(null, { status: 403 }));
    await pending;

    await vi.advanceTimersByTimeAsync(999);
    await expect(probePlaybackSource(shared, source)).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await expect(probePlaybackSource(shared, source)).resolves.toEqual({ httpStatus: 429, reachable: false });
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});
