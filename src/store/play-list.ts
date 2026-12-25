import { addToast } from "@heroui/react";
import { isAxiosError } from "axios";
import { remove } from "es-toolkit/array";
import { uniqueId } from "es-toolkit/compat";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { immer } from "zustand/middleware/immer";

import type { DashAudioSegmentBase } from "@/common/utils/dash-audio-index";

import { getPlayModeList, PlayMode } from "@/common/constants/audio";
import { isSandbox, isStaticDemo } from "@/common/offline-demo";
import { getAudioUrl, getDashUrl, isResourceGoneCode, isUrlValid } from "@/common/utils/audio";
import { resumeAudioGraph } from "@/common/utils/audio-graph";
import {
  assertNotRateLimitedResponse,
  BILI_RATE_LIMIT_MESSAGE,
  isBiliRateLimitError,
  isBiliRateLimitStatus,
  toBiliRateLimitError,
} from "@/common/utils/bili-rate-limit";
import { tryBv2av } from "@/common/utils/bv";
import {
  DEFAULT_PREFETCH_LEAD_SECONDS,
  desktopPlaybackHost,
  desktopPrefetchLeadSeconds,
  rememberDesktopPreparation,
  type DesktopPreparationSample,
} from "@/common/utils/desktop-playback-memory";
import { InvalidMediaRange, MediaReadError } from "@/common/utils/media-byte-stream";
import {
  attachMediaSourceAudio,
  isAppleMobileWebKit,
  MediaFetchError,
  shouldUseMediaSource,
  type MediaSourceController,
} from "@/common/utils/media-source";
import { beginPlayReport, endPlayReport, reportHeartbeat } from "@/common/utils/play-report";
import {
  forgetPlaybackHost,
  playbackMemoryKey,
  rememberedPlaybackUrl,
  rememberPlaybackHost,
  type PlaybackHosts,
} from "@/common/utils/playback-memory";
import { createPlaybackRequests } from "@/common/utils/playback-requests";
import {
  probeWebPlaybackSource,
  schedulePlaybackSourceProbe,
  waitForPlaybackSourceSwitch,
  type NextPlaybackSourceProbe,
} from "@/common/utils/playback-source-probe";
import {
  isPlaybackUrlExpiring,
  isSamePlaybackUrl,
  normalizePlaybackUrl,
  sanitizePersistedPlaybackUrls,
} from "@/common/utils/playback-url";
import { stripHtml } from "@/common/utils/str";
import { formatUrlProtocol } from "@/common/utils/url";
import platform, { isElectron, log } from "@/platform";
import { getAudioSongInfo } from "@/service/audio-song-info";
import { getPlayerPagelist } from "@/service/player-pagelist";
import { getWebInterfaceView, type WebInterfaceViewData } from "@/service/web-interface-view";
import { isAllowedBilibiliMediaUrl } from "@shared/bilibili-media-source";
import {
  BILIBILI_MEDIA_TOKEN_MISS_HEADER,
  getBilibiliMediaSourceId,
  isBilibiliMediaProxyUrl,
  isRejectedBilibiliMediaSource,
} from "@shared/bilibili-web-proxy";

import { useLocalFavItemsStore } from "./local-fav-items";
import { usePlayProgress } from "./play-progress";
import { recordPlayCount } from "./play-ranking";
import { createPlayRankingTracker } from "./play-ranking-tracker";
import { bindSleepTimer, consumeSleepTimerOnEnded } from "./sleep-timer";
import { getUserSessionSignal, useUser } from "./user";
import { forgetWebPlaybackHost, initWebPlaybackMemoryMigration, rememberWebPlaybackHost } from "./web-playback-memory";

export type PlayDataType = "mv" | "audio";

export interface PlayData {
  sandboxTurn?: string;
  id: string;
  /** 视频标题 */
  title: string;
  /** 类型 */
  type: PlayDataType;
  /** 视频id */
  bvid?: string;
  /** 音频id */
  sid?: number;
  /** 视频aid,部分视频操作需要，例如收藏 */
  aid?: string;
  /** 视频分集id */
  cid?: string;
  /** 视频封面 */
  cover?: string;
  /** UP name */
  ownerName?: string;
  /** up mid */
  ownerMid?: number;
  /** 是否为多集视频 */
  hasMultiPart?: boolean;
  /** 分集标题 */
  pageTitle?: string;
  /** 分集封面 */
  pageCover?: string;
  /** 分集id */
  pageIndex?: number;
  /** 视频总分集数 */
  totalPage?: number;
  /** 视频时长 单位为秒 */
  duration?: number;
  /** 音频码率（bps）。MSE 用它把跳转目标换算成字节偏移，实现「跳转秒起」 */
  audioBandwidth?: number;
  audioSegmentBase?: DashAudioSegmentBase;
  /** 视频音频url */
  audioUrl?: string;
  /** 候选音频地址（正规源优先、PCDN 兜底），播放失败时自动换源重试 */
  audioUrlCandidates?: string[];
  /** 视频url */
  videoUrl?: string;
  /** 是否为无损音频 */
  isLossless?: boolean;
  /** 是否为杜比音频 */
  isDolby?: boolean;
  /** 音频编码串（如 mp4a.40.2 / mp4a.40.5 / fLaC）。MSE 必须按真实编码声明才能解析 */
  audioCodecs?: string;
  /** 来源 */
  source?: "local" | "online";
  /** 播放量快照（收藏进本地歌单时直接沿用，省去回查 infos） */
  playCount?: number;
  /** 用户自定义歌手（覆盖 ownerName 显示，目前仅作用于精美播放器） */
  customArtist?: string;
}

interface State {
  // 播放/暂停
  isPlaying: boolean;
  // 静音
  isMuted: boolean;
  // 音量 0-1
  volume: number;
  // 播放模式
  playMode: PlayMode;
  // 播放速率（0.5x - 2.0x）
  rate: number;
  // 总时长（秒）
  duration: number | undefined;
  /** 播放队列 */
  list: PlayData[];
  /** 当前播放视频id */
  playId?: string;
  /** 下一个播放视频id */
  nextId?: string;
  /** 是否在随机播放模式下保持视频分集顺序 */
  shouldKeepPagesOrderInRandomPlayMode: boolean;
  /** 随机播放历史栈：游标左侧已播放的歌曲 id 序列 */
  randomHistory: string[];
  /** 随机播放前向队列：游标右侧已探索过（回退后可再前进）的歌曲 id 序列 */
  randomFuture: string[];
  /** 本轮随机已播歌曲 id 集合：用于「播完全部歌曲前不重复」，全部播完后清空开启新一轮 */
  randomPlayedIds: string[];
  desktopPlaybackHosts: PlaybackHosts;
  desktopPreparationSamples: DesktopPreparationSample[];
}

export interface PlayItem {
  type: PlayDataType;
  id?: string;
  source?: "local" | "online";
  audioUrl?: string;
  title: string;
  bvid?: string;
  sid?: number;
  cover?: string;
  ownerName?: string;
  ownerMid?: number;
  /** 目标分集 cid（多P视频时用于直接播放指定分集） */
  cid?: string;
  /** 播放量快照（随歌曲一路带下来，收藏时直接沿用，无需回查 infos） */
  playCount?: number;
  /** 视频/音频时长（秒，收藏时直接沿用，无需重新请求详情） */
  duration?: number;
}

interface Action {
  togglePlay: () => void;
  toggleMute: () => void;
  setVolume: (volume: number) => void; // 0-1
  togglePlayMode: () => void;
  setRate: (rate: number) => void; // 0.5-2.0
  seek: (s: number) => void;
  setShouldKeepPagesOrderInRandomPlayMode: (shouldKeep: boolean) => void;

  init: VoidFunction;
  play: (params: PlayItem, loadedVideo?: WebInterfaceViewData) => Promise<void>;
  playListItem: (id: string) => Promise<void>;
  playList: (items: PlayItem[]) => Promise<void>;
  addToNext: (item: PlayItem) => void;
  addList: (items: PlayItem[]) => void;
  delPage: (id: string) => void;
  /** 实现是 async（删当前歌时要等续播链路走完），声明必须如实反映，否则调用方的 await 形同虚设 */
  del: (id: string) => Promise<void>;
  clear: () => void;
  next: () => Promise<void>;
  prev: () => Promise<void>;

  getAudio: () => HTMLAudioElement;
  getPlayItem: () => PlayData | undefined;
  setCustomArtist: (id: string, artist: string | undefined) => void;
  /** 本地歌单重命名后，按曲目身份同步播放队列中的显示标题，避免播放栏/播放队列仍显示旧名 */
  renameTrack: (target: Pick<PlayItem, "type" | "source" | "id" | "bvid" | "sid" | "cid">, newTitle: string) => void;
}

const idGenerator = () => `${Date.now()}${uniqueId()}`;

/** 去重压入：仅当 id 不在数组中时追加（用于维护本轮随机已播集合） */
const pushUnique = (arr: string[], id: string) => {
  if (!arr.includes(id)) {
    arr.push(id);
  }
};

const shareQueuedDashRequest = createPlaybackRequests<Awaited<ReturnType<typeof getDashUrl>>>();
const shareQueuedAudioRequest = createPlaybackRequests<Awaited<ReturnType<typeof getAudioUrl>>>();
const shareQueuedPageRequest = createPlaybackRequests<Awaited<ReturnType<typeof getPlayerPagelist>>>();

type AudioSources = Pick<
  PlayData,
  "audioUrl" | "audioUrlCandidates" | "audioCodecs" | "audioBandwidth" | "isLossless" | "isDolby"
>;

function preferDesktopSource<T extends AudioSources>(source: T, track: Parameters<typeof playbackMemoryKey>[0]): T {
  if (!source) return source;
  const key = playbackMemoryKey(track, source, useUser.getState().user?.mid ?? 0);
  if (!key) return source;
  const candidates = [source.audioUrl, ...(source.audioUrlCandidates ?? [])].filter((url): url is string =>
    Boolean(url && !isPlaybackUrlExpiring(url)),
  );
  const preferred = rememberedPlaybackUrl(
    usePlayList.getState().desktopPlaybackHosts,
    key,
    candidates,
    desktopPlaybackHost,
  );
  return preferred && preferred !== source.audioUrl ? { ...source, audioUrl: preferred } : source;
}

function preferPlaybackSource<T extends AudioSources>(
  response: Promise<T>,
  track: Parameters<typeof playbackMemoryKey>[0],
) {
  return isElectron ? response.then(source => preferDesktopSource(source, track)) : response;
}

let lastPlayedSandboxTurn: string | undefined;

const getQueuedDashUrl = (bvid: string, cid: string | number, signal: AbortSignal) => {
  const response = shareQueuedDashRequest(JSON.stringify([bvid, String(cid)]), signal, requestSignal =>
    getDashUrl(bvid, cid, undefined, {
      signal: requestSignal,
      ...(isSandbox && { previousTurn: lastPlayedSandboxTurn }),
    }),
  );
  return preferPlaybackSource(response, { type: "mv", bvid, cid: String(cid) });
};

const getQueuedAudioUrl = (sid: number, signal: AbortSignal) => {
  const response = shareQueuedAudioRequest(String(sid), signal, requestSignal =>
    getAudioUrl(sid, { signal: requestSignal }),
  );
  return preferPlaybackSource(response, { type: "audio", sid });
};

const getMVData = async (bvid: string, existing?: PlayData, signal?: AbortSignal): Promise<PlayData[]> => {
  // 队列已有标题、封面、作者，切歌只缺分 P。view 可能捎带数 MB 的合集详情，
  // 让预取和切歌都卡在同一大响应上；pagelist 返回相同的 pages，不下载无关合集。
  if (existing) {
    const res = signal
      ? await shareQueuedPageRequest(bvid, signal, requestSignal =>
          getPlayerPagelist({ bvid }, { signal: requestSignal }),
        )
      : await getPlayerPagelist({ bvid });
    assertNotRateLimitedResponse(res, "pagelist");
    const pages = res?.data || [];
    const aid = existing.aid || tryBv2av(bvid);
    const hasMultiPart = pages.length > 1;
    return pages.map(page => ({
      ...existing,
      aid: aid ? String(aid) : undefined,
      id: idGenerator(),
      cid: String(page.cid),
      hasMultiPart,
      pageIndex: page.page,
      pageTitle: hasMultiPart ? page.part : existing.pageTitle || existing.title,
      // 单 P 视频的 first_frame 只是视频截帧，队列里的封面列表里早已加载成功；
      // 优先用它，别换成一张可能加载不出来（播放栏、全屏页整块白）的截帧地址
      pageCover: formatUrlProtocol(
        hasMultiPart
          ? page.first_frame || existing.pageCover || existing.cover
          : existing.cover || existing.pageCover || page.first_frame,
      ),
      totalPage: pages.length,
      duration: page.duration,
    }));
  }

  const res = await getWebInterfaceView({ bvid });
  assertNotRateLimitedResponse(res, "view");
  return toVideoPlayData(bvid, res?.data);
};

function toVideoPlayData(bvid: string, data?: WebInterfaceViewData): PlayData[] {
  if (!data?.pages?.length) return [];
  const { pages } = data;
  const hasMultiPart = pages.length > 1;
  return pages.map(page => ({
    id: idGenerator(),
    type: "mv",
    bvid,
    aid: String(data.aid),
    cid: String(page.cid),
    title: data.title,
    cover: formatUrlProtocol(data.pic),
    ownerName: data.owner?.name,
    ownerMid: data.owner?.mid,
    hasMultiPart,
    // 元数据回查本就拉了 stat，顺手带上播放量，收藏时无需再查 infos
    playCount: data.stat?.view,
    pageIndex: page.page,
    pageTitle: hasMultiPart ? page.part : data.title,
    pageCover: formatUrlProtocol(hasMultiPart ? page.first_frame || data.pic : data.pic),
    totalPage: pages.length,
    duration: page.duration,
  }));
}

const getAudioData = async (sid: number) => {
  const res = await getAudioSongInfo({ sid });
  assertNotRateLimitedResponse(res, "audio info");

  return [
    {
      id: idGenerator(),
      type: "audio" as PlayDataType,
      sid,
      title: res?.data?.title || "",
      cover: formatUrlProtocol(res?.data?.cover || ""),
      duration: res?.data?.duration || 0,
      ownerName: res?.data?.author || "",
      ownerMid: res?.data?.uid || 0,
    },
  ];
};

/**
 * 同一条提示的最小间隔：换源自救 / 自动跳过在弱网下可能连续触发，
 * 不去重会像刷屏一样连弹十几个 toast（移动端网页尤其明显）。
 */
const TOAST_THROTTLE_MS = 4000;
const lastToastAt = new Map<string, number>();

const toastThrottled = (title: string, color: "danger" | "warning") => {
  const now = Date.now();
  const last = lastToastAt.get(title);
  if (last !== undefined && now - last < TOAST_THROTTLE_MS) return;
  lastToastAt.set(title, now);
  addToast({
    title,
    color,
  });
};

const toastError = (title: string) => {
  toastThrottled(title, "danger");
};

/** 换源等过程性提示：短暂自动消失，不打断使用 */
const toastInfo = (title: string) => {
  toastThrottled(title, "warning");
};

const sanitizeTitle = (title: string) => stripHtml(title);

/**
 * iOS 的 WebKit（iOS 上所有浏览器都是 WKWebView，Chrome 同样受影响）只允许在用户手势
 * 里启动媒体播放，而这个手势令牌**在 await 网络请求之后就失效了**。
 * 点歌 → `await getDashUrl()` 取播放地址 → `audio.play()` 这条链路里，play() 已经不在
 * 手势中，于是被拒（NotAllowedError）
 *
 * 解法：在点击的同步阶段先对媒体元素调一次 `load()`。WebKit 在用户手势中调用 load()
 * 会解除该元素的手势限制，之后再异步换 src / play() 就不再被拦。
 * 只在元素还没有 src 时做：已有源时 load() 会把播放进度清零。
 */
