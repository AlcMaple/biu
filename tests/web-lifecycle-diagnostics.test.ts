import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { reportWebLog } = vi.hoisted(() => ({ reportWebLog: vi.fn() }));
vi.mock("@/platform/web-log-transport", () => ({ reportWebLog }));

const storageKey = "biu:lifecycle";

describe("网页后台播放诊断", () => {
  let audio: EventTarget & { paused: boolean; ended: boolean };
  let hidden: boolean;
  let removeListeners: () => void;

  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    localStorage.clear();
    hidden = false;
    vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
    audio = Object.assign(new EventTarget(), { paused: true, ended: false });
    vi.doMock("@/store/play-list", () => ({ audio }));
    const documentListeners = vi.spyOn(document, "addEventListener");
    const windowListeners = vi.spyOn(window, "addEventListener");
    removeListeners = () => {
      for (const [type, listener] of documentListeners.mock.calls) document.removeEventListener(type, listener);
      for (const [type, listener] of windowListeners.mock.calls) window.removeEventListener(type, listener);
    };
  });

  afterEach(() => {
    removeListeners();
    vi.useRealTimers();
    vi.doUnmock("@/store/play-list");
    localStorage.clear();
  });

  async function installDiagnostics() {
    const { installWebLifecycleDiagnostics } = await import("@/platform/web-lifecycle-diagnostics");
    installWebLifecycleDiagnostics();
  }

  async function startPlayingInBackground() {
    await installDiagnostics();
    audio.paused = false;
    audio.dispatchEvent(new Event("play"));
    hidden = true;
    document.dispatchEvent(new Event("visibilitychange"));
  }

  it("自然播完先发 pause 再发 ended，切歌时不误报后台暂停", async () => {
    await startPlayingInBackground();
    audio.ended = true;
    audio.paused = true;
    audio.dispatchEvent(new Event("pause"));
    audio.dispatchEvent(new Event("ended"));
    expect(reportWebLog).not.toHaveBeenCalled();

    audio.ended = false;
    audio.paused = false;
    audio.dispatchEvent(new Event("play"));
    expect(JSON.parse(localStorage.getItem(storageKey)!)).toMatchObject({ playing: true, lastEvent: "audio:play" });
  });

  it("未到歌尾时后台音频从播放转为暂停，仍记录一次", async () => {
    await startPlayingInBackground();
    await vi.advanceTimersByTimeAsync(1200);
    audio.paused = true;
    audio.dispatchEvent(new Event("pause"));
    audio.dispatchEvent(new Event("pause"));
    expect(reportWebLog).toHaveBeenCalledExactlyOnceWith("info", [
      "后台中音频被暂停",
      expect.objectContaining({ hiddenForMs: 1200 }),
    ]);
  });

  it.each([
    { playing: false, lastEvent: "hidden", hidden: true, report: false },
    { playing: true, lastEvent: "freeze", hidden: false, report: false },
    { playing: true, lastEvent: "pagehide", hidden: true, report: false },
    { playing: true, lastEvent: "freeze", hidden: true, report: true },
  ])("按实际播放和后台状态判断上次会话 $lastEvent / $playing / $hidden", async previous => {
    const lastAt = Date.now() - 1000;
    localStorage.setItem(
      storageKey,
      JSON.stringify({
        lastAt,
        lastEvent: previous.lastEvent,
        playing: previous.playing,
        hiddenAt: previous.hidden ? lastAt - 2000 : undefined,
        trail: [],
      }),
    );
    await installDiagnostics();
    if (previous.report) {
      expect(reportWebLog).toHaveBeenCalledExactlyOnceWith("warn", [
        "上次会话在后台中断（疑似被系统杀掉或冻结）",
        expect.objectContaining({ hiddenForMs: 2000, wasPlaying: true }),
      ]);
    } else {
      expect(reportWebLog).not.toHaveBeenCalled();
    }
  });
});
