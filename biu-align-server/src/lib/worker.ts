import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { LyricLine } from "./lyrics.js";
import type { WorkerOutput } from "./result.js";

import { config } from "./config.js";
import { AlignError, isAlignErrorCode, isStorageFull } from "./errors.js";
import { readJson } from "./json-file.js";
import { grouped, stopWorker } from "./worker-process.js";

// src/lib 和 dist/lib 都在包根下两层
const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../worker/align.py");

// looseTimes：歌词的时间不一定可信（管理员手动重跑、上传），对不上时 worker 改按纯文本对齐，而不是判成「歌词对不上」
export type RunWorker = (
  audio: string,
  lines: LyricLine[],
  workdir: string,
  opts?: { looseTimes?: boolean; signal?: AbortSignal },
) => Promise<WorkerOutput>;

export function workerFailure(code: number, text: string) {
  if (isStorageFull(text)) return new AlignError("STORAGE_FULL");
  const m = /ALIGN_ERROR (\w+) ?(.*)/.exec(text);
  if (m && isAlignErrorCode(m[1])) return new AlignError(m[1], m[2]);
  // 未分类的崩溃只把 stderr 尾部带进服务端日志，不给客户端返回路径和上游地址。
  return new AlignError("ALIGN_FAILED", `worker 退出码 ${code}：${text.trim().split("\n").slice(-5).join(" | ")}`);
}

export const runWorker: RunWorker = async (audio, lines, workdir, opts) => {
  const lyricsFile = path.join(workdir, "lyrics.json");
  const outFile = path.join(workdir, "out.json");
  await writeFile(
    lyricsFile,
    JSON.stringify(lines.map(l => ({ t: l.t, text: l.tag ? l.text.slice(l.tag.length) : l.text }))),
  );
  const stderr: string[] = [];
  const code = await new Promise<number | "timeout">((resolve, reject) => {
    const signal = opts?.signal;
    signal?.throwIfAborted();
    const child = spawn(config.pythonBin, [SCRIPT, audio, lyricsFile, outFile, workdir], {
      detached: grouped,
      stdio: ["ignore", "ignore", "pipe"],
      // 模型权重缓存在部署用户的 ~/.cache/torch，worker 继承同一个 HOME
      env: {
        ...process.env,
        PYTHONUNBUFFERED: "1",
        BIU_ALIGN_CLEAN_INTERMEDIATES: "1",
        ...(opts?.looseTimes ? { BIU_ALIGN_LOOSE_TIMES: "1" } : {}),
      },
    });
    const abort = () => stopWorker(child);
    signal?.addEventListener("abort", abort, { once: true });
    child.once("close", () => signal?.removeEventListener("abort", abort));
    const timer = setTimeout(() => {
      stopWorker(child);
      resolve("timeout");
    }, config.jobTimeoutMs);
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr.push(chunk);
      if (stderr.length > 200) stderr.shift();
    });
    child.on("error", err => {
      clearTimeout(timer);
      reject(new AlignError("ALIGN_FAILED", `无法启动 ${config.pythonBin}：${err.message}`));
    });
    child.on("close", exitCode => {
      clearTimeout(timer);
      resolve(exitCode ?? 1);
    });
  });
  if (code === "timeout") throw new AlignError("ALIGN_TIMEOUT");
  if (code !== 0) throw workerFailure(code, stderr.join(""));
  const out = await readJson<WorkerOutput>(outFile);
  if (!out?.lines) throw new AlignError("ALIGN_FAILED", "worker 没有写出结果");
  return out;
};