let audioGestureUnlocked = false;

/**
 * 浏览器因缺少用户手势拒绝了播放（NotAllowedError）时置位。
 *
 * 一旦置位，自动换源 / 自动跳下一首全部停手：这些路径最终都要调 `play()`，而在没有
 * 新手势前 `play()` 必然再次被拒，继续重试只会变成「NotAllowed 刷屏 + 请求风暴」
 * （手机端实测日志就是这个现象）。改为停下并提示用户「再点一次」，等真正的手势到来。
 * 下一次 `play()` / `togglePlay()`（都是真实手势）会经 primeAudioForGesture 复位。
 */
let awaitingUserGesture = false;

// 限流和服务错误都需要等新的播放操作，尤其不能在预取失败后自动切到同一首重试。
let automaticPlaybackHold: string | undefined;

const playbackServerErrorMessage = (status: number) => `播放服务暂时不可用（HTTP ${status}），请稍后再点播放`;

const enterRateLimitHold = (detail: string) => {
  const firstHit = automaticPlaybackHold !== BILI_RATE_LIMIT_MESSAGE;
  automaticPlaybackHold = BILI_RATE_LIMIT_MESSAGE;
  if (firstHit) log.warn("被 B 站限流，停止自动重试", { detail });
  pauseInterruptedSource(interruptedPosition());
  toastError(BILI_RATE_LIMIT_MESSAGE);
};

// 分享链接打开时的自动播放本来就可能被浏览器拦下，页面上有显眼的播放按钮，不再弹「被阻止」的提示
let suppressAutoplayBlockedToast = false;
export const setSuppressAutoplayBlockedToast = (value: boolean) => {
  suppressAutoplayBlockedToast = value;
};

const primeAudioForGesture = () => {
  // 真实用户手势到达：解除「等待手势」闸门，让后续换源/续播恢复
  awaitingUserGesture = false;
  automaticPlaybackHold = undefined;
  if (sourceNeedsReload) resetFailoverHistory();
  if (audioGestureUnlocked) return;
  audioGestureUnlocked = true;
  if (audio.src) return;
  try {
    audio.load();
  } catch {
    // 元素还没准备好：忽略，后续 play() 失败会有明确提示
  }
};

const handlePlayError = (error: unknown) => {
  const rateLimited = toBiliRateLimitError(error, "playback");
  if (rateLimited) {
    enterRateLimitHold(rateLimited.detail);
    return;
  }
  const status = isAxiosError(error) ? error.response?.status : undefined;
  if (status && status >= 500) {
    holdPlaybackForServerError(status);
    return;
  }
  const errorName = error instanceof Error || error instanceof DOMException ? error.name : "";
  const errorMsg = error instanceof Error || error instanceof DOMException ? error.message : errorName;
  // AbortError（"The operation was aborted."）是换源/切歌时 load() 打断了上一次 play()，
  // 属于我们自己造成的正常中断，不是播放失败，弹给用户只会变成噪音刷屏。
  if (errorName === "AbortError" || errorMsg.includes("aborted")) return;
  // NotAllowedError：浏览器（尤其手机）拒绝了非用户手势发起的播放。以前直接吞掉，
  // 结果是「点了没反应也没提示」，必须告诉用户再点一次。
  if (errorName === "NotAllowedError" || errorMsg.includes("NotAllowed")) {
    // 这条会回传到服务端日志：手机上「点了没反应」的根因就靠它定位
    log.warn("浏览器拒绝了本次播放（缺少用户手势）", { errorName, errorMsg, userAgent: navigator.userAgent });
    // 置闸：停掉后续自动换源/自动跳，避免在没有新手势前反复 play() 造成刷屏与请求风暴
    awaitingUserGesture = true;
    if (!audio.paused) audio.pause();
    usePlayList.setState({ isPlaying: false });
    if (!suppressAutoplayBlockedToast) toastError("浏览器阻止了自动播放，请再点一次播放");
    return;
  }
  if (!errorMsg.includes("interrupted")) {
    log.warn("播放出错", { errorName, errorMsg });
    toastError(error instanceof Error ? error.message : "获取播放链接失败");
  }
};

const updateMediaSession = ({ title, artist, cover }: { title: string; artist?: string; cover?: string }) => {
  if ("mediaSession" in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({
      title,
      artist,
      artwork: cover ? [{ src: cover }] : [],
    });
  }
};

const createAudio = (): HTMLAudioElement => {
  const audio = new Audio();
  audio.preload = "metadata";
  audio.controls = false;
  audio.crossOrigin = "anonymous";
  return audio;
};

export const audio = createAudio();

/** 某个时间点是否已在缓冲区内（MSE 下用来判断跳转会不会踩空） */
const isTimeBuffered = (time: number) => {
  for (let i = 0; i < audio.buffered.length; i += 1) {
    if (time >= audio.buffered.start(i) - 0.1 && time <= audio.buffered.end(i) + 0.1) return true;
  }
  return false;
};

/**
 * 拖动进度条到「还没缓冲到」的位置时，重新挂载音频源的防抖等待（毫秒）。
 * 进度条 Slider 用的是连续触发的 onChange，不合并就会边拖边重挂。
 */
const REMOUNT_SEEK_DEBOUNCE_MS = 250;
let remountSeekTimer: ReturnType<typeof setTimeout> | undefined;
const cancelPendingRemountSeek = () => {
  if (remountSeekTimer) {
    clearTimeout(remountSeekTimer);
    remountSeekTimer = undefined;
  }
};

/**
 * 用户已经跳到、但数据还没到位的目标位置。
 *
 * 重新取流期间元素仍停在旧位置上，`ontimeupdate` 会一路把旧位置写回进度条，
 * 表现就是「松手后进度条弹回原处，加载完才跳过去」。加载期间以这个值为准，
 * 让进度条老老实实停在用户拖到的地方。
 */
let pendingSeekDisplayTime: number | undefined;
/** 保险丝：万一定位始终没落实，也不能让进度条永远僵在那儿 */
let pendingSeekDisplayTimer: ReturnType<typeof setTimeout> | undefined;
const PENDING_SEEK_DISPLAY_MAX_MS = 15000;
const clearPendingSeekDisplay = () => {
  pendingSeekDisplayTime = undefined;
  if (pendingSeekDisplayTimer) {
    clearTimeout(pendingSeekDisplayTimer);
    pendingSeekDisplayTimer = undefined;
  }
};
const holdPendingSeekDisplay = (time: number) => {
  pendingSeekDisplayTime = time;
  if (pendingSeekDisplayTimer) clearTimeout(pendingSeekDisplayTimer);
  pendingSeekDisplayTimer = setTimeout(clearPendingSeekDisplay, PENDING_SEEK_DISPLAY_MAX_MS);
};

/**
 * 当前挂载用的起播位置。用来挡掉「同一个目标被重复挂载」——
 * 进度条 Slider 在按下和抬起各发一次 onChange，间隔常常超过防抖窗，
 * 不挡就会为同一次跳转白白重新取流两遍。
 */
let currentMountStartTime = 0;

function continuousBufferSeconds(media: HTMLAudioElement) {
  const { buffered, currentTime } = media;
  // 拖动留下的远端缓冲段不能跨过缺口用于当前播放。
  for (let i = 0; i < buffered.length; i++) {
    if (buffered.start(i) <= currentTime && currentTime < buffered.end(i))
      return Math.round((buffered.end(i) - currentTime) * 100) / 100;
  }
  return 0;
}

const bufferedEnd = () => (audio.buffered.length ? audio.buffered.end(audio.buffered.length - 1) : 0);

/**
 * 播放器当前状态快照，回传到服务端日志用于排查移动端卡顿。
 * srcKind：mse=走 MediaSource（blob）、direct=直连 http、none=无源。
 */
const describeAudioState = () => ({
  bufferedAheadSeconds: continuousBufferSeconds(audio),
  readyState: audio.readyState, // 0=无信息 … 4=可流畅播放
  networkState: audio.networkState, // 2=NETWORK_LOADING 正在下载
  bufferedEnd: Math.round(bufferedEnd() * 100) / 100,
  currentTime: Math.round(audio.currentTime * 100) / 100,
  duration: Number.isFinite(audio.duration) ? Math.round(audio.duration * 100) / 100 : null,
  paused: audio.paused,
  srcKind: !audio.currentSrc ? "none" : audio.currentSrc.startsWith("blob:") ? "mse" : "direct",
});

const updatePlaybackState = () => {
  if ("mediaSession" in navigator) {
    navigator.mediaSession.playbackState = audio.paused ? "paused" : "playing";
  }

  if (platform && platform.updatePlaybackState) {
    platform.updatePlaybackState(!audio.paused);
  }
};

const playAudioSafely = async () => {
  if (isStaticDemo) {
    // The demo has no media endpoint. Keep the real playlist/playbar state machine
    // responsive while avoiding an artificial browser media error from a fixture URL.
    usePlayList.setState({ isPlaying: true });
    return;
  }

  const { playId } = usePlayList.getState();
  const mount = mediaMount;
  mount.playRequested = true;
  try {
    await audio.play();
  } catch (error) {
    if (!isActiveMediaMount(mount, playId)) return;
    if (playId && (error instanceof Error || error instanceof DOMException) && error.name === "NotSupportedError") {
      void handlePlaybackFailure(playId, currentSourceUrl || audio.src, { message: error.message }, mount);
      return;
    }
    handlePlayError(error);
  }
};

/** 当前正在进行的 MSE 挂载（iOS）。切歌/换源前必须 abort，避免旧流继续往元素喂数据 */
let activeMediaSourceController: MediaSourceController | undefined;

/**
 * 当前 MSE 挂载累计已下载字节数。首段喂入前 buffered 一直是 0，但只要字节还在到，
 * 就说明源是活的、不是卡死。看门狗用「字节数是否还在涨」作为存活信号，避免误杀正在拉流的源。
 */
let mseDownloadedBytes = 0;

/**
 * 当前音频元素「逻辑上」加载的地址。
 * 走 MSE 时 `audio.src` 是 blob: 对象地址，跟真实媒体地址永远不相等，无法用它判重，
 * 因此单独记一份逻辑地址，供「是否已是当前源」的判断使用。
 */
let currentSourceUrl = "";
let sourceNeedsReload = false;
let recoveringDirect = false;
let resetStallWatchdog: (() => void) | undefined;
interface MediaMount {
  controller: AbortController;
  userSession: AbortSignal;
  playRequested: boolean;
  failed: boolean;
  hasPlayed?: boolean;
  lastWaitLog?: number;
  playingFrom?: number;
  rememberedWebHost?: string;
  pendingSeek?: number;
  probe?: Promise<MediaProbe>;
}

const newMediaMount = (): MediaMount => ({
  controller: new AbortController(),
  userSession: getUserSessionSignal(),
  playRequested: false,
  failed: false,
});
let mediaMount = newMediaMount();

const advanceMediaMount = () => {
  mediaMount.controller.abort();
  mediaMount = newMediaMount();
};

const isActiveMediaMount = (mount: MediaMount, playId: string | undefined) =>
  mount === mediaMount && usePlayList.getState().playId === playId && !sourceNeedsReload;

const isCurrentSourceLoad = (mount: MediaMount, session: AbortSignal, playId: string | undefined) =>
  mount === mediaMount && !session.aborted && usePlayList.getState().playId === playId;

const describeMediaHost = (url: string) => {
  if (isBilibiliMediaProxyUrl(url)) return "web-proxy";
  try {
    return new URL(url).hostname || undefined;
  } catch {
    return undefined;
  }
};

let metadataSeek: { time: number; apply: () => void } | undefined;
const cancelMetadataSeek = () => {
  if (metadataSeek) audio.removeEventListener("loadedmetadata", metadataSeek.apply);
  metadataSeek = undefined;
};
const isSameCurrentSource = (url?: string) =>
  !sourceNeedsReload && (isSamePlaybackUrl(currentSourceUrl, url) || isSamePlaybackUrl(audio.src, url));

// 原生直连必须等 metadata 才能定位；MSE 的定位由喂流器负责。
const seekOnMetadata = (resumeTime: number) => {
  cancelMetadataSeek();
  if (!resumeTime || resumeTime <= 0) return;
  const seek = () => {
    cancelMetadataSeek();
    try {
      audio.currentTime = resumeTime;
    } catch {
      /* noop */
    }
  };
  metadataSeek = { time: resumeTime, apply: seek };
  audio.addEventListener("loadedmetadata", seek);
};

const interruptedPosition = () =>
  pendingSeekDisplayTime ??
  metadataSeek?.time ??
  mediaMount.pendingSeek ??
  (audio.readyState === 0 && !audio.currentTime ? currentMountStartTime : audio.currentTime);

const pauseInterruptedSource = (position: number) => {
  resetStallWatchdog?.();
  sourceNeedsReload = true;
  advanceMediaMount();
  cancelPendingRemountSeek();
  clearPendingSeekDisplay();
  cancelMetadataSeek();
  activeMediaSourceController?.abort();
  activeMediaSourceController = undefined;
  audio.pause();
  updatePlaybackState();
  usePlayList.setState({ isPlaying: false });
  usePlayProgress.getState().setCurrentTime(position);
};

const holdPlaybackForServerError = (status: number) => {
  automaticPlaybackHold = playbackServerErrorMessage(status);
  log.warn("播放服务暂时出错，暂停自动请求", { httpStatus: status });
  pauseInterruptedSource(interruptedPosition());
  toastError(automaticPlaybackHold);
};

const pauseForPlaybackHold = () => {
  if (!automaticPlaybackHold) return false;
  pauseInterruptedSource(interruptedPosition());
  toastError(automaticPlaybackHold);
  return true;
};

const recoverMseAsDirect = () => {
  if (!activeMediaSourceController) return;
  const position = interruptedPosition();
  if (audio.paused) {
    pauseInterruptedSource(position);
    return;
  }
  resetStallWatchdog?.();
  advanceMediaMount();
  activeMediaSourceController.abort();
  activeMediaSourceController = undefined;
  recoveringDirect = position > 0;
  currentMountStartTime = position;
  log.warn("iOS 分段播放中断，保留断点切到直连", { position });
  seekOnMetadata(position);
  audio.src = currentSourceUrl;
  audio.load();
  void playAudioSafely();
};

