import { scheduleAudioParam } from './mixState';
import type { AutomationParamWriter } from './automation';
import { INSERT_AUTOMATION_PARAMS, type AutomationLane, type InsertAutomationParam, type EffectConfig, type EffectType } from '@cts/project-model';
import { REVERB_IMPULSE_PEAK_AMPLITUDE } from './voiceTiming';

export type InsertEffectType = Extract<EffectType, 'filter' | 'delay' | 'reverb' | 'eq' | 'compressor'>;
export type InsertLanes = Map<string, Map<InsertAutomationParam, AutomationLane>>;
const modules = new WeakMap<BaseAudioContext, Promise<void>>();
export function prepareAutomatedReverb(ctx: BaseAudioContext): Promise<void> {
  let ready = modules.get(ctx);
  if (!ready) {
    ready = import('./reverbDecay.worklet.ts?worker&url').then(m => ctx.audioWorklet.addModule(m.default)).catch(error => {
      modules.delete(ctx);
      throw error;
    });
    modules.set(ctx, ready);
  }
  return ready;
}

export type BuiltEffectChain = {
  automationWriter(id: string, param: InsertAutomationParam): AutomationParamWriter | null;
  input: AudioNode | null;
  output: AudioNode | null;
  nodes: AudioNode[];
  isBypassed: boolean;
  dispose: () => void;
};

export type BiquadStageSettings = Readonly<{
  type: Extract<BiquadFilterType, 'lowpass' | 'lowshelf' | 'peaking' | 'highshelf'>;
  frequencyHz: number;
  q: number | null;
  gainDb: number | null;
}>;

export const INSERT_EFFECT_TYPES = Object.keys(INSERT_AUTOMATION_PARAMS) as InsertEffectType[];

export const DEFAULT_EFFECT_PARAMS = {
  filter: { cutoff: 0.7, resonance: 0.15 },
  delay: { tempoSync: 0, delayTime: 0.25, feedback: 0.25, mix: 0.25 },
  reverb: { wet: 0.25, decay: 0.45 },
  eq: { lowGain: 0.5, midGain: 0.5, highGain: 0.5 },
  compressor: { threshold: 0.55, ratio: 0.35, attack: 0.12, release: 0.35 },
} as const satisfies Record<InsertEffectType, Record<string, number>>;

const FILTER_MIN_HZ = 80;
const FILTER_MAX_HZ = 16_000;
const FILTER_MIN_Q = 0.2;
const FILTER_MAX_Q = 18;
const DELAY_MIN_SECONDS = 0.02;
const DELAY_MAX_SECONDS = 0.75;
const DELAY_MAX_FEEDBACK = 0.85;
const REVERB_MIN_SECONDS = 0.15;
const REVERB_MAX_SECONDS = 3;
const EQ_MIN_DB = -12;
const EQ_MAX_DB = 12;
export const EQ_LOW_HZ = 160;
export const EQ_MID_HZ = 1_000;
export const EQ_HIGH_HZ = 5_000;
export const EQ_MID_Q = 1.1;
const COMPRESSOR_MIN_THRESHOLD_DB = -48;
const COMPRESSOR_MAX_THRESHOLD_DB = -6;
const COMPRESSOR_MIN_RATIO = 1;
const COMPRESSOR_MAX_RATIO = 12;
const COMPRESSOR_MIN_ATTACK_SECONDS = 0.003;
const COMPRESSOR_MAX_ATTACK_SECONDS = 0.08;
const COMPRESSOR_MIN_RELEASE_SECONDS = 0.05;
const COMPRESSOR_MAX_RELEASE_SECONDS = 0.8;

export function isInsertEffectType(type: string): type is InsertEffectType {
  return Object.hasOwn(INSERT_AUTOMATION_PARAMS, type);
}

/** Clamp normalized effect controls into 0..1. Non-finite values use fallback. */
export function clamp01(value: number, fallback = 0): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
}

export function createDefaultEffectConfig(
  type: InsertEffectType,
  id: string,
): EffectConfig {
  return {
    id,
    type,
    enabled: true,
    params: { ...DEFAULT_EFFECT_PARAMS[type] },
  };
}

