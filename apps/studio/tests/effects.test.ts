import { describe, expect, it, vi } from 'vitest';
import { INSERT_AUTOMATION_PARAMS, type EffectConfig, type Track } from '@cts/project-model';
import {
  buildEffectChain,
  clamp01,
  compressorAttackToSeconds,
  compressorRatioToValue,
  compressorReleaseToSeconds,
  compressorThresholdToDb,
  createDefaultEffectConfig,
  decayToSeconds,
  delayTimeToSeconds,
  DELAY_SYNC_DIVISIONS,
  resolveDelaySeconds,
  eqGainToDb,
  feedbackToGain,
  normalizeEffectConfig,
  resolveEqBiquadSettings,
  resolveFilterBiquadSettings,
} from '../src/audio/effects';
import { createDefaultProject } from '../src/state/defaultProject';
import { applyMixState, buildTrackGraphs, TrackGraph } from '../src/audio/graph';

class FakeAudioParam {
  value = 0;
  readonly linearRampToValueAtTime = vi.fn((value: number, _time: number) => { this.value = value; });

  setTargetAtTime(value: number): void {
    this.value = value;
  }
}

class FakeAudioNode {
  readonly connections: FakeAudioNode[] = [];
  disconnectCalls = 0;

  connect(node: FakeAudioNode): FakeAudioNode {
    this.connections.push(node);
    return node;
  }

  disconnect(): void {
    this.connections.length = 0;
    this.disconnectCalls += 1;
  }
}

class FakeGain extends FakeAudioNode {
  readonly gain = new FakeAudioParam();
}

class FakeStereoPanner extends FakeAudioNode {
  readonly pan = new FakeAudioParam();
}

class FakeBiquadFilter extends FakeAudioNode {
  readonly detune = new FakeAudioParam();
  type: BiquadFilterType = 'lowpass';
  readonly frequency = new FakeAudioParam();
  readonly Q = new FakeAudioParam();
  readonly gain = new FakeAudioParam();
}

class FakeDelay extends FakeAudioNode {
  readonly delayTime = new FakeAudioParam();
}

class FakeDynamicsCompressor extends FakeAudioNode {
  readonly threshold = new FakeAudioParam();
  readonly knee = new FakeAudioParam();
  readonly ratio = new FakeAudioParam();
  readonly attack = new FakeAudioParam();
  readonly release = new FakeAudioParam();
}

class FakeConvolver extends FakeAudioNode {
  buffer: FakeAudioBuffer | null = null;
}

class FakeAudioBuffer {
  readonly data: Float32Array[];

  constructor(
    readonly numberOfChannels: number,
    readonly length: number,
    readonly sampleRate: number,
  ) {
    this.data = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
  }

  getChannelData(channel: number): Float32Array {
    const data = this.data[channel];
    if (!data) throw new Error(`missing channel ${channel}`);
    return data;
  }
}

class FakeContext {
  readonly sampleRate = 44_100;
  readonly gains: FakeGain[] = [];
  readonly panners: FakeStereoPanner[] = [];
  readonly filters: FakeBiquadFilter[] = [];
  readonly delays: FakeDelay[] = [];
  readonly compressors: FakeDynamicsCompressor[] = [];
  readonly convolvers: FakeConvolver[] = [];
  failBiquadAt: number | null = null;
  failCreateDelay = false;

  createGain(): FakeGain {
    const node = new FakeGain();
    this.gains.push(node);
    return node;
  }

  createStereoPanner(): FakeStereoPanner {
    const node = new FakeStereoPanner();
    this.panners.push(node);
    return node;
  }

  createBiquadFilter(): FakeBiquadFilter {
    if (this.failBiquadAt === this.filters.length + 1) {
      throw new Error('biquad allocation failed');
    }
    const node = new FakeBiquadFilter();
    this.filters.push(node);
    return node;
  }

  createDelay(): FakeDelay {
    if (this.failCreateDelay) throw new Error('delay allocation failed');
    const node = new FakeDelay();
    this.delays.push(node);
    return node;
  }

