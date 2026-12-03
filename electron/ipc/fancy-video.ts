import { app, dialog, ipcMain, type IpcMainInvokeEvent } from "electron";
import log from "electron-log";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import {
  type FancyVideoFailure,
  type FancyVideoPreparation,
  type FancyVideoRequest,
  type FancyVideoResult,
  fancyVideoBatchFrames,
  fancyVideoFps,
  fancyVideoMaxBatchBytes,
  fancyVideoSampleRate,
} from "@shared/fancy-video";

import type { IpcHandlerProps } from "./types";

import { getFfmpegPath, sanitizeFilename } from "../utils";
import { channel } from "./channel";
import { FancyVideoError, audioInputFormats, isFancyVideoSource, prepareFancyVideoAudio } from "./fancy-video-audio";
import { LocalAudioError, type ReadLocalFavorites } from "./local-audio";

const run = promisify(execFile);
const maxAudioSeconds = 20 * 60;
const ffmpegMessage = "导出需要支持 H.264 和 AAC 编码的完整版 FFmpeg，请在系统设置中配置 FFmpeg 路径";
const inputOptions = ["-protocol_whitelist", "file", "-format_whitelist", audioInputFormats];

interface ExportJob {
  id: string;
  abort: AbortController;
  scratch?: string;
  staging?: string;
  output?: string;
  preparation?: Promise<FancyVideoPreparation>;
  ending?: Promise<FancyVideoResult>;
  cleanup?: Promise<void>;
  encoder?: ChildProcess;
  encoded?: Promise<void>;
  expected: number;
  frames: number;
  writing: boolean;
  detach: () => void;
}

const failure = (message: string): FancyVideoFailure => ({ kind: "error", message });
const cancelled = { kind: "cancelled" } as const;

async function checkFfmpeg(signal: AbortSignal) {
  const executable = getFfmpegPath(true);
  if (!executable) throw new FancyVideoError(ffmpegMessage);
  try {
    const { stdout } = await run(executable, ["-hide_banner", "-encoders"], {
      signal,
      windowsHide: true,
      timeout: 6500,
    });
    if (/\bV\S*\s+libx264\s/m.test(stdout) && /\bA\S*\s+aac\s/m.test(stdout)) return executable;
  } catch {
    signal.throwIfAborted();
  }
  throw new FancyVideoError(ffmpegMessage);
}

function startEncoder(job: ExportJob, executable: string, audioPath: string, duration: number) {
  const encoder = spawn(
    executable,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-nostdin",
      "-y",
      "-protocol_whitelist",
      "pipe",
      "-f",
      "image2pipe",
      "-framerate",
      String(fancyVideoFps),
      "-c:v",
      "mjpeg",
      "-i",
      "pipe:0",
      ...inputOptions,
      "-i",
      audioPath,
      "-map",
      "0:v:0",
      "-map",
      "1:a:0",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-crf",
      "18",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-b:a",
      "256k",
      "-ar",
      "48000",
      "-ac",
      "2",
      "-movflags",
      "+faststart",
      "-t",
      String(duration),
      path.join(job.staging!, "preview.mp4"),
    ],
    { signal: job.abort.signal, stdio: ["pipe", "ignore", "pipe"], windowsHide: true },
  );
  let stderr = "";
  encoder.stderr.on("data", (bytes: Buffer) => {
    stderr = (stderr + bytes.toString()).slice(-4000);
  });
  encoder.stdin.on("error", () => {
    /* The process exit reports the encoder error. */
  });
  let processError: Error | undefined;
  encoder.on("error", error => {
    processError = error;
  });
  job.encoder = encoder;
  job.encoded = new Promise<void>((resolve, reject) => {
    encoder.once("close", code => {
      if (code === 0 && !processError) resolve();
      else {
        if (!job.abort.signal.aborted) log.warn("[fancy-video] encoding failed", code, stderr || processError?.name);
        reject(new FancyVideoError("MP4 编码中断，请检查 FFmpeg 与保存位置后再试"));
      }
    });
  });
  // A native failure can precede the next batch or finish request.
  void job.encoded.catch(() => undefined);
}

