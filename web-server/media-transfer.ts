import type { IncomingMessage } from "node:http";

export function measureTransfer(now = () => performance.now()) {
  const start = now();
  let first: number | undefined;
  let last = start;
  let bytes = 0;
  let paused = false;
  let readEnd: number | undefined;
  let pausedMs = 0;
  let gapMs = 0;
  let maxGapMs = 0;
  let pacedMs = 0;
  let upstreamAborted = false;
  let ended = false;

  function tick() {
    const time = now();
    if (paused) pausedMs += time - last;
    else if (first !== undefined) gapMs += time - last;
    last = time;
    return time;
  }

  return {
    observe(stream: IncomingMessage, signal?: AbortSignal) {
      // 只在管道已接好后观察数据；暂停读取期间无法推断节点是否断流。
      stream.on("pause", () => {
        if (!ended) {
          tick();
          paused = true;
        }
      });
      stream.on("resume", () => {
        if (!ended) {
          tick();
          paused = false;
        }
      });
      stream.prependListener("data", (chunk: Buffer) => {
        const time = tick();
        first ??= time;
        bytes += chunk.length;
        maxGapMs = Math.max(maxGapMs, gapMs);
        gapMs = 0;
      });
      stream.once("end", () => {
        readEnd = tick();
        ended = true;
      });
      stream.prependOnceListener("aborted", () => {
        upstreamAborted = !signal?.aborted;
      });
    },
    pace(ms: number) {
      pacedMs += ms;
    },
    result() {
      if (!ended) tick();
      return {
        bytes,
        readWindowMs: first === undefined ? 0 : Math.max(0, Math.round((readEnd ?? last) - first - pausedMs)),
        firstByteMs: first === undefined ? null : Math.round(first - start),
        elapsedMs: Math.round(now() - start),
        readPausedMs: Math.round(pausedMs),
        pacerWaitMs: Math.round(pacedMs),
        maxReadGapMs: Math.round(Math.max(maxGapMs, gapMs)),
        upstreamAborted,
      };
    },
  };
}

export type MediaTransfer = ReturnType<typeof measureTransfer>;
