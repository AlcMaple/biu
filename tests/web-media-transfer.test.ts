// @vitest-environment node
import { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { expect, it, vi } from "vitest";

import { createMediaPacer } from "../web-server/media-pacer";
import { measureTransfer } from "../web-server/media-transfer";

it("excludes backpressure from read gaps and counts pacing independently", () => {
  let now = 0;
  const stats = measureTransfer(() => now);
  const stream = new IncomingMessage(new Socket());
  stats.observe(stream);
  now = 50;
  stream.emit("data", Buffer.alloc(100));
  now = 60;
  stream.emit("pause");
  now = 5060;
  stream.emit("resume");
  stats.pace(4800);
  now = 5070;
  stream.emit("data", Buffer.alloc(200));
  now = 5500;
  stream.emit("data", Buffer.alloc(300));
  stream.emit("end");
  now = 6300;
  expect(stats.result()).toMatchObject({
    firstByteMs: 50,
    bytes: 600,
    readPausedMs: 5000,
    pacerWaitMs: 4800,
    maxReadGapMs: 430,
    elapsedMs: 6300,
  });
  stream.destroy();
});

it("cancels a pending pacing timer immediately and records only elapsed waiting", () => {
  vi.useFakeTimers();
  try {
    const waits: number[] = [];
    const pacer = createMediaPacer(1000, Date.now, ms => waits.push(ms));
    pacer.write(Buffer.alloc(18000));
    vi.advanceTimersByTime(100);
    pacer.destroy();
    expect(waits).toEqual([100]);
    vi.advanceTimersByTime(4000);
    expect(pacer.readableLength).toBe(0);
    expect(waits).toEqual([100]);
  } finally {
    vi.useRealTimers();
  }
});
