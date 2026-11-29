import { type CSSProperties, useCallback, useEffect, useId, useRef, useState } from "react";

import { Drawer, DrawerBody, DrawerContent, Popover, PopoverContent, PopoverTrigger, addToast } from "@heroui/react";
import { RiArrowDownSLine, RiImageEditLine, RiPencilLine, RiSettings3Line } from "@remixicon/react";
import clsx from "classnames";
import { animateMini } from "framer-motion";
import { useShallow } from "zustand/shallow";

import { fancyPlayerImageSrc } from "@/common/utils/fancy-player-image";
import { formatDuration } from "@/common/utils/time";
import Empty from "@/components/empty";
import FullScreenPlayerSettingsPanel from "@/components/full-screen-player/settings-panel";
import IconButton from "@/components/icon-button";
import Lyrics from "@/components/lyrics";
import MusicPlayControl from "@/components/music-play-control";
import MusicPlayProgress from "@/components/music-play-progress";
import WindowAction from "@/components/window-action";
import platform, { isElectron, isWeb } from "@/platform";
import { useFancyPlayerImages } from "@/store/fancy-player-images";
import { useFullScreenPlayerSettings } from "@/store/full-screen-player-settings";
import { useLocalFavItemsStore } from "@/store/local-fav-items";
import { useModalStore } from "@/store/modal";
import { usePlayList } from "@/store/play-list";

import CinematicStage from "./cinematic-stage";
import CoverPicker from "./cover-picker";

import "./styles.css";

const appPlatform = platform.getPlatform();
const coverLayers = ["a", "b"] as const;
const coverRestPose = "perspective(1100px) translateY(0px) rotateY(12deg) rotateX(3deg) rotateZ(-4deg)";
const coverFlight = [
  coverRestPose,
  "perspective(1100px) translateY(-18px) rotateY(-7deg) rotateX(-3deg) rotateZ(2deg)",
  "perspective(1100px) translateY(9px) rotateY(6deg) rotateX(5deg) rotateZ(-1deg)",
  coverRestPose,
];

type CoverLayer = (typeof coverLayers)[number];

interface CoverImage {
  path: string;
  aspectRatio: number;
}

const toBgUrl = (path: string) => {
  const src = fancyPlayerImageSrc(path);
  return src ? `url("${src}")` : "";
};

