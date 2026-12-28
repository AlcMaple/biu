import type { Pair } from "@/platform/mac-helper-store";

import { AFP_SAMPLE_RATE, encodeWav, generateAudioFP, PcmRecorder, resample } from "@/common/utils/audio-match";
import platform, { isElectron, log } from "@/platform";
import { HelperSession, helperMessage } from "@/platform/mac-helper";
import { audio } from "@/store/play-list";

import type { CaptureSession } from "./capture-session";

export type Source = "mic" | "system";

export function getSources() {
  const secure = isElectron || window.isSecureContext;
  const supported = typeof window.AudioContext === "function" || "webkitAudioContext" in window;
  const mic = secure && supported && typeof navigator.mediaDevices?.getUserMedia === "function";
  const system = secure && supported && typeof navigator.mediaDevices?.getDisplayMedia === "function";
  const reason = !secure
    ? "请使用 HTTPS 打开 Biu 后重试。"
    : "当前浏览器没有可用的采音方式，请换用支持录音或共享音频的浏览器。";
  return { mic, system, reason };
}

export interface MatchCandidate {
  key: string;
  neteaseId?: number;
  title: string;
  artist: string;
  album?: string;
  cover?: string;
  source: "netease" | "shazam";
}

const toCandidates = (resp: NeteaseAudioMatchResponse): MatchCandidate[] => {
  const seen = new Set<number>();
  const list: MatchCandidate[] = [];
  for (const item of resp.data?.result ?? []) {
    const song = item.song;
    if (!song?.id || seen.has(song.id)) continue;
    seen.add(song.id);
    list.push({
      key: `netease-${song.id}`,
      neteaseId: song.id,
      title: song.name,
      artist: (song.artists ?? [])
        .map(a => a.name)
        .filter(Boolean)
        .join(" / "),
      album: song.album?.name,
      cover: song.album?.picUrl?.replace(/^http:/, "https:"),
      source: "netease",
    });
  }
  const isAccompaniment = (c: MatchCandidate) => /伴奏|instrumental|karaoke|off vocal/i.test(c.title);
  return [...list.filter(c => !isAccompaniment(c)), ...list.filter(isAccompaniment)];
};

const NO_AUDIO = "未收到音频。请选择整个屏幕并勾选共享音频，或共享正在播放的标签页。";
const SERVICE_ERROR = "识曲服务暂时不可用，请稍后再试。";
const TIMEOUT = "匹配超时，请稍后再试。";
// PCM 满幅为 1，低于 -60 dBFS 视作静音，避免把低音量标签页当作无声。
const SILENCE = 0.001;

// 网易云按 3 秒的倍数匹配，末段只取最近 12 秒。
const plan = new Map([
  [3, 3],
  [6, 6],
  [9, 9],
  [12, 12],
  [15, 12],
]);
const duration = 15;

export function quietMessage(source: Source) {
  if (source === "mic") return "麦克风没有收到声音，请靠近音源或调大音量。";
  return isElectron ? "没有收到系统声音，请检查播放状态和输出设备。" : "没有收到声音，请检查播放状态和共享音频选项。";
}

function mediaError(source: Source, name: string) {
  const mic = source === "mic";
  if (name === "NotAllowedError" || name === "SecurityError" || name === "AbortError") {
    if (mic)
      return isElectron ? "未获得麦克风权限，请检查系统的麦克风设置。" : "未获得麦克风权限，请检查网站和系统权限。";
    return isElectron ? "未获得系统声音权限，请检查屏幕与系统录音设置。" : "未完成音频共享，请重新选择或检查网站权限。";
  }
  if (name === "NotFoundError")
    return mic ? "未检测到麦克风，请连接或启用输入设备。" : "没有可共享的来源，请检查可用的标签页或窗口。";
  if (name === "NotReadableError")
    return mic ? "麦克风被占用或暂时不可用，请关闭占用它的应用。" : "音频源被占用或暂时不可用，请检查系统权限后重试。";
  if (name === "InvalidStateError") return "请回到当前页面，重新点击识别。";
  return mic ? "麦克风启动失败，请检查设备后重试。" : "系统音频启动失败，请换一个来源或浏览器重试。";
}

function serviceError(status?: number) {
  if (Math.abs(status ?? 0) === 429) return "识曲请求过于频繁，请稍后再试。";
  return status === 504 ? TIMEOUT : SERVICE_ERROR;
}

interface Events {
  listening: (elapsed: number, level: number, silent: boolean) => void;
  matching: () => void;
  success: (list: MatchCandidate[]) => void;
  error: (message: string, settings: boolean) => void;
}

