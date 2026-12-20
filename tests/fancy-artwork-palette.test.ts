import { getContrast, mix, parseToHsla } from "color2k";
import { expect, it } from "vitest";

import { artworkScrim, paletteFromArtworkPixels } from "@/components/fancy-full-screen-player/artwork-palette";

it("retains an artwork's chromatic color even when white occupies much of the frame", () => {
  const blue = paletteFromArtworkPixels(new Uint8ClampedArray([255, 255, 255, 255, 37, 126, 229, 255]));
  const warm = paletteFromArtworkPixels(new Uint8ClampedArray([223, 104, 90, 255]));
  const [blueHue] = parseToHsla(blue.accent);
  const [warmHue] = parseToHsla(warm.accent);
  expect(blueHue).toBeGreaterThan(190);
  expect(blueHue).toBeLessThan(250);
  expect(warmHue).toBeLessThan(40);
  expect(blue.scrim).toBeGreaterThan(warm.scrim);
});

it.each(["#ffffff", "#fff500", "#27bcff", "#343039"])("keeps controls and secondary text legible over %s", color => {
  const pixel = color
    .slice(1)
    .match(/.{2}/g)!
    .map(part => parseInt(part, 16));
  const palette = paletteFromArtworkPixels(new Uint8ClampedArray([...pixel, 255]));
  const darkened = mix(color, palette.surface, artworkScrim(color, palette.surface, palette.muted));
  expect(getContrast(darkened, palette.muted)).toBeGreaterThanOrEqual(4.5);
  expect(getContrast(palette.accent, palette.text)).toBeGreaterThanOrEqual(4.5);
});
