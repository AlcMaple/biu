import { type NextFunction, type Request, type Response, Router } from "express";
import rateLimit from "express-rate-limit";

import type { AlignmentCache, FailureCache } from "./lib/alignment-cache.js";
import type { DraftStore, InputStore } from "./lib/drafts.js";
import type { FeedbackStore } from "./lib/feedbacks.js";
import type { AlignQueue, JobView } from "./lib/queue.js";
import type { RecognizedStore } from "./lib/recognized.js";
import type { Alignment } from "./lib/result.js";
import type { ScreenQueue } from "./lib/screen-queue.js";
import type { SubtitleLine } from "./lib/screen-worker.js";
import type { SubmissionStore, Submission } from "./lib/submissions.js";

import { type AuthedRequest, isAdmin, requireAdmin, requireAuth } from "./lib/auth.js";
import { correctAlignment, correctedInput } from "./lib/corrections.js";
import { AlignError } from "./lib/errors.js";
import { FEEDBACK_KINDS, type FeedbackKind } from "./lib/feedbacks.js";
import { IdleGate } from "./lib/idle.js";
import { localAudioUpload } from "./lib/local-audio.js";
import { lyricsHash, MAX_CHARS, parseLyrics, parseTarget } from "./lib/lyrics.js";
import { cacheKey } from "./lib/queue.js";
import {
  RECOGNIZED_FROM,
  type RecognizedFrom,
  type RecognizedInput,
  type RecognizedWordTimings,
} from "./lib/recognized.js";
import { Replacements } from "./lib/replacements.js";
import { OTHER_TYPES, type OtherType, type Report, type ReportStore } from "./lib/reports.js";

export interface RouteDeps {
  idle?: IdleGate;
  replacements?: Replacements;
  queue: AlignQueue;
  cache: AlignmentCache;
  failures: FailureCache;
  drafts: DraftStore;
  inputs: InputStore;
  submissions: SubmissionStore;
  reports: ReportStore;
  feedbacks: FeedbackStore;
  recognized: RecognizedStore;
  screen: ScreenQueue;
  rateLimitPerMinute: number;
}

type Handler = (req: AuthedRequest, res: Response) => Promise<unknown>;
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => {
  fn(req as AuthedRequest, res).catch(next);
};

// 给投稿者看的列表不带整份歌词，减小响应体
const brief = ({ lines, ...rest }: Submission) => ({ ...rest, lineCount: lines.length });

const text = (value: unknown, max: number) => (typeof value === "string" ? value.trim().slice(0, max) : "");

const parseHash = (value: unknown) => {
  if (typeof value !== "string" || !/^[0-9a-f]{16}$/.test(value))
    throw new AlignError("BAD_REQUEST", "lyricsHash 不对");
  return value;
};

const visibleJob = (view: JobView, mid?: string) => {
  if (isAdmin(mid)) return view;
  return { ...view, diagnostics: undefined };
};

const MAX_CORRECTED_CHARS = 20_000;

// 比较「有没有改」时忽略行尾空白和结尾的空行，免得用户多敲了个换行就算改过
const normalizeLines = (value: string) => {
  const lines = value.split(/\r?\n/).map(l => l.trimEnd());
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  return lines.join("\n");
};

const trackText = (alignment: Alignment, track: "original" | "translation" | "romanization") =>
  alignment.lines.map(l => (track === "original" ? l.text : (l[track] ?? ""))).join("\n");

