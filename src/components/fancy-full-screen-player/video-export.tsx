import { type CSSProperties, useEffect, useRef, useState } from "react";

import { Button, Modal, ModalBody, ModalContent, ModalFooter, ModalHeader, Progress, addToast } from "@heroui/react";
import { RiDownload2Line } from "@remixicon/react";

import type { FancyVideoSource } from "@shared/fancy-video";

import platform, { log } from "@/platform";
import { useFullScreenPlayerSettings } from "@/store/full-screen-player-settings";
import { useLyricsState } from "@/store/lyrics-state";
import { StoreNameMap } from "@shared/store";

import type { FancyVideoScene } from "./video-frame";

interface Props {
  source?: FancyVideoSource;
  cover: Omit<FancyVideoScene, "lyrics" | "translations" | "romaji" | "offset" | "lyricScale">;
  showLyrics: boolean;
  lyricsKey?: string;
  theme: CSSProperties;
}

type View =
  | { kind: "preparing" }
  | { kind: "rendering"; percentage: number }
  | { kind: "saving" }
  | { kind: "cancelling" }
  | { kind: "saved"; path: string }
  | { kind: "error"; message: string };

type Job = { id: string; abort: AbortController };

const cancelJob = (job: Job) => {
  job.abort.abort();
  return platform.cancelFancyVideo(job.id).catch(error => log.warn("[fancy-video] could not cancel", error));
};

export default function FancyVideoExport({ source, cover, showLyrics, lyricsKey, theme }: Props) {
  const [view, setView] = useState<View | null>(null);
  const jobRef = useRef<Job | null>(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (jobRef.current) void cancelJob(jobRef.current);
    };
  }, []);

  const start = async () => {
    if (jobRef.current) return;
    if (!source) {
      addToast({ title: "请先打开一首可播放的歌曲，再下载视频", color: "warning" });
      return;
    }
    const state = useLyricsState.getState();
    if (showLyrics && state.isLoading) {
      addToast({ title: "歌词正在加载，请稍后再下载视频", color: "warning" });
      return;
    }
    const displayed = state.preview ?? state;
    const settings = useFullScreenPlayerSettings.getState();
    const scene: FancyVideoScene = {
      ...cover,
      lyrics: showLyrics ? displayed.lyrics : [],
      translations: settings.showTranslation ? displayed.translatedLyrics : [],
      romaji: settings.showRomanization ? displayed.romanizedLyrics : [],
      offset: state.preview ? 0 : state.offset,
      lyricScale: 1,
    };
    const job = { id: crypto.randomUUID(), abort: new AbortController() };
    jobRef.current = job;
    const signal = job.abort.signal;
    setView({ kind: "preparing" });
    try {
      const prepared = await platform.prepareFancyVideo({ id: job.id, title: scene.title.slice(0, 1024), source });
      signal.throwIfAborted();
      if (prepared.kind !== "ready") {
        setView(prepared.kind === "error" ? prepared : null);
        return;
      }
      if (showLyrics && lyricsKey) {
        try {
          const cache = await platform.getStore(StoreNameMap.LyricsCache);
          const fontSize = cache?.[lyricsKey]?.fontSize;
          if (typeof fontSize === "number" && fontSize > 0) scene.lyricScale = Math.min(2, fontSize / 20);
        } catch (error) {
          log.warn("[fancy-video] could not load lyric font size", error);
        }
      }
      signal.throwIfAborted();
      setView({ kind: "rendering", percentage: 0 });
      const { renderFancyVideo } = await import("./video-render");
      await renderFancyVideo(job.id, prepared, scene, signal, percentage => {
        if (!signal.aborted) setView({ kind: "rendering", percentage });
      });
      signal.throwIfAborted();
      setView({ kind: "saving" });
      const result = await platform.finishFancyVideo(job.id);
      if (mounted.current) setView(result.kind === "cancelled" ? null : result);
    } catch (error) {
      if (mounted.current)
        setView(
          signal.aborted
            ? null
            : { kind: "error", message: error instanceof Error ? error.message : "视频导出失败，请重试" },
        );
    } finally {
      await cancelJob(job);
      if (jobRef.current === job) jobRef.current = null;
    }
  };

  const busy = Boolean(view && !["saved", "error"].includes(view.kind));
  const close = () => {
    if (!jobRef.current || !busy) setView(null);
  };
  const text =
    view?.kind === "preparing"
      ? "正在准备原音频…"
      : view?.kind === "rendering"
        ? "正在生成画面…"
        : view?.kind === "saving"
          ? "正在保存 MP4…"
          : view?.kind === "cancelling"
            ? "正在取消导出…"
            : view?.kind === "error"
              ? view.message
              : "视频已保存";

  return (
    <>
      <button type="button" className="fancy-player-download window-no-drag" onClick={start}>
        <RiDownload2Line size={17} aria-hidden="true" />
        下载视频
      </button>
      <Modal
        isOpen={Boolean(view)}
        onClose={close}
        isDismissable={!busy}
        isKeyboardDismissDisabled={busy}
        hideCloseButton={busy}
      >
        <ModalContent className="fancy-player-cover-picker dark" style={theme}>
          <ModalHeader>下载预览视频</ModalHeader>
          <ModalBody>
            <p className="text-sm" role={view?.kind === "error" ? "alert" : "status"}>
              {text}
            </p>
            {busy && (
              <Progress
                aria-label="视频导出进度"
                isIndeterminate={view?.kind !== "rendering"}
                value={view?.kind === "rendering" ? view.percentage : undefined}
                showValueLabel={view?.kind === "rendering"}
                size="sm"
              />
            )}
          </ModalBody>
          <ModalFooter>
            {busy ? (
              <Button
                variant="flat"
                isDisabled={view?.kind === "cancelling"}
                onPress={() => {
                  const job = jobRef.current;
                  if (!job) return;
                  setView({ kind: "cancelling" });
                  void cancelJob(job);
                }}
              >
                取消导出
              </Button>
            ) : (
              <>
                <Button variant="light" onPress={close}>
                  关闭
                </Button>
                {view?.kind === "saved" && (
                  <Button color="primary" onPress={() => platform.showFileInFolder(view.path)}>
                    打开文件位置
                  </Button>
                )}
              </>
            )}
          </ModalFooter>
        </ModalContent>
      </Modal>
    </>
  );
}