// iOS 在线流先用 MSE 分段起播，减少原生直连在首播时等待大段缓冲的时间。
const setAudioSource = (
  url: string,
  opts: {
    audioCodecs?: string;
    isDolby?: boolean;
    isLossless?: boolean;
    resumeTime?: number;
    /** 音频码率（bps）。MSE 用它把 resumeTime 换算成字节偏移，实现跳转秒起 */
    audioBandwidth?: number;
    audioSegmentBase?: DashAudioSegmentBase;
    /** 歌曲总时长（秒）。配合响应里的文件总大小换算字节偏移，比码率更准 */
    duration?: number;
  } = {},
) => {
  // 换源/切歌作废掉还没执行的跳转重挂，避免它稍后把刚设好的源又顶掉
  cancelPendingRemountSeek();
  cancelMetadataSeek();
  resetStallWatchdog?.();
  advanceMediaMount();
  sourceNeedsReload = false;
  recoveringDirect = false;
  activeMediaSourceController?.abort();
  activeMediaSourceController = undefined;
  mseDownloadedBytes = 0;
  currentSourceUrl = url;
  currentMountStartTime = opts.resumeTime ?? 0;

  if (!url) {
    clearPendingSeekDisplay();
    // 空字符串仍是媒体资源选择输入，会在 Chrome 触发 MEDIA_ERR_SRC_NOT_SUPPORTED。
    // 解析下一首时应真正卸载旧源，而不是制造一次虚假的播放失败。
    audio.removeAttribute("src");
    audio.load();
    return;
  }

  // iOS 走 MSE 分段流式播放（bilibili 式）：只喂前几百 KB 就起播，其余边播边下、
  // 并驱逐已播缓冲控内存。原生 <audio> 直连虽然能播，但 iOS 会在起播前缓冲一大段，
  // 造成长前摇、大文件还会超时；分段流式喂能做到近乎秒播（和 bilibili 网页一致）。
  const useMse = shouldUseMediaSource(url);
  log.warn("[src] setAudioSource 决策", {
    mediaHost: describeMediaHost(url),
    useMse,
    isAppleWebKit: useMse,
    resumeTime: opts.resumeTime ?? 0,
    audioBandwidth: opts.audioBandwidth ?? 0,
    isLossless: opts.isLossless,
    isDolby: opts.isDolby,
    audioCodecs: opts.audioCodecs,
  });
  if (useMse) {
    const mount = mediaMount;
    // 注意：**不要**在这里 seekOnMetadata。MSE 只能顺序喂，从外面写 currentTime 会把播放头
    // 推到还没喂到的位置（缓冲区之外），节流/驱逐/配额三套逻辑的前提当场全塌 —— 这正是
    // 「播到一半突然无声」的根因。定位交给喂流器自己：它用 Range 从目标片段取流，
    // 并且只在数据真的覆盖到目标之后才落实 seek（见 media-source.ts 的 applyPendingSeek）。
    const controller = attachMediaSourceAudio(audio, url, {
      audioCodecs: opts.audioCodecs,
      isDolby: opts.isDolby,
      isLossless: opts.isLossless,
      startTime: opts.resumeTime,
      bandwidth: opts.audioBandwidth,
      duration: opts.duration,
      segmentBase: opts.audioSegmentBase,
      onSeekApplied: () => {
        mount.pendingSeek = undefined;
      },
      onProgress: received => {
        mseDownloadedBytes = received;
      },
      nextMirror: failedUrl => {
        if (!controller || activeMediaSourceController !== controller || mediaMount.failed || automaticPlaybackHold)
          return undefined;
        return takeMseMirror(failedUrl);
      },
      onMirrorReady: mirror => {
        if (!controller || activeMediaSourceController !== controller || mediaMount.failed) return;
        currentSourceUrl = mirror;
        if (!audio.paused) mediaMount.playingFrom = audio.currentTime;
        rememberCurrentAudioUrl(mirror);
      },
      onError: error => {
        if (!controller || activeMediaSourceController !== controller) return;
        if (error instanceof MediaFetchError && (isBiliRateLimitStatus(error.status) || error.status >= 500)) {
          if (isBiliRateLimitStatus(error.status)) {
            enterRateLimitHold(`media HTTP ${error.status}`);
          } else holdPlaybackForServerError(error.status);
          return;
        }
        if (error instanceof MediaReadError) {
          const { playId } = usePlayList.getState();
          if (!playId || audio.paused) {
            pauseInterruptedSource(interruptedPosition());
            return;
          }
          // 接缝校验失败的镜像仍可用新的解码器从原时间起播，不能接到已经喂入的字节后面。
          const invalidRange = error instanceof InvalidMediaRange;
          const failedUrl = invalidRange ? currentSourceUrl : (error.url ?? currentSourceUrl);
          const probe =
            error instanceof MediaFetchError
              ? { httpStatus: error.status, tokenMiss: error.tokenMiss, sourceRejected: error.sourceRejected }
              : { httpStatus: invalidRange ? undefined : 0 };
          void handlePlaybackFailure(playId, failedUrl, { message: error.message }, mediaMount, probe);
          return;
        }
        recoverMseAsDirect();
      },
    });
    if (controller) {
      if (opts.resumeTime && opts.resumeTime > 0) mount.pendingSeek = opts.resumeTime;
      activeMediaSourceController = controller;
      return;
    }
    // MIME 不支持等：落到下面直连
  }

  seekOnMetadata(opts.resumeTime ?? 0);
  audio.src = url;
  // 显式 load()：确保换源/续播时元素重新拉取（部分浏览器仅改 src 不重载），
  // 也让 loadedmetadata 稳定触发上面的 seek。
  audio.load();
};

const updatePositionState = () => {
  if ("mediaSession" in navigator) {
    const dur = audio.duration;
    if (Number.isFinite(dur) && dur > 0) {
      navigator.mediaSession.setPositionState({
        duration: dur,
        playbackRate: audio.playbackRate,
        position: Math.min(Math.max(0, audio.currentTime), dur),
      });
    }
  }
};

export const isSame = (
  item1?: { type: "mv" | "audio"; sid?: number; bvid?: string; source?: "local" | "online"; id?: string },
  item2?: { type: "mv" | "audio"; sid?: number; bvid?: string; source?: "local" | "online"; id?: string },
) => {
  if (!item1 || !item2) {
    return false;
  }
  if (item1.source === "local" || item2.source === "local") {
    return Boolean(item1.id) && Boolean(item2.id) && item1.id === item2.id;
  }
  if (item1.type !== item2.type) {
    return false;
  }
  if (item1.type === "mv") {
    return Boolean(item1.bvid) && Boolean(item2.bvid) && item1.bvid === item2.bvid;
  }
  if (item1.type === "audio") {
    return item1.sid !== undefined && item2.sid !== undefined && item1.sid === item2.sid;
  }
  return false;
};

const shouldReportPlayRecord = (item?: { type: PlayDataType; source?: "local" | "online" }) =>
  item?.type === "mv" && item?.source !== "local";

/** 一次性打印本设备的媒体能力，用于判断能否走 MSE 绕开元素加载器 */
let mediaCapabilityLogged = false;
const logMediaCapabilityOnce = () => {
  if (mediaCapabilityLogged || typeof window === "undefined") return;
  mediaCapabilityLogged = true;
  const w = window as unknown as { ManagedMediaSource?: unknown; MediaSource?: unknown };
  log.warn("媒体能力探测", {
    buildId: process.env.BIU_BUILD_ID ?? "unknown",
    hasManagedMediaSource: typeof w.ManagedMediaSource !== "undefined",
    hasMediaSource: typeof w.MediaSource !== "undefined",
    maxTouchPoints: typeof navigator !== "undefined" ? navigator.maxTouchPoints : undefined,
    ua: typeof navigator !== "undefined" ? navigator.userAgent : undefined,
  });
};

interface MediaProbe extends PlaybackMediaStatus {
  tokenMiss?: boolean;
  sourceRejected?: boolean;
}

function probeMediaResponse(url: string, mount: MediaMount): Promise<MediaProbe> {
  // Chromium 的请求可能先收到 206，随后才断流；本地 IPC 可以刷新快照。
  if (isElectron) return readMediaStatus(url, mount.controller.signal);
  // 同一次故障的多个入口共用尚未完成的请求。后续报错时，旧的 206 无法表示当前状态。
  return (mount.probe ??= readMediaStatus(url, mount.controller.signal).finally(() => {
    mount.probe = undefined;
  }));
}

async function readMediaStatus(url: string, signal: AbortSignal): Promise<MediaProbe> {
  if (!url) return {};
  try {
    if (isElectron) return (await platform.getPlaybackMediaStatus(normalizePlaybackUrl(url))) ?? {};
    if (!isBilibiliMediaProxyUrl(url) || typeof fetch !== "function") return {};
    const res = await fetch(url, {
      cache: "no-store",
      credentials: "same-origin",
      headers: { Range: "bytes=0-0" },
      signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
    });
    void res.body?.cancel().catch(() => undefined);
    return {
      httpStatus: res.status,
      tokenMiss: res.status === 404 && res.headers.get(BILIBILI_MEDIA_TOKEN_MISS_HEADER) === "1",
      ...(isRejectedBilibiliMediaSource(res.status, res.headers) && { sourceRejected: true }),
    };
  } catch {
    return { httpStatus: 0 };
  }
}