  createDynamicsCompressor(): FakeDynamicsCompressor {
    const node = new FakeDynamicsCompressor();
    this.compressors.push(node);
    return node;
  }

  createConvolver(): FakeConvolver {
    const node = new FakeConvolver();
    this.convolvers.push(node);
    return node;
  }

  createBuffer(channels: number, length: number, sampleRate: number): FakeAudioBuffer {
    return new FakeAudioBuffer(channels, length, sampleRate);
  }
}

function ctx(): BaseAudioContext {
  return new FakeContext() as unknown as BaseAudioContext;
}

function asFakeContext(context: BaseAudioContext): FakeContext {
  return context as unknown as FakeContext;
}

function effect(type: EffectConfig['type'], params: Record<string, number>): EffectConfig {
  return { id: type, type, enabled: true, params };
}

function track(effects: EffectConfig[] = []): Track {
  return {
    id: 'track-1',
    name: 'Track 1',
    type: 'instrument',
    role: 'general',
    clips: [],
    volume: 1,
    pan: 0,
    mute: false,
    solo: false,
    effects,
  };
}

describe('effect parameter clamps', () => {
  it('clamps normalized values into 0..1', () => {
    expect(clamp01(-1)).toBe(0);
    expect(clamp01(0.4)).toBe(0.4);
    expect(clamp01(2)).toBe(1);
    expect(clamp01(Number.NaN, 0.5)).toBe(0.5);
  });

  it('normalizes filter/delay/reverb params with safe defaults', () => {
    const filter = normalizeEffectConfig(effect('filter', { cutoff: 9, resonance: Number.NaN }));
    expect(filter.params.cutoff).toBe(1);
    expect(filter.params.resonance).toBe(0.15);

    const delay = normalizeEffectConfig(
      effect('delay', { delayTime: -1, feedback: 2, mix: Number.NaN, stray: 99 }),
    );
    expect(delay.params.delayTime).toBe(0);
    expect(delay.params.feedback).toBe(1);
    expect(delay.params.mix).toBe(0.25);
    expect(delay.params.stray).toBe(1);

    const reverb = normalizeEffectConfig(effect('reverb', { mix: 0.8, decay: -1 }));
    expect(reverb.params.wet).toBe(0.8);
    expect(reverb.params.decay).toBe(0);
  });

  it('normalizes eq/compressor params with safe defaults', () => {
    const eq = normalizeEffectConfig(
      effect('eq', { lowGain: -1, midGain: Number.NaN, highGain: 2 }),
    );
    expect(eq.params.lowGain).toBe(0);
    expect(eq.params.midGain).toBe(0.5);
    expect(eq.params.highGain).toBe(1);

    const compressor = normalizeEffectConfig(
      effect('compressor', {
        threshold: Number.POSITIVE_INFINITY,
        ratio: 2,
        attack: -1,
        release: Number.NaN,
      }),
    );
    expect(compressor.params.threshold).toBe(0.55);
    expect(compressor.params.ratio).toBe(1);
    expect(compressor.params.attack).toBe(0);
    expect(compressor.params.release).toBe(0.35);
  });

  it('creates default eq/compressor configs', () => {
    expect(createDefaultEffectConfig('eq', 'eq-1')).toEqual({
      id: 'eq-1',
      type: 'eq',
      enabled: true,
      params: { lowGain: 0.5, midGain: 0.5, highGain: 0.5 },
    });
    expect(createDefaultEffectConfig('compressor', 'comp-1')).toEqual({
      id: 'comp-1',
      type: 'compressor',
      enabled: true,
      params: { threshold: 0.55, ratio: 0.35, attack: 0.12, release: 0.35 },
    });
  });
});

