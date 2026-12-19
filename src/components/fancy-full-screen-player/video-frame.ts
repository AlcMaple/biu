import { mix } from "color2k";

import type { LyricLine } from "@/store/lyrics-state";

import {
  type FancyCoverCrop,
  coverCropBounds,
  defaultCoverAspect,
  defaultCoverCrop,
} from "@/common/utils/fancy-player-crop";
import { formatDuration } from "@/common/utils/time";
import { splitFancyLyrics, wrapFancyLyric } from "@/components/lyrics/fancy-lyrics";
import { findActiveIndex } from "@/components/lyrics/playback-clock";
import { fancyVideoHeight as height, fancyVideoWidth as width } from "@shared/fancy-video";

import type { ArtworkPalette } from "./artwork-palette";
import type { createVideoSpectrum } from "./video-spectrum";

import { artworkPoseAt } from "./artwork-motion";

export interface FancyVideoScene {
  title: string;
  artist?: string;
  artworkPath?: string;
  crop?: FancyCoverCrop;
  palette: ArtworkPalette;
  backgroundColor?: string;
  lyricsColor?: string;
  spectrumColor?: string;
  showBackground: boolean;
  showCover: boolean;
  showSpectrum: boolean;
  lyricScale: number;
  lyrics: LyricLine[];
  translations: LyricLine[];
  romaji: LyricLine[];
  offset: number;
}

const bodyFont = '"Segoe UI", "Microsoft YaHei", "Yu Gothic UI", sans-serif';
const titleFont = '"Source Han Serif SC Heavy", STZhongsong, "Songti SC", SimSun, serif';
const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });
const stageX = width * 0.06;
const stageWidth = width * 0.88;
const coverWidth = width * 0.325;
const coverHeight = coverWidth / defaultCoverAspect;
const waveGap = 36;
const waveHeight = 39;
const stageTop = (height - coverHeight - waveGap - waveHeight) / 2;
const stageBottom = height - stageTop;
const infoX = stageX + stageWidth * (0.375 + 0.06);
const infoWidth = stageX + stageWidth - infoX;
const lyricX = infoX + 67;
const lyricWidth = stageX + stageWidth - lyricX;
const lyricHeight = 220;
const lyricCenter = stageBottom - lyricHeight / 2;

type PositionedText = { rows: string[]; font: string; step: number };

function layoutText(
  context: CanvasRenderingContext2D,
  text: string,
  available: number,
  size: number,
  minimum: number,
  family = bodyFont,
  weight = 400,
): PositionedText {
  const setFont = (px: number) => {
    context.font = String(weight) + " " + px + "px " + family;
  };
  setFont(size);
  const lines = text.split("\n");
  const fullWidth = Math.max(1, ...lines.map(line => context.measureText(line).width));
  const fitted = Math.min(size, Math.max(minimum, (size * (available - 2)) / fullWidth));
  setFont(fitted);
  const rows = lines.flatMap(line => {
    if (context.measureText(line).width <= available) return [line];
    const result: string[] = [];
    let row = "";
    for (const { segment } of segmenter.segment(line)) {
      const next = row + segment;
      if (row && context.measureText(next).width > available) {
        result.push(row.trimEnd());
        row = segment.trimStart();
      } else row = next;
    }
    return [...result, row];
  });
  return { rows, font: context.font, step: fitted * 1.25 };
}

function layoutLyric(context: CanvasRenderingContext2D, text: string, size: number, weight = 400): PositionedText {
  context.font = String(weight) + " " + size + "px " + bodyFont;
  const rows = wrapFancyLyric(text, lyricWidth - 2, row => context.measureText(row).width);
  return { rows, font: context.font, step: size * 1.25 };
}

function drawRows(context: CanvasRenderingContext2D, section: PositionedText, x: number, y: number, maxWidth: number) {
  context.font = section.font;
  section.rows.forEach((line, index) => context.fillText(line, x, y + section.step * index, maxWidth));
  return y + section.rows.length * section.step;
}

