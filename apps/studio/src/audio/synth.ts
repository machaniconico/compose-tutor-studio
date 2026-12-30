import { clampBend, pressureGain, scaleEnvelope, voiceCutoff } from './notePerformance';
// Polyphonic subtractive synth voice.
//
// Each voice is: bounded oscillator layers -> lowpass BiquadFilter -> ADSR
// GainNode. Presets expose beginner-friendly sounds while aliases keep the
// current project model and playback code working unchanged.
//
// Works with any BaseAudioContext so the same code drives live playback and the
// OfflineAudioContext used for WAV render.

import type { InstrumentConfig } from '@cts/project-model';
import { applyInstrumentMacros } from './macros';
import { resolvePreset, type Envelope, type FilterSettings, type OscillatorLayer, type SynthPreset } from './presets';
import { SYNTH_OSCILLATOR_STOP_PAD_SECONDS } from './voiceTiming';

export {
  BEGINNER_SYNTH_PRESETS,
  DEFAULT_PRESET,
  SYNTH_PRESETS,
  canonicalSynthPresetName,
  listSynthPresets,
  resolvePreset,
  type Envelope,
  type FilterSettings,
  type OscillatorLayer,
  type SynthPreset,
  type SynthPresetSummary,
} from './presets';

export type AdsrPoint = {
  time: number;
  value: number;
};

export type AdsrCurve = readonly [AdsrPoint, AdsrPoint, AdsrPoint, AdsrPoint, AdsrPoint];

export type OscillatorPlan = OscillatorLayer & {
  frequencyHz: number;
};

export type SynthPatchOptions = {
  preset?: string;
  params?: InstrumentConfig['params'];
  oscillators?: readonly OscillatorLayer[];
  envelope?: Partial<Envelope>;
  filter?: Partial<FilterSettings>;
  gain?: number;
};

export type SynthMidiExpression = Readonly<{
  /** Pitch bend in cents at note onset (default 0, ±200 cents typical). */
  pitchBendCents?: number;
  /** Optional time-offset pitch bend curve during the note. */
  pitchBendCurve?: readonly Readonly<{ offsetSeconds: number; cents: number }>[];
  /** Expression (CC11) gain multiplier in 0..1 (default 1). */
  expression?: number;
  pressure?: number;
  timbre?: number;
  /** Modulation (CC1) vibrato depth in 0..1 (default 0). */
  modulation?: number;
}>;

export type LiveVoice = { node: GainNode; end: () => void };
export type SynthNoteOptions = SynthPatchOptions & {
  live?: (gain: GainNode, output: AudioNode, bends: [AudioParam, number][],
    filter: BiquadFilterNode, cutoff: number, max: number) => LiveVoice;
  attackScale?: number;
  releaseScale?: number;
  midiExpression?: SynthMidiExpression;
};

export type SynthOptions = SynthPatchOptions & {
  maxVoices?: number;
};

export const DEFAULT_ENVELOPE: Envelope = {
  attack: 0.01,
  decay: 0.12,
  sustain: 0.75,
  release: 0.16,
};

export const MAX_OSCILLATORS_PER_VOICE = 6;

const DEFAULT_FILTER: FilterSettings = {
  cutoffHz: 1800,
  resonance: 0.7,
};

const DEFAULT_OSCILLATORS: readonly OscillatorLayer[] = [
  { role: 'primary', wave: 'triangle', octave: 0, detuneCents: 0, gain: 1 },
];

export function normalizeEnvelope(envelope: Partial<Envelope> = {}): Envelope {
  return {
    attack: clamp(finiteOr(envelope.attack, DEFAULT_ENVELOPE.attack), 0, 10),
    decay: clamp(finiteOr(envelope.decay, DEFAULT_ENVELOPE.decay), 0, 10),
    sustain: clamp(finiteOr(envelope.sustain, DEFAULT_ENVELOPE.sustain), 0, 1),
    release: clamp(finiteOr(envelope.release, DEFAULT_ENVELOPE.release), 0, 10),
  };
}

export function createAdsrCurve(
  envelope: Envelope,
  startTime: number,
  duration: number,
  peak: number,
): AdsrCurve {
  const env = normalizeEnvelope(envelope);
  const start = finiteOr(startTime, 0);
  const sustainStartOffset = env.attack + env.decay;
  const releaseStart = start + Math.max(0, finiteOr(duration, 0), sustainStartOffset);
  const peakValue = Math.max(0, finiteOr(peak, 0));
  const sustainValue = peakValue * env.sustain;

  return [
    { time: start, value: 0 },
    { time: start + env.attack, value: peakValue },
    { time: start + sustainStartOffset, value: sustainValue },
    { time: releaseStart, value: sustainValue },
    { time: releaseStart + env.release, value: 0 },
  ];
}

