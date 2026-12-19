const bandCount = 71;
const verticalPointCount = 33;
const horizontalWidth = 600;
const horizontalBaseline = 41;
const horizontalBandEdges = [0, 0.105, 0.21, 0.345, 0.5, 0.625, 0.77, 0.885, 1];

export const horizontalRest = `M 0 ${horizontalBaseline} H ${horizontalWidth}`;
export const verticalRest = "M 20 4 V 204";

const clamp = (n: number, low: number, high: number) => Math.min(high, Math.max(low, n));
const point = (x: number, y: number) => `${x.toFixed(2)} ${y.toFixed(2)}`;
const bandPositions = Array.from({ length: bandCount }, (_, i) => (i / (bandCount - 1)) ** 1.65);
const verticalPattern = Array.from(
  { length: verticalPointCount },
  (_, i) => Math.sin(i * 1.73) * 0.55 + Math.sin(i * 0.57) * 0.45,
);

function horizontalPath(energy: Float32Array) {
  const peaks = horizontalBandEdges.slice(1).map((edge, i) => {
    const start = Math.round(horizontalBandEdges[i] * energy.length);
    const end = Math.round(edge * energy.length);
    let sum = 0;
    let strongest = 0;
    for (let j = start; j < end; j++) {
      sum += energy[j];
      strongest = Math.max(strongest, energy[j]);
    }
    const level = (0.65 * sum) / (end - start) + 0.35 * strongest;
    return 38 * Math.min(1, level * 1.2) ** 1.24;
  });

  let path = `M 0 ${horizontalBaseline}`;
  let startY = horizontalBaseline;
  for (let i = 0; i < peaks.length; i++) {
    const startX = horizontalBandEdges[i] * horizontalWidth;
    const endX = horizontalBandEdges[i + 1] * horizontalWidth;
    const width = endX - startX;
    const peakX = startX + width * 0.4;
    const peakY = horizontalBaseline - peaks[i];
    const endY = horizontalBaseline - 0.24 * Math.min(peaks[i], peaks[i + 1] ?? 0);
    path += ` C ${point(startX + width * 0.16, startY)} ${point(peakX - width * 0.12, peakY)} ${point(peakX, peakY)}`;
    path += ` C ${point(peakX + width * 0.18, peakY)} ${point(endX - width * 0.2, endY)} ${point(endX, endY)}`;
    startY = endY;
  }
  return path;
}

const verticalPath = (offsets: Float32Array) =>
  Array.from(offsets, (x, i) => `${i === 0 ? "M" : "L"} ${point(20 + x, 4 + (i * 200) / (offsets.length - 1))}`).join(
    " ",
  );

export function createSpectrumSignal() {
  let fastLevel = 0;
  let slowLevel = 0;
  let soundLevel = 0;
  let onset = 0;
  const bands = new Float32Array(bandCount);
  const energy = new Float32Array(bandCount);
  const vertical = new Float32Array(verticalPointCount);
  const echo = new Float32Array(verticalPointCount);

  return {
    reset() {
      fastLevel = 0;
      slowLevel = 0;
      soundLevel = 0;
      onset = 0;
      bands.fill(0);
      energy.fill(0);
      vertical.fill(0);
      echo.fill(0);
    },
    update(frequencies: Float32Array, waveform: Float32Array, maxBin: number, delta: number, resumedFor: number) {
      if (delta <= 0) return;

      let power = 0;
      for (const sample of waveform) power += sample * sample;
      const rms = Math.sqrt(power / waveform.length);
      fastLevel += (rms - fastLevel) * (1 - Math.exp(-delta * (rms > fastLevel ? 28 : 9)));
      slowLevel += (rms - slowLevel) * (1 - Math.exp(-delta * 2.1));
      soundLevel = clamp((Math.max(0, fastLevel - 0.006) / 0.48) ** 0.9, 0, 1);

      let flux = 0;
      let bassFlux = 0;
      for (let i = 0; i < bands.length; i++) {
        const bin = 1 + Math.round(bandPositions[i] * maxBin);
        // 使用分贝值让这里的动态范围独立于普通播放器用的字节频谱。
        const band = clamp((frequencies[bin] + 90) / 78, 0, 1) ** 1.7;
        const rise = Math.max(0, band - bands[i]);
        flux += rise;
        if (i < 12) bassFlux += rise;
        bands[i] = band;
      }
      const transient = clamp(
        Math.max(
          (fastLevel - slowLevel) * 6,
          (flux / bands.length) * 16 * soundLevel,
          (bassFlux / 12) * 9 * soundLevel,
        ),
        0,
        1,
      );
      onset += (transient - onset) * (1 - Math.exp(-delta * (transient > onset ? 32 : 8)));
      const blend = 1 - Math.exp(-delta * 20);
      for (let i = 0; i < energy.length; i++) {
        const target = clamp(soundLevel * (0.12 + 0.9 * bands[i]) + onset * 0.38, 0, 1);
        energy[i] += (target - energy[i]) * blend;
      }

      const motion = 1 - Math.exp(-delta * 22);
      const maxStep = delta * (3 + 97 * Math.min(1, resumedFor / 0.32));
      for (let i = 0; i < vertical.length; i++) {
        const position = i / (vertical.length - 1);
        const band = energy[Math.round(position * (bandCount - 1))];
        const index = Math.round(position * (waveform.length - 1));
        const before = waveform[Math.max(0, index - 2)];
        const after = waveform[Math.min(waveform.length - 1, index + 2)];
        const sample = Math.tanh((before + 2 * waveform[index] + after) * 0.875);
        const pattern = verticalPattern[i];
        const target = clamp(
          pattern * (8.4 * soundLevel + 3.6 * band + 1.8 * onset) + sample * (1 + 10.8 * soundLevel + 3.6 * onset),
          -16,
          16,
        );
        const echoTarget = clamp(pattern * band * 4 - sample * (0.4 + soundLevel * 2), -8, 8);
        vertical[i] += clamp((target - vertical[i]) * motion, -maxStep, maxStep);
        echo[i] += clamp((echoTarget - echo[i]) * motion, -maxStep * 0.7, maxStep * 0.7);
      }
    },
    paths: () => ({
      horizontal: horizontalPath(energy),
      vertical: verticalPath(vertical),
      echo: verticalPath(echo),
      glowOpacity: 0.34 + soundLevel * 0.32,
    }),
  };
}
