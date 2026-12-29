import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@heroui/react", () => ({
  Button: ({ children, "aria-label": label, onPress }: any) => (
    <button type="button" aria-label={label} onClick={onPress}>
      {children}
    </button>
  ),
  Popover: ({ children }: any) => <>{children}</>,
  PopoverTrigger: ({ children }: any) => <>{children}</>,
  PopoverContent: ({ children }: any) => <div data-testid="panel">{children}</div>,
}));
vi.mock("@/common/hooks/use-responsive", () => ({ useIsMobileLayout: () => false }));
vi.mock("@/service/lyrics-align", async original => ({
  ...(await original<typeof import("@/service/lyrics-align")>()),
  getAlignDraft: async () => ({ draft: null }),
}));
vi.mock("@/platform", async importOriginal => ({
  ...(await importOriginal<typeof import("@/platform")>()),
  isElectron: true,
}));
vi.mock("@/store/play-list", async () => {
  const { create } = await import("zustand");
  const item = { id: "a", bvid: "BV1za41197Y9", cid: "813345505", title: "背对背拥抱" };
  return {
    usePlayList: create(() => ({ playId: "a", list: [item], getPlayItem: () => item })),
  };
});

import AlignChip from "@/components/lyrics/align-chip";
import { useAlignReview } from "@/store/align-review";
import { useLocalLyricsAlign } from "@/store/local-lyrics-align";
import { useLyricsAlignSession } from "@/store/lyrics-align-session";
import { useLyricsState } from "@/store/lyrics-state";
import { usePlayList } from "@/store/play-list";

const bvid = "BV1za41197Y9";
const cid = "813345505";
const target = { bvid, cid, title: "背对背拥抱", cacheKey: `${bvid}-${cid}` };

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  useAlignReview.setState({ isAdmin: false });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  useLyricsState.getState().setLyrics([{ time: 0, text: "话总说不清楚" }]);
  useLyricsAlignSession.setState({ target: null, phase: { kind: "idle" }, hidden: false });
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

// 标签本身（不含点开的面板），面板里的说明文字不算标签文案
const text = () => host.querySelector("button")?.textContent ?? null;

it("tells line-estimated lyrics apart from aligned ones", async () => {
  await act(async () => root.render(<AlignChip onSearchLyrics={vi.fn()} />));
  expect(text()).toContain("未对齐");

  await act(async () =>
    useLyricsState.getState().setLyrics([
      {
        time: 0,
        text: "话总",
        words: [
          { text: "话", time: 0 },
          { text: "总", time: 300 },
        ],
      },
    ]),
  );
  expect(text()).toContain("已对齐");
});

it("offers a private upload for local songs and starts it only on press", async () => {
  const previous = usePlayList.getState();
  const previousStart = useLocalLyricsAlign.getState().start;
  const start = vi.fn(async () => undefined);
  usePlayList.setState({
    playId: "local",
    list: [{ id: "local", title: "本地歌曲", type: "audio", source: "local", audioUrl: "file:///music/song.wav" }],
  });
  useLocalLyricsAlign.setState({ start });
  try {
    await act(async () => root.render(<AlignChip />));
    expect(host).toHaveTextContent("结果只保存在本机");
    expect(start).not.toHaveBeenCalled();
    const upload = Array.from(host.querySelectorAll("button")).find(button => button.textContent === "上传音频并对齐");
    expect(upload).toBeDefined();
    await act(async () => upload?.click());
    expect(start).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => {
      usePlayList.setState(previous);
      useLocalLyricsAlign.setState({ start: previousStart });
    });
  }
});

it("歌词平台自带的逐字时间不显示成「已对齐」", async () => {
  await act(async () => root.render(<AlignChip onSearchLyrics={vi.fn()} />));
  await act(async () =>
    useLyricsState
      .getState()
      .setLyrics([{ time: 0, text: "话总", words: [{ text: "话", time: 0 }], nativeWords: true }]),
  );
  expect(text()).toContain("原唱时间");
  expect(text()).not.toContain("已对齐");
});

