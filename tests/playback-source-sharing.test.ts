import { beforeEach, expect, test, vi } from "vitest";

import { createTestUser } from "@/common/constants/test-account";
import { getAudioUrl, getDashUrl } from "@/common/utils/audio";
import { getAudioWebStreamUrl, type AudioStreamUrlResponse } from "@/service/audio-web-url";
import { getPlayerPlayurl, type PlayerPlayurlResponse } from "@/service/player-playurl";
import { useUser } from "@/store/user";

vi.mock("@/service/player-playurl", () => ({ getPlayerPlayurl: vi.fn() }));
vi.mock("@/service/audio-web-url", () => ({ getAudioWebStreamUrl: vi.fn() }));

const dashRequest = vi.mocked(getPlayerPlayurl);
const audioRequest = vi.mocked(getAudioWebStreamUrl);
const highUrl = "https://cdn.test/high.m4s";
const lowUrl = "https://cdn.test/low.m4s";
const dash = {
  code: 0,
  data: {
    dash: {
      audio: [
        { id: 30280, bandwidth: 320_000, codecs: "mp4a", baseUrl: highUrl },
        { id: 30232, bandwidth: 96_000, codecs: "mp4a", baseUrl: lowUrl },
      ],
    },
  },
} as PlayerPlayurlResponse;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(settle => {
    resolve = settle;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.resetAllMocks();
  useUser.getState().clear();
});

test("DASH 只合并同一视频、同一分 P 和同一音质的在途取址", async () => {
  const response = deferred<PlayerPlayurlResponse>();
  dashRequest.mockReturnValue(response.promise);
  const high = getDashUrl("BV_a", 1, "high");
  const sameHigh = getDashUrl("BV_a", "1", "high");
  const low = getDashUrl("BV_a", 1, "low");
  const otherPage = getDashUrl("BV_a", 2, "high");
  const otherVideo = getDashUrl("BV_b", 1, "high");

  expect(dashRequest).toHaveBeenCalledTimes(4);
  response.resolve(dash);
  const sources = await Promise.all([high, sameHigh, low, otherPage, otherVideo]);
  expect(sources.map(source => source.audioUrl)).toEqual([highUrl, highUrl, lowUrl, highUrl, highUrl]);
});

test("撤回一个等待者时，保留仍有等待者的取址", async () => {
  const response = deferred<PlayerPlayurlResponse>();
  dashRequest.mockReturnValue(response.promise);
  const prefetch = getDashUrl("BV_a", 1);
  const controller = new AbortController();
  const playing = getDashUrl("BV_a", 1, "auto", { signal: controller.signal });
  const canceled = expect(playing).rejects.toMatchObject({ name: "AbortError" });

  controller.abort();
  await canceled;

  expect(dashRequest).toHaveBeenCalledTimes(1);
  expect(dashRequest.mock.calls[0][1]?.signal?.aborted).toBe(false);
  response.resolve(dash);
  await expect(prefetch).resolves.toMatchObject({ audioUrl: highUrl });
});

test("最后一个等待者撤回后中止请求，旧请求晚到也不会清掉下一次取址", async () => {
  const old = deferred<PlayerPlayurlResponse>();
  const fresh = deferred<PlayerPlayurlResponse>();
  dashRequest.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
  const controller = new AbortController();
  const canceled = expect(getDashUrl("BV_a", 1, "auto", { signal: controller.signal })).rejects.toMatchObject({
    name: "AbortError",
  });

  controller.abort();
  expect(dashRequest.mock.calls[0][1]?.signal?.aborted).toBe(true);
  const next = getDashUrl("BV_a", 1);
  old.resolve(dash);
  await old.promise;
  await canceled;

  const joined = getDashUrl("BV_a", 1);
  fresh.resolve(dash);
  await expect(next).resolves.toMatchObject({ audioUrl: highUrl });
  await expect(joined).resolves.toMatchObject({ audioUrl: highUrl });
  expect(dashRequest).toHaveBeenCalledTimes(2);
});

test("音频区同一个账号重新建立会话时，不能接到旧会话的在途请求", async () => {
  const user = createTestUser();
  useUser.setState({ user });
  const first = deferred<AudioStreamUrlResponse>();
  const second = deferred<AudioStreamUrlResponse>();
  audioRequest.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const obsolete = getAudioUrl(123).then(
    () => "resolved",
    (error: unknown) => error,
  );

  await useUser.getState().updateUser({ sessionChanged: true });
  const pending = getAudioUrl(123);
  const joined = getAudioUrl("123");
  first.resolve({ code: 0, data: { cdns: ["https://cdn.test/old.m4s"] } } as AudioStreamUrlResponse);
  second.resolve({ code: 0, data: { cdns: [highUrl] } } as AudioStreamUrlResponse);

  expect(await obsolete).toMatchObject({ name: "AbortError" });
  expect(audioRequest.mock.calls[0][1]?.signal?.aborted).toBe(true);
  const expectedParams = { songid: 123, quality: user.vipStatus ? 3 : 2, mid: user.mid };
  expect(audioRequest).toHaveBeenCalledTimes(2);
  expect(audioRequest.mock.calls[0][0]).toMatchObject(expectedParams);
  expect(audioRequest.mock.calls[1][0]).toMatchObject(expectedParams);
  await expect(pending).resolves.toMatchObject({ audioUrl: highUrl });
  await expect(joined).resolves.toMatchObject({ audioUrl: highUrl });
});
