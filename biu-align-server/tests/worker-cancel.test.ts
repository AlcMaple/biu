import { spawn } from "node:child_process";
import { once } from "node:events";
import { it, expect, vi } from "vitest";

import { grouped, stopWorker } from "../src/lib/worker-process.js";

it.skipIf(!grouped)("取消实际进程组，父进程和模拟 Demucs 均退出", async () => {
  const times: number[] = [];
  for (let i = 0; i < 3; i++) {
    const child = spawn("/bin/sh", ["-c", "sleep 30 & echo $!; wait"], {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const closed = once(child, "close");
    try {
      const [line] = await once(child.stdout, "data");
      const pid = Number(String(line).trim());
      expect(pid).toBeGreaterThan(1);
      process.kill(pid, 0);
      const start = performance.now();
      stopWorker(child);
      await closed;
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { interval: 2 });
      times.push(Math.round(performance.now() - start));
    } finally {
      stopWorker(child);
    }
  }
  console.info("取消至父子进程退出(ms)", times);
});
