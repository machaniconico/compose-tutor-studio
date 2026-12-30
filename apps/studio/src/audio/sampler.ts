import type { LiveVoice } from './synth';
import { clampBend as bend, pressureGain, scaleEnvelope, voiceCutoff } from './notePerformance';
/**
 * Built-in Chromatic Sampler & Custom Drum Pad voice manager.
 * Built on top of the app-owned AudioAsset AudioBuffer pipeline (zero bundled
 * copyrighted samples) and works identically on live AudioContext and offline WAV.
 */

import type { Project, Track, TrackSampler } from '@cts/project-model';
import { AudioAssetPlaybackError, type AudioAssetBufferLease } from './audioAssetResolver';
import { SYNTH_OSCILLATOR_STOP_PAD_SECONDS } from './voiceTiming';
import {
  SynthVoiceManager, createAdsrCurve, scheduleAdsr, holdAudioParamAtCurveValue,
  DEFAULT_ENVELOPE, type Envelope, type SynthNoteOptions,
} from './synth';

export type SamplerPatch = Readonly<{
  rootPitch: number;
  trackFilter?: boolean;
  trimStartSeconds?: number;
  trimEndSeconds?: number;
  loop?: boolean;
  loopStartSeconds?: number;
  loopEndSeconds?: number;
  envelope?: Partial<Envelope>;
  gain?: number;
}>;

export const MAX_SAMPLER_VOICES = 16;

export type ActiveSamplerVoice = {
  startTime: number;
  release: (when: number) => void;
  filter?: BiquadFilterNode;
  lfo?: OscillatorNode;
  depth?: GainNode;
  source: AudioBufferSourceNode;
  gain: GainNode;
  live?: LiveVoice;
  stopAt: number;
  disposed: boolean;
};

/** Compute chromatic playbackRate for `midi` relative to `rootPitch`, clamped to ±2 octaves. */
export function samplerPlaybackRate(midi: number, rootPitch: number): number {
  const semitones = Math.max(-24, Math.min(24, midi - rootPitch));
  return Math.pow(2, semitones / 12);
}

export function samplerPatch(s: TrackSampler, rate: number): SamplerPatch {
  return {
    rootPitch: s.rootNote, gain: s.gain, envelope: s.envelope, trackFilter: true,
    trimStartSeconds: s.trimStartFrame / rate, trimEndSeconds: s.trimEndFrame / rate,
    loop: s.loop.enabled, loopStartSeconds: s.loop.startFrame / rate, loopEndSeconds: s.loop.endFrame / rate,
  };
}

type Expression = { pitchBendCents?: number; modulation?: number; pitchBendCurve?: readonly { cents: number }[] };


export function samplerLifetime(patch: SamplerPatch, pitch: number, duration: number,
  sourceSeconds: number, expression?: Expression, options?: SynthNoteOptions) {
  const env = { ...DEFAULT_ENVELOPE, ...patch.envelope };
  const envelopeEnd = createAdsrCurve(scaleEnvelope(env, options), 0, duration, 1)[4].time;
  let lowest = options?.live ? -4800 : bend(expression?.pitchBendCents ?? 0);
  for (const point of expression?.pitchBendCurve ?? []) lowest = Math.min(lowest, bend(point.cents));
  lowest -= (expression?.modulation ?? 0) * 35;
  const rate = samplerPlaybackRate(pitch, patch.rootPitch) * 2 ** (lowest / 1200);
  return Math.min(envelopeEnd, patch.loop ? Infinity : sourceSeconds / rate) + SYNTH_OSCILLATOR_STOP_PAD_SECONDS;
}

export function instrumentVoiceManager(ctx: BaseAudioContext, output: AudioNode, track: Track,
  project: Project, lease: AudioAssetBufferLease) {
  if (!track.sampler) return new SynthVoiceManager(ctx, output, track.instrument);
  const id = track.sampler.audioAssetId;
  const asset = project.audioAssets.find(a => a.id === id);
  const buffer = lease.buffersByAssetId.get(id);
  if (!asset || asset.availability !== 'ready' || !buffer) throw new AudioAssetPlaybackError('asset-unavailable', id);
  return new SamplerVoiceManager(ctx, output, buffer, samplerPatch(track.sampler, asset.sampleRate));
}

export class SamplerVoiceManager {
  private readonly voices = new Set<ActiveSamplerVoice>();
  private disposed = false;
  constructor(
    private readonly ctx: BaseAudioContext,
    private readonly output: AudioNode,
    private readonly buffer: AudioBuffer,
    private readonly patch: SamplerPatch = { rootPitch: 60 },
    private readonly maxVoices: number = MAX_SAMPLER_VOICES,
  ) {}

