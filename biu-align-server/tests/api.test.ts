import type { AddressInfo } from "node:net";

import jwt from "jsonwebtoken";
import { mkdtemp, readFile, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";
import { AlignmentCache, FailureCache } from "../src/lib/alignment-cache.js";
import { DraftStore, InputStore } from "../src/lib/drafts.js";
import { AlignError } from "../src/lib/errors.js";
import { AlignQueue } from "../src/lib/queue.js";
import { RecognizedStore } from "../src/lib/recognized.js";
import { ReportStore } from "../src/lib/reports.js";
import { ScreenQueue } from "../src/lib/screen-queue.js";
import { SubmissionStore } from "../src/lib/submissions.js";

const BV = "BV13LFNzmEHG";
const LYRICS = "[00:01.00]你好\n[00:02.00]世界";
const token = (mid: string) => jwt.sign({ mid }, "test-secret", { expiresIn: 600 });

let base = "";
let close: () => void;
let workDir: string;

beforeAll(async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "biu-align-api-"));
  const cache = new AlignmentCache(dir);
  const failures = new FailureCache(dir);
  const submissions = new SubmissionStore(dir);
  const drafts = new DraftStore(dir);
  const inputs = new InputStore(dir);
  workDir = path.join(dir, "work");
  const queue = new AlignQueue({
    cache,
    failures,
    drafts,
    inputs,
    runWorker: async (_audio, lines) => ({
      lang: "zh",
      lines: lines.map((l, i) => ({
        text: l.text,
        chars: [...l.text],
        t: [...l.text].map((_, k) => i * 2 + 1 + k * 0.3),
        score: 0.4,
      })),
      offset: 0,
      frameMs: 20,
      timelineMatch: null,
    }),
    getVideoPage: async (bvid, cid) => ({ bvid, cid, title: "测试投稿", part: "P1", durationSec: 200 }),
    downloadAudio: async page => {
      if (page.cid === "517") throw new AlignError("STORAGE_FULL", "/private/path?token=internal");
      if (page.cid === "518") throw new AlignError("LYRICS_MISMATCH");
    },
    decodeLocalAudio: async (file, format) => {
      expect(format).toBe("wav");
      expect(await readFile(file, "utf8")).toBe("fixture audio bytes");
      return 60;
    },
    workDir,
    onAligned: async ({ origin, bvid, cid, lyricsHash }) => {
      if (origin === "auto") await submissions.publishIfEmpty({ bvid, cid, lyricsHash, source: "auto" });
    },
  });
  const recognized = new RecognizedStore(dir);
  const screen = new ScreenQueue({
    recognized,
    runScreen: async (_video, subtitle) => ({
      from: "screen",
      lines: subtitle.map(l => ({ t: l.from, text: l.content })),
      confident: true,
    }),
    getVideoPage: async (bvid, cid) => ({ bvid, cid, title: "测试投稿", part: "P1", durationSec: 200 }),
    downloadVideo: async () => {},
    workDir: path.join(dir, "work"),
  });
  const server = createApp({
    queue,
    cache,
    failures,
    drafts,
    inputs,
    submissions,
    reports: new ReportStore(dir),
    recognized,
    screen,
    rateLimitPerMinute: 1000,
  }).listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  close = () => server.close();
});

afterAll(() => close());

