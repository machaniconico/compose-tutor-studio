import { encodePcmToM4a, estimateM4aEncodingBytes } from './m4aEncoder';
import { prepareAutomatedReverb } from './effects';
import { hasInsertAutomation, masterControls } from './automation';
// Offline render to 16-bit PCM WAV.
//
// `renderProjectToWav` builds the same schedule used for live playback into an
// OfflineAudioContext, renders it, and encodes the result. `encodeWav` is a pure
// function (no Web Audio) so the RIFF/WAVE header, chunk sizes and sample
// clamping are unit testable.

import { activeSidechains } from './sidechain';
import {
  assertScheduleEventBudget,
  isPlaybackTarget,
  MAX_RUNTIME_EVENTS_PER_DENSITY_WINDOW,
  RUNTIME_SCHEDULE_DENSITY_WINDOW_BEATS,
  ScheduleEventLimitError,
  type CompiledAudioRoutingPlan,
  type CompiledAudioRoutingEdge,
  exportRangeOnsetBeforeEnd,
  type ExportRange,
  type Project,
} from '@cts/project-model';
import {
  measureAudioLevels,
  measureIntegratedLoudness,
  measureTruePeak,
  normalizeGain,
  NORMALIZE_TRUE_PEAK_CEILING_DBTP,
} from './loudness';
import {
  writeBudget, activeFilterCutoffLanes,
  scheduleFilterCutoff,
} from './automation';
import {
  acquireProjectAudioBuffers,
  AudioAssetPlaybackError,
  assertProjectAudioAssetCombinedResourceBudget,
  checkedAudioResourceTotal,
  estimatePreparedAudioResources,
  estimateProjectAudioResources,
  firstReferencedReadyAudioAssetId,
  getAudioAssetPlaybackCache,
  MAX_AUDIO_ASSET_COMBINED_ESTIMATED_BYTES,
  preflightProjectAudioAssets,
  reserveProjectAudioAssetResourceBudget,
  type AudioAssetBytesResolver,
  type AudioAssetPlaybackCache,
  type PreparedAudioAssets,
} from './audioAssetResolver';
import {
  acquireAudioClipPlaybackBuffers,
  estimateAudioWarpDerivedBytes,
  estimateAudioWarpResourcePeakBytes,
  getAudioClipBufferCache,
  type AudioClipBufferCache,
  type AudioClipPlaybackBufferLease,
} from './audioClipBuffers';
import {
  AudioClipPlanLimitError,
  createAudioClipPlaybackIndex,
  planAudioClipPlaybackWindow,
  type AudioClipPlaybackPlan,
} from './audioClipPlanner';
import { AudioClipVoiceManager } from './audioClipVoice';
import { buildScheduleEvents, type SchedulePayload } from './events';
import {
  assertRoutingGraphNodeBudget,
  buildTrackGraphs,
  configureSidechains,
  scheduleSidechains,
  requireCompiledRouting, resolveAudioRoutingMix, resolveRoutingSendLevels, scheduleMixWindow,
  audioRoutingEdgeKey,
  type ResolvedAudioRoutingMix,
  type TrackGraph,
} from './graph';
import { buildMasterBus } from './masterBus';
import { applyMasterMix, resolveVcaByTrack } from './mixState';
import { MasterAutomationGraph } from './masterAutomationGraph';
import { beatDurationSeconds, createProjectMusicalTime } from './musicalTime';
import {
  beatToTime,
  resolveDrumOccurrence,
  type ScheduledEvent,
} from './scheduler';
import { createNoiseBuffer, DrumVoiceManager } from './drums';
import { instrumentVoiceManager } from './sampler';
import { planAudioTail, type AudioTailRoutingState } from './tail';

/** Default render sample rate (Hz). Export options may select 48 kHz instead. */
export const RENDER_SAMPLE_RATE = 44100;
export const WAV_SAMPLE_RATES = [44100, 48000] as const;
export type WavSampleRate = (typeof WAV_SAMPLE_RATES)[number];
export const WAV_BIT_DEPTHS = [16, 24] as const;
export type WavBitDepth = (typeof WAV_BIT_DEPTHS)[number];

/** Encoder options. Defaults (16-bit, no dither) reproduce the original bytes exactly. */
export type WavEncodeOptions = Readonly<{
  bitDepth?: WavBitDepth;
  /** TPDF dither; only applied when reducing to 16-bit (24-bit is never dithered). */
  dither?: boolean;
}>;

/** Export format chosen in the export dialog. Not project data. */
export type WavFormatOptions = WavEncodeOptions &
  Readonly<{ sampleRate?: WavSampleRate }>;

export const DEFAULT_WAV_FORMAT = {
  sampleRate: RENDER_SAMPLE_RATE,
  bitDepth: 16,
  dither: false,
} as const satisfies Required<WavFormatOptions>;

function resolveWavFormat(format: WavFormatOptions): Required<WavFormatOptions> {
  const sampleRate = format.sampleRate ?? DEFAULT_WAV_FORMAT.sampleRate;
  const bitDepth = format.bitDepth ?? DEFAULT_WAV_FORMAT.bitDepth;
  if (!WAV_SAMPLE_RATES.includes(sampleRate)) {
    throw new RangeError(`Unsupported WAV sample rate: ${String(sampleRate)}`);
  }
  if (!WAV_BIT_DEPTHS.includes(bitDepth)) {
    throw new RangeError(`Unsupported WAV bit depth: ${String(bitDepth)}`);
  }
  return { sampleRate, bitDepth, dither: format.dither ?? false };
}
/** Render channel count. */
export const RENDER_CHANNELS = 2;
/** Browser-safe ceiling for an offline render before allocating audio buffers. */
export const MAX_WAV_RENDER_SECONDS = 5 * 60;
export const MAX_WAV_RENDER_ESTIMATED_BYTES = 192 * 1024 * 1024;
/** Combined offline output, raw/decode input, and retained cache ceiling. */
export const MAX_WAV_TOTAL_ESTIMATED_BYTES = MAX_AUDIO_ASSET_COMBINED_ESTIMATED_BYTES;
/** Offline rendering eagerly creates every source node for the whole song. */
export const MAX_WAV_SCHEDULE_EVENTS = 10_000;

export class WavRenderLimitError extends Error {
  readonly code = 'render-limit-exceeded' as const;

  constructor(
    readonly songSeconds: number,
    readonly estimatedBytes: number,
  ) {
    super(`WAV render exceeds the ${MAX_WAV_RENDER_SECONDS}-second browser limit`);
    this.name = 'WavRenderLimitError';
  }
}

export type WavRenderPlan = Readonly<{
  sampleRate: WavSampleRate;
  bitDepth: WavBitDepth;
  lengthBeats: number;
  songSeconds: number;
  uncappedTailSeconds: number;
  tailSeconds: number;
  totalSeconds: number;
  postLimiterTailSeconds: number;
  fadeStartSeconds: number | null;
  fadeEndSeconds: number | null;
  tailCapped: boolean;
  frames: number;
  /** Encoded length after trimming the pre-roll. */
  outputFrames: number;
  /** Offline Float32 output plus the PCM encoder buffer (16- or 24-bit). */
  estimatedBytes: number;
  /**
   * Conservative end-to-end export peak: offline Float32 output plus PCM16
   * encoder, Blob snapshot, native ArrayBuffer, and IPC body copies.
   */
  exportEstimatedBytes: number;
}>;

export type WavRenderRange = Pick<ExportRange, 'startTick' | 'endTick' | 'startBeat' | 'endBeat'>;

