export const artworkRoamDuration = 72;
export const artworkRoamStops = [0, 0.22, 0.27, 0.73, 0.78, 1];

const offsets = [0, 1, 1, -1, -1, 0];
const scales = [1.012, 1, 1, 1, 1, 1.012];

export function artworkPoseAt(seconds: number) {
  const progress = (seconds % artworkRoamDuration) / artworkRoamDuration;
  const next = artworkRoamStops.findIndex(stop => stop > progress);
  const start = next - 1;
  const phase = (progress - artworkRoamStops[start]) / (artworkRoamStops[next] - artworkRoamStops[start]);
  const eased = phase * phase * (3 - 2 * phase);
  return {
    pan: offsets[start] + (offsets[next] - offsets[start]) * eased,
    scale: scales[start] + (scales[next] - scales[start]) * eased,
  };
}