const call = async (method: string, p: string, mid?: string, body?: unknown) => {
  const res = await fetch(base + p, {
    method,
    headers: { "content-type": "application/json", ...(mid ? { authorization: `Bearer ${token(mid)}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return {
    status: res.status,
    cache: res.headers.get("cache-control"),
    etag: res.headers.get("etag"),
    json: (await res.json()) as any,
  };
};

const waitDone = async (id: string, mid: string) => {
  for (let i = 0; i < 50; i++) {
    const r = await call("GET", `/align/jobs/${id}`, mid);
    if (r.json.state !== "queued" && r.json.state !== "running") return r;
    await new Promise(res => setTimeout(res, 10));
  }
  throw new Error("job did not finish");
};

it("keeps uploaded local audio jobs account-private and removes their working files", async () => {
  const lyrics = Buffer.from("[00:01.00]专用于本地对齐\n[00:03.00]不会公开的歌词", "utf8");
  const response = await fetch(`${base}/align/local-jobs`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token("201")}`,
      "content-type": "application/octet-stream",
      "x-biu-audio-format": "wav",
      "x-biu-lyrics-bytes": String(lyrics.length),
    },
    body: new Uint8Array(Buffer.concat([lyrics, Buffer.from("fixture audio bytes")])),
  });
  expect(response.status).toBe(202);
  const { id } = (await response.json()) as { id: string };
  const ownerResult = await waitDone(id, "201");
  expect(ownerResult.json).toMatchObject({
    state: "done",
    alignment: { bvid: "", cid: "", video: { durationSec: 60 } },
  });
  expect(ownerResult.json.alignment.lines[0].words[0].text).toBe("专");
  expect((await call("GET", `/align/jobs/${id}`, "202")).status).toBe(404);
  expect((await call("GET", `/align/jobs/${id}`, "900")).status).toBe(404);
  await expect.poll(() => readdir(path.join(workDir, "private-local-align"))).toEqual([]);
});

const PUBLIC_KEYS = [
  "alignerVersion",
  "bvid",
  "cid",
  "createdAt",
  "lines",
  "lrc",
  "lyricsHash",
  "offsetSec",
  "quality",
  "video",
].sort();

describe("自动对齐 → 所有人可用；上传 / 报错 → 管理员处理", () => {
  it("未登录拒绝，错误带分类码和中文文案", async () => {
    const r = await call("POST", "/align/jobs", undefined, { bvid: BV, cid: 1, lyrics: LYRICS });
    expect(r.status).toBe(401);
    expect(r.json.error.code).toBe("UNAUTHORIZED");
    expect(r.json.error.message).toMatch(/登录/);
  });

  it("所有接口 no-store 且不带 ETag（避免轮询拿到 304 空 body）", async () => {
    const r = await call("GET", `/lyrics/${BV}/1`);
    expect(r.cache).toBe("no-store");
    expect(r.etag).toBeNull();
    expect(r.json.alignment).toBeNull();
  });

  it("第一位听众自动对齐成功即对所有人生效；之后别的歌词不会顶掉它", async () => {
    const job = await call("POST", "/align/jobs", "1", { bvid: BV, cid: 1, lyrics: LYRICS });
    expect(job.status).toBe(202);
    const done = await waitDone(job.json.id, "1");
    expect(done.json.alignment.lines.map((l: any) => l.text)).toEqual(["你好", "世界"]);

    const pub = await call("GET", `/lyrics/${BV}/1`);
    // 公开接口只能有这些字段：不能带出提交者 mid、任务 id 等内部信息
    expect(Object.keys(pub.json.alignment).sort()).toEqual(PUBLIC_KEYS);
    expect(pub.json).toMatchObject({ source: "auto", alignment: { lyricsHash: done.json.alignment.lyricsHash } });

    const lookup = await call("POST", "/replacements/lookup", "2", { groups: [["测试投稿"]] });
    expect(lookup.cache).toBe("no-store");
    expect(lookup.json[0][0]).toMatchObject({
      source: "auto",
      bvid: BV,
      cid: "1",
      lyricsHash: done.json.alignment.lyricsHash,
    });
    expect((await call("POST", "/replacements/lookup", undefined, { groups: [] })).status).toBe(401);
    const other = await call("POST", "/align/jobs", "2", {
      bvid: BV,
      cid: 1,
      lyrics: "[00:01.00]别的\n[00:02.00]歌词",
    });
    await waitDone(other.json.id, "2");
    expect((await call("GET", `/lyrics/${BV}/1`)).json.alignment.lyricsHash).toBe(done.json.alignment.lyricsHash);
  });

  it("上传：服务端代为对齐 → 打回带原因 → 重新上传 → 通过后替换当前版本", async () => {
    const lyrics = "你好呀\n世界";
    expect((await call("POST", "/lyrics/submissions", "1", { bvid: BV, cid: 1, lyrics })).json.error.code).toBe(
      "FORBIDDEN",
    );
    const sub = await call("POST", "/lyrics/submissions", "900", {
      bvid: BV,
      cid: 1,
      lyrics,
      title: "测试投稿",
      note: "修了第一句",
    });
    expect(sub.status).toBe(201);
    expect(sub.json).toMatchObject({ status: "pending", title: "测试投稿", lineCount: 2 });

    expect((await call("GET", "/admin/submissions", "1")).json.error.code).toBe("FORBIDDEN");
    const pending = await call("GET", "/admin/submissions", "900");
    expect(pending.json.items.map((s: any) => s.id)).toEqual([sub.json.id]);

    expect(
      (await call("POST", `/admin/submissions/${sub.json.id}/reject`, "900", { reason: " " })).json.error.code,
    ).toBe("REJECT_REASON_REQUIRED");
    await call("POST", `/admin/submissions/${sub.json.id}/reject`, "900", { reason: "第二句时间不对" });
    const mine = await call("GET", "/lyrics/submissions/mine", "900");
    expect(mine.json.items[0]).toMatchObject({ status: "rejected", reason: "第二句时间不对" });

    const again = await call("POST", "/lyrics/submissions", "900", { bvid: BV, cid: 1, lyrics });
    let detail = await call("GET", `/admin/submissions/${again.json.id}`, "900");
    for (let i = 0; i < 50 && !detail.json.alignment; i++) {
      await new Promise(r => setTimeout(r, 10));
      detail = await call("GET", `/admin/submissions/${again.json.id}`, "900");
    }
    expect(detail.json.alignment.lines).toHaveLength(2);
    expect(detail.json.currentSource).toBe("auto");
    expect((await call("POST", `/admin/submissions/${again.json.id}/approve`, "900")).json.status).toBe("approved");
    expect((await call("POST", `/admin/submissions/${again.json.id}/approve`, "900")).json.error.code).toBe(
      "SUBMISSION_NOT_PENDING",
    );
    const pub = await call("GET", `/lyrics/${BV}/1`);
    expect(pub.json).toMatchObject({ source: "upload", alignment: { lyricsHash: detail.json.alignment.lyricsHash } });
    expect((await call("POST", "/lyrics/submissions", "900", { bvid: BV, cid: 1, lyrics })).json.error.code).toBe(
      "ALREADY_APPROVED",
    );
  });

  it("其他错误：必须选类型并写 5-50 字描述，且和同一人的文本报错各算一条", async () => {
    const cid = 9;
    const job = await call("POST", "/align/jobs", "1", { bvid: BV, cid, lyrics: LYRICS });
    const hash = (await waitDone(job.json.id, "1")).json.alignment.lyricsHash;
    const other = { bvid: BV, cid, lyricsHash: hash, kind: "other" };

    const noType = await call("POST", "/lyrics/reports", "3", { ...other, note: "歌手名写错了" });
    expect(noType.json.error.code).toBe("BAD_REQUEST");
    const short = await call("POST", "/lyrics/reports", "3", { ...other, otherType: "title", note: "错了" });
    expect(short.json.error.code).toBe("BAD_REQUEST");

    const ok = await call("POST", "/lyrics/reports", "3", { ...other, otherType: "title", note: "歌手名写错了" });
    expect(ok.json).toMatchObject({ kind: "other", otherType: "title", status: "pending" });
    const text = await call("POST", "/lyrics/reports", "3", {
      bvid: BV,
      cid,
      lyricsHash: hash,
      note: "慢半拍",
      corrected: "你好呀\n世界啊",
    });
    expect(text.json.id).not.toBe(ok.json.id);
    // 测试间共用数据目录，别把待处理的报错留给后面按数量断言的用例
    for (const id of [ok.json.id, text.json.id])
      await call("POST", `/admin/reports/${id}/dismiss`, "900", { reason: "测试" });
  });

  it("报错 → 确认并下线：下一位听众不会把这份自动对齐回来；管理员手动对齐后可重新发布", async () => {
    const cid = 2;
    const job = await call("POST", "/align/jobs", "1", { bvid: BV, cid, lyrics: LYRICS });
    const done = await waitDone(job.json.id, "1");
    const hash = done.json.alignment.lyricsHash;

    const rep = await call("POST", "/lyrics/reports", "3", {
      bvid: BV,
      cid,
      lyricsHash: hash,
      note: "整体慢半拍",
      corrected: "你好呀\n世界",
    });
    expect(rep.json).toMatchObject({ status: "pending", wasPublished: true, title: "测试投稿" });
    // 同一人重复报错只更新说明
    const dup = await call("POST", "/lyrics/reports", "3", {
      bvid: BV,
      cid,
      lyricsHash: hash,
      note: "慢一拍",
      corrected: "你好呀\n世界啊",
    });
    expect(dup.json.id).toBe(rep.json.id);
    expect((await call("GET", "/admin/reports", "900")).json.items).toHaveLength(1);
    expect((await call("GET", `/admin/reports/${rep.json.id}`, "900")).json.alignment.lyricsHash).toBe(hash);

    await call("POST", `/admin/reports/${rep.json.id}/resolve`, "900", { withdraw: true, reason: "已下线" });
    expect((await call("GET", `/lyrics/${BV}/${cid}`)).json.alignment).toBeNull();
    expect((await call("GET", "/lyrics/reports/mine", "3")).json.items[0]).toMatchObject({
      status: "resolved",
      withdrawn: true,
    });
    const next = await call("POST", "/align/jobs", "4", { bvid: BV, cid, lyrics: LYRICS });
    expect(next.json).toMatchObject({ id: null, state: "failed", error: { code: "ALIGNMENT_WITHDRAWN" } });

    expect((await call("POST", "/align/jobs", "4", { bvid: BV, cid, lyrics: LYRICS, manual: true })).status).toBe(403);
    const manual = await call("POST", "/align/jobs", "900", { bvid: BV, cid, lyrics: LYRICS, manual: true });
    await waitDone(manual.json.id, "900");
    expect((await call("GET", `/align/jobs/${manual.json.id}`, "4")).status).toBe(404);
    expect((await call("GET", `/lyrics/${BV}/${cid}`)).json.alignment).toBeNull();
    expect((await call("POST", "/admin/published", "1", { bvid: BV, cid, lyrics: LYRICS })).json.error.code).toBe(
      "FORBIDDEN",
    );
    const pub = await call("POST", "/admin/published", "900", { bvid: BV, cid, lyrics: LYRICS });
    expect(pub.json).toMatchObject({ source: "admin", alignment: { lyricsHash: hash } });
    expect((await call("POST", "/align/jobs", "4", { bvid: BV, cid, lyrics: LYRICS })).json.state).toBe("done");
  });

  it("驳回报错必须写原因", async () => {
    const job = await call("POST", "/align/jobs", "1", { bvid: BV, cid: 3, lyrics: LYRICS });
    const done = await waitDone(job.json.id, "1");
    const rep = await call("POST", "/lyrics/reports", "3", {
      bvid: BV,
      cid: 3,
      lyricsHash: done.json.alignment.lyricsHash,
      corrected: "你好呀\n世界",
    });
    expect((await call("POST", `/admin/reports/${rep.json.id}/dismiss`, "900", {})).json.error.code).toBe(
      "REJECT_REASON_REQUIRED",
    );
    const r = await call("POST", `/admin/reports/${rep.json.id}/dismiss`, "900", { reason: "试听没问题" });
    expect(r.json).toMatchObject({ status: "dismissed", reason: "试听没问题" });
    expect(
      (await call("POST", "/lyrics/reports", "3", { bvid: BV, cid: 9, lyricsHash: "0123456789abcdef" })).json.error
        .code,
    ).toBe("ALIGNMENT_NOT_READY");
  });
});

describe("识别结果：登录用户写，所有人读", () => {
  const BV2 = "BV1xx411c7mD";
  const LRC = "[00:01.00]第一行\n[00:02.00]第二行\n[00:03.00]第三行";

  it("没有记录时返回空，匿名可读", async () => {
    const r = await call("GET", `/lyrics/${BV2}/1/recognized`);
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ recognized: null, missingUntil: null, v: null });
  });

  it("匿名不能写；歌词不足 3 行带时间、来源不对都拒绝", async () => {
    expect(
      (await call("POST", "/lyrics/recognized", undefined, { bvid: BV2, cid: 1, v: 3, lyrics: LRC, from: "qq" }))
        .status,
    ).toBe(401);
    const short = await call("POST", "/lyrics/recognized", "1", {
      bvid: BV2,
      cid: 1,
      v: 3,
      lyrics: "[00:01.00]一行",
      from: "qq",
    });
    expect(short.status).toBe(422);
    const plain = await call("POST", "/lyrics/recognized", "1", {
      bvid: BV2,
      cid: 1,
      v: 3,
      lyrics: "甲\n乙\n丙",
      from: "qq",
    });
    expect(plain.status).toBe(422);
    const from = await call("POST", "/lyrics/recognized", "1", { bvid: BV2, cid: 1, v: 3, lyrics: LRC, from: "x" });
    expect(from.status).toBe(400);
  });

  it("同版本先到先得，匿名读到的只有歌词字段；更高版本可以覆盖", async () => {
    const first = await call("POST", "/lyrics/recognized", "1", { bvid: BV2, cid: 1, v: 3, lyrics: LRC, from: "qq" });
    expect(first.json).toEqual({ stored: true });
    const second = await call("POST", "/lyrics/recognized", "2", {
      bvid: BV2,
      cid: 1,
      v: 3,
      lyrics: LRC.replace("第一行", "别的"),
      from: "kugou",
    });
    expect(second.json).toEqual({ stored: false });
    const read = await call("GET", `/lyrics/${BV2}/1/recognized`);
    expect(read.json).toEqual({ recognized: { lyrics: LRC, tLyrics: null, from: "qq" }, missingUntil: null, v: 3 });

    const upgraded = await call("POST", "/lyrics/recognized", "2", {
      bvid: BV2,
      cid: 1,
      v: 4,
      lyrics: LRC,
      from: "kugou",
    });
    expect(upgraded.json).toEqual({ stored: true });
    expect((await call("GET", `/lyrics/${BV2}/1/recognized`)).json.recognized.from).toBe("kugou");
  });

  it("共享平台字幕时留住逐字时间，拒绝结束早于开始的词", async () => {
    const body = { bvid: BV2, cid: 17, v: 3, lyrics: LRC, from: "netease" };
    const wordTimings = [
      { startMs: 1000, endMs: 1490, words: [{ startMs: 1030, endMs: 1490, text: "第一行" }] },
      { startMs: 2000, endMs: 2500, words: [] },
      { startMs: 3000, endMs: 3500, words: [] },
    ];
    const invalid = [{ startMs: 1000, endMs: 1490, words: [{ startMs: 1030, endMs: 1020, text: "第一行" }] }];
    expect((await call("POST", "/lyrics/recognized", "1", { ...body, wordTimings: invalid })).status).toBe(400);
    expect((await call("POST", "/lyrics/recognized", "1", { ...body, wordTimings })).json).toEqual({ stored: true });
    expect((await call("GET", `/lyrics/${BV2}/17/recognized`)).json.recognized).toEqual({
      lyrics: LRC,
      tLyrics: null,
      from: "netease",
      wordTimings,
    });
  });

  it("「查无歌词」不会盖掉已有歌词；有效期内同版本不重复写", async () => {
    const BV3 = "BV1GJ411x7h7";
    const miss = await call("POST", "/lyrics/recognized", "1", { bvid: BV3, cid: 1, v: 3, missing: true });
    expect(miss.json).toEqual({ stored: true });
    const read = await call("GET", `/lyrics/${BV3}/1/recognized`);
    expect(read.json.missingUntil).toBeGreaterThan(Date.now());
    expect((await call("POST", "/lyrics/recognized", "2", { bvid: BV3, cid: 1, v: 3, missing: true })).json).toEqual({
      stored: false,
    });

    // 之后有人识别出了歌词，标记被歌词取代；再来「查无」不能盖回去
    await call("POST", "/lyrics/recognized", "2", { bvid: BV3, cid: 1, v: 3, lyrics: LRC, from: "lrclib" });
    expect((await call("GET", `/lyrics/${BV3}/1/recognized`)).json.missingUntil).toBeNull();
    expect((await call("POST", "/lyrics/recognized", "1", { bvid: BV3, cid: 1, v: 9, missing: true })).json).toEqual({
      stored: false,
    });
  });

  describe("填词歌画面识别", () => {
    const BV3 = "BV1At411L7cr";
    const SUB = [
      { from: 1, to: 2, content: "第一句" },
      { from: 3, to: 4, content: "第二句" },
      { from: 5, to: 6, content: "第三句" },
    ];

    it("要登录；字幕格式不对直接拒，不排队", async () => {
      expect(
        (await call("POST", "/lyrics/screen-jobs", undefined, { bvid: BV3, cid: 1, v: 4, subtitle: SUB })).status,
      ).toBe(401);
      const bad = await call("POST", "/lyrics/screen-jobs", "1", {
        bvid: BV3,
        cid: 1,
        v: 4,
        subtitle: [{ content: "x" }],
      });
      expect(bad.status).toBe(400);
      const noV = await call("POST", "/lyrics/screen-jobs", "1", { bvid: BV3, cid: 1, subtitle: SUB });
      expect(noV.status).toBe(400);
    });

    it("跑完写进已识别歌词，带来源和吻合度；再提交直接 done 不排队", async () => {
      const r = await call("POST", "/lyrics/screen-jobs", "1", { bvid: BV3, cid: 1, v: 4, subtitle: SUB });
      expect(r.status).toBe(202);
      for (let i = 0; i < 50; i++) {
        const s = await call("GET", `/lyrics/screen-jobs/${r.json.id}`, "1");
        if (s.json.state === "done") break;
        await new Promise(res => setTimeout(res, 10));
      }
      const rec = await call("GET", `/lyrics/${BV3}/1/recognized`);
      expect(rec.json).toMatchObject({ v: 4, recognized: { from: "screen", confident: true } });
      expect(rec.json.recognized.lyrics).toBe("[00:01.00]第一句\n[00:03.00]第二句\n[00:05.00]第三句");
      const again = await call("POST", "/lyrics/screen-jobs", "2", { bvid: BV3, cid: 1, v: 4, subtitle: SUB });
      expect(again).toMatchObject({ status: 200, json: { id: null, state: "done" } });
    });

    it("客户端不能冒充服务端来源上报", async () => {
      const LRC3 = "[00:01.00]一\n[00:02.00]二\n[00:03.00]三";
      const r = await call("POST", "/lyrics/recognized", "1", {
        bvid: BV3,
        cid: 2,
        v: 4,
        lyrics: LRC3,
        from: "screen",
      });
      expect(r.status).toBe(400);
    });
  });

  it("文本错误要带改好的歌词：可以改原文 / 译文 / 罗马音；没改、没有对应的轨都拒绝", async () => {
    const cid = 91;
    const lyrics =
      "[00:01.00]雨に濡れた小道\n[00:01.00]Ame ni nureta\n[00:01.00]雨后的小路\n[00:05.00]足跡攫う時の波\n[00:05.00]足迹带走时间";
    const job = await call("POST", "/align/jobs", "1", { bvid: BV, cid, lyrics });
    const done = await waitDone(job.json.id, "1");
    const hash = done.json.alignment.lyricsHash;
    const lines = done.json.alignment.lines as { text: string; translation?: string }[];
    const report = (body: object) => call("POST", "/lyrics/reports", "3", { bvid: BV, cid, lyricsHash: hash, ...body });

    const fixedTranslation = lines.map((l, i) => (i === 0 ? "雨后的小径" : (l.translation ?? ""))).join("\n");
    expect((await report({ track: "translation", corrected: fixedTranslation })).json).toMatchObject({
      track: "translation",
      corrected: fixedTranslation,
    });
    expect((await report({ track: "original", corrected: "雨に濡れた小路\n足跡攫う時の波" })).json.track).toBe(
      "original",
    );
    // 同一人对同一轨重复报错只更新；不同轨各是一条
    expect((await call("GET", "/admin/reports", "900")).json.items).toHaveLength(2);
    const again = await report({ track: "translation", corrected: "雨后的小径\n足迹带走了时间" });
    expect(again.json.corrected).toBe("雨后的小径\n足迹带走了时间");
    expect((await call("GET", "/admin/reports", "900")).json.items).toHaveLength(2);

    const same = lines.map(l => l.text).join("\n");
    for (const body of [
      { track: "lyrics", corrected: "x" },
      { track: "original" },
      { track: "original", corrected: "  \n" },
      { track: "original", corrected: `${same}\n\n` },
    ]) {
      expect((await report(body)).json.error.code).toBe("BAD_REQUEST");
    }
    const plain = await call("POST", "/align/jobs", "1", { bvid: BV, cid: 92, lyrics: LYRICS });
    const plainHash = (await waitDone(plain.json.id, "1")).json.alignment.lyricsHash;
    const none = await call("POST", "/lyrics/reports", "3", {
      bvid: BV,
      cid: 92,
      lyricsHash: plainHash,
      track: "romanization",
      corrected: "x",
    });
    expect(none.json.error.code).toBe("BAD_REQUEST");
  });
});