function wavProjectThroughEnd(project: Project, range?: WavRenderRange): Project {
  return range ? { ...project, lengthBeats: range.endBeat } : project;
}

function wavEventsThroughEnd(events: readonly ScheduledEvent[], range?: WavRenderRange) {
  return range ? events.filter((event) => exportRangeOnsetBeforeEnd(event.beat, range)) : events;
}

/** Compute and bound all large allocations before constructing OfflineAudioContext. */
export function planWavRender(
  fullProject: Project,
  events?: readonly ScheduledEvent[],
  clips?: readonly AudioClipPlaybackPlan[],
  suppliedRoutingState?: AudioTailRoutingState,
  format: WavRenderOptions = {},
  /** Pad the render to at least this many frames (stems share one length). */
  minFrames = format.minFrames ?? 1,
): WavRenderPlan {
  const project = wavProjectThroughEnd(offlineProject(fullProject,format), format.range);
  const resolvedEvents = wavEventsThroughEnd(events ?? buildWavScheduleEvents(project), format.range);
  const audioClipPlans = clips ?? buildWavAudioClipPlans(project);
  return planResolvedWavRender(project, resolvedEvents, audioClipPlans, suppliedRoutingState, format, minFrames);
}

function planResolvedWavRender(
  project: Project,
  resolvedEvents: readonly ScheduledEvent[],
  audioClipPlans: readonly AudioClipPlaybackPlan[],
  suppliedRoutingState: AudioTailRoutingState | undefined,
  format: WavRenderOptions,
  minFrames = 1,
): WavRenderPlan {
  const { sampleRate, bitDepth } = resolveWavFormat(format);
  assertWavSourceOccurrenceBudget(resolvedEvents, audioClipPlans);
  const { tempo } = createProjectMusicalTime(project);
  const lengthBeats = project.lengthBeats;
  const songSeconds = tempo.beatToSeconds(lengthBeats);
  const tail = planAudioTail(
    project,
    resolvedEvents,
    0,
    lengthBeats,
    sampleRate,
    audioTailSources(audioClipPlans, tempo, 0),
    suppliedRoutingState,
  );
  const totalSeconds = tail.totalSeconds;
  const frames = Math.max(1, minFrames, Math.ceil(totalSeconds * sampleRate));
  const floatOutputBytes = frames * RENDER_CHANNELS * Float32Array.BYTES_PER_ELEMENT;
  const pcmBytes = 44 + frames * RENDER_CHANNELS * (bitDepth / 8);
  // The renderer owns one PCM encoder buffer. The full export reservation
  // additionally covers the Blob snapshot, native Blob.arrayBuffer() result,
  // and one IPC body copy. Web uses less, but shares this conservative plan.
  const estimatedBytes = floatOutputBytes + pcmBytes;
  const exportEstimatedBytes = floatOutputBytes + pcmBytes * 4;
  if (
    !Number.isFinite(songSeconds) ||
    !Number.isFinite(totalSeconds) ||
    !Number.isSafeInteger(frames) ||
    !Number.isSafeInteger(estimatedBytes) ||
    !Number.isSafeInteger(exportEstimatedBytes) ||
    songSeconds > MAX_WAV_RENDER_SECONDS ||
    estimatedBytes > MAX_WAV_RENDER_ESTIMATED_BYTES ||
    exportEstimatedBytes > MAX_WAV_TOTAL_ESTIMATED_BYTES
  ) {
    throw new WavRenderLimitError(songSeconds, exportEstimatedBytes);
  }
  return {
    sampleRate,
    bitDepth,
    lengthBeats,
    songSeconds,
    uncappedTailSeconds: tail.uncappedTailSeconds,
    tailSeconds: tail.tailSeconds,
    totalSeconds,
    postLimiterTailSeconds: tail.postLimiterTailSeconds,
    fadeStartSeconds: tail.fadeStartSeconds,
    fadeEndSeconds: tail.fadeEndSeconds,
    tailCapped: tail.capped,
    frames,
    outputFrames: format.range
      ? frames - wavTrimFrames(frames, tempo.beatToSeconds(format.range.startBeat), sampleRate)
      : frames,
    estimatedBytes,
    exportEstimatedBytes,
  };
}

/** The offline graph may allocate at most one shared source-node budget. */
export function assertWavSourceOccurrenceBudget(
  events: readonly ScheduledEvent[],
  audioClipPlans: readonly AudioClipPlaybackPlan[],
): void {
  const total = events.length + audioClipPlans.length;
  if (!Number.isSafeInteger(total) || total > MAX_WAV_SCHEDULE_EVENTS) {
    throw new ScheduleEventLimitError(
      MAX_WAV_SCHEDULE_EVENTS,
      Number.isSafeInteger(total) ? total : Number.MAX_SAFE_INTEGER,
    );
  }
}

/**
 * Bound process-wide peak memory before OfflineAudioContext construction.
 * Resolver/hash adds two transient copies of the largest asset; offline decode
 * keeps one transient copy alongside verified bytes, decoded buffers, output,
 * and buffers retained by concurrent sessions.
 */
export function assertWavCombinedResourceBudget(
  plan: WavRenderPlan,
  preparedAudio: PreparedAudioAssets,
  retainedDecodedBytes = 0,
  derivedBytes = 0,
): number {
  const assets = estimatePreparedAudioResources(preparedAudio, plan.sampleRate);
  const assetId = preparedAudio.assets[0]?.asset.id ?? null;
  const resolvePeakBytes = checkedAudioResourceTotal([
    assets.rawBytes,
    assets.largestRawAssetBytes,
    assets.largestRawAssetBytes,
    retainedDecodedBytes,
    derivedBytes,
  ], assetId);
  const renderPeakBytes = checkedAudioResourceTotal([
    plan.exportEstimatedBytes,
    assets.rawBytes,
    assets.largestRawAssetBytes,
    assets.decodedBytes,
    retainedDecodedBytes,
    derivedBytes,
  ], assetId);
  const estimatedPeakBytes = Math.max(resolvePeakBytes, renderPeakBytes);
  if (estimatedPeakBytes > MAX_WAV_TOTAL_ESTIMATED_BYTES) {
    throw new AudioAssetPlaybackError(
      'resource-limit',
      assetId,
      'WAV render and audio assets exceed the combined memory limit.',
    );
  }
  return estimatedPeakBytes;
}

/** Metadata-only WAV peak used for atomic reservation before resolver I/O. */
export function assertWavProjectCombinedResourceBudget(
  plan: WavRenderPlan,
  project: Project,
  retainedDecodedBytes = 0,
  derivedBytes = estimateAudioWarpDerivedBytes(project),
): number {
  const assetPeak = assertProjectAudioAssetCombinedResourceBudget(
    project,
    plan.sampleRate,
    retainedDecodedBytes,
    derivedBytes,
  );
  const assets = estimateProjectAudioResources(project, plan.sampleRate);
  const renderPeakBytes = checkedAudioResourceTotal([
    plan.exportEstimatedBytes,
    assets.rawBytes,
    assets.largestRawAssetBytes,
    assets.decodedBytes,
    retainedDecodedBytes,
    derivedBytes,
  ]);
  const estimatedPeakBytes = Math.max(assetPeak.resolvePeakBytes, renderPeakBytes);
  if (estimatedPeakBytes > MAX_WAV_TOTAL_ESTIMATED_BYTES) {
    throw new AudioAssetPlaybackError(
      'resource-limit',
      firstReferencedReadyAudioAssetId(project),
      'WAV render and audio assets exceed the combined memory limit.',
    );
  }
  return estimatedPeakBytes;
}

