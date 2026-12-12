import {
  inspectCanonicalPcm16DataLayout,
  type CanonicalPcm16Expectation,
  type CanonicalPcm16Window,
} from './canonicalPcm16';

export const MIN_WAVEFORM_PEAK_BINS = 8;
export const MAX_WAVEFORM_PEAK_BINS = 128;
const MAX_SAMPLES_PER_BIN = 64;
const DEFAULT_CACHE_LIMIT = 64;

/**
 * Extract bounded peak amplitudes (0..1) directly from canonical PCM16 WAV bytes
 * for a requested frame window, without allocating decoded Float32 channel buffers.
 */
export function extractCanonicalPcm16WaveformPeaks(
  bytes: Uint8Array,
  expected: CanonicalPcm16Expectation,
  window: CanonicalPcm16Window,
  binCount: number,
): readonly number[] {
  const layout = inspectCanonicalPcm16DataLayout(bytes, expected);
  const clampedBins = Math.max(
    MIN_WAVEFORM_PEAK_BINS,
    Math.min(MAX_WAVEFORM_PEAK_BINS, Math.round(binCount)),
  );
  if (
    !Number.isSafeInteger(window.startFrame)
    || !Number.isSafeInteger(window.frameCount)
    || window.startFrame < 0
    || window.frameCount <= 0
    || window.startFrame >= layout.frameCount
  ) {
    return new Array<number>(clampedBins).fill(0);
  }

  const endFrame = Math.min(layout.frameCount, window.startFrame + window.frameCount);
  const usableFrames = endFrame - window.startFrame;
  if (usableFrames <= 0) {
    return new Array<number>(clampedBins).fill(0);
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const { dataOffset, channelCount } = layout;
  const blockAlign = channelCount * 2;
  const peaks = new Array<number>(clampedBins).fill(0);

  for (let bin = 0; bin < clampedBins; bin += 1) {
    const binStart = window.startFrame + Math.floor((bin * usableFrames) / clampedBins);
    const binEnd = Math.max(
      binStart + 1,
      window.startFrame + Math.floor(((bin + 1) * usableFrames) / clampedBins),
    );
    const clampedBinEnd = Math.min(endFrame, binEnd);
    const span = clampedBinEnd - binStart;
    const stride = Math.max(1, Math.floor(span / MAX_SAMPLES_PER_BIN));

    let peak = 0;
    for (let frame = binStart; frame < clampedBinEnd; frame += stride) {
      const frameOffset = dataOffset + frame * blockAlign;
      for (let ch = 0; ch < channelCount; ch += 1) {
        const sample = Math.abs(view.getInt16(frameOffset + ch * 2, true)) / 32_768;
        if (sample > peak) peak = sample;
      }
      if (peak >= 1) {
        peak = 1;
        break;
      }
    }
    peaks[bin] = peak;
  }

  return Object.freeze(peaks);
}

/**
 * Convert normalized 0..1 peak bins into a centered symmetric SVG path string
 * spanning `0..peaks.length` horizontally and `0..height` vertically.
 */
export function waveformPeaksToSvgPath(peaks: readonly number[], height = 24): string {
  if (peaks.length === 0 || height <= 0) return '';
  const mid = height / 2;
  const maxHalf = mid * 0.9;
  const segments: string[] = [];
  for (let i = 0; i < peaks.length; i += 1) {
    const amp = Math.max(0, Math.min(1, peaks[i] ?? 0));
    const half = Math.max(0.6, amp * maxHalf);
    const x = i + 0.5;
    const y1 = (mid - half).toFixed(2);
    const y2 = (mid + half).toFixed(2);
    segments.push(`M${x} ${y1}V${y2}`);
  }
  return segments.join(' ');
}

export function waveformPeakCacheKey(params: Readonly<{
  checksumSha256: string;
  byteLength: number;
  startFrame: number;
  frameCount: number;
  binCount: number;
}>): string {
  return `${params.checksumSha256}:${params.byteLength}:${params.startFrame}:${params.frameCount}:${params.binCount}`;
}

/** Bounded LRU cache for arranger waveform previews. */
export class WaveformPeakCache {
  private readonly entries = new Map<string, readonly number[]>();

  constructor(private readonly maxEntries = DEFAULT_CACHE_LIMIT) {}

  get(key: string): readonly number[] | undefined {
    const existing = this.entries.get(key);
    if (!existing) return undefined;
    this.entries.delete(key);
    this.entries.set(key, existing);
    return existing;
  }

  set(key: string, peaks: readonly number[]): void {
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, peaks);
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

export const arrangerWaveformPeakCache = new WaveformPeakCache();
