// 与 biu-align-server/src/lib/result.ts、submissions.ts、reports.ts 的返回结构对齐

interface AlignRequest {
  method: "GET" | "POST";
  path: string;
  body?: unknown;
}

// 传输层不抛业务错误：status + 原样的响应体交给渲染层，错误文案用服务端给的 error.message
interface AlignResponse {
  status: number;
  data: unknown;
}

interface AlignedLyricLine {
  /** 秒 */
  start: number;
  end?: number;
  text: string;
  words: { text: string; start: number; continuesWord?: true }[];
  score: number;
  repaired?: true;
  /** 同一句的译文 / 罗马音，不参与对齐，显示在这一行下面 */
  translation?: string;
  romanization?: string;
}

interface LyricsAlignment {
  alignerVersion: number;
  correctionOf?: { lyricsHash: string; createdAt: number };
  bvid: string;
  cid: string;
  lyricsHash: string;
  video: { title: string; part?: string; durationSec: number };
  lines: AlignedLyricLine[];
  quality: {
    // 对齐算法 2 版起才有；之前缓存下来的只有中文
    lang?: "zh" | "ja" | "ko" | "en";
    medianScore: number;
    lowScoreLines: number;
    repairedLines: number;
    timelineMatch?: number | null;
    // 原歌词的时间和音频对不上，已忽略、按纯文本对齐（只出现在管理员手动重跑 / 上传）
    timesIgnored?: true;
  };
  offsetSec: number;
  lrc: string;
  createdAt: number;
}

type AlignJobState = "queued" | "running" | "done" | "failed";

interface AlignLineEdit {
  index: number;
  omit?: true;
  startMs?: number;
  translation?: string;
  romanization?: string;
}

interface AlignDiagnostics {
  step: "prepare" | "download" | "decode" | "separate" | "align" | "verify" | "save" | "cache";
  lyricsHash: string;
  inputLines: number;
  durationSec?: number;
  cachedAt?: number;
  quality?: LyricsAlignment["quality"];
  availableMiB?: number;
  requiredMiB?: number;
}

interface AlignJobView {
  id: string | null;
  state: AlignJobState;
  stage?: "download" | "align";
  position?: number;
  alignment?: LyricsAlignment;
  error?: { code: string; message: string };
  diagnostics?: AlignDiagnostics;
  /** 管理员手动对齐的结果，还没发布 */
  draft?: true;
}

interface AlignDraft {
  lyricsHash: string;
  alignment: LyricsAlignment;
  createdAt: number;
}

// 结果不随任务返回：done 之后去「已识别歌词」读
interface ScreenJobView {
  id: string | null;
  state: AlignJobState;
  stage?: "download" | "recognize";
  position?: number;
  error?: { code: string; message: string };
}

type AlignSubmissionStatus = "pending" | "approved" | "rejected" | "withdrawn" | "superseded";

interface AlignSubmissionBrief {
  id: string;
  bvid: string;
  cid: string;
  mid: string;
  lyricsHash: string;
  title: string;
  status: AlignSubmissionStatus;
  note?: string;
  reason?: string;
  createdAt: number;
  reviewedAt?: number;
  lineCount: number;
}

/** 对所有人生效的版本从哪来：auto = 第一位听众自动对齐；upload = 用户上传后审核通过；admin = 管理员手动发布 */
type AlignPublishSource = "auto" | "upload" | "admin";

interface AlignPublished {
  alignment: LyricsAlignment | null;
  source: AlignPublishSource | null;
}

// 客户端自动识别出的歌词（未对齐），或五个渠道都查过确实没有的标记；v 是自动匹配算法版本
interface AlignRecognized {
  searching?: number;
  recognized: {
    lyrics: string;
    tLyrics: string | null;
    wordTimings?: NativeLyricsTiming["lines"];
    // screen = 识别自视频画面（用 AI 字幕校对过），subtitle = B 站 AI 字幕原文；这两种只由服务端的画面识别任务写入
    from: "netease" | "lrclib" | "qq" | "kugou" | "amll" | "screen" | "subtitle";
    /** 只有 screen 有：画面文字和字幕读音吻合度够高；false 时提示「可能有错字」 */
    confident?: boolean;
  } | null;
  missingUntil: number | null;
  v: number | null;
}

interface AlignSubmissionDetail {
  submission: AlignSubmissionBrief & { lines: { t: number | null; text: string }[] };
  /** 服务端还在对齐时为 null */
  alignment: LyricsAlignment | null;
  /** 对齐失败（歌词和音频对不上等）时有 */
  failure: { code: string; message: string } | null;
  current: LyricsAlignment | null;
  currentSource: AlignPublishSource | null;
}

type AlignReportStatus = "pending" | "resolved" | "dismissed";

/** original = 原文的时间轴；translation / romanization = 译文 / 罗马音的内容 */
type AlignReportTrack = "original" | "translation" | "romanization";

/** 「其他错误」的分类，和 biu-align-server 的 OTHER_TYPES 对齐 */
type AlignReportOtherType =
  | "timeline"
  | "lyrics"
  | "instrumental"
  | "title"
  | "audio"
  | "quality"
  | "sensitive"
  | "other";

interface AlignReport {
  id: string;
  bvid: string;
  cid: string;
  mid: string;
  lyricsHash: string;
  title: string;
  note: string;
  /** 老记录没有，按 original */
  track?: AlignReportTrack;
  /** text = 歌词文本错误，other = 其他错误；老记录没有，按 text */
  kind?: "text" | "other";
  otherType?: AlignReportOtherType;
  /** 用户改过的那一轨的完整歌词，一行一句；老记录没有 */
  corrected?: string;
  /** 只报一段时的起止行（从 1 数，含两端） */
  fromLine?: number;
  toLine?: number;
  /** 报错时那份是不是对所有人生效的版本；不是说明报错人自己换过歌词 */
  wasPublished: boolean;
  status: AlignReportStatus;
  reason?: string;
  /** 处理时同时下线了那份 */
  withdrawn?: boolean;
  createdAt: number;
  reviewedAt?: number;
}

interface AlignReportDetail {
  report: AlignReport;
  alignment: LyricsAlignment | null;
  current: LyricsAlignment | null;
  currentSource: AlignPublishSource | null;
  /** 同一份歌词重新对齐出的、还没发布的结果 */
  draft: LyricsAlignment | null;
  /** 服务器存着这份歌词的原文，审核页里就能重跑 */
  canRealign: boolean;
}

type FeedbackKind = "bug" | "feature";

interface FeedbackItem {
  id: string;
  mid: string;
  kind: FeedbackKind;
  content: string;
  appVersion: string;
  platform: string;
  status: "pending" | "done";
  reply?: string;
  createdAt: number;
  reviewedAt?: number;
}

interface ReplacementCandidate {
  pageCount?: number;
  bvid: string;
  aid?: number;
  cid?: string;
  title: string;
  duration: number;
  page?: number;
  partTitle?: string;
  ownerName?: string;
  lyricsHash?: string;
  approvedAt?: number;
  source?: "auto" | "admin" | "upload";
}