describe("管理员重跑对照：草稿不影响在用版本，发布后关掉报错", () => {
  it("审核页按报错重跑、并排对照、用重跑结果替换", async () => {
    const cid = 7;
    const first = await call("POST", "/align/jobs", "1", { bvid: BV, cid, lyrics: LYRICS });
    const done = await waitDone(first.json.id, "1");
    const hash = done.json.alignment.lyricsHash;
    const live = (await call("GET", `/lyrics/${BV}/${cid}`)).json.alignment;
    expect(live.lyricsHash).toBe(hash);

    const rep = await call("POST", "/lyrics/reports", "3", {
      bvid: BV,
      cid,
      lyricsHash: hash,
      note: "慢",
      corrected: "你好\n世界啊",
    });
    const before = await call("GET", `/admin/reports/${rep.json.id}`, "900");
    expect(before.json).toMatchObject({ draft: null, canRealign: true });

    expect((await call("POST", "/admin/realign", "1", { bvid: BV, cid, lyricsHash: hash })).status).toBe(403);
    const rerun = await call("POST", "/admin/realign", "900", { bvid: BV, cid, lyricsHash: hash });
    expect(rerun.status).toBe(202);
    expect((await waitDone(rerun.json.id, "900")).json).toMatchObject({ state: "done", draft: true });

    // 试听期间所有人拿到的仍是原来那份，报错详情里「被报的那份」也还在
    expect((await call("GET", `/lyrics/${BV}/${cid}`)).json.alignment.createdAt).toBe(live.createdAt);
    const after = await call("GET", `/admin/reports/${rep.json.id}`, "900");
    expect(after.json.alignment.createdAt).toBe(live.createdAt);
    expect(after.json.draft.createdAt).toBeGreaterThanOrEqual(live.createdAt);
    expect((await call("GET", `/admin/drafts/${BV}/${cid}`, "900")).json.draft.lyricsHash).toBe(hash);

    // 播放器里再点「重新对齐」直接拿到草稿，不重跑
    const again = await call("POST", "/align/jobs", "900", { bvid: BV, cid, lyrics: LYRICS, manual: true });
    expect(again.json).toMatchObject({ id: null, state: "done", draft: true });

    const pub = await call("POST", "/admin/published", "900", { bvid: BV, cid, lyricsHash: hash });
    expect(pub.json.alignment.createdAt).toBe(after.json.draft.createdAt);
    expect((await call("GET", `/admin/drafts/${BV}/${cid}`, "900")).json.draft).toBeNull();
    expect((await call("GET", `/admin/reports/${rep.json.id}`, "900")).json.report).toMatchObject({
      status: "resolved",
      reason: "已换成管理员重新对齐的版本",
    });
  });

  it("放弃草稿后恢复为没有草稿；没存原文的哈希不能在审核页重跑", async () => {
    const cid = 8;
    const m = await call("POST", "/align/jobs", "900", { bvid: BV, cid, lyrics: LYRICS, manual: true });
    const done = await waitDone(m.json.id, "900");
    const hash = done.json.alignment.lyricsHash;
    expect((await call("GET", `/lyrics/${BV}/${cid}`)).json.alignment).toBeNull();
    await call("POST", "/admin/drafts/discard", "900", { bvid: BV, cid, lyricsHash: hash });
    expect((await call("GET", `/admin/drafts/${BV}/${cid}`, "900")).json.draft).toBeNull();
    const missing = await call("POST", "/admin/realign", "900", { bvid: BV, cid, lyricsHash: "0123456789abcdef" });
    expect(missing.json.error.code).toBe("INPUT_UNAVAILABLE");
  });
});

