import { type CSSProperties, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { Drawer, DrawerBody, DrawerContent, Popover, PopoverContent, PopoverTrigger, addToast } from "@heroui/react";
import { RiArrowDownSLine, RiImageEditLine, RiMusic2Line, RiPencilLine, RiSettings3Line } from "@remixicon/react";
import { useShallow } from "zustand/shallow";

import type { FancyVideoSource } from "@shared/fancy-video";

import { hexToHsl, isHex } from "@/common/utils/color";
import { type FancyCoverCrop, coverCropStyle, defaultCoverAspect } from "@/common/utils/fancy-player-crop";
import { fancyPlayerImageSrc } from "@/common/utils/fancy-player-image";
import { parseDuration } from "@/common/utils/time";
import Empty from "@/components/empty";
import FullScreenPlayerSettingsPanel from "@/components/full-screen-player/settings-panel";
import IconButton from "@/components/icon-button";
import Lyrics from "@/components/lyrics";
import { lyricsCacheKey } from "@/components/lyrics/alignment";
import MusicPlayControl from "@/components/music-play-control";
import WindowAction from "@/components/window-action";
import platform, { isElectron } from "@/platform";
import { useFancyPlayerImages } from "@/store/fancy-player-images";
import { useFullScreenPlayerSettings } from "@/store/full-screen-player-settings";
import { useLocalFavItemsStore } from "@/store/local-fav-items";
import { useModalStore } from "@/store/modal";
import { type PlayData, usePlayList } from "@/store/play-list";

import ArtworkBackground from "./artwork-background";
import { type ArtworkPalette, artworkScrim, defaultArtworkPalette, readArtworkPalette } from "./artwork-palette";
import PlayerSpectrum from "./cinematic-stage";
import CoverPicker from "./cover-picker";
import { FancyPlaybackSeek, FancyPlaybackTime } from "./playback-position";
import FancyVideoExport from "./video-export";

import "./styles.css";

const appPlatform = platform.getPlatform();
const coverLayers = ["a", "b"] as const;
type CoverLayer = (typeof coverLayers)[number];

interface CoverImage {
  path: string;
  aspect: number;
  palette: ArtworkPalette;
}

const fitTitle = (title: string) => {
  const ems = [...title].reduce(
    (width, char) => width + (!char.trim() ? 0.3 : (char.codePointAt(0) ?? 0) > 0x024f ? 1 : 0.62),
    0,
  );
  return `${100 / Math.max(7.1, ems * 0.58)}cqw`;
};

function videoSource(item: PlayData): FancyVideoSource | undefined {
  if (item.source === "local") return item.audioUrl ? { kind: "local", audioUrl: item.audioUrl } : undefined;
  if (item.type === "audio" && item.sid) return { kind: "music", sid: item.sid };
  if (item.bvid && item.cid)
    return { kind: "video", bvid: item.bvid, cid: String(item.cid), bandwidth: item.audioBandwidth };
  return undefined;
}

const FancyFullScreenPlayer = () => {
  const isOpen = useModalStore(s => s.isFullScreenPlayerOpen);
  const close = useModalStore(s => s.closeFullScreenPlayer);
  const { playItem, duration, isPlaying } = usePlayList(
    useShallow(s => ({
      playItem: s.list.find(item => item.id === s.playId),
      duration: s.duration,
      isPlaying: s.isPlaying,
    })),
  );
  const playId = playItem?.id;
  const title = playItem?.pageTitle || playItem?.title || "";
  const durationSeconds = parseDuration(playItem?.duration) ?? parseDuration(duration);
  const displayArtist = playItem?.customArtist || playItem?.ownerName;
  const {
    showLyrics,
    showFancySpectrum,
    showCover,
    showBlurredBackground,
    spectrumColor,
    lyricsColor,
    backgroundColor,
  } = useFullScreenPlayerSettings(
    useShallow(s => ({
      showLyrics: s.showLyrics,
      showFancySpectrum: s.showFancySpectrum,
      showCover: s.showCover,
      showBlurredBackground: s.showBlurredBackground,
      spectrumColor: s.spectrumColor,
      lyricsColor: s.lyricsColor,
      backgroundColor: s.backgroundColor,
    })),
  );
  const images = useFancyPlayerImages(s => s.images);
  const coverCrops = useFancyPlayerImages(s => s.coverCrops);
  const getRandomImage = useFancyPlayerImages(s => s.getRandomImage);
  const [isPageVisible, setIsPageVisible] = useState(!document.hidden);
  const isStageRunning = isPlaying && isPageVisible;

  const [{ covers, activeLayer }, setArtwork] = useState<{
    covers: Record<CoverLayer, CoverImage | null>;
    activeLayer: CoverLayer;
  }>({ covers: { a: null, b: null }, activeLayer: "a" });
  const activeCover = covers[activeLayer];
  const activeImage = activeCover?.path || "";
  const palette = activeCover?.palette ?? defaultArtworkPalette;
  const themeStyle = {
    "--fancy-cover-aspect": defaultCoverAspect,
    "--fancy-surface": palette.surface,
    "--fancy-text": palette.text,
    "--fancy-muted": palette.muted,
    "--fancy-accent": palette.accent,
    "--fancy-control": palette.control,
    "--fancy-focus": palette.focus,
    "--fancy-spectrum": palette.spectrum,
    "--heroui-primary": hexToHsl(palette.accent),
    "--heroui-primary-foreground": hexToHsl(palette.text),
    "--heroui-focus": hexToHsl(palette.focus),
  } as CSSProperties;
  const solidBackground = !showBlurredBackground && isHex(backgroundColor) ? backgroundColor : undefined;
  const scrim = solidBackground ? artworkScrim(solidBackground, palette.surface, palette.muted) : palette.scrim;
  const displayedLyricColor = lyricsColor && !/^#(?:fff|ffffff)$/i.test(lyricsColor) ? lyricsColor : undefined;
  const activeImageRef = useRef("");
  activeImageRef.current = activeImage;
  const lastTrackRef = useRef<string>(undefined);
  const preloaderRef = useRef<HTMLImageElement | null>(null);

  const [isUiVisible, setIsUiVisible] = useState(true);
  const [panel, setPanel] = useState<HTMLDivElement | null>(null);
  const [coverFrame, setCoverFrame] = useState<HTMLDivElement | null>(null);
  const [coverAspect, setCoverAspect] = useState(defaultCoverAspect);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isCoverPickerOpen, setIsCoverPickerOpen] = useState(false);
  const [isLyricsControlOpen, setIsLyricsControlOpen] = useState(false);
  const [artistEdit, setArtistEdit] = useState<{ playId: string; value: string } | null>(null);
  const isArtistEditOpen = artistEdit !== null && artistEdit.playId === playId;
  const artistInputRef = useRef<HTMLInputElement | null>(null);
  const skipBlurSaveRef = useRef(false);
  const hideUiTimeoutRef = useRef<number | null>(null);

  const cancelCoverLoad = useCallback(() => {
    const image = preloaderRef.current;
    if (!image) return;
    image.onload = null;
    image.onerror = null;
    preloaderRef.current = null;
  }, []);

  const changeCover = useCallback(
    (
      candidates: (string | null | undefined)[],
      { onError, onReady }: { onError?: () => void; onReady?: (path: string) => void } = {},
    ) => {
      cancelCoverLoad();
      const paths = [...new Set(candidates.filter((path): path is string => Boolean(path)))];
      const load = (index: number) => {
        const path = paths[index];
        if (!path) {
          onError?.();
          return;
        }
        if (path === activeImageRef.current) {
          onReady?.(path);
          return;
        }
        const image = new window.Image();
        image.referrerPolicy = "no-referrer";
        image.onload = async () => {
          const palette = await readArtworkPalette(image, path);
          if (preloaderRef.current !== image) return;
          preloaderRef.current = null;
          const aspect = image.naturalWidth / image.naturalHeight;
          if (!Number.isFinite(aspect) || aspect <= 0 || !useFancyPlayerImages.getState().images.includes(path)) {
            load(index + 1);
            return;
          }
          // 卡片和背景只在同一张原图可用后一起切换。
          setArtwork(artwork => {
            const nextLayer = artwork.activeLayer === "a" ? "b" : "a";
            return {
              covers: { ...artwork.covers, [nextLayer]: { path, aspect, palette } },
              activeLayer: nextLayer,
            };
          });
          onReady?.(path);
        };
        image.onerror = () => {
          preloaderRef.current = null;
          load(index + 1);
        };
        preloaderRef.current = image;
        image.src = fancyPlayerImageSrc(path);
      };
      load(0);
    },
    [cancelCoverLoad],
  );

  useEffect(() => {
    if (!playId) return;
    const changedTrack = lastTrackRef.current !== playId;
    lastTrackRef.current = playId;
    const activePath = activeImageRef.current;
    if (!changedTrack && images.includes(activePath)) return;
    const first = getRandomImage(activePath || undefined);
    const remaining = images.filter(path => path !== first && path !== activePath);
    changeCover([first, ...remaining, images.includes(activePath) ? activePath : null], {
      onError: () => {
        if (!activeImageRef.current) return;
        setArtwork(artwork => {
          const nextLayer = artwork.activeLayer === "a" ? "b" : "a";
          return { covers: { ...artwork.covers, [nextLayer]: null }, activeLayer: nextLayer };
        });
      },
    });
  }, [playId, images, isOpen, getRandomImage, changeCover]);

  useEffect(() => cancelCoverLoad, [cancelCoverLoad]);

  useLayoutEffect(() => {
    if (!coverFrame) return;
    const measure = (width: number, height: number) => {
      if (width > 0 && height > 0) setCoverAspect(width / height);
    };
    const { width, height } = coverFrame.getBoundingClientRect();
    measure(width, height);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => measure(entry.contentRect.width, entry.contentRect.height));
    observer.observe(coverFrame);
    return () => observer.disconnect();
  }, [coverFrame]);

  useEffect(() => {
    const updateVisibility = () => setIsPageVisible(!document.hidden);
    document.addEventListener("visibilitychange", updateVisibility);
    return () => document.removeEventListener("visibilitychange", updateVisibility);
  }, []);

  const cancelHideUi = useCallback(() => {
    if (hideUiTimeoutRef.current === null) return;
    window.clearTimeout(hideUiTimeoutRef.current);
    hideUiTimeoutRef.current = null;
  }, []);

  useEffect(() => {
    cancelHideUi();
    if (isOpen) {
      setIsUiVisible(true);
    } else {
      setIsCoverPickerOpen(false);
      setIsSettingsOpen(false);
      setIsLyricsControlOpen(false);
      setArtistEdit(null);
    }
    return cancelHideUi;
  }, [isOpen, cancelHideUi]);

  useEffect(() => {
    if (!showLyrics) setIsLyricsControlOpen(false);
  }, [showLyrics]);

  useEffect(() => {
    if (!isArtistEditOpen) return;
    const id = window.setTimeout(() => {
      artistInputRef.current?.focus();
      artistInputRef.current?.select();
    }, 0);
    return () => window.clearTimeout(id);
  }, [isArtistEditOpen]);

  const revealUi = () => {
    cancelHideUi();
    setIsUiVisible(true);
  };

  const scheduleHideUi = () => {
    if (isSettingsOpen || isArtistEditOpen || isLyricsControlOpen || isCoverPickerOpen) return;
    cancelHideUi();
    hideUiTimeoutRef.current = window.setTimeout(() => setIsUiVisible(false), 3000);
  };

  const openCoverPicker = () => {
    revealUi();
    setIsCoverPickerOpen(true);
  };

  const selectCover = (path: string, crop?: FancyCoverCrop | null) => {
    if (!playId) return;
    setIsCoverPickerOpen(false);
    changeCover([path], {
      onError: () => addToast({ title: "无法打开这张图片，请检查原文件或选另一张", color: "warning" }),
      onReady: loaded => {
        if (crop !== undefined) useFancyPlayerImages.getState().setCoverCrop(loaded, crop);
      },
    });
  };

  const openArtistEditor = () => {
    if (!playItem) return;
    skipBlurSaveRef.current = false;
    setArtistEdit({ playId: playItem.id, value: playItem.customArtist ?? playItem.ownerName ?? "" });
    revealUi();
  };

  const commitArtist = () => {
    if (!artistEdit || artistEdit.playId !== usePlayList.getState().playId) return;
    const next = artistEdit.value.trim() || undefined;
    usePlayList.getState().setCustomArtist(artistEdit.playId, next);
    if (playItem?.source === "local") useLocalFavItemsStore.getState().setCustomArtistByRid(artistEdit.playId, next);
  };

  const finishArtistEdit = (save: boolean) => {
    skipBlurSaveRef.current = true;
    if (save) commitArtist();
    setArtistEdit(null);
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
      <DrawerContent className="dark relative h-full overflow-hidden bg-black" style={themeStyle}>
        {onClose =>
          !isOpen ? (
            <Empty />
          ) : (
            <DrawerBody
              data-motion={isStageRunning ? "playing" : "paused"}
              data-controls-visible={isUiVisible}
              className="fancy-player relative flex flex-col gap-0 overflow-hidden p-0 select-none"
              style={{ backgroundColor: solidBackground, "--fancy-scrim": scrim } as CSSProperties}
              onMouseEnter={revealUi}
              onMouseLeave={scheduleHideUi}
              onMouseMove={() => {
                if (!isUiVisible) setIsUiVisible(true);
                scheduleHideUi();
              }}
            >
              <div ref={setPanel} className="contents" />
              {showBlurredBackground &&
                coverLayers.map(layer => {
                  const artwork = covers[layer];
                  if (!artwork) return null;
                  const backgroundImage = `url("${fancyPlayerImageSrc(artwork.path)}")`;
                  return (
                    <div
                      key={layer}
                      className="fancy-player-background-layer"
                      aria-hidden="true"
                      style={
                        {
                          "--fancy-surface": artwork.palette.surface,
                          "--fancy-scrim": artwork.palette.scrim,
                          "--fancy-image-aspect": artwork.aspect,
                          opacity: activeLayer === layer ? 1 : 0,
                        } as CSSProperties
                      }
                    >
                      <ArtworkBackground
                        key={artwork.path}
                        backgroundImage={backgroundImage}
                        running={isStageRunning && activeLayer === layer}
                      />
                      <div className="fancy-player-shade" />
                    </div>
                  );
                })}
              {solidBackground && <div className="fancy-player-shade" aria-hidden="true" />}

              <header className="fancy-player-header fancy-player-chrome window-no-drag">
                <IconButton title="关闭" onPress={onClose} className="fancy-player-chrome-button">
                  <RiArrowDownSLine size={28} />
                </IconButton>
                <div className="flex items-center gap-2">
                  {isElectron && (
                    <FancyVideoExport
                      source={videoSource(playItem)}
                      lyricsKey={lyricsCacheKey(playItem) ?? undefined}
                      showLyrics={showLyrics}
                      theme={themeStyle}
                      cover={{
                        title,
                        artist: displayArtist,
                        artworkPath: activeImage || undefined,
                        crop: coverCrops[activeImage],
                        palette: activeCover?.palette ?? defaultArtworkPalette,
                        backgroundColor: solidBackground,
                        showBackground: showBlurredBackground,
                        showCover: showCover || playItem.source === "local",
                        showSpectrum: showFancySpectrum,
                        spectrumColor: spectrumColor === "currentColor" ? undefined : spectrumColor,
                        lyricsColor: displayedLyricColor,
                      }}
                    />
                  )}
                  <Popover
                    isOpen={isSettingsOpen}
                    portalContainer={panel ?? undefined}
                    shouldCloseOnBlur={false}
                    onOpenChange={open => {
                      setIsSettingsOpen(open);
                      if (open) revealUi();
                    }}
                    placement="bottom-end"
                  >
                    <PopoverTrigger>
                      <IconButton title="设置" className="fancy-player-chrome-button">
                        <RiSettings3Line size={22} />
                      </IconButton>
                    </PopoverTrigger>
                    <PopoverContent className="fancy-player-popup p-4">
                      <FullScreenPlayerSettingsPanel
                        fancy
                        fancyColors={{ lyrics: displayedLyricColor ?? palette.text, spectrum: palette.spectrum }}
                        isUiVisible={isUiVisible}
                      />
                    </PopoverContent>
                  </Popover>
                  {isElectron && (appPlatform === "linux" || appPlatform === "windows") && <WindowAction />}
                </div>
              </header>

              <div className="fancy-player-layout">
                <main className="fancy-player-stage" style={{ "--fancy-title-fit": fitTitle(title) } as CSSProperties}>
                  <div ref={setCoverFrame} className="fancy-player-artwork">
                    <button
                      type="button"
                      aria-label="更换封面"
                      aria-haspopup="dialog"
                      aria-expanded={isCoverPickerOpen}
                      hidden={!showCover && playItem.source !== "local"}
                      onClick={openCoverPicker}
                      className="fancy-player-cover window-no-drag"
                    >
                      {coverLayers.map(layer => {
                        const cover = covers[layer];
                        return (
                          <span
                            key={layer}
                            className="fancy-player-cover-face"
                            style={{ opacity: cover && activeLayer === layer ? 1 : 0 }}
                          >
                            {cover && (
                              <img
                                alt=""
                                src={fancyPlayerImageSrc(cover.path)}
                                referrerPolicy="no-referrer"
                                className="size-full object-cover"
                                style={coverCropStyle(coverCrops[cover.path], cover.aspect, coverAspect)}
                                draggable={false}
                              />
                            )}
                          </span>
                        );
                      })}
                      {!activeCover && (
                        <span className="fancy-player-cover-placeholder" aria-hidden="true">
                          <RiMusic2Line size={56} />
                        </span>
                      )}
                      <span className="fancy-player-cover-hint fancy-player-chrome" aria-hidden="true">
                        <RiImageEditLine size={14} />
                        更换封面
                      </span>
                    </button>
                  </div>

                  <div className="fancy-player-info">
                    <FancyPlaybackTime duration={durationSeconds} />
                    <h1 className="fancy-player-title" title={title}>
                      {title}
                    </h1>
                    <div className="fancy-player-artist-row">
                      {isArtistEditOpen ? (
                        <input
                          ref={artistInputRef}
                          type="text"
                          aria-label="输入歌手名"
                          value={artistEdit.value}
                          onChange={event => setArtistEdit({ ...artistEdit, value: event.target.value })}
                          onBlur={() => {
                            if (!skipBlurSaveRef.current) commitArtist();
                            setArtistEdit(null);
                          }}
                          onKeyDown={event => {
                            if (event.key === "Enter" || event.key === "Escape") {
                              event.preventDefault();
                              event.stopPropagation();
                              finishArtistEdit(event.key === "Enter");
                            }
                          }}
                          placeholder="输入歌手名"
                          spellCheck={false}
                          className="fancy-player-artist fancy-player-artist-input window-no-drag"
                        />
                      ) : (
                        <button
                          type="button"
                          aria-label={displayArtist ? `编辑歌手 ${displayArtist}` : "添加歌手"}
                          title={displayArtist || undefined}
                          onClick={openArtistEditor}
                          className="fancy-player-artist window-no-drag"
                        >
                          <span>{displayArtist || "添加歌手"}</span>
                          <RiPencilLine
                            size={16}
                            className="fancy-player-artist-edit fancy-player-chrome"
                            aria-hidden="true"
                          />
                        </button>
                      )}
                    </div>

                    {showLyrics && (
                      <Lyrics
                        color={displayedLyricColor}
                        showControls
                        currentLineOnly
                        controlsPortalContainer={panel ?? undefined}
                        onControlsOpenChange={open => {
                          setIsLyricsControlOpen(open);
                          if (open) revealUi();
                        }}
                      />
                    )}
                  </div>

                  <FancyPlaybackSeek duration={durationSeconds} showSpectrum={showFancySpectrum} />
                  {showFancySpectrum && <PlayerSpectrum key={playId} running={isStageRunning} color={spectrumColor} />}
                </main>
              </div>

              <footer className="fancy-player-footer fancy-player-chrome window-no-drag" aria-label="播放控制">
                <MusicPlayControl appearance="fancy" />
              </footer>
              <CoverPicker
                current={activeImage}
                coverAspect={coverAspect}
                themeStyle={themeStyle}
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
