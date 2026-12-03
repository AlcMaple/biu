import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@heroui/react", () => ({
  addToast: vi.fn(),
  // eslint-disable-next-line @eslint-react/hooks-extra/no-unnecessary-use-prefix -- preserves the mocked library API
  useDisclosure: () => ({ isOpen: false, onOpen: vi.fn(), onClose: vi.fn(), onOpenChange: vi.fn() }),
}));
vi.mock("@/store/play-list", () => ({
  // 暂停中的 audio：歌词按进度 store 切行（播放中才逐帧读 audio.currentTime）
  audio: { paused: true, seeking: false, currentTime: 0 },
  usePlayList: Object.assign(
    (selector: (state: { playId: string; list: never[] }) => unknown) => selector({ playId: "fixture", list: [] }),
    { getState: () => ({ getPlayItem: () => undefined }), subscribe: () => () => {} },
  ),
}));
vi.mock("@/platform", () => ({ default: { getStore: vi.fn(), setStore: vi.fn() } }));
vi.mock("@/components/lyrics-search-modal", () => ({ default: () => null }));
vi.mock("@/components/lyrics-align-modal", () => ({ default: () => null }));
vi.mock("@/components/lyrics-align-modal/report-modal", () => ({ default: () => null }));
vi.mock("@/components/icon-button", () => ({ default: () => null }));
vi.mock("@/components/lyrics/font-size-control", () => ({ default: () => null }));
vi.mock("@/components/lyrics/offset-control", () => ({ default: () => null }));

import Lyrics from "@/components/lyrics";
import { wrapFancyLyric } from "@/components/lyrics/fancy-lyrics";
import { areAdjacentLyricLines } from "@/components/lyrics/lyric-motion";
import { useLyricsState } from "@/store/lyrics-state";
import { usePlayProgress } from "@/store/play-progress";

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  Element.prototype.scrollTo = vi.fn();
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn() }));
  useLyricsState.getState().reset();
  useLyricsState.getState().setLyrics([
    { time: 0, text: "第一句歌词" },
    { time: 5000, text: "ThisLongUnbrokenLineMustKeepItsSizeWhenHighlighted" },
    { time: 10000, text: "第三句歌词" },
  ]);
  usePlayProgress.setState({ currentTime: 1 });
});

it.each([
  ["instrumental", "纯音乐"],
  ["missing", "暂无歌词"],
] as const)("displays %s using only its own label", async (selection, label) => {
  await act(async () => root.render(<Lyrics />));
  expect(host.querySelectorAll("[data-lyric-state]")).toHaveLength(3);
  await act(async () => {
    useLyricsState.getState().setScreenStatus({ kind: "working" });
    useLyricsState.getState().setEmptySelection(selection);
  });
  expect(host).toHaveTextContent(label);
  expect(host.querySelectorAll("[data-lyric-state]")).toHaveLength(0);
  expect(host).not.toHaveTextContent(selection === "instrumental" ? "暂无歌词" : "纯音乐");
  expect(host).not.toHaveTextContent("正在从视频画面识别歌词");
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("switches complete lyric groups with their translations and keeps credits above the lyrics", async () => {
  useLyricsState.getState().setLyrics(
    [
      { time: 0, text: "作词 / 作曲：测试" },
      { time: 1000, text: "第一句歌词", words: [{ time: 1000, text: "第一句歌词" }] },
      { time: 5000, text: "第二句上半行" },
      { time: 5000, text: "第二句下半行" },
      { time: 10000, text: "第三句歌词" },
    ],
    [
      { time: 1000, text: "第一句译文" },
      { time: 5000, text: "第二句译文" },
    ],
  );
  await act(async () => root.render(<Lyrics currentLineOnly />));
  const current = () => host.querySelector('[aria-current="true"]');
  expect(host.querySelector(".fancy-player-credit")).toHaveTextContent("作词 / 作曲：测试");
  expect(current()).toHaveTextContent("第一句歌词");
  expect(current()).toHaveTextContent("第一句译文");
  expect(host).not.toHaveTextContent("第二句译文");
  expect(host.querySelector(".karaoke-fill")).toBeNull();

  await act(async () => usePlayProgress.setState({ currentTime: 6 }));
  expect(current()).toHaveTextContent("第二句上半行 第二句下半行");
  expect(current()).toHaveTextContent("第二句译文");
  expect((current() as HTMLElement).style.opacity).toBe("");
  expect(host).not.toHaveTextContent("第一句歌词");
  expect(host).not.toHaveTextContent("第三句歌词");

  await act(async () => usePlayProgress.setState({ currentTime: 1.5 }));
  expect(current()).toHaveTextContent("第一句歌词");
});

it("keeps short lyrics together and wraps a long Japanese cue at a phrase boundary", () => {
  const measure = (row: string) =>
    [...row].reduce((width, character) => width + (character.charCodeAt(0) > 127 ? 1 : 0.54), 0);
  const short = "泣いて笑って輝いて";
  const long = "（きっとAll right 悩むはGo サインキチンとやりましょう）";
  expect(wrapFancyLyric(short, 17, measure)).toEqual([short]);
  expect(wrapFancyLyric(long, 17, measure)).toEqual(["（きっとAll right 悩むはGo", "サインキチンとやりましょう）"]);
  expect(wrapFancyLyric(long, 40, measure)).toEqual([long]);
});

it("preserves manual lyric rows and wraps an oversized word without losing graphemes", () => {
  const measure = (row: string) => [...row].length;
  expect(wrapFancyLyric("第一行\n第二行", 10, measure)).toEqual(["第一行", "第二行"]);
  expect(wrapFancyLyric("arigatou", 4, measure)).toEqual(["arig", "atou"]);
});

it("preserves ordinary player color and lyric layout while switching karaoke lines", async () => {
  await act(async () => root.render(<Lyrics color="#ffffff" />));
  const lines = Array.from(host.querySelectorAll<HTMLElement>("[data-lyric-state]"));
  // 高亮只做 scale：字号与排版宽度对所有行一致，折行才不会随高亮变化
  expect(lines.map(line => line.style.fontSize)).toEqual(["20px", "20px", "20px"]);
  const boxes = lines.map(line => line.firstElementChild as HTMLElement);
  expect(boxes[0].style.transform).toContain("scale(");
  expect(boxes[1].style.transform).toBe("none");
  expect(boxes[0].style.width).toBe(boxes[1].style.width);
  expect(lines[0].style.color).toBe("rgb(255, 255, 255)");
  expect(host.querySelector(".fancy-lyric-line")).toBeNull();

  const original = boxes[1].querySelector('[aria-hidden="true"]');
  const word = original?.firstElementChild;
  await act(async () => usePlayProgress.setState({ currentTime: 6 }));
  expect(lines[1]).toHaveAttribute("aria-current", "true");
  expect(original?.firstElementChild).toBe(word);
  expect(word?.firstElementChild).toHaveTextContent("ThisLongUnbrokenLineMustKeepItsSizeWhenHighlighted");
  const fill = word?.querySelector<HTMLElement>(".karaoke-fill");
  expect(fill?.style.clipPath).toBe("inset(0 80.00% 0 0)");
  expect(lines[0].querySelector(".karaoke-fill")).toBeNull();
});

it("follows the next timestamp even when multiple lyric rows share it", () => {
  const lines = [0, 1000, 1000, 1000, 2000].map(time => ({ time, text: "歌词" }));
  expect(areAdjacentLyricLines(lines, 0, 3)).toBe(true);
  expect(areAdjacentLyricLines(lines, 3, 0)).toBe(true);
  expect(areAdjacentLyricLines(lines, 0, 4)).toBe(false);
});
