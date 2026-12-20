import { app } from "electron";
import log from "electron-log";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import PQueue from "p-queue";

import { collectStreamUrls } from "@shared/bilibili-stream";
import { waitForPlaybackSourceSwitch } from "@shared/playback-source-probe";

import type { FullMediaDownloadTask, MediaDownloadChunk } from "./types";

import { appSettingsStore } from "../../store";
import { sanitizeFilename } from "../../utils";
import { getAudioWebStreamUrl } from "../api/audio-stream-url";
import { getDashurl } from "../api/dash-url";
import {
  DownloadSourceError,
  describeDownloadRequestError,
  openDownloadRange,
  probeDownloadSource,
  stopsDownloadSourceFallback,
} from "./download-source";
import { convert } from "./ffmpeg-processor";
import { ensureDir, getStreamAudioBandwidth, isUrlValid, removeDirOrFile, sortAudio } from "./utils";

const ChunkSize = 10 * 1024 * 1024; // 10MB
const TempRootDir = path.join(os.tmpdir(), "biu-temp-downloader");

interface DownloadSources {
  type: MediaDownloadOutputFileType;
  urls: string[];
  nextIndex: number;
}

export class DownloadCore extends EventEmitter {
  public id: string;
  public title!: string;
  public cover?: string;
  public createdTime?: number;
  public bvid?: string;
  public cid?: string | number;
  public sid?: string | number;
  public outputFileType: MediaDownloadOutputFileType = "audio";
  public audioUrl?: string;
  public audioCodecs?: string;
  public audioBandwidth?: number;
  public audioTotalBytes: number = 0;
  public videoUrl?: string;
  public videoResolution?: string;
  public videoFrameRate?: string;
  public videoTotalBytes: number = 0;
  public totalBytes: number = 0;
  public downloadedBytes: number = 0;
  private mergedBytes: number = 0;
  public downloadProgress: number = 0;
  public mergeProgress: number = 0;
  public convertProgress: number = 0;
  public status: MediaDownloadStatus = "waiting";
  public fileName?: string;
  public saveDir: string;
  public tempDir: string = TempRootDir;
  public savePath?: string;
  public audioTempPath?: string;
  public videoTempPath?: string;
  public chunks: MediaDownloadChunk[] = [];
  public error?: string;
  public abortSignal?: AbortSignal;
  private sourceUrls?: Record<MediaDownloadOutputFileType, string[]>;
  private readonly unseekableSources = new Set<MediaDownloadOutputFileType>();
  private currentRun?: Promise<void>;

  constructor(task: FullMediaDownloadTask) {
    super();
    this.id = task.id;
    this.saveDir = appSettingsStore.get("appSettings.downloadPath") || app.getPath("downloads");
    Object.assign(this, task);
    this.tempDir = path.join(TempRootDir, this.id);
    if (!this.title.trim()) {
      this.title = `biu下载-${this.id}`;
    }
  }

  public async start(refreshSources = false): Promise<void> {
    await this.runWhenIdle(signal => this.runDownload(refreshSources, signal));
  }

  private async runWhenIdle(action: (signal?: AbortSignal) => Promise<void>) {
    const signal = this.abortSignal;
    const previousRun = this.currentRun;
    const run = (async () => {
      await previousRun;
      if (!signal?.aborted) await action(signal);
    })();
    this.currentRun = run;
    try {
      await run;
    } finally {
      if (this.currentRun === run) this.currentRun = undefined;
    }
  }

  private async runDownload(refreshSources: boolean, signal?: AbortSignal) {
    try {
      this.status = "downloading";
      this.emitUpdate();
      const sources = await this.getDownloadSources(refreshSources, signal);
      await ensureDir(this.tempDir);
      this.chunks = [];
      if (!sources.has("audio")) {
        this.audioUrl = undefined;
        this.audioCodecs = undefined;
        this.audioBandwidth = undefined;
        this.audioTotalBytes = 0;
      }
      for (const candidates of sources.values()) await this.selectDownloadSource(candidates, signal);

      if (this.audioTotalBytes > 0) {
        this.audioTempPath = path.join(this.tempDir, "audio.m4s");
      }
      if (this.outputFileType === "video") {
        this.videoTempPath = path.join(this.tempDir, "video.m4s");
      }
      for (;;) {
        signal?.throwIfAborted();
        const failed = await this.downloadChunks(signal);
        if (!failed) break;
        const candidates = sources.get(failed.type);
        if (!candidates || !(failed.error instanceof DownloadSourceError)) throw failed.error;
        this.logSourceError(failed.type, failed.type === "audio" ? this.audioUrl : this.videoUrl, failed.error);
        if (stopsDownloadSourceFallback(failed.error)) throw failed.error;
        await this.selectDownloadSource(candidates, signal, failed.error);
      }

      if (signal?.aborted) return;
      await this.mergeChunks(signal);
      if (signal?.aborted) return;
      await this.convertTempFileByFFmpeg(signal);
      if (signal?.aborted) return;

      this.status = "completed";
      this.emitUpdate();
    } catch (error) {
      if (
        this.status === "downloadPaused" ||
        this.status === "mergePaused" ||
        this.status === "convertPaused" ||
        signal?.aborted
      ) {
        return;
      }
      const failure = describeDownloadRequestError(error);
      this.logError("download error", failure);
      this.status = "failed";
      this.error = failure instanceof Error ? failure.message : String(failure);
      this.emitUpdate();
    }
  }