export const usePlayList = create<State & Action>()(
  persist(
    immer((set, get) => {
      /**
       * 预判「下一首会是谁」，供播完前预取播放地址用（不改变当前播放）。
       *
       * 随机模式下这里会**当场把随机结果定下来并压进 randomFuture**，
       * 因为 next() 会优先消费前向队列 —— 只有这样才能保证「预取的那首」就是
       * 「真正会播的那首」，否则预取全白做。
       */
      const peekNextPlayId = (): string | undefined => {
        const { playMode, list, playId, nextId, shouldKeepPagesOrderInRandomPlayMode } = get();
        if (!list?.length || !playId) return undefined;
        // 单曲循环不切歌；addToNext 指定了下一首就直接用它
        if (playMode === PlayMode.Single) return undefined;
        if (nextId) return nextId;

        const currentIndex = list.findIndex(item => item.id === playId);
        if (currentIndex < 0 || list.length === 1) return undefined;
        if (playMode !== PlayMode.Random) return list[(currentIndex + 1) % list.length].id;

        const currentPlayItem = list[currentIndex];
        if (
          shouldKeepPagesOrderInRandomPlayMode &&
          currentPlayItem.pageIndex &&
          currentPlayItem.pageIndex !== currentPlayItem.totalPage
        ) {
          const nextPage = list.find(
            item => item.bvid === currentPlayItem.bvid && item.pageIndex === currentPlayItem.pageIndex! + 1,
          );
          if (nextPage) return nextPage.id;
        }

        // 前向队列里已有有效目标：next() 会消费它
        const queued = get().randomFuture.find(id => list.some(item => item.id === id));
        if (queued) return queued;

        const playedThisCycle = new Set(get().randomPlayedIds);
        playedThisCycle.add(playId);
        let candidates = list.filter(item => !playedThisCycle.has(item.id));
        const startNewCycle = candidates.length === 0;
        if (startNewCycle) candidates = list.filter(item => item.id !== playId);
        if (!candidates.length) return undefined;

        const picked = candidates[Math.floor(Math.random() * candidates.length)].id;
        set(state => {
          // 与 next() 的随机选曲保持同一套「播完全部前不重复」账本
          if (startNewCycle) {
            state.randomPlayedIds = [picked];
          } else {
            pushUnique(state.randomPlayedIds, playId);
            pushUnique(state.randomPlayedIds, picked);
          }
          state.randomFuture.unshift(picked);
        });
        return picked;
      };

      const resolveAudioSrc = async (
        request: { playRequested: boolean },
        mount: MediaMount,
        session: AbortSignal,
      ): Promise<boolean> => {
        const { playId, list } = get();
        const { signal } = mount.controller;
        let currentPlayItem = list.find(item => item.id === playId);
        if (isStaticDemo) {
          // The demo represents playback state without mounting a media URL. This
          // keeps the real playlist controls usable while guaranteeing that no
          // browser media loader or source-refresh path can issue a request.
          return true;
        }
        if (currentPlayItem?.source === "local" && currentPlayItem?.audioUrl) {
          const currentTime = usePlayProgress.getState().currentTime;
          if (!isSameCurrentSource(currentPlayItem.audioUrl)) {
            // 本地文件是 blob/文件地址，setAudioSource 内部会判定为直连
            setAudioSource(currentPlayItem.audioUrl, {
              duration: currentPlayItem.duration,
              resumeTime: currentTime > 0 ? currentTime : undefined,
            });
          } else if (typeof currentTime === "number" && currentTime > 0) {
            seekAudioTo(currentTime);
          }
          return true;
        }
        const cachedUrl = getCachedPlaybackUrl(currentPlayItem);
        if (cachedUrl && currentPlayItem) {
          const currentTime = usePlayProgress.getState().currentTime;
          if (!isSameCurrentSource(cachedUrl)) {
            rememberCurrentAudioUrl(cachedUrl);
            setAudioSource(cachedUrl, {
              ...currentPlayItem,
              resumeTime: currentTime > 0 ? currentTime : undefined,
            });
          } else if (typeof currentTime === "number" && currentTime > 0) {
            seekAudioTo(currentTime);
          }
          return true;
        }

        // 首次切歌的元数据请求可能超时；播放按钮也必须能补全 cid，而不是对空 src 调 play()。
        if (currentPlayItem?.type === "mv" && currentPlayItem.bvid && !currentPlayItem.cid) {
          const [first, ...rest] = await getMVData(currentPlayItem.bvid, currentPlayItem, signal);
          if (!isCurrentSourceLoad(mount, session, playId) || pauseForPlaybackHold()) return false;
          if (!first?.cid) {
            if (request.playRequested && !(await dropCurrentIfInvalid(currentPlayItem.id, currentPlayItem))) {
              toastError("获取播放信息失败，请点击播放重试");
            }
            return false;
          }
          const resolved = { ...first, id: currentPlayItem.id };
          set(state => {
            const index = state.list.findIndex(item => item.id === playId);
            if (index >= 0) state.list.splice(index, 1, resolved, ...rest);
          });
          currentPlayItem = resolved;
        }

        if (currentPlayItem?.type === "mv" && currentPlayItem?.bvid && currentPlayItem?.cid) {
          const mvPlayData = await getQueuedDashUrl(currentPlayItem.bvid, currentPlayItem.cid, signal);
          if (!isCurrentSourceLoad(mount, session, playId) || pauseForPlaybackHold()) return false;
          if (mvPlayData?.audioUrl) {
            if (!isSameCurrentSource(mvPlayData.audioUrl)) {
              const currentTime = usePlayProgress.getState().currentTime;
              setAudioSource(mvPlayData.audioUrl, {
                ...mvPlayData,
                duration: mvPlayData.duration ?? currentPlayItem?.duration,
                resumeTime: currentTime > 0 ? currentTime : undefined,
              });
            }
            set(state => {
              const listItem = state.list.find(item => item.id === playId);
              if (listItem) Object.assign(listItem, mvPlayData);
            });
            return true;
          } else {
            log.error("无法获取音频播放链接", {
              type: "mv",
              bvid: currentPlayItem.bvid,
              cid: currentPlayItem.cid,
              title: currentPlayItem.title,
              hasVideo: Boolean(mvPlayData?.videoUrl),
              candidateCount: mvPlayData?.audioUrlCandidates?.length ?? 0,
            });
            if (request.playRequested && !(await dropCurrentIfInvalid(currentPlayItem.id, currentPlayItem))) {
              toastError("无法获取音频播放链接");
            }
          }
        }

        if (currentPlayItem?.type === "audio" && currentPlayItem?.sid) {
          const musicPlayData = await getQueuedAudioUrl(currentPlayItem.sid, signal);
          if (!isCurrentSourceLoad(mount, session, playId) || pauseForPlaybackHold()) return false;
          if (musicPlayData?.audioUrl) {
            if (!isSameCurrentSource(musicPlayData.audioUrl)) {
              const currentTime = usePlayProgress.getState().currentTime;
              setAudioSource(musicPlayData.audioUrl, {
                audioCodecs: musicPlayData.audioCodecs,
                duration: currentPlayItem?.duration,
                isLossless: musicPlayData.isLossless,
                resumeTime: currentTime > 0 ? currentTime : undefined,
              });
            }
            set(state => {
              const listItem = state.list.find(item => item.id === playId);
              if (listItem) {
                listItem.audioUrl = musicPlayData.audioUrl;
                listItem.audioUrlCandidates = musicPlayData.audioUrlCandidates;
                listItem.isLossless = musicPlayData.isLossless;
                listItem.audioCodecs = musicPlayData.audioCodecs;
              }
            });
            return true;
          } else {
            log.error("无法获取音频播放链接", {
              type: "audio",
              sid: currentPlayItem.sid,
              title: currentPlayItem.title,
              candidateCount: musicPlayData?.audioUrlCandidates?.length ?? 0,
            });
            if (request.playRequested && !(await dropCurrentIfInvalid(currentPlayItem.id, currentPlayItem))) {
              toastError("无法获取音频播放链接");
            }
          }
        }
        return false;
      };

      // 同一曲目的连续点击复用加载；失败后释放，下一次手动点击重新请求。
      const sourceFlights = new WeakMap<
        MediaMount,
        { session: AbortSignal; request: { playRequested: boolean }; result: Promise<boolean> }
      >();
      const ensureAudioSrcValid = (preload = false): Promise<boolean> => {
        const playId = get().playId;
        if (!playId) return Promise.resolve(false);
        const mount = mediaMount;
        const session = getUserSessionSignal();
        const existing = sourceFlights.get(mount);
        if (existing?.session === session) {
          if (!preload) existing.request.playRequested = true;
          return existing.result;
        }
        const request = { playRequested: !preload };
        const result = resolveAudioSrc(request, mount, session)
          .catch(error => {
            if (isCurrentSourceLoad(mount, session, playId)) handlePlayError(error);
            return false;
          })
          .then(ready => {
            if (!ready && isCurrentSourceLoad(mount, session, playId)) set({ isPlaying: false });
            return ready && !session.aborted && get().playId === playId;
          })
          .finally(() => {
            if (sourceFlights.get(mount)?.result === result) sourceFlights.delete(mount);
          });
        sourceFlights.set(mount, { session, request, result });
        return result;
      };

      return {
        isPlaying: false,
        isMuted: false,
        volume: 0.5,
        playMode: PlayMode.Loop,
        rate: 1,
        duration: undefined,
        shouldKeepPagesOrderInRandomPlayMode: true,
        randomHistory: [],
        randomFuture: [],
        randomPlayedIds: [],
        list: [],
        desktopPlaybackHosts: {},
        desktopPreparationSamples: [],
        init: async () => {
          initWebPlaybackMemoryMigration();
          logMediaCapabilityOnce();
          if (audio) {
            audio.volume = get().volume;
            audio.muted = get().isMuted;
            audio.playbackRate = get().rate;
            audio.loop = get().playMode === PlayMode.Single;
            bindSleepTimer({ audio, isSingleLoop: () => get().playMode === PlayMode.Single });

            // 卡死看门狗：进入缓冲后超时仍无任何进度（坏源常见表现是不报错只挂起），
            // 视为播放失败触发换源自救；期间有进度推进则视为网络慢，重新计时观察。
            // 12s（不是 8s）：移动端经隧道+无线网，初始缓冲比桌面慢得多，8s 太容易误杀。
            const STALL_TIMEOUT_MS = 12000;
            const DESKTOP_WAIT_CONFIRM_MS = 1250;
            const NETWORK_LOADING = 2; // HTMLMediaElement.NETWORK_LOADING
            // 弱网初始缓冲宽限：只要「源探测正常 + 元素仍在加载」，就一轮轮延长等待，
            // 最多再宽限 6 轮 ≈ 72s。手机隧道网络下慢，12s 一刀切容易误杀正常但慢的源；
            // 期间源一直正常就不误杀，探测失败时按响应状态决定是否换源。
            const MAX_STALL_GRACE = 6;
            // 开播后字节可能在涨、解码却停了。只额外等两轮，播放位置真走了才重置。
            const MAX_PLAYING_BUFFER_GRACE = 2;
            resetStallWatchdog?.();
            let watchClock = false;
            let watchGeneration = 0;
            let stallGraceUsed = 0;
            let stallWatchdog: ReturnType<typeof setTimeout> | undefined;
            let desktopWaitingCheck: ReturnType<typeof setTimeout> | undefined;
            const clearStallWatchdog = () => {
              watchGeneration += 1;
              clearTimeout(stallWatchdog);
              clearTimeout(desktopWaitingCheck);
              stallWatchdog = undefined;
              desktopWaitingCheck = undefined;
            };
            resetStallWatchdog = () => {
              clearStallWatchdog();
              watchClock = false;
              stallGraceUsed = 0;
            };
            const checkDesktopWaiting = () => {
              if (!isElectron || desktopWaitingCheck || !mediaMount.hasPlayed) return;
              const { playId, getPlayItem } = get();
              const stalledSrc = currentSourceUrl;
              if (!playId || getPlayItem()?.source === "local" || !/^https?:\/\//i.test(stalledSrc)) return;

              const mount = mediaMount;
              const generation = watchGeneration;
              const position = audio.currentTime;
              const stillWaiting = () =>
                generation === watchGeneration &&
                isActiveMediaMount(mount, playId) &&
                !audio.paused &&
                !audio.ended &&
                !audio.seeking &&
                audio.readyState < HTMLMediaElement.HAVE_FUTURE_DATA &&
                audio.currentTime === position;
              if (!stillWaiting()) return;

              // 缓冲耗尽时，Chromium 可能已记录网络错误，音频元素仍在等原生加载器重试。
              desktopWaitingCheck = setTimeout(async () => {
                desktopWaitingCheck = undefined;
                if (!stillWaiting()) return;
                const probe = await probeMediaResponse(stalledSrc, mount);
                if (!stillWaiting()) return;
                if (probe.netError || isBiliRateLimitStatus(probe.httpStatus) || (probe.httpStatus ?? 0) >= 500) {
                  void handlePlaybackFailure(
                    playId,
                    stalledSrc,
                    { message: "media connection failed during playback" },
                    mount,
                    probe,
                  );
                }
              }, DESKTOP_WAIT_CONFIRM_MS);
            };
            const armStallWatchdog = () => {
              if (stallWatchdog) return;
              const playId = get().playId;
              if (!playId) return;
              const mount = mediaMount;
              const generation = watchGeneration;
              const positionAtArm = audio.currentTime;
              const bufferedAtArm = bufferedEnd();
              const mseBytesAtArm = mseDownloadedBytes;
              stallWatchdog = setTimeout(() => {
                stallWatchdog = undefined;
                if (generation !== watchGeneration || get().playId !== playId || audio.ended) return;
                if (audio.paused) {
                  if (watchClock && get().isPlaying) {
                    set({ isPlaying: false });
                    updatePlaybackState();
                  }
                  return;
                }
                // 关键修复：不只看播放位置，也看缓冲是否在增长。
                // 移动端初始缓冲期 currentTime 长时间停在 0，但 buffered 一直在涨——
                // 这是「慢」不是「卡死」，只看 currentTime 会误判并触发无谓换源，
                // 换源又重置缓冲，反复三次后错误跳过整首歌（桌面缓冲快所以从不触发）。
                const advancedPlayback = audio.currentTime !== positionAtArm;
                const advancedBuffer = bufferedEnd() > bufferedAtArm + 0.1;
                // iOS MSE 起播前（首段还没喂入）buffered 恒为 0，但只要下载字节还在涨，
                // 就是「下载慢」不是「卡死」，同样重新计时，避免误杀正在拉流的源。
                const advancedDownload = mseDownloadedBytes > mseBytesAtArm;
                if (
                  advancedPlayback ||
                  ((advancedBuffer || advancedDownload) && (!watchClock || stallGraceUsed < MAX_PLAYING_BUFFER_GRACE))
                ) {
                  stallGraceUsed = watchClock && !advancedPlayback ? stallGraceUsed + 1 : 0;
                  armStallWatchdog();
                  return;
                }
                // 已开播的 iOS 即使解码停摆也可能既不报错也不派发 waiting。
                // 分段流只转一次原生直连；直连仍不动就停在本曲，等新的用户手势。
                if (watchClock) {
                  log.warn("iOS 播放进度停滞", describeAudioState());
                  if (activeMediaSourceController) recoverMseAsDirect();
                  else {
                    pauseInterruptedSource(interruptedPosition());
                    toastError("播放中断，点击播放从断点继续");
                  }
                  return;
                }
                // 无可见进度：先探一次真实 HTTP 状态。iOS 原生加载器在缓冲大文件时
                // currentTime/buffered 会长时间都是 0，但只要页面 fetch 拿得到字节、
                // 且元素还在 LOADING，就是「还没缓冲够」而不是「卡死」——延长等待，别误杀。
                // MSE 下 audio.src 是 blob:，必须用逻辑地址，否则探测与「token 失效先重新取址」都会漏判
                const stalledSrc = currentSourceUrl || audio.src;
                void probeMediaResponse(stalledSrc, mount).then(probe => {
                  if (generation !== watchGeneration || get().playId !== playId || audio.paused) return;
                  if (audio.currentTime !== positionAtArm) {
                    armStallWatchdog();
                    return;
                  }
                  const stillLoading = audio.networkState === NETWORK_LOADING && !audio.error;
                  const sourceHealthy = !probe.netError && (probe.httpStatus === 200 || probe.httpStatus === 206);
                  if (stillLoading && sourceHealthy && stallGraceUsed < MAX_STALL_GRACE) {
                    stallGraceUsed += 1;
                    log.warn("播放暂无进度但源正常且仍在加载，延长等待", {
                      playId,
                      grace: stallGraceUsed,
                      ...describeAudioState(),
                      ...probe,
                    });
                    armStallWatchdog();
                    return;
                  }
                  log.warn("播放长时间无进度，触发换源自救", { playId, ...describeAudioState(), ...probe });
                  void handlePlaybackFailure(playId, stalledSrc, { message: "stall watchdog timeout" }, mount, probe);
                });
              }, STALL_TIMEOUT_MS);
            };

            audio.ondurationchange = () => {
              const dur = audio.duration;
              if (!Number.isNaN(dur) && dur !== Infinity) {
                const staticDuration = isSandbox ? undefined : get().getPlayItem?.()?.duration;
                const normalizedDuration = Math.round(dur * 100) / 100;
                set({
                  // B 站接口的时长是列表展示的权威值，避免音频流的 273.x 秒被格式化成 04:33。
                  duration:
                    typeof staticDuration === "number" && Number.isFinite(staticDuration) && staticDuration > 0
                      ? staticDuration
                      : normalizedDuration,
                });
                updatePositionState();
              }
            };

            audio.ontimeupdate = () => {
              const currentTime = Math.round(audio.currentTime * 100) / 100;
              const playItem = get().getPlayItem?.();
              if (
                !isElectron &&
                playItem &&
                mediaMount.playingFrom !== undefined &&
                currentTime > mediaMount.playingFrom &&
                !mediaMount.failed &&
                !sourceNeedsReload &&
                !audio.paused &&
                !audio.seeking &&
                !metadataSeek &&
                pendingSeekDisplayTime === undefined
              ) {
                const host = getBilibiliMediaSourceId(currentSourceUrl);
                if (
                  host &&
                  host !== mediaMount.rememberedWebHost &&
                  rememberWebPlaybackHost(playItem, host, mediaMount.userSession)
                ) {
                  mediaMount.rememberedWebHost = host;
                }
              }
              if (mediaMount.playingFrom !== undefined && currentTime - mediaMount.playingFrom >= 5 && !audio.seeking) {
                resetFailoverHistory();
                mediaMount.playingFrom = undefined;
              }
              // 跳转还在重新取流：进度条停在用户跳到的位置，别被旧位置的 timeupdate 拉回去
              if (pendingSeekDisplayTime === undefined && !metadataSeek && !sourceNeedsReload) {
                usePlayProgress.getState().setCurrentTime(currentTime);
              }
              if (shouldReportPlayRecord(playItem)) {
                void reportHeartbeat(playItem, currentTime, audio.duration, 0);
              }
              maybePrefetchNextSource(currentTime, peekNextPlayId);
            };

            audio.onseeked = () => {
              if (sourceNeedsReload) return;
              if (mediaMount.playingFrom !== undefined) mediaMount.playingFrom = audio.currentTime;
              // 定位真正落实（含 MSE 数据到位后补的那一下）：交还进度条控制权
              clearPendingSeekDisplay();
              usePlayProgress.getState().setCurrentTime(Math.round(audio.currentTime * 100) / 100);
              updatePositionState();
            };

            // stalled 也会在剩余缓冲还够播放时出现，此时过早换源会白白中断。
            audio.onwaiting = () => {
              armStallWatchdog();
              checkDesktopWaiting();
              if (
                isElectron ||
                sourceNeedsReload ||
                !mediaMount.hasPlayed ||
                audio.paused ||
                !isBilibiliMediaProxyUrl(currentSourceUrl)
              )
                return;
              if (audio.seeking || pendingSeekDisplayTime !== undefined || mediaMount.pendingSeek !== undefined) return;
              const now = performance.now();
              if (mediaMount.lastWaitLog !== undefined && now - mediaMount.lastWaitLog < 60000) return;
              mediaMount.lastWaitLog = now;
              const item = get().getPlayItem();
              log.warn("网页播放等待数据", { bvid: item?.bvid, cid: item?.cid, ...describeAudioState() });
            };
            audio.onstalled = armStallWatchdog;
            const watchIosPlayback = () => {
              if (!watchClock) {
                clearStallWatchdog();
                stallGraceUsed = 0;
                watchClock = true;
              }
              armStallWatchdog();
            };
            audio.onplaying = () => {
              if (!sourceNeedsReload) {
                if (isSandbox) lastPlayedSandboxTurn = get().getPlayItem()?.sandboxTurn;
                const firstPlaying = !mediaMount.hasPlayed;
                mediaMount.hasPlayed = true;
                mediaMount.playingFrom = audio.currentTime;
                if (firstPlaying && isElectron && !mediaMount.userSession.aborted) {
                  const item = get().getPlayItem();
                  const key = item && playbackMemoryKey(item, item, useUser.getState().user?.mid ?? 0);
                  const host = desktopPlaybackHost(currentSourceUrl);
                  if (key && host)
                    set({ desktopPlaybackHosts: rememberPlaybackHost(get().desktopPlaybackHosts, key, host) });
                }
              }
              if (isAppleMobileWebKit()) watchIosPlayback();
              else clearStallWatchdog();
            };

            audio.onratechange = () => {
              updatePositionState();
            };

            audio.onplay = () => {
              if (audio.paused || sourceNeedsReload) return;
              // 开始播放时恢复可能被浏览器挂起的音频图。
              resumeAudioGraph();
              if (recoveringDirect) watchIosPlayback();
              set({ isPlaying: true });
              updatePlaybackState();
              updatePositionState();
              const playItem = get().getPlayItem?.();
              if (shouldReportPlayRecord(playItem)) {
                void reportHeartbeat(playItem, audio.currentTime, audio.duration, 1);
              }
            };

            audio.onpause = () => {
              if (!audio.paused) return;
              resetStallWatchdog?.();
              set({ isPlaying: false });
              updatePlaybackState();
              updatePositionState();
              const playItem = get().getPlayItem?.();
              if (shouldReportPlayRecord(playItem)) {
                void reportHeartbeat(playItem, audio.currentTime, audio.duration, 2);
              }
            };

            audio.onended = () => {
              resetStallWatchdog?.();
              if (mediaMount.failed || sourceNeedsReload) return;
              if (consumeSleepTimerOnEnded()) {
                const playItem = get().getPlayItem?.();
                if (shouldReportPlayRecord(playItem)) {
                  void reportHeartbeat(playItem, audio.duration, audio.duration, 4);
                  endPlayReport();
                }
                return;
              }
              if (get().playMode === PlayMode.Single) {
                return;
              }

              const playItem = get().getPlayItem?.();
              if (shouldReportPlayRecord(playItem)) {
                void reportHeartbeat(playItem, audio.duration, audio.duration, 4);
                endPlayReport();
              }

              if (pauseForPlaybackHold()) return;
              get().next();
            };

            // 冷启动的预加载保持暂停，真正点过播放的挂载才消耗恢复次数。
            audio.onerror = () => {
              // src 被清空（clear() 会触发）/ 已无当前播放项：忽略
              if (!audio.getAttribute("src") || sourceNeedsReload) return;
              const playId = get().playId;
              if (!playId) return;
              const err = audio.error;
              // ABORTED(1) 是用户主动中止（切歌时旧请求被打断），不算播放失败
              if (!err || err.code === MediaError.MEDIA_ERR_ABORTED) return;

              if (!mediaMount.playRequested && audio.paused && !get().isPlaying) {
                pauseInterruptedSource(interruptedPosition());
                return;
              }

              resetStallWatchdog?.();
              const erroredSrc = currentSourceUrl || audio.src;
              void handlePlaybackFailure(playId, erroredSrc, { code: err.code, message: err.message });
            };

            if ("mediaSession" in navigator) {
              navigator.mediaSession.setActionHandler("play", () => get().togglePlay());
              navigator.mediaSession.setActionHandler("pause", () => get().togglePlay());
              navigator.mediaSession.setActionHandler("previoustrack", () => get().prev());
              navigator.mediaSession.setActionHandler("nexttrack", () => {
                if (get().list.length > 1) {
                  get().next();
                }
              });
              navigator.mediaSession.setActionHandler("seekto", details => {
                if (details.seekTime) get().seek(Math.round(details.seekTime * 100) / 100);
                updatePositionState();
              });
              navigator.mediaSession.setActionHandler("seekbackward", details => {
                const offset = details?.seekOffset || 10;
                get().seek(Math.round((audio.currentTime - offset) * 100) / 100);
              });
              navigator.mediaSession.setActionHandler("seekforward", details => {
                const offset = details?.seekOffset || 10;
                get().seek(Math.round((audio.currentTime + offset) * 100) / 100);
              });
            }

            if (get().playId) {
              const playItem = get().list.find(item => item.id === get().playId);
              if (playItem) {
                if (isElectron && audio.getAttribute("src")) return;
                // 恢复进度要早于挂载。若用户已点播放，预加载完成后也不能把它暂停。
                usePlayProgress.getState().initCurrentTime();
                set({ isPlaying: false });

                updateMediaSession({
                  title: playItem.title,
                  artist: playItem.ownerName,
                  cover: playItem.pageCover,
                });
                await ensureAudioSrcValid(true);
              }
            }
          }
        },
        toggleMute: () => {
          if (audio) {
            audio.muted = !audio.muted;
          }
          set(s => ({ isMuted: !s.isMuted }));
        },
        setVolume: volume => {
          if (audio) {
            audio.volume = volume;
          }
          set(state => {
            state.volume = volume;
          });
        },
        togglePlayMode: () => {
          const playModeList = getPlayModeList();
          const currentIndex = playModeList.findIndex(item => item.value === get().playMode);
          const nextIndex = (currentIndex + 1) % playModeList.length;
          const nextPlayMode = playModeList[nextIndex].value;

          if (audio) {
            audio.loop = nextPlayMode === PlayMode.Single;
          }
          set(state => {
            state.playMode = nextPlayMode;
            // 切入随机模式：开启新一轮，把当前歌标记为已播，避免紧挨重复
            if (nextPlayMode === PlayMode.Random) {
              state.randomPlayedIds = state.playId ? [state.playId] : [];
            }
          });
        },
        setRate: rate => {
          if (audio) {
            audio.playbackRate = rate;
          }
          set(state => {
            state.rate = rate;
          });
        },
        seek: s => {
          usePlayProgress.getState().setCurrentTime(s);
          seekAudioTo(s);
        },
        togglePlay: async () => {
          primeAudioForGesture();
          if (!get().list?.length) {
            return;
          }

          if (!get().playId) {
            return;
          }

          if (isStaticDemo) {
            set(state => {
              state.isPlaying = !state.isPlaying;
            });
            return;
          }

          if (audio.paused && !(mediaMount.failed && get().isPlaying)) {
            if (await ensureAudioSrcValid()) await playAudioSafely();
          } else {
            if (mediaMount.failed) {
              pauseInterruptedSource(interruptedPosition());
              return;
            }
            advanceMediaMount();
            audio.pause();
            set(state => {
              state.isPlaying = false;
            });
          }
        },
        setShouldKeepPagesOrderInRandomPlayMode: shouldKeep => {
          set({ shouldKeepPagesOrderInRandomPlayMode: shouldKeep });
        },
        play: async (
          {
            type,
            bvid,
            sid,
            title,
            cover,
            ownerName,
            ownerMid,
            id,
            source,
            audioUrl,
            playCount,
            duration,
            cid: targetCid,
          }: PlayItem,
          loadedVideo,
        ) => {
          // 必须在任何 await 之前：手机浏览器的播放许可只在同步的手势阶段有效
          primeAudioForGesture();
          const { list, playId } = get();
          const currentItem = list?.find(item => item.id === playId);
          const sanitizedTitle = sanitizeTitle(title);
          const candidate = { type, bvid, sid, source, id };

          // 当前正在播放，如果暂停了则播放（指定了分集时校验 cid）
          if (isSame(currentItem, candidate) && (!targetCid || currentItem?.cid === targetCid)) {
            // 分集显示标题/封面跟随调用方传入的值（如收藏夹里重命名后再次点击）
            if (targetCid && currentItem) {
              set(state => {
                state.list = state.list.filter(item => !(item.bvid === bvid && item.cid !== targetCid));
                const target = state.list.find(item => item.id === currentItem.id);
                if (!target) return;
                if (sanitizedTitle) {
                  target.pageTitle = sanitizedTitle;
                }
                if (cover) {
                  target.pageCover = formatUrlProtocol(cover);
                }
                if (duration && !target.duration) {
                  target.duration = duration;
                }
              });
            }
            if (audio.paused) {
              if (await ensureAudioSrcValid()) await playAudioSafely();
            }
            return;
          }

          // 列表已存在（指定分集时精确匹配 cid，否则按 bvid/sid 匹配）
          const existItem = targetCid
            ? list?.find(item => item.bvid === bvid && item.cid === targetCid)
            : list?.find(item => isSame(item, candidate));
          if (existItem) {
            if (targetCid) {
              // 指定分集时，清除同视频其他分集，避免播完后续播不属于本次收藏的集数
              set(state => {
                state.list = state.list.filter(item => !(item.bvid === bvid && item.cid !== targetCid));
                // 显示标题/封面同步为调用方传入的值（收藏时调整的名字与收藏夹封面）
                const target = state.list.find(item => item.id === existItem.id);
                if (target) {
                  if (sanitizedTitle) {
                    target.pageTitle = sanitizedTitle;
                  }
                  if (cover) {
                    target.pageCover = formatUrlProtocol(cover);
                  }
                  if (duration && !target.duration) {
                    target.duration = duration;
                  }
                }
                state.playId = existItem.id;
              });
              try {
                if (await ensureAudioSrcValid()) await playAudioSafely();
              } catch (error) {
                handlePlayError(error);
              }
              return;
            } else {
              // 整集播放：若多P视频的分集未全部在队列中，重新获取全集（避免只有部分分集无法续播）
              const pagesInQueue = bvid ? list.filter(item => item.bvid === bvid).length : 1;
              const allPagesLoaded = !existItem.hasMultiPart || pagesInQueue >= (existItem.totalPage ?? 1);
              if (allPagesLoaded) {
                set(state => {
                  // 同一视频可能已因别的入口（如收藏夹重命名）带着旧标题/封面在队列里，
                  // 这里跟随本次点击来源刷新，避免播放栏与当前点击的列表显示不一致
                  const target = state.list.find(item => item.id === existItem.id);
                  if (target) {
                    if (sanitizedTitle) {
                      target.pageTitle = sanitizedTitle;
                    }
                    if (cover) {
                      target.pageCover = formatUrlProtocol(cover);
                    }
                    if (duration && !target.duration) {
                      target.duration = duration;
                    }
                  }
                  state.playId = existItem.id;
                });
                try {
                  if (await ensureAudioSrcValid()) await playAudioSafely();
                } catch (error) {
                  handlePlayError(error);
                }
                return;
              }
              // 分集不完整，跌落到下方重新获取全集数据
            }
          }

          const isLocal = source === "local";
          // 新添加项
          let playItem: PlayData[] =
            isLocal && id
              ? [
                  {
                    id,
                    type,
                    source,
                    audioUrl,
                    title: sanitizedTitle,
                    duration,
                  },
                ]
              : [
                  {
                    id: idGenerator(),
                    type,
                    bvid,
                    sid,
                    title: sanitizedTitle,
                    cover: cover ? formatUrlProtocol(cover) : undefined,
                    ownerName,
                    ownerMid,
                    playCount,
                    duration,
                  },
                ];
          if (!isLocal && (!cover || !ownerName || !ownerMid || targetCid)) {
            if (type === "mv" && bvid) {
              const pageIsLoaded =
                targetCid &&
                loadedVideo?.bvid === bvid &&
                loadedVideo.pages?.some(page => String(page.cid) === targetCid);
              playItem = pageIsLoaded ? toVideoPlayData(bvid, loadedVideo) : await getMVData(bvid);
            }

            if (type === "audio" && sid) {
              playItem = await getAudioData(sid);
            }
          }

          // 指定了分集时定位到目标分集，否则从第一项开始
          const nextPlayItem = targetCid ? playItem.find(p => p.cid === targetCid) : playItem[0];
          if (!nextPlayItem) {
            toastError(targetCid ? "找不到指定分集，请重新选择" : "播放失败：无法获取播放信息");
            return;
          }

          // 指定分集播放（来自本地收藏夹）时，调用方传入的标题（收藏时调整的
          // 「原歌名-P1」或重命名后的名字）与封面优先于 B 站分 P 名/首帧截图，
          // 保证播放栏与收藏夹列表显示一致
          if (targetCid) {
            if (sanitizedTitle) {
              nextPlayItem.pageTitle = sanitizedTitle;
            }
            if (cover) {
              nextPlayItem.pageCover = formatUrlProtocol(cover);
            }
          }

          set(state => {
            // 指定了分集时只加入目标分集，避免其余分集自动续播
            const itemsToAdd = targetCid ? [nextPlayItem] : playItem;
            // 点播单集时也要移除同稿旧占位，否则切歌时会再次展开整部合集。
            if (bvid) {
              state.list = state.list.filter(item => item.bvid !== bvid);
            }
            // 插到当前播放歌曲的下一位而不是队尾：插入的歌播完后顺着原歌单继续，
            // 列表循环时不会每次点歌后都从歌单头重播；无当前歌时退化为追加到队尾
            const currentIndex = state.list.findIndex(item => item.id === state.playId);
            const insertAt = currentIndex === -1 ? state.list.length : currentIndex + 1;
            state.list.splice(insertAt, 0, ...itemsToAdd);
            state.playId = nextPlayItem.id;
            if (isStaticDemo) state.isPlaying = true;
          });
        },
        playListItem: async (id: string) => {
          if (get().playId === id) {
            return;
          }
          primeAudioForGesture();

          const { playMode, playId } = get();
          set(state => {
            // 随机模式下直接点歌视为主动导航：当前歌压入历史，清空前向队列
            if (playMode === PlayMode.Random) {
              if (playId) {
                state.randomHistory.push(playId);
                pushUnique(state.randomPlayedIds, playId);
              }
              state.randomFuture = [];
              // 点选的歌计入本轮已播，避免随机时再次抽到
              pushUnique(state.randomPlayedIds, id);
            }
            state.playId = id;
            if (isStaticDemo) state.isPlaying = true;
            if (state.nextId === id) {
              state.nextId = undefined;
            }
          });
        },
        playList: async items => {
          primeAudioForGesture();
          const { playId: oldPlayId, list: oldList, playMode, randomHistory: oldHistory } = get();
          const oldPlayItem = oldList.find(item => item.id === oldPlayId);

          const newList = items.map(item => ({
            ...item,
            title: sanitizeTitle(item.title),
            id: item.source === "local" && item.id ? item.id : idGenerator(),
          }));

          const initialId =
            playMode === PlayMode.Random && newList.length > 1
              ? newList[Math.floor(Math.random() * newList.length)].id
              : newList[0].id;

          // 随机模式：重建历史栈。
          //
          // 陷阱 1：新 list 的 id 全部由 idGenerator() 重新生成，旧 id 在新 list 里找不到，
          //   必须用内容匹配（mv→bvid，audio→sid，local→id）。
          // 陷阱 2：playList 收到的 PlayItem[] 里 mv.cid 尚未 resolve（值为 undefined），
          //   所以 mv 只能按 bvid 匹配，不能加 cid。
          // 做法：把旧 randomHistory（上上首、更早…）+ 旧当前歌（上一首）依次映射到新 id，
          //   保持原有顺序，跳过在新 list 里找不到的条目，去重后压入新历史。
          const newHistory: string[] = [];
          if (playMode === PlayMode.Random) {
            const findNewId = (oldItem: PlayData): string | undefined => {
              return newList.find(n => {
                if (oldItem.source === "local") return n.id === oldItem.id;
                if (oldItem.type === "mv") return n.bvid !== undefined && n.bvid === oldItem.bvid;
                if (oldItem.type === "audio") return n.sid !== undefined && n.sid === oldItem.sid;
                return false;
              })?.id;
            };

            // 旧历史（从最早到最近）+ 旧当前歌追加到末尾
            const oldHistoryItems = oldHistory
              .map(id => oldList.find(item => item.id === id))
              .filter((item): item is PlayData => item !== undefined);
            const candidates = oldPlayItem ? [...oldHistoryItems, oldPlayItem] : oldHistoryItems;

            const seen = new Set<string>([initialId]); // 排除本次随机选中的歌
            for (const oldItem of candidates) {
              const newId = findNewId(oldItem);
              if (newId && !seen.has(newId)) {
                seen.add(newId);
                newHistory.push(newId);
              }
            }
          }

          set(state => {
            state.randomHistory = newHistory;
            state.randomFuture = [];
            // 新队列开启新一轮随机：当前歌标记为已播
            state.randomPlayedIds = playMode === PlayMode.Random ? [initialId] : [];
            state.list = newList;
            state.playId = initialId;
            if (isStaticDemo) state.isPlaying = true;
            // 地址解析是异步的，不能让进度条在这段时间继续显示上一首的时长。
            state.duration = newList.find(item => item.id === initialId)?.duration;
          });
        },
        next: async () => {
          if (automaticPlaybackHold) primeAudioForGesture();
          const { playMode, list, playId, nextId, shouldKeepPagesOrderInRandomPlayMode } = get();

          if (!list?.length) {
            return;
          }

          if (!playId) {
            return;
          }

          // 指定了下一首（addToNext）：直接跳过去，视为主动导航（清空前向队列）
          if (nextId) {
            set(state => {
              if (playMode === PlayMode.Random) {
                state.randomHistory.push(playId);
                state.randomFuture = [];
                pushUnique(state.randomPlayedIds, playId);
                pushUnique(state.randomPlayedIds, nextId);
              }
              state.playId = nextId;
              state.nextId = undefined;
            });
            return;
          }

          const currentIndex = list.findIndex(item => item.id === playId);
          const nextIndex = (currentIndex + 1) % list.length;
          switch (playMode) {
            case PlayMode.Single:
            case PlayMode.Loop: {
              if (list.length === 1) {
                // 单首列表循环 = 从头重播，直接重挂从 0 起播。
                // 不走 seekAudioTo：那是「跳转」入口，会被拖动防抖推迟 250ms，
                // 还会先在已结束的旧源上 play() 一次再重挂，绕了一圈。
                if (currentSourceUrl) {
                  resetAudioAndPlay(currentSourceUrl);
                } else {
                  seekAudioTo(0);
                  await playAudioSafely();
                }
                break;
              }

              set(state => {
                state.playId = list[nextIndex].id;
              });
              break;
            }
            case PlayMode.Random: {
              const currentPlayItem = list[currentIndex];

              if (list.length === 1) {
                // 单首列表循环 = 从头重播，直接重挂从 0 起播。
                // 不走 seekAudioTo：那是「跳转」入口，会被拖动防抖推迟 250ms，
                // 还会先在已结束的旧源上 play() 一次再重挂，绕了一圈。
                if (currentSourceUrl) {
                  resetAudioAndPlay(currentSourceUrl);
                } else {
                  seekAudioTo(0);
                  await playAudioSafely();
                }
                break;
              }

              // 保持分集顺序：当前为分集视频且不是最后一集，顺序播下一集（不影响前向队列）
              if (
                shouldKeepPagesOrderInRandomPlayMode &&
                currentPlayItem.pageIndex &&
                currentPlayItem.pageIndex !== currentPlayItem.totalPage
              ) {
                const nextPage = list.find(
                  item => item.bvid === currentPlayItem.bvid && item.pageIndex === currentPlayItem.pageIndex! + 1,
                );
                if (nextPage) {
                  set(state => {
                    state.randomHistory.push(playId);
                    pushUnique(state.randomPlayedIds, playId);
                    pushUnique(state.randomPlayedIds, nextPage.id);
                    state.playId = nextPage.id;
                  });
                  break;
                }
              }

              // 前向队列非空：复用已探索的路径（上一首→再下一首回到同一首，保证幂等）
              const { randomFuture } = get();
              if (randomFuture.length > 0) {
                // 跳过已被删除的条目，直到找到有效的
                let futureId: string | undefined;
                set(state => {
                  while (state.randomFuture.length > 0) {
                    const candidate = state.randomFuture.shift()!;
                    if (state.list.some(item => item.id === candidate)) {
                      futureId = candidate;
                      break;
                    }
                  }
                  if (futureId) {
                    state.randomHistory.push(playId);
                    pushUnique(state.randomPlayedIds, playId);
                    pushUnique(state.randomPlayedIds, futureId);
                    state.playId = futureId;
                  }
                });
                if (futureId) break;
                // 队列全部失效，跌落到随机生成
              }

              // 懒惰生成新随机歌：本轮已播过的（randomPlayedIds）不再抽取，
              // 直到全部歌曲都播过一遍才清空开启新一轮，实现「播完全部前不重复」。
              const playedThisCycle = new Set(get().randomPlayedIds);
              playedThisCycle.add(playId); // 当前歌算作已播
              let candidates = list.filter(item => !playedThisCycle.has(item.id));
              const startNewCycle = candidates.length === 0;
              if (startNewCycle) {
                // 本轮已播完所有歌：开启新一轮，仅排除当前歌避免紧挨重复
                candidates = list.filter(item => item.id !== playId);
              }
              const randomIndex = Math.floor(Math.random() * candidates.length);
              const nextRandomId = candidates[randomIndex].id;
              set(state => {
                state.randomHistory.push(playId);
                if (startNewCycle) {
                  // 新一轮是「全部歌曲」的又一次完整覆盖：仅以新选中歌为起点
                  // （上一首已从候选里排除，保证不紧挨重复），上一首仍会在本轮内被播到。
                  state.randomPlayedIds = [nextRandomId];
                } else {
                  pushUnique(state.randomPlayedIds, playId);
                  pushUnique(state.randomPlayedIds, nextRandomId);
                }
                state.playId = nextRandomId;
              });
              break;
            }
          }
        },
        prev: async () => {
          if (automaticPlaybackHold) primeAudioForGesture();
          const { playId, list, playMode, randomHistory } = get();

          if (!list?.length) {
            return;
          }

          if (!playId) {
            return;
          }

          // 随机模式：游标左移——当前歌推入前向队列，从历史栈弹出上一首
          if (playMode === PlayMode.Random && randomHistory.length > 0) {
            set(state => {
              while (state.randomHistory.length > 0) {
                const candidate = state.randomHistory.pop()!;
                if (state.list.some(item => item.id === candidate)) {
                  state.randomFuture.unshift(playId); // 当前歌压入前向队列头部
                  state.playId = candidate;
                  return;
                }
              }
            });
            // 若历史栈非空但全部条目都已失效，继续跌落顺序回退
            if (get().playId !== playId) return;
          }

          const currentIndex = list.findIndex(item => item.id === playId);
          if (currentIndex === -1) return;

          const prevIndex = (currentIndex - 1 + list.length) % list.length;

          // 随机模式兜底顺序回退时，也要把当前歌推入前向队列，
          // 这样再按「下一首」还能回来，保持双向游标的完整性。
          if (playMode === PlayMode.Random) {
            set(state => {
              state.randomFuture.unshift(playId);
              state.playId = list[prevIndex].id;
            });
          } else {
            set(state => {
              state.playId = list[prevIndex].id;
            });
          }
        },
        addToNext: async ({
          type,
          title,
          bvid,
          cid,
          sid,
          cover,
          ownerName,
          ownerMid,
          id,
          source,
          audioUrl,
          playCount,
          duration,
        }) => {
          const { playId, nextId: currentNextId, list } = get();
          const currentItem = list.find(item => item.id === playId);
          const sanitizedTitle = sanitizeTitle(title);
          const candidate = { type, bvid, sid, source, id };
          const matches = (item?: PlayData) => isSame(candidate, item) && (!cid || item?.cid === cid);
          // 如果当前正在播放，则不添加
          if (matches(currentItem)) {
            return;
          }

          // 如果下一首就是要添加的，则不添加
          if (currentNextId) {
            const currentNextItem = list.find(item => item.id === currentNextId);
            if (matches(currentNextItem)) {
              return;
            }
          }

          // 列表已存在
          const existItemIndex = list?.findIndex(matches) ?? -1;
          if (existItemIndex !== -1) {
            set(state => {
              state.nextId = list[existItemIndex].id;
              // 将已存在项移动到下一首
              const currentItemIndex = list.findIndex(item => item.id === playId);
              if (currentItemIndex !== existItemIndex - 1) {
                state.list.splice(existItemIndex, 1);
                state.list.splice(currentItemIndex, 0, list[existItemIndex]);
              }
            });
            return;
          }

          let nextPlayItem: PlayData[] =
            source === "local" && id
              ? [
                  {
                    id,
                    type,
                    bvid,
                    cid,
                    sid,
                    source,
                    audioUrl,
                    title: sanitizedTitle,
                    cover: cover ? formatUrlProtocol(cover) : undefined,
                    ownerName,
                    ownerMid,
                    duration,
                  },
                ]
              : [
                  {
                    id: idGenerator(),
                    type,
                    bvid,
                    cid,
                    sid,
                    title: sanitizedTitle,
                    cover: cover ? formatUrlProtocol(cover) : undefined,
                    ownerName,
                    ownerMid,
                    playCount,
                    duration,
                  },
                ];
          if (!cid && source !== "local" && (!cover || !ownerName || !ownerMid)) {
            if (type === "mv" && bvid) {
              nextPlayItem = await getMVData(bvid);
            }

            if (type === "audio" && sid) {
              nextPlayItem = await getAudioData(sid);
            }
          }

          if (!nextPlayItem || nextPlayItem.length === 0) {
            toastError("添加失败：无法获取播放信息");
            return;
          }

          const nextId = nextPlayItem[0].id;
          // 空列表，直接播放
          if (list.length === 0) {
            set({
              playId: nextId,
              list: nextPlayItem,
              isPlaying: isStaticDemo,
            });
            return;
          }

          // 当前播放的是音频，则直接插入到其后面
          if (currentItem?.type === "audio") {
            set(state => {
              state.nextId = nextId;
              const currentItemIndex = list.findIndex(item => item.id === state.playId);
              state.list.splice(currentItemIndex + 1, 0, ...nextPlayItem);
            });
          }

          // 当前播放的是视频，找到最后一个分集的索引，插入到其后面
          if (currentItem?.type === "mv") {
            const currentMVLastPageIndex = list.findLastIndex(item =>
              isSame(item, { type: "mv", bvid: currentItem.bvid }),
            );
            set(state => {
              state.nextId = nextId;
              state.list.splice(currentMVLastPageIndex + 1, 0, ...nextPlayItem);
            });
          }
        },
        addList: async items => {
          const { list, playId } = get();
          if (list.length === 0) {
            get().playList(items);
            return;
          }

          const currentItem = list.find(item => item.id === playId);

          const paddingItems = items
            .filter(item => {
              if (currentItem && isSame(item, currentItem)) {
                return false;
              }
              return !list.some(existing => isSame(existing, item));
            })
            .map(item => ({
              ...item,
              title: sanitizeTitle(item.title),
              id: item.source === "local" && item.id ? item.id : idGenerator(),
            }));

          if (paddingItems.length === 0) {
            return;
          }

          set({
            list: [...list, ...paddingItems],
          });
        },
        delPage: async id => {
          if (get().list.length === 1) {
            get().clear();
            return;
          }

          if (id === get().playId) {
            try {
              await get().next();
            } catch (error) {
              handlePlayError(error);
            }
          }

          set(state => {
            const removeIndex = state.list.findIndex(item => item.id === id);
            if (removeIndex !== -1) {
              state.list.splice(removeIndex, 1);
            }
            state.randomHistory = state.randomHistory.filter(hId => hId !== id);
            state.randomFuture = state.randomFuture.filter(fId => fId !== id);
            state.randomPlayedIds = state.randomPlayedIds.filter(pId => pId !== id);
          });
        },
        del: async id => {
          if (get().list.length === 1) {
            get().clear();
            return;
          }

          const { playId, list } = get();
          const playItem = list.find(item => item.id === playId);
          const removedItem = list.find(item => item.id === id);

          if (isSame(playItem, removedItem)) {
            if (removedItem?.type === "audio") {
              try {
                await get().next();
              } catch (error) {
                handlePlayError(error);
              }
            } else {
              if (list.some(item => !isSame(item, removedItem))) {
                const lastIndex = list.findLastIndex(item => isSame(item, removedItem));
                if (lastIndex !== -1) {
                  const nextPlayIndex = (lastIndex + 1) % list.length;
                  set(state => {
                    state.playId = state.list[nextPlayIndex].id;
                  });
                }
              } else {
                get().clear();
                return;
              }
            }
          }

          set(state => {
            // 先收集将被删除的 id，再执行删除
            const removedIds = new Set(state.list.filter(item => isSame(item, removedItem)).map(item => item.id));
            remove(state.list, item => isSame(item, removedItem));
            state.randomHistory = state.randomHistory.filter(hId => !removedIds.has(hId));
            state.randomFuture = state.randomFuture.filter(fId => !removedIds.has(fId));
            state.randomPlayedIds = state.randomPlayedIds.filter(pId => !removedIds.has(pId));
          });
        },
        clear: () => {
          const currentPlayItem = get().getPlayItem?.();
          if (shouldReportPlayRecord(currentPlayItem)) {
            endPlayReport();
          }
          if (audio) {
            setAudioSource(""); // 同时 abort 可能在跑的 MSE 挂载
            if (!audio.paused) {
              audio.pause();
            }
          }
          set(state => {
            state.isPlaying = false;
            state.duration = undefined;
            state.list = [];
            state.playId = undefined;
            state.nextId = undefined;
            state.randomHistory = [];
            state.randomFuture = [];
            state.randomPlayedIds = [];
          });
          usePlayProgress.getState().setCurrentTime(0);
        },
        getPlayItem: () => {
          const { playId, list } = get();
          const playItem = list.find(item => item.id === playId);
          return playItem;
        },
        getAudio: () => audio,
        setCustomArtist: (id, artist) => {
          set(state => {
            const item = state.list.find(i => i.id === id);
            if (item) {
              item.customArtist = artist;
            }
          });
        },
        renameTrack: (target, newTitle) => {
          set(state => {
            for (const item of state.list) {
              if (isSame(item, target) && (!target.cid || String(item.cid) === String(target.cid))) {
                item.title = newTitle;
                // 播放栏/精美播放器显示 pageTitle || title（本地歌单曲目的显示名可能
                // 落在 pageTitle 上，如多P分集或收藏时调整的名字），存在时一并更新才会生效
                if (item.pageTitle !== undefined) {
                  item.pageTitle = newTitle;
                }
              }
            }
          });
        },
      };
    }),
    {
      name: "play-list-store",
      // v1：移除「顺序播放」（旧枚举值 1）。已持久化为顺序播放的机器回落到循环播放，
      // 否则 playMode=1 不再匹配任何分支，播完当前歌将无法自动续播。
      // v2：同源媒体 token 只对当前 Web 服务进程有效，持久队列恢复时必须重新解析。
      version: 2,
      migrate: (persisted, version) => {
        const state = persisted as { list?: PlayData[]; playMode?: number } | undefined;
        if (state && version < 1 && state.playMode === 1) {
          state.playMode = PlayMode.Loop;
        }
        if (state?.list && version < 2) {
          state.list = state.list.map(sanitizePersistedPlaybackUrls);
        }
        return state as never;
      },
      partialize: state => ({
        isMuted: state.isMuted,
        volume: state.volume,
        playMode: state.playMode,
        rate: state.rate,
        duration: state.duration,
        list: state.list.map(sanitizePersistedPlaybackUrls),
        playId: state.playId,
        nextId: state.nextId,
        shouldKeepPagesOrderInRandomPlayMode: state.shouldKeepPagesOrderInRandomPlayMode,
        ...(isElectron && {
          desktopPlaybackHosts: state.desktopPlaybackHosts,
          desktopPreparationSamples: state.desktopPreparationSamples,
        }),
      }),
    },
  ),
);

let failoverTriedUrls = new Set<string>();
let failoverRefreshed = false;
let failoverAttempts = 0;
let failoverRejectedSources = new Set<string>();

const FAILOVER_MAX_ATTEMPTS = 3;

function resetFailoverHistory() {
  failoverTriedUrls = new Set();
  failoverRefreshed = false;
  failoverAttempts = 0;
  failoverRejectedSources = new Set();
}

async function handlePlaybackFailure(
  playId: string,
  failedSrc: string,
  error: { code?: number; message?: string },
  mount = mediaMount,
  observedProbe?: MediaProbe,
) {
  if (!isActiveMediaMount(mount, playId) || mount.failed || awaitingUserGesture) return;
  mount.failed = true;
  resetStallWatchdog?.();
  if (pauseForPlaybackHold()) return;

  const item = usePlayList.getState().getPlayItem();
  const probe = observedProbe ?? (item?.source === "local" ? {} : await probeMediaResponse(failedSrc, mount));
  if (!isActiveMediaMount(mount, playId) || awaitingUserGesture || pauseForPlaybackHold()) return;
  const { httpStatus } = probe;
  log.warn("音频播放失败", {
    playId,
    mediaHost: describeMediaHost(failedSrc),
    ...error,
    ...probe,
    ...describeAudioState(),
  });
  if (isBiliRateLimitStatus(httpStatus)) {
    enterRateLimitHold("media HTTP " + httpStatus);
    return;
  }
  if (httpStatus && httpStatus >= 500) {
    holdPlaybackForServerError(httpStatus);
    return;
  }

  if (
    isElectron &&
    item &&
    !mount.userSession.aborted &&
    (probe.netError || httpStatus === 403 || httpStatus === 404)
  ) {
    const key = playbackMemoryKey(item, item, useUser.getState().user?.mid ?? 0);
    const previous = usePlayList.getState().desktopPlaybackHosts;
    const host = desktopPlaybackHost(failedSrc);
    if (key && host) {
      const hosts = forgetPlaybackHost(previous, key, host);
      if (hosts !== previous) usePlayList.setState({ desktopPlaybackHosts: hosts });
    }
  }
  const rejectedSource = probe.sourceRejected ? getBilibiliMediaSourceId(failedSrc) : undefined;
  if (rejectedSource) failoverRejectedSources.add(rejectedSource);

  if (!isElectron && item && (httpStatus === 403 || httpStatus === 422)) {
    forgetWebPlaybackHost(item, failedSrc, mount.userSession);
  }

  if (item?.source !== "local" && (await tryFailoverAudioSource(playId, failedSrc, probe, mount))) return;
  if (!isActiveMediaMount(mount, playId) || awaitingUserGesture || pauseForPlaybackHold()) return;

  // 媒体连接、token 和解码失败都不足以判定稿件已下架。
  const position = interruptedPosition();
  pauseInterruptedSource(position);
  log.warn("播放中断，保留当前曲目和断点", { playId, position, attempts: failoverAttempts, ...probe });
  toastError(
    item?.source === "local"
      ? "无法读取本地音频，请检查文件后再试"
      : httpStatus === 403
        ? "播放源拒绝了连接，点击播放从断点继续"
        : httpStatus === 0 || probe.netError
          ? "播放源连不上，点击播放从断点继续"
          : "播放中断，点击播放从断点继续",
  );
}

async function tryFailoverAudioSource(playId: string, failedSrc: string, probe: MediaProbe, mount: MediaMount) {
  if (failoverAttempts >= FAILOVER_MAX_ATTEMPTS) return false;
  const item = usePlayList.getState().getPlayItem();
  if (!item) return false;
  if (failedSrc) failoverTriedUrls.add(normalizePlaybackUrl(failedSrc));

  // BFF 明确找不到媒体 token 时，同批 token 可能一起失效；单个 CDN 拒绝仍可先试备用源。
  const nextUrl = probe.tokenMiss
    ? undefined
    : findAvailableAudioUrl(item.audioUrlCandidates, failoverTriedUrls, failoverRejectedSources);

  if (!nextUrl && failoverRefreshed) return false;
  failoverAttempts += 1;
  const signal = AbortSignal.any([mount.controller.signal, mount.userSession]);
  await waitForPlaybackSourceSwitch(signal);
  if (signal.aborted || !isActiveMediaMount(mount, playId) || awaitingUserGesture || pauseForPlaybackHold())
    return true;

  if (nextUrl) {
    failoverTriedUrls.add(normalizePlaybackUrl(nextUrl));
    log.warn("音频播放失败，切换备用地址", { playId, mediaHost: describeMediaHost(nextUrl) });
    toastInfo("播放卡顿，正在切换播放源…");
    resumeAudioFrom(nextUrl, interruptedPosition());
    return true;
  }

  failoverRefreshed = true;
  log.warn("音频播放失败，重新获取播放地址", { playId, ...probe });
  if (!(await refreshCurrentAudioSource(failoverTriedUrls, failoverRejectedSources))) return false;
  toastInfo("播放卡顿，正在重新获取播放源…");
  void playAudioSafely();
  return true;
}

function findAvailableAudioUrl(
  candidates: ReadonlyArray<string | undefined> | undefined,
  excludedUrls: ReadonlySet<string>,
  rejectedSources?: ReadonlySet<string>,
) {
  return candidates?.find((url): url is string => {
    if (!url || isPlaybackUrlExpiring(url) || excludedUrls.has(normalizePlaybackUrl(url))) return false;
    const sourceId = getBilibiliMediaSourceId(url);
    return !sourceId || !rejectedSources?.has(sourceId);
  });
}

function getCachedPlaybackUrl(item?: PlayData) {
  const primary = item?.audioUrl;
  if (isUrlValid(primary)) return primary;
  return item?.audioUrlCandidates?.find(isUrlValid);
}

function takeMseMirror(failedUrl: string) {
  if (failoverAttempts >= FAILOVER_MAX_ATTEMPTS || !isBilibiliMediaProxyUrl(failedUrl)) return undefined;
  const item = usePlayList.getState().getPlayItem();
  if (!isSamePlaybackUrl(item?.audioUrl, currentSourceUrl)) return undefined;

  failoverTriedUrls.add(normalizePlaybackUrl(failedUrl));
  const next = findAvailableAudioUrl(
    item?.audioUrlCandidates?.filter(isBilibiliMediaProxyUrl),
    failoverTriedUrls,
    failoverRejectedSources,
  );
  if (!next) return undefined;
  failoverAttempts += 1;
  return next;
}

function rememberCurrentAudioUrl(url: string) {
  const { playId } = usePlayList.getState();
  usePlayList.setState(state => {
    const current = state.list.find(entry => entry.id === playId);
    if (current) current.audioUrl = url;
  });
}

function resumeAudioFrom(url: string, position: number) {
  const item = usePlayList.getState().getPlayItem();
  rememberCurrentAudioUrl(url);
  setAudioSource(url, {
    ...item,
    resumeTime: position,
  });
  void playAudioSafely();
}

/**
 * 统一的定位入口。除了切歌前的清零，**任何地方都不要直接写 `audio.currentTime`**。
 *
 * MSE 只能从文件头顺序喂，播放头一旦被写到还没喂到的位置就落在缓冲区之外：元素永远
 * 等不到数据（无声），喂流侧还会把正在喂的数据当成"已播过"驱逐掉、被 WebKit 当成
 * 远离播放头的垃圾拒收（QuotaExceededError）。2026-08-26 线上那次「播到一半突然无声、
 * 二十多秒后靠回退直连自己救回来」就是这么来的。
 *
 * 所以 MSE 下的定位必须带着目标时间重挂：喂流器用 HTTP Range 直接从目标片段取流，
 * 并且只在数据真的覆盖到目标之后才落实 seek（见 media-source.ts 的 applyPendingSeek）。
 * 目标已经在缓冲区里时则直接写，瞬时生效——这是最常见的小幅拖动。
 */
function seekAudioTo(time: number) {
  if (!audio || sourceNeedsReload) return;
  cancelPendingRemountSeek();
  if (mediaMount.failed) {
    holdPendingSeekDisplay(time);
    return;
  }
  // 目标已在缓冲区内（或本来就是直连）：直接写，瞬时生效。拖动进度条时绝大多数落在这里。
  if (!activeMediaSourceController || isTimeBuffered(time)) {
    clearPendingSeekDisplay();
    audio.currentTime = time;
    return;
  }
  // 需要重新取流才够得着：等用户停手再动。进度条 Slider 的 onChange 在拖动过程中会连续
  // 触发，每一下都重挂就是每一下 2~3 个 Range 请求的挂载风暴。
  // 期间进度条停在目标位置，不要被旧位置的 timeupdate 拉回去。
  holdPendingSeekDisplay(time);
  remountSeekTimer = setTimeout(() => {
    remountSeekTimer = undefined;
    if (!activeMediaSourceController) {
      clearPendingSeekDisplay();
      return;
    }
    // 等待期间数据可能已经喂过来了，那就不用重挂
    if (isTimeBuffered(time)) {
      audio.currentTime = time;
      return;
    }
    // 已经在为同一个目标取流了（Slider 按下/抬起各发一次 onChange，间隔常超过防抖窗）
    if (Math.abs(currentMountStartTime - time) < 1) return;
    const wasPlaying = !audio.paused;
    const item = usePlayList.getState().getPlayItem?.();
    setAudioSource(currentSourceUrl, {
      ...item,
      resumeTime: time,
    });
    if (wasPlaying) void playAudioSafely();
  }, REMOUNT_SEEK_DEBOUNCE_MS);
}

const audioSourceRefreshFlights = new WeakMap<MediaMount, Promise<boolean>>();

export function refreshCurrentAudioSource(
  excludedUrls: ReadonlySet<string> = new Set(),
  rejectedSources?: ReadonlySet<string>,
): Promise<boolean> {
  const { getPlayItem, playId } = usePlayList.getState();
  const item = getPlayItem();
  if (!item || !playId || item.source === "local") return Promise.resolve(false);

  const mount = mediaMount;
  const existing = audioSourceRefreshFlights.get(mount);
  if (existing) return existing;

  const refresh = resolveCurrentAudioSource(playId, item, mount, excludedUrls, rejectedSources).finally(() => {
    audioSourceRefreshFlights.delete(mount);
  });
  audioSourceRefreshFlights.set(mount, refresh);
  return refresh;
}

async function resolveCurrentAudioSource(
  playId: string,
  item: PlayData,
  mount: MediaMount,
  excludedUrls: ReadonlySet<string>,
  rejectedSources: ReadonlySet<string> | undefined,
): Promise<boolean> {
  const signal = AbortSignal.any([mount.controller.signal, mount.userSession]);
  try {
    const config = { signal, ...(isSandbox && { sandboxTurn: item.sandboxTurn }) };
    const source: Partial<PlayData> | undefined =
      item.type === "mv" && item.bvid && item.cid
        ? await getDashUrl(item.bvid, item.cid, undefined, config)
        : item.type === "audio" && item.sid
          ? await getAudioUrl(item.sid, config)
          : undefined;
    if (!source || signal.aborted || !isActiveMediaMount(mount, playId) || automaticPlaybackHold) return false;

    const url = findAvailableAudioUrl(
      [source.audioUrl, ...(source.audioUrlCandidates ?? [])],
      excludedUrls,
      rejectedSources,
    );
    if (!url) return false;

    const position = interruptedPosition();
    usePlayList.setState(state => {
      const current = state.list.find(entry => entry.id === playId);
      if (current) Object.assign(current, { ...source, audioUrl: url });
    });
    setAudioSource(url, { ...source, duration: item.duration, resumeTime: position });
    return true;
  } catch (error) {
    if (signal.aborted || !isActiveMediaMount(mount, playId)) return false;
    const status = isAxiosError(error) ? error.response?.status : undefined;
    if (isBiliRateLimitError(error) || (status && status >= 500)) handlePlayError(error);
    else
      log.warn("重新获取播放地址失败", {
        playId,
        httpStatus: status,
        message: error instanceof Error && error.message,
      });
    return false;
  }
}

function resetAudioAndPlay(url: string) {
  // 从头播：不带 resumeTime，iOS 走 MSE、其余直连
  const item = usePlayList.getState().getPlayItem?.();
  setAudioSource(url, item);
  void playAudioSafely();
}

/**
 * 拿不到播放地址时，确认当前歌曲是否已被 B 站删除 / 下架（永久失效），
 * 若确认失效则提示用户、把它从播放列表移除并自动跳到下一首；
 * 无法确认（网络故障等临时问题）则保守地不处理，沿用原有报错提示。
 *
 * 解决的问题：长期不变更的播放列表里，部分视频被 UP 主或 B 站删除后，
 * 播到那首歌会因为取不到播放地址而卡死。这里用接口明确的「失效码」判定
 * （区别于网络超时等临时故障，避免误删），命中后复用 del() 的「删当前歌→自动续播」逻辑。
 * 若紧接着的下一首同样失效，会在它成为当前歌时再次触发，从而连续跳过多首失效歌曲。
 *
 * @returns 是否已作为失效处理（true 时调用方无需再提示 / 重试）
 */
async function dropCurrentIfInvalid(playId: string, playItem: PlayData): Promise<boolean> {
  const mount = mediaMount;
  const session = getUserSessionSignal();
  let gone = false;
  try {
    if (playItem.type === "mv" && playItem.bvid) {
      const res = await getWebInterfaceView({ bvid: playItem.bvid });
      assertNotRateLimitedResponse(res, "view");
      gone = isResourceGoneCode(res?.code);
    } else if (playItem.type === "audio" && playItem.sid) {
      const res = await getAudioSongInfo({ sid: playItem.sid });
      assertNotRateLimitedResponse(res, "audio info");
      gone = isResourceGoneCode(res?.code);
    }
  } catch (error) {
    if (!isCurrentSourceLoad(mount, session, playId)) return true;
    const status = isAxiosError(error) ? error.response?.status : undefined;
    if (toBiliRateLimitError(error, "availability") || (status && status >= 500)) {
      handlePlayError(error);
      return true;
    }
    log.warn("核对歌曲失效状态失败", { playId, httpStatus: status });
    return false;
  }

  // 用户可能已经切走再切回，旧查询不能移除新一轮播放的歌曲。
  if (!isCurrentSourceLoad(mount, session, playId) || pauseForPlaybackHold()) return true;
  if (!gone) return false;

  log.warn("歌曲已失效，自动从播放列表移除并跳过", {
    playId,
    bvid: playItem.bvid,
    sid: playItem.sid,
    title: playItem.title,
  });
  const markedLocalFavorites = useLocalFavItemsStore.getState().markInvalidByPlayback(playItem);
  toastInfo(
    `「${playItem.title || "该歌曲"}」已失效，已自动移除${markedLocalFavorites ? "，已在本地收藏夹标记失效" : ""}`,
  );
  await usePlayList.getState().del(playId);
  return true;
}

interface NextSourcePreparation {
  sandboxTurn?: string;
  key: string;
  session: AbortSignal;
  status: "running" | "interrupted" | "finished";
  probeResults: Map<string, NextPlaybackSourceProbe | undefined>;
  rejectedSources: Set<string>;
  probeController: AbortController;
  elapsedMs: number;
}

type NextSourceProbeOutcome = "skipped" | "interrupted" | "finished";

let prefetchedPair: NextSourcePreparation | undefined;

export function invalidateSandboxPrefetch() {
  if (!isSandbox) return;
  prefetchedPair?.probeController.abort();
  prefetchedPair = undefined;
}

// 手机锁屏时 JS 可能被冻结，播完后再取址会丢失活跃的音频会话。
function maybePrefetchNextSource(currentTime: number, peekNextPlayId: () => string | undefined) {
  const duration = audio.duration;
  if (!Number.isFinite(duration) || duration <= 0) return;

  const { playId, desktopPreparationSamples } = usePlayList.getState();
  const remaining = (duration - currentTime) / audio.playbackRate;
  const lead = isElectron ? desktopPrefetchLeadSeconds(desktopPreparationSamples) : DEFAULT_PREFETCH_LEAD_SECONDS;
  if (remaining > lead) return;

  if (!playId) return;
  if (audio.ended || automaticPlaybackHold || (isElectron && audio.paused)) return;
  const nextPlayId = peekNextPlayId();
  if (!nextPlayId) return;

  const pairKey = `${playId}->${nextPlayId}`;
  const session = getUserSessionSignal();
  const existing = prefetchedPair?.key === pairKey && prefetchedPair.session === session ? prefetchedPair : undefined;
  if (existing && (existing.status !== "interrupted" || audio.paused)) return;
  const preparation: NextSourcePreparation = existing ?? {
    key: pairKey,
    session,
    status: "running",
    probeResults: new Map(),
    rejectedSources: new Set(),
    probeController: new AbortController(),
    elapsedMs: 0,
  };
  if (!existing) prefetchedPair?.probeController.abort();
  preparation.status = "running";
  prefetchedPair = preparation;
  const isStillNext = () => prefetchedPair === preparation && peekNextPlayId() === nextPlayId;
  void prefetchAudioSource(nextPlayId, preparation, isStillNext).then(outcome => {
    preparation.status = outcome === "interrupted" ? "interrupted" : "finished";
  });
}

// 把坏源的等待提前到上一首仍在播的时候，切歌时可同步挂载已选好的地址。
async function prefetchAudioSource(
  targetPlayId: string,
  preparation: NextSourcePreparation,
  isStillNext: () => boolean,
) {
  const { session, probeResults, rejectedSources } = preparation;
  const { list, playId: originPlayId } = usePlayList.getState();
  const originMount = mediaMount;
  const playItem = list.find(item => item.id === targetPlayId);
  if (!playItem) return;
  if (playItem.source === "local" || automaticPlaybackHold) return;
  const cachedUrl = isSandbox && playItem.sandboxTurn ? undefined : getCachedPlaybackUrl(playItem);

  const startedAt = performance.now();
  let cid = playItem.cid;
  const matchesTarget = (item: PlayData) =>
    item.id === targetPlayId &&
    item.source !== "local" &&
    item.type === playItem.type &&
    item.bvid === playItem.bvid &&
    item.sid === playItem.sid &&
    (item.cid === playItem.cid || item.cid === cid);
  const controller = new AbortController();
  const { signal } = controller;
  const probeSignal = AbortSignal.any([signal, session, preparation.probeController.signal]);
  const unsubscribe = usePlayList.subscribe(state => {
    if (!state.list.some(matchesTarget)) controller.abort();
  });
  const applyToItem = (patch: Partial<PlayData>, expectedUrl = playItem.audioUrl) => {
    if (signal.aborted || session.aborted) return;
    usePlayList.setState(state => {
      const listItem = state.list.find(matchesTarget);
      // 播放中的恢复可能已写入更合适的源。
      if (listItem && listItem.audioUrl === expectedUrl) Object.assign(listItem, patch);
    });
  };

  const canProbe = () =>
    !signal.aborted &&
    !automaticPlaybackHold &&
    !audio.paused &&
    !audio.ended &&
    isCurrentSourceLoad(originMount, session, originPlayId) &&
    isStillNext();

  const recordPreparationTime = () => {
    const state = usePlayList.getState();
    const target = state.list.find(matchesTarget);
    if (!isElectron || !target || signal.aborted || session.aborted || automaticPlaybackHold) return;
    if (state.playId !== targetPlayId && !canProbe()) return;

    const elapsedMs = Math.round(preparation.elapsedMs + performance.now() - startedAt);
    const samples = rememberDesktopPreparation(state.desktopPreparationSamples, elapsedMs);
    if (samples === state.desktopPreparationSamples) return;
    usePlayList.setState({ desktopPreparationSamples: samples });
    log.info("下一首准备完成", { elapsedMs, prefetchLeadSeconds: desktopPrefetchLeadSeconds(samples) });
  };

  const probeNextSource = async (source: AudioSources): Promise<NextSourceProbeOutcome> => {
    if (!canProbe()) return "interrupted";
    const target = { ...playItem, cid };
    const preferred = isElectron ? preferDesktopSource(source, target) : source;
    const isProbeCandidate = isElectron ? isAllowedBilibiliMediaUrl : isBilibiliMediaProxyUrl;
    const candidates = [
      ...new Set([preferred.audioUrl, source.audioUrl, ...(source.audioUrlCandidates ?? [])].filter(isUrlValid)),
    ].filter(isProbeCandidate);
    if (candidates.length < 2 && !probeResults.size) return "skipped";

    const isRejected = (url: string) => {
      const sourceId = getBilibiliMediaSourceId(url);
      return (sourceId !== undefined && rejectedSources.has(sourceId)) || probeResults.get(url)?.sourceRejected;
    };
    let expectedUrl = source.audioUrl;
    for (const url of candidates) {
      if (!canProbe()) return "interrupted";
      if (isRejected(url)) continue;
      // 暂停后继续时复用已收到的结果，避免再次请求失败过的地址。
      const result = probeResults.has(url)
        ? probeResults.get(url)
        : await schedulePlaybackSourceProbe(
            async () => {
              const probe = isElectron
                ? await platform.probePlaybackSource(url)
                : await probeWebPlaybackSource(url, probeSignal);
              probeResults.set(url, probe);
              return probe;
            },
            () => canProbe() && isUrlValid(url),
          );
      if (session.aborted) return "finished";
      const httpStatus = result?.httpStatus;
      // 用户可能刚切走。已经观察到的同会话限流仍要挡住后续自动请求。
      if (httpStatus && (isBiliRateLimitStatus(httpStatus) || httpStatus >= 500)) {
        automaticPlaybackHold ??= isBiliRateLimitStatus(httpStatus)
          ? BILI_RATE_LIMIT_MESSAGE
          : playbackServerErrorMessage(httpStatus);
        log.warn("预取下一首媒体遇到服务异常，停止自动请求", { targetPlayId, httpStatus });
        return "finished";
      }
      if (result?.sourceRejected && isStillNext()) {
        const sourceId = getBilibiliMediaSourceId(url);
        if (sourceId) rejectedSources.add(sourceId);
        forgetWebPlaybackHost({ ...target, ...source }, url, session);
        const audioUrlCandidates = source.audioUrlCandidates?.filter(candidate => !isRejected(candidate));
        const audioUrl =
          source.audioUrl && !isRejected(source.audioUrl)
            ? source.audioUrl
            : audioUrlCandidates?.find(candidate => isProbeCandidate(candidate) && isUrlValid(candidate));
        applyToItem({ audioUrl, audioUrlCandidates }, expectedUrl);
        expectedUrl = audioUrl;
      }
      if (!canProbe()) return "interrupted";
      if (!result?.reachable) continue;
      if (url !== expectedUrl) applyToItem({ audioUrl: url }, expectedUrl);
      if (url !== source.audioUrl) {
        log.info("已提前选好下一首的备用地址", { targetPlayId, mediaHost: describeMediaHost(url) });
      }
      recordPreparationTime();
      break;
    }
    return "finished";
  };

  const prepareResolvedSource = async (source: AudioSources) => {
    applyToItem(source);
    // 切歌复用了尚未完成的取址时，这次慢请求也应影响下一次的提前量。
    const outcome = await probeNextSource(source);
    if (outcome !== "finished") recordPreparationTime();
    return outcome;
  };

  try {
    if (cachedUrl) {
      return await probeNextSource(playItem);
    }

    if (playItem.type === "audio" && playItem.sid) {
      const musicPlayData = await getQueuedAudioUrl(playItem.sid, signal);
      if (!musicPlayData?.audioUrl) return;
      return await prepareResolvedSource(musicPlayData);
    }

    if (playItem.type !== "mv" || !playItem.bvid) return;
    // 多P占位项还没解析出 cid：先补 cid，再取地址（否则切过去仍要走两次网络请求）
    if (!cid) {
      const mvData = await getMVData(playItem.bvid, playItem, signal);
      cid = mvData[0]?.cid;
      if (!cid || signal.aborted || session.aborted || automaticPlaybackHold) return;
      applyToItem({ cid, aid: mvData[0]?.aid });
      if (isElectron && usePlayList.getState().playId === originPlayId && !canProbe()) return "interrupted";
    }
    const mvPlayData = await getQueuedDashUrl(playItem.bvid, cid, signal);
    if (!mvPlayData?.audioUrl) return;
    if (isSandbox) preparation.sandboxTurn = mvPlayData.sandboxTurn;
    return await prepareResolvedSource(mvPlayData);
  } catch (error) {
    if (signal.aborted || session.aborted) return;
    if (isElectron || isCurrentSourceLoad(originMount, session, originPlayId)) {
      const status = isAxiosError(error) ? error.response?.status : undefined;
      if (isBiliRateLimitError(error)) automaticPlaybackHold ??= BILI_RATE_LIMIT_MESSAGE;
      else if (status && status >= 500) automaticPlaybackHold ??= playbackServerErrorMessage(status);
    }
    log.warn("预取下一首播放地址失败", { targetPlayId, error: String(error) });
  } finally {
    preparation.elapsedMs += performance.now() - startedAt;
    unsubscribe();
  }
}

// 队列项可能没带封面（来源接口不返回）；切歌时的 pagelist 回查也只复用队列里已有的封面，
// 缺了就永远缺，全屏播放器停在占位图，要退出重进才恢复（同样因为重进后重新拿了一遍数据）。
// 当前歌缺封面时回查一次 view 补上；同一首只试一次，失败不自动重试，等下次切到它再说。
const coverLookupTried = new Set<string>();
usePlayList.subscribe(state => {
  if (automaticPlaybackHold) return;
  const current = state.list.find(item => item.id === state.playId);
  if (!current || current.type !== "mv" || current.source === "local" || !current.bvid) return;
  // 等地址解析成功再补：失效稿件的检测也走 view，别和它抢同一个请求
  if (current.cover || current.pageCover || !current.audioUrl) return;
  const bvid = current.bvid;
  if (coverLookupTried.has(bvid)) return;
  coverLookupTried.add(bvid);
  void (async () => {
    try {
      const pic = formatUrlProtocol((await getWebInterfaceView({ bvid }))?.data?.pic);
      if (!pic) return;
      usePlayList.setState(draft => {
        for (const item of draft.list) {
          if (item.bvid === bvid && !item.cover && !item.pageCover) item.cover = pic;
        }
      });
      const playing = usePlayList.getState().getPlayItem();
      if (playing?.bvid === bvid) {
        updateMediaSession({ title: playing.pageTitle || playing.title, artist: playing.ownerName, cover: pic });
      }
    } catch (error) {
      log.warn("补全封面失败", { bvid, error: String(error) });
    }
  })();
});
usePlayList.subscribe((state, prevState) => {
  if (state.playId !== prevState.playId) coverLookupTried.clear();
});

useUser.subscribe(({ user }, previous) => {
  if (isElectron || !previous.user || user?.mid === previous.user.mid) return;
  // 队列可能在登录态变化后继续存在，旧账号已选中的 Web 地址不能参与新账号的播放。
  usePlayList.setState(state => {
    state.list = state.list.map(sanitizePersistedPlaybackUrls);
  });
  if (isBilibiliMediaProxyUrl(currentSourceUrl)) {
    pauseInterruptedSource(interruptedPosition());
    currentSourceUrl = "";
    audio.removeAttribute("src");
    audio.load();
  }
});

// 切换歌曲时，更新当前播放的歌曲信息
usePlayList.subscribe(createPlayRankingTracker(recordPlayCount));
usePlayList.subscribe(async (state, prevState) => {
  if (state.playId !== prevState.playId && !isStaticDemo) {
    // 取址仍可被切歌复用；只撤掉无需与正式拉流并行的单字节请求。
    // 沙盒每次切歌重新抽取，只有这次切换对应的预取结果可以直接复用。
    const preparedTurn =
      isSandbox && prefetchedPair?.key === `${prevState.playId}->${state.playId}`
        ? prefetchedPair.sandboxTurn
        : undefined;
    prefetchedPair?.probeController.abort();
    prefetchedPair = undefined;
    let mount = mediaMount;
    const session = getUserSessionSignal();
    const isStillSelected = () => isCurrentSourceLoad(mount, session, state.playId);
    try {
      resetFailoverHistory();

      if (!state.playId) {
        const prevPlayItem = prevState.list.find(item => item.id === prevState.playId);
        if (shouldReportPlayRecord(prevPlayItem)) {
          endPlayReport();
        }
      }

      const nextPlayItem = state.playId ? state.list.find(item => item.id === state.playId) : undefined;
      if (state.duration !== nextPlayItem?.duration) {
        usePlayList.setState({ duration: nextPlayItem?.duration });
      }
      // 网络音频的预取地址属于下一首，不应受上一首是否暂停影响；本地文件保留原暂停门槛。
      // 地址已就绪（本地文件 / 已预取且未过期）：这条路是**纯同步**的，
      // 下面会立刻 setAudioSource + play()。手机锁屏后能否续播就取决于这里不出现异步空档。
      const readyUrl =
        nextPlayItem && (nextPlayItem.source !== "local" || audio.paused)
          ? nextPlayItem.source === "local"
            ? nextPlayItem.audioUrl
            : isSandbox && nextPlayItem.sandboxTurn !== preparedTurn
              ? undefined
              : getCachedPlaybackUrl(nextPlayItem)
          : undefined;

      if (audio && !audio.paused) {
        audio.pause();
      }
      if (audio && !readyUrl) {
        audio.currentTime = 0;
        // 新歌地址尚未解析完成时，不能保留旧 src；否则用户在这个间隙点播放会恢复上一首。
        // 反之地址已就绪时**不要**清空：清空 src 会中断音频会话，锁屏下再 play() 会被浏览器拒。
        setAudioSource(""); // 同时 abort 可能在跑的 MSE 挂载
      }
      mount = mediaMount;
      usePlayProgress.getState().setCurrentTime(0);
      // 切换歌曲
      if (state.playId) {
        const { signal } = mount.controller;
        const requestedPlayId = state.playId;
        const playItem = state.list.find(item => item.id === state.playId);
        if (playItem) {
          if (shouldReportPlayRecord(playItem)) {
            void beginPlayReport(playItem);
          }
        }
        if (readyUrl && playItem) {
          // 锁屏时也要把标题/封面更新到系统媒体控制中心，否则显示的还是上一首
          updateMediaSession({
            title: playItem.pageTitle || playItem.title,
            artist: playItem.ownerName,
            cover: playItem.pageCover || playItem.cover,
          });
          if (readyUrl !== playItem.audioUrl) rememberCurrentAudioUrl(readyUrl);
          resetAudioAndPlay(readyUrl);
          return;
        }

        if (playItem?.type === "mv") {
          if (playItem?.bvid && playItem?.cid) {
            const mvPlayData = await getQueuedDashUrl(playItem.bvid, playItem.cid, signal);
            if (!isStillSelected() || pauseForPlaybackHold()) return;
            if (mvPlayData?.audioUrl) {
              updateMediaSession({
                title: playItem.pageTitle || playItem.title,
                artist: playItem.ownerName,
                cover: playItem.pageCover,
              });

              usePlayList.setState(state => {
                if (state.playId !== requestedPlayId) return;
                const listItem = state.list.find(item => item.id === requestedPlayId);
                if (listItem) Object.assign(listItem, mvPlayData);
              });
              resetAudioAndPlay(mvPlayData.audioUrl);
            } else {
              log.error("无法获取音频播放链接", {
                type: "mv",
                bvid: playItem.bvid,
                cid: playItem.cid,
                title: playItem.title,
                hasVideo: Boolean(mvPlayData?.videoUrl),
                candidateCount: mvPlayData?.audioUrlCandidates?.length ?? 0,
              });
              if (!(await dropCurrentIfInvalid(playItem.id, playItem))) {
                toastError("无法获取音频播放链接");
              }
            }
          } else if (playItem?.bvid) {
            const mvData = await getMVData(playItem.bvid, playItem, signal);
            if (!isStillSelected() || pauseForPlaybackHold()) return;
            const [firstMV, ...restMV] = mvData;
            if (firstMV?.cid) {
              const mvPlayData = await getQueuedDashUrl(playItem.bvid, firstMV.cid, signal);
              if (!isStillSelected() || pauseForPlaybackHold()) return;
              if (mvPlayData?.audioUrl) {
                let applied = false;
                usePlayList.setState(state => {
                  if (state.playId !== playItem.id) return;
                  const listItemIndex = state.list.findIndex(item => item.id === state.playId);
                  if (listItemIndex < 0) return;
                  state.list.splice(
                    listItemIndex,
                    1,
                    {
                      ...firstMV,
                      // 保留占位项 id，避免解析多P后改变 playId 再触发一次订阅与媒体请求。
                      id: playItem.id,
                      ...mvPlayData,
                    },
                    ...restMV,
                  );
                  applied = true;
                });
                if (!applied) return;

                updateMediaSession({
                  title: firstMV.pageTitle || firstMV.title,
                  artist: firstMV.ownerName,
                  cover: firstMV.pageCover,
                });
                resetAudioAndPlay(mvPlayData?.audioUrl);
              } else {
                log.error("无法获取音频播放链接", {
                  type: "mv",
                  bvid: playItem.bvid,
                  cid: firstMV.cid,
                  title: firstMV.title,
                  hasVideo: Boolean(mvPlayData?.videoUrl),
                  candidateCount: mvPlayData?.audioUrlCandidates?.length ?? 0,
                });
                if (!(await dropCurrentIfInvalid(playItem.id, playItem))) {
                  toastError("无法获取音频播放链接");
                }
              }
            } else {
              log.error("无法获取音频播放链接", {
                type: "mv",
                bvid: playItem.bvid,
                title: playItem.title,
                pageCount: mvData.length,
              });
              if (!(await dropCurrentIfInvalid(playItem.id, playItem))) {
                toastError("无法获取音频播放链接");
              }
            }
          }
        }

        if (playItem?.type === "audio" && playItem?.sid) {
          const musicPlayData = await getQueuedAudioUrl(playItem.sid, signal);
          if (!isStillSelected() || pauseForPlaybackHold()) return;
          if (musicPlayData?.audioUrl) {
            resetAudioAndPlay(musicPlayData?.audioUrl);

            updateMediaSession({
              title: playItem.title,
              artist: playItem.ownerName,
              cover: playItem.pageCover,
            });

            usePlayList.setState(state => {
              if (state.playId !== requestedPlayId) return;
              const listItem = state.list.find(item => item.id === requestedPlayId);
              if (listItem) {
                listItem.audioUrl = musicPlayData?.audioUrl;
                listItem.audioUrlCandidates = musicPlayData?.audioUrlCandidates;
              }
            });
          } else {
            log.error("无法获取音频播放链接", {
              type: "audio",
              sid: playItem.sid,
              title: playItem.title,
              candidateCount: musicPlayData?.audioUrlCandidates?.length ?? 0,
            });
            if (!(await dropCurrentIfInvalid(playItem.id, playItem))) {
              toastError("无法获取音频播放链接");
            }
          }
        }
      }
    } catch (error) {
      if (isStillSelected()) {
        usePlayList.setState({ isPlaying: false });
        handlePlayError(error);
      }
    }
  }
});