const FancyFullScreenPlayer = () => {
  const isOpen = useModalStore(s => s.isFullScreenPlayerOpen);
  const close = useModalStore(s => s.closeFullScreenPlayer);
  const { playId, list, duration } = usePlayList(
    useShallow(s => ({ playId: s.playId, list: s.list, duration: s.duration })),
  );
  const isPlaying = usePlayList(s => s.isPlaying);
  const [isPageVisible, setIsPageVisible] = useState(!document.hidden);
  const coverSharpenFilterId = useId();
  const isStageRunning = isPlaying && isPageVisible;
  const stageRunningRef = useRef(isStageRunning);
  stageRunningRef.current = isStageRunning;
  const coverFlightRef = useRef<ReturnType<typeof animateMini> | null>(null);

  const bindCoverFlight = useCallback((button: HTMLButtonElement | null) => {
    if (!button?.animate) return;
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const syncMotion = () => {
      coverFlightRef.current?.cancel();
      coverFlightRef.current = reducedMotion.matches
        ? null
        : animateMini(
            button,
            { transform: coverFlight },
            {
              autoplay: stageRunningRef.current,
              duration: 16,
              ease: ["easeInOut", "easeInOut", "easeInOut"],
              repeat: Infinity,
              times: [0, 0.33, 0.66, 1],
            },
          );
    };
    syncMotion();
    reducedMotion.addEventListener("change", syncMotion);
    return () => {
      reducedMotion.removeEventListener("change", syncMotion);
      coverFlightRef.current?.cancel();
      coverFlightRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (isStageRunning) coverFlightRef.current?.play();
    else coverFlightRef.current?.pause();
  }, [isStageRunning]);

  useEffect(() => {
    const updateVisibility = () => setIsPageVisible(!document.hidden);
    document.addEventListener("visibilitychange", updateVisibility);
    return () => document.removeEventListener("visibilitychange", updateVisibility);
  }, []);

  const playItem = list.find(item => item.id === playId);
  const { showLyrics } = useFullScreenPlayerSettings(useShallow(s => ({ showLyrics: s.showLyrics })));
  const getRandomImage = useFancyPlayerImages(s => s.getRandomImage);

  const [{ covers, activeLayer }, setArtwork] = useState<{
    covers: Record<CoverLayer, CoverImage | null>;
    activeLayer: CoverLayer;
  }>({ covers: { a: null, b: null }, activeLayer: "a" });
  const activeCover = covers[activeLayer];
  const activeImage = activeCover?.path || "";
  const activeImageRef = useRef("");
  activeImageRef.current = activeImage;

  const [isUiVisible, setIsUiVisible] = useState(isWeb);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isCoverPickerOpen, setIsCoverPickerOpen] = useState(false);
  const [isLyricsControlOpen, setIsLyricsControlOpen] = useState(false);
  const [isArtistEditOpen, setIsArtistEditOpen] = useState(false);
  const [artistInput, setArtistInput] = useState("");
  const hideUiTimeoutRef = useRef<number | null>(null);
  const prevPlayIdRef = useRef<string | null>(null);
  const preloaderRef = useRef<HTMLImageElement | null>(null);
  const artistInputRef = useRef<HTMLInputElement | null>(null);
  // Enter/Esc 改 isArtistEditOpen 时，紧随其后的 blur 不应再触发保存/重复保存
  const skipBlurSaveRef = useRef(false);

  const cancelCoverLoad = useCallback(() => {
    const image = preloaderRef.current;
    if (!image) return;
    image.onload = null;
    image.onerror = null;
    preloaderRef.current = null;
  }, []);

  const changeCover = useCallback(
    (nextPath: string | null, onError?: () => void) => {
      cancelCoverLoad();
      if (!nextPath || nextPath === activeImageRef.current) return;
      const image = new window.Image();
      image.onload = () => {
        preloaderRef.current = null;
        // 封面和背景共用两层，且只在原图可用时一起切换，避免出现空白。
        const { naturalWidth, naturalHeight } = image;
        const aspectRatio = naturalWidth && naturalHeight ? naturalWidth / naturalHeight : 1;
        setArtwork(artwork => {
          const nextLayer = artwork.activeLayer === "a" ? "b" : "a";
          return {
            covers: { ...artwork.covers, [nextLayer]: { path: nextPath, aspectRatio } },
            activeLayer: nextLayer,
          };
        });
      };
      image.onerror = () => {
        preloaderRef.current = null;
        onError?.();
      };
      preloaderRef.current = image;
      image.src = fancyPlayerImageSrc(nextPath);
    },
    [cancelCoverLoad],
  );

  useEffect(() => {
    if (!playId || (playId === prevPlayIdRef.current && (activeImageRef.current || preloaderRef.current))) return;
    prevPlayIdRef.current = playId;
    changeCover(getRandomImage(activeImageRef.current || undefined));
  }, [isOpen, playId, getRandomImage, changeCover]);

  useEffect(() => cancelCoverLoad, [cancelCoverLoad]);

  useEffect(() => {
    if (!isOpen) setIsCoverPickerOpen(false);
  }, [isOpen]);

  useEffect(() => {
    if (isOpen) setIsUiVisible(true);
  }, [isOpen]);

  useEffect(
    () => () => {
      if (hideUiTimeoutRef.current) window.clearTimeout(hideUiTimeoutRef.current);
    },
    [],
  );

  useEffect(() => {
    if (!isUiVisible && isSettingsOpen) setIsSettingsOpen(false);
    if (!isUiVisible && isArtistEditOpen) setIsArtistEditOpen(false);
  }, [isUiVisible, isSettingsOpen, isArtistEditOpen]);

  useEffect(() => {
    if (isArtistEditOpen) {
      // 进入编辑下一帧聚焦并全选，方便直接覆盖输入
      const t = window.setTimeout(() => {
        artistInputRef.current?.focus();
        artistInputRef.current?.select();
      }, 0);
      return () => window.clearTimeout(t);
    }
  }, [isArtistEditOpen]);

  // 和设置浮层同样处理：歌词控件的浮层开着时不自动收起，并取消已经排上的收起
  const handleLyricsControlOpenChange = (open: boolean) => {
    setIsLyricsControlOpen(open);
    if (open && hideUiTimeoutRef.current) {
      window.clearTimeout(hideUiTimeoutRef.current);
      hideUiTimeoutRef.current = null;
    }
  };

  const scheduleHideUi = (delay: number) => {
    if (isSettingsOpen || isArtistEditOpen || isLyricsControlOpen || isCoverPickerOpen) return;
    if (hideUiTimeoutRef.current) window.clearTimeout(hideUiTimeoutRef.current);
    hideUiTimeoutRef.current = window.setTimeout(() => setIsUiVisible(false), delay);
  };

  const handleMouseEnter = () => {
    if (hideUiTimeoutRef.current) {
      window.clearTimeout(hideUiTimeoutRef.current);
      hideUiTimeoutRef.current = null;
    }
    if (!isUiVisible) setIsUiVisible(true);
  };

  const openCoverPicker = () => {
    handleMouseEnter();
    setIsCoverPickerOpen(true);
  };

  const selectCover = (path: string) => {
    setIsCoverPickerOpen(false);
    changeCover(path, () => addToast({ title: "无法打开这张图片，请检查原文件或选另一张", color: "warning" }));
  };

  const displayArtist = playItem?.customArtist || playItem?.ownerName;

  /**
   * 左侧封面竖排副标：与 "Now Playing" 配对的小字。
   * 用时长（"04:35"）替代之前的歌手 —— 歌手已经在中间权威位置完整显示+可编辑，
   * 这里再显示就是冗余；时长是非重复信息，竖排数字也契合古典唱片封套美学。
   *
   * 优先用 store 里的 duration（audio 元素 loadedmetadata 后写入，本地/在线都有），
   * 退到 playItem.duration（B 站接口返回的静态元数据；本地歌曲此字段为空）。
   */
  const durationSeconds = duration ?? playItem?.duration;
  const verticalDuration = durationSeconds ? formatDuration(durationSeconds) : "";

  const openArtistEditor = () => {
    if (!playItem) return;
    setArtistInput(playItem.customArtist ?? playItem.ownerName ?? "");
    setIsArtistEditOpen(true);
    if (hideUiTimeoutRef.current) {
      window.clearTimeout(hideUiTimeoutRef.current);
      hideUiTimeoutRef.current = null;
    }
    setIsUiVisible(true);
  };

  const commitArtist = () => {
    if (!playItem) return;
    const trimmed = artistInput.trim();
    const next = trimmed || undefined;
    usePlayList.getState().setCustomArtist(playItem.id, next);
    if (playItem.source === "local") {
      useLocalFavItemsStore.getState().setCustomArtistByRid(playItem.id, next);
    }
  };

  const handleSaveArtist = () => {
    skipBlurSaveRef.current = true;
    commitArtist();
    setIsArtistEditOpen(false);
  };

  const handleCancelArtistEdit = () => {
    skipBlurSaveRef.current = true;
    setIsArtistEditOpen(false);
  };

  const handleArtistInputBlur = () => {
    if (skipBlurSaveRef.current) {
      skipBlurSaveRef.current = false;
      return;
    }
    commitArtist();
    setIsArtistEditOpen(false);
  };

  if (!playItem) return null;

  return (
    <Drawer
      isOpen={isOpen}
      onClose={close}
      placement="bottom"
      size="full"
      radius="none"
      isDismissable={false}
      hideCloseButton
    >
      <DrawerContent
        className="dark relative h-full overflow-hidden bg-black"
        style={{
          cursor: isUiVisible ? "auto" : "none",
          // 覆盖 HeroUI 主色为白色，使按钮/控件与精美播放器白色风格一致
          ["--heroui-primary" as any]: "0 0% 100%",
          ["--heroui-primary-foreground" as any]: "0 0% 0%",
        }}
      >
        {onClose =>
          !isOpen ? (
            <Empty />
          ) : (
            <DrawerBody
              data-motion={isStageRunning ? "playing" : "paused"}
              className="fancy-player relative flex flex-col gap-0 overflow-hidden bg-transparent p-0 text-white select-none"
              onMouseEnter={isWeb ? undefined : handleMouseEnter}
              onMouseLeave={isWeb ? undefined : () => scheduleHideUi(3000)}
              onMouseMove={
                isWeb
                  ? undefined
                  : () => {
                      if (!isUiVisible) setIsUiVisible(true);
                      scheduleHideUi(3000);
                    }
              }
            >
              <svg aria-hidden className="pointer-events-none absolute size-0">
                <defs>
                  <filter id={coverSharpenFilterId} colorInterpolationFilters="sRGB">
                    <feConvolveMatrix order={3} kernelMatrix="0 -.14 0 -.14 1.56 -.14 0 -.14 0" preserveAlpha />
                  </filter>
                </defs>
              </svg>

              {coverLayers.map(layer => (
                <div
                  key={layer}
                  aria-hidden
                  className="pointer-events-none fixed inset-0 z-0"
                  style={{ opacity: activeLayer === layer ? 1 : 0, transition: "opacity 1200ms ease" }}
                >
                  <div
                    className="fancy-player-background absolute inset-0 bg-cover bg-center"
                    style={{ backgroundImage: toBgUrl(covers[layer]?.path || "") }}
                  />
                </div>
              ))}

              {/* 黑色半透明遮罩 */}
              <div
                aria-hidden
                className="pointer-events-none fixed inset-0 z-[1]"
                style={{
                  background:
                    "linear-gradient(90deg, rgba(0,0,0,0.60), rgba(0,0,0,0.72) 60%), linear-gradient(0deg, rgba(0,0,0,0.35), transparent 35%)",
                }}
              />

              <div className="fancy-player-atmosphere" aria-hidden>
                <div className="fancy-player-aura fancy-player-aura-warm" />
                <div className="fancy-player-aura fancy-player-aura-cool" />
              </div>

              <CinematicStage running={isStageRunning} />

              {/* 主舞台 */}
              <div className="fancy-player-layout relative z-10 flex h-full w-full flex-col px-[5%] pt-8">
                {/* ── Header ── */}
                <header className="mb-4 flex shrink-0 items-center justify-between gap-4">
                  <div
                    className={clsx(
                      "window-no-drag flex min-w-0 items-center space-x-2 transition-opacity duration-200 [&>button]:shrink-0",
                      isUiVisible ? "opacity-100" : "pointer-events-none opacity-0",
                    )}
                  >
                    <IconButton title="关闭" onPress={onClose}>
                      <RiArrowDownSLine size={28} />
                    </IconButton>
                    <span
                      className="fancy-player-header-title min-w-0 truncate text-white/90 select-none"
                      title={playItem.pageTitle || playItem.title}
                      style={{ fontFamily: "Georgia, 'Noto Serif', serif" }}
                    >
                      {playItem.pageTitle || playItem.title}
                    </span>
                    <Popover
                      isOpen={isSettingsOpen && isUiVisible}
                      onOpenChange={open => {
                        setIsSettingsOpen(open);
                        if (open) {
                          if (hideUiTimeoutRef.current) {
                            window.clearTimeout(hideUiTimeoutRef.current);
                            hideUiTimeoutRef.current = null;
                          }
                          setIsUiVisible(true);
                        }
                      }}
                      placement="bottom-start"
                    >
                      <PopoverTrigger>
                        <IconButton title="设置" tooltip="设置">
                          <RiSettings3Line size={22} />
                        </IconButton>
                      </PopoverTrigger>
                      <PopoverContent className="p-4">
                        <FullScreenPlayerSettingsPanel isUiVisible={isUiVisible} />
                      </PopoverContent>
                    </Popover>
                  </div>
                  <div className="window-no-drag shrink-0">
                    {isElectron && (appPlatform === "linux" || appPlatform === "windows") && isUiVisible && (
                      <WindowAction />
                    )}
                  </div>
                </header>

                {/* ── Main（flex-grow 撑满中间区域）── */}
                <main className="flex min-h-0 flex-grow items-center justify-between">
                  {/* 左侧：专辑卡片（与背景图同一张图） */}
                  <div className="flex w-1/2 min-w-0 items-center justify-start">
                    <div
                      className="fancy-player-artwork relative"
                      style={{ "--cover-ratio": activeCover?.aspectRatio ?? 1 } as CSSProperties}
                    >
                      <div className="fancy-player-orbit" aria-hidden />
                      <div className="fancy-player-orbit fancy-player-orbit-inner" aria-hidden />

                      <button
                        ref={bindCoverFlight}
                        type="button"
                        aria-label="更换封面"
                        aria-haspopup="dialog"
                        aria-expanded={isCoverPickerOpen}
                        onClick={openCoverPicker}
                        className={clsx(
                          "fancy-player-cover window-no-drag group/cover focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-amber-100",
                          isUiVisible ? "cursor-pointer" : "cursor-none",
                        )}
                      >
                        {/* 两层保留各自的原图比例，横竖图淡入淡出时可以各自显示完整画面。 */}
                        {coverLayers.map(layer => {
                          const cover = covers[layer];
                          return (
                            <span
                              key={layer}
                              className="fancy-player-cover-face"
                              style={
                                {
                                  "--cover-ratio": cover?.aspectRatio ?? 1,
                                  opacity: cover && activeLayer === layer ? 1 : 0,
                                } as CSSProperties
                              }
                            >
                              {cover && (
                                <img
                                  alt=""
                                  src={fancyPlayerImageSrc(cover.path)}
                                  className="size-full object-contain"
                                  style={{ filter: `url("#${coverSharpenFilterId}")` }}
                                  draggable={false}
                                />
                              )}
                            </span>
                          );
                        })}
                        {!activeCover && (
                          <span className="fancy-player-cover-face grid place-items-center bg-white/10 text-6xl text-white/30">
                            ♪
                          </span>
                        )}
                        <span
                          aria-hidden
                          className={clsx(
                            "absolute right-3 bottom-3 z-10 flex items-center gap-1.5 rounded-full border border-white/20 bg-black/65 px-2.5 py-1.5 text-xs leading-none whitespace-nowrap text-white transition-opacity duration-200 group-focus-visible/cover:opacity-100",
                            isUiVisible ? "opacity-100" : "opacity-0",
                          )}
                        >
                          <RiImageEditLine size={14} />
                          更换封面
                        </span>
                      </button>

                      {/* 竖排装饰文字 */}
                      <div
                        className="fancy-player-duration absolute top-1/2 flex -translate-y-1/2 flex-col items-center"
                        style={{ writingMode: "vertical-rl", textOrientation: "mixed" }}
                      >
                        <span className="mb-4 text-[9px] tracking-[0.4em] text-white/50 uppercase xl:text-[10px]">
                          Now Playing
                        </span>
                        <span
                          className="text-xl text-white/80 italic xl:text-2xl"
                          style={{ fontFamily: "Georgia, 'Noto Serif', serif" }}
                        >
                          {verticalDuration || "—"}
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* 右侧：歌曲信息 + 歌词 */}
                  <div className="fancy-player-info flex h-full min-h-0 w-1/2 min-w-0 flex-col justify-center pl-8 xl:pl-12">
                    {/* 标题 & 作者 */}
                    <div className="fancy-player-metadata shrink-0">
                      <div className="fancy-player-eyebrow">
                        <span className="fancy-player-status-dot" aria-hidden />
                        {isPlaying ? "正在播放" : "已暂停"}
                        <span className="fancy-player-eyebrow-line" aria-hidden />
                      </div>
                      <h1
                        className="fancy-player-title mb-3 text-white"
                        title={playItem.pageTitle || playItem.title}
                        style={{
                          fontFamily: "Georgia, 'Noto Serif', serif",
                        }}
                      >
                        {playItem.pageTitle || playItem.title}
                      </h1>
                      <div className="flex min-w-0 items-center gap-3">
                        <div className="h-px w-6 shrink-0 bg-white/40" />
                        {isArtistEditOpen ? (
                          <input
                            ref={artistInputRef}
                            type="text"
                            value={artistInput}
                            onChange={e => setArtistInput(e.target.value)}
                            onBlur={handleArtistInputBlur}
                            onKeyDown={e => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                handleSaveArtist();
                              } else if (e.key === "Escape") {
                                e.preventDefault();
                                handleCancelArtistEdit();
                              }
                            }}
                            placeholder="输入歌手名"
                            spellCheck={false}
                            className="fancy-player-artist w-full min-w-0 border-b border-white/50 bg-black/20 pb-1 text-white/90 caret-white outline-none placeholder:text-white/70"
                            style={{ fontFamily: "Georgia, 'Noto Serif', serif" }}
                          />
                        ) : (
                          <button
                            type="button"
                            onClick={openArtistEditor}
                            className="group/artist flex min-w-0 items-center gap-2 border-b border-transparent pb-1"
                            title={isWeb ? undefined : displayArtist ? "编辑歌手" : "添加歌手"}
                          >
                            <span
                              className="fancy-player-artist text-white/90"
                              style={{ fontFamily: "Georgia, 'Noto Serif', serif" }}
                            >
                              {displayArtist || "添加歌手"}
                            </span>
                            <RiPencilLine
                              size={13}
                              className={clsx(
                                "shrink-0 text-white/80",
                                isWeb ? "opacity-100" : "opacity-0 transition-opacity group-hover/artist:opacity-100",
                              )}
                            />
                          </button>
                        )}
                      </div>
                    </div>

                    {/* 歌词 */}
                    {showLyrics && (
                      <div className="fancy-player-lyrics min-h-0 overflow-hidden">
                        <Lyrics
                          color="#ffffff"
                          centered={false}
                          showControls={isUiVisible}
                          stableTypography
                          onControlsOpenChange={handleLyricsControlOpenChange}
                        />
                      </div>
                    )}
                  </div>
                </main>

                {/* ── Footer ── */}
                <footer className="mt-auto flex shrink-0 flex-col pb-2 xl:pb-4">
                  {/* 进度条行 */}
                  <div className="mb-4 flex w-full items-center gap-6 xl:mb-6">
                    <MusicPlayProgress className="w-full" trackClassName="h-[2px]" />
                  </div>

                  {/* 控制按钮 —— 玻璃胶囊，max-w-md，与 HTML 一致 */}
                  <div className="mx-auto mb-2 flex w-full max-w-md items-center justify-center">
                    <div
                      className="fancy-player-controls flex w-full items-center justify-center rounded-full border border-white/20 px-12 py-2 shadow-xl xl:py-3"
                      style={{
                        background: "rgba(15,18,25,0.78)",
                        backdropFilter: "blur(24px)",
                        WebkitBackdropFilter: "blur(24px)",
                      }}
                    >
                      <MusicPlayControl />
                    </div>
                  </div>
                </footer>
              </div>

              {/* ══ 右下角装饰细线（取消大字以避免与中间标题/歌手信息重复）══ */}
              <div
                aria-hidden
                className="pointer-events-none fixed right-12 bottom-20 z-0 flex flex-col items-end opacity-60 xl:bottom-24"
              >
                <div className="h-[80px] w-px bg-white xl:h-[100px]" />
              </div>
              <CoverPicker
                current={activeImage}
                isOpen={isCoverPickerOpen}
                onClose={() => setIsCoverPickerOpen(false)}
                onSelect={selectCover}
              />
            </DrawerBody>
          )
        }
      </DrawerContent>
    </Drawer>
  );
};

export default FancyFullScreenPlayer;