/** Clamp a float sample to [-1, 1] and convert to a signed 16-bit int. */
export function floatToInt16(sample: number): number {
  const clamped = sample < -1 ? -1 : sample > 1 ? 1 : sample;
  // Asymmetric range: negative scales by 0x8000, positive by 0x7FFF.
  return clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
}

/**
 * Encode interleaved/planar channel data to a 16- or 24-bit PCM WAV.
 *
 * With no options (16-bit, no dither) the output is byte-identical to the
 * original PCM16 encoder.
 *
 * Accepts either an AudioBuffer or an array of per-channel Float32Arrays. Pure:
 * no Web Audio dependency beyond reading the buffer, no I/O. Returns an
 * ArrayBuffer containing a complete RIFF/WAVE file.
 */
export function encodeWav(
  source: AudioBuffer | Float32Array[],
  sampleRate?: number,
  options: WavEncodeOptions = {},
): ArrayBuffer {
  const encoder = prepareWavEncoder(source, sampleRate, options);
  encoder.writeFrames(0, encoder.numFrames);
  return encoder.buffer;
}

export type EncodeWavAsyncOptions = Readonly<{
  signal?: AbortSignal;
  onProgress?: (progress: number) => void;
  /** Test seam and host-specific scheduling hook. */
  yieldControl?: () => Promise<void>;
  chunkFrames?: number;
}>;

/**
 * Encode the same PCM contract as `encodeWav`, yielding between bounded frame
 * ranges so multi-minute local transforms do not freeze the editor UI.
 */
export async function encodeWavAsync(
  source: AudioBuffer | Float32Array[],
  sampleRate?: number,
  options: EncodeWavAsyncOptions = {},
  encodeOptions: WavEncodeOptions = {},
): Promise<ArrayBuffer> {
  const encoder = prepareWavEncoder(source, sampleRate, encodeOptions);
  const chunkFrames =
    Number.isSafeInteger(options.chunkFrames) && (options.chunkFrames ?? 0) > 0
      ? (options.chunkFrames as number)
      : 524_288;
  const yieldControl = options.yieldControl ?? yieldToEventLoop;
  throwIfEncodingAborted(options.signal);
  options.onProgress?.(0);

  for (let start = 0; start < encoder.numFrames; start += chunkFrames) {
    throwIfEncodingAborted(options.signal);
    const end = Math.min(encoder.numFrames, start + chunkFrames);
    encoder.writeFrames(start, end);
    options.onProgress?.(encoder.numFrames === 0 ? 1 : end / encoder.numFrames);
    if (end < encoder.numFrames) await yieldControl();
  }
  throwIfEncodingAborted(options.signal);
  options.onProgress?.(1);
  return encoder.buffer;
}

type WavEncoder = Readonly<{
  buffer: ArrayBuffer;
  numFrames: number;
  writeFrames: (startFrame: number, endFrame: number) => void;
}>;

/** Fixed seed: the same render always dithers to the same bytes (reproducible exports). */
const DITHER_SEED = 0x43545335;

/** TPDF noise of +/-1 LSB: the difference of two uniform values. */
function createTpdfNoise(): () => number {
  let seed = DITHER_SEED;
  const uniform = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  return () => uniform() - uniform();
}

/** Clamp to [-1, 1] and convert to a signed 24-bit int (asymmetric full scale). */
export function floatToInt24(sample: number): number {
  const clamped = sample < -1 ? -1 : sample > 1 ? 1 : sample;
  return clamped < 0 ? Math.round(clamped * 0x800000) : Math.round(clamped * 0x7fffff);
}

function prepareWavEncoder(
  source: AudioBuffer | Float32Array[],
  sampleRate?: number,
  options: WavEncodeOptions = {},
): WavEncoder {
  const bitDepth = options.bitDepth ?? 16;
  if (!WAV_BIT_DEPTHS.includes(bitDepth)) {
    throw new RangeError(`Unsupported WAV bit depth: ${String(bitDepth)}`);
  }
  const nextNoise = bitDepth === 16 && options.dither === true ? createTpdfNoise() : undefined;
  const channels: Float32Array[] = Array.isArray(source)
    ? source
    : collectChannels(source);
  const rate = sampleRate ?? (Array.isArray(source) ? RENDER_SAMPLE_RATE : source.sampleRate);
  const numChannels = channels.length;
  const numFrames = channels.reduce((max, channel) => Math.max(max, channel.length), 0);
  const bytesPerSample = bitDepth / 8;
  const blockAlign = numChannels * bytesPerSample;
  const byteRate = rate * blockAlign;
  const dataSize = numFrames * blockAlign;
  // RIFF chunks are word-aligned: an odd data chunk gets one zero pad byte that
  // counts toward the RIFF size but not the data size. Check the 32-bit RIFF
  // limit before any allocation.
  const padBytes = dataSize % 2;
  const totalBytes = 44 + dataSize + padBytes;
  if (!Number.isSafeInteger(totalBytes) || totalBytes > 0xffffffff) {
    throw new RangeError('WAV output exceeds the 4 GiB RIFF size limit');
  }
  const buffer = new ArrayBuffer(totalBytes);
  const view = new DataView(buffer);

  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataSize + padBytes, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitDepth, true);
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataSize, true);

  return {
    buffer,
    numFrames,
    writeFrames(startFrame, endFrame) {
      let offset = 44 + startFrame * blockAlign;
      for (let frame = startFrame; frame < endFrame; frame += 1) {
        for (let channelIndex = 0; channelIndex < numChannels; channelIndex += 1) {
          const channel = channels[channelIndex];
          const sample = channel && frame < channel.length ? (channel[frame] ?? 0) : 0;
          if (bitDepth === 24) {
            const pcm = floatToInt24(sample);
            view.setUint8(offset, pcm & 0xff);
            view.setUint8(offset + 1, (pcm >> 8) & 0xff);
            view.setUint8(offset + 2, (pcm >> 16) & 0xff);
          } else if (nextNoise && sample !== 0) {
            // Exact digital silence is never dithered (and does not advance the PRNG).
            view.setInt16(offset, ditherToInt16(sample, nextNoise()), true);
          } else {
            view.setInt16(offset, floatToInt16(sample), true);
          }
          offset += bytesPerSample;
        }
      }
    },
  };
}

function ditherToInt16(sample: number, noise: number): number {
  const clamped = sample < -1 ? -1 : sample > 1 ? 1 : sample;
  const scaled = (clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff) + noise;
  return Math.max(-0x8000, Math.min(0x7fff, Math.round(scaled)));
}

function throwIfEncodingAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  const error = new Error('WAV encoding was cancelled');
  error.name = 'AbortError';
  throw error;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** Read all channels of an AudioBuffer into Float32Arrays. */
function collectChannels(buffer: AudioBuffer): Float32Array[] {
  const channels: Float32Array[] = [];
  for (let ch = 0; ch < buffer.numberOfChannels; ch += 1) {
    channels.push(buffer.getChannelData(ch));
  }
  return channels;
}

/** Write a short ASCII string into a DataView at the given byte offset. */
function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i += 1) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}

/**
 * Build the exact event schedule used by offline WAV render.
 *
 * The shared project flattener embeds each drum clip's persisted groove. The
 * same pure occurrence resolver used by live scheduling resolves every event.
 */
