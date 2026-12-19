import { create } from "zustand";

import type { ReplaceLog } from "./local-fav-items";

interface Preview {
  log: ReplaceLog;
  loading: boolean;
  playing: boolean;
  position: number;
  duration: number;
  toggle: () => void;
  stop: () => void;
  seek: (time: number) => void;
}

// 试听不进入持久化队列，避免覆盖原曲进度或触发自动续播。
export const useReplacementPreview = create<{ active?: Preview; host: HTMLDivElement | null }>(() => ({ host: null }));
export const setPreviewHost = (host: HTMLDivElement | null) => useReplacementPreview.setState({ host });
