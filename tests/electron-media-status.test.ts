import { describe, expect, it } from "vitest";

import { getPlaybackMediaStatus, rememberMediaRequest, rememberMediaStatus } from "../electron/network/media-status";

describe("桌面播放请求结果", () => {
  it("保留实际响应和连接错误，只让发起媒体请求的窗口读取", () => {
    const url = "https://upos.example.test/audio/sample.m4s";
    rememberMediaRequest({ id: 1, url, resourceType: "media", webContentsId: 8 });
    rememberMediaRequest({
      id: 1,
      url: "https://backup.example.test/sample.m4s",
      resourceType: "media",
      webContentsId: 8,
    });
    rememberMediaStatus(1, { httpStatus: 503 });
    rememberMediaStatus(1, { netError: "net::ERR_CONNECTION_CLOSED" });
    expect(getPlaybackMediaStatus(8, url)).toEqual({ httpStatus: 503, netError: "net::ERR_CONNECTION_CLOSED" });
    expect(getPlaybackMediaStatus(9, url)).toBeUndefined();

    rememberMediaRequest({ id: 2, url, resourceType: "media", webContentsId: 8 });
    expect(getPlaybackMediaStatus(8, url)).toEqual({});
    rememberMediaStatus(2, { httpStatus: 206 });
    expect(getPlaybackMediaStatus(8, url)).toEqual({ httpStatus: 206 });
  });
});