export function buildWavScheduleEvents(project: Project): ScheduledEvent[] {
  assertScheduleEventBudget(project, {
    limit: MAX_WAV_SCHEDULE_EVENTS,
    projection: 'audible',
    density: {
      windowBeats: RUNTIME_SCHEDULE_DENSITY_WINDOW_BEATS,
      maxEventsPerWindow: MAX_RUNTIME_EVENTS_PER_DENSITY_WINDOW,
    },
  });
  const events: ScheduledEvent[] = [];
  for (const event of buildScheduleEvents(project)) {
    const resolved = resolveDrumOccurrence(event, event.beat);
    if (resolved) events.push(resolved);
  }
  // Offline voices are allocated for the whole song in one pass. Their
  // reap/steal logic assumes nondecreasing start times, so normalize the
  // otherwise-unsorted project traversal here. Array#sort is stable, retaining
  // deterministic source order for events that share an onset.
  events.sort((left, right) => left.beat - right.beat);
  return events;
}

/** Build the one-shot Audio Clip projection shared with live lookahead. */
export function buildWavAudioClipPlans(project: Project): AudioClipPlaybackPlan[] {
  const { tempo } = createProjectMusicalTime(project);
  try {
    const index = createAudioClipPlaybackIndex(project, { tempo });
    return planAudioClipPlaybackWindow(project, {
      windowStartBeat: 0,
      windowEndBeat: project.lengthBeats,
      tempo,
      transportLoop: null,
      index,
    });
  } catch (error) {
    if (error instanceof AudioClipPlanLimitError) {
      throw new ScheduleEventLimitError(
        MAX_WAV_SCHEDULE_EVENTS,
        error.observed,
      );
    }
    throw error;
  }
}

import { ccValue, copyMidiCc, type MidiCcSnapshot } from './midiCcState';
function offlineProject(p:Project,options:WavRenderOptions) {
  const snapshot=copyMidiCc(options.midiCcSnapshot);
  if (!p.modulationRoutes?.some(r=>r.source.type==='midi-cc')) return p;
  return {...p,modulationRoutes:p.modulationRoutes.filter(r=>r.source.type!=='midi-cc'||ccValue(r.source,snapshot)!==undefined)};
}

export type WavRenderOptions = WavFormatOptions & Readonly<{
  midiCcSnapshot?:MidiCcSnapshot;
  automationWriteLimit?:number;
  /**
   * Export only [startBeat, endBeat) (from `resolveExportRange`). The song is
   * rendered from beat 0 so automation, tempo and voices that began before the
   * range are exact, then the output before startBeat is trimmed. Notes that
   * start before the range and still sound at its start are kept; nothing starts
   * at or after endBeat, and notes that started earlier ring out with the same
   * release tail as a full-song export. Omitted: whole song (unchanged bytes).
   */
  range?: WavRenderRange;
  audioAssetResolver?: AudioAssetBytesResolver | null;
  audioAssetCache?: AudioAssetPlaybackCache;
  audioClipBufferCache?: AudioClipBufferCache;
  signal?: AbortSignal;
  /** Pad the output with silence to at least this many frames (stem alignment). */
  minFrames?: number;
  /** When isolating a source stem, preserve the mix's mute, solo and route gates. */
  respectMixRouting?: boolean;
  /** Measure integrated loudness after rendering (read-only; bytes are unchanged). */
  measureLoudness?: boolean;
  /** Apply one gain toward −14 LUFS, capped at −1 dBTP, before encoding. Default off. */
  normalize?: boolean;
}>;

/** What the render measured; `appliedGainDb` is 0 unless `normalize` was on. */
export type WavRenderLevels = Readonly<{
  /** Integrated loudness of the render before any gain; -Infinity when too short or quiet to measure. */
  loudness: number;
  /** Loudness measured again on the final (gained) samples; equals `loudness` when not normalized. */
  outputLoudness: number;
  /** Encoded true peak in dBTP; only measured when normalizing. */
  outputPeak?: number;
  appliedGainDb: number;
  limitedByPeak: boolean;
  normalized: boolean;
}>;

export type WavRenderScope =
  | Readonly<{ kind: 'mix' }>
  | Readonly<{ kind: 'selected-track'; trackId: string | null }>;

export class WavRenderScopeError extends Error {
  readonly code = 'invalid-render-scope' as const;

  constructor(readonly reason: 'no-selection' | 'missing-track' | 'unsupported-track') {
    super(
      reason === 'no-selection'
        ? 'Select an Instrument, Drum, or Audio Track to export.'
        : reason === 'missing-track'
          ? 'The selected Track no longer exists.'
          : 'Master and Bus Tracks cannot be exported as selected-Track WAV files.',
    );
    this.name = 'WavRenderScopeError';
  }
}

/**
 * Build the source-only Project used by scheduling, asset resolution and
 * resource accounting. The original snapshot and every retained nested value
 * remain immutable.
 */
export function resolveWavRenderProject(
  project: Project,
  scope: WavRenderScope,
): Project {
  if (scope.kind === 'mix') return project;
  if (scope.trackId === null) throw new WavRenderScopeError('no-selection');
  const selected = project.tracks.find((track) => track.id === scope.trackId);
  if (!selected) throw new WavRenderScopeError('missing-track');
  if (!['instrument', 'drum', 'audio'].includes(selected.type)) {
    throw new WavRenderScopeError('unsupported-track');
  }
  if (selected.type === 'audio') {
    assertSelectedAudioSourcesAvailable(project, selected.id);
  }
  return retainWavSources(project, new Set([selected.id]));
}

function retainWavSources(project: Project, trackIds: ReadonlySet<string>): Project {
  return {
    ...project,
    tracks: project.tracks.map((track) => {
      if (trackIds.has(track.id)) return track;
      const { sampler, ...silent } = track;
      return {
        ...silent,
        clips: [],
        ...(track.role === 'learning.chords' ? { role: 'general' as const } : {}),
      };
    }),
    audioTakeFolders: project.audioTakeFolders.filter(
      (folder) => trackIds.has(folder.trackId),
    ),
  };
}

/**
 * Audio planners intentionally ignore unresolved legacy metadata so old
 * Projects can still open. A selected-Track export must instead fail before
 * resource reservation or rendering; silently producing a partial/silent WAV
 * would misrepresent the Track.
 */
function assertSelectedAudioSourcesAvailable(
  project: Project,
  trackId: string,
): void {
  const assetsById = new Map(project.audioAssets.map((asset) => [asset.id, asset]));
  const referencedAssetIds: string[] = [];
  const selected = project.tracks.find((track) => track.id === trackId);
  for (const clip of selected?.clips ?? []) {
    if (clip.type !== 'audio') continue;
    if (!clip.audioAssetId) {
      throw new AudioAssetPlaybackError(
        'asset-missing',
        null,
        'The selected Audio Clip has no source asset.',
      );
    }
    referencedAssetIds.push(clip.audioAssetId);
  }
  for (const folder of project.audioTakeFolders) {
    if (folder.trackId !== trackId) continue;
    for (const take of folder.takes) referencedAssetIds.push(take.audioAssetId);
  }
  for (const assetId of new Set(referencedAssetIds)) {
    const asset = assetsById.get(assetId);
    if (!asset) {
      throw new AudioAssetPlaybackError(
        'asset-missing',
        assetId,
        'The selected Audio source metadata is missing.',
      );
    }
    if (asset.availability !== 'ready') {
      throw new AudioAssetPlaybackError(
        'asset-unavailable',
        assetId,
        'The selected Audio source is unavailable. Relink it before export.',
      );
    }
  }
}