// 每轮独立持有录音器与回调，避免晚到的授权或匹配清理下一轮。
export class Recognition {
  private recorder?: PcmRecorder;
  private helper?: HelperSession;
  private stream?: MediaStream;
  private timer?: ReturnType<typeof setInterval>;
  private deadline?: ReturnType<typeof setTimeout>;
  private closed = false;
  private pending = 0;
  private tentative: MatchCandidate[] = [];

  constructor(
    private source: Source,
    private events: Events,
    private session?: CaptureSession,
    private pair?: Pair,
  ) {}

  private interrupted = () => {
    this.fail(this.source === "mic" ? "麦克风已断开，请重新连接。" : "音轨已中断，请重新开始识别。");
  };

  private release() {
    clearInterval(this.timer);
    clearTimeout(this.deadline);
    this.helper?.close();
    this.helper = undefined;
    this.recorder?.stop();
    this.recorder = undefined;
    this.stream?.getTracks().forEach(track => {
      track.removeEventListener("ended", this.interrupted);
      track.stop();
    });
    this.stream = undefined;
  }

  close() {
    this.closed = true;
    this.release();
  }

  private fail(message: string, settings = false, keepSession = false) {
    if (this.closed) return;
    this.close();
    if (keepSession) this.session?.idle();
    else this.session?.close();
    this.events.error(message, settings);
  }

  private succeed(list: MatchCandidate[]) {
    if (this.closed) return;
    this.close();
    this.session?.idle();
    this.events.success(list);
  }

  private async startHelper(pair: Pair) {
    let listening = false;
    try {
      this.helper = new HelperSession(pair);
      await this.helper.start(event => {
        if (this.closed) return;
        switch (event.kind) {
          case "listening":
            if (!listening && !audio.paused) audio.pause();
            listening = true;
            this.events.listening(event.elapsed, event.level, event.silent);
            break;
          case "fingerprint": {
            const seconds = plan.get(event.elapsed);
            if (!seconds) return;
            this.pending++;
            void this.match(event.audioFP, seconds).finally(this.settled);
            break;
          }
          case "matching":
            this.events.matching();
            this.deadline = setTimeout(() => this.finish(true), 6000);
            break;
          case "done":
            this.helper = undefined;
            if (!this.pending) this.finish(false);
            break;
        }
      });
    } catch (err) {
      this.fail(helperMessage(err));
    }
  }

  async start() {
    if (!isElectron && this.source === "system" && this.pair) return this.startHelper(this.pair);
    // iOS 需要在点击栈里创建和唤醒 AudioContext；显示选择器前也不能 await。
    try {
      this.recorder = new PcmRecorder();
    } catch {
      return this.fail("当前浏览器无法启动音频采集，请更新浏览器后重试。");
    }
    this.deadline = setTimeout(() => this.fail("等待授权超时，请重新开始识别。"), 60000);
    try {
      let stream: MediaStream;
      if (this.source === "mic") {
        if (isElectron && !(await platform.requestMicPermission()))
          return this.fail(mediaError("mic", "NotAllowedError"));
        if (this.closed) return;
        stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
          video: false,
        });
      } else {
        const existing = this.session?.borrow();
        if (existing) stream = existing;
        else {
          const options = {
            video: { displaySurface: "monitor" },
            audio: true,
            selfBrowserSurface: "include",
            systemAudio: "include",
            audioSelection: "preferred",
          } as const;
          stream = await navigator.mediaDevices.getDisplayMedia(isElectron ? { video: true, audio: true } : options);
          if (!this.closed && this.session) this.session.attach(stream);
        }
      }
      if (this.closed) {
        stream.getTracks().forEach(t => t.stop());
        return;
      }
      if (!this.session) this.stream = stream;
      const [track] = stream.getAudioTracks();
      if (!track)
        return this.fail(
          this.source === "mic"
            ? "未检测到麦克风，请连接输入设备。"
            : isElectron
              ? "未获取到系统音轨，请检查录音权限或改用麦克风。"
              : NO_AUDIO,
        );
      const surface = stream.getVideoTracks()[0]?.getSettings?.().displaySurface;