it("shows a queued automatic job with its queue position", async () => {
  await act(async () => root.render(<AlignChip onSearchLyrics={vi.fn()} />));
  await act(async () =>
    useLyricsAlignSession.setState({
      target,
      hidden: true,
      phase: { kind: "working", view: { id: "j", state: "queued", position: 3 } as AlignJobView },
    }),
  );
  expect(text()).toContain("排队");
  expect(text()).toContain("前 3 首");
});

it("shows a failure as a short chip, with the full reason and next step in the panel", async () => {
  await act(async () => root.render(<AlignChip onSearchLyrics={vi.fn()} />));
  await act(async () =>
    useLyricsAlignSession.setState({
      target,
      hidden: false,
      phase: { kind: "failed", message: "歌词和音频对不上，没法逐字对齐", code: "LYRICS_MISMATCH" },
    }),
  );
  expect(text()).toBe("对齐失败");
  const panel = host.querySelector('[data-testid="panel"]')?.textContent ?? "";
  expect(panel).toContain("歌词和音频对不上，没法逐字对齐");
  expect(panel).toContain("换一份歌词");
});

it("renders nothing without lyrics", async () => {
  useLyricsState.getState().setLyrics([]);
  await act(async () => root.render(<AlignChip onSearchLyrics={vi.fn()} />));
  expect(text()).toBeNull();
});

it("管理员在成功和失败两种状态都能修订，诊断不会显示给普通用户", async () => {
  const open = vi.fn();
  await act(async () => {
    useAlignReview.setState({ isAdmin: true });
    useLyricsAlignSession.setState({
      target,
      input: "[00:01]歌词",
      phase: {
        kind: "failed",
        code: "STORAGE_FULL",
        message: "工作空间不足",
        failedJobId: "test-job-id",
        diagnostics: {
          step: "prepare",
          inputLines: 43,
          lyricsHash: "source-version",
          durationSec: 358,
          availableMiB: 7,
          requiredMiB: 305,
        },
      },
    });
    root.render(<AlignChip onCorrectLyrics={open} />);
  });
  expect(host).toHaveTextContent("检查工作空间");
  expect(host).toHaveTextContent("剩余 7 MiB");
  expect(host).toHaveTextContent("test-job-id");
  expect(host).toHaveTextContent("重跑并试听");
  const edit = () => Array.from(host.querySelectorAll("button")).find(button => button.textContent === "修订歌词");
  await act(async () => edit()?.click());
  expect(open).toHaveBeenCalledTimes(1);
  await act(async () => useAlignReview.setState({ isAdmin: false }));
  expect(host).not.toHaveTextContent("test-job-id");
  expect(host).not.toHaveTextContent("source-version");
  expect(edit()).toBeUndefined();
  await act(async () => {
    useAlignReview.setState({ isAdmin: true });
    useLyricsAlignSession.setState({ target: null, phase: { kind: "idle" } });
    useLyricsState.getState().setLyrics([{ time: 1000, text: "测试", words: [{ time: 1000, text: "测试" }] }]);
  });
  expect(host).toHaveTextContent("已对齐");
  await act(async () => edit()?.click());
  expect(open).toHaveBeenCalledTimes(2);
});

it("查询中断只继续查询，不出现第二次提交或编辑入口", async () => {
  await act(async () => {
    useAlignReview.setState({ isAdmin: true });
    useLyricsAlignSession.setState({ target, phase: { kind: "failed", message: "查询超时", jobId: "job" } });
    root.render(<AlignChip onCorrectLyrics={vi.fn()} />);
  });
  expect(host).toHaveTextContent("继续查询");
  expect(host).not.toHaveTextContent("重跑并试听");
  expect(host).not.toHaveTextContent("修订歌词");
});
