import type { CSSProperties } from "react";

export interface FancyCoverCrop {
  x: number;
  y: number;
  zoom: number;
}

export const defaultCoverAspect = 1.046;
export const maxCoverZoom = 3;

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const defaultY = (sourceAspect: number) => (sourceAspect < 1 / 1.2 ? 0.4 : 0.5);

export function coverCropBounds(crop: FancyCoverCrop, sourceAspect: number, frameAspect: number) {
  const width = Math.min(1, frameAspect / sourceAspect) / crop.zoom;
  const height = Math.min(1, sourceAspect / frameAspect) / crop.zoom;
  return {
    left: clamp(crop.x - width / 2, 0, 1 - width),
    top: clamp(crop.y - height / 2, 0, 1 - height),
    width,
    height,
  };
}

export function defaultCoverCrop(sourceAspect: number, frameAspect: number): FancyCoverCrop {
  const base = { x: 0.5, y: 0.5, zoom: 1 };
  const { height } = coverCropBounds(base, sourceAspect, frameAspect);
  return { ...base, y: height / 2 + (1 - height) * defaultY(sourceAspect) };
}

export function coverCropStyle(
  crop: FancyCoverCrop | undefined,
  sourceAspect: number,
  frameAspect: number,
): CSSProperties {
  if (!crop) return { objectPosition: defaultY(sourceAspect) === 0.4 ? "50% 40%" : "center" };
  const { left, top, width, height } = coverCropBounds(crop, sourceAspect, frameAspect);
  const percent = (offset: number, size: number) => (size >= 1 ? 50 : (offset / (1 - size)) * 100);
  const position = `${percent(left, width)}% ${percent(top, height)}%`;
  return { objectPosition: position, transformOrigin: position, transform: `scale(${crop.zoom})` };
}
