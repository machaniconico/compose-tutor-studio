/**
 * Real-time FFT spectrum band aggregation and short-term loudness/peak metering.
 * Pure functions so visualization math is unit testable without Web Audio.
 */

export type SpectrumBand = Readonly<{
  label: string;
  hint: string;
  minHz: number;
  maxHz: number;
  /** Normalized level in 0..1 mapped from -72 dBFS .. 0 dBFS. */
  level: number;
  db: number;
}>;

export const MUSICAL_SPECTRUM_BANDS = [
  { label: '超低域', hint: 'サブベース・キックの芯', minHz: 20, maxHz: 60 },
  { label: '低域', hint: 'ベース・キックの太さ', minHz: 60, maxHz: 180 },
  { label: '中低域', hint: '温かみ・こもりやすさ', minHz: 180, maxHz: 500 },
  { label: '中域', hint: '歌・主旋律・コードの芯', minHz: 500, maxHz: 1_500 },
  { label: '中高域', hint: '輪郭・アタック・存在感', minHz: 1_500, maxHz: 4_500 },
  { label: '高域', hint: 'ハイハット・シンバルの抜け', minHz: 4_500, maxHz: 10_000 },
  { label: '超高域', hint: '空気感・きらめき', minHz: 10_000, maxHz: 20_000 },
] as const;

const MIN_DB = -72;
const MAX_DB = 0;

/** Aggregate AnalyserNode float frequency dB bins into beginner-friendly musical bands. */
export function aggregateSpectrumBands(
  fftDb: ArrayLike<number>,
  sampleRate: number,
): SpectrumBand[] {
  const binCount = fftDb.length;
  const nyquist = sampleRate > 0 ? sampleRate / 2 : 22_050;
  return MUSICAL_SPECTRUM_BANDS.map((band) => {
    if (binCount === 0) {
      return { ...band, level: 0, db: MIN_DB };
    }
    const startBin = Math.max(0, Math.floor((band.minHz / nyquist) * binCount));
    const endBin = Math.min(binCount - 1, Math.max(startBin, Math.ceil((band.maxHz / nyquist) * binCount)));
    let peakDb = MIN_DB;
    for (let i = startBin; i <= endBin; i += 1) {
      const value = fftDb[i] ?? MIN_DB;
      if (Number.isFinite(value) && value > peakDb) peakDb = value;
    }
    const clampedDb = Math.min(MAX_DB, Math.max(MIN_DB, peakDb));
    const level = (clampedDb - MIN_DB) / (MAX_DB - MIN_DB);
    return { ...band, level, db: clampedDb };
  });
}

export type RealtimeMeterReading = Readonly<{
  peakDb: number;
  rmsDb: number;
  /** Approximate momentary loudness in LUFS (-0.691 offset from RMS power). */
  momentaryLufs: number;
  clipping: boolean;
}>;

/** Measure peak dBFS, RMS dBFS, and approximate momentary LUFS from time-domain PCM samples. */
export function measureRealtimeMeter(samples: ArrayLike<number>): RealtimeMeterReading {
  const n = samples.length;
  if (n === 0) {
    return { peakDb: -Infinity, rmsDb: -Infinity, momentaryLufs: -Infinity, clipping: false };
  }
  let peak = 0;
  let sumSq = 0;
  for (let i = 0; i < n; i += 1) {
    const s = samples[i] ?? 0;
    const abs = Math.abs(s);
    if (abs > peak) peak = abs;
    sumSq += s * s;
  }
  const rms = Math.sqrt(sumSq / n);
  const peakDb = peak > 1e-9 ? 20 * Math.log10(peak) : -Infinity;
  const rmsDb = rms > 1e-9 ? 20 * Math.log10(rms) : -Infinity;
  const momentaryLufs = Number.isFinite(rmsDb) ? rmsDb - 0.691 : -Infinity;
  return {
    peakDb,
    rmsDb,
    momentaryLufs,
    clipping: peak >= 0.999,
  };
}