/** Return a copy with every numeric parameter in a safe normalized range. */
export function normalizeEffectConfig(config: EffectConfig): EffectConfig {
  const defaults: Record<string, number> = isInsertEffectType(config.type)
    ? DEFAULT_EFFECT_PARAMS[config.type] : {};
  const params = { ...defaults, ...config.params };
  for (const [key, value] of Object.entries(params)) {
    if (config.type === 'delay' && key === 'tempoSync') {
      const index = Number.isFinite(value) ? Math.round(value) : 0;
      params[key] = Math.max(0, Math.min(DELAY_SYNC_DIVISIONS.length - 1, index));
    } else {
      params[key] = clamp01(value, defaults[key] ?? 0);
    }
  }
  if (config.type === 'reverb' && config.params?.wet === undefined) {
    params.wet = clamp01(config.params?.mix ?? DEFAULT_EFFECT_PARAMS.reverb.wet, DEFAULT_EFFECT_PARAMS.reverb.wet);
  }

  return { ...config, params };
}

export function normalizeEffectConfigs(configs: readonly EffectConfig[]): EffectConfig[] {
  return configs.map(normalizeEffectConfig);
}

export function effectConfigSignature(configs: readonly EffectConfig[], bpm = 120): string {
  return normalizeEffectConfigs(configs)
    .map((config) => {
      const params = Object.keys(config.params)
        .sort()
        .map((key) => `${key}:${config.params[key]}`)
        .join(',');
      const tempo = config.type === 'delay' && config.enabled && config.params.tempoSync
        ? '@' + bpm : '';
      return `${config.id}:${config.type}:${config.enabled ? 1 : 0}:${params}${tempo}`;
    })
    .join('|');
}

/**
 * Exact number of Web Audio nodes allocated by the current insert builder.
 *
 * Routing preflight consumes this helper so its static-node ceiling cannot
 * drift from `createStage` when effects are added or their topology changes.
 * Disabled and unsupported effects allocate no nodes.
 */
export function effectChainNodeCount(configs: readonly EffectConfig[]): number {
  return normalizeEffectConfigs(configs).reduce((count, config) => {
    if (!config.enabled || !isInsertEffectType(config.type)) return count;
    if (config.type === 'delay') return count + 6;
    if (config.type === 'reverb') return count + 5;
    if (config.type === 'eq') return count + 3;
    return count + 1;
  }, 0);
}

export function cutoffToFrequency(cutoff: number, sampleRate: number): number {
  const safeCutoff = clamp01(cutoff, DEFAULT_EFFECT_PARAMS.filter.cutoff);
  const nyquistSafeMax = Math.max(FILTER_MIN_HZ, Math.min(FILTER_MAX_HZ, sampleRate * 0.45));
  return FILTER_MIN_HZ * (nyquistSafeMax / FILTER_MIN_HZ) ** safeCutoff;
}

export function resonanceToQ(resonance: number): number {
  return FILTER_MIN_Q + clamp01(resonance) * (FILTER_MAX_Q - FILTER_MIN_Q);
}

export const DELAY_SYNC_DIVISIONS = [
  { index: 0, label: '秒指定 (Free)', beats: 0 },
  { index: 1, label: '1/16', beats: 0.25 },
  { index: 2, label: '1/8 3連', beats: 1 / 3 },
  { index: 3, label: '1/8', beats: 0.5 },
  { index: 4, label: '付点 1/8', beats: 0.75 },
  { index: 5, label: '1/4 3連', beats: 2 / 3 },
  { index: 6, label: '1/4', beats: 1 },
  { index: 7, label: '付点 1/4', beats: 1.5 },
  { index: 8, label: '1/2', beats: 2 },
] as const;

export function delayTimeToSeconds(delayTime: number): number {
  return DELAY_MIN_SECONDS + clamp01(delayTime) * (DELAY_MAX_SECONDS - DELAY_MIN_SECONDS);
}

