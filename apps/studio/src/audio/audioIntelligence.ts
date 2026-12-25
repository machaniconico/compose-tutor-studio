import {
  MAX_AUDIO_WARP_MARKERS,
  MIN_AUDIO_WARP_SEGMENT_SECONDS,
  type AudioWarpMarker,
} from '@cts/project-model';

const HOP_SECONDS = 0.01; // 10 ms analysis hop
const MAX_QUANTIZE_DURATION_MISMATCH = 0.05;
// Automatic correction uses a narrower range than manual warp editing.
const MAX_QUANTIZE_SEGMENT_STRETCH = 1.5;

export function canQuantizeAudioDuration(durationSeconds: number, bpm: number, clipLengthBeats: number): boolean {
  const sourceDurationBeats = durationSeconds * (bpm / 60);
  return sourceDurationBeats > 0
    && Math.abs(clipLengthBeats - sourceDurationBeats) <= sourceDurationBeats * MAX_QUANTIZE_DURATION_MISMATCH;
}

function isQuantizeStretchSafe(stretch: number): boolean {
  return stretch >= 1 / MAX_QUANTIZE_SEGMENT_STRETCH && stretch <= MAX_QUANTIZE_SEGMENT_STRETCH;
}

function computeOnsetFlux(samples: Float32Array, sampleRate: number): {
  flux: Float32Array;
  hopFrames: number;
} {
  const hopFrames = Math.max(1, Math.round(sampleRate * HOP_SECONDS));
  const frameCount = Math.floor(samples.length / hopFrames);
  const energy = new Float32Array(frameCount);
  for (let i = 0; i < frameCount; i += 1) {
    let sumSq = 0;
    const base = i * hopFrames;
    for (let j = 0; j < hopFrames; j += 1) {
      const s = samples[base + j] ?? 0;
      sumSq += s * s;
    }
    energy[i] = Math.sqrt(sumSq / hopFrames);
  }
  const flux = new Float32Array(frameCount);
  for (let i = 1; i < frameCount; i += 1) {
    const diff = (energy[i] ?? 0) - (energy[i - 1] ?? 0);
    flux[i] = diff > 0 ? diff : 0;
  }
  return { flux, hopFrames };
}

/**
 * Detect percussive/note onset transient frame indices from mono PCM samples.
 * Pure local DSP — no external models or network calls.
 */
export function detectAudioTransients(
  samples: Float32Array,
  sampleRate: number,
  options: Readonly<{ sensitivity?: number; minSpacingSeconds?: number }> = {},
): number[] {
  if (samples.length === 0 || sampleRate <= 0) return [];
  const { flux, hopFrames } = computeOnsetFlux(samples, sampleRate);
  if (flux.length < 3) return [];

  let maxFlux = 0;
  let meanFlux = 0;
  for (let i = 0; i < flux.length; i += 1) {
    const v = flux[i]!;
    if (v > maxFlux) maxFlux = v;
    meanFlux += v;
  }
  meanFlux /= flux.length;
  if (maxFlux < 1e-4) return [];

  const sensitivity = Math.min(1, Math.max(0.05, options.sensitivity ?? 0.5));
  const threshold = Math.max(meanFlux * (2.5 - sensitivity * 1.5), maxFlux * (0.35 - sensitivity * 0.2));
  const minSpacingHops = Math.max(
    1,
    Math.ceil((options.minSpacingSeconds ?? 0.06) / HOP_SECONDS),
  );

  const peaks: number[] = [];
  let lastPeakHop = -minSpacingHops;
  for (let i = 1; i < flux.length - 1; i += 1) {
    const cur = flux[i]!;
    if (
      cur >= threshold
      && cur >= flux[i - 1]!
      && cur > flux[i + 1]!
      && i - lastPeakHop >= minSpacingHops
    ) {
      peaks.push(i * hopFrames);
      lastPeakHop = i;
    }
  }
  return peaks;
}

/**
 * Build valid, non-destructive AudioWarp markers that quantize detected
 * transients toward the project grid by `strength` (0..1). Returns no markers
 * when the clip length differs too much from its natural length at this tempo.
 */
