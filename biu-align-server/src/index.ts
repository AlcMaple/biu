// Biu 歌词时间轴对齐服务入口。部署约束：
//   - 单进程（任务队列、提交和报错写入的串行化都只在进程内有效）
//   - 只监听 127.0.0.1，由反代暴露到公网
import { rm } from "node:fs/promises";
import path from "node:path";

import { createApp } from "./app.js";
import { AlignmentCache, FailureCache } from "./lib/alignment-cache.js";
import { downloadAudio, downloadVideo, getVideoPage } from "./lib/bilibili.js";
import { config } from "./lib/config.js";
import { DraftStore, InputStore } from "./lib/drafts.js";
import { FeedbackStore } from "./lib/feedbacks.js";
import { decodeLocalAudio } from "./lib/local-audio.js";
import { mockDownloadAudio, mockDownloadVideo, mockGetVideoPage, mockRunScreen, mockRunWorker } from "./lib/mock.js";
import { AlignQueue } from "./lib/queue.js";
import { RecognizedStore } from "./lib/recognized.js";
import { Replacements } from "./lib/replacements.js";
import { ReportStore } from "./lib/reports.js";
import { ScreenQueue } from "./lib/screen-queue.js";
import { runScreen } from "./lib/screen-worker.js";
import { SubmissionStore } from "./lib/submissions.js";
import { runWorker } from "./lib/worker.js";

const mock = config.alignWorker === "mock";
const cache = new AlignmentCache(config.dataDir, mock ? "mock" : undefined);
const failures = new FailureCache(config.dataDir, mock ? "mock" : undefined);
const drafts = new DraftStore(config.dataDir, mock ? "mock" : undefined);
const inputs = new InputStore(config.dataDir, mock ? "mock" : undefined);
const submissions = new SubmissionStore(mock ? path.join(config.dataDir, "mock") : config.dataDir);
const sandboxOrigin = process.env.BIU_SANDBOX_UPSTREAM_ORIGIN;
const review =
  mock && sandboxOrigin
    ? await (await import("./lib/review-sandbox.js")).createReviewSandbox(sandboxOrigin, submissions, cache)
    : undefined;
const replacements = review ?? new Replacements(submissions, cache);
const pageWithEvidence = (bvid: string, cid: string) => getVideoPage(bvid, cid, view => replacements.remember(view));
const reports = new ReportStore(config.dataDir);
const feedbacks = new FeedbackStore(config.dataDir);
const recognized = new RecognizedStore(config.dataDir);
const queue = new AlignQueue({
  cache,
  failures,
  drafts,
  inputs,
  runWorker: mock ? mockRunWorker(config.mockDelayMs) : runWorker,
  getVideoPage: mock ? mockGetVideoPage : pageWithEvidence,
  downloadAudio: mock ? mockDownloadAudio : downloadAudio,
  decodeLocalAudio: (source, format, destination) =>
    decodeLocalAudio(source, format, destination, config.maxDurationSec),
  workDir: config.workDir,
  // 自动对齐成功就对所有人生效：用户是来听歌的，不会等审核；出错的由听众报错、管理员处理
  onAligned: async ({ origin, bvid, cid, lyricsHash }) => {
    if (origin === "auto") await submissions.publishIfEmpty({ bvid, cid, lyricsHash, source: "auto" });
  },
});
const screen = new ScreenQueue({
  recognized,
  runScreen: mock ? mockRunScreen(config.mockDelayMs) : runScreen,
  getVideoPage: mock ? mockGetVideoPage : pageWithEvidence,
  downloadVideo: mock ? mockDownloadVideo : downloadVideo,
  workDir: config.workDir,
});

// 私有任务不会跨重启恢复，异常退出留下的原音频和临时文件随启动清理。
await rm(path.join(config.workDir, "private-local-align"), { recursive: true, force: true });

const app = createApp({
  replacements,
  queue,
  cache,
  failures,
  drafts,
  inputs,
  submissions,
  reports,
  feedbacks,
  recognized,
  screen,
  rateLimitPerMinute: config.rateLimitPerMinute,
  corsOrigin: config.corsOrigin,
});
if (review)
  app.post("/__sandbox/review-reset", (req, res) => {
    if (!req.is("application/json") || req.headers.origin) return res.sendStatus(403);
    review.reset();
    return res.set("Cache-Control", "no-store").json({ ok: true });
  });
app.listen(config.port, "127.0.0.1", () => {
  console.log(`[biu-align-server] listening on http://127.0.0.1:${config.port}`);
  if (mock) console.warn("[biu-align-server] mock 模式：不访问 B 站、不跑 Python，对齐结果是假的，只用于开发");
  if (!config.adminMids.size) console.warn("[biu-align-server] ADMIN_MIDS 为空，提交的歌词没有人能审核");
});
