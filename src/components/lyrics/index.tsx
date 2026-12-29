import { type CSSProperties, useCallback, use, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

import {
  Button,
  Drawer,
  DrawerBody,
  DrawerContent,
  DrawerHeader,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Spinner,
  Switch,
  addToast,
  useDisclosure,
} from "@heroui/react";
import { RiEqualizerLine, RiArrowRightSLine } from "@remixicon/react";
import clsx from "classnames";
import { debounce, isEqual } from "es-toolkit";
import { motion, useReducedMotion } from "framer-motion";

import { linesOfEntry, lyricsCacheKey, restorePreAlign } from "@/components/lyrics/alignment";
import { emptySelectionOf, updateLyricsEntry } from "@/components/lyrics/cache";
import { parseLrc } from "@/components/lyrics/parse-lrc";
import platform, { isElectron } from "@/platform";
import { getPublishedLyrics } from "@/service/lyrics-align";
import { useAlignReview } from "@/store/align-review";
import { useFullScreenPlayerSettings } from "@/store/full-screen-player-settings";
import { useLocalLyricsAlign } from "@/store/local-lyrics-align";
import { alignInputOf, currentAlignTarget, useLyricsAlignSession } from "@/store/lyrics-align-session";
import { type LyricLine, useDisplayedLyrics, useLyricsState } from "@/store/lyrics-state";
import { usePlayList } from "@/store/play-list";
import { StoreNameMap } from "@shared/store";

import LyricsAlignModal from "../lyrics-align-modal";
import { correctionRows } from "../lyrics-align-modal/correction";
import CorrectionModal, { type CorrectionSubject } from "../lyrics-align-modal/correction-modal";
import ReportModal, { type ReportSubject } from "../lyrics-align-modal/report-modal";
import LyricsSearchModal from "../lyrics-search-modal";
import AlignChip from "./align-chip";
import { AlignChipSlotContext } from "./align-chip-slot";
import DesktopLyricsButton from "./desktop-lyrics-button";
import FancyLyricLine from "./fancy-lyric-line";
import { splitFancyLyrics } from "./fancy-lyrics";
import FontSizeControl from "./font-size-control";
import { lyricTransition, useFollowLyric } from "./lyric-motion";
import OffsetControl from "./offset-control";
import { subscribePlaybackClock, useActiveLyricIndex } from "./playback-clock";
import TimedLyricText from "./timed-lyric-text";

type PlayItem = ReturnType<ReturnType<typeof usePlayList.getState>["getPlayItem"]>;

const DEFAULT_FONT_SIZE = 20;

// 给放大后的字保留横向空间，换行宽度始终取同一个值。
const ACTIVE_SCALE = 1.08;

// 歌词是全员共享的同一份：识别、对齐都在后台自动完成，普通用户不能自己换歌词，只能报错，由管理员统一更新。
// 换歌词、还原、手动重跑是管理员的维护手段，用来判断是算法错了还是歌词 / 音频的问题
type AlignAction = "report" | "restore" | "align" | "edit" | "correct";

const ALIGN_MENU: { key: AlignAction; label: string; description: string; admin?: true }[] = [
  { key: "correct", label: "修订歌词", description: "逐行复听、排除和校时", admin: true },
  { key: "report", label: "歌词报错", description: "歌词、译文、罗马音等哪里不对，告诉管理员" },
  {
    key: "restore",
    label: "还原为对齐前的歌词",
    description: "回到逐字对齐之前的歌词和偏移，之后不再自动对齐",
    admin: true,
  },
  { key: "align", label: "重新对齐当前歌词", description: "插到队首、跳过缓存重跑，先试听再决定", admin: true },
  { key: "edit", label: "换一份歌词再对齐", description: "粘贴或修改歌词后插队对齐", admin: true },
];

const Lyrics = ({
  color,
  centered,
  showControls,
  mobileSettingsSlot,
  currentLineOnly = false,
  controlsPortalContainer,
  onControlsOpenChange,
}: {
  color?: string;
  centered?: boolean;
  showControls?: boolean;
  mobileSettingsSlot?: HTMLElement | null;
  currentLineOnly?: boolean;
  controlsPortalContainer?: HTMLElement;
  // 字号 / 偏移 / 对齐的浮层渲染在播放器外层，鼠标移上去会被播放器当成离开而 3 秒后收起控件；打开时通知播放器别收
  onControlsOpenChange?: (open: boolean) => void;
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const controlsLabels = useId();
  const reduceMotion = useReducedMotion();
  const getViewport = useCallback(() => containerRef.current, []);
  const playId = usePlayList(s => s.playId);
  // 觉得歌词不对的人第一反应是来这里调快慢或报错，此时告诉他正在对齐，比在角落常驻提示更能被看到
  const aligningNote = useLyricsAlignSession(s => {
    const currentKey = lyricsCacheKey(usePlayList.getState().getPlayItem());
    if (s.phase.kind !== "working" || !s.target || s.target.cacheKey !== currentKey) return null;
    const position = s.phase.view?.state === "queued" ? s.phase.view.position : undefined;
    return position ? `排队对齐中，前面还有 ${position} 首` : "正在对齐，约 2 分钟后自动校准";
  });
  const playItem = usePlayList(s => s.list.find(i => i.id === s.playId));
  const canAlign = Boolean(playItem && playItem.source !== "local" && playItem.bvid && playItem.cid);
  const localKey = playItem?.source === "local" && playItem.audioUrl && isElectron ? lyricsCacheKey(playItem) : null;
  const localPhase = useLocalLyricsAlign(s => (localKey ? s.sessions[localKey]?.phase : undefined));
  const [fontSize, setFontSize] = useState<number>(DEFAULT_FONT_SIZE);

  // Read lyrics state from shared store (owned by LyricsBroadcaster)
  const { lyrics, translatedLyrics, romanizedLyrics, offset } = useDisplayedLyrics();
  const { lines, credits } = useMemo(() => {
    if (!currentLineOnly) return { lines: lyrics, credits: [] };
    return splitFancyLyrics(lyrics);
  }, [currentLineOnly, lyrics]);
  const showTranslation = useFullScreenPlayerSettings(s => s.showTranslation);
  const showRomanization = useFullScreenPlayerSettings(s => s.showRomanization);
  const isLoading = useLyricsState(s => s.isLoading);
  const emptySelection = useLyricsState(s => s.emptySelection);
  const screenStatus = useLyricsState(s => s.screenStatus);

  // Reset fontSize when track changes
  useEffect(() => {
    setFontSize(DEFAULT_FONT_SIZE);
  }, [playId]);

  // Restore fontSize from cache when track changes
  useEffect(() => {
    let canceled = false;
    const playItem = usePlayList.getState().getPlayItem();
    const cacheKey =
      playItem?.source === "local"
        ? `local-${playItem.id}`
        : playItem?.bvid && playItem?.cid
          ? `${playItem.bvid}-${playItem.cid}`
          : null;
    if (!cacheKey) return;
    platform.getStore(StoreNameMap.LyricsCache).then(store => {
      if (canceled || !store || typeof store !== "object") return;
      const cached = store[cacheKey];
      if (cached && typeof cached.fontSize === "number") {
        setFontSize(cached.fontSize);
      }
    });
    return () => {
      canceled = true;
    };
  }, [playId]);

  const chipSlot = use(AlignChipSlotContext);
  // 抽屉会把 body 下其他浮层藏出无障碍树，操作面板需要留在当前播放器内。
  const playerPortal = controlsPortalContainer ?? chipSlot?.closest<HTMLElement>('[role="dialog"]') ?? undefined;

  const {
    isOpen: isSearchOpen,
    onOpen: onOpenSearch,
    onClose: onCloseSearch,
    onOpenChange: setIsSearchOpen,
  } = useDisclosure();

  const translationMap = useMemo(
    () => new Map((showTranslation ? translatedLyrics : []).map(item => [item.time, item.text])),
    [translatedLyrics, showTranslation],
  );
  const romanizationMap = useMemo(
    () => new Map((showRomanization ? romanizedLyrics : []).map(item => [item.time, item.text])),
    [romanizedLyrics, showRomanization],
  );

  const activeIndex = useActiveLyricIndex(lines, offset);
  useFollowLyric(getViewport, lines, activeIndex, reduceMotion, { enabled: !currentLineOnly });
  const subscribeClock = useCallback(
    (onTick: (ms: number) => void) => subscribePlaybackClock(ms => onTick(ms + offset)),
    [offset],
  );

  const persistLyricsCache = useMemo(
    () =>
      debounce(async (playItem: PlayItem, nextOffset?: number, nextFontSize?: number) => {
        try {
          const key = lyricsCacheKey(playItem);
          if (!key) return;
          await updateLyricsEntry(key, previous => ({
            ...previous,
            offset: emptySelectionOf(previous) ? 0 : (nextOffset ?? 0),
            fontSize: nextFontSize ?? 0,
          }));
        } catch {
          addToast({ color: "danger", title: "保存失败" });
        }
      }, 500),
    [],
  );

  const handleOffsetChange = useCallback(
    (next: number) => {
      useLyricsState.getState().setOffset(next);

      const playItem = usePlayList.getState().getPlayItem();
      const hasCacheKey = playItem?.source === "local" ? !!playItem.id : !!(playItem?.bvid && playItem?.cid);
      if (!hasCacheKey) return;

      persistLyricsCache(playItem, next, fontSize);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [fontSize, persistLyricsCache, playId],
  );

  const handleFontSizeChange = useCallback(
    (next: number) => {
      setFontSize(next);

      const playItem = usePlayList.getState().getPlayItem();
      const hasCacheKey = playItem?.source === "local" ? !!playItem.id : !!(playItem?.bvid && playItem?.cid);
      if (!hasCacheKey) return;

      persistLyricsCache(playItem, offset, next);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [offset, persistLyricsCache, playId],
  );

  const isAdmin = useAlignReview(s => s.isAdmin);
  const [editor, setEditor] = useState<{ key: string; input: string } | null>(null);
  const [correction, setCorrection] = useState<CorrectionSubject | null>(null);
  const currentKey = lyricsCacheKey(playItem);
  const canCorrect = useLyricsAlignSession(
    s => s.target?.cacheKey !== currentKey || s.phase.kind === "idle" || (s.phase.kind === "failed" && !s.phase.jobId),
  );
  useEffect(() => {
    setCorrection(null);
    setEditor(null);
  }, [currentKey, isAdmin]);
  const [report, setReport] = useState<ReportSubject | null>(null);
  const [menuEntry, setMenuEntry] = useState<MusicLyrics | undefined>(undefined);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const canSearch = isAdmin || Boolean(localKey);
  const canUploadLocal = Boolean(localKey && lyrics.length && !emptySelection);
  const alignMenu =
    canAlign || localKey
      ? ALIGN_MENU.filter(
          item =>
            (localKey ? item.key === "restore" && localPhase?.kind !== "working" : !item.admin || isAdmin) &&
            (!emptySelection || item.key === "edit") &&
            (item.key !== "correct" || (canCorrect && lyrics.length > 0)) &&
            (item.key !== "restore" || Boolean(menuEntry?.alignment && menuEntry.preAlign)) &&
            (item.key !== "report" || Boolean(menuEntry?.alignment)),
        )
      : [];

  // 控件随播放器自动收起时浮层跟着卸载，开着的状态要一起清掉，否则再显示时第一下点击只是把它“关上”
  useEffect(() => {
    if (!showControls) setSettingsOpen(false);
  }, [showControls]);

  const handleLyricsAdopted = useCallback(
    (entry: MusicLyrics) => {
      onCloseSearch();
      const state = useLyricsState.getState();
      const align = useLyricsAlignSession.getState();
      align.resetForLyricsChange();
      useLocalLyricsAlign.getState().clearFailure();
      const selectedEmpty = emptySelectionOf(entry);
      state.setEmptySelection(selectedEmpty);
      if (selectedEmpty) {
        addToast({ title: selectedEmpty === "instrumental" ? "已采用纯音乐" : "已采用无歌词版本", color: "success" });
        return;
      }
      state.setLyrics(linesOfEntry(entry), parseLrc(entry.tLyrics));
      state.setScreenOrigin(null);
      state.setScreenStatus(null);
      if (entry.lyrics) {
        align.auto(entry.lyrics, { userChosen: true, immediate: true });
      }
    },
    [onCloseSearch],
  );

  const readCacheEntry = useCallback(async () => {
    const key = lyricsCacheKey(usePlayList.getState().getPlayItem());
    return { key, entry: key ? (await platform.getStore(StoreNameMap.LyricsCache))?.[key] : undefined };
  }, []);

  // 面板开着时对齐完成，歌词会被换掉；跟着重读缓存，否则「歌词报错」要关掉重开才出现
  useEffect(() => {
    if (!settingsOpen || (!canAlign && !localKey)) return;
    let canceled = false;
    void readCacheEntry().then(({ entry }) => !canceled && setMenuEntry(entry));
    return () => {
      canceled = true;
    };
  }, [settingsOpen, canAlign, localKey, readCacheEntry, lyrics]);

  const handleAlignAction = useCallback(
    async (action: AlignAction) => {
      const { key, entry } = await readCacheEntry();
      if (!key || key !== lyricsCacheKey(usePlayList.getState().getPlayItem())) return;
      if (action === "correct" || action === "edit") {
        const target = currentAlignTarget();
        if (!target || !useAlignReview.getState().isAdmin) return;
        const session = useLyricsAlignSession.getState();
        const failedInput = session.target?.cacheKey === key && session.phase.kind === "failed" ? session.input : "";
        const input = alignInputOf(entry);
        if (action === "edit" || (failedInput && failedInput !== input.trim())) {
          setEditor({ key, input: failedInput || input });
          return;
        }
        const state = useLyricsState.getState();
        if (!state.lyrics.length) {
          setEditor({ key, input });
          return;
        }
        const rows = correctionRows(state.lyrics, state.translatedLyrics, state.romanizedLyrics);
        try {
          const base = entry?.alignment ? (await getPublishedLyrics(target.bvid, target.cid)).alignment : null;
          if (
            currentAlignTarget()?.cacheKey !== key ||
            !useAlignReview.getState().isAdmin ||
            useLyricsState.getState().lyrics !== state.lyrics
          )
            return;
          const matches =
            base &&
            entry?.alignment?.lyricsHash === base.lyricsHash &&
            isEqual(entry.alignment.lines, base.lines) &&
            base.lines.length === rows.length &&
            base.lines.every((l, i) => l.text === rows[i].text && Math.round(l.start * 1000) === rows[i].startMs);
          if (base && !matches && entry?.source === "approved") {
            addToast({ title: "全站歌词已更新，请重新打开这首歌再修订", color: "warning" });
            return;
          }
          setCorrection({ target, base: matches ? base : undefined, rows });
        } catch (error) {
          addToast({ title: error instanceof Error ? error.message : String(error), color: "danger" });
        }
        return;
      }
      if (emptySelectionOf(entry)) return;
      if (action === "report") {
        setReport(entry?.alignment ?? null);
        return;
      }
      if (action === "restore" && key) {
        const restored = await restorePreAlign(key);
        if (!restored) return;
        const state = useLyricsState.getState();
        state.setLyrics(restored.lines, restored.tLines);
        state.setOffset(restored.offset);
        addToast({ title: "已还原为对齐前的歌词", color: "success" });
        return;
      }
      const input = alignInputOf(entry);
      if (!input.trim()) {
        addToast({ title: "这首歌还没有歌词，先在「搜索歌词」里找一份", color: "warning" });
        return;
      }
      void useLyricsAlignSession.getState().start(input);
    },
    [readCacheEntry],
  );

  useEffect(() => {
    return () => {
      const cancelable = persistLyricsCache as { cancel?: () => void };
      cancelable.cancel?.();
    };
  }, [persistLyricsCache]);

  const renderLine = (line: LyricLine, index: number) => {
    const isActive = index === activeIndex;
    const state = isActive ? "active" : index < activeIndex ? "past" : "upcoming";
    const translation = translationMap.get(line.time);
    const romanization = romanizationMap.get(line.time);

    return (
      <motion.div
        key={`${line.time}-${index}`}
        aria-current={isActive ? "true" : undefined}
        data-lyric-index={index}
        data-lyric-state={state}
        className={clsx("w-full py-3 text-white", centered ? "text-center" : "text-left")}
        style={{ fontSize, color, overflowWrap: "anywhere" }}
        initial={false}
        animate={{ opacity: isActive ? 1 : state === "past" ? 0.55 : 0.65 }}
        transition={reduceMotion ? { duration: 0 } : lyricTransition}
      >
        <motion.div
          className={centered ? "mx-auto origin-center" : "origin-left"}
          style={{ width: `${100 / ACTIVE_SCALE}%` }}
          initial={false}
          animate={{ scale: isActive && !reduceMotion ? ACTIVE_SCALE : 1 }}
          transition={reduceMotion ? { duration: 0 } : lyricTransition}
        >
          {romanization && <div className="mb-1 text-sm whitespace-pre-wrap text-white/60">{romanization}</div>}
          <div className="leading-snug font-semibold whitespace-pre-wrap [text-shadow:0_2px_12px_rgba(0,0,0,0.25)]">
            <TimedLyricText line={line} nextTime={lyrics[index + 1]?.time} state={state} subscribe={subscribeClock} />
          </div>
          {translation && <div className="mt-1 text-sm whitespace-pre-wrap text-white/80">{translation}</div>}
        </motion.div>
      </motion.div>
    );
  };

  const activeLine = currentLineOnly ? lines[activeIndex] : undefined;
  const activeText =
    activeLine &&
    lines
      .filter(line => line.time === activeLine.time)
      .map(line => line.text)
      .join("\n");
  const translation = activeLine && translationMap.get(activeLine.time);
  const romanization = activeLine && romanizationMap.get(activeLine.time);
  const emptyLabel =
    emptySelection === "instrumental"
      ? "纯音乐"
      : emptySelection === "missing"
        ? "暂无歌词"
        : screenStatus?.kind === "working"
          ? "正在从视频画面识别歌词…"
          : screenStatus?.kind === "failed"
            ? screenStatus.message
            : isLoading
              ? "歌词加载中..."
              : "暂无歌词";

  const mobileSettings = mobileSettingsSlot !== undefined;
  const actionClass = mobileSettings
    ? "min-h-12 shrink-0 justify-between rounded-xl px-3 text-left"
    : "h-auto flex-col items-start gap-0.5 px-3 py-2 text-left";
  const settingsContent = showControls && (
    <div className="flex w-full flex-col">
      {aligningNote && (
        <div className="bg-foreground/5 m-1 flex items-center gap-2 rounded-lg px-2.5 py-2 text-sm">
          <Spinner size="sm" variant="simple" />
          {aligningNote}
        </div>
      )}
      <FontSizeControl
        value={fontSize}
        valueLabel={currentLineOnly ? `${Math.round((fontSize / DEFAULT_FONT_SIZE) * 100)}%` : undefined}
        onChange={handleFontSizeChange}
      />
      {!emptySelection && <OffsetControl value={offset} onChange={handleOffsetChange} />}
      {translatedLyrics.length > 0 && (
        <div className="flex items-center justify-between px-3 py-2 text-sm">
          <span id={`${controlsLabels}-translation`}>显示译文</span>
          <Switch
            size="sm"
            aria-labelledby={`${controlsLabels}-translation`}
            isSelected={showTranslation}
            onValueChange={v => useFullScreenPlayerSettings.getState().update({ showTranslation: v })}
          />
        </div>
      )}
      {romanizedLyrics.length > 0 && (
        <div className="flex items-center justify-between px-3 py-2 text-sm">
          <span id={`${controlsLabels}-romanization`}>显示罗马音</span>
          <Switch
            size="sm"
            aria-labelledby={`${controlsLabels}-romanization`}
            isSelected={showRomanization}
            onValueChange={v => useFullScreenPlayerSettings.getState().update({ showRomanization: v })}
          />
        </div>
      )}
      {(canSearch || canUploadLocal || alignMenu.length > 0) && <div className="bg-divider my-1 h-px" />}
      {canUploadLocal && (
        <Button
          variant="light"
          className="justify-start px-3 text-left text-sm"
          isDisabled={localPhase?.kind === "working"}
          onPress={() => {
            setSettingsOpen(false);
            onControlsOpenChange?.(false);
            const alignment = useLocalLyricsAlign.getState();
            if (localPhase?.kind === "failed" && localPhase.jobId) alignment.resume();
            else void alignment.start();
          }}
        >
          {localPhase?.kind === "working"
            ? "正在对齐本地歌曲"
            : localPhase?.kind === "failed" && localPhase.jobId
              ? "继续查询对齐进度"
              : "上传音频并对齐"}
        </Button>
      )}
      {canSearch && (
        <Button
          variant="light"
          className={actionClass}
          onPress={() => {
            setSettingsOpen(false);
            onControlsOpenChange?.(false);
            onOpenSearch();
          }}
        >
          <span className="text-sm">换一份歌词</span>
          {mobileSettings ? (
            <RiArrowRightSLine aria-hidden size={18} className="text-foreground-400" />
          ) : (
            <span className="text-foreground-500 text-xs font-normal whitespace-normal">
              从网易云、LrcLib、QQ、酷狗、AMLL 搜索并使用
            </span>
          )}
        </Button>
      )}
      {alignMenu.map(item => (
        <Button
          key={item.key}
          variant="light"
          className={actionClass}
          onPress={() => {
            setSettingsOpen(false);
            onControlsOpenChange?.(false);
            void handleAlignAction(item.key);
          }}
        >
          <span className="text-sm">{item.label}</span>
          {mobileSettings ? (
            <RiArrowRightSLine aria-hidden size={18} className="text-foreground-400" />
          ) : (
            <span className="text-foreground-500 text-xs font-normal whitespace-normal">{item.description}</span>
          )}
        </Button>
      ))}
    </div>
  );

  return (
    <>
      {credits.length > 0 && <p className="fancy-player-credit">{credits.join("　")}</p>}
      <div
        className={clsx(
          "group/lyrics relative",
          currentLineOnly
            ? "fancy-player-lyric-block"
            : "flex h-full w-full items-center justify-center overflow-hidden",
        )}
      >
        {currentLineOnly ? (
          activeLine ? (
            <div
              key={`${playId}-${activeLine.time}`}
              className="fancy-player-current-lyric"
              aria-current="true"
              data-lyric-tracks={1 + Number(Boolean(translation)) + Number(Boolean(romanization))}
              style={{ color, "--fancy-lyric-scale": fontSize / DEFAULT_FONT_SIZE } as CSSProperties}
            >
              {romanization && (
                <FancyLyricLine text={romanization} scale={fontSize / DEFAULT_FONT_SIZE} track="romanization" />
              )}
              <FancyLyricLine text={activeText || ""} scale={fontSize / DEFAULT_FONT_SIZE} track="main" />
              {translation && (
                <FancyLyricLine text={translation} scale={fontSize / DEFAULT_FONT_SIZE} track="translation" />
              )}
            </div>
          ) : (
            <p className="fancy-player-lyric-status">{emptyLabel}</p>
          )
        ) : (
          <div
            ref={containerRef}
            className="no-scrollbar [container-type:size] relative h-full w-full max-w-4xl overflow-y-auto [overflow-anchor:none]"
            style={{
              WebkitMaskImage:
                "linear-gradient(to bottom, transparent 0%, rgba(0,0,0,0.15) 6%, rgba(0,0,0,0.5) 12%, black 24%, black 76%, rgba(0,0,0,0.5) 88%, rgba(0,0,0,0.15) 94%, transparent 100%)",
              maskImage:
                "linear-gradient(to bottom, transparent 0%, rgba(0,0,0,0.15) 6%, rgba(0,0,0,0.5) 12%, black 24%, black 76%, rgba(0,0,0,0.5) 88%, rgba(0,0,0,0.15) 94%, transparent 100%)",
            }}
          >
            {lines.length ? (
              <div className="space-y-2" style={{ paddingBlock: "50cqh" }}>
                {lines.map(renderLine)}
              </div>
            ) : (
              <div className="text-foreground/70 flex h-full items-center justify-center">{emptyLabel}</div>
            )}
          </div>
        )}

        {showControls &&
          mobileSettingsSlot &&
          createPortal(
            <Button
              isIconOnly
              variant="light"
              radius="full"
              aria-label="歌词设置"
              aria-haspopup="dialog"
              aria-expanded={settingsOpen}
              className="text-foreground h-11 w-11"
              onPress={() => setSettingsOpen(true)}
            >
              <RiEqualizerLine size={21} />
            </Button>,
            mobileSettingsSlot,
          )}
        {showControls && mobileSettings && (
          <Drawer
            placement="bottom"
            size="xl"
            isOpen={settingsOpen}
            onOpenChange={setSettingsOpen}
            scrollBehavior="inside"
          >
            <DrawerContent className="bg-content1 text-foreground h-auto max-h-[88dvh] rounded-t-3xl rounded-b-none">
              <DrawerHeader className="border-divider shrink-0 border-b px-6 py-4 text-base">歌词设置</DrawerHeader>
              <DrawerBody className="min-h-0 overflow-y-auto overscroll-contain px-3 pt-2 pb-[calc(1rem+env(safe-area-inset-bottom))]">
                {settingsContent}
              </DrawerBody>
            </DrawerContent>
          </Drawer>
        )}
        {showControls && !mobileSettings && (
          <div
            className={clsx(
              "absolute flex items-center gap-2 transition-opacity duration-200",
              currentLineOnly ? "fancy-player-lyric-controls fancy-player-chrome" : "pointer-events-none top-4 right-6",
            )}
          >
            {isElectron && (
              <div className={currentLineOnly ? undefined : "pointer-events-auto"}>
                <DesktopLyricsButton />
              </div>
            )}
            <div className={currentLineOnly ? undefined : "pointer-events-auto"}>
              {/* 全屏播放器是抽屉，会把焦点拉回自己身上；失焦即关的话浮层一打开就被关掉 */}
              <Popover
                placement="bottom-end"
                portalContainer={playerPortal}
                showArrow={false}
                shouldCloseOnBlur={false}
                disableAnimation
                offset={8}
                isOpen={settingsOpen && Boolean(showControls)}
                onOpenChange={open => {
                  setSettingsOpen(open);
                  onControlsOpenChange?.(open);
                }}
              >
                <PopoverTrigger>
                  <Button
                    size="sm"
                    radius="full"
                    variant="flat"
                    className="bg-foreground/20 text-foreground hover:bg-foreground/30 h-8 min-w-0 gap-1 px-3 text-sm whitespace-nowrap"
                  >
                    <RiEqualizerLine size={16} />
                    歌词设置
                  </Button>
                </PopoverTrigger>
                <PopoverContent
                  className={clsx(
                    "max-h-[70dvh] w-72 max-w-[calc(100vw-2rem)] overflow-y-auto p-1",
                    currentLineOnly && "fancy-player-popup",
                  )}
                >
                  {settingsContent}
                </PopoverContent>
              </Popover>
            </div>
          </div>
        )}
      </div>
      {chipSlot
        ? createPortal(
            <AlignChip
              portalContainer={playerPortal}
              onSearchLyrics={canSearch ? onOpenSearch : undefined}
              onOpenChange={onControlsOpenChange}
              onCorrectLyrics={canAlign && isAdmin && canCorrect ? () => void handleAlignAction("correct") : undefined}
            />,
            chipSlot,
          )
        : null}
      {canSearch && (
        <LyricsSearchModal isOpen={isSearchOpen} onOpenChange={setIsSearchOpen} onLyricsAdopted={handleLyricsAdopted} />
      )}
      {isAdmin && editor && editor.key === currentKey && (
        <LyricsAlignModal isOpen onOpenChange={open => !open && setEditor(null)} initialLyrics={editor.input} />
      )}
      {isAdmin && correction && correction.target.cacheKey === currentKey && (
        <CorrectionModal subject={correction} onClose={() => setCorrection(null)} />
      )}
      <ReportModal subject={report} onClose={() => setReport(null)} />
    </>
  );
};

export default Lyrics;