/** Resolve the selected source's enabled, positive-gain downstream closure. */
export function resolveSelectedTrackRoutingMix(
  project: Project,
  trackId: string,
  plan: CompiledAudioRoutingPlan,
  mix?: ResolvedAudioRoutingMix,
): ResolvedAudioRoutingMix {
  const sends = resolveRoutingSendLevels(project);
  const groups = resolveVcaByTrack(project.vcaGroups);
  const audible = mix ? mix.audibleChannelIds.has(trackId) : !groups.get(trackId)?.mute;
  const audibleChannelIds = new Set<string>(audible ? [trackId] : []);
  const activeEdgeIds = new Set<string>();
  const edgeGains = new Map<string, number>();
  const pending = [...audibleChannelIds];
  while (pending.length > 0) {
    const sourceId = pending.shift();
    if (!sourceId) continue;
    for (const edge of plan.edges) {
      if (edge.sourceTrackId !== sourceId) continue;
      const key = audioRoutingEdgeKey(edge);
      if (mix && !mix.activeEdgeIds.has(key)) continue;
      if (mix && edge.destination.type === 'bus' && !mix.audibleChannelIds.has(edge.destination.trackId)) continue;
      if (edge.destination.type === 'bus' && groups.get(edge.destination.trackId)?.mute) continue;
      const send = edge.kind === 'send' ? sends.get(edge.sendId) : null;
      if (edge.kind === 'send' && !send?.canOpen) continue;
      const gain = send?.gain ?? 1;
      activeEdgeIds.add(key);
      edgeGains.set(key, gain);
      if (
        edge.destination.type === 'bus'
        && !audibleChannelIds.has(edge.destination.trackId)
      ) {
        audibleChannelIds.add(edge.destination.trackId);
        pending.push(edge.destination.trackId);
      }
    }
  }
  for (const edge of plan.edges) {
    const key = audioRoutingEdgeKey(edge);
    if (!edgeGains.has(key)) edgeGains.set(key, 0);
  }
  return { audibleChannelIds, activeEdgeIds, edgeGains };
}

/**
 * Rendered audio and its process-wide memory reservation.
 *
 * The caller must release the lease only after the browser download handoff or
 * native file gateway has settled. Release is idempotent.
 */
export type WavRenderLease = Readonly<{
  blob: Blob;
  levels?: WavRenderLevels;
  readonly released: boolean;
  release: () => void;
}>;

/**
 * Render a project to a WAV Blob via an OfflineAudioContext.
 *
 * Builds the per-track graph + voices, schedules every note/drum event at its
 * resolved offline time, renders, and encodes. Loop and metronome are not part
 * of an exported render (the song plays once, no click).
 */
export async function renderProjectToWav(
  project: Project,
  options: WavRenderOptions = {},
): Promise<WavRenderLease> {
  project=offlineProject(project,options);
  const routingPlan = requireCompiledRouting(project);
  const routingMix = resolveAudioRoutingMix(project, routingPlan);
  return renderWavWithRouting(project, project, routingPlan, routingMix, options);
}

export type M4aRenderOptions = Omit<WavRenderOptions, 'bitDepth' | 'dither'> & Readonly<{
  bitrate?: number;
}>;

/** Render the same mix as WAV, then encode its Float32 samples as AAC. */
export async function renderProjectToM4a(
  project: Project,
  options: M4aRenderOptions = {},
): Promise<WavRenderLease> {
  options.signal?.throwIfAborted();
  project=offlineProject(project,options);
  const routingPlan = requireCompiledRouting(project);
  const routingMix = resolveAudioRoutingMix(project, routingPlan);
  return renderWavWithRouting(project, project, routingPlan, routingMix, options, { bitrate: options.bitrate });
}

export async function renderSelectedTrackToWav(
  project: Project,
  trackId: string | null,
  options: WavRenderOptions = {},
): Promise<WavRenderLease> {
  return renderWavWithRouting(...selectedTrackInputs(offlineProject(project,options), trackId, options.respectMixRouting), options);
}

function selectedTrackInputs(project: Project, trackId: string | null, respectMixRouting = false) {
  const sourceProject = resolveWavRenderProject(project, {
    kind: 'selected-track',
    trackId,
  });
  const compiledRouting = requireCompiledRouting(project);
  const routingMix = resolveSelectedTrackRoutingMix(
    project,
    trackId as string,
    compiledRouting,
    respectMixRouting ? resolveAudioRoutingMix(project, compiledRouting) : undefined,
  );
  return [project, sourceProject, compiledRouting, routingMix] as const;
}

/** Plan one selected-Track render without allocating audio, for stem sizing. */
export function planSelectedTrackWavRender(
  project: Project,
  trackId: string,
  options: WavRenderOptions = {},
  minFrames = options.minFrames,
): WavRenderPlan {
  return prepareWavRender(...selectedTrackInputs(offlineProject(project,options), trackId, options.respectMixRouting), {
    ...options,
    minFrames,
  }).plan;
}

/** Isolate paths feeding the Bus and send its post-fader output to the WAV Master. */
function resolveBusWavScope(project: Project, busId: string) {
  const compiled = requireCompiledRouting(project);
  const mix = resolveAudioRoutingMix(project, compiled);
  if (
    !project.tracks.some((track) => track.id === busId && track.type === 'bus')
    || !mix.audibleChannelIds.has(busId)
  ) {
    throw new Error('Choose an audible Bus Track to export.');
  }

  // Walk backwards through the DAG. Keep only active edges entering the Bus
  // or an ancestor, so parallel dry outputs and unrelated returns cannot leak.
  const audibleChannelIds = new Set([busId]);
  const incoming = new Map<string, CompiledAudioRoutingEdge[]>();
  for (const edge of compiled.edges) {
    if (
      edge.destination.type !== 'bus'
      || !mix.activeEdgeIds.has(audioRoutingEdgeKey(edge))
    ) continue;
    const edges = incoming.get(edge.destination.trackId) ?? [];
    edges.push(edge);
    incoming.set(edge.destination.trackId, edges);
  }
  const edges: CompiledAudioRoutingEdge[] = [];
  const edgeGains = new Map<string, number>();
  for (const trackId of [...compiled.topologicalTrackIds].reverse()) {
    if (!audibleChannelIds.has(trackId)) continue;
    for (const edge of incoming.get(trackId) ?? []) {
      audibleChannelIds.add(edge.sourceTrackId);
      edges.push(edge);
      const key = audioRoutingEdgeKey(edge);
      edgeGains.set(key, mix.edgeGains.get(key)!);
    }
  }
  const output: CompiledAudioRoutingEdge = {
    kind: 'output', sourceTrackId: busId, destination: { type: 'master' },
  };
  edges.push(output);
  edgeGains.set(audioRoutingEdgeKey(output), 1);
  for (const track of project.tracks) {
    if (track.type === 'audio' && audibleChannelIds.has(track.id)) {
      assertSelectedAudioSourcesAvailable(project, track.id);
    }
  }
  return {
    sourceProject: retainWavSources(project, audibleChannelIds),
    routingPlan: { ...compiled, edges },
    routingMix: { audibleChannelIds, activeEdgeIds: new Set(edgeGains.keys()), edgeGains },
  };
}

export function planBusTrackWavRender(
  project: Project,
  busId: string,
  options: WavRenderOptions = {},
): WavRenderPlan {
  project=offlineProject(project,options);
  const { sourceProject, routingPlan, routingMix } = resolveBusWavScope(project, busId);
  return prepareWavRender(project, sourceProject, routingPlan, routingMix, options).plan;
}

export async function renderBusTrackToWav(
  project: Project,
  busId: string,
  options: WavRenderOptions = {},
): Promise<WavRenderLease> {
  project=offlineProject(project,options);
  const { sourceProject, routingPlan, routingMix } = resolveBusWavScope(project, busId);
  return renderWavWithRouting(project, sourceProject, routingPlan, routingMix, options);
}