describe('buildEffectChain', () => {
  it('returns a bypass chain for empty or disabled configs', () => {
    const chain = buildEffectChain(ctx(), [effect('filter', { cutoff: 1, resonance: 0 })]);
    const bypass = buildEffectChain(ctx(), [
      { ...effect('delay', { delayTime: 1, feedback: 1, mix: 1 }), enabled: false },
    ]);

    expect(chain.isBypassed).toBe(false);
    expect(bypass.isBypassed).toBe(true);
    expect(bypass.input).toBeNull();
    expect(bypass.output).toBeNull();
    expect(bypass.nodes).toEqual([]);
  });

  it('creates filter, delay, and reverb stages with clamped Web Audio values', () => {
    const context = ctx();
    const fake = asFakeContext(context);
    const chain = buildEffectChain(context, [
      effect('filter', { cutoff: 2, resonance: -1 }),
      effect('delay', { delayTime: 0.5, feedback: 2, mix: 0.75 }),
      effect('reverb', { wet: 0.4, decay: 0.2 }),
    ]);

    expect(chain.isBypassed).toBe(false);
    expect(fake.filters[0]?.type).toBe('lowpass');
    const filterSettings = resolveFilterBiquadSettings(
      effect('filter', { cutoff: 2, resonance: -1 }),
      fake.sampleRate,
    );
    expect(fake.filters[0]?.Q.value).toBe(filterSettings.q);
    expect(fake.filters[0]?.frequency.value).toBe(filterSettings.frequencyHz);
    expect(fake.delays[0]?.delayTime.value).toBe(delayTimeToSeconds(0.5));
    expect(fake.gains.some((gain) => gain.gain.value === feedbackToGain(1))).toBe(true);
    expect(fake.convolvers[0]?.buffer?.length).toBe(
      Math.floor(fake.sampleRate * decayToSeconds(0.2)),
    );
    expect(fake.filters[0]?.connections[0]).toBe(fake.gains[0]);
  });

  it('creates eq and compressor stages with clamped Web Audio values', () => {
    const context = ctx();
    const fake = asFakeContext(context);
    const chain = buildEffectChain(context, [
      effect('eq', { lowGain: -1, midGain: 0.5, highGain: 2 }),
      effect('compressor', {
        threshold: Number.NaN,
        ratio: 2,
        attack: -1,
        release: Number.POSITIVE_INFINITY,
      }),
    ]);

    expect(chain.isBypassed).toBe(false);
    expect(fake.filters.slice(0, 3).map((filter) => filter.type)).toEqual([
      'lowshelf',
      'peaking',
      'highshelf',
    ]);
    const eqSettings = resolveEqBiquadSettings(
      effect('eq', { lowGain: -1, midGain: 0.5, highGain: 2 }),
    );
    expect(fake.filters.slice(0, 3).map((filter) => filter.frequency.value)).toEqual(
      eqSettings.map(({ frequencyHz }) => frequencyHz),
    );
    expect(fake.filters[0]?.gain.value).toBe(eqGainToDb(0));
    expect(fake.filters[1]?.gain.value).toBe(eqGainToDb(0.5));
    expect(fake.filters[2]?.gain.value).toBe(eqGainToDb(1));
    expect(fake.filters[0]?.connections[0]).toBe(fake.filters[1]);
    expect(fake.filters[1]?.connections[0]).toBe(fake.filters[2]);
    expect(fake.filters[2]?.connections[0]).toBe(fake.compressors[0]);

    expect(fake.compressors[0]?.threshold.value).toBe(compressorThresholdToDb(0.55));
    expect(fake.compressors[0]?.ratio.value).toBe(compressorRatioToValue(1));
    expect(fake.compressors[0]?.attack.value).toBe(compressorAttackToSeconds(0));
    expect(fake.compressors[0]?.release.value).toBe(compressorReleaseToSeconds(0.35));
  });

  it('builds eq/compressor stages from empty params without throwing', () => {
    const context = ctx();
    const fake = asFakeContext(context);

    expect(() =>
      buildEffectChain(context, [effect('eq', {}), effect('compressor', {})]),
    ).not.toThrow();
    expect(fake.filters).toHaveLength(3);
    expect(fake.compressors).toHaveLength(1);
  });

  it('disconnects earlier stages and partial nodes when a later allocation fails', () => {
    const context = ctx();
    const fake = asFakeContext(context);
    fake.failBiquadAt = 3;

    expect(() =>
      buildEffectChain(context, [
        effect('filter', { cutoff: 0.5 }),
        effect('eq', { lowGain: 0.5, midGain: 0.5, highGain: 0.5 }),
      ]),
    ).toThrow('biquad allocation failed');
    expect(fake.filters.map((node) => node.disconnectCalls)).toEqual([1, 1]);

    const delayContext = ctx();
    const delayFake = asFakeContext(delayContext);
    delayFake.failCreateDelay = true;
    expect(() => buildEffectChain(delayContext, [effect('delay', {})])).toThrow(
      'delay allocation failed',
    );
    expect(delayFake.gains).toHaveLength(4);
    expect(delayFake.gains.every((node) => node.disconnectCalls === 1)).toBe(true);
  });
});

