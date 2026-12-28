import { act, type PropsWithChildren, useState } from "react";
import { createRoot, type Root } from "react-dom/client";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  desktop: false,
  pause: vi.fn(),
  getDisplayMedia: vi.fn(),
  getUserMedia: vi.fn(),
  neteaseAudioMatch: vi.fn(),
  requestMicPermission: vi.fn(),
  recognizeSong: vi.fn(),
  getNeteaseLyrics: vi.fn(),
  searchLrclibLyrics: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
  level: 0.2,
  generate: vi.fn(),
  navigate: vi.fn(),
  router: vi.fn(),
  add: vi.fn(),
}));

vi.mock("@/platform", () => ({
  default: api,
  get isElectron() {
    return api.desktop;
  },
  log: { warn: vi.fn() },
}));
vi.mock("@/store/play-list", () => ({
  audio: { paused: false, pause: api.pause },
  usePlayList: vi.fn((selector: (s: unknown) => unknown) => selector({ isPlaying: true, togglePlay: api.pause })),
}));
vi.mock("@/store/search-history", () => ({ useSearchHistory: { getState: () => ({ add: api.add }) } }));
vi.mock("react-router", () => ({ useNavigate: api.router }));
vi.mock("@/common/utils/audio-match", async importOriginal => ({
  ...(await importOriginal<typeof import("@/common/utils/audio-match")>()),
  PcmRecorder: class {
    start = api.start;
    stop = api.stop;
    sampleRate = 8000;
    get peak() {
      return api.level;
    }
    get maxPeak() {
      return api.level;
    }
    tail(seconds: number) {
      return new Float32Array(seconds * 8000);
    }
  },
  resample: async (pcm: Float32Array) => pcm,
  generateAudioFP: api.generate,
  loadAfp: vi.fn(),
}));
vi.mock("framer-motion", () => ({ motion: { div: () => null } }));
vi.mock("@/components/icon-button", () => ({
  default: ({ onPress }: { onPress: () => void }) => (
    <button type="button" onClick={onPress}>
      打开
    </button>
  ),
}));
vi.mock("@heroui/react", () => {
  const Box = ({ children }: PropsWithChildren) => <div>{children}</div>;
  return {
    useDisclosure: () => {
      const [isOpen, set] = useState(false);
      return { isOpen, onOpen: () => set(true), onClose: () => set(false) };
    },
    Modal: ({ children, isOpen, onClose }: PropsWithChildren<{ isOpen: boolean; onClose: () => void }>) =>
      isOpen ? (
        <>
          <button type="button" onClick={onClose}>
            关闭
          </button>
          {children}
        </>
      ) : null,
    ModalHeader: Box,
    ModalBody: Box,
    ModalContent: Box,
    ScrollShadow: Box,
    Spinner: () => null,
    Button: ({ onPress, children }: PropsWithChildren<{ onPress: () => void }>) => (
      <button type="button" onClick={onPress}>
        {children}
      </button>
    ),
  };
});

import ShazamModal from "@/components/shazam-modal";

function stream(surface = "browser", hasAudio = true) {
  const track = (kind: string) =>
    Object.assign(new EventTarget(), {
      kind,
      enabled: true,
      readyState: "live",
      stop: vi.fn(),
      getSettings: () => ({ displaySurface: surface }),
    });
  const sound = track("audio"),
    video = track("video");
  const getAudioTracks = () => (hasAudio ? [sound] : []);
  const getVideoTracks = () => (surface === "mic" ? [] : [video]);
  return { sound, video, getAudioTracks, getVideoTracks, getTracks: () => [...getAudioTracks(), ...getVideoTracks()] };
}
const hit = (name = "新歌曲") => ({
  code: 200,
  data: { result: [{ song: { name, id: 1, artists: [{ name: "歌手" }] } }] },
});
let host: HTMLDivElement;
let root: Root;
let shared: ReturnType<typeof stream>;
const button = (name: string) => Array.from(host.querySelectorAll("button")).find(b => b.textContent === name);
const press = (name: string) =>
  act(async () => {
    const b = button(name);
    if (!b) throw Error("缺少按钮 " + name + "：" + host.textContent);
    b.click();
  });