function drawCard(context: CanvasRenderingContext2D, scene: FancyVideoScene, image: ImageBitmap | undefined) {
  if (!scene.showCover) return;
  context.save();
  context.shadowColor = scene.palette.surface;
  context.shadowBlur = 24;
  context.shadowOffsetY = 11;
  context.fillStyle = scene.palette.control;
  context.beginPath();
  context.roundRect(stageX, stageTop, coverWidth, coverHeight, 26);
  context.fill();
  context.shadowBlur = 0;
  context.clip();
  if (image) {
    const ratio = image.width / image.height;
    const crop = scene.crop ?? defaultCoverCrop(ratio, defaultCoverAspect);
    const frame = coverCropBounds(crop, ratio, defaultCoverAspect);
    context.drawImage(
      image,
      frame.left * image.width,
      frame.top * image.height,
      frame.width * image.width,
      frame.height * image.height,
      stageX,
      stageTop,
      coverWidth,
      coverHeight,
    );
  } else {
    context.textBaseline = "middle";
    context.textAlign = "center";
    context.fillStyle = scene.palette.muted;
    context.font = "64px " + bodyFont;
    context.fillText("♫", stageX + coverWidth / 2, stageTop + coverHeight / 2);
  }
  context.restore();
}

export function createVideoFrame(
  context: CanvasRenderingContext2D,
  scene: FancyVideoScene,
  image: ImageBitmap | undefined,
  duration: number,
) {
  const palette = scene.palette;
  const { lines, credits } = splitFancyLyrics(scene.lyrics);
  const translations = new Map(scene.translations.map(line => [line.time, line.text]));
  const romaji = new Map(scene.romaji.map(line => [line.time, line.text]));
  const groups = new Map<number, string>();
  for (const line of lines) {
    groups.set(line.time, groups.has(line.time) ? groups.get(line.time) + "\n" + line.text : line.text);
  }
  const ink = scene.spectrumColor || palette.spectrum;
  const lineColor = scene.spectrumColor || palette.text;
  const lyricColor = scene.lyricsColor || palette.text;
  const staticCanvas = document.createElement("canvas");
  staticCanvas.width = width;
  staticCanvas.height = height;
  const still = staticCanvas.getContext("2d");
  if (!still) throw new Error("无法创建视频画面");
  still.textBaseline = "top";
  drawCard(still, scene, image);
  still.fillStyle = palette.text;
  still.shadowColor = palette.surface;
  still.shadowBlur = 8;
  still.shadowOffsetY = 2;
  const title = layoutText(still, scene.title, infoWidth, 108, 48, titleFont, 700);
  let y = drawRows(still, title, infoX, stageTop + 67, infoWidth) + 16;
  if (scene.artist) {
    const actor = layoutText(still, scene.artist, infoWidth - 55, 43, 33);
    const first = actor.rows.join(" ");
    still.font = actor.font;
    const chipWidth = Math.min(still.measureText(first).width + 48, infoWidth);
    still.shadowBlur = 0;
    still.fillStyle = palette.accent;
    still.beginPath();
    still.roundRect(infoX, y, chipWidth, 54, 27);
    still.fill();
    still.fillStyle = palette.text;
    still.fillText(first, infoX + 24, y + 6, chipWidth - 48);
    y += 68;
  }
  if (credits.length) {
    still.fillStyle = palette.muted;
    drawRows(still, layoutText(still, credits.join("　"), infoWidth, 31, 21), infoX, y, infoWidth);
  }

  const shade = context.createLinearGradient(0, 0, width, 0);
  shade.addColorStop(0, mix("transparent", palette.surface, 0.12));
  shade.addColorStop(0.33, mix("transparent", palette.surface, palette.scrim * 0.54));
  shade.addColorStop(0.475, mix("transparent", palette.surface, palette.scrim));
  shade.addColorStop(1, mix("transparent", palette.surface, palette.scrim));
  const hScale = (coverWidth * 0.904) / 600;
  const waveInk = context.createLinearGradient(0, 0, 600, 0);
  waveInk.addColorStop(0, mix("transparent", ink, 0));
  waveInk.addColorStop(0.1, lineColor);
  waveInk.addColorStop(0.9, ink);
  waveInk.addColorStop(1, mix("transparent", ink, 0));
  const wash = context.createLinearGradient(0, 3, 0, 41);
  wash.addColorStop(0, mix("transparent", ink, 0.58));
  wash.addColorStop(1, mix("transparent", ink, 0));
  const total = formatDuration(Math.floor(duration));

  let activeTime: number | undefined;
  let caption: { layout: PositionedText; color: string }[] = [];
  return (seconds: number, paths?: ReturnType<ReturnType<typeof createVideoSpectrum>>) => {
    context.fillStyle = scene.backgroundColor || palette.surface;
    context.fillRect(0, 0, width, height);
    if (image && scene.showBackground) {
      const pose = artworkPoseAt(seconds);
      const cover = Math.max(width / image.width, height / image.height);
      const w = image.width * cover;
      const h = image.height * cover;
      context.drawImage(
        image,
        (width - w * pose.scale + (w - width) * pose.pan) / 2,
        (height - h * pose.scale + (h - height) * pose.pan) / 2,
        w * pose.scale,
        h * pose.scale,
      );
    }
    context.fillStyle = shade;
    context.fillRect(0, 0, width, height);
    context.drawImage(staticCanvas, 0, 0);
    context.textBaseline = "top";
    context.font = "34px Consolas, monospace";
    context.fillStyle = palette.text;
    const clockWidth = context.measureText(total).width;
    context.fillText(formatDuration(Math.floor(seconds)).padStart(total.length, " "), infoX, stageTop);
    context.fillStyle = palette.muted;
    context.fillText("/ " + total, infoX + clockWidth + 15, stageTop);

    if (paths) {
      context.save();
      context.translate(stageX + coverWidth * 0.096, stageTop + coverHeight + waveGap - 11);
      context.scale(hScale, 1.14);
      const wave = new Path2D(paths.horizontal);
      context.fillStyle = wash;
      context.fill(wave);
      context.lineCap = "round";
      context.strokeStyle = waveInk;
      context.lineWidth = 2.8;
      context.stroke(wave);
      context.restore();

      context.save();
      context.translate(lyricX - 68, stageBottom - lyricHeight);
      context.scale(1.21, lyricHeight / 210);
      const vertical = new Path2D(paths.vertical);
      context.lineCap = "round";
      context.lineJoin = "round";
      context.strokeStyle = palette.surface;
      context.lineWidth = 7;
      context.stroke(vertical);
      context.strokeStyle = lineColor;
      context.lineWidth = 3.5;
      context.shadowColor = ink;
      context.shadowBlur = paths.glowOpacity * 10;
      context.stroke(vertical);
      context.restore();
    }

    const line = lines[findActiveIndex(lines, 1000 * seconds + scene.offset)];
    if (!line) return;
    if (line.time !== activeTime) {
      activeTime = line.time;
      const translation = translations.get(line.time);
      const romanized = romaji.get(line.time);
      const size = 51 * scene.lyricScale;
      caption = [
        ...(romanized ? [{ layout: layoutLyric(context, romanized, size * 0.68), color: palette.muted }] : []),
        { layout: layoutLyric(context, groups.get(line.time) || "", size, 700), color: lyricColor },
        ...(translation
          ? [
              {
                layout: layoutLyric(context, translation, size * 0.84),
                color: mix(palette.muted, lyricColor, 0.45),
              },
            ]
          : []),
      ];
    }
    const captionHeight = caption.reduce(
      (sum, section) => sum + section.layout.step * section.layout.rows.length + 4,
      -4,
    );
    let top = lyricCenter - captionHeight / 2;
    context.save();
    context.shadowBlur = 6;
    context.shadowColor = palette.surface;
    context.shadowOffsetY = 2;
    for (const section of caption) {
      context.fillStyle = section.color;
      top = drawRows(context, section.layout, lyricX, top, lyricWidth) + 4;
    }
    context.restore();
  };
}