it("隔离 HTTP：远端播放挡住领取，令牌绑定账号，后台发布后首播复用", async () => {
  const device = "12345678-1234-4123-8123-123456789012";
  const claim = () => call("POST", "/idle", "115", { mid: 115, device });
  expect((await call("POST", "/idle", undefined, { mid: 115, device })).status).toBe(401);
  expect((await call("POST", "/activity", undefined, { device, playing: true })).status).toBe(200);
  expect((await claim()).json.token).toBeUndefined();
  await call("POST", "/activity", undefined, { device, playing: false });
  const idleToken = (await claim()).json.token;
  expect(idleToken).toBeTruthy();
  const target = { bvid: BV, cid: "87121", lyrics: LYRICS };
  const submit = (mid: string) => call("POST", "/align/jobs", mid, { ...target, idleToken });
  expect((await submit("116")).status).toBe(409);
  const queued = await submit("115");
  expect(queued.status).toBe(202);
  const done = await waitDone(queued.json.id, "115");
  expect(done.json.state).toBe("done");
  await call("POST", "/idle", "115", { device, mid: 115, token: idleToken, release: true });
  expect((await call("GET", `/lyrics/${BV}/87121`)).json.alignment).toEqual(done.json.alignment);
  expect((await call("POST", "/align/jobs", "116", target)).json).toMatchObject({ id: null, state: "done" });
  expect((await submit("115")).status).toBe(409);
});