describe('TrackGraph effects routing', () => {
  it('keeps the empty-effects route equivalent to gain -> panner -> master', () => {
    const context = ctx();
    const fake = asFakeContext(context);
    const master = new FakeAudioNode();
    const graph = new TrackGraph(context, master as unknown as AudioNode, track(), 'disabled');
    const input = graph.input as unknown as FakeGain;

    expect(input.connections[0]).toBe(fake.panners[0]);
    expect(fake.panners[0]?.connections[0]).toBe(master);
  });

  it('rewires gain through effects and rebuilds when configs change', () => {
    const context = ctx();
    const fake = asFakeContext(context);
    const master = new FakeAudioNode();
    const graph = new TrackGraph(context, master as unknown as AudioNode, track(), 'disabled');
    const input = graph.input as unknown as FakeGain;

    graph.updateEffects([effect('filter', { cutoff: 0.5, resonance: 0.2 })]);
    expect(input.connections[0]).toBe(fake.filters[0]);
    expect(fake.filters[0]?.connections[0]).toBe(fake.panners[0]);

    graph.updateEffects([]);
    expect(fake.filters[0]?.disconnectCalls).toBeGreaterThan(0);
    expect(input.connections[0]).toBe(fake.panners[0]);
  });

  it('keeps the previous live route when a replacement effect cannot be built', () => {
    const context = ctx();
    const fake = asFakeContext(context);
    const master = new FakeAudioNode();
    const graph = new TrackGraph(context, master as unknown as AudioNode, track(), 'disabled');
    const input = graph.input as unknown as FakeGain;
    fake.failBiquadAt = 1;

    expect(() =>
      graph.updateEffects([effect('filter', { cutoff: 0.5, resonance: 0.2 })]),
    ).toThrow('biquad allocation failed');
    expect(input.connections[0]).toBe(fake.panners[0]);
  });
});

describe('tempo-synced delay', () => {
  it('preserves every division and bounds invalid indices without changing Free time', () => {
    const normalize = (tempoSync?: number) => normalizeEffectConfig(
      effect('delay', tempoSync === undefined ? {} : { tempoSync, delayTime: 0.4 }),
    ).params;
    expect(normalize().tempoSync).toBe(0);
    expect(normalize(-1).tempoSync).toBe(0);
    expect(normalize(NaN).tempoSync).toBe(0);
    expect(normalize(2.6).tempoSync).toBe(3);
    expect(normalize(20).tempoSync).toBe(8);
    for (const { index, beats } of DELAY_SYNC_DIVISIONS) {
      expect(normalize(index).tempoSync).toBe(index);
      expect(resolveDelaySeconds(normalize(index), 90))
        .toBeCloseTo(index ? beats * 60 / 90 : delayTimeToSeconds(0.4));
    }
    expect(resolveDelaySeconds(normalize(8), 20)).toBe(2);
  });

  it('uses the render BPM and refreshes unchanged synced inserts on tempo edits', () => {
    const context = ctx();
    const effects = [effect('delay', { tempoSync: 3 })];
    const project = createDefaultProject();
    project.tracks[0]!.effects = effects;
    const atTempo = (bpm: number) => ({
      ...project, bpm, tempoMap: [{ ...project.tempoMap[0]!, bpm }],
    });
    const graphs = buildTrackGraphs(context, new FakeAudioNode() as unknown as AudioNode,
      atTempo(100), 0, 'disabled');
    const { delays } = asFakeContext(context);
    expect(delays[0]?.delayTime.value).toBeCloseTo(0.3);
    applyMixState(graphs, atTempo(60), 1);
    expect(delays.at(-1)?.delayTime.value).toBeCloseTo(0.5);
    for (const graph of graphs.values()) graph.dispose();
  });
});

