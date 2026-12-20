import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import DesktopLyrics, { type DesktopLyricsMessage } from "@/pages/desktop-lyrics";

vi.mock("@/platform", () => ({ default: {} }));

class TestChannel {
  static desktop: TestChannel;
  onmessage: (event: MessageEvent<DesktopLyricsMessage>) => void = () => {};
  constructor() {
    TestChannel.desktop = this;
  }
  postMessage() {}
  close() {}
}

let host: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("BroadcastChannel", TestChannel);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(<DesktopLyrics />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const showSnapshot = (data: DesktopLyricsMessage) =>
  act(async () => TestChannel.desktop.onmessage(new MessageEvent("message", { data: { type: "update", ...data } })));

it("leaves the first word unfilled through the intro and holds the fill while waiting", async () => {
  const lines = [{ text: "第一句", time: 5000, end: 6000, words: [{ text: "第一句", time: 5000, end: 6000 }] }];
  await showSnapshot({ lines, activeIndex: 0, lineElapsedMs: -2000, isPlaying: true, clockRunning: true });
  await act(async () => vi.advanceTimersByTime(900));
  const fill = host.querySelector<HTMLElement>(".karaoke-fill")!;
  expect(fill.style.clipPath).toMatch(/^inset\(0 100(?:\.00)?% 0 0\)$/);

  await showSnapshot({ lines, activeIndex: 0, lineElapsedMs: 500, isPlaying: true, clockRunning: false });
  await act(async () => vi.advanceTimersToNextFrame());
  expect(fill.style.clipPath).toBe("inset(0 50.00% 0 0)");
  await act(async () => vi.advanceTimersByTime(800));
  expect(fill.style.clipPath).toBe("inset(0 50.00% 0 0)");
});

it("renders an instrumental notice as a single fully highlighted label", async () => {
  await showSnapshot({
    lines: [{ text: "纯音乐，请欣赏", time: 0 }],
    activeIndex: 0,
    lineElapsedMs: 0,
    isPlaying: true,
    clockRunning: true,
    instrumental: true,
  });
  const fill = host.querySelector<HTMLElement>(".karaoke-fill")!;
  expect(host.querySelectorAll(".karaoke-fill")).toHaveLength(1);
  expect(fill.textContent).toBe("纯音乐，请欣赏");
  await act(async () => vi.advanceTimersByTime(1200));
  expect(fill.style.clipPath).toBe("");
});
