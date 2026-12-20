import platform from "@/platform";
import {
  fancyVideoBatchFrames,
  fancyVideoFps,
  fancyVideoHeight,
  fancyVideoWidth,
  type FancyVideoPreparation,
} from "@shared/fancy-video";

import { type FancyVideoScene, createVideoFrame } from "./video-frame";
import { createVideoSpectrum } from "./video-spectrum";

function encodeJpeg(canvas: HTMLCanvasElement) {
  return new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(blob => (blob ? resolve(blob) : reject(new Error("无法编码视频画面"))), "image/jpeg", 0.92),
  );
}

async function loadArtwork(path: string) {
  const data = await platform.readFancyPlayerSourceFile(path);
  if (!data?.byteLength) throw new Error("无法读取当前封面原图，请换一张图片后再导出");
  return createImageBitmap(new Blob([new Uint8Array(data).buffer])).catch(() => {
    throw new Error("无法解码当前封面，请换一张图片后再导出");
  });
}

export async function renderFancyVideo(
  id: string,
  preparation: Extract<FancyVideoPreparation, { kind: "ready" }>,
  scene: FancyVideoScene,
  signal: AbortSignal,
  progress: (value: number) => void,
) {
  const canvas = document.createElement("canvas");
  canvas.width = fancyVideoWidth;
  canvas.height = fancyVideoHeight;
  const context = canvas.getContext("2d", { alpha: false });
  if (!context) throw new Error("当前设备无法创建视频画面");
  const image =
    scene.artworkPath && (scene.showCover || scene.showBackground) ? await loadArtwork(scene.artworkPath) : undefined;
  try {
    await document.fonts.ready;
    signal.throwIfAborted();
    const { audio, duration } = preparation;
    const view = audio.byteOffset % Float32Array.BYTES_PER_ELEMENT ? new Uint8Array(audio) : audio;
    const samples = new Float32Array(view.buffer, view.byteOffset, view.byteLength / Float32Array.BYTES_PER_ELEMENT);
    const getSpectrum = scene.showSpectrum ? createVideoSpectrum(samples) : undefined;
    const draw = createVideoFrame(context, scene, image, duration);
    const count = Math.ceil(duration * fancyVideoFps);
    for (let start = 0; start < count; start += fancyVideoBatchFrames) {
      const batch: Blob[] = [];
      const end = Math.min(start + fancyVideoBatchFrames, count);
      for (let frame = start; frame < end; frame++) {
        signal.throwIfAborted();
        const seconds = frame / fancyVideoFps;
        draw(seconds, getSpectrum?.(seconds));
        batch.push(await encodeJpeg(canvas));
      }
      signal.throwIfAborted();
      const payload = new Uint8Array(await new Blob(batch).arrayBuffer());
      const written = await platform.writeFancyVideo(id, payload, batch.length);
      if (!written) throw new Error("视频帧未能写入，请检查 FFmpeg 与保存位置后再试");
      progress(Math.floor((100 * end) / count));
    }
  } finally {
    image?.close();
    canvas.width = canvas.height = 1;
  }
}
