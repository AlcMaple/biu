import { getAudioUrl, getDashUrl } from "@/common/utils/audio";
import { assertNotRateLimitedResponse } from "@/common/utils/bili-rate-limit";
import { getPlayerPagelist } from "@/service/player-pagelist";
import { isBilibiliMediaProxyUrl } from "@shared/bilibili-web-proxy";

async function resolveTrack({ sid, bvid, cid }: MediaDownloadInfo) {
  if (sid) {
    const track = await getAudioUrl(sid);
    return { url: track.audioUrl, extension: track.isLossless ? "flac" : "m4a" };
  }
  if (!bvid) throw new Error("缺少视频或音频编号");
  if (!cid) {
    const pages = await getPlayerPagelist({ bvid });
    assertNotRateLimitedResponse(pages, "pagelist");
    cid = pages?.data?.[0]?.cid;
  }
  if (!cid) throw new Error("未找到视频分集");
  const track = await getDashUrl(bvid, cid);
  return { url: track.audioUrl, extension: "m4a" };
}

export async function downloadWebAudio(media: MediaDownloadInfo) {
  const { url, extension } = await resolveTrack(media);
  if (!isBilibiliMediaProxyUrl(url)) throw new Error("未获取到可下载的音频链接");
  const link = document.createElement("a");
  link.href = url;
  const name = media.title.replace(/[\\/:*?"<>|\p{Cc}]/gu, "_").trim() || "audio";
  link.download = `${name}.${extension}`;
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
  }
}
