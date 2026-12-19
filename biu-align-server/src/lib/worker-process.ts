import { type ChildProcess, spawn } from "node:child_process";

// Python 还会启动 ffmpeg / Demucs；只结束父进程会留下占满 CPU 的孤儿。
export const grouped = process.platform !== "win32";

export function stopWorker(child: ChildProcess) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (grouped) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
        console.error("[align] 终止进程组失败", (error as NodeJS.ErrnoException).code);
        child.kill("SIGKILL");
      }
    }
    return;
  }
  const kill = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  kill.once("error", () => child.kill("SIGKILL"));
  kill.once("exit", code => {
    if (code) child.kill("SIGKILL");
  });
}
