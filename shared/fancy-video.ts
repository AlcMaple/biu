export const fancyVideoWidth = 1920;
export const fancyVideoHeight = 1080;
export const fancyVideoFps = 30;
export const fancyVideoSampleRate = 24_000;
export const fancyVideoBatchFrames = 8;
export const fancyVideoMaxBatchBytes = 16 * 1024 ** 2;

export type FancyVideoSource =
  | { kind: "local"; audioUrl: string }
  | { kind: "video"; bvid: string; cid: string; bandwidth?: number }
  | { kind: "music"; sid: number };

export interface FancyVideoRequest {
  id: string;
  title: string;
  source: FancyVideoSource;
}

export type FancyVideoCancelled = { kind: "cancelled" };
export type FancyVideoFailure = { kind: "error"; message: string };
export type FancyVideoPreparation =
  | { kind: "ready"; audio: Uint8Array; duration: number }
  | FancyVideoCancelled
  | FancyVideoFailure;
export type FancyVideoResult = { kind: "saved"; path: string } | FancyVideoCancelled | FancyVideoFailure;