/** Resolve delay time in seconds, honoring optional musical tempoSync division. */
export function resolveDelaySeconds(
  params: Readonly<Record<string, number>>,
  bpm: number = 120,
): number {
  const syncIndex = Math.round(params.tempoSync ?? 0);
  const division = DELAY_SYNC_DIVISIONS[syncIndex];
  if (division && division.beats > 0 && Number.isFinite(bpm) && bpm > 0) {
    const seconds = (60 / bpm) * division.beats;
    return Math.min(2.0, Math.max(DELAY_MIN_SECONDS, seconds));
  }
  return delayTimeToSeconds(params.delayTime ?? DEFAULT_EFFECT_PARAMS.delay.delayTime);
}

export function feedbackToGain(feedback: number): number {
  return clamp01(feedback) * DELAY_MAX_FEEDBACK;
}

export function decayToSeconds(decay: number): number {
  return REVERB_MIN_SECONDS + clamp01(decay, DEFAULT_EFFECT_PARAMS.reverb.decay) *
    (REVERB_MAX_SECONDS - REVERB_MIN_SECONDS);
}

export function eqGainToDb(gain: number): number {
  return EQ_MIN_DB + clamp01(gain, 0.5) * (EQ_MAX_DB - EQ_MIN_DB);
}

export function compressorThresholdToDb(threshold: number): number {
  return COMPRESSOR_MIN_THRESHOLD_DB + clamp01(threshold, DEFAULT_EFFECT_PARAMS.compressor.threshold) *
    (COMPRESSOR_MAX_THRESHOLD_DB - COMPRESSOR_MIN_THRESHOLD_DB);
}

export function compressorRatioToValue(ratio: number): number {
  return COMPRESSOR_MIN_RATIO + clamp01(ratio, DEFAULT_EFFECT_PARAMS.compressor.ratio) *
    (COMPRESSOR_MAX_RATIO - COMPRESSOR_MIN_RATIO);
}

export function compressorAttackToSeconds(attack: number): number {
  return COMPRESSOR_MIN_ATTACK_SECONDS + clamp01(attack, DEFAULT_EFFECT_PARAMS.compressor.attack) *
    (COMPRESSOR_MAX_ATTACK_SECONDS - COMPRESSOR_MIN_ATTACK_SECONDS);
}

export function compressorReleaseToSeconds(release: number): number {
  return COMPRESSOR_MIN_RELEASE_SECONDS + clamp01(release, DEFAULT_EFFECT_PARAMS.compressor.release) *
    (COMPRESSOR_MAX_RELEASE_SECONDS - COMPRESSOR_MIN_RELEASE_SECONDS);
}

/** Resolve the exact low-pass parameters assigned to the runtime BiquadFilterNode. */
export function resolveFilterBiquadSettings(
  config: EffectConfig,
  sampleRate: number,
): BiquadStageSettings {
  const { params } = normalizeEffectConfig(config);
  return {
    type: 'lowpass',
    frequencyHz: cutoffToFrequency(params.cutoff!, sampleRate),
    q: resonanceToQ(params.resonance!),
    gainDb: null,
  };
}

/** Resolve the three serial EQ stages assigned by the runtime graph. */
export function resolveEqBiquadSettings(config: EffectConfig): readonly BiquadStageSettings[] {
  const { params } = normalizeEffectConfig(config);
  return [
    { type: 'lowshelf', frequencyHz: EQ_LOW_HZ, q: null, gainDb: eqGainToDb(params.lowGain!) },
    { type: 'peaking', frequencyHz: EQ_MID_HZ, q: EQ_MID_Q, gainDb: eqGainToDb(params.midGain!) },
    { type: 'highshelf', frequencyHz: EQ_HIGH_HZ, q: null, gainDb: eqGainToDb(params.highGain!) },
  ];
}

/**
 * Largest pole magnitude for the fixed Web Audio 1.1 biquad coefficients.
 * Runtime nodes and the tail planner both consume the same stage settings;
 * returning null makes invalid/non-finite inputs fail closed in the planner.
 */