it('binds all fourteen normalized controls, preserving wet/dry complement and sync ownership', () => {
  const context = ctx(), fake = asFakeContext(context);
  const decay = new FakeAudioParam();
  vi.stubGlobal('AudioWorkletNode', class extends FakeAudioNode { parameters = new Map([['decaySeconds', decay]]); });
  try {
    const configs = (['filter', 'delay', 'reverb', 'eq', 'compressor'] as const).map(type => createDefaultEffectConfig(type, type));
    const active: import('../src/audio/effects').InsertLanes = new Map();
    for (const config of configs) {
      const params = new Map();
      for (const param of INSERT_AUTOMATION_PARAMS[config.type]) {
        params.set(param, { id: param, bypassed: false, target: {
          type: 'track-insert-param', trackId: 'track', effectId: config.id, param,
        }, points: [{ id: param, beat: 0, value: 0.4, interpolation: 'linear' }] });
      }
      active.set(config.id, params);
    }
    const chain = buildEffectChain(context, configs, 120, active);
    for (const [id, params] of active) for (const key of params.keys()) {
      chain.automationWriter(id, key)!(0.4, 1, 'linear');
    }
    expect(fake.filters[0]!.detune.value).toBeCloseTo(1200 * Math.log2(200) * 0.4);
    expect(fake.filters[0]!.Q.value).toBeCloseTo(0.2 + 17.8 * 0.4);
    expect(fake.delays[0]!.delayTime.value).toBe(delayTimeToSeconds(0.4));
    expect(fake.gains[4]!.gain.value).toBe(feedbackToGain(0.4));
    for (const i of [2, 7]) {
      expect(fake.gains[i]!.gain.value + fake.gains[i + 1]!.gain.value).toBe(1);
      expect(fake.gains[i + 1]!.gain.value).toBe(0.4);
      expect(fake.gains[i]!.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0.6, 1);
      expect(fake.gains[i + 1]!.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0.4, 1);
    }
    chain.automationWriter('delay', 'mix')!(0.25, 0.5, 0.01);
    chain.automationWriter('reverb', 'wet')!(0.25, 0.5, 0.01);
    for (const i of [2, 7]) {
      expect(fake.gains[i]!.gain.linearRampToValueAtTime).toHaveBeenLastCalledWith(0.75, 0.51);
      expect(fake.gains[i + 1]!.gain.linearRampToValueAtTime).toHaveBeenLastCalledWith(0.25, 0.51);
    }
    expect(decay.value).toBe(decayToSeconds(0.4));
    expect(fake.filters.slice(1).map(f => f.gain.value)).toEqual(Array(3).fill(eqGainToDb(0.4)));
    const c = fake.compressors[0]!;
    expect([c.threshold, c.ratio, c.attack, c.release].map(p => p.value)).toEqual(
      [compressorThresholdToDb, compressorRatioToValue, compressorAttackToSeconds, compressorReleaseToSeconds].map(f => f(0.4)));
    expect(buildEffectChain(context, [effect('delay', { tempoSync: 2 })], 120, active).automationWriter('delay', 'delayTime')).toBeNull();
  } finally { vi.unstubAllGlobals(); }
});