const parseReportScope = (body: unknown, alignment: Alignment) => {
  const { track = "original", kind = "text", otherType, corrected } = (body ?? {}) as Record<string, unknown>;
  if (kind === "other") {
    if (!(OTHER_TYPES as readonly string[]).includes(otherType as string)) {
      throw new AlignError("BAD_REQUEST", "错误类型不对");
    }
    return { kind, otherType: otherType as OtherType, track: "original" } as const;
  }
  if (kind !== "text") throw new AlignError("BAD_REQUEST", "kind 不对");
  if (track !== "original" && track !== "translation" && track !== "romanization") {
    throw new AlignError("BAD_REQUEST", "track 不对");
  }
  // 译文 / 罗马音只有随对齐结果存在服务器上的才报得了，管理员看不到的东西没法处理
  if (track !== "original" && !alignment.lines.some(l => l[track])) {
    throw new AlignError("BAD_REQUEST", track === "translation" ? "这份歌词没有译文可报" : "这份歌词没有罗马音可报");
  }
  // 文本错误必须带上用户改好的那一轨歌词：只说「不对」管理员没法处理，改对的内容才是有用的信息
  if (typeof corrected !== "string" || corrected.length > MAX_CORRECTED_CHARS) {
    throw new AlignError("BAD_REQUEST", "请把改好的歌词一起发来");
  }
  const fixed = normalizeLines(corrected);
  if (!fixed) throw new AlignError("BAD_REQUEST", "改好的歌词不能是空的");
  if (fixed === normalizeLines(trackText(alignment, track))) {
    throw new AlignError("BAD_REQUEST", "歌词没有改动，改完再发送");
  }
  return { kind, track, corrected: fixed } as const;
};

const MAX_SUBTITLE_LINES = 1000;

// 客户端只传字幕内容，不传字幕地址：地址带签名，不能出现在请求里（AGENTS.md「网络请求」）
const parseSubtitle = (value: unknown): SubtitleLine[] => {
  if (!Array.isArray(value) || value.length > MAX_SUBTITLE_LINES) throw new AlignError("BAD_REQUEST", "subtitle 不对");
  let chars = 0;
  const lines = value.map(item => {
    const { from, to, content } = (item ?? {}) as Record<string, unknown>;
    if (typeof from !== "number" || typeof to !== "number" || !Number.isFinite(from) || !Number.isFinite(to)) {
      throw new AlignError("BAD_REQUEST", "subtitle 时间不对");
    }
    if (typeof content !== "string" || content.length > 200) throw new AlignError("BAD_REQUEST", "subtitle 内容不对");
    chars += content.length;
    return { from, to, content };
  });
  if (chars > MAX_CHARS) throw new AlignError("LYRICS_TOO_LONG");
  return lines;
};

const parseWordTimings = (value: unknown): RecognizedWordTimings | undefined => {
  if (value === undefined) return;
  const stamp = (time: unknown): time is number => typeof time === "number" && Number.isSafeInteger(time) && time >= 0;
  if (!Array.isArray(value)) throw new AlignError("BAD_REQUEST", "wordTimings 不对");
  let chars = 0;
  const lines = value.map(item => {
    const { startMs, endMs, words } = (item ?? {}) as Record<string, unknown>;
    if (!stamp(startMs) || !stamp(endMs) || endMs < startMs || !Array.isArray(words)) {
      throw new AlignError("BAD_REQUEST", "逐字歌词的行时间不对");
    }
    const parsedWords = words.map(item => {
      const { startMs, endMs, text } = (item ?? {}) as Record<string, unknown>;
      if (!stamp(startMs) || !stamp(endMs) || endMs < startMs || typeof text !== "string" || /[\r\n]/.test(text)) {
        throw new AlignError("BAD_REQUEST", "逐字歌词的词时间或文字不对");
      }
      chars += text.length;
      return { startMs, endMs, text };
    });
    return { startMs, endMs, words: parsedWords };
  });
  if (chars > MAX_CHARS) throw new AlignError("LYRICS_TOO_LONG");
  return lines;
};

