import { expect, it, vi } from "vitest";

import { getDashUrl } from "@/common/utils/audio";
import { getPlayerPlayurl } from "@/service/player-playurl";

import { rewriteBilibiliMediaPayload } from "../web-server/media-response";

vi.mock("@/service/player-playurl", () => ({ getPlayerPlayurl: vi.fn() }));
vi.mock("@/service/audio-web-url", () => ({ getAudioWebStreamUrl: vi.fn() }));
vi.mock("@/store/user", () => ({ useUser: {} }));

const allowed = "https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/test.m4s";
const denied = "https://example.invalid:4483/upgcxcode/test.m4s";
const token = "/media/local-test";
const track = { base_url: allowed, backupUrl: [allowed], codecs: "ec-3", bandwidth: 320000 };

async function select(dash: object, quality: "auto" | "high" = "auto") {
  const register = vi.fn(() => token);
  const result = rewriteBilibiliMediaPayload(JSON.parse(JSON.stringify({ code: 0, data: { dash } })), register);
  vi.mocked(getPlayerPlayurl).mockResolvedValueOnce(result.payload as Awaited<ReturnType<typeof getPlayerPlayurl>>);
  return { source: await getDashUrl("BV1", 1, quality), register };
}

it("uses a later usable Dolby representation without mixing bytes or dropping to AAC", async () => {
  const dolby = { audio: [{ baseUrl: "https://example.invalid/v1/resource/file" }, track] };
  for (const audio of [[], [{ ...track, codecs: "mp4a" }]]) {
    const { source } = await select({ dolby, audio });
    expect(source).toMatchObject({ audioUrl: token, audioUrlCandidates: [token], isDolby: true, audioCodecs: "ec-3" });
  }
});

it("keeps FLAC priority and explicit standard quality", async () => {
  const dash = {
    flac: { audio: { ...track, codecs: "flac" } },
    dolby: { audio: [track] },
    audio: [{ ...track, codecs: "mp4a" }],
  };
  expect((await select(dash)).source.audioCodecs).toBe("flac");
  expect((await select(dash, "high")).source.audioCodecs).toBe("mp4a");
});

it("does not turn rejected audio, video or metadata into registered sources", async () => {
  const { source, register } = await select({
    audio: [{ baseUrl: denied }],
    video: [{ baseUrl: denied }],
    extra: { baseUrl: denied },
  });
  expect(register).not.toHaveBeenCalled();
  expect(source.audioUrl).toBeFalsy();
});

it("does not retry registration on other hosts", () => {
  const register = vi.fn(() => undefined);
  rewriteBilibiliMediaPayload({ data: { dash: { audio: [{ baseUrl: allowed }] } } }, register);
  expect(register).toHaveBeenCalledTimes(1);
});
