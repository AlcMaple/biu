import type { NextFunction, Request, Response } from "express";

// 每种失败给出用户能据此行动的文案，不做统一兜底：被 B 站限流、歌词不对、服务器出错，用户该做的事完全不同，
// 统一说「网络请求失败」会让人反复手动重试，反而把限流打得更狠（AGENTS.md「错误处理」）。
const CATALOG = {
  IDLE_INTERRUPTED: [409, "已让出后台任务"],
  INDEX_UNAVAILABLE: [503, "推荐索引暂不可用"],
  CHECK_UNKNOWN: [502, "暂时无法核实 B 站返回的信息，请稍后再试"],
  VIDEO_DELETED: [404, "该投稿已删除"],
  PART_REQUIRED: [409, "该投稿包含多个分 P，请选择明确的分 P"],
  SEARCH_EXPIRED: [409, "搜索结果已过期，请重新搜索"],

  BAD_REQUEST: [400, "请求参数不对"],
  UNAUTHORIZED: [401, "登录已过期，请重新登录 B 站后再试"],
  FORBIDDEN: [403, "只有审核员可以做这个操作"],
  LYRICS_EMPTY: [422, "歌词去掉制作人员信息和空行后是空的，没法对齐"],
  LYRICS_TOO_LONG: [422, "歌词太长了（超过 300 行或 2 万字），请检查是不是粘贴了多首"],
  LYRICS_UNSUPPORTED: [422, "暂时只支持中文、日语、韩语和英语歌词，其他语言还在做"],
  LYRICS_MISMATCH: [422, "歌词和这首歌的音频对不上，可能不是这首歌的歌词，或者是另一个版本"],
  AUDIO_TOO_SHORT: [422, "歌词比音频还长，可能不是这首歌的歌词"],
  LOCAL_AUDIO_TOO_LARGE: [413, "本地音频超过 60 MB，暂不支持对齐"],
  LOCAL_AUDIO_TOO_LONG: [422, "本地音频超过服务允许的时长，暂不支持对齐"],
  LOCAL_AUDIO_INVALID: [422, "无法读取这份本地音频，请确认文件可以正常播放"],
  LOCAL_AUDIO_BUSY: [429, "本地音频对齐队列已满，或你已有任务正在处理，请稍后再试"],
  LOCAL_AUDIO_UNAVAILABLE: [503, "对齐服务器尚未配置本地音频解码"],
  VIDEO_NOT_FOUND: [404, "找不到这个投稿或分 P，可能已被删除或设为仅自己可见"],
  VIDEO_TOO_LONG: [422, "投稿超过 10 分钟，暂不做歌词对齐"],
  BILIBILI_UNAVAILABLE: [503, "B 站服务暂时出错，已停止后台请求"],
  BILIBILI_RATE_LIMITED: [503, "B 站暂时限制了服务器的访问，请过半小时再试，连续重试会延长限制"],
  AUDIO_PCDN_ONLY: [503, "B 站这次只给了不稳定的 PCDN 节点，请过一会儿再试"],
  AUDIO_DOWNLOAD_FAILED: [502, "从 B 站下载音频失败，请过一会儿再试"],
  VIDEO_PCDN_ONLY: [503, "视频画面下载失败，暂时无法识别歌词。"],
  VIDEO_DOWNLOAD_FAILED: [502, "视频画面下载失败，暂时无法识别歌词。"],
  SCREEN_UNSUPPORTED: [501, "这台对齐服务器不支持从视频画面识别歌词"],
  SCREEN_FAILED: [500, "服务器识别视频画面时出错，已记录，请稍后再试"],
  SCREEN_TIMEOUT: [504, "识别视频画面超时，服务器可能太忙，请稍后再试"],
  SEPARATION_FAILED: [500, "服务器分离人声时出错，已记录，请稍后再试"],
  AUDIO_DECODE_FAILED: [500, "服务器未能解码音频，尚未开始核对歌词"],
  STORAGE_FULL: [507, "对齐服务器磁盘空间不足，原歌词仍可使用。请在释放空间后再试"],
  ALIGNMENT_CHANGED: [409, "这份歌词已更新或已下线，请重新打开修订窗口核对"],
  INVALID_LINE_TIME: [422, "校时后超出了歌曲范围或与相邻歌词重叠，请调整时间"],
  INVALID_CORRECTION: [422, "请检查修订内容，至少保留一行歌词并做出有效修改"],
  ALIGN_FAILED: [500, "服务器对齐时出错，已记录，请稍后再试"],
  ALIGN_TIMEOUT: [504, "对齐超时，服务器可能太忙，请稍后再试"],
  RATE_LIMITED: [429, "请求太频繁了，请稍等一下"],
  JOB_NOT_FOUND: [404, "找不到这个对齐任务，可能服务器重启过，请重新提交"],
  ALIGNMENT_NOT_READY: [409, "这份歌词还没对齐完成，等对齐完再操作"],
  ALIGNMENT_WITHDRAWN: [422, "这份歌词的时间轴被确认有误，已经下线；可以上传正确的歌词"],
  INPUT_UNAVAILABLE: [
    409,
    "服务器上没存这份歌词的原文（对齐得比较早），请播放这首，在歌词区菜单里「重新对齐当前歌词」",
  ],
  ALREADY_APPROVED: [409, "这份歌词已经是这首歌正在使用的版本"],
  SUBMISSION_NOT_FOUND: [404, "找不到这条提交"],
  SUBMISSION_NOT_PENDING: [409, "这条提交已经处理过了"],
  REJECT_REASON_REQUIRED: [400, "打回时要写原因，上传者会看到"],
  REPORT_NOT_FOUND: [404, "找不到这条报错"],
  REPORT_NOT_PENDING: [409, "这条报错已经处理过了"],
  FEEDBACK_NOT_FOUND: [404, "找不到这条反馈"],
  FEEDBACK_NOT_PENDING: [409, "这条反馈已经处理过了"],
} as const satisfies Record<string, readonly [number, string]>;

export type AlignErrorCode = keyof typeof CATALOG;

export class AlignError extends Error {
  constructor(
    readonly code: AlignErrorCode,
    detail?: string,
  ) {
    super(detail ?? CATALOG[code][1]);
  }

  get status() {
    return CATALOG[this.code][0];
  }

  get userMessage() {
    return CATALOG[this.code][1];
  }

  toJSON() {
    return { code: this.code, message: this.userMessage };
  }
}

export const isAlignErrorCode = (code: string): code is AlignErrorCode => code in CATALOG;

export const isStorageFull = (error: unknown) =>
  ["ENOSPC", "EDQUOT"].includes((error as NodeJS.ErrnoException | undefined)?.code ?? "") ||
  /No space left on device|Disk quota exceeded|\[Errno (28|122)\]/i.test(String(error));

// Express 靠「4 个参数」认出错误处理中间件，_next 用不到也不能删
// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction): void {
  if (!(err instanceof AlignError) && isStorageFull(err)) err = new AlignError("STORAGE_FULL");
  if (err instanceof AlignError) {
    if (err.status >= 500) console.error(`[${err.code}]`, err.message);
    res.status(err.status).json({ error: err.toJSON() });
    return;
  }
  // express.json 解析失败
  if (err instanceof SyntaxError) {
    res.status(400).json({ error: new AlignError("BAD_REQUEST").toJSON() });
    return;
  }
  console.error("[unhandled]", err);
  res.status(500).json({ error: new AlignError("ALIGN_FAILED").toJSON() });
}