async function disposeFiles(directory: string | undefined, names: string[]) {
  if (!directory) return;
  try {
    await Promise.all(names.map(name => fs.rm(path.join(directory, name), { force: true })));
    await fs.rmdir(directory);
  } catch (error) {
    log.warn("[fancy-video] temporary file cleanup", error);
  }
}

async function prepare(
  job: ExportJob,
  request: FancyVideoRequest,
  props: IpcHandlerProps,
  readLocalFavorites: ReadLocalFavorites,
): Promise<FancyVideoPreparation> {
  const { signal } = job.abort;
  const executable = await checkFfmpeg(signal);
  const owner = props.getMainWindow();
  if (!owner) return cancelled;
  const title = sanitizeFilename(request.title).slice(0, 120) || "精美播放器";
  const selection = await dialog.showSaveDialog(owner, {
    title: "保存预览视频",
    defaultPath: path.join(app.getPath("downloads"), title + " - Biu.mp4"),
    filters: [{ name: "MP4 视频", extensions: ["mp4"] }],
  });
  if (selection.canceled || !selection.filePath) return cancelled;
  signal.throwIfAborted();
  // The native dialog confirms replacements for the exact path it returns.
  if (path.extname(selection.filePath).toLowerCase() !== ".mp4") {
    return failure("请选择以 .mp4 结尾的保存文件名");
  }
  job.output = selection.filePath;
  job.scratch = await fs.mkdtemp(path.join(os.tmpdir(), "biu-fancy-video-"));
  job.staging = await fs.mkdtemp(path.join(path.dirname(job.output), ".biu-fancy-video-"));
  const audioPath = path.join(job.scratch, "audio");
  const samplesPath = path.join(job.scratch, "analysis.f32");
  await prepareFancyVideoAudio(request.source, audioPath, readLocalFavorites, signal);
  try {
    await run(
      executable,
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-nostdin",
        ...inputOptions,
        "-i",
        audioPath,
        "-map",
        "0:a:0",
        "-vn",
        "-sn",
        "-dn",
        "-t",
        String(maxAudioSeconds + 1),
        "-ac",
        "1",
        "-ar",
        String(fancyVideoSampleRate),
        "-c:a",
        "pcm_f32le",
        "-f",
        "f32le",
        samplesPath,
      ],
      { signal, timeout: 90_000, windowsHide: true },
    );
  } catch {
    signal.throwIfAborted();
    throw new FancyVideoError("FFmpeg 无法解码这首歌的原音频，请确认音频文件完整");
  }
  const info = await fs.stat(samplesPath);
  const duration = info.size / Float32Array.BYTES_PER_ELEMENT / fancyVideoSampleRate;
  if (duration > maxAudioSeconds) throw new FancyVideoError("当前仅支持导出 20 分钟以内的歌曲");
  if (duration <= 0) throw new FancyVideoError("这首歌没有可导出的音频");
  const audio = await fs.readFile(samplesPath, { signal });
  job.expected = Math.ceil(duration * fancyVideoFps);
  startEncoder(job, executable, audioPath, duration);
  return { kind: "ready", audio: new Uint8Array(audio.buffer, audio.byteOffset, audio.byteLength), duration };
}

function errorResult(error: unknown, job: ExportJob): FancyVideoFailure | typeof cancelled {
  if (job.abort.signal.aborted) return cancelled;
  if (error instanceof FancyVideoError || error instanceof LocalAudioError) return failure(error.message);
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  log.warn("[fancy-video] export failed", code ?? "unexpected");
  if (code === "ENOSPC") return failure("保存位置的磁盘空间不足");
  if (code === "ENOENT" || code === "EACCES" || code === "EPERM")
    return failure("无法写入这个保存位置，请换一个文件夹");
  return failure("视频导出中断，请检查原音频与保存位置后再试");
}