  public pause(): void {
    switch (this.status) {
      case "downloading":
        this.status = "downloadPaused";
        break;
      case "merging":
        this.status = "mergePaused";
        break;
      case "converting":
        this.status = "convertPaused";
        break;
      default:
        break;
    }
    this.emitUpdate();
  }

  public async resume() {
    await this.runWhenIdle(async signal => {
      try {
        if (this.status === "downloadPaused") {
          await this.runDownload(false, signal);
          return;
        }
        if (this.status !== "mergePaused" && this.status !== "convertPaused") return;
        if (this.status === "mergePaused") await this.mergeChunks(signal);
        if (signal?.aborted) return;
        await this.convertTempFileByFFmpeg(signal);
        if (signal?.aborted) return;
        this.status = "completed";
        this.emitUpdate();
      } catch (error) {
        if (signal?.aborted) return;
        this.logError("resume error", error);
        this.status = "failed";
        this.error = error instanceof Error ? error.message : String(error);
        this.emitUpdate();
      }
    });
  }

  public async cancel(): Promise<void> {
    this.removeAllListeners();
    await this.currentRun;
    this.chunks = [];
    await this.deleteChunkFiles();
    await this.deleteTempFiles();
  }

  private async fetchDownloadUrls(signal?: AbortSignal) {
    const urls = { audio: [] as string[], video: [] as string[] };
    if (this.sid) {
      const result = await getAudioWebStreamUrl(this.sid, signal);
      if (result.code !== 0) throw new Error(result.msg || "无法获取音频地址");
      if (result.data) {
        urls.audio = collectStreamUrls(undefined, result.data.cdns);
        this.audioCodecs = result.data.type === 3 ? "flac" : "aac";
        this.audioBandwidth = getStreamAudioBandwidth(result.data.type);
      }
    } else if (this.bvid && this.cid) {
      const result = await getDashurl({ bvid: this.bvid, cid: this.cid, fnval: 4048 }, signal);
      if (result.code !== 0) throw new Error(result.message || "无法获取下载地址");
      const dash = result.data?.dash;
      for (const track of [dash?.flac?.audio, dash?.dolby?.audio?.[0], sortAudio(dash?.audio ?? [])[0]]) {
        if (!track) continue;
        urls.audio = collectStreamUrls(track.baseUrl || track.base_url, track.backupUrl ?? track.backup_url);
        if (!urls.audio.length) continue;
        this.audioCodecs = track.codecs;
        this.audioBandwidth = track.bandwidth;
        break;
      }
      const video = dash?.video?.[0];
      if (this.outputFileType === "video" && video) {
        urls.video = collectStreamUrls(video.baseUrl || video.base_url, video.backupUrl ?? video.backup_url);
        this.videoResolution = `${video.width}*${video.height}`;
        const frameRate = video.frameRate || video.frame_rate;
        this.videoFrameRate = frameRate ? String(Math.floor(Number(frameRate))) : "";
      }
    }
    return urls;
  }