export function createRouter(deps: RouteDeps): Router {
  const { queue, cache, failures, drafts, inputs, submissions, reports, feedbacks, recognized, screen } = deps;
  const router = Router();
  const limiter = rateLimit({
    windowMs: 60_000,
    limit: deps.rateLimitPerMinute,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: req => (req as AuthedRequest).mid ?? req.ip ?? "unknown",
    handler: (_req, res) => {
      res.status(429).json({ error: new AlignError("RATE_LIMITED").toJSON() });
    },
  });

  const idle = deps.idle ?? new IdleGate(() => queue.foregroundBusy || screen.foregroundBusy);
  queue.onForeground = screen.onForeground = () => idle.interrupt();
  queue.onDrained = screen.onDrained = () => idle.onChange?.();
  const deviceId = (id: unknown) => {
    if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id)) throw new AlignError("BAD_REQUEST");
    return id;
  };
  router.post(
    "/activity",
    rateLimit({ windowMs: 60000, limit: 600, legacyHeaders: false }),
    wrap(async (req, res) => {
      const { device, playing, searching, bvid, cid } = req.body ?? {};
      if (typeof playing !== "boolean") throw new AlignError("BAD_REQUEST");
      const busy = playing || searching === true;
      if (busy && bvid) parseTarget(bvid, cid);
      idle.play(deviceId(device), busy ? (bvid ? `${bvid}/${cid}` : "active") : undefined);
      res.set("Cache-Control", "no-store").json({ ok: true });
    }),
  );
  router.post(
    "/idle",
    requireAuth,
    rateLimit({ windowMs: 60000, limit: 300, keyGenerator: req => (req as AuthedRequest).mid!, legacyHeaders: false }),
    wrap(async (req, res) => {
      const { device, token, release, mid, search } = req.body ?? {};
      if (search) {
        parseTarget(search.bvid, search.cid);
        if (!token || !Number.isInteger(search.v) || search.v < 1 || search.v > 1000)
          throw new AlignError("BAD_REQUEST");
      }
      if (String(mid) !== req.mid) throw new AlignError("FORBIDDEN");
      res
        .set("Cache-Control", "no-store")
        .json(
          idle.request(
            req.mid!,
            deviceId(device),
            token,
            release === true,
            search ? { track: `${search.bvid}/${search.cid}`, v: search.v } : undefined,
          ),
        );
    }),
  );

  const published = async (bvid: string, cid: string) => {
    const cur = await submissions.getPublished(bvid, cid);
    const alignment = cur ? await cache.get(cacheKey({ bvid, cid, lyricsHash: cur.lyricsHash })) : undefined;
    return { alignment: alignment ?? null, source: alignment ? (cur!.source ?? "upload") : null };
  };

  // 审核页按报错重跑：报错只带歌词哈希，原文从对齐时留下的记录或同一份上传里找
  const inputOf = async (t: { bvid: string; cid: string; lyricsHash: string }) =>
    (await inputs.get(cacheKey(t))) ??
    (await submissions.list(s => s.bvid === t.bvid && s.cid === t.cid && s.lyricsHash === t.lyricsHash))[0]?.lines;

  // 生效版本换了，这首歌之前的报错就都有了着落：不管从审核页还是播放器里发布，都不用再回审核页逐条点「已处理」
  const closeReportsOf = async (bvid: string, cid: string, by: string, reason: string) => {
    for (const r of await reports.list(r => r.status === "pending" && r.bvid === bvid && r.cid === cid)) {
      await reports.close(r.id, by, { status: "resolved", reason });
    }
  };

  const replacements = deps.replacements ?? new Replacements(submissions, cache);
  router.use("/replacements", (_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  router.post(
    "/replacements/lookup",
    requireAuth,
    limiter,
    wrap(async (req, res) => res.json(await replacements.lookup(req.body?.groups))),
  );
  router.post(
    "/replacements/parts",
    requireAuth,
    limiter,
    wrap(async (req, res) => res.json(await replacements.parts(req.mid!, req.body ?? {}))),
  );
  router.post(
    "/replacements/verify",
    requireAuth,
    limiter,
    wrap(async (req, res) => res.json(await replacements.verify(req.mid!, req.body ?? {}))),
  );
  router.post(
    "/replacements/search",
    requireAuth,
    limiter,
    wrap(async (req, res) => res.json(await replacements.search(req.mid!, req.body?.keyword, req.body?.page))),
  );
  router.get("/health", (_req, res) => {
    res.json({ ok: true, ts: Date.now() });
  });

  router.get(
    "/me",
    requireAuth,
    wrap(async (req, res) => res.json({ mid: req.mid, isAdmin: isAdmin(req.mid) })),
  );

  // 管理员身份过期时不能降级成自动任务，否则本应试听的修改可能直接公开。
  // 结果是草稿，不影响所有人在用的版本；已有草稿时直接给回草稿，force 才真的重跑
  router.post(
    "/align/jobs",
    requireAuth,
    limiter,
    wrap(async (req, res) => {
      const { bvid, cid } = parseTarget(req.body?.bvid, req.body?.cid);
      if (typeof req.body?.lyrics !== "string") throw new AlignError("BAD_REQUEST", "缺少 lyrics");
      const lines = parseLyrics(req.body.lyrics);
      if (req.body.manual === true && !isAdmin(req.mid)) throw new AlignError("FORBIDDEN");
      const origin = req.body.manual === true ? "manual" : "auto";
      const view = await queue.submit({
        ticket: origin === "auto" ? idle.ticket(req.mid!, req.body.idleToken, `${bvid}/${cid}`) : undefined,
        mid: req.mid!,
        origin,
        bvid,
        cid,
        lyricsHash: lyricsHash(lines),
        lines,
        force: origin === "manual" && req.body?.force === true,
      });
      // 重新从同一渠道选择原歌词时会命中旧缓存。只跟随这份输入已公开的勘误，不替换别的手选版本。
      if (origin === "auto" && !view.id && view.alignment) {
        const { alignment: live } = await published(bvid, cid);
        if (
          live?.correctionOf?.lyricsHash === view.alignment.lyricsHash &&
          live.correctionOf.createdAt === view.alignment.createdAt
        )
          view.alignment = live;
      }
      res.status(view.id ? 202 : 200).json(visibleJob(view, req.mid));
    }),
  );

  router.get(
    "/align/jobs/:id",
    requireAuth,
    limiter,
    wrap(async (req, res) =>
      res.json(visibleJob(queue.get(String(req.params.id), req.mid, isAdmin(req.mid)), req.mid)),
    ),
  );

  router.post(
    "/align/local-jobs",
    requireAuth,
    limiter,
    wrap(async (req, res) => res.status(202).json(await queue.submitLocal(req.mid!, localAudioUpload(req)))),
  );

  // 歌词全员共用一份，换歌词只有管理员能做；普通用户走报错。管理员上传同样先排队对齐、再走审核
  router.post(
    "/lyrics/submissions",
    requireAuth,
    requireAdmin,
    limiter,
    wrap(async (req, res) => {
      const { bvid, cid } = parseTarget(req.body?.bvid, req.body?.cid);
      if (typeof req.body?.lyrics !== "string") throw new AlignError("BAD_REQUEST", "缺少 lyrics");
      const note = text(req.body?.note, 200);
      const lines = parseLyrics(req.body.lyrics);
      const hash = lyricsHash(lines);
      const sub = await submissions.create({
        bvid,
        cid,
        mid: req.mid!,
        lyricsHash: hash,
        lines,
        // 只用于审核列表展示；服务端不为一个标题去打 B 站接口
        title: text(req.body?.title, 100) || bvid,
        ...(note ? { note } : {}),
      });
      await queue.submit({ mid: req.mid!, origin: "upload", bvid, cid, lyricsHash: hash, lines });
      res.status(201).json(brief(sub));
    }),
  );

  router.get(
    "/lyrics/submissions/mine",
    requireAuth,
    limiter,
    wrap(async (req, res) => res.json({ items: (await submissions.list(s => s.mid === req.mid)).map(brief) })),
  );

  // 报错：用户觉得正在看的这份时间轴不对
  router.post(
    "/lyrics/reports",
    requireAuth,
    limiter,
    wrap(async (req, res) => {
      const { bvid, cid } = parseTarget(req.body?.bvid, req.body?.cid);
      const hash = parseHash(req.body?.lyricsHash);
      const alignment = await cache.get(cacheKey({ bvid, cid, lyricsHash: hash }));
      if (!alignment) throw new AlignError("ALIGNMENT_NOT_READY");
      const cur = await submissions.getPublished(bvid, cid);
      const scope = parseReportScope(req.body, alignment);
      const note = text(req.body?.note, scope.kind === "other" ? 50 : 200);
      // 其他错误没有行号可指，只能靠描述让管理员知道哪里不对
      if (scope.kind === "other" && note.length < 5)
        throw new AlignError("BAD_REQUEST", "请用 5-50 个字描述具体的错误");
      const report = await reports.create({
        bvid,
        cid,
        mid: req.mid!,
        lyricsHash: hash,
        title: alignment.video.title,
        note,
        wasPublished: cur?.lyricsHash === hash,
        ...scope,
      });
      res.status(201).json(report);
    }),
  );

  router.get(
    "/lyrics/reports/mine",
    requireAuth,
    limiter,
    wrap(async (req, res) => res.json({ items: await reports.list(r => r.mid === req.mid) })),
  );

  // 客户端自动识别出的歌词（未对齐）或「查无歌词」标记：谁都能读，只有登录用户能写，写入不改写已有的同版本结果。
  // 识别在客户端做（各用户自己的出口 IP 请求歌词平台），服务端只存，不替大家去请求
  router.post(
    "/lyrics/recognized",
    requireAuth,
    limiter,
    wrap(async (req, res) => {
      const { bvid, cid } = parseTarget(req.body?.bvid, req.body?.cid);
      const v = req.body?.v;
      if (!Number.isInteger(v) || v < 1 || v > 1000) throw new AlignError("BAD_REQUEST", "v 不对");
      const base = { bvid, cid, v: v as number, by: req.mid! };
      let input: RecognizedInput;
      if (req.body?.missing === true) {
        input = { ...base, missing: true };
      } else {
        const lyrics = req.body?.lyrics;
        const from = req.body?.from as RecognizedFrom;
        if (typeof lyrics !== "string" || lyrics.length > MAX_CHARS) throw new AlignError("LYRICS_TOO_LONG");
        if (!(RECOGNIZED_FROM as readonly string[]).includes(from)) throw new AlignError("BAD_REQUEST", "from 不对");
        const tLyrics = req.body?.tLyrics;
        if (tLyrics !== undefined && (typeof tLyrics !== "string" || tLyrics.length > MAX_CHARS)) {
          throw new AlignError("BAD_REQUEST", "tLyrics 不对");
        }
        // 至少 3 行带时间的歌词才算识别成功，与客户端自动采用的门槛一致
        const timed = parseLyrics(lyrics).filter(line => line.t > 0);
        if (timed.length < 3) throw new AlignError("LYRICS_EMPTY");
        const wordTimings = parseWordTimings(req.body?.wordTimings);
        input = { ...base, lyrics, tLyrics: tLyrics || undefined, from, wordTimings };
      }
      res.json({ stored: await recognized.put(input) });
    }),
  );

  // 填词歌：从视频画面识别歌词，用客户端拉到的 B 站 AI 字幕校对；结果写进「已识别歌词」，所有人共享。
  // 字幕内容服务端无法独立核实（它没有登录态），信任等级和客户端上报识别歌词相同：只收登录用户、记录提交者
  router.post(
    "/lyrics/screen-jobs",
    requireAuth,
    limiter,
    wrap(async (req, res) => {
      const { bvid, cid } = parseTarget(req.body?.bvid, req.body?.cid);
      const v = req.body?.v;
      if (!Number.isInteger(v) || v < 1 || v > 1000) throw new AlignError("BAD_REQUEST", "v 不对");
      const view = await screen.submit({
        ticket: idle.ticket(req.mid!, req.body.idleToken, `${bvid}/${cid}`),
        mid: req.mid!,
        bvid,
        cid,
        v: v as number,
        subtitle: parseSubtitle(req.body?.subtitle),
      });
      res.status(view.id ? 202 : 200).json(view);
    }),
  );

  router.get(
    "/lyrics/screen-jobs/:id",
    requireAuth,
    limiter,
    wrap(async (req, res) => res.json(screen.get(String(req.params.id)))),
  );

  router.get(
    "/lyrics/:bvid/:cid/recognized",
    wrap(async (req, res) => {
      const { bvid, cid } = parseTarget(req.params.bvid, req.params.cid);
      res.json({ ...(await recognized.get(bvid, cid)), searching: idle.searching(`${bvid}/${cid}`) });
    }),
  );

  // 必须注册在 /lyrics/submissions/mine、/lyrics/reports/mine、/lyrics/screen-jobs/:id 之后，否则会被当成 bvid/cid 吃掉。
  // 对所有人生效的版本；没有时返回 null 而不是 404，客户端每次打开歌都会查，404 会刷满错误日志
  router.get(
    "/lyrics/:bvid/:cid",
    wrap(async (req, res) => {
      const { bvid, cid } = parseTarget(req.params.bvid, req.params.cid);
      res.json(await published(bvid, cid));
    }),
  );

  const MAX_FEEDBACK_CHARS = 2000;
  const MIN_FEEDBACK_CHARS = 5;

  router.post(
    "/feedback",
    requireAuth,
    limiter,
    wrap(async (req, res) => {
      const kind = req.body?.kind;
      if (!(FEEDBACK_KINDS as readonly string[]).includes(kind)) throw new AlignError("BAD_REQUEST", "反馈类型不对");
      const content = text(req.body?.content, MAX_FEEDBACK_CHARS);
      if (content.length < MIN_FEEDBACK_CHARS) {
        throw new AlignError("BAD_REQUEST", `请至少写 ${MIN_FEEDBACK_CHARS} 个字，说清楚具体情况`);
      }
      const created = await feedbacks.create({
        mid: req.mid!,
        kind: kind as FeedbackKind,
        content,
        appVersion: text(req.body?.appVersion, 30),
        platform: text(req.body?.platform, 30),
      });
      res.status(201).json(created);
    }),
  );

  router.get(
    "/feedback/mine",
    requireAuth,
    limiter,
    wrap(async (req, res) => res.json({ items: await feedbacks.list(f => f.mid === req.mid) })),
  );

  const admin = Router();
  admin.use(requireAuth, requireAdmin, limiter);

  admin.get(
    "/submissions",
    wrap(async (req, res) => {
      const status = typeof req.query.status === "string" ? req.query.status : "pending";
      res.json({ items: (await submissions.list(s => s.status === status)).map(brief) });
    }),
  );

  // 审核详情：这次上传的对齐结果（还在排队时为 null，对不上时给 failure）+ 当前在用的版本，方便对比试听
  admin.get(
    "/submissions/:id",
    wrap(async (req, res) => {
      const sub = await submissions.get(String(req.params.id));
      const alignment = await cache.get(cacheKey(sub));
      const failure = alignment ? undefined : await failures.get(cacheKey(sub));
      const cur = await published(sub.bvid, sub.cid);
      res.json({
        submission: sub,
        alignment: alignment ?? null,
        failure: failure ? new AlignError(failure.code).toJSON() : null,
        current: cur.alignment,
        currentSource: cur.source,
      });
    }),
  );

  admin.post(
    "/submissions/:id/approve",
    wrap(async (req, res) => {
      const sub = await submissions.get(String(req.params.id));
      // 对齐还没跑完或缓存丢了（换算法版本、磁盘清理）时不能放行，否则通过后所有人拿到的是空歌词
      if (!(await cache.get(cacheKey(sub)))) throw new AlignError("ALIGNMENT_NOT_READY");
      const done = await submissions.approve(sub.id, req.mid!);
      await failures.clear(cacheKey(sub));
      await closeReportsOf(sub.bvid, sub.cid, req.mid!, "已换成审核通过的上传版本");
      res.json(brief(done));
    }),
  );

  admin.post(
    "/submissions/:id/reject",
    wrap(async (req, res) => {
      const reason = text(req.body?.reason, 200);
      if (!reason) throw new AlignError("REJECT_REASON_REQUIRED");
      res.json(brief(await submissions.reject(String(req.params.id), req.mid!, reason)));
    }),
  );

  admin.get(
    "/reports",
    wrap(async (req, res) => {
      const status = typeof req.query.status === "string" ? req.query.status : "pending";
      res.json({ items: await reports.list(r => r.status === status) });
    }),
  );

  // 被报错的那份对齐结果 + 现在在用的版本（报错之后可能已经换过）+ 同一份歌词重跑出的草稿，审核页并排对照
  admin.get(
    "/reports/:id",
    wrap(async (req, res) => {
      const report = await reports.get(String(req.params.id));
      const alignment = await cache.get(cacheKey(report));
      const cur = await published(report.bvid, report.cid);
      const draft = await drafts.get(report);
      res.json({
        report,
        alignment: alignment ?? null,
        current: cur.alignment,
        currentSource: cur.source,
        draft: draft?.alignment ?? null,
        canRealign: Boolean(await inputOf(report)),
      });
    }),
  );

  // 确认有误。withdraw = 同时下线这份：还要记一笔，否则下一位听众自动对齐又会命中缓存把它顶回来
  admin.post(
    "/reports/:id/resolve",
    wrap(async (req, res) => {
      const report = await reports.get(String(req.params.id));
      const withdraw = req.body?.withdraw === true;
      if (withdraw) {
        await submissions.unpublish(report.bvid, report.cid, report.lyricsHash);
        await failures.put(cacheKey(report), "ALIGNMENT_WITHDRAWN");
      }
      const reason = text(req.body?.reason, 200);
      const done = await reports.close(report.id, req.mid!, {
        status: "resolved",
        ...(reason ? { reason } : {}),
        ...(withdraw ? { withdrawn: true } : {}),
      });
      res.json(done satisfies Report);
    }),
  );

  admin.post(
    "/reports/:id/dismiss",
    wrap(async (req, res) => {
      const reason = text(req.body?.reason, 200);
      if (!reason) throw new AlignError("REJECT_REASON_REQUIRED");
      res.json(await reports.close(String(req.params.id), req.mid!, { status: "dismissed", reason }));
    }),
  );

  admin.post(
    "/realign",
    wrap(async (req, res) => {
      const { bvid, cid } = parseTarget(req.body?.bvid, req.body?.cid);
      const hash = parseHash(req.body?.lyricsHash);
      const lines = await inputOf({ bvid, cid, lyricsHash: hash });
      if (!lines?.length) throw new AlignError("INPUT_UNAVAILABLE");
      const view = await queue.submit({
        mid: req.mid!,
        origin: "manual",
        bvid,
        cid,
        lyricsHash: hash,
        lines,
        force: true,
      });
      res.status(view.id ? 202 : 200).json(view);
    }),
  );

  // 管理员切歌回来时恢复上次的试听：只看这首歌最近一次没发布的草稿
  admin.get(
    "/drafts/:bvid/:cid",
    wrap(async (req, res) => {
      const { bvid, cid } = parseTarget(req.params.bvid, req.params.cid);
      const draft = await drafts.latest(bvid, cid);
      const base = draft?.alignment.correctionOf;
      if (base) {
        const { alignment } = await published(bvid, cid);
        if (alignment?.lyricsHash !== base.lyricsHash || alignment.createdAt !== base.createdAt)
          return res.json({ draft: null });
      }
      res.json({
        draft: draft ? { lyricsHash: draft.lyricsHash, alignment: draft.alignment, createdAt: draft.createdAt } : null,
      });
    }),
  );

  admin.post(
    "/drafts/correct",
    wrap(async (req, res) => {
      const { bvid, cid } = parseTarget(req.body?.bvid, req.body?.cid);
      const hash = parseHash(req.body?.lyricsHash);
      const { alignment: base } = await published(bvid, cid);
      if (!base || base.lyricsHash !== hash || base.createdAt !== req.body.createdAt)
        throw new AlignError("ALIGNMENT_CHANGED");
      const alignment = correctAlignment(base, req.body.edits);
      const { lyricsHash, createdAt } = alignment;
      await inputs.put(cacheKey(alignment), correctedInput(alignment, await inputs.get(cacheKey(base))));
      await drafts.put({ bvid, cid, lyricsHash, alignment, createdAt, by: req.mid! });
      res.status(201).json({ id: null, state: "done", alignment, draft: true });
    }),
  );

  admin.post(
    "/drafts/discard",
    wrap(async (req, res) => {
      const { bvid, cid } = parseTarget(req.body?.bvid, req.body?.cid);
      const t = { bvid, cid, lyricsHash: parseHash(req.body?.lyricsHash) };
      const draft = await drafts.get(t);
      if (draft?.alignment.correctionOf && req.body.draftCreatedAt !== draft.createdAt)
        throw new AlignError("ALIGNMENT_CHANGED");
      await drafts.delete(t);
      res.json({ ok: true });
    }),
  );

  // 管理员发布：有草稿就用草稿替换当前版本（没有就用已有的对齐结果），并关掉这首歌的报错；
  // 也会清掉这份歌词之前「对不上 / 已下线」的记录。审核页没有歌词原文，可以只给 lyricsHash
  admin.post(
    "/published",
    wrap(async (req, res) => {
      const { bvid, cid } = parseTarget(req.body?.bvid, req.body?.cid);
      let hash: string;
      if (typeof req.body?.lyricsHash === "string") hash = parseHash(req.body.lyricsHash);
      else if (typeof req.body?.lyrics === "string") hash = lyricsHash(parseLyrics(req.body.lyrics));
      else throw new AlignError("BAD_REQUEST", "缺少 lyrics");
      const target = { bvid, cid, lyricsHash: hash };
      const key = cacheKey(target);
      const draft = await drafts.get(target);
      await submissions.publish({ bvid, cid, lyricsHash: hash, source: "admin", by: req.mid! }, async current => {
        if (!draft) {
          const cached = await cache.get(key);
          if (!cached) throw new AlignError("ALIGNMENT_NOT_READY");
          if (cached.correctionOf || req.body.draftCreatedAt !== undefined) throw new AlignError("ALIGNMENT_CHANGED");
          return;
        }
        const base = draft.alignment.correctionOf;
        if (req.body.draftCreatedAt !== undefined && req.body.draftCreatedAt !== draft.createdAt)
          throw new AlignError("ALIGNMENT_CHANGED");
        if (
          base &&
          (current?.lyricsHash !== base.lyricsHash ||
            (await cache.get(cacheKey(current)))?.createdAt !== base.createdAt ||
            req.body.draftCreatedAt !== draft.createdAt)
        )
          throw new AlignError("ALIGNMENT_CHANGED");
        if ((await drafts.get(target))?.createdAt !== draft.createdAt) throw new AlignError("ALIGNMENT_CHANGED");
        await cache.put(key, draft.alignment);
      });
      if (draft) await drafts.delete(target);
      await failures.clear(key);
      await closeReportsOf(bvid, cid, req.mid!, "已换成管理员重新对齐的版本");
      res.json(await published(bvid, cid));
    }),
  );

  admin.get(
    "/feedback",
    wrap(async (req, res) => {
      const status = req.query.status === "done" ? "done" : "pending";
      res.json({ items: await feedbacks.list(f => f.status === status) });
    }),
  );

  admin.post(
    "/feedback/:id/done",
    wrap(async (req, res) =>
      res.json(await feedbacks.close(String(req.params.id), req.mid!, text(req.body?.reply, 200))),
    ),
  );

  router.use("/admin", admin);
  return router;
}