export function normalizeOscillatorLayers(
  layers: readonly OscillatorLayer[] = DEFAULT_OSCILLATORS,
): OscillatorLayer[] {
  const source = layers.length > 0 ? layers : DEFAULT_OSCILLATORS;
  return source.slice(0, MAX_OSCILLATORS_PER_VOICE).map((layer) => ({
    role: layer.role,
    wave: layer.wave,
    octave: clamp(Math.round(finiteOr(layer.octave, 0)), -2, 2),
    detuneCents: clamp(finiteOr(layer.detuneCents, 0), -100, 100),
    gain: clamp(finiteOr(layer.gain, 1), 0, 1),
  }));
}

export function buildOscillatorPlan(preset: SynthPreset, midi: number): OscillatorPlan[] {
  const baseFreq = midiToFreq(midi);
  return normalizeOscillatorLayers(preset.oscillators).map((layer) => ({
    ...layer,
    frequencyHz: baseFreq * Math.pow(2, layer.octave),
  }));
}

export function resolveSynthPatch(presetOrOptions?: string | SynthOptions): SynthPreset {
  const options = typeof presetOrOptions === 'string' ? { preset: presetOrOptions } : presetOrOptions;
  const base = resolvePreset(options?.preset);
  return applyPatchOptions(base, options);
}

