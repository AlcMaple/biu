import { addToast } from "@heroui/react";
import { create } from "zustand";

import { adoptAlignment, lyricsCacheKey } from "@/components/lyrics/alignment";
import platform from "@/platform";
import { AlignApiError, createLocalAlignJob, getAlignJob } from "@/service/lyrics-align";
import { ALIGN_POLL_INTERVAL_MS } from "@shared/lyrics-align";
import { StoreNameMap } from "@shared/store";

import { alignInputOf } from "./lyrics-align-session";
import { useLyricsState } from "./lyrics-state";
import { usePlayList } from "./play-list";
import { useUser } from "./user";

type LocalPhase =
  | { kind: "working"; view?: AlignJobView }
  | { kind: "failed"; message: string; code?: string; jobId?: string };

interface LocalSession {
  input?: string;
  phase: LocalPhase;
}

interface LocalAlignmentState {
  sessions: Record<string, LocalSession | undefined>;
  start: () => Promise<void>;
  resume: () => void;
  clearFailure: () => void;
}

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

export const useLocalLyricsAlign = create<LocalAlignmentState>((set, get) => {
  const setSession = (key: string, session: LocalSession | undefined) =>
    set(state => ({ sessions: { ...state.sessions, [key]: session } }));
  const fail = (key: string, error: unknown, input?: string, jobId?: string) => {
    const code = error instanceof AlignApiError ? error.code : undefined;
    setSession(key, {
      input,
      phase: {
        kind: "failed",
        message: errorMessage(error),
        code,
        jobId: code === "JOB_NOT_FOUND" ? undefined : jobId,
      },
    });
  };

  const poll = (key: string, input: string, jobId: string) => {
    setTimeout(async () => {
      try {
        await update(key, input, await getAlignJob(jobId));
      } catch (err) {
        fail(key, err, input, jobId);
      }
    }, ALIGN_POLL_INTERVAL_MS);
  };

  const update = async (key: string, input: string, view: AlignJobView) => {
    if (view.state === "failed") {
      const entry = (await platform.getStore(StoreNameMap.LyricsCache))?.[key];
      if (alignInputOf(entry).trim() !== input) {
        setSession(key, undefined);
        return;
      }
      setSession(key, {
        phase: { kind: "failed", message: view.error?.message ?? "本地音频对齐失败", code: view.error?.code },
      });
    } else if (view.state === "done" && view.alignment) {
      // 切歌后也保存本机结果，但用户在等待时换了歌词，就保留用户的新选择。
      const result = await adoptAlignment(
        key,
        view.alignment,
        "aligned",
        entry => alignInputOf(entry).trim() === input,
      );
      setSession(key, undefined);
      if (!result || lyricsCacheKey(usePlayList.getState().getPlayItem()) !== key) return;
      const state = useLyricsState.getState();
      state.setLyrics(result.lines, result.tLines, result.rLines);
      state.setOffset(0);
      addToast({ title: "歌词已校准", color: "success", timeout: 3000 });
    } else if (view.id && (view.state === "queued" || view.state === "running")) {
      setSession(key, { input, phase: { kind: "working", view } });
      poll(key, input, view.id);
    } else {
      fail(key, new Error("对齐服务没有返回本地歌曲的任务结果"));
    }
  };

  return {
    sessions: {},
    start: async () => {
      const item = usePlayList.getState().getPlayItem();
      const key = lyricsCacheKey(item);
      if (item?.source !== "local" || !item.audioUrl || !key || get().sessions[key]?.phase.kind === "working") return;
      if (!useUser.getState().user?.isLogin) {
        addToast({ title: "请先登录 B 站，再对齐本地歌曲", color: "warning" });
        return;
      }
      setSession(key, { phase: { kind: "working" } });
      try {
        const entry = (await platform.getStore(StoreNameMap.LyricsCache))?.[key];
        const input = alignInputOf(entry).trim();
        if (!input) throw new Error("这首歌还没有歌词，请先搜索一份歌词");
        if (lyricsCacheKey(usePlayList.getState().getPlayItem()) !== key) {
          setSession(key, undefined);
          return;
        }
        const view = await createLocalAlignJob(item.audioUrl, input);
        if (view) await update(key, input, view);
        else setSession(key, undefined);
      } catch (err) {
        fail(key, err);
      }
    },
    resume: () => {
      const key = lyricsCacheKey(usePlayList.getState().getPlayItem());
      const session = key ? get().sessions[key] : undefined;
      if (!key || session?.phase.kind !== "failed" || !session.phase.jobId || !session.input) return;
      setSession(key, { input: session.input, phase: { kind: "working" } });
      poll(key, session.input, session.phase.jobId);
    },
    clearFailure: () => {
      const key = lyricsCacheKey(usePlayList.getState().getPlayItem());
      if (key && get().sessions[key]?.phase.kind === "failed") setSession(key, undefined);
    },
  };
});
