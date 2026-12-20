import { audio } from "@/store/play-list";

import { reportWebLog } from "./web-log-transport";

// 进程被系统杀掉时无法发日志，所以下次冷启动才补报最后仍在后台播放的会话轨迹。

const STORAGE_KEY = "biu:lifecycle";
const HEARTBEAT_MS = 15_000;
const MAX_TRAIL = 24;

interface Snapshot {
  hiddenAt?: number;
  lastAt: number;
  lastEvent: string;
  playing: boolean;
  trail: string[];
}

let installed = false;
let snapshot: Snapshot = { lastAt: Date.now(), lastEvent: "start", playing: false, trail: [] };

const readPrevious = (): Snapshot | undefined => {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as Snapshot) : undefined;
  } catch {
    return undefined;
  }
};

const persist = () => {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot));
  } catch {
    // 隐私模式 / 存储满：诊断丢了就丢了
  }
};

const record = (event: string) => {
  const now = Date.now();
  const playing = !audio.paused && !audio.ended;
  if (event === "hidden") snapshot.hiddenAt = now;
  if (event === "visible") snapshot.hiddenAt = undefined;
  snapshot = {
    ...snapshot,
    lastAt: now,
    lastEvent: event,
    playing,
    trail: [...snapshot.trail, `${new Date(now).toISOString().slice(11, 19)} ${event}${playing ? "*" : ""}`].slice(
      -MAX_TRAIL,
    ),
  };
  persist();
};

const reportPreviousSession = (previous: Snapshot | undefined) => {
  if (!previous?.playing || previous.hiddenAt === undefined || previous.lastEvent === "pagehide") return;
  reportWebLog("warn", [
    "上次会话在后台中断（疑似被系统杀掉或冻结）",
    {
      hiddenForMs: previous.lastAt - previous.hiddenAt,
      lastEvent: previous.lastEvent,
      sinceLastEventMs: Date.now() - previous.lastAt,
      trail: previous.trail.join(" | "),
      wasPlaying: previous.playing,
    },
  ]);
};

export function installWebLifecycleDiagnostics() {
  if (installed || typeof window === "undefined") return;
  installed = true;

  reportPreviousSession(readPrevious());
  snapshot = { lastAt: Date.now(), lastEvent: "start", playing: false, trail: [] };
  persist();

  document.addEventListener("visibilitychange", () => record(document.hidden ? "hidden" : "visible"));
  window.addEventListener("pagehide", () => record("pagehide"));
  window.addEventListener("pageshow", () => record("pageshow"));
  document.addEventListener("freeze", () => record("freeze"));
  document.addEventListener("resume", () => record("resume"));

  for (const type of ["play", "ended", "error", "stalled"] as const) {
    audio.addEventListener(type, () => record(`audio:${type}`));
  }
  audio.addEventListener("pause", () => {
    const { playing: wasPlaying, hiddenAt } = snapshot;
    record("audio:pause");
    // 自然播完时浏览器会先发 pause，再发 ended；播放头已到结尾时无需报暂停。
    if (document.hidden && hiddenAt !== undefined && wasPlaying && audio.paused && !audio.ended) {
      reportWebLog("info", [
        "后台中音频被暂停",
        { hiddenForMs: Date.now() - hiddenAt, trail: snapshot.trail.join(" | ") },
      ]);
    }
  });

  // 心跳：给「进程消失」估一个时间下界。后台里定时器会被降频，只在可见或播放时写
  setInterval(() => {
    if (document.hidden && audio.paused) return;
    snapshot = { ...snapshot, lastAt: Date.now(), playing: !audio.paused && !audio.ended };
    persist();
  }, HEARTBEAT_MS);
}
