import moment from "moment";

import { log } from "@/platform";
import { getAudioWebStreamUrl } from "@/service/audio-web-url";
import { getPlayerPlayurl, type DashAudio } from "@/service/player-playurl";
import { getUserSessionSignal, useUser } from "@/store/user";
import { collectStreamUrls } from "@shared/bilibili-stream";
import { getBilibiliMediaProxyExpiry, isBilibiliMediaProxyUrl } from "@shared/bilibili-web-proxy";

import { audioQualitySort } from "../constants/audio";
import { VideoFnval } from "../constants/video";
import { assertNotRateLimitedResponse, toBiliRateLimitError } from "./bili-rate-limit";
import { getUrlParams } from "./url";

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

interface AudioSource {
  audioUrl?: string;
  audioUrlCandidates?: string[];
  audioCodecs?: string;
  audioBandwidth?: number;
  videoUrl?: string;
  videoResolution?: string;
  isLossless: boolean;
  isDolby?: boolean;
}

interface AudioSourceFlight {
  controller: AbortController;
  session: AbortSignal;
  promise: Promise<AudioSource>;
  consumers: number;
}

const audioSourceFlights = new Map<string, AudioSourceFlight>();
const sourceAbortError = () => new DOMException("播放地址请求已取消", "AbortError");

