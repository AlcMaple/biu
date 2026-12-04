interface PlaybackTrack {
  type: "mv" | "audio";
  bvid?: string;
  cid?: string | number;
  sid?: number | string;
  source?: string;
}

interface AudioRepresentation {
  audioCodecs?: string;
  audioBandwidth?: number;
  isLossless?: boolean;
  isDolby?: boolean;
}

export function playbackMemoryKey(track: PlaybackTrack, representation: AudioRepresentation, mid: number) {
  if (track.source === "local") return undefined;
  const identity =
    track.type === "mv" ? track.bvid && track.cid && [track.bvid, String(track.cid)] : track.sid && [track.sid];
  if (!identity) return undefined;
  return JSON.stringify([
    mid,
    track.type,
    ...identity,
    representation.audioCodecs ?? "",
    representation.audioBandwidth ?? 0,
    Boolean(representation.isLossless),
    Boolean(representation.isDolby),
  ]);
}
