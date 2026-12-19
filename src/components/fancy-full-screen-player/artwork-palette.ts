import { getContrast, getLuminance, hsla, mix, parseToHsla, toHex } from "color2k";

import platform from "@/platform";

export function artworkScrim(brightest: string, shade: string, text: string) {
  for (let step = 5; step <= 19; step++) {
    const opacity = step / 25;
    if (getContrast(mix(brightest, shade, opacity), text) >= 4.6) return opacity;
  }
  return 0.8;
}

function buildArtworkPalette(source: string, brightest: string) {
  const [hue, saturation] = parseToHsla(source);
  const chroma = saturation < 0.07 ? 0.09 : Math.min(0.68, saturation + 0.2);
  const color = (s: number, l: number) => toHex(hsla(hue, s, l, 1));
  const surface = color(chroma * 0.48, 0.15);
  const text = color(chroma * 0.58, 0.97);
  const muted = color(chroma * 0.5, 0.84);
  const accent =
    [0.37, 0.34, 0.31, 0.28].map(tone => color(chroma, tone)).find(tone => getContrast(tone, text) >= 4.6) ??
    color(chroma, 0.25);
  return {
    surface,
    text,
    muted,
    accent,
    control: color(chroma * 0.6, 0.27),
    focus: color(chroma * 0.8, 0.79),
    spectrum: color(chroma, 0.88),
    scrim: artworkScrim(brightest, surface, muted),
  };
}

export const defaultArtworkPalette = buildArtworkPalette("#7c7380", "#252227");
export type ArtworkPalette = typeof defaultArtworkPalette;

export function paletteFromArtworkPixels(pixels: Uint8ClampedArray): ArtworkPalette {
  let red = 0;
  let green = 0;
  let blue = 0;
  let weight = 0;
  let strongestLight = -1;
  let brightest = "#000000";
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i + 3] < 180) continue;
    const r = pixels[i];
    const g = pixels[i + 1];
    const b = pixels[i + 2];
    const chroma = (Math.max(r, g, b) - Math.min(r, g, b)) / 255;
    const colorWeight = 0.08 + chroma * chroma;
    red += colorWeight * r;
    green += colorWeight * g;
    blue += colorWeight * b;
    weight += colorWeight;
    const color = `rgb(${r}, ${g}, ${b})`;
    const light = getLuminance(color);
    if (light > strongestLight) {
      strongestLight = light;
      brightest = color;
    }
  }
  if (!weight) return defaultArtworkPalette;
  const average = [red, green, blue].map(value => Math.round(value / weight));
  return buildArtworkPalette(`rgb(${average.join(", ")})`, brightest);
}

function sampleArtwork(image: HTMLImageElement) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 28;
  const context = canvas.getContext("2d");
  if (!context) return defaultArtworkPalette;
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return paletteFromArtworkPixels(context.getImageData(0, 0, canvas.width, canvas.height).data);
}

export async function readArtworkPalette(image: HTMLImageElement, path: string): Promise<ArtworkPalette> {
  try {
    return sampleArtwork(image);
  } catch (error) {
    if (!(error instanceof DOMException) || error.name !== "SecurityError") return defaultArtworkPalette;
  }

  // file:// 图片可能污染画布。复用图片册读取本地原图的入口来取色。
  try {
    const bytes = await platform.readFancyPlayerSourceFile(path);
    if (!bytes?.length) return defaultArtworkPalette;
    const buffer = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(buffer).set(bytes);
    const blob = new Blob([buffer], { type: /\.svg$/i.test(path) ? "image/svg+xml" : undefined });
    const url = URL.createObjectURL(blob);
    try {
      const copy = new Image();
      copy.src = url;
      await copy.decode();
      return sampleArtwork(copy);
    } finally {
      URL.revokeObjectURL(url);
    }
  } catch {
    return defaultArtworkPalette;
  }
}