  private async getDownloadSources(refresh: boolean, signal?: AbortSignal) {
    const savedUrls = { audio: this.audioUrl, video: this.videoUrl };
    if (
      refresh ||
      !this.sourceUrls ||
      Object.values(this.sourceUrls)
        .flat()
        .some(url => !isUrlValid(url))
    ) {
      this.sourceUrls = await this.fetchDownloadUrls(signal);
    }
    if (this.outputFileType === "audio" && !this.sourceUrls.audio.length) throw new Error("无法获取音频地址");
    if (this.outputFileType === "video" && !this.sourceUrls.video.length) throw new Error("无法获取视频地址");

    const sources = new Map<MediaDownloadOutputFileType, DownloadSources>();
    for (const type of ["audio", "video"] as const) {
      const urls = this.sourceUrls[type];
      if (!urls.length) continue;
      const saved = savedUrls[type];
      // 暂停后优先回到原地址，手动重试则只使用本次重新获取的地址。
      const candidates =
        !refresh && saved && urls.includes(saved) ? [saved, ...urls.filter(url => url !== saved)] : urls;
      sources.set(type, { type, urls: candidates, nextIndex: 0 });
    }
    return sources;
  }

  private async selectDownloadSource(
    candidates: DownloadSources,
    signal?: AbortSignal,
    lastError?: DownloadSourceError,
  ) {
    const { type, urls } = candidates;
    while (candidates.nextIndex < urls.length) {
      if (candidates.nextIndex > 0) await waitForPlaybackSourceSwitch(signal);
      signal?.throwIfAborted();
      const url = urls[candidates.nextIndex++];
      let source: Awaited<ReturnType<typeof probeDownloadSource>>;
      try {
        source = await probeDownloadSource(url, signal);
      } catch (error) {
        signal?.throwIfAborted();
        if (!(error instanceof DownloadSourceError)) throw error;
        this.logSourceError(type, url, error);
        if (stopsDownloadSourceFallback(error)) throw error;
        lastError = error;
        continue;
      }

      const { size, ranged } = source;
      const previousUrl = type === "audio" ? this.audioUrl : this.videoUrl;
      const previousSize = type === "audio" ? this.audioTotalBytes : this.videoTotalBytes;
      if (previousUrl !== url || previousSize !== size) {
        // 分片来自不同地址时，大小相同也不能证明字节一致。
        const files = await fs.promises.readdir(this.tempDir);
        const partialFiles = files.filter(name => name.startsWith(`${type}.part`) || name === `${type}.m4s`);
        await Promise.all(partialFiles.map(name => removeDirOrFile(path.join(this.tempDir, name))));
      }

      if (type === "audio") {
        this.audioUrl = url;
        this.audioTotalBytes = size;
      } else {
        this.videoUrl = url;
        this.videoTotalBytes = size;
      }
      this.totalBytes = this.audioTotalBytes + this.videoTotalBytes;
      this.chunks = this.chunks.filter(chunk => chunk.type !== type);
      if (ranged) this.unseekableSources.delete(type);
      else this.unseekableSources.add(type);
      this.splitChunks({ type, totalSize: size, chunkSize: ranged ? ChunkSize : size });
      log.info("[download source] selected", { bvid: this.bvid, sid: this.sid, type, host: new URL(url).host, size });
      return;
    }
    const label = type === "audio" ? "音频" : "视频";
    throw new Error(`${label}线路均不可用${lastError ? `（${lastError.message}）` : ""}，请重试`);
  }

  private logSourceError(type: MediaDownloadOutputFileType, url: string | undefined, error: DownloadSourceError) {
    log.warn("[download source] failed", {
      bvid: this.bvid,
      sid: this.sid,
      type,
      host: url ? new URL(url).host : undefined,
      reason: error.message,
    });
  }

  private async convertTempFileByFFmpeg(signal?: AbortSignal) {
    if (this.outputFileType === "video" && (!this.videoTempPath || !fs.existsSync(this.videoTempPath))) {
      throw new Error("can't get video temp path");
    }

    this.status = "converting";
    this.emitUpdate();
    const sanitizedTitle = sanitizeFilename(this.title);
    this.fileName = `${sanitizedTitle}${this.getAudioExt()}`;
    if (this.outputFileType === "video") {
      this.fileName = `${sanitizedTitle}${this.getVideoExt()}`;
    }
    await ensureDir(this.saveDir);
    this.savePath = path.join(this.saveDir, this.fileName);
    const finalSavePath = await convert({
      outputFileType: this.outputFileType!,
      audioTempPath: this.audioTempPath,
      videoTempPath: this.videoTempPath,
      outputPath: this.savePath,
      onProgress: (percent: number) => {
        this.convertProgress = percent;
        this.emitUpdate();
      },
      signal,
    });
    this.savePath = finalSavePath;
    this.fileName = path.basename(finalSavePath);
    this.emitUpdate();
    await this.deleteTempFiles();
  }

