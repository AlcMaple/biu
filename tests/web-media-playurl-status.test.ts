import { describe, expect, test } from "vitest";

import { createDashReporter } from "../web-server/dash-diagnostics";
import { createMediaApiResponseTransformer } from "../web-server/media-proxy";
import { rewriteBilibiliMediaPayload } from "../web-server/media-response";
import { ProxyRequestError } from "../web-server/proxy-common";

const transformer = createMediaApiResponseTransformer({} as any);
const context = (status: number) => ({ request: {}, response: {}, status }) as any;
const html = Buffer.from("<html>412 Precondition Failed</html>");

describe("取址响应的上游状态码", () => {
  test.each([412, 429])("上游 %i 的非 JSON 正文原样透传，前端才能按状态码认出限流", status => {
    expect(transformer.transform(html, context(status))).toBe(html);
  });

  test("上游 200 却不是 JSON 仍按代理故障报 502", () => {
    expect(() => transformer.transform(html, context(200))).toThrow(ProxyRequestError);
  });
});

describe("DASH 空候选诊断", () => {
  const target = new URL("https://api.bilibili.com/x/player/wbi/playurl?bvid=BV1234567890&cid=123&secret=hidden");
  test("区分过滤、无效地址和登记失败；重复字段去重，视频不计入，日志不含签名", () => {
    const events: object[] = [];
    const report = createDashReporter(detail => events.push(detail));
    const denied = "https://bad.invalid:4483/upgcxcode/file?secret=hidden";
    const payload = {
      code: 0,
      data: {
        dash: {
          audio: [{ baseUrl: denied, base_url: denied, backupUrl: ["invalid"] }],
          flac: { audio: { baseUrl: "https://upos-sz-test.bilivideo.com/upgcxcode/file?secret=hidden" } },
          video: [{ baseUrl: denied }],
        },
      },
    };
    const body = Buffer.from(JSON.stringify(payload));
    const { payload: result } = rewriteBilibiliMediaPayload(payload, () => undefined);
    report(target, result, body);
    report(target, result, body);
    expect(events).toEqual([
      {
        stage: "no-candidates",
        code: 0,
        bvid: "BV1234567890",
        cid: "123",
        invalid: 1,
        rejected: 1,
        registration: 1,
        trackCount: 2,
        tracks: [
          { kind: "standard", before: 2, after: 0 },
          { kind: "flac", before: 1, after: 0 },
        ],
      },
    ]);
  });

  test("区分业务错误和缺轨，正常音轨保持安静", () => {
    const events: object[] = [];
    const report = createDashReporter(detail => events.push(detail));
    for (const payload of [
      { code: -404 },
      { code: 0, data: {} },
      { code: 0, data: { dash: { audio: [{ baseUrl: "local" }] } } },
    ]) {
      report(target, payload, Buffer.from(JSON.stringify(payload)));
    }
    expect(events).toMatchObject([
      { stage: "business", code: -404 },
      { stage: "no-tracks", code: 0 },
    ]);
  });
});

test("同一曲目从无候选到备用登记失败、部分成功和全部成功分别记录，不泄露地址", () => {
  const events: object[] = [];
  const report = createDashReporter(detail => events.push(detail));
  const target = new URL("https://api.bilibili.com/x/player/playurl?bvid=BV1234567890&cid=123");
  const payload = (urls: string[]) => ({ code: 0, data: { dash: { audio: urls.map(baseUrl => ({ baseUrl })) } } });
  const body = Buffer.from(JSON.stringify(payload(["https://bad.invalid/file", "https://bad.invalid/other"])));
  for (const [count, issued] of [
    [0, 0],
    [2, 0],
    [2, 1],
    [2, 2],
    [2, 2],
  ]) {
    report(target, payload([0, 1].map(i => (i < issued ? "private-token" : ""))), body, count);
  }
  expect(events).toMatchObject([
    { stage: "no-candidates" },
    { stage: "reserve-failed", reserveCount: 2, reserveIssued: 0 },
    { stage: "reserve-issued", reserveCount: 2, reserveIssued: 1 },
    { stage: "reserve-issued", reserveCount: 2, reserveIssued: 2, rejected: 2, tracks: [{ after: 1 }, { after: 1 }] },
  ]);
  expect(JSON.stringify(events)).not.toMatch(/private-token|bad.invalid/);
});