export function webAudioBiquadPoleRadius(
  settings: BiquadStageSettings,
  sampleRate: number,
): number | null {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) return null;
  if (!Number.isFinite(settings.frequencyHz)) return null;
  if (settings.q !== null && !Number.isFinite(settings.q)) return null;
  if (settings.gainDb !== null && !Number.isFinite(settings.gainDb)) return null;

  const nyquist = sampleRate / 2;
  const frequency = Math.min(nyquist, Math.max(0, settings.frequencyHz));
  const omega = 2 * Math.PI * frequency / sampleRate;
  const sin = Math.sin(omega);
  const cos = Math.cos(omega);
  let a0: number;
  let a1: number;
  let a2: number;

  if (settings.type === 'lowpass') {
    const qDb = settings.q ?? 0;
    const alpha = sin / (2 * 10 ** (qDb / 20));
    a0 = 1 + alpha;
    a1 = -2 * cos;
    a2 = 1 - alpha;
  } else {
    const gainDb = settings.gainDb ?? 0;
    const amplitude = 10 ** (gainDb / 40);
    if (!Number.isFinite(amplitude) || amplitude <= 0) return null;

    if (settings.type === 'peaking') {
      const q = settings.q ?? 0;
      if (q <= 0) return null;
      const alpha = sin / (2 * q);
      a0 = 1 + alpha / amplitude;
      a1 = -2 * cos;
      a2 = 1 - alpha / amplitude;
    } else {
      const alpha = sin / 2 * Math.SQRT2;
      const twoAlphaRootA = 2 * alpha * Math.sqrt(amplitude);
      if (settings.type === 'lowshelf') {
        a0 =
          amplitude + 1 +
          (amplitude - 1) * cos +
          twoAlphaRootA;
        a1 = -2 * (amplitude - 1 + (amplitude + 1) * cos);
        a2 =
          amplitude + 1 +
          (amplitude - 1) * cos -
          twoAlphaRootA;
      } else {
        a0 =
          amplitude + 1 -
          (amplitude - 1) * cos +
          twoAlphaRootA;
        a1 = 2 * (amplitude - 1 - (amplitude + 1) * cos);
        a2 =
          amplitude + 1 -
          (amplitude - 1) * cos -
          twoAlphaRootA;
      }
    }
  }

  if (![a0, a1, a2].every(Number.isFinite) || a0 === 0) return null;
  const normalizedA1 = a1 / a0;
  const normalizedA2 = a2 / a0;
  const discriminant = normalizedA1 ** 2 - 4 * normalizedA2;
  if (discriminant < 0) {
    return normalizedA2 >= 0 ? Math.sqrt(normalizedA2) : null;
  }
  const root = Math.sqrt(discriminant);
  return Math.max(
    Math.abs((-normalizedA1 + root) / 2),
    Math.abs((-normalizedA1 - root) / 2),
  );
}

function applyBiquadStageSettings(
  node: BiquadFilterNode,
  settings: BiquadStageSettings,
): void {
  node.type = settings.type;
  node.frequency.value = settings.frequencyHz;
  if (settings.q !== null) node.Q.value = settings.q;
}