  private async deleteChunkFiles() {
    await Promise.all(this.chunks.map(chunk => removeDirOrFile(path.join(this.tempDir!, chunk.name))));
  }

  private async deleteTempFiles() {
    await removeDirOrFile(this.tempDir!);
  }

  /**
   * 根据音频编码选择合适的文件扩展名
   */
  private getAudioExt() {
    if (this.audioCodecs?.toLowerCase().includes("flac")) {
      return ".flac";
    }
    if (this.audioCodecs?.toLowerCase().includes("mp3")) {
      return ".mp3";
    }
    return ".m4a";
  }

  private getVideoExt() {
    // 无损音频输出视频格式
    if (this.audioCodecs?.toLowerCase().includes("flac")) {
      return ".mkv";
    }
    return ".mp4";
  }

  private splitChunks({
    type,
    totalSize,
    chunkSize,
  }: {
    type: MediaDownloadOutputFileType;
    totalSize: number;
    chunkSize: number;
  }) {
    const chunksCount = Math.ceil(totalSize / chunkSize);

    for (let i = 0; i < chunksCount; i++) {
      const start = i * chunkSize;
      const end = Math.min((i + 1) * chunkSize - 1, totalSize - 1);
      this.chunks.push({
        type,
        name: `${type}.part${i + 1}`,
        start,
        end,
        done: false,
      });
    }
  }

  private async processDownload(chunk: MediaDownloadChunk, destPath: string, offset: number, signal: AbortSignal) {
    const { type, start, end } = chunk;
    const url = type === "audio" ? this.audioUrl : this.videoUrl;
    if (!url) throw new Error(`${type} url is missing`);
    const expectedSize = type === "audio" ? this.audioTotalBytes : this.videoTotalBytes;
    const { stream, size } = await openDownloadRange(url, start + offset, end, signal, expectedSize);
    if (size !== expectedSize) {
      stream.destroy();
      throw new DownloadSourceError("分段响应的文件大小发生变化");
    }

    let remaining = end - start - offset + 1;
    const checkLength = new Transform({
      transform: (buffer: Buffer, _, done) => {
        remaining -= buffer.length;
        if (remaining < 0) return done(new DownloadSourceError("分段响应超过请求大小"));
        this.downloadedBytes += buffer.length;
        this.updateDownloadProgress();
        done(null, buffer);
      },
      flush: done => done(remaining ? new DownloadSourceError("分段提前断开") : undefined),
    });

    try {
      await pipeline(stream, checkLength, fs.createWriteStream(destPath, { flags: offset > 0 ? "a" : "w" }), {
        signal,
      });
    } catch (error) {
      throw describeDownloadRequestError(error);
    }
  }

  private async downloadChunks(signal?: AbortSignal) {
    const queue = new PQueue({ concurrency: 5 });
    const attempt = new AbortController();
    const attemptSignal = signal ? AbortSignal.any([signal, attempt.signal]) : attempt.signal;
    const pendingChunks: { chunk: MediaDownloadChunk; chunkPath: string; currentSize: number }[] = [];
    this.downloadedBytes = 0;
    for (const chunk of this.chunks) {
      const chunkPath = path.join(this.tempDir, chunk.name);
      let currentSize = fs.existsSync(chunkPath) ? fs.statSync(chunkPath).size : 0;
      const expectedSize = chunk.end - chunk.start + 1;
      if (
        currentSize > expectedSize ||
        (currentSize > 0 && currentSize !== expectedSize && this.unseekableSources.has(chunk.type))
      ) {
        await removeDirOrFile(chunkPath);
        currentSize = 0;
      }
      this.downloadedBytes += currentSize;
      chunk.done = currentSize === expectedSize;
      if (!chunk.done) pendingChunks.push({ chunk, chunkPath, currentSize });
    }
    this.updateDownloadProgress();

    let failure: { type: MediaDownloadOutputFileType; error: unknown } | undefined;
    await Promise.all(
      pendingChunks.map(({ chunk, chunkPath, currentSize }) =>
        queue.add(async () => {
          if (attemptSignal.aborted) return;
          try {
            await this.processDownload(chunk, chunkPath, currentSize, attemptSignal);
            chunk.done = true;
          } catch (error) {
            if (!failure || (error instanceof DownloadSourceError && stopsDownloadSourceFallback(error))) {
              failure = { type: chunk.type, error };
            }
            attempt.abort();
          }
        }),
      ),
    );
    signal?.throwIfAborted();
    return failure;
  }

