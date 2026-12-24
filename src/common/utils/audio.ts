import { getAudioWebStreamUrl } from "@/service/audio-web-url";
import { getPlayerPlayurl, type DashAudio } from "@/service/player-playurl";
import { useUser } from "@/store/user";
import { collectStreamUrls } from "@shared/bilibili-stream";
import { isBilibiliMediaProxyUrl } from "@shared/bilibili-web-proxy";

import { audioQualitySort } from "../constants/audio";
import { VideoFnval } from "../constants/video";
import { isSandbox } from "../offline-demo";
import { assertNotRateLimitedResponse, toBiliRateLimitError } from "./bili-rate-limit";
import { readDashAudioSegmentBase, type DashAudioSegmentBase } from "./dash-audio-index";
import { getPlaybackUrlExpiry, isPlaybackUrlExpiring } from "./playback-url";

/**
 * B 站「资源已永久失效」错误码：稿件被删除 / 设为不可见 / 仅 UP 主可见、音频被下架等。
 * 命中这些码即可安全地从播放列表剔除该歌曲；网络超时、参数错误等临时或非删除类故障
 * **不在此列**，避免把临时问题误判成失效而删掉用户的歌。
 * - 视频：-404 无视频、62002 稿件不可见、62012 仅 UP 主可见（见 player-playurl / web-interface-view）。
 * - 音频：7201006 音频不存在或已下架（见 audio-song-info / audio-web-url）。
 */
const RESOURCE_GONE_CODES = new Set([-404, 62002, 62012, 7201006]);

/** 判断 B 站接口返回码是否表示资源已永久失效（被删除 / 下架 / 不可见）。 */
export const isResourceGoneCode = (code?: number): boolean => typeof code === "number" && RESOURCE_GONE_CODES.has(code);

interface DashPlaybackSource {
  sandboxTurn?: string;
  duration?: number;
  audioUrl?: string;
  audioUrlCandidates?: string[];
  audioCodecs?: string;
  audioBandwidth?: number;
  audioSegmentBase?: DashAudioSegmentBase;
  videoUrl?: string;
  isLossless: boolean;
  isDolby?: boolean;
}

function sortAudio(audio: DashAudio[]) {
  return audio.toSorted((a, b) => {
    if (a.bandwidth !== b.bandwidth) {
      return b.bandwidth - a.bandwidth;
    }

    const indexA = audioQualitySort.indexOf(a.id);
    const indexB = audioQualitySort.indexOf(b.id);
    if (indexA === -1) return 1;
    if (indexB === -1) return -1;
    return indexB - indexA;
  });
}

function selectAudioByQuality(audioList: DashAudio[], quality: AudioQuality): DashAudio | undefined {
  if (!audioList.length) return undefined;

  const sortedList = sortAudio(audioList);

  switch (quality) {
    case "high":
      return sortedList[0];
    case "medium": {
      const midIndex = Math.floor((sortedList.length - 1) / 2);
      return sortedList[midIndex];
    }
    case "low":
      return sortedList[sortedList.length - 1];
    default:
      return sortedList[0];
  }
}

function collectDashUrls(stream?: Pick<DashAudio, "baseUrl" | "base_url" | "backupUrl" | "backup_url">) {
  return collectStreamUrls(stream?.baseUrl || stream?.base_url, [
    ...(stream?.backupUrl ?? []),
    ...(stream?.backup_url ?? []),
  ]);
}

function describeDashAudio(stream?: DashAudio) {
  const audioUrlCandidates = collectDashUrls(stream);
  return {
    audioUrl: audioUrlCandidates[0] || "",
    audioUrlCandidates,
    audioCodecs: stream?.codecs?.toLowerCase() || "",
    audioBandwidth: stream?.bandwidth,
    audioSegmentBase: readDashAudioSegmentBase(stream?.SegmentBase) ?? readDashAudioSegmentBase(stream?.segment_base),
  };
}

export async function getDashUrl(
  bvid: string,
  cid: string | number,
  audioQuality: AudioQuality = "auto",
  config?: { signal?: AbortSignal; sandboxTurn?: string; previousTurn?: string },
): Promise<DashPlaybackSource> {
  try {
    const sandboxTurn = isSandbox ? (config?.sandboxTurn ?? crypto.randomUUID()) : undefined;
    const getUrlInfoRes = await getPlayerPlayurl(
      {
        bvid,
        cid,
        fnval: VideoFnval.AllDash,
        ...(sandboxTurn && { session: config?.previousTurn ? sandboxTurn + "." + config.previousTurn : sandboxTurn }),
      },
      config,
    );
    assertNotRateLimitedResponse(getUrlInfoRes, "playurl");

    const bestVideoInfo = getUrlInfoRes?.data?.dash?.video?.[0];
    const videoUrl = collectDashUrls(bestVideoInfo)[0];
    const flacAudio = getUrlInfoRes?.data?.dash?.flac?.audio;

    if (audioQuality === "auto" || audioQuality === "lossless") {
      if (flacAudio) {
        const source = describeDashAudio(flacAudio);
        if (source.audioUrl)
          return {
            ...source,
            isLossless: true,
            videoUrl,
          };
      }

      const dolbyTracks = getUrlInfoRes?.data?.dash?.dolby?.audio;
      for (const dolbyAudio of Array.isArray(dolbyTracks) ? dolbyTracks : []) {
        const source = describeDashAudio(dolbyAudio);
        if (source.audioUrl)
          return {
            ...source,
            isLossless: false,
            isDolby: true,
            videoUrl,
          };
      }
    }

    const audioList = (getUrlInfoRes?.data?.dash?.audio ?? []).filter(
      track => track.baseUrl || track.base_url || track.backupUrl?.length || track.backup_url?.length,
    );
    return {
      ...describeDashAudio(selectAudioByQuality(audioList, audioQuality)),
      ...(sandboxTurn && { sandboxTurn, duration: getUrlInfoRes?.data?.dash?.duration }),
      isLossless: false,
      videoUrl,
    };
  } catch (error) {
    // 把传输失败折叠成空响应会额外触发一次稿件核查。
    throw toBiliRateLimitError(error, "playurl") ?? error;
  }
}

/**
 * 登录情况下获取音乐播放链接
 */
export const getAudioUrl = async (sid: number | string, config?: { signal?: AbortSignal }) => {
  let res: Awaited<ReturnType<typeof getAudioWebStreamUrl>>;
  try {
    res = await getAudioWebStreamUrl(
      {
        songid: sid,
        quality: useUser.getState().user?.vipStatus ? 3 : 2,
        privilege: 2,
        mid: useUser.getState().user?.mid || 0,
        platform: "web",
      },
      config,
    );
  } catch (error) {
    throw toBiliRateLimitError(error, "audio-url") ?? error;
  }
  assertNotRateLimitedResponse(res, "audio-url");

  const isFlac = res?.data?.type === 3;
  const audioUrlCandidates = collectStreamUrls(undefined, res?.data?.cdns);

  return {
    audioUrl: audioUrlCandidates[0],
    audioUrlCandidates,
    audioCodecs: isFlac ? "flac" : "",
    isLossless: isFlac,
  };
};

/** URL是否有效 */
export const isUrlValid = (url?: string): url is string => {
  if (!url) return false;
  // 旧版同源 token 没有到期提示，能否复用由 BFF 判定。
  return (isBilibiliMediaProxyUrl(url) || getPlaybackUrlExpiry(url) !== undefined) && !isPlaybackUrlExpiring(url);
};