const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
const open = async () => {
  await act(async () => root.render(<ShazamModal />));
  await press("打开");
};
const share = async () => {
  await open();
  await press("系统音频");
};
const released = (s: ReturnType<typeof stream>) => s.getTracks().forEach(t => expect(t.stop).toHaveBeenCalled());

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("AudioContext", class {});
  vi.stubGlobal("navigator", {
    mediaDevices: { getUserMedia: api.getUserMedia, getDisplayMedia: api.getDisplayMedia },
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  shared = stream();
  api.router.mockReturnValue(api.navigate);
  api.level = 0.2;
  api.desktop = false;
  api.generate.mockResolvedValue("abc=");
  api.getDisplayMedia.mockResolvedValue(shared);
  api.getUserMedia.mockResolvedValue(stream("mic"));
  api.neteaseAudioMatch.mockResolvedValue({ code: 200, data: { result: [] } });
  api.getNeteaseLyrics.mockResolvedValue({ lrc: { lyric: "[00:00]本轮歌词" } });
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("无麦克风直接选系统音频，成功后复用共享，歌词和搜索可用", async () => {
  api.neteaseAudioMatch.mockResolvedValue(hit());
  await share();
  expect(api.getDisplayMedia).toHaveBeenCalledWith(
    expect.objectContaining({ audio: true, video: { displaySurface: "monitor" }, audioSelection: "preferred" }),
  );
  expect(shared.video.enabled).toBe(false);
  await advance(6000);
  expect(shared.sound.stop).not.toHaveBeenCalled();
  expect(host).toHaveTextContent("本轮歌词");
  api.getDisplayMedia.mockResolvedValue(stream());
  await press("再次识别");
  expect(api.getDisplayMedia).toHaveBeenCalledTimes(1);
  expect(api.getUserMedia).not.toHaveBeenCalled();
  expect(api.requestMicPermission).not.toHaveBeenCalled();
  expect(api.pause).not.toHaveBeenCalled();
  await advance(6000);
  await press("在 Biu 中搜索");
  expect(api.add).toHaveBeenCalledWith("新歌曲 歌手");
  expect(api.navigate).toHaveBeenCalledWith("/search");
});

it("没有音轨不录音不匹配，重试仍共享，能主动切换来源", async () => {
  const videoOnly = stream("browser", false);
  api.getDisplayMedia.mockResolvedValueOnce(videoOnly);
  await share();
  await advance(16000);
  released(videoOnly);
  expect(host).toHaveTextContent("勾选共享音频");
  expect(api.start).not.toHaveBeenCalled();
  expect(api.neteaseAudioMatch).not.toHaveBeenCalled();
  expect(api.getUserMedia).not.toHaveBeenCalled();
  expect(api.pause).not.toHaveBeenCalled();
  await press("重试");
  await press("停止识别");
  expect(shared.sound.stop).not.toHaveBeenCalled();
  await press("麦克风");
  released(shared);
  expect(api.getUserMedia).toHaveBeenCalledTimes(1);
  expect(api.pause).toHaveBeenCalledTimes(1);
});

it("等待授权时不计时，关窗重开后晚到的流只关闭自己", async () => {
  const late = Promise.withResolvers<ReturnType<typeof stream>>();
  api.getDisplayMedia.mockReturnValueOnce(late.promise);
  await share();
  await advance(7000);
  expect(host).toHaveTextContent("等待选择");
  expect(host).not.toHaveTextContent("聆听");
  await press("关闭");
  expect(api.stop).toHaveBeenCalledTimes(1);
  await press("打开");
  await press("系统音频");
  const old = stream();
  await act(async () => late.resolve(old));
  released(old);
  expect(shared.sound.stop).not.toHaveBeenCalled();
  expect(api.start).toHaveBeenCalledTimes(1);
  await act(async () => root.render(null));
  released(shared);
  expect(vi.getTimerCount()).toBe(0);
});

it("第 15 秒仅停止录音器，末段等待有上限，迟到响应失效", async () => {
  const late = Promise.withResolvers<NeteaseAudioMatchResponse>();
  api.neteaseAudioMatch.mockImplementation(() =>
    api.neteaseAudioMatch.mock.calls.length === 5 ? late.promise : Promise.resolve({ code: 200 }),
  );
  await share();
  await advance(14999);
  expect(shared.sound.stop).not.toHaveBeenCalled();
  await advance(1);
  expect(api.neteaseAudioMatch.mock.calls.map(([p]) => p.duration)).toEqual([3, 6, 9, 12, 12]);
  expect(shared.sound.stop).not.toHaveBeenCalled();
  expect(api.stop).toHaveBeenCalledTimes(1);
  expect(host).toHaveTextContent("采集已结束");
  await advance(6000);
  expect(host).toHaveTextContent("匹配超时");
  await act(async () => late.resolve(hit("过期结果")));
  expect(host).not.toHaveTextContent("过期结果");
  expect(vi.getTimerCount()).toBe(0);
});

it("最后一段仍可以命中，旧歌词和旧识别都不会覆盖新一轮", async () => {
  const late = Promise.withResolvers<NeteaseAudioMatchResponse>();
  const lyrics = Promise.withResolvers<{ lrc: { lyric: string } }>();
  api.neteaseAudioMatch.mockReturnValueOnce(late.promise).mockResolvedValueOnce(hit("前一首"));
  api.getNeteaseLyrics.mockReturnValueOnce(lyrics.promise);
  await share();
  await advance(6000);
  await press("再次识别");
  await advance(12000);
  api.neteaseAudioMatch.mockResolvedValue(hit());
  await advance(3000);
  await act(async () => {
    late.resolve(hit("旧歌曲"));
    lyrics.resolve({ lrc: { lyric: "旧歌词" } });
  });
  expect(host).toHaveTextContent("新歌曲");
  expect(host).toHaveTextContent("本轮歌词");
  expect(host).not.toHaveTextContent(/旧歌曲|旧歌词/);
});

it.each(["monitor", "window"])("共享 %s 仅在音频采集就绪后暂停本页避免混音", async surface => {
  const ready = Promise.withResolvers<void>();
  api.start.mockReturnValue(ready.promise);
  api.getDisplayMedia.mockResolvedValue(stream(surface));
  await share();
  expect(api.pause).not.toHaveBeenCalled();
  await act(async () => ready.resolve());
  expect(api.pause).toHaveBeenCalledTimes(1);
});

it.each(["sound", "video"] as const)("浏览器停止共享 %s 时立刻终止并丢弃待生成的指纹", async key => {
  const fp = Promise.withResolvers<string>();
  api.generate.mockReturnValue(fp.promise);
  await share();
  await advance(3000);
  await act(async () => {
    shared[key].dispatchEvent(new Event("ended"));
    fp.resolve("abc=");
  });
  released(shared);
  expect(host).toHaveTextContent("音轨已中断");
  expect(api.neteaseAudioMatch).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it("启动失败或中途关闭均释放轨道，不改变播放", async () => {
  api.start.mockRejectedValueOnce(new DOMException("busy", "NotReadableError"));
  await share();
  released(shared);
  expect(api.pause).not.toHaveBeenCalled();
  const ready = Promise.withResolvers<void>();
  api.start.mockReturnValue(ready.promise);
  const second = stream("monitor");
  api.getDisplayMedia.mockResolvedValue(second);
  await press("重试");
  await press("关闭");
  released(second);
  await act(async () => ready.resolve());
  expect(api.pause).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([429, 502, 503])("匹配 HTTP %i 后不再自动请求", async status => {
  api.neteaseAudioMatch.mockRejectedValue({ response: { status } });
  await share();
  await advance(20000);
  expect(api.neteaseAudioMatch).toHaveBeenCalledTimes(1);
  released(shared);
  expect(host).toHaveTextContent(status === 429 ? "过于频繁" : "暂时不可用");
});

it("持续静音不发请求，正常未命中与静音提示不同", async () => {
  api.level = 0;
  await share();
  await advance(15000);
  expect(host).toHaveTextContent("共享音频选项");
  expect(host).not.toHaveTextContent("靠近");
  expect(api.neteaseAudioMatch).not.toHaveBeenCalled();
  api.level = 0.2;
  await press("重试");
  await advance(15000);
  expect(host).toHaveTextContent("曲库未匹配");
});

it("取消共享不暂停、不切麦克风，切换来源后可重新选择", async () => {
  api.getDisplayMedia.mockRejectedValue(new DOMException("", "NotAllowedError"));
  await share();
  expect(host).toHaveTextContent("未完成音频共享");
  expect(api.pause).not.toHaveBeenCalled();
  expect(api.getUserMedia).not.toHaveBeenCalled();
  await press("切换来源");
  expect(button("麦克风")).toBeTruthy();
});

it.each([
  ["NotFoundError", "未检测到"],
  ["NotAllowedError", "未获得"],
  ["NotReadableError", "占用"],
])("麦克风 %s 可手动转向系统音频", async (name, message) => {
  api.getUserMedia.mockRejectedValue(new DOMException("", name));
  await open();
  await press("麦克风");
  expect(host).toHaveTextContent(message);
  expect(host).not.toHaveTextContent(/iPhone|Electron/);
  expect(api.pause).not.toHaveBeenCalled();
  expect(api.getDisplayMedia).not.toHaveBeenCalled();
  await press("改用系统音频");
  expect(api.getDisplayMedia).toHaveBeenCalledOnce();
});

it("仅按接口和安全上下文展示入口", async () => {
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: api.getUserMedia } });
  await open();
  expect(button("麦克风")).toBeTruthy();
  expect(button("系统音频")).toBeFalsy();
  await press("关闭");
  vi.stubGlobal("navigator", { mediaDevices: { getDisplayMedia: api.getDisplayMedia } });
  await press("打开");
  expect(button("麦克风")).toBeFalsy();
  expect(button("系统音频")).toBeTruthy();
  await press("关闭");
  vi.stubGlobal("isSecureContext", false);
  await press("打开");
  expect(host).toHaveTextContent("HTTPS");
  expect(button("系统音频")).toBeFalsy();
});

it("桌面回采仍停视频轨，12 秒后可命中 Shazam，麦克风先申请原生权限", async () => {
  api.desktop = true;
  api.recognizeSong.mockResolvedValue({ track: { title: "桌面兜底" } });
  await open();
  await press("系统声音");
  expect(shared.video.stop).toHaveBeenCalled();
  await advance(12000);
  expect(host).toHaveTextContent("桌面兜底");
  released(shared);
  await press("切换来源");
  api.requestMicPermission.mockResolvedValue(true);
  await press("麦克风");
  expect(api.requestMicPermission).toHaveBeenCalledOnce();
  expect(api.getUserMedia).toHaveBeenCalledOnce();
});

it("等待授权超时会释放 AudioContext，后来返回的音轨也会关闭", async () => {
  const late = Promise.withResolvers<ReturnType<typeof stream>>();
  api.getDisplayMedia.mockReturnValue(late.promise);
  await share();
  await advance(60000);
  expect(api.stop).toHaveBeenCalledOnce();
  expect(host).toHaveTextContent("等待授权超时");
  await act(async () => late.resolve(shared));
  released(shared);
  expect(api.start).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it("启动超时和离开页面清理资源，回到来源选择", async () => {
  const ready = Promise.withResolvers<void>();
  api.start.mockReturnValueOnce(ready.promise);
  await share();
  await advance(10000);
  released(shared);
  expect(host).toHaveTextContent("采集启动超时");
  const next = stream();
  api.getDisplayMedia.mockResolvedValue(next);
  await press("重试");
  await act(async () => {
    window.dispatchEvent(new Event("pagehide"));
    ready.resolve();
  });
  released(next);
  expect(button("系统音频")).toBeTruthy();
  expect(vi.getTimerCount()).toBe(0);
});

it("匹配成功后歌词限流不继续请求下一家", async () => {
  api.neteaseAudioMatch.mockResolvedValue(hit());
  api.getNeteaseLyrics.mockRejectedValue({ response: { status: 429 } });
  await share();
  await advance(6000);
  expect(host).toHaveTextContent("新歌曲");
  expect(api.searchLrclibLyrics).not.toHaveBeenCalled();
});

it("HTTP 200 内的业务限流也会停止后续片段", async () => {
  api.neteaseAudioMatch.mockResolvedValue({ code: -429 });
  await share();
  await advance(15000);
  expect(host).toHaveTextContent("过于频繁");
  expect(api.neteaseAudioMatch).toHaveBeenCalledOnce();
  released(shared);
});

it("整屏共享空闲60秒释放，保留结果并允许重新授权", async () => {
  shared = stream("monitor");
  api.getDisplayMedia.mockResolvedValue(shared);
  api.neteaseAudioMatch.mockResolvedValue(hit());
  await share();
  await advance(6000);
  expect(api.stop).toHaveBeenCalledOnce();
  await advance(59999);
  expect(shared.sound.stop).not.toHaveBeenCalled();
  expect(api.generate).toHaveBeenCalledTimes(2);
  await advance(1);
  released(shared);
  expect(host).toHaveTextContent("新歌曲");
  api.getDisplayMedia.mockResolvedValue(stream());
  await press("重新共享识别");
  expect(api.getDisplayMedia).toHaveBeenCalledTimes(2);
});

it.each(["浏览器", "弹窗"])("%s 停止空闲共享后保留歌词", async origin => {
  api.neteaseAudioMatch.mockResolvedValue(hit());
  await share();
  await advance(6000);
  if (origin === "浏览器")
    await act(async () => {
      shared.sound.dispatchEvent(new Event("ended"));
    });
  else await press("停止共享");
  released(shared);
  expect(host).toHaveTextContent("本轮歌词");
  expect(button("重新共享识别")).toBeTruthy();
  expect(vi.getTimerCount()).toBe(0);
});
