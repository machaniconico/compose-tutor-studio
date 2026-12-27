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

export const MASTERING_TARGETS = {
  streaming: { label: '配信向け', lufs: -14.0, peakDbTp: -1.0 },
  club: { label: 'クラブ・ダンス', lufs: -9.0, peakDbTp: -1.0 },
  broadcast: { label: '放送・映像', lufs: -23.0, peakDbTp: -1.0 },
} as const;

export type MasteringTargetId = keyof typeof MASTERING_TARGETS;

export type MasteringMeterReading = Readonly<{
  shortTermLufs: number | null;
  integratedLufs: number | null;
  peakHoldDb: number | null;
  crestFactorDb: number | null;
}>;

type EnergyFrame = Readonly<{ power: number; durationMs: number }>;

export type MasteringMeterState = MasteringMeterReading & Readonly<{
  window: readonly EnergyFrame[];
  integrated: EnergyFrame;
}>;

const SHORT_TERM_MS = 3_000;
const MAX_SHORT_TERM_BUCKETS = 320;
const LUFS_OFFSET = -0.691;
const ABSOLUTE_GATE_POWER = 10 ** ((-70 - LUFS_OFFSET) / 10);

function powerToLufs(power: number): number | null {
  return power > 0 ? 10 * Math.log10(power) + LUFS_OFFSET : null;
}

function combineEnergy(older: EnergyFrame, newer: EnergyFrame): EnergyFrame {
  const durationMs = older.durationMs + newer.durationMs;
  return {
    durationMs,
    power: older.power + (newer.power - older.power) * (newer.durationMs / durationMs),
  };
}

export function createMasteringMeterState(): MasteringMeterState {
  return {
    shortTermLufs: null,
    integratedLufs: null,
    peakHoldDb: null,
    crestFactorDb: null,
    window: [],
    integrated: { power: 0, durationMs: 0 },
  };
}

/** Approximate loudness from PCM snapshots, weighting frame power by elapsed audio time. */
export function updateMasteringMeter(
  state: MasteringMeterState,
  samples: ArrayLike<number>,
  deltaMs: number,
): MasteringMeterState {
  if (!Number.isFinite(deltaMs) || deltaMs <= 0) return state;

  let power = 0;
  let count = 0;
  let peak = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const sample = samples[i] ?? NaN;
    const square = sample * sample;
    if (!Number.isFinite(square)) continue;
    count += 1;
    power += (square - power) / count;
    peak = Math.max(peak, Math.abs(sample));
  }
  if (count === 0) return state;

  const frame = { power, durationMs: deltaMs };
  const integrated = power >= ABSOLUTE_GATE_POWER
    ? combineEnergy(state.integrated, frame)
    : state.integrated;

  const frames = [...state.window];
  const last = frames.at(-1);
  if (last?.power === frame.power) {
    // A constant-power run can be trimmed at any point without losing resolution.
    frames[frames.length - 1] = { power, durationMs: last.durationMs + deltaMs };
  } else {
    frames.push(frame);
  }

  // Keep the newest 3 seconds, retaining a proportional share of the oldest bucket's energy.
  let remaining = SHORT_TERM_MS;
  const window: EnergyFrame[] = [];
  for (let i = frames.length - 1; i >= 0 && remaining > 0; i -= 1) {
    const previous = frames[i]!;
    const durationMs = Math.min(previous.durationMs, remaining);
    window.push(durationMs === previous.durationMs ? previous : { power: previous.power, durationMs });
    remaining -= durationMs;
  }
  window.reverse();
  if (window.length > MAX_SHORT_TERM_BUCKETS) {
    // Preserve silence boundaries when possible. The oldest pair wins ties and is the fallback.
    let mergeAt = 0;
    let shortest = Infinity;
    for (let i = 0; i < window.length - 1; i += 1) {
      const older = window[i]!;
      const newer = window[i + 1]!;
      if ((older.power === 0) !== (newer.power === 0)) continue;
      const duration = older.durationMs + newer.durationMs;
      if (duration < shortest) {
        shortest = duration;
        mergeAt = i;
      }
    }
    window.splice(mergeAt, 2, combineEnergy(window[mergeAt]!, window[mergeAt + 1]!));
  }
  const shortTerm = window.reduce(combineEnergy);
  const peakDb = peak > 0 ? 20 * Math.log10(peak) : null;
  return {
    window,
    integrated,
    shortTermLufs: powerToLufs(shortTerm.power),
    integratedLufs: powerToLufs(integrated.power),
    peakHoldDb: peakDb === null ? state.peakHoldDb : Math.max(peakDb, state.peakHoldDb ?? peakDb),
    crestFactorDb: peakDb === null || power === 0 ? null : peakDb - 10 * Math.log10(power),
  };
}

export function evaluateMasteringTarget(
  reading: Pick<MasteringMeterReading, 'integratedLufs' | 'peakHoldDb'>,
  targetId: MasteringTargetId,
): Readonly<{ deltaLufs: number | null; peakExceeded: boolean; advice: string }> {
  const target = MASTERING_TARGETS[targetId];
  const deltaLufs = reading.integratedLufs === null ? null : reading.integratedLufs - target.lufs;
  const peakExceeded = reading.peakHoldDb !== null && reading.peakHoldDb > target.peakDbTp;
  if (peakExceeded) return { deltaLufs, peakExceeded, advice: '音割れに注意。マスター音量を下げて、もう一度計測しましょう。' };
  if (deltaLufs === null) return { deltaLufs, peakExceeded, advice: '曲を再生すると、目標と音量を比べられます。' };
  if (Math.abs(deltaLufs) <= 1.5) {
    return { deltaLufs, peakExceeded, advice: '目標に近い適正な音量です。' };
  }
  return {
    deltaLufs,
    peakExceeded,
    advice: deltaLufs > 0
      ? '目標より音が大きめです。マスター音量を少し下げてみましょう。'
      : '目標より音が小さめです。ピークに余裕があれば、マスター音量を少し上げてみましょう。',
  };
}