export function buildEffectChain(
  ctx: BaseAudioContext,
  configs: readonly EffectConfig[],
  bpm: number = 120,
  active?: InsertLanes,
  onError?: () => void,
): BuiltEffectChain {
  const nodes: AudioNode[] = [];
  const writers = new Map<string, Map<InsertAutomationParam, AutomationParamWriter>>();
  function own<T extends AudioNode>(node: T) {
    nodes.push(node);
    return node;
  }
  function dispose() {
    for (const node of nodes) {
      try { node.disconnect(); } catch { /* partial stage */ }
      if ('port' in node) (node as AudioWorkletNode).port.postMessage(null);
    }
  }
  let input: AudioNode | null = null;
  let output: AudioNode | null = null;
  function append(first: AudioNode, last = first) {
    input ??= first;
    output?.connect(first);
    output = last;
  }

  try {
    for (const { id, type, enabled, params } of normalizeEffectConfigs(configs)) {
      if (!enabled || !isInsertEffectType(type)) continue;
      const lanes = active?.get(id);
      const bindings = new Map<InsertAutomationParam, AutomationParamWriter>();
      writers.set(id, bindings);
      function bind(key: InsertAutomationParam, param: AudioParam, map: (v: number) => number, dry?: AudioParam) {
        const base = params[key]!;
        param.value = map(base);
        if (dry) dry.value = 1 - base;
        if (lanes?.has(key)) bindings.set(key, (v, t, i) => {
          scheduleAudioParam(param, map(v), t, i);
          if (dry) scheduleAudioParam(dry, 1 - v, t, i);
        });
      }
      const config = { id, type, enabled, params };
      if (type === 'filter') {
        const filter = own(ctx.createBiquadFilter());
        applyBiquadStageSettings(filter, resolveFilterBiquadSettings(config, ctx.sampleRate));
        if (lanes?.has('cutoff')) {
          const min = cutoffToFrequency(0, ctx.sampleRate);
          filter.frequency.value = min;
          const cents = 1200 * Math.log2(cutoffToFrequency(1, ctx.sampleRate) / min);
          bind('cutoff', filter.detune, v => cents * v);
        }
        if (lanes?.has('resonance')) bind('resonance', filter.Q, resonanceToQ);
        append(filter);
      } else if (type === 'eq') {
        resolveEqBiquadSettings(config).forEach((settings, i) => {
          const eq = own(ctx.createBiquadFilter());
          applyBiquadStageSettings(eq, settings);
          bind(INSERT_AUTOMATION_PARAMS.eq[i]!, eq.gain, eqGainToDb);
          append(eq);
        });
      } else if (type === 'compressor') {
        const compressor = own(ctx.createDynamicsCompressor());
        compressor.knee.value = 24;
        bind('threshold', compressor.threshold, compressorThresholdToDb);
        bind('ratio', compressor.ratio, compressorRatioToValue);
        bind('attack', compressor.attack, compressorAttackToSeconds);
        bind('release', compressor.release, compressorReleaseToSeconds);
        append(compressor);
      } else {
        const start = own(ctx.createGain()), end = own(ctx.createGain());
        const dry = own(ctx.createGain()), wet = own(ctx.createGain());
        bind(type === 'delay' ? 'mix' : 'wet', wet.gain, clamp01, dry.gain);
        let processor: AudioNode;
        if (type === 'delay') {
          const delay = own(ctx.createDelay(params.tempoSync ? 2 : 1));
          const feedback = own(ctx.createGain());
          if (params.tempoSync) delay.delayTime.value = resolveDelaySeconds(params, bpm);
          else bind('delayTime', delay.delayTime, delayTimeToSeconds);
          bind('feedback', feedback.gain, feedbackToGain);
          delay.connect(feedback);
          feedback.connect(delay);
          processor = delay;
        } else if (lanes?.has('decay')) {
          const node = own(new AudioWorkletNode(ctx, 'cts-decay', { outputChannelCount: [2] }));
          node.onprocessorerror = onError ?? null;
          bind('decay', node.parameters.get('decaySeconds')!, decayToSeconds);
          processor = node;
        } else {
          const convolver = own(ctx.createConvolver());
          convolver.buffer = createSyntheticImpulse(ctx, decayToSeconds(params.decay!));
          processor = convolver;
        }
        start.connect(dry);
        dry.connect(end);
        start.connect(processor);
        processor.connect(wet);
        wet.connect(end);
        append(start, end);
      }
    }
  } catch (error) {
    dispose();
    throw error;
  }
  return {
    input, output, nodes, isBypassed: !nodes.length, dispose,
    automationWriter: (id, param) => writers.get(id)?.get(param) ?? null,
  };
}

function createSyntheticImpulse(ctx: BaseAudioContext, seconds: number): AudioBuffer {
  const length = Math.max(1, Math.floor(ctx.sampleRate * seconds));
  const buffer = ctx.createBuffer(2, length, ctx.sampleRate);
  let seed = 0x12345678;

  for (let channel = 0; channel < buffer.numberOfChannels; channel += 1) {
    const data = buffer.getChannelData(channel);
    for (let i = 0; i < length; i += 1) {
      seed = (1664525 * seed + 1013904223) >>> 0;
      const noise = (seed / 0xffffffff) * 2 - 1;
      const envelope = (1 - i / length) ** 2;
      data[i] = noise * envelope * REVERB_IMPULSE_PEAK_AMPLITUDE;
    }
  }

  return buffer;
}