/** Convert a MIDI note number to frequency in Hz (A4 = 69 = 440Hz). */
export function midiToFreq(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

/** Default per-voice steal cap (max simultaneous voices per track). */
export const MAX_VOICES = 16;

/** One scheduled voice and every node exclusively owned by that voice. */
type ActiveVoice = {
  oscillators: OscillatorNode[];
  layerGains: GainNode[];
  layerSums: GainNode[];
  lfoOsc?: OscillatorNode;
  lfoGain?: GainNode;
  filter: BiquadFilterNode;
  gain: GainNode;
  live?: LiveVoice;
  curve: AdsrCurve;
  /** AudioContext time the sources start. */
  startTime: number;
  /** Earliest currently scheduled source stop on the audio timeline. */
  stopAt: number;
  remainingEnded: number;
  disposed: boolean;
};

/** Opaque reference to one sounding voice, returned by `noteOn`. */
export type SynthVoiceHandle = ActiveVoice;

/**
 * A polyphonic synth bound to one output node (the track's gain input).
 * One instance per instrument track.
 */
export class SynthVoiceManager {
  private readonly ctx: BaseAudioContext;
  private readonly output: AudioNode;
  private readonly preset: SynthPreset;
  private readonly maxVoices: number;
  /** Voices that can still overlap a subsequently scheduled note. */
  private scheduledVoices: ActiveVoice[] = [];
  /** Every voice graph that has not yet been physically disconnected. */
  private readonly ownedVoices = new Set<ActiveVoice>();
  private disposed = false;

  constructor(
    ctx: BaseAudioContext,
    output: AudioNode,
    preset: string | SynthOptions | undefined,
    maxVoices: number = MAX_VOICES,
  ) {
    const options = typeof preset === 'string' ? undefined : preset;
    this.ctx = ctx;
    this.output = output;
    this.preset = resolveSynthPatch(preset);
    this.maxVoices = Math.max(1, Math.floor(options?.maxVoices ?? maxVoices));
  }

  /**
   * Schedule one note.
   *
   * @param midi      MIDI note number
   * @param startTime AudioContext time to start
   * @param duration  sounding duration in seconds (release happens after)
   * @param velocity  0..127 MIDI velocity
   */
  noteOn(
    midi: number,
    startTime: number,
    duration: number,
    velocity: number,
    options?: SynthNoteOptions,
    scheduleFilterDetune?: (detune: AudioParam, stopTime: number) => void,
  ): SynthVoiceHandle | null {
    if (this.disposed) return null;
    this.reap(startTime);
    this.steal(startTime);

    const p = options
      ? applyPatchOptions(options.preset ? resolvePreset(options.preset) : this.preset, options)
      : this.preset;
    const oscillatorPlan = buildOscillatorPlan(p, midi);
    const expr = options?.midiExpression;
    const expressionGain = expr?.expression !== undefined ? clamp(finiteOr(expr.expression, 1), 0, 1) : 1;
    const pitchBendCents = expr?.pitchBendCents !== undefined ? clampBend(finiteOr(expr.pitchBendCents, 0)) : 0;
    const modulationDepth = expr?.modulation !== undefined ? clamp(finiteOr(expr.modulation, 0), 0, 1) : 0;
    const vel = Math.min(1, Math.max(0, velocity / 127));
    const peak = p.gain * (0.3 + 0.7 * vel) * expressionGain * pressureGain(expr?.pressure);

    const oscillators: OscillatorNode[] = [];
    const layerGains: GainNode[] = [];
    const layerSums: GainNode[] = [];
    let lfoOsc: OscillatorNode | undefined;
    let lfoGain: GainNode | undefined;
    let filter: BiquadFilterNode | null = null;
    let gain: GainNode | null = null;
    let voice: ActiveVoice | null = null;

    try {
      filter = this.ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.setValueAtTime(voiceCutoff(p.filter.cutoffHz, expr?.timbre, this.ctx.sampleRate), startTime);
      filter.Q.setValueAtTime(p.filter.resonance, startTime);

      gain = this.ctx.createGain();
      const curve = createAdsrCurve(scaleEnvelope(p.env, options), startTime, duration, peak);
      scheduleAdsr(gain.gain, curve);
      const stopAt = curve[4].time + SYNTH_OSCILLATOR_STOP_PAD_SECONDS;
      scheduleFilterDetune?.(filter.detune, stopAt);

      for (const layer of oscillatorPlan) {
        const osc = this.ctx.createOscillator();
        oscillators.push(osc);
        const layerGain = this.ctx.createGain();
        layerGains.push(layerGain);
        osc.type = layer.wave;
        osc.frequency.setValueAtTime(layer.frequencyHz, startTime);
        osc.detune.setValueAtTime(layer.detuneCents + pitchBendCents, startTime);
        if (expr?.pitchBendCurve) {
          for (const pt of expr.pitchBendCurve) {
            if (pt.offsetSeconds > 0 && Number.isFinite(pt.cents)) {
              const targetTime = Math.min(stopAt, startTime + pt.offsetSeconds);
              osc.detune.linearRampToValueAtTime(
                layer.detuneCents + clampBend(pt.cents),
                targetTime,
              );
            }
          }
        }
        layerGain.gain.setValueAtTime(layer.gain, startTime);
      }

      if (modulationDepth > 0.001) {
        lfoOsc = this.ctx.createOscillator();
        lfoOsc.type = 'sine';
        lfoOsc.frequency.setValueAtTime(5.5, startTime);
        lfoGain = this.ctx.createGain();
        lfoGain.gain.setValueAtTime(modulationDepth * 35, startTime);
        lfoOsc.connect(lfoGain);
        for (const osc of oscillators) {
          lfoGain.connect(osc.detune);
        }
      }

      voice = {
        oscillators,
        layerGains,
        layerSums,
        ...(lfoOsc ? { lfoOsc } : {}),
        ...(lfoGain ? { lfoGain } : {}),
        filter,
        gain,
        curve,
        startTime,
        stopAt,
        remainingEnded: oscillators.length,
        disposed: false,
      };
      this.ownedVoices.add(voice);
      const activeVoice = voice;

      for (const [index, osc] of oscillators.entries()) {
        const layerGain = layerGains[index];
        if (!layerGain) throw new Error('Synth layer allocation became inconsistent.');
        let ended = false;
        osc.onended = () => {
          if (ended || activeVoice.disposed) return;
          ended = true;
          activeVoice.remainingEnded -= 1;
          if (activeVoice.remainingEnded === 0) this.disposeVoice(activeVoice);
        };
        osc.connect(layerGain);
      }
      // Web Audio does not define the floating-point summation order for
      // three or more connections to one input. Fix the order in offline
      // renders so oscillator rounding cannot change exported PCM bytes.
      let inputs = layerGains;
      if ('startRendering' in this.ctx && layerGains.length > 2) {
        let sum = layerGains[0]!;
        for (const layerGain of layerGains.slice(1, -1)) {
          const pair = this.ctx.createGain();
          layerSums.push(pair);
          sum.connect(pair);
          layerGain.connect(pair);
          sum = pair;
        }
        inputs = [sum, layerGains.at(-1)!];
      }
      for (const input of inputs) input.connect(filter);
      filter.connect(gain);
      if (options?.live) {
        voice.live = options.live(gain, this.output,
          oscillators.map((osc, i) => [osc.detune, oscillatorPlan[i]!.detuneCents]),
          filter, p.filter.cutoffHz, 18000);
      } else gain.connect(this.output);

      for (const osc of oscillators) {
        osc.start(startTime);
        osc.stop(activeVoice.stopAt);
      }
      if (lfoOsc) {
        lfoOsc.start(startTime);
        lfoOsc.stop(activeVoice.stopAt);
      }
      if (!activeVoice.disposed) this.scheduledVoices.push(activeVoice);
      return activeVoice;
    } catch (error) {
      stopOscillators(lfoOsc ? [...oscillators, lfoOsc] : oscillators, this.ctx.currentTime);
      if (voice) {
        this.disposeVoice(voice);
      } else {
        disconnectVoiceNodes(oscillators, [...layerGains, ...layerSums], filter, gain, lfoOsc, lfoGain);
      }
      throw error;
    }
  }

  /**
   * Stop one voice; no-op once it is gone. A sounding voice (a held live note,
   * or a note deleted mid-playback) gets a short release. A voice whose start
   * is still ahead of `when` is cancelled hard so it never renders a sample.
   */
  releaseVoice(handle: SynthVoiceHandle, when: number): void {
    if (this.disposed) return;
    const voice = handle as ActiveVoice;
    if (voice.disposed) return;
    if (when >= voice.startTime) {
      this.requestSoftStop(voice, when, 0.03, 0.05);
      return;
    }
    try {
      voice.gain.gain.cancelScheduledValues(0);
      voice.gain.gain.setValueAtTime(0, when);
    } catch {
      // A closed context cannot automate; stopping and disconnecting still wins.
    }
    stopOscillators(
      voice.lfoOsc ? [...voice.oscillators, voice.lfoOsc] : voice.oscillators,
      Math.min(when, this.ctx.currentTime),
    );
    this.disposeVoice(voice);
  }

  /** Request a short release without disconnecting before the sources end. */
  releaseAll(when: number): void {
    if (this.disposed) return;
    this.reap(when);
    for (const voice of [...this.ownedVoices]) this.requestSoftStop(voice, when, 0.03, 0.05);
    this.scheduledVoices = [];
  }

  /** Cancel and synchronously disconnect every owned voice. Idempotent. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.scheduledVoices = [];
    for (const voice of [...this.ownedVoices]) {
      stopOscillators(
        voice.lfoOsc ? [...voice.oscillators, voice.lfoOsc] : voice.oscillators,
        this.ctx.currentTime,
      );
      this.disposeVoice(voice);
    }
  }

  /**
   * Prune overlap accounting by schedule time, but only disconnect a missed
   * `ended` callback after the real audio clock has passed its stop. Offline
   * rendering schedules future voices while `currentTime` is still zero.
   */
  private reap(scheduledStartTime: number): void {
    this.scheduledVoices = this.scheduledVoices.filter(
      (voice) => !voice.disposed && voice.stopAt > scheduledStartTime,
    );
    for (const voice of [...this.ownedVoices]) {
      if (voice.stopAt <= this.ctx.currentTime) this.disposeVoice(voice);
    }
  }

  /** Enforce the voice cap by stealing the oldest voice. */
  private steal(when: number): void {
    while (this.scheduledVoices.length >= this.maxVoices) {
      const victim = this.scheduledVoices.shift();
      if (!victim) break;
      this.requestSoftStop(victim, when, 0.02, 0.03);
    }
  }

  private requestSoftStop(
    voice: ActiveVoice,
    when: number,
    fadeSeconds: number,
    stopDelaySeconds: number,
  ): void {
    if (voice.disposed) return;
    if (voice.stopAt <= this.ctx.currentTime) {
      this.disposeVoice(voice);
      return;
    }

    const stopAt = Math.min(voice.stopAt, when + stopDelaySeconds);
    if (stopAt >= voice.stopAt) return;
    try {
      holdAudioParamAtCurveValue(voice.gain.gain, voice.curve, when);
      const fadeAt = Math.min(stopAt, when + fadeSeconds);
      if (fadeAt > when) voice.gain.gain.linearRampToValueAtTime(0, fadeAt);
      else voice.gain.gain.setValueAtTime(0, when);
    } catch {
      // A closed context cannot automate, but the source can still be stopped.
    }
    stopOscillators(
      voice.lfoOsc ? [...voice.oscillators, voice.lfoOsc] : voice.oscillators,
      stopAt,
    );
    voice.stopAt = stopAt;
    voice.live?.end();
  }

  private disposeVoice(voice: ActiveVoice): void {
    if (voice.disposed) return;
    voice.disposed = true;
    voice.live?.end();
    voice.live?.node.disconnect();
    this.ownedVoices.delete(voice);
    this.scheduledVoices = this.scheduledVoices.filter((candidate) => candidate !== voice);
    disconnectVoiceNodes(
      voice.oscillators,
      [...voice.layerGains, ...voice.layerSums],
      voice.filter,
      voice.gain,
      voice.lfoOsc,
      voice.lfoGain,
    );
  }
}

function applyPatchOptions(base: SynthPreset, options: SynthPatchOptions = {}): SynthPreset {
  return applyInstrumentMacros({
    ...base,
    oscillators: options.oscillators
      ? normalizeOscillatorLayers(options.oscillators)
      : normalizeOscillatorLayers(base.oscillators),
    filter: normalizeFilter({ ...base.filter, ...options.filter }),
    gain: clamp(finiteOr(options.gain, base.gain), 0, 1),
    env: normalizeEnvelope({ ...base.env, ...options.envelope }),
  }, options.params);
}

function normalizeFilter(filter: Partial<FilterSettings> = {}): FilterSettings {
  return {
    cutoffHz: clamp(finiteOr(filter.cutoffHz, DEFAULT_FILTER.cutoffHz), 40, 18_000),
    resonance: clamp(finiteOr(filter.resonance, DEFAULT_FILTER.resonance), 0.0001, 20),
  };
}

export function scheduleAdsr(param: AudioParam, curve: AdsrCurve): void {
  param.setValueAtTime(curve[0].value, curve[0].time);
  scheduleRamp(param, curve[0], curve[1]);
  scheduleRamp(param, curve[1], curve[2]);
  param.setValueAtTime(curve[3].value, curve[3].time);
  scheduleRamp(param, curve[3], curve[4]);
}

function scheduleRamp(param: AudioParam, from: AdsrPoint, to: AdsrPoint): void {
  if (to.time <= from.time) {
    param.setValueAtTime(to.value, to.time);
  } else {
    param.linearRampToValueAtTime(to.value, to.time);
  }
}

export function holdAudioParamAtCurveValue(
  param: AudioParam,
  curve: AdsrCurve,
  when: number,
): void {
  if (typeof param.cancelAndHoldAtTime === 'function') {
    param.cancelAndHoldAtTime(when);
    return;
  }
  const heldValue = adsrValueAtTime(curve, when);
  param.cancelScheduledValues(when);
  param.setValueAtTime(heldValue, when);
}

function adsrValueAtTime(curve: AdsrCurve, time: number): number {
  if (time <= curve[0].time) return curve[0].value;
  for (let index = 1; index < curve.length; index += 1) {
    const from = curve[index - 1]!;
    const to = curve[index]!;
    if (time > to.time) continue;
    if (to.time <= from.time) return to.value;
    const ratio = Math.max(0, Math.min(1, (time - from.time) / (to.time - from.time)));
    return from.value + (to.value - from.value) * ratio;
  }
  return curve[4].value;
}

function stopOscillators(oscillators: readonly OscillatorNode[], when: number): void {
  for (const osc of oscillators) {
    try {
      osc.stop(when);
    } catch {
      // Node may already be stopped; ignore.
    }
  }
}

function disconnectVoiceNodes(
  oscillators: readonly OscillatorNode[],
  layers: readonly GainNode[],
  filter: BiquadFilterNode | null,
  gain: GainNode | null,
  lfoOsc?: OscillatorNode,
  lfoGain?: GainNode,
): void {
  for (const oscillator of oscillators) {
    oscillator.onended = null;
    disconnectNode(oscillator);
  }
  for (const layer of layers) disconnectNode(layer);
  if (lfoOsc) disconnectNode(lfoOsc);
  if (lfoGain) disconnectNode(lfoGain);
  if (filter) disconnectNode(filter);
  if (gain) disconnectNode(gain);
}

function disconnectNode(node: AudioNode): void {
  try {
    node.disconnect();
  } catch {
    // Cleanup is idempotent and must continue across already-disconnected nodes.
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function finiteOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}