function prepareWavRender(
  fullProject: Project,
  fullSourceProject: Project,
  routingPlan: CompiledAudioRoutingPlan,
  routingMix: ResolvedAudioRoutingMix,
  options: WavRenderOptions,
) {
  const range = options.range;
  // A range render ends the "song" at the range end, so every length-based rule
  // (tail, automation window, budgets) sees the same project as a full export.
  const project = wavProjectThroughEnd(fullProject, range);
  const sourceProject = wavProjectThroughEnd(fullSourceProject, range);
  const events = wavEventsThroughEnd(buildWavScheduleEvents(sourceProject), range);
  const audioClipPlans = buildWavAudioClipPlans(sourceProject);
  const plan = planResolvedWavRender(project, events, audioClipPlans, {
    plan: routingPlan,
    audibleChannelIds: routingMix.audibleChannelIds,
    activeEdgeIds: routingMix.activeEdgeIds,
  }, options, options.minFrames);
  return { project, sourceProject, events, audioClipPlans, plan };
}

type DryLease = {
  sampleRate: number;
  channelCount: 1 | 2;
  pcmLeft: Float32Array;
  pcmRight: Float32Array;
  release: () => void;
};

// Capture dry voices before the track inserts, sends and master limiter.
// Playback feeds these dry voices into the normal live channel input.
export async function renderFrozenTrackPcm(project: Project, trackId: string) {
  const dry = { ...project,
    tracks:project.tracks.map(t=>({...t,clips:t.clips.map(c=>c.automationLanes?{...c,automationLanes:c.automationLanes.filter(l=>l.target.type==='track-filter-cutoff')}:c)})),
    modulationRoutes:project.modulationRoutes.filter(r=>r.target.type==='track-filter-cutoff'&&r.source.type!=='midi-cc'),
    automationLanes: project.automationLanes.filter(l => isPlaybackTarget(l.target)), vcaGroups: [], sidechains: [] };
  return renderWavWithRouting(...selectedTrackInputs(dry, trackId), {}, trackId);
}