  private updateDownloadProgress() {
    this.downloadProgress = this.totalBytes ? Math.round((this.downloadedBytes / this.totalBytes) * 100) : 0;
    this.emitUpdate();
  }

  private async mergeChunks(signal?: AbortSignal) {
    this.status = "merging";
    this.mergedBytes = 0;
    if (this.audioTempPath && fs.existsSync(this.audioTempPath)) {
      const audioMergedSize = fs.statSync(this.audioTempPath).size;
      this.mergedBytes += audioMergedSize;
    }
    if (this.videoTempPath && fs.existsSync(this.videoTempPath)) {
      const videoMergedSize = fs.statSync(this.videoTempPath).size;
      this.mergedBytes += videoMergedSize;
    }
    this.mergeProgress = this.totalBytes ? Math.round((this.mergedBytes / this.totalBytes) * 100) : 0;
    this.emitUpdate();
    await this.mergeChunkByFileType("audio", this.audioTempPath!, signal);
    await this.mergeChunkByFileType("video", this.videoTempPath!, signal);
    signal?.throwIfAborted();
    await this.deleteChunkFiles();
    this.chunks = [];
  }

  private async mergeChunkByFileType(
    type: MediaDownloadOutputFileType,
    destPath: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const chunks = this.chunks.filter(chunk => chunk.type === type);
    if (chunks.length === 0) return;

    let startIndex = 0;

    // 检查已合并的文件大小，支持断点合并
    if (fs.existsSync(destPath)) {
      const stat = fs.statSync(destPath);
      const mergedSize = stat.size;
      let accumulatedSize = 0;

      for (let i = 0; i < chunks.length; i++) {
        const chunkSize = chunks[i].end - chunks[i].start + 1;
        if (mergedSize >= accumulatedSize + chunkSize) {
          // 该chunk已完整合并
          accumulatedSize += chunkSize;
          startIndex = i + 1;
        } else {
          // 该chunk部分合并或未合并，截断文件到上一个完整chunk的结束位置
          try {
            const fd = fs.openSync(destPath, "r+");
            fs.ftruncateSync(fd, accumulatedSize);
            fs.closeSync(fd);
          } catch {
            // 如果截断失败，可能需要重头合并，这里简单处理为从0开始（通过不设置startIndex）
            await removeDirOrFile(destPath);
            startIndex = 0;
          }
          break;
        }
      }
    }

    if (startIndex >= chunks.length) {
      // 全部合并完成
      return;
    }

    if (signal?.aborted) return;

    for (let i = startIndex; i < chunks.length; i++) {
      if (signal?.aborted) {
        return;
      }

      const chunk = chunks[i];
      const chunkPath = path.join(this.tempDir, chunk.name);

      const readStream = fs.createReadStream(chunkPath);
      readStream.on("data", dataChunk => {
        this.mergedBytes += dataChunk.length;
        this.mergeProgress = this.totalBytes ? Math.round((this.mergedBytes / this.totalBytes) * 100) : 0;
        this.emitUpdate();
      });

      await pipeline(readStream, fs.createWriteStream(destPath, { flags: "a" }), {
        signal,
      });
    }
  }

  private logError(title: string, error: unknown) {
    log.error(title, error);
    log.error("[download core]", {
      id: this.id,
      status: this.status,
      bvid: this.bvid,
      cid: this.cid,
      sid: this.sid,
      title: this.title,
      outputFileType: this.outputFileType,
      audioCodecs: this.audioCodecs,
      audioBandwidth: this.audioBandwidth,
      videoResolution: this.videoResolution,
      videoFrameRate: this.videoFrameRate,
      totalBytes: this.totalBytes,
      downloadedBytes: this.downloadedBytes,
      downloadProgress: this.downloadProgress,
      mergeProgress: this.mergeProgress,
      convertProgress: this.convertProgress,
      tempDir: this.tempDir,
      savePath: this.savePath,
    });
  }

  private emitUpdate() {
    this.emit("update", {
      id: this.id,
      status: this.status,
      audioCodecs: this.audioCodecs,
      audioBandwidth: this.audioBandwidth,
      videoResolution: this.videoResolution,
      videoFrameRate: this.videoFrameRate,
      totalBytes: this.totalBytes,
      downloadedBytes: this.downloadedBytes,
      downloadProgress: this.downloadProgress,
      mergeProgress: this.mergeProgress,
      convertProgress: this.convertProgress,
      savePath: this.savePath,
      error: this.error,
    });
  }
}