export function registerFancyVideoHandlers(props: IpcHandlerProps, readLocalFavorites: ReadLocalFavorites) {
  let active: ExportJob | undefined;
  const owns = (event: IpcMainInvokeEvent) =>
    event.sender === props.getMainWindow()?.webContents && event.senderFrame === event.sender.mainFrame;
  const current = (event: IpcMainInvokeEvent, id: string) => (owns(event) && active?.id === id ? active : undefined);
  const dispose = (job: ExportJob) => {
    job.cleanup ??= (async () => {
      job.abort.abort();
      await Promise.allSettled([job.preparation, job.ending]);
      await Promise.allSettled([job.encoded]);
      await Promise.all([
        disposeFiles(job.scratch, ["audio", "analysis.f32"]),
        disposeFiles(job.staging, ["preview.mp4"]),
      ]);
      job.detach();
      if (active === job) active = undefined;
    })();
    return job.cleanup;
  };

  ipcMain.handle(
    channel.fancyVideo.prepare,
    async (event, request: FancyVideoRequest): Promise<FancyVideoPreparation> => {
      if (
        !owns(event) ||
        typeof request?.id !== "string" ||
        !/^[a-f0-9-]{36}$/i.test(request.id) ||
        typeof request.title !== "string" ||
        request.title.length > 1024 ||
        !isFancyVideoSource(request.source)
      ) {
        return failure("请先打开一首可播放的歌曲");
      }
      if (active) return failure("已有视频正在导出");
      const sender = event.sender;
      const destroy = () => {
        void dispose(job);
      };
      const job: ExportJob = {
        id: request.id,
        abort: new AbortController(),
        expected: 0,
        frames: 0,
        writing: false,
        detach: () => {
          sender.removeListener("destroyed", destroy);
          sender.removeListener("render-process-gone", destroy);
        },
      };
      active = job;
      sender.once("destroyed", destroy);
      sender.once("render-process-gone", destroy);
      job.preparation = prepare(job, request, props, readLocalFavorites);
      const result = await job.preparation.catch(error => errorResult(error, job));
      if (result.kind !== "ready") await dispose(job);
      return result;
    },
  );

  ipcMain.handle(channel.fancyVideo.write, async (event, id: string, data: Uint8Array, frames: number) => {
    const job = current(event, id);
    const input = job?.encoder?.stdin;
    if (
      !job ||
      !input ||
      job.abort.signal.aborted ||
      job.ending ||
      job.writing ||
      input.destroyed ||
      !Number.isInteger(frames) ||
      frames <= 0 ||
      frames > fancyVideoBatchFrames ||
      job.frames + frames > job.expected ||
      !(data instanceof Uint8Array) ||
      data.length < 4 ||
      data.length > fancyVideoMaxBatchBytes ||
      data[0] !== 0xff ||
      data[1] !== 0xd8
    )
      return false;
    job.writing = true;
    try {
      await new Promise<void>((resolve, reject) => input.write(data, error => (error ? reject(error) : resolve())));
      job.frames += frames;
      return true;
    } catch {
      return false;
    } finally {
      job.writing = false;
    }
  });

  ipcMain.handle(channel.fancyVideo.finish, async (event, id: string): Promise<FancyVideoResult> => {
    const job = current(event, id);
    if (
      !job?.encoder ||
      !job.encoded ||
      !job.output ||
      !job.staging ||
      job.writing ||
      job.ending ||
      job.frames !== job.expected
    ) {
      return failure("视频画面未完整生成，请重新导出");
    }
    const { output, staging, encoder, encoded } = job;
    job.ending = (async () => {
      encoder.stdin?.end();
      await encoded;
      job.abort.signal.throwIfAborted();
      await fs.rename(path.join(staging, "preview.mp4"), output);
      return { kind: "saved", path: output };
    })();
    const result = await job.ending.catch(error => errorResult(error, job));
    await dispose(job);
    return result;
  });

  ipcMain.handle(channel.fancyVideo.cancel, async (event, id: string) => {
    const job = current(event, id);
    if (job) await dispose(job);
  });
}