export function buildQuantizedWarpMarkers(args: Readonly<{
  transientFrames: readonly number[];
  sourceStartFrame: number;
  sourceFrameCount: number;
  sampleRate: number;
  bpm: number;
  clipLengthBeats: number;
  clipStartBeat?: number;
  gridBeats: number;
  strength: number;
}>): AudioWarpMarker[] {
  const {
    transientFrames,
    sourceStartFrame,
    sourceFrameCount,
    sampleRate,
    bpm,
    clipLengthBeats,
    clipStartBeat = 0,
    gridBeats,
  } = args;
  if (!canQuantizeAudioDuration(sourceFrameCount / sampleRate, bpm, clipLengthBeats)) return [];

  const strength = Math.min(1, Math.max(0, args.strength));
  const sourceEndFrame = sourceStartFrame + sourceFrameCount;
  const minGapFrames = Math.ceil(MIN_AUDIO_WARP_SEGMENT_SECONDS * sampleRate);
  const secondsPerBeat = 60 / bpm;

  const markers: AudioWarpMarker[] = [
    { sourceFrame: sourceStartFrame, targetBeatOffset: 0 },
  ];

  const sorted = [...transientFrames]
    .map((f) => Math.round(f))
    .filter((f) => f > sourceStartFrame + minGapFrames && f < sourceEndFrame - minGapFrames)
    .sort((a, b) => a - b);

  for (const frame of sorted) {
    if (markers.length >= MAX_AUDIO_WARP_MARKERS - 1) break;
    const prev = markers[markers.length - 1]!;
    if (frame - prev.sourceFrame < minGapFrames) continue;

    const rawBeat = ((frame - sourceStartFrame) / sampleRate) / secondsPerBeat;
    const absBeat = clipStartBeat + rawBeat;
    const snappedAbs = Math.round(absBeat / gridBeats) * gridBeats;
    const targetBeat = rawBeat + (snappedAbs - absBeat) * strength;

    const srcSegSec = (frame - prev.sourceFrame) / sampleRate;
    const dstSegSec = (targetBeat - prev.targetBeatOffset) * secondsPerBeat;
    if (!isQuantizeStretchSafe(dstSegSec / srcSegSec)) continue;

    // Check the tail in case this is the last interior marker accepted.
    const remSrcSec = (sourceEndFrame - frame) / sampleRate;
    const remDstSec = (clipLengthBeats - targetBeat) * secondsPerBeat;
    if (!isQuantizeStretchSafe(remDstSec / remSrcSec)) continue;

    markers.push({ sourceFrame: frame, targetBeatOffset: targetBeat });
  }

  markers.push({ sourceFrame: sourceEndFrame, targetBeatOffset: clipLengthBeats });
  return markers;
}

export type TempoEstimate = Readonly<{
  bpm: number;
  confidence: number;
}>;

/**
 * Smart Tempo Lite: estimate BPM (60..180) from mono PCM via onset-flux autocorrelation.
 */
export function estimateAudioBpm(
  samples: Float32Array,
  sampleRate: number,
  options: Readonly<{ minBpm?: number; maxBpm?: number }> = {},
): TempoEstimate | null {
  if (samples.length < sampleRate || sampleRate <= 0) return null;
  const { flux } = computeOnsetFlux(samples, sampleRate);
  if (flux.length < 40) return null;

  const minBpm = options.minBpm ?? 60;
  const maxBpm = options.maxBpm ?? 180;
  const minLag = Math.max(1, Math.floor((60 / maxBpm) / HOP_SECONDS));
  const maxLag = Math.min(Math.floor(flux.length / 2), Math.ceil((60 / minBpm) / HOP_SECONDS));
  if (maxLag <= minLag) return null;

  let bestLag = minLag;
  let bestScore = -1;
  let totalScore = 0;
  let count = 0;

  for (let lag = minLag; lag <= maxLag; lag += 1) {
    let sum = 0;
    const limit = flux.length - lag;
    for (let i = 0; i < limit; i += 1) {
      sum += flux[i]! * flux[i + lag]!;
    }
    const score = sum / limit;
    totalScore += score;
    count += 1;
    if (score > bestScore) {
      bestScore = score;
      bestLag = lag;
    }
  }

  if (bestScore <= 1e-8) return null;
  const meanScore = totalScore / Math.max(1, count);
  const rawBpm = 60 / (bestLag * HOP_SECONDS);
  const roundedBpm = Math.round(rawBpm);
  const confidence = Math.min(1, Math.max(0, (bestScore - meanScore) / (bestScore + 1e-9)));
  return { bpm: roundedBpm, confidence };
}