describe("按行修订已发布的歌词", () => {
  const original = "[00:16.690]某个标题\n[00:17.110]第一句\n[00:17.110]首句的译文\n[01:20.10]某个标题";
  const prepare = async (cid: number) => {
    const job = await call("POST", "/align/jobs", "1", { bvid: BV, cid, lyrics: original });
    await waitDone(job.json.id, "1");
    const path = `/lyrics/${BV}/${cid}`;
    const before = (await call("GET", path)).json.alignment;
    const body = {
      bvid: BV,
      cid,
      lyricsHash: before.lyricsHash,
      createdAt: before.createdAt,
      edits: [{ index: 0, omit: true }],
    };
    return { body, before, path };
  };

  it("排除开头一行而不重算时间；同名尾句和译文保留，试听和放弃不影响线上", async () => {
    const { body, before, path } = await prepare(510);
    expect((await call("POST", "/admin/drafts/correct", undefined, body)).status).toBe(401);
    expect((await call("POST", "/admin/drafts/correct", "2", body)).status).toBe(403);
    expect((await call("GET", `/admin/drafts/${BV}/510`, "900")).json.draft).toBeNull();
    const trial = await call("POST", "/admin/drafts/correct", "900", body);
    expect(trial.status).toBe(201);
    expect(trial.cache).toBe("no-store");
    expect(trial.json).toMatchObject({ id: null, state: "done", draft: true });
    const edited = trial.json.alignment;
    expect(edited.lines).toEqual(before.lines.slice(1));
    expect(edited.lines[0]).toMatchObject({ text: "第一句", translation: "首句的译文" });
    expect(edited.lines.at(-1).text).toBe("某个标题");
    expect(edited.lrc).toBe(before.lrc.split("\n").slice(1).join("\n"));
    expect(edited.lyricsHash).not.toEqual(before.lyricsHash);
    expect((await call("GET", path)).json.alignment).toEqual(before);
    const version = { bvid: BV, cid: 510, lyricsHash: edited.lyricsHash, draftCreatedAt: edited.createdAt };
    expect((await call("POST", "/admin/drafts/discard", "900", version)).status).toBe(200);
    expect((await call("POST", "/admin/published", "900", version)).status).toBe(409);
    expect((await call("GET", path)).json.alignment).toEqual(before);
  });

  it("发布后仅替换这一分 P，管理员再次重跑的输入也没有被排除的行", async () => {
    const { body, before, path } = await prepare(511);
    const other = await prepare(512);
    const edited = (await call("POST", "/admin/drafts/correct", "900", body)).json.alignment;
    const version = { bvid: BV, cid: 511, lyricsHash: edited.lyricsHash, draftCreatedAt: edited.createdAt };
    expect((await call("POST", "/admin/published", "900", { ...version, draftCreatedAt: -1 })).status).toBe(409);
    expect((await call("POST", "/admin/published", "900", version)).json).toMatchObject({
      source: "admin",
      alignment: edited,
    });
    expect((await call("GET", path)).json.alignment.lines).toEqual(before.lines.slice(1));
    const originalHit = await call("POST", "/align/jobs", "1", { bvid: BV, cid: 511, lyrics: original });
    expect(originalHit.json.alignment).toEqual(edited);
    expect((await call("GET", other.path)).json.alignment).toEqual(other.before);
    expect((await call("POST", "/admin/drafts/correct", "900", body)).status).toBe(409);
    const job = await call("POST", "/admin/realign", "900", version);
    const replay = await waitDone(job.json.id, "900");
    expect(replay.json.alignment.lines.map((l: { text: string }) => l.text)).toEqual(["第一句", "某个标题"]);
    expect((await call("GET", path)).json.alignment).toEqual(edited);
  });

  it("草稿绑定版本：另一位管理员先发布后，旧草稿不能覆盖新结果", async () => {
    const { body, path } = await prepare(513);
    const draft = (await call("POST", "/admin/drafts/correct", "900", body)).json.alignment;
    const alt = (
      await call("POST", "/admin/drafts/correct", "900", { ...body, edits: [{ index: 1, translation: "新翻译" }] })
    ).json.alignment;
    const publish = (a: { lyricsHash: string; createdAt: number }) =>
      call("POST", "/admin/published", "900", {
        bvid: BV,
        cid: 513,
        lyricsHash: a.lyricsHash,
        draftCreatedAt: a.createdAt,
      });
    expect((await publish(alt)).status).toBe(200);
    expect((await publish(draft)).json.error.code).toBe("ALIGNMENT_CHANGED");
    expect((await call("GET", `/admin/drafts/${BV}/513`, "900")).json.draft).toBeNull();
    expect((await call("GET", path)).json.alignment).toEqual(alt);
  });

  it("拒绝跨分 P、越界行号、整首排除、非法校时与伪造逐字数据", async () => {
    const { body, path, before } = await prepare(514);
    const send = (change: object) => call("POST", "/admin/drafts/correct", "900", { ...body, ...change });
    expect((await send({ cid: 515 })).status).toBe(409);
    expect((await send({ createdAt: 0 })).status).toBe(409);
    for (const edits of [
      [],
      null,
      [{ index: -1, omit: true }],
      [{ index: 3, omit: true }],
      [{ index: 1, words: [] }],
      [{ index: 1, translation: "注入\n另一行" }],
      [{ index: 0, startMs: -1 }],
      [{ index: 1, startMs: 5000 }],
      [{ index: 2, startMs: 200000 }],
      [
        { index: 1, omit: true },
        { index: 1, omit: true },
      ],
      [0, 1, 2].map(index => ({ index, omit: true })),
    ]) {
      expect((await send({ edits })).status).toBe(422);
    }
    expect((await call("GET", path)).json.alignment).toEqual(before);
  });

  it("用户失去管理权限后，修改内容不能降级成自动发布", async () => {
    const job = await call("POST", "/align/jobs", "2", { bvid: BV, cid: 516, manual: true, lyrics: LYRICS });
    expect(job.status).toBe(403);
    expect((await call("GET", `/lyrics/${BV}/516`)).json.alignment).toBeNull();
  });
});

it("只有管理员能看到失败步骤和版本信息，普通用户和管理员都拿不到原始异常", async () => {
  for (const cid of [517, 518]) {
    const job = await call("POST", "/align/jobs", "1", { bvid: BV, cid, lyrics: LYRICS });
    const regular = await waitDone(job.json.id, "1");
    expect(regular.json.state).toBe("failed");
    expect(regular.json.diagnostics).toBeUndefined();
    const admin = await call("GET", `/align/jobs/${job.json.id}`, "900");
    expect(admin.json.diagnostics).toMatchObject({ step: "download", inputLines: 2, lyricsHash: expect.any(String) });
    expect(JSON.stringify([regular.json, admin.json])).not.toContain("token=internal");
    if (cid === 518) {
      const cached = await call("POST", "/align/jobs", "900", { bvid: BV, cid, lyrics: LYRICS });
      expect(cached.json).toMatchObject({ id: null, diagnostics: { step: "cache", cachedAt: expect.any(Number) } });
      const ordinary = await call("POST", "/align/jobs", "2", { bvid: BV, cid, lyrics: LYRICS });
      expect(ordinary.json.diagnostics).toBeUndefined();
    }
  }
});
