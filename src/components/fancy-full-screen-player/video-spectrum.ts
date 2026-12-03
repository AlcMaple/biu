import { fancyVideoFps, fancyVideoSampleRate } from "@shared/fancy-video";

import { createSpectrumSignal } from "./stage-signal";

const fftSize = 512;
const bins = fftSize / 2;
const maxBin = Math.min(bins - 2, Math.round((11_000 * fftSize) / fancyVideoSampleRate));
const reversed = new Uint16Array(fftSize);
const windowWeight = new Float32Array(fftSize);
const cosine = new Float32Array(bins);
const sine = new Float32Array(bins);
for (let index = 0; index < fftSize; index++) {
  const phase = (2 * Math.PI * index) / fftSize;
  windowWeight[index] = 0.42 - 0.5 * Math.cos(phase) + 0.08 * Math.cos(2 * phase);
  reversed[index] = (reversed[index >>> 1] >>> 1) | ((index & 1) * bins);
  if (index < bins) {
    cosine[index] = Math.cos(phase);
    sine[index] = -Math.sin(phase);
  }
}

export function createVideoSpectrum(samples: Float32Array) {
  const signal = createSpectrumSignal();
  const real = new Float32Array(fftSize);
  const imaginary = new Float32Array(fftSize);
  const waveform = new Float32Array(fftSize);
  const frequencies = new Float32Array(bins);
  const magnitudes = new Float32Array(bins);

  return (audioSeconds: number) => {
    const first = Math.floor(audioSeconds * fancyVideoSampleRate) - fftSize;
    imaginary.fill(0);
    for (let index = 0; index < fftSize; index++) {
      const sample = samples[first + index] ?? 0;
      waveform[index] = sample;
      real[reversed[index]] = sample * windowWeight[index];
    }
    for (let size = 2; size <= fftSize; size *= 2) {
      const half = size / 2;
      for (let base = 0; base < fftSize; base += size) {
        for (let index = 0; index < half; index++) {
          const twiddle = index * (fftSize / size);
          const even = base + index;
          const odd = even + half;
          const a = real[odd] * cosine[twiddle] - imaginary[odd] * sine[twiddle];
          const b = real[odd] * sine[twiddle] + imaginary[odd] * cosine[twiddle];
          real[odd] = real[even] - a;
          imaginary[odd] = imaginary[even] - b;
          real[even] += a;
          imaginary[even] += b;
        }
      }
    }
    for (let bin = 0; bin < bins; bin++) {
      const amplitude = Math.hypot(real[bin], imaginary[bin]) / fftSize;
      magnitudes[bin] = 0.58 * magnitudes[bin] + 0.42 * amplitude;
      frequencies[bin] = 20 * Math.log10(magnitudes[bin]);
    }
    signal.update(frequencies, waveform, maxBin, 1 / fancyVideoFps, audioSeconds);
    return signal.paths();
  };
}
