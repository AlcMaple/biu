import React, { act, Profiler } from "react";
import { createRoot } from "react-dom/client";

import { beforeEach, afterEach, it, expect, vi } from "vitest";

import Listeners from "../src/layout/navbar/listeners";
import { observeListeners } from "../src/platform/web-listeners";

vi.mock("@/store/play-list", () => ({ audio: new Audio() }));
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const actions: string[] = [];
const send = vi.fn(async (_url: string, init: RequestInit) => {
  actions.push(new Headers(init.headers).get("x-biu-listener")!);
  return Response.json({ count: 9 });
});
let hidden = false;
beforeEach(() => {
  vi.useFakeTimers();
  hidden = false;
  actions.length = 0;
  vi.stubGlobal("fetch", send);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(private callback: (entries: { isIntersecting: boolean }[]) => void) {}
      observe() {
        this.callback([{ isIntersecting: true }]);
      }
      disconnect() {}
    },
  );
  vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  send.mockClear();
});
function fixture() {
  const audio = new Audio();
  const show = vi.fn();
  const dispose = observeListeners(audio, document.body, show);
  const emit = (type: string) => audio.dispatchEvent(new Event(type));
  const advance = () => {
    audio.currentTime += 0.25;
    emit("timeupdate");
  };
  return { audio, show, dispose, emit, advance };
}
it("只读、拖动、后台播放、切歌、暂停和隐藏", async () => {
  const { audio, emit, advance, dispose } = fixture();
  advance();
  await tick(60500);
  expect(actions).toEqual(["read", "read"]);
  hidden = true;
  document.dispatchEvent(new Event("visibilitychange"));
  await tick(61000);
  await audio.play();
  emit("seeking");
  audio.currentTime = 70;
  emit("timeupdate");
  emit("seeked");
  await tick(2000);
  expect(actions).toHaveLength(2);
  advance();
  await tick(1200);
  for (let i = 0; i < 120; i++) {
    await tick(250);
    advance();
  }
  emit("pause");
  emit("emptied");
  advance();
  await tick(2000);
  audio.pause();
  emit("pause");
  emit("ended");
  await tick(120000);
  expect(actions).toEqual(["read", "read", "play", "play", "stop"]);
  dispose();
  expect(vi.getTimerCount()).toBe(0);
});
it.each([429, 503])("收到 %i 后本页停用", async status => {
  send.mockResolvedValueOnce(new Response(null, { status }));
  const f = fixture();
  await tick(500);
  await f.audio.play();
  f.advance();
  await tick(180000);
  expect(send).toHaveBeenCalledTimes(1);
  expect(f.show).toHaveBeenCalledWith(null);
  f.dispose();
});
it("请求卡住时跳过并发，超时不重试", async () => {
  send.mockImplementationOnce(
    (_, init) => new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(new Error("timeout")))),
  );
  const f = fixture();
  await tick(500);
  await f.audio.play();
  f.advance();
  await tick(1500);
  f.audio.pause();
  f.emit("pause");
  f.emit("emptied");
  await tick(5000);
  expect(send).toHaveBeenCalledTimes(1);
  expect(f.show).toHaveBeenCalledWith(null);
  f.dispose();
});
it("相同人数不提交更新，变化只提交数字子树", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const commit = vi.fn();
  const sibling = vi.fn(() => null);
  const Other = sibling;
  const Parent = vi.fn(() => (
    <>
      <Profiler id="listeners" onRender={commit}>
        <Listeners />
      </Profiler>
      <Other />
      <Other />
      <Other />
    </>
  ));
  await act(async () => root.render(<Parent />));
  await act(async () => {
    await tick(1500);
  });
  expect(document.querySelector('[aria-label="9 人在听"]')).toBeTruthy();
  await act(async () => {
    await tick(60000);
  });
  expect(commit).toHaveBeenCalledTimes(2);
  send.mockResolvedValueOnce(Response.json({ count: 10 }));
  await act(async () => {
    await tick(60000);
  });
  expect(commit).toHaveBeenCalledTimes(3);
  expect(Parent).toHaveBeenCalledTimes(1);
  expect(sibling).toHaveBeenCalledTimes(3);
  await act(async () => root.unmount());
});