  noteOn(
    midi: number,
    startTime: number,
    durationSeconds: number,
    velocity: number,
    options?: SynthNoteOptions,
    scheduleFilterDetune?: (detune: AudioParam, stopTime: number) => void,
  ): ActiveSamplerVoice | null {
    if (this.disposed || this.buffer.duration <= 0) return null;
    const expr = options?.midiExpression;
    // Resampling can round the final frame away. Keep a nonempty source
    // window mapped to the last decoded frame in that case.
    const lastFrame = this.buffer.sampleRate ? Math.max(0, this.buffer.duration - 1 / this.buffer.sampleRate)
      : this.buffer.duration;
    const trimStart = Math.max(0, Math.min(lastFrame, this.patch.trimStartSeconds ?? 0));
    const trimEnd = Math.max(
      trimStart,
      Math.min(this.buffer.duration, this.patch.trimEndSeconds ?? this.buffer.duration),
    );
    const playableSourceDur = trimEnd - trimStart;
    if (playableSourceDur <= 0) return null;
    const rate = samplerPlaybackRate(midi, this.patch.rootPitch);
    const vel = Math.min(1, Math.max(0, velocity / 127));
    const peak = Math.max(0, Math.min(2, this.patch.gain ?? 0.9)) * (0.3 + 0.7 * vel) * (expr?.expression ?? 1) * pressureGain(expr?.pressure);
    const env: Envelope = { ...DEFAULT_ENVELOPE, ...this.patch.envelope, ...options?.envelope };
    const curve = createAdsrCurve(scaleEnvelope(env, options), startTime, durationSeconds, peak);
    const naturalEnd = startTime + samplerLifetime({ ...this.patch, envelope: env }, midi,
      durationSeconds, playableSourceDur, expr, options);
    const stopAt = this.makeRoom(startTime, naturalEnd);
    const source = this.ctx.createBufferSource();
    const gain = this.ctx.createGain();
    source.buffer = this.buffer;
    source.playbackRate.setValueAtTime(rate, startTime);

    if (this.patch.loop) {
      source.loop = true;
      source.loopStart = Math.max(trimStart, Math.min(lastFrame, this.patch.loopStartSeconds ?? trimStart));
      source.loopEnd = Math.min(trimEnd, this.patch.loopEndSeconds ?? trimEnd);
    }

    scheduleAdsr(gain.gain, curve);

    const voice: ActiveSamplerVoice = {
      source, gain, startTime, stopAt, disposed: false,
      release: when => {
        if (voice.disposed || when >= voice.stopAt) return;
        if (when < startTime) return this.disposeVoice(voice, true);
        voice.stopAt = Math.min(voice.stopAt, when + 0.03);
        holdAudioParamAtCurveValue(gain.gain, curve, when);
        gain.gain.linearRampToValueAtTime(0, voice.stopAt);
        source.stop(voice.stopAt);
        voice.lfo?.stop(voice.stopAt);
      },
    };
    if (expr) {
      source.detune.setValueAtTime(bend(expr.pitchBendCents ?? 0), startTime);
      for (const pt of expr.pitchBendCurve ?? []) {
        source.detune.linearRampToValueAtTime(bend(pt.cents), startTime + pt.offsetSeconds);
      }
      if (expr.modulation && expr.modulation > 0.001) {
        const lfo = voice.lfo = this.ctx.createOscillator();
        const depth = voice.depth = this.ctx.createGain();
        lfo.frequency.setValueAtTime(5.5, startTime);
        depth.gain.setValueAtTime(expr.modulation * 35, startTime);
        lfo.connect(depth);
        depth.connect(source.detune);
        lfo.start(startTime);
        lfo.stop(stopAt);
      }
    }
    if (this.patch.trackFilter || scheduleFilterDetune || options?.live) {
      const filter = voice.filter = this.ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.setValueAtTime(voiceCutoff(Math.min(20000, this.ctx.sampleRate / 2), expr?.timbre, this.ctx.sampleRate, 20000), startTime);
      filter.channelCount = 2;
      filter.channelCountMode = 'clamped-max';
      scheduleFilterDetune?.(filter.detune, stopAt);
      source.connect(filter);
      filter.connect(gain);
    } else source.connect(gain);
    if (options?.live && voice.filter) {
      voice.live = options.live(gain, this.output, [[source.detune, 0]], voice.filter,
        Math.min(20000, this.ctx.sampleRate / 2), 20000);
    } else gain.connect(this.output);

    this.voices.add(voice);
    source.onended = () => this.disposeVoice(voice, false);

    if (this.patch.loop) source.start(startTime, trimStart);
    else source.start(startTime, trimStart, playableSourceDur);
    source.stop(stopAt);
    return voice;
  }

  // Edits can arrive out of order. Check concurrency at each onset inside
  // the new interval, keeping all other sources connected until onended.
  private makeRoom(start: number, end: number): number {
    const overlaps = [...this.voices].filter(v =>
      v.startTime < end && v.stopAt > start && v.startTime < v.stopAt);
    if (overlaps.length < this.maxVoices) return end;
    overlaps.sort((a, b) => a.startTime - b.startTime);
    let active: ActiveSamplerVoice[] = [];
    for (const voice of overlaps) {
      const at = Math.max(start, voice.startTime);
      active = active.filter(v => v.stopAt > at);
      active.push(voice);
      if (active.length < this.maxVoices) continue;
      const oldest = active.shift()!;
      // If the new voice started first, schedule its stop at this onset.
      if (start < oldest.startTime) return at;
      oldest.stopAt = at;
      oldest.source.stop(at);
      oldest.lfo?.stop(at);
    }
    return end;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const voice of [...this.voices]) {
      this.disposeVoice(voice, true);
    }
    this.voices.clear();
  }

  private disposeVoice(voice: ActiveSamplerVoice, stop: boolean): void {
    if (voice.disposed) return;
    voice.disposed = true;
    voice.live?.end();
    voice.live?.node.disconnect();
    this.voices.delete(voice);
    voice.source.onended = null;
    if (stop) {
      try {
        voice.lfo?.stop(this.ctx.currentTime);
        voice.source.stop(this.ctx.currentTime);
      } catch {
        // Already stopped
      }
    }
    try {
      voice.filter?.disconnect();
      voice.depth?.disconnect();
      voice.lfo?.disconnect();
      voice.source.disconnect();
    } catch {
      // Ignore
    }
    try {
      voice.gain.disconnect();
    } catch {
      // Ignore
    }
  }
}