      for (const t of stream.getTracks()) {
        if (t.kind === "video") {
          if (isElectron) {
            t.stop();
            continue;
          }
          t.enabled = false;
        }
        if (t.readyState === "ended") return this.interrupted();
        if (!this.session) t.addEventListener("ended", this.interrupted);
      }
      clearTimeout(this.deadline);
      this.deadline = setTimeout(() => this.fail("音频采集启动超时，请重试。"), 10000);
      await this.recorder.start(stream);
      if (this.closed) return;
      clearTimeout(this.deadline);
      // 标签页音轨已隔离（包括 Biu 自己）；整屏、窗口和桌面回采可能混入本机播放。
      if (this.source === "mic" || isElectron || surface === "window" || surface === "monitor") {
        if (!audio.paused) audio.pause();
      }
      this.events.listening(0, 0, false);
      const started = performance.now();
      let previous = 0;
      this.timer = setInterval(() => {
        const elapsed = Math.round((performance.now() - started) / 1000);
        if (elapsed <= previous || elapsed >= duration) return;
        previous = elapsed;
        this.tick(elapsed);
      }, 1000);
      this.deadline = setTimeout(() => this.tick(duration), duration * 1000);
    } catch (err) {
      const name = err && typeof err === "object" && "name" in err ? String(err.name) : "";
      this.fail(
        mediaError(this.source, name),
        isElectron && this.source === "system" && platform.getPlatform() === "macos" && name === "NotAllowedError",
      );
    }
  }

  private tick(elapsed: number) {
    const rec = this.recorder;
    if (!rec || this.closed) return;
    const silent = rec.maxPeak < SILENCE;
    const seconds = plan.get(elapsed);
    const last = elapsed === duration;
    if (!last) this.events.listening(elapsed, rec.peak, silent);
    if (!seconds) return;
    if (silent) {
      if (last) this.fail(quietMessage(this.source), false, true);
      return;
    }
    const pcm = rec.tail(seconds);
    const rate = rec.sampleRate;
    if (last) {
      this.release();
      this.events.matching();
      this.deadline = setTimeout(() => this.finish(true), 6000);
    }
    this.pending++;
    void this.match({ pcm, rate }, seconds).finally(this.settled);
    if (isElectron && elapsed === 12) {
      this.pending++;
      void this.fallback(pcm, rate).finally(this.settled);
    }
  }

  private settled = () => {
    this.pending--;
    if (!this.closed && !this.recorder && !this.helper && !this.pending) this.finish(false);
  };

  private finish(timeout: boolean) {
    if (this.tentative.length) this.succeed(this.tentative);
    else this.fail(timeout ? TIMEOUT : "曲库未匹配到歌曲，请换一段音乐重试。", false, !timeout);
  }

  private async match(input: string | { pcm: Float32Array; rate: number }, seconds: number) {
    try {
      let audioFP: string;
      if (typeof input === "string") audioFP = input;
      else {
        const resampled = await resample(input.pcm, input.rate, AFP_SAMPLE_RATE);
        if (this.closed) return;
        audioFP = await generateAudioFP(resampled);
      }
      if (this.closed) return;
      const resp = await platform.neteaseAudioMatch({ duration: seconds, audioFP });
      if (this.closed) return;
      if (resp.code !== undefined && resp.code !== 200 && resp.code !== 0) return this.fail(serviceError(resp.code));
      const list = toCandidates(resp);
      if (!list.length) return;
      // 三秒片段容易误识别，优先展示与长片段交叉命中的歌曲。
      if (seconds === 3) {
        this.tentative = list;
        return;
      }
      const agreed = list.find(c => this.tentative.some(p => p.key === c.key));
      this.succeed(agreed ? [agreed, ...list.filter(c => c !== agreed)] : list);
    } catch (err) {
      if (this.closed) return;
      const error = err as { response?: { status?: number }; code?: string };
      const status = error?.response?.status;
      log.warn("[shazam-modal] match failed", status ?? error?.code ?? "unknown");
      this.fail(error?.code === "ECONNABORTED" ? TIMEOUT : serviceError(status));
    }
  }

  private async fallback(pcm: Float32Array, rate: number) {
    try {
      const pcm16k = await resample(pcm, rate, 16000);
      if (this.closed) return;
      const raw = await platform.recognizeSong(encodeWav(pcm16k, 16000));
      const track = raw?.track as
        | { key?: string; title?: string; subtitle?: string; images?: { coverart?: string } }
        | undefined;
      if (track?.title)
        this.succeed([
          {
            key: `shazam-${track.key ?? track.title}`,
            title: track.title,
            artist: track.subtitle ?? "",
            cover: track.images?.coverart,
            source: "shazam",
          },
        ]);
    } catch {
      if (!this.closed) log.warn("[shazam-modal] desktop fallback failed");
    }
  }
}