function shareAudioSource(
  resource: readonly (string | number)[],
  signal: AbortSignal | undefined,
  load: (signal: AbortSignal) => Promise<AudioSource>,
): Promise<AudioSource> {
  const session = getUserSessionSignal();
  if (signal?.aborted) return Promise.reject(sourceAbortError());

  const key = JSON.stringify(resource);
  let flight = audioSourceFlights.get(key);
  if (!flight || flight.session !== session) {
    const controller = new AbortController();
    const pending = { controller, session, promise: load(controller.signal), consumers: 0 };
    audioSourceFlights.set(key, pending);
    const clear = () => {
      if (audioSourceFlights.get(key) === pending) audioSourceFlights.delete(key);
    };
    void pending.promise.then(clear, clear);
    flight = pending;
  }

  const pending = flight;
  pending.consumers++;
  return new Promise((resolve, reject) => {
    let detached = false;
    const detach = () => {
      if (detached) return false;
      detached = true;
      signal?.removeEventListener("abort", abort);
      session.removeEventListener("abort", abort);
      pending.consumers--;
      return true;
    };
    const abort = () => {
      if (!detach()) return;
      // 预取仍需要地址时，切走只撤回本次播放的等待。
      if (pending.consumers === 0) {
        if (audioSourceFlights.get(key) === pending) audioSourceFlights.delete(key);
        pending.controller.abort();
      }
      reject(sourceAbortError());
    };
    signal?.addEventListener("abort", abort, { once: true });
    session.addEventListener("abort", abort, { once: true });
    void pending.promise.then(
      source => {
        if (detach()) resolve(source);
      },
      error => {
        if (detach()) reject(error);
      },
    );
  });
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

export function getDashUrl(
  bvid: string,
  cid: string | number,
  audioQuality: AudioQuality = "auto",
  config?: { signal?: AbortSignal },
) {
  return shareAudioSource(["dash", bvid, String(cid), audioQuality], config?.signal, signal =>
    loadDashUrl(bvid, cid, audioQuality, signal),
  );
}

async function loadDashUrl(
  bvid: string,
  cid: string | number,
  audioQuality: AudioQuality,
  signal: AbortSignal,
): Promise<AudioSource> {
  try {
    const getUrlInfoRes = await getPlayerPlayurl(
      {
        bvid,
        cid,
        fnval: VideoFnval.AllDash,
      },
      { signal },
    );
    assertNotRateLimitedResponse(getUrlInfoRes, "playurl");

    const bestVideoInfo = getUrlInfoRes?.data?.dash?.video?.[0];
    const videoResolution = `${bestVideoInfo?.width}x${bestVideoInfo?.height}`;
    const videoUrl = collectStreamUrls(bestVideoInfo?.baseUrl, bestVideoInfo?.backupUrl)[0];
    const flacAudio = getUrlInfoRes?.data?.dash?.flac?.audio;
    const dolbyAudio = getUrlInfoRes?.data?.dash?.dolby?.audio?.[0];

    if (audioQuality === "auto" || audioQuality === "lossless") {
      if (flacAudio) {
        const audioUrlCandidates = collectStreamUrls(flacAudio.baseUrl, flacAudio.backupUrl);
        return {
          isLossless: true,
          audioCodecs: flacAudio.codecs.toLowerCase(),
          audioBandwidth: flacAudio.bandwidth,
          audioUrl: audioUrlCandidates[0] || "",
          audioUrlCandidates,
          videoUrl,
          videoResolution,
        };
      }

      if (dolbyAudio) {
        const audioUrlCandidates = collectStreamUrls(dolbyAudio.baseUrl, dolbyAudio.backupUrl);
        return {
          isLossless: false,
          isDolby: true,
          audioCodecs: dolbyAudio.codecs.toLowerCase(),
          audioBandwidth: dolbyAudio.bandwidth,
          audioUrl: audioUrlCandidates[0] || "",
          audioUrlCandidates,
          videoUrl,
          videoResolution: `${bestVideoInfo?.width}x${bestVideoInfo?.height}`,
        };
      }
    }

    const audioList = getUrlInfoRes?.data?.dash?.audio || [];
    const selectedAudio = selectAudioByQuality(audioList, audioQuality);
    const audioUrlCandidates = collectStreamUrls(selectedAudio?.baseUrl, selectedAudio?.backupUrl);
    return {
      isLossless: false,
      audioCodecs: selectedAudio?.codecs?.toLowerCase() || "",
      audioBandwidth: selectedAudio?.bandwidth,
      audioUrl: audioUrlCandidates[0] || "",
      audioUrlCandidates,
      videoUrl,
      videoResolution,
    };
  } catch (error) {
    if (signal.aborted) throw sourceAbortError();
    // 限流必须让调用方知道并停手；其余失败沿用「拿不到地址」的旧语义
    const rateLimited = toBiliRateLimitError(error, "playurl");
    if (rateLimited) throw rateLimited;
    log.error("[Get video play url error]", error);
    return {
      isLossless: false,
    };
  }
}

/**
 * 登录情况下获取音乐播放链接
 */
export const getAudioUrl = (sid: number | string, config?: { signal?: AbortSignal }) => {
  const user = useUser.getState().user;
  const quality = user?.vipStatus ? 3 : 2;
  const mid = user?.mid || 0;
  return shareAudioSource(["audio", String(sid), quality, mid], config?.signal, signal =>
    loadAudioUrl(sid, quality, mid, signal),
  );
};

async function loadAudioUrl(
  sid: number | string,
  quality: number,
  mid: number,
  signal: AbortSignal,
): Promise<AudioSource> {
  let res: Awaited<ReturnType<typeof getAudioWebStreamUrl>>;
  try {
    res = await getAudioWebStreamUrl({ songid: sid, quality, privilege: 2, mid, platform: "web" }, { signal });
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
}

/** 到期前预留的余量：暂停很久后回来点播放，地址可能在加载途中过期，提前换新更稳 */
const URL_EXPIRY_MARGIN_SECONDS = 120;

/** URL是否有效 */
export const isUrlValid = (url?: string): url is string => {
  if (!url) return false;
  if (isBilibiliMediaProxyUrl(url)) {
    // 同源 token 只活到服务端记录的到期时间；过期后必然 404，必须重新取址
    const expiry = getBilibiliMediaProxyExpiry(url);
    return expiry === undefined || moment().add(URL_EXPIRY_MARGIN_SECONDS, "seconds").isBefore(moment.unix(expiry));
  }
  return moment()
    .add(URL_EXPIRY_MARGIN_SECONDS, "seconds")
    .isBefore(moment.unix(Number(getUrlParams(url).deadline)));
};
