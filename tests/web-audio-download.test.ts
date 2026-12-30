import { afterEach, expect, it, vi } from "vitest";

import { downloadWebAudio } from "@/platform/web-audio-download";

const { dash, audio, pages } = vi.hoisted(() => ({ dash: vi.fn(), audio: vi.fn(), pages: vi.fn() }));
vi.mock("@/common/utils/audio", () => ({ getDashUrl: dash, getAudioUrl: audio }));
vi.mock("@/service/player-pagelist", () => ({ getPlayerPagelist: pages }));

const audioUrl = "/__biu_proxy/bilibili/media/" + "a".repeat(40) + "?e=2000000000";
const media = { title: "曲/名", outputFileType: "audio" as const, bvid: "BVtest" };

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it("使用选中分集的同源链接直接下载，不创建 blob", async () => {
  dash.mockResolvedValue({ audioUrl });
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  await downloadWebAudio({ ...media, cid: 42 });
  expect(dash).toHaveBeenCalledWith("BVtest", 42);
  expect(pages).not.toHaveBeenCalled();
  expect(click.mock.instances[0]).toMatchObject({ download: "曲_名.m4a", isConnected: false });
  expect(click.mock.instances[0]).toMatchObject({ href: location.origin + audioUrl });
});

it("缺少分集编号时取首分集，拒绝外部地址", async () => {
  pages.mockResolvedValue({ code: 0, data: [{ cid: 7 }] });
  dash.mockResolvedValue({ audioUrl: "https://example.org/track" });
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click");
  await expect(downloadWebAudio(media)).rejects.toThrow("音频链接");
  expect(dash).toHaveBeenCalledWith("BVtest", 7);
  expect(click).not.toHaveBeenCalled();
});

it("音乐区无损文件使用 flac 后缀", async () => {
  audio.mockResolvedValue({ audioUrl, isLossless: true });
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  await downloadWebAudio({ ...media, sid: 8 });
  expect(audio).toHaveBeenCalledWith(8);
  expect(click.mock.instances[0]).toMatchObject({ download: "曲_名.flac" });
});
