/**
 * Built-in Chromatic Sampler & Custom Drum Pad voice manager.
 * Built on top of the app-owned AudioAsset AudioBuffer pipeline (zero bundled
 * copyrighted samples) and works identically on live AudioContext and offline WAV.
 */

import { createAdsrCurve, DEFAULT_ENVELOPE, type Envelope } from './synth';

export type SamplerPatch = Readonly<{
  rootPitch: number;
  trimStartSeconds?: number;
  trimEndSeconds?: number;
  loop?: boolean;
  loopStartSeconds?: number;
  loopEndSeconds?: number;
  envelope?: Partial<Envelope>;
  gain?: number;
}>;

export const MAX_SAMPLER_VOICES = 16;

type ActiveSamplerVoice = {
  source: AudioBufferSourceNode;
  gain: GainNode;
  stopAt: number;
  disposed: boolean;
};

/** Compute chromatic playbackRate for `midi` relative to `rootPitch`, clamped to ±2 octaves. */
export function samplerPlaybackRate(midi: number, rootPitch: number): number {
  const semitones = Math.max(-24, Math.min(24, midi - rootPitch));
  return Math.pow(2, semitones / 12);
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
  ): boolean {
    if (this.disposed || this.buffer.duration <= 0) return false;
    this.reap();
    if (this.voices.size >= this.maxVoices) {
      const oldest = this.voices.values().next().value;
      if (oldest) this.disposeVoice(oldest, true);
    }

    const trimStart = Math.max(0, Math.min(this.buffer.duration, this.patch.trimStartSeconds ?? 0));
    const trimEnd = Math.max(
      trimStart,
      Math.min(this.buffer.duration, this.patch.trimEndSeconds ?? this.buffer.duration),
    );
    const playableSourceDur = trimEnd - trimStart;
    if (playableSourceDur <= 1e-4) return false;

    const rate = samplerPlaybackRate(midi, this.patch.rootPitch);
    const vel = Math.min(1, Math.max(0, velocity / 127));
    const peak = Math.max(0, Math.min(2, this.patch.gain ?? 0.9)) * (0.3 + 0.7 * vel);
    const env: Envelope = { ...DEFAULT_ENVELOPE, ...this.patch.envelope };
    const curve = createAdsrCurve(env, startTime, durationSeconds, peak);
    const stopAt = curve[4].time + 0.02;

    const source = this.ctx.createBufferSource();
    const gain = this.ctx.createGain();
    source.buffer = this.buffer;
    source.playbackRate.setValueAtTime(rate, startTime);

    if (this.patch.loop) {
      source.loop = true;
      source.loopStart = Math.max(trimStart, this.patch.loopStartSeconds ?? trimStart);
      source.loopEnd = Math.min(trimEnd, this.patch.loopEndSeconds ?? trimEnd);
    }

    gain.gain.setValueAtTime(curve[0].value, curve[0].time);
    gain.gain.linearRampToValueAtTime(curve[1].value, curve[1].time);
    gain.gain.linearRampToValueAtTime(curve[2].value, curve[2].time);
    gain.gain.setValueAtTime(curve[3].value, curve[3].time);
    gain.gain.linearRampToValueAtTime(curve[4].value, curve[4].time);

    source.connect(gain);
    gain.connect(this.output);

    const voice: ActiveSamplerVoice = { source, gain, stopAt, disposed: false };
    this.voices.add(voice);
    source.onended = () => this.disposeVoice(voice, false);

    if (this.patch.loop) {
      source.start(startTime, trimStart);
      source.stop(stopAt);
    } else {
      source.start(startTime, trimStart, playableSourceDur);
      source.stop(Math.min(stopAt, startTime + playableSourceDur / rate + 0.02));
    }
    return true;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const voice of [...this.voices]) {
      this.disposeVoice(voice, true);
    }
    this.voices.clear();
  }

  private reap(): void {
    for (const voice of [...this.voices]) {
      if (voice.stopAt <= this.ctx.currentTime) this.disposeVoice(voice, false);
    }
  }

  private disposeVoice(voice: ActiveSamplerVoice, stop: boolean): void {
    if (voice.disposed) return;
    voice.disposed = true;
    this.voices.delete(voice);
    voice.source.onended = null;
    if (stop) {
      try {
        voice.source.stop(this.ctx.currentTime);
      } catch {
        // Already stopped
      }
    }
    try {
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