async function renderWavWithRouting(
  fullProject: Project,
  fullSourceProject: Project,
  routingPlan: CompiledAudioRoutingPlan,
  routingMix: ResolvedAudioRoutingMix,
  options: WavRenderOptions,
  m4a?: { bitrate: number | undefined },
): Promise<WavRenderLease>;
async function renderWavWithRouting(
  fullProject: Project,
  fullSourceProject: Project,
  routingPlan: CompiledAudioRoutingPlan,
  routingMix: ResolvedAudioRoutingMix,
  options: WavRenderOptions,
  dryTrackId: string,
): Promise<DryLease>;
async function renderWavWithRouting(
  fullProject: Project,
  fullSourceProject: Project,
  routingPlan: CompiledAudioRoutingPlan,
  routingMix: ResolvedAudioRoutingMix,
  options: WavRenderOptions,
  output?: string | { bitrate: number | undefined },
): Promise<WavRenderLease | DryLease> {
  const dryTrackId = typeof output === 'string' ? output : undefined;
  const m4a = typeof output === 'object' ? output : undefined;
  const cc=copyMidiCc(options.midiCcSnapshot);
  const spend=writeBudget(Math.min(options.automationWriteLimit ?? 1_000_000,1_000_000));
  const sidechains = activeSidechains(fullProject);

  const { project, sourceProject, events, audioClipPlans, plan: wavPlan } = prepareWavRender(
    fullProject, fullSourceProject, routingPlan, routingMix, options,
  );
  const pcmBytes = (wavPlan.frames + (options.range?.startTick ? wavPlan.outputFrames : 0))
    * RENDER_CHANNELS * Float32Array.BYTES_PER_ELEMENT;
  const plan = m4a ? {
    ...wavPlan,
    exportEstimatedBytes: Math.max(wavPlan.exportEstimatedBytes,
      pcmBytes + estimateM4aEncodingBytes(wavPlan.outputFrames)),
  } : wavPlan;
  const range = options.range;
  assertRoutingGraphNodeBudget(project, routingPlan, 'disabled');
  const { index: musicalTime, tempo } = createProjectMusicalTime(project);
  const audioAssetCache = options.audioAssetCache ?? getAudioAssetPlaybackCache();
  const derivedCache = options.audioClipBufferCache ?? getAudioClipBufferCache();
  // Unleased buffers have no reason to count against a new offline render;
  // active live sessions and in-flight decodes remain reserved and budgeted.
  audioAssetCache.clearUnused();

  // Reserve the complete metadata-only peak atomically before resolver I/O or
  // OfflineAudioContext allocation. Success transfers it to the returned lease
  // so the platform save handoff remains covered too.
  let warpResources = estimateAudioWarpResourcePeakBytes(
    sourceProject,
    derivedCache,
  );
  const estimatedPeakBytes = assertWavProjectCombinedResourceBudget(
    plan,
    sourceProject,
    audioAssetCache.retainedDecodedBytes,
    warpResources.estimatedPeakBytes,
  );
  const resourceReservation = reserveProjectAudioAssetResourceBudget(
    sourceProject,
    estimatedPeakBytes - warpResources.retainedDerivedBytes,
  );
  let reservationTransferred = false;

  try {
    // Byte existence, length/checksum and decoded-memory budgets are verified
    // before allocating an OfflineAudioContext or output graph.
    let preparedAudio = await preflightProjectAudioAssets(sourceProject, {
      ...(options.audioAssetResolver !== undefined
        ? { resolver: options.audioAssetResolver }
        : {}),
      cache: audioAssetCache,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    // Resolver I/O may overlap cache settlement. Recompute and resize the
    // non-overlapping phase envelope before OfflineAudioContext allocation.
    warpResources = estimateAudioWarpResourcePeakBytes(
      sourceProject,
      derivedCache,
    );
    const preparedPeakBytes = assertWavCombinedResourceBudget(
      plan,
      preparedAudio,
      audioAssetCache.retainedDecodedBytes,
      warpResources.estimatedPeakBytes,
    );
    resourceReservation.resize(
      preparedPeakBytes - warpResources.retainedDerivedBytes,
    );

    const samplerId = sourceProject.tracks.find(t => t.id === dryTrackId)?.sampler?.audioAssetId;
    const dryAsset = sourceProject.audioAssets.find(asset => asset.id === samplerId);
    const dryChannels = dryAsset?.availability === 'ready' && dryAsset.channelCount > 1 ? 2 : 1;
    const ctx = new OfflineAudioContext(dryTrackId ? dryChannels : RENDER_CHANNELS, plan.frames, plan.sampleRate);

    // Master bus topology and gain policy are shared with live playback.
    if (hasInsertAutomation(project, 'reverb', routingMix.audibleChannelIds)) {
      await prepareAutomatedReverb(ctx);
      throwIfEncodingAborted(options.signal);
    }
    let failed = false;
    const failProcessor = () => { failed = true; };
    const { master, limiter, panner } = buildMasterBus(ctx, ctx.destination, masterControls(project).pan);
    const masterAutomation = new MasterAutomationGraph(ctx, master, panner?.pan);
    let graphs = new Map<string, TrackGraph>();
    const synths = new Map<string, ReturnType<typeof instrumentVoiceManager>>();
    const drums = new Map<string, DrumVoiceManager>();
    const audioVoices = new Map<string, AudioClipVoiceManager>();
    let audioBuffers: AudioClipPlaybackBufferLease | null = null;
    let renderOutput: GainNode | null = null;
    let lease: WavRenderLease;
    try {
      const sourceBuffers = await acquireProjectAudioBuffers(preparedAudio, ctx, {
        cache: audioAssetCache,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      audioBuffers = await acquireAudioClipPlaybackBuffers(
        sourceProject,
        preparedAudio,
        sourceBuffers,
        ctx,
        {
          cache: derivedCache,
          resourceBudget: resourceReservation,
          ...(options.signal ? { signal: options.signal } : {}),
        },
      );
      // Decoded buffers no longer retain the verified source payload. Releasing
      // this function's raw references keeps render/encode peak memory bounded.
      preparedAudio = { assets: [], estimatedDecodedBytes: 0 };
      applyMasterMix(master, project.tracks, 0, 'immediate');

      let graphDestination: AudioNode = master;
      if (plan.fadeStartSeconds !== null) {
        // This render-owned post-effect bus makes the final fade sample-accurate
        // without changing the persisted Master fader or the live engine graph.
        renderOutput = ctx.createGain();
        renderOutput.gain.value = 1;
        renderOutput.connect(master);
        scheduleWavFinalFade(renderOutput.gain, plan);
        graphDestination = renderOutput;
      }

      // Offline exports deliberately omit UI meters. Registering their analysers
      // would replace the live meter registry and retain the offline context.
      graphs = buildTrackGraphs(
        ctx,
        masterAutomation.input(project, graphDestination, failProcessor),
        project,
        0,
        'disabled',
        routingPlan,
        routingMix, undefined, failProcessor,
      );
      if (!dryTrackId && sidechains.size) {
        configureSidechains(graphs, sidechains);
        // Stems also need trigger times from tracks outside the exported mix.
        const triggers = fullSourceProject === fullProject
          ? events : wavEventsThroughEnd(buildWavScheduleEvents(project), range);
        const clips = fullSourceProject === fullProject ? audioClipPlans : buildWavAudioClipPlans(project);
        scheduleSidechains(graphs, sidechains, [
          ...triggers.map(e => ({
            trackId: (e.payload as SchedulePayload).trackId, time: tempo.beatToSeconds(e.beat),
          })),
          ...clips.map(c => ({ trackId: c.trackId, time: tempo.beatToSeconds(c.startBeat) })),
        ]);
      }
      const tempoChangeBeats = project.tempoMap.slice(1).map((event) => event.beat);
      const cutoffLanes = activeFilterCutoffLanes(project);
      scheduleMixWindow(fullProject, graphs, masterAutomation, routingMix.audibleChannelIds, {
        cc, spend, startBeat: 0, endBeat: project.lengthBeats, includeEnd: true, loop: null,
        tempoChangeBeats, sourceTempo: tempo, transportTempo: tempo, anchorBeat: 0, anchorTime: 0,
      }, undefined, true);
      let sharedDrumNoise: AudioBuffer | undefined;
      for (const track of sourceProject.tracks) {
        const graph = graphs.get(track.id);
        if (!graph) continue;
        const input = track.id === dryTrackId ? ctx.destination : graph.input;
        if (track.type === 'drum') {
          sharedDrumNoise ??= createNoiseBuffer(ctx);
          drums.set(
            track.id,
            new DrumVoiceManager(ctx, input, sharedDrumNoise),
          );
        } else if (track.type === 'instrument') {
          synths.set(track.id, instrumentVoiceManager(ctx, input, track, sourceProject, audioBuffers.source));
        } else if (track.type === 'audio') {
          audioVoices.set(track.id, new AudioClipVoiceManager(ctx, graph.input));
        }
      }

      // Schedule everything through the same tempo map used by live playback.
      for (const ev of events) {
        const time = beatToTime(ev.beat, tempo, 0, 0);
        const payload = ev.payload as SchedulePayload;
        if (payload.kind === 'note') {
          const synth = synths.get(payload.trackId);
          if (synth) {
            const cutoff = cutoffLanes.get(payload.trackId);
            const noteOptions = payload.midiExpression
              ? {
                  midiExpression: {
                    ...(payload.midiExpression.pitchBendCents !== undefined
                      ? { pitchBendCents: payload.midiExpression.pitchBendCents }
                      : {}),
                    ...(payload.midiExpression.expression !== undefined
                      ? { expression: payload.midiExpression.expression }
                      : {}),
                    ...(payload.midiExpression.modulation !== undefined
                      ? { modulation: payload.midiExpression.modulation }
                      : {}),
                    ...(payload.midiExpression.pitchBendCurve
                      ? {
                          pitchBendCurve: payload.midiExpression.pitchBendCurve.map((pt) => ({
                            offsetSeconds: beatDurationSeconds(musicalTime, ev.beat, pt.offsetBeats),
                            cents: pt.cents,
                          })),
                        }
                      : {}),
                  },
                }
              : undefined;
            synth.noteOn(
              payload.pitch,
              time,
              beatDurationSeconds(musicalTime, ev.beat, payload.durationBeats),
              payload.velocity,
              noteOptions,
              cutoff ? (detune, stopTime) => scheduleFilterCutoff(
                  detune, cutoff, ev.beat, time, stopTime, tempo,
                  project.lengthBeats, null, tempoChangeBeats, fullProject, cc, spend,
                ) : undefined,
            );
          }
        } else {
          const drum = drums.get(payload.trackId);
          if (drum) {
            const choke = payload.chokedAtBeat === undefined
              ? undefined
              : { stopTime: tempo.beatToSeconds(payload.chokedAtBeat) };
            drum.trigger(payload.lane, time, payload.velocity, payload.voiceSeed, choke);
          }
        }
      }

      for (const audioPlan of audioClipPlans) {
        const voice = audioVoices.get(audioPlan.trackId);
        const buffer = audioBuffers.bufferForPlan(audioPlan);
        if (!voice) {
          throw new AudioAssetPlaybackError(
            'asset-unavailable',
            audioPlan.assetId,
            'The Audio Clip track output is unavailable.',
          );
        }
        if (!buffer) {
          throw new AudioAssetPlaybackError(
            'asset-missing',
            audioPlan.assetId,
            'A preflighted Audio Clip buffer is unavailable.',
          );
        }
        voice.schedule(
          audioPlan,
          buffer,
          beatToTime(audioPlan.startBeat, tempo, 0, 0),
        );
      }

      const rendered = await ctx.startRendering();
      if (failed) throw new Error('リバーブの処理に失敗しました。');
      if (m4a) options.signal?.throwIfAborted();
      if (dryTrackId) {
        const left = rendered.getChannelData(0);
        const claim = resourceReservation.claim(left.byteLength * dryChannels);
        return {
          sampleRate: rendered.sampleRate, channelCount: dryChannels,
          pcmLeft: left, pcmRight: dryChannels === 2 ? rendered.getChannelData(1) : left, release: claim.release,
        };
      }
      // Range exports trim first, so measurement and gain see only the exported range.
      let source: AudioBuffer | Float32Array[] = range
        ? trimLeadingFrames(
            rendered,
            tempo.beatToSeconds(range.startBeat),
            range.startTick > 0,
          )
        : rendered;
      let levels: WavRenderLevels | undefined;
      let normalizedWav: ArrayBuffer | undefined;
      if (options.normalize === true || options.measureLoudness === true) {
        // One channel list serves measurement, in-place gain and encoding.
        const channels = Array.isArray(source)
          ? source
          : Array.from({ length: rendered.numberOfChannels }, (_, ch) => rendered.getChannelData(ch));
        if (options.normalize === true) {
          const measured = await measureAudioLevels(channels, plan.sampleRate, { signal: options.signal });
          if (!Number.isFinite(measured.loudness)) {
            // Unmeasurable: export exactly as with normalize off.
            levels = {
              loudness: measured.loudness, outputLoudness: measured.loudness,
              appliedGainDb: 0, limitedByPeak: false, normalized: true,
            };
          } else {
            const first = normalizeGain(measured.loudness, measured.peak);
            let gainDb = first.gainDb;
            let limitedByPeak = first.limitedByPeak;
            scaleInPlace(channels, gainDb);
            source = channels;
            let outputPeak: number | undefined;
            if (!m4a) {
              const encodeOptions = { bitDepth: plan.bitDepth, dither: options.dither === true };
              normalizedWav = encodeWav(channels, plan.sampleRate, encodeOptions);
              outputPeak = await encodedPeakDbtp(normalizedWav, options.signal);
              // PCM rounding or dither can still cross the ceiling: lower by the excess, at most twice.
              for (let retry = 0; retry < 2 && outputPeak > NORMALIZE_TRUE_PEAK_CEILING_DBTP; retry += 1) {
                const drop = outputPeak - NORMALIZE_TRUE_PEAK_CEILING_DBTP + 0.005;
                scaleInPlace(channels, -drop);
                gainDb -= drop;
                limitedByPeak = true;
                normalizedWav = encodeWav(channels, plan.sampleRate, encodeOptions);
                outputPeak = await encodedPeakDbtp(normalizedWav, options.signal);
              }
            }
            const outputLoudness = await measureIntegratedLoudness(channels, plan.sampleRate, {
              signal: options.signal,
            });
            levels = {
              loudness: measured.loudness, outputLoudness,
              ...(outputPeak !== undefined ? { outputPeak } : {}),
              appliedGainDb: gainDb, limitedByPeak, normalized: true,
            };
          }
        } else {
          const loudness = await measureIntegratedLoudness(channels, plan.sampleRate, {
            signal: options.signal,
          });
          levels = { loudness, outputLoudness: loudness, appliedGainDb: 0, limitedByPeak: false, normalized: false };
        }
      }
      let blob: Blob;
      if (m4a) {
        const [left, right] = Array.isArray(source) ? source : collectChannels(source);
        blob = await encodePcmToM4a(left!, right!, plan.sampleRate, {
          ...(m4a.bitrate !== undefined ? { bitrate: m4a.bitrate } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        });
      } else {
        // Dither runs inside the WAV encoder, after any gain above.
        const wav = normalizedWav ?? encodeWav(source, plan.sampleRate, {
          bitDepth: plan.bitDepth,
          dither: options.dither === true,
        });
        blob = new Blob([wav], { type: 'audio/wav' });
      }
      lease = {
        blob,
        ...(levels ? { levels } : {}),
        get released() {
          return resourceReservation.released;
        },
        release: () => resourceReservation.release(),
      };
    } finally {
      for (const synth of synths.values()) synth.dispose();
      for (const drum of drums.values()) drum.dispose();
      for (const voice of audioVoices.values()) voice.dispose();
      masterAutomation.dispose();
      audioBuffers?.release();
      for (const graph of graphs.values()) graph.dispose();
      try {
        renderOutput?.disconnect();
      } catch {
        // The output bus may have failed before it connected to the master.
      }
      try {
        panner?.disconnect();
        master.disconnect();
      } catch {
        // The offline graph may already have been torn down after a render error.
      }
      try {
        limiter.disconnect();
      } catch {
        // The offline graph may already have been torn down after a render error.
      }
    }
    reservationTransferred = true;
    return lease;
  } finally {
    // Inner cleanup releases this export's decoded lease. Drop its now-unused
    // LRU entry before either relinquishing the reservation on failure or
    // transferring it to the successful WavRenderLease.
    try {
      audioAssetCache.clearUnused();
    } catch (error) {
      reservationTransferred = false;
      throw error;
    } finally {
      if (!reservationTransferred) resourceReservation.release();
    }
  }
}

/** Fade-in applied to the first frames of a range export that does not start at tick 0. */
const RANGE_START_FADE_SECONDS = 0.005;

function wavTrimFrames(frames: number, startSeconds: number, sampleRate: number): number {
  return Math.min(Math.max(0, frames - 1), Math.round(startSeconds * sampleRate));
}

/** Drop the audio before `startSeconds` (rounded to a whole frame, never emptying the buffer). */
function trimLeadingFrames(
  buffer: AudioBuffer,
  startSeconds: number,
  fadeIn: boolean,
): Float32Array[] {
  const startFrame = wavTrimFrames(buffer.length, startSeconds, buffer.sampleRate);
  const trimmed = collectChannels(buffer).map((channel) =>
    // Fading edits the samples, so copy them rather than touching the render buffer.
    fadeIn ? channel.slice(startFrame) : channel.subarray(startFrame));
  if (!fadeIn) return trimmed;
  // The cut can land mid-waveform; a short linear fade-in avoids a click.
  const fadeFrames = Math.round(RANGE_START_FADE_SECONDS * buffer.sampleRate);
  for (const channel of trimmed) {
    const frames = Math.min(fadeFrames, channel.length);
    for (let frame = 0; frame < frames; frame += 1) {
      channel[frame] = (channel[frame] ?? 0) * (frame / fadeFrames);
    }
  }
  return trimmed;
}

function scaleInPlace(channels: readonly Float32Array[], gainDb: number): void {
  if (gainDb === 0) return;
  const gain = 10 ** (gainDb / 20);
  for (const channel of channels) {
    for (let frame = 0; frame < channel.length; frame += 1) channel[frame] = channel[frame]! * gain;
  }
}

/** True peak of an encoded PCM WAV, one channel at a time to cap memory. */
async function encodedPeakDbtp(wav: ArrayBuffer, signal?: AbortSignal): Promise<number> {
  const view = new DataView(wav);
  const channelCount = view.getUint16(22, true);
  const bytes = view.getUint16(34, true) / 8;
  const frames = Math.floor((view.byteLength - 44) / (channelCount * bytes));
  let peak = -Infinity;
  for (let ch = 0; ch < channelCount; ch += 1) {
    const samples = new Float32Array(frames);
    for (let i = 0; i < frames; i += 1) {
      const at = 44 + (i * channelCount + ch) * bytes;
      if (bytes === 2) {
        const v = view.getInt16(at, true);
        samples[i] = v < 0 ? v / 0x8000 : v / 0x7fff;
      } else {
        const v = (view.getInt8(at + 2) << 16) | (view.getUint8(at + 1) << 8) | view.getUint8(at);
        samples[i] = v < 0 ? v / 0x800000 : v / 0x7fffff;
      }
    }
    peak = Math.max(peak, await measureTruePeak([samples], { signal }));
  }
  return peak;
}

function audioTailSources(
  plans: readonly AudioClipPlaybackPlan[],
  tempo: Readonly<{ beatToSeconds: (beat: number) => number }>,
  startBeat: number,
): Array<{ trackId: string; endSeconds: number }> {
  const startSeconds = tempo.beatToSeconds(startBeat);
  return plans.map((plan) => ({
    trackId: plan.trackId,
    endSeconds:
      tempo.beatToSeconds(plan.startBeat) - startSeconds + plan.durationSeconds,
  }));
}

export function scheduleWavFinalFade(param: AudioParam, plan: WavRenderPlan): void {
  if (plan.fadeStartSeconds === null || plan.fadeEndSeconds === null) return;
  param.setValueAtTime(1, plan.fadeStartSeconds);
  param.linearRampToValueAtTime(0, plan.fadeEndSeconds);
}
