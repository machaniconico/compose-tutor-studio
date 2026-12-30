import { describe, expect, it } from 'vitest';
import { exportProjectToMidi } from '@cts/midi-io';
import {
  CURRENT_SCHEMA_VERSION,
  type Clip,
  type DrumLane,
  type EffectConfig,
  type EffectType,
  type Project,
  type Track,
} from '@cts/project-model';
import {
  buildScheduleEvents,
  type DrumScheduleEvent,
  type NoteScheduleEvent,
} from '../src/audio/events';
import { NEUTRAL_MACROS } from '../src/audio/macros';
import { buildWavScheduleEvents, planWavRender } from '../src/audio/wav';
import { resolveDrumOccurrence, type ScheduledEvent } from '../src/audio/scheduler';
import { resolveEqBiquadSettings } from '../src/audio/effects';
import { MASTER_LIMITER_LOOKAHEAD_SECONDS } from '../src/audio/masterBus';
import {
  AUDIO_TAIL_SILENCE_THRESHOLD,
  DEFAULT_AUDIO_TAIL_SAMPLE_RATE,
  FINAL_TAIL_FADE_SECONDS,
  MAX_AUDIO_TAIL_SECONDS,
  MAX_BIQUAD_TAIL_SECONDS,
  estimateBiquadTailSeconds,
  estimateDelayTailSeconds,
  estimateEqTailSeconds,
  estimateFilterTailSeconds,
  estimateInsertChainTailSeconds,
  estimateReverbTailSeconds,
  planAudioTail,
} from '../src/audio/tail';
import {
  DRUM_SOURCE_STOP_SECONDS,
  REVERB_IMPULSE_PEAK_AMPLITUDE,
} from '../src/audio/voiceTiming';

function effect(
  type: EffectType,
  params: Record<string, number>,
  enabled = true,
): EffectConfig {
  return { id: `${type}-${JSON.stringify(params)}`, type, enabled, params };
}

function instrumentTrack(effects: EffectConfig[] = []): Track {
  return {
    id: 'instrument',
    name: 'Instrument',
    type: 'instrument',
    role: 'general',
    clips: [],
    volume: 1,
    pan: 0,
    mute: false,
    solo: false,
    instrument: { type: 'synth', preset: 'softPad' },
    effects,
  };
}

function drumTrack(effects: EffectConfig[] = []): Track {
  return {
    id: 'drums',
    name: 'Drums',
    type: 'drum',
    role: 'general',
    clips: [],
    volume: 1,
    pan: 0,
    mute: false,
    solo: false,
    instrument: { type: 'drumkit', preset: 'basic' },
    effects,
  };
}

function audioTrack(effects: EffectConfig[] = []): Track {
  return {
    id: 'audio',
    name: 'Audio',
    type: 'audio',
    role: 'general',
    clips: [],
    volume: 1,
    pan: 0,
    mute: false,
    solo: false,
    effects,
  };
}

function busTrack(
  id: string,
  effects: EffectConfig[] = [],
  mute = false,
): Track {
  return {
    id,
    name: id,
    type: 'bus',
    role: 'general',
    clips: [],
    volume: 1,
    pan: 0,
    mute,
    solo: false,
    effects,
  };
}

function project(track: Track): Project {
  return {
    id: 'tail-project',
    schemaVersion: CURRENT_SCHEMA_VERSION,
    vcaGroups: [], sidechains: [], trackFreezes: [], trackVersions: [], modulationRoutes: [], midiTakeFolders: [], expressionMaps: [], liveLoopGrid: { scenes: [], cells: [], defaultLaunchQuantize: 'bar' },
    swing: 0,
    hiHatChoke: false,
    title: 'Tail test',
    bpm: 120,
    timeSignature: [4, 4],
    key: 'C',
    scale: 'major',
    lengthBars: 1,
    lengthBeats: 4,
    tempoMap: [{ id: 'tail-tempo-0', beat: 0, bpm: 120 }],
    timeSignatureMap: [{
      id: 'tail-meter-0',
      beat: 0,
      numerator: 4,
      denominator: 4,
    }],
    audioAssets: [],
    audioTakeFolders: [],
    automationLanes: [],
    automationReadState: { globalEnabled: true, disabledTrackIds: [] },
    audioRouting: {
      outputs: [{ sourceTrackId: track.id, destination: { type: 'master' } }],
      sends: [],
    },
    tracks: [track],
    chordTrack: [],
    sections: [],
    createdAt: 'now',
    updatedAt: 'now',
  };
}

function note(beat: number, durationBeats: number, preset = 'softPad'): ScheduledEvent {
  return {
    beat,
    payload: {
      kind: 'note',
      trackId: 'instrument',
      preset,
      pitch: 60,
      durationBeats,
      velocity: 100,
    } satisfies NoteScheduleEvent,
  };
}

function drum(beat: number, lane: DrumLane): ScheduledEvent {
  return {
    beat,
    payload: {
      kind: 'drum',
      trackId: 'drums',
      clipId: 'clip',
      eventId: `${lane}-${beat}`,
      lane,
      velocity: 100,
      sourceStepIndex: 0,
      clipEndBeat: 4,
      stepsPerBar: 16,
      beatsPerBar: 4,
      probability: 1,
      swing: 0,
      humanizeVelocity: 0,
      seed: 1,
    } satisfies DrumScheduleEvent,
  };
}

describe('effect tail estimates', () => {
  it('keeps max delay echoes through the last sample at or above -60 dB', () => {
    const maximum = effect('delay', { delayTime: 1, feedback: 1, mix: 1 });

    expect(estimateDelayTailSeconds(maximum)).toBe(32.25);
    expect(0.85 ** 42).toBeGreaterThanOrEqual(AUDIO_TAIL_SILENCE_THRESHOLD);
    expect(0.85 ** 43).toBeLessThan(AUDIO_TAIL_SILENCE_THRESHOLD);
    expect(
      estimateDelayTailSeconds(effect('delay', { delayTime: 1, feedback: 0, mix: 1 })),
    ).toBe(0.75);
    expect(
      estimateDelayTailSeconds(effect('delay', { delayTime: 1, feedback: 1, mix: 0 })),
    ).toBe(0);
    expect(
      estimateDelayTailSeconds(
        effect('delay', { delayTime: 1, feedback: 1, mix: 1 }, false),
      ),
    ).toBe(0);
  });

  it('includes an echo exactly at -60 dB despite the logarithmic FP boundary', () => {
    const feedback = 0.85;
    const exactBoundaryMix = AUDIO_TAIL_SILENCE_THRESHOLD / feedback ** 15;
    const justBelowBoundaryMix =
      (AUDIO_TAIL_SILENCE_THRESHOLD * (1 - 1e-10)) / feedback ** 15;

    expect(
      Math.log(AUDIO_TAIL_SILENCE_THRESHOLD / exactBoundaryMix) /
        Math.log(feedback),
    ).toBeLessThan(15);
    expect(
      estimateDelayTailSeconds(
        effect('delay', { delayTime: 1, feedback: 1, mix: exactBoundaryMix }),
      ),
    ).toBe(16 * 0.75);
    expect(
      estimateDelayTailSeconds(
        effect('delay', { delayTime: 1, feedback: 1, mix: justBelowBoundaryMix }),
      ),
    ).toBe(15 * 0.75);
  });

  it('uses wet gain and the squared max-reverb envelope', () => {
    const maximum = effect('reverb', { wet: 1, decay: 1 });
    const expected =
      3 *
      (1 -
        Math.sqrt(
          AUDIO_TAIL_SILENCE_THRESHOLD / REVERB_IMPULSE_PEAK_AMPLITUDE,
        ));

    expect(estimateReverbTailSeconds(maximum)).toBeCloseTo(expected, 10);
    expect(estimateReverbTailSeconds(effect('reverb', { wet: 0, decay: 1 }))).toBe(0);
    expect(
      estimateReverbTailSeconds(effect('reverb', { wet: 1, decay: 1 }, false)),
    ).toBe(0);
  });

  it('bounds the coefficient-dependent low-pass IIR tail and grows with Q', () => {
    const lowQ = estimateFilterTailSeconds(
      effect('filter', { cutoff: 0, resonance: 0 }),
      DEFAULT_AUDIO_TAIL_SAMPLE_RATE,
    );
    const highQ = estimateFilterTailSeconds(
      effect('filter', { cutoff: 0, resonance: 1 }),
      DEFAULT_AUDIO_TAIL_SAMPLE_RATE,
    );

    expect(highQ).toBeGreaterThan(lowQ);
    expect(highQ).toBeGreaterThan(0.3);
    expect(highQ).toBeLessThan(MAX_BIQUAD_TAIL_SECONDS);
    expect(
      estimateFilterTailSeconds(effect('filter', { cutoff: 0, resonance: 1 }), 48_000),
    ).toBeCloseTo(highQ, 4);
    expect(
      estimateFilterTailSeconds(
        effect('filter', { cutoff: Number.NaN, resonance: Number.POSITIVE_INFINITY }),
        Number.NaN,
      ),
    ).toBeGreaterThan(0);
    expect(
      estimateFilterTailSeconds(
        effect('filter', { cutoff: Number.NaN, resonance: Number.POSITIVE_INFINITY }),
        Number.NaN,
      ),
    ).toBeLessThanOrEqual(MAX_BIQUAD_TAIL_SECONDS);
    expect(
      estimateFilterTailSeconds(
        effect('filter', { cutoff: 0, resonance: 1 }, false),
      ),
    ).toBe(0);
  });

  it('adds all three runtime EQ biquads and each compressor look-ahead serially', () => {
    const eq = effect('eq', { lowGain: 1, midGain: 1, highGain: 1 });
    const eqStages = resolveEqBiquadSettings(eq);
    const expectedEq = eqStages.reduce(
      (tail, stage) =>
        tail + estimateBiquadTailSeconds(stage, DEFAULT_AUDIO_TAIL_SAMPLE_RATE),
      0,
    );
    const compressor = effect('compressor', {});

    expect(eqStages).toHaveLength(3);
    expect(estimateEqTailSeconds(eq)).toBeCloseTo(expectedEq, 12);
    expect(expectedEq).toBeGreaterThan(0);
    expect(
      estimateEqTailSeconds(
        effect('eq', { lowGain: 0.5, midGain: 0.5, highGain: 0.5 }),
      ),
    ).toBe(0);
    expect(
      estimateInsertChainTailSeconds([
        compressor,
        { ...compressor, id: 'compressor-2' },
      ]),
    ).toBe(2 * MASTER_LIMITER_LOOKAHEAD_SECONDS);
  });
});

describe('planAudioTail', () => {
  it.each(
    [
      ['kick', 0.35],
      ['snare', 0.25],
      ['closedHat', 0.095],
      ['openHat', 0.37],
      ['clap', 0.144],
      ['perc', 0.28],
    ] satisfies Array<[DrumLane, number]>,
  )('mirrors the %s source stop at %ss', (lane, stop) => {
    expect(DRUM_SOURCE_STOP_SECONDS[lane]).toBe(stop);
  });

  it('adds no tail or fade when the resolved one-shot schedule has no events', () => {
    const track = instrumentTrack([
      effect('delay', { delayTime: 1, feedback: 1, mix: 1 }),
      effect('reverb', { wet: 1, decay: 1 }),
    ]);

    expect(planAudioTail(project(track), [], 0, 4)).toEqual({
      uncappedTailSeconds: 0,
      tailSeconds: 0,
      totalSeconds: 2,
      postLimiterTailSeconds: 0,
      fadeStartSeconds: null,
      fadeEndSeconds: null,
      capped: false,
    });
  });

  it('includes an audio clip source end in the same insert-tail model', () => {
    const delay = effect('delay', { delayTime: 1, feedback: 0, mix: 1 });
    const plan = planAudioTail(
      project(audioTrack([delay])),
      [],
      0,
      4,
      DEFAULT_AUDIO_TAIL_SAMPLE_RATE,
      [{ trackId: 'audio', endSeconds: 2 }],
    );

    expect(plan.uncappedTailSeconds).toBeCloseTo(
      0.75 + MASTER_LIMITER_LOOKAHEAD_SECONDS,
      10,
    );
  });

  it('includes Soft Pad attack/decay, release, and oscillator stop padding', () => {
    const plan = planAudioTail(project(instrumentTrack()), [note(3.9, 0.1)], 0, 4);

    // onset 1.95 + max(note 0.05, attack+decay 0.70) + release 0.80 + pad 0.02
    expect(plan.uncappedTailSeconds).toBeCloseTo(1.476, 10);
    expect(plan.tailSeconds).toBeCloseTo(1.476, 10);
    expect(plan.totalSeconds).toBeCloseTo(3.476, 10);
    expect(plan.postLimiterTailSeconds).toBe(MASTER_LIMITER_LOOKAHEAD_SECONDS);
    expect(plan.fadeStartSeconds).toBeCloseTo(3.42, 10);
    expect(plan.fadeEndSeconds).toBeCloseTo(3.47, 10);
  });

  it('schedules and plans the same WAV frames with absent or neutral macros', () => {
    const track = instrumentTrack();
    track.clips.push({
      id: 'ending-clip', trackId: track.id, type: 'midi', startBeat: 0, lengthBeats: 4,
      loop: false, notes: [{ id: 'ending-note', startBeat: 3.9, durationBeats: 0.1, pitch: 60, velocity: 100 }],
    });
    const original = project(track);
    const neutral = project({ ...track, instrument: { ...track.instrument!, params: NEUTRAL_MACROS } });
    const events = buildWavScheduleEvents(original);
    const neutralEvents = buildWavScheduleEvents(neutral);
    expect(events).toHaveLength(1);
    expect(neutralEvents).toEqual(events);
    expect(buildScheduleEvents(neutral)).toEqual(buildScheduleEvents(original));
    expect(exportProjectToMidi(neutral)).toEqual(exportProjectToMidi(original));
    expect(planWavRender(neutral, neutralEvents)).toEqual(planWavRender(original, events));
  });

  it('keeps a short song-end note through the adjusted attack, decay and full release', () => {
    const track = instrumentTrack();
    track.instrument!.params = { macroAttack: 1, macroRelease: 1 };
    const plan = planAudioTail(project(track), [note(3.9, 0.1)], 0, 4);
    const envelopeEnd = 1.95 + 1.12 + 0.42 + 3.2;
    expect(plan.fadeStartSeconds).toBeCloseTo(envelopeEnd, 10);
    expect(plan.totalSeconds).toBeCloseTo(
      envelopeEnd + FINAL_TAIL_FADE_SECONDS + MASTER_LIMITER_LOOKAHEAD_SECONDS,
      10,
    );
  });

  it('uses the actual latest source stop for an open hat', () => {
    const plan = planAudioTail(project(drumTrack()), [drum(3.75, 'openHat')], 0, 4);

    expect(DRUM_SOURCE_STOP_SECONDS.openHat).toBe(0.37);
    expect(plan.uncappedTailSeconds).toBeCloseTo(0.251, 10);
    expect(plan.totalSeconds).toBeCloseTo(2.251, 10);
    expect(plan.fadeEndSeconds).toBeCloseTo(2.245, 10);
  });

  it('adds insert stages serially but the Master limiter look-ahead only once', () => {
    const compressor = effect('compressor', {});
    const filter = effect('filter', { cutoff: 0, resonance: 1 });
    const filterTail = estimateFilterTailSeconds(filter);
    const plan = planAudioTail(
      project(drumTrack([
        filter,
        compressor,
        { ...compressor, id: 'compressor-2' },
      ])),
      [drum(3.75, 'openHat')],
      0,
      4,
    );

    expect(plan.uncappedTailSeconds).toBeCloseTo(
      0.245 +
        filterTail +
        2 * MASTER_LIMITER_LOOKAHEAD_SECONDS +
        MASTER_LIMITER_LOOKAHEAD_SECONDS,
      10,
    );
    expect(plan.postLimiterTailSeconds).toBe(MASTER_LIMITER_LOOKAHEAD_SECONDS);
  });

  it('propagates nested Bus insert tails once per channel in DAG order', () => {
    const compressor = effect('compressor', {});
    const source = instrumentTrack([compressor]);
    const firstBus = busTrack('bus-a', [{ ...compressor, id: 'bus-a-compressor' }]);
    const secondBus = busTrack('bus-b', [{ ...compressor, id: 'bus-b-compressor' }]);
    const routedProject: Project = {
      ...project(source),
      tracks: [source, firstBus, secondBus],
      audioRouting: {
        outputs: [
          { sourceTrackId: source.id, destination: { type: 'bus', trackId: firstBus.id } },
          { sourceTrackId: firstBus.id, destination: { type: 'bus', trackId: secondBus.id } },
          { sourceTrackId: secondBus.id, destination: { type: 'master' } },
        ],
        sends: [],
      },
    };
    const dry = planAudioTail(project(instrumentTrack()), [note(3.9, 0.1)], 0, 4);
    const nested = planAudioTail(routedProject, [note(3.9, 0.1)], 0, 4);

    expect(nested.uncappedTailSeconds).toBeCloseTo(
      dry.uncappedTailSeconds + 3 * MASTER_LIMITER_LOOKAHEAD_SECONDS,
      10,
    );
    expect(nested.postLimiterTailSeconds).toBe(MASTER_LIMITER_LOOKAHEAD_SECONDS);
  });

  it('takes pre-fader Bus sends before source inserts and post-fader sends after them', () => {
    const compressor = effect('compressor', {});
    const source = instrumentTrack([compressor]);
    const mutedDryBus = busTrack('dry-bus', [], true);
    const wetBus = busTrack('wet-bus', [{ ...compressor, id: 'wet-compressor' }]);
    const routedProject: Project = {
      ...project(source),
      tracks: [source, mutedDryBus, wetBus],
      audioRouting: {
        outputs: [
          { sourceTrackId: source.id, destination: { type: 'bus', trackId: mutedDryBus.id } },
          { sourceTrackId: mutedDryBus.id, destination: { type: 'master' } },
          { sourceTrackId: wetBus.id, destination: { type: 'master' } },
        ],
        sends: [{
          id: 'wet-send',
          sourceTrackId: source.id,
          targetBusId: wetBus.id,
          position: 'pre-fader',
          gain: 1,
          enabled: true,
        }],
      },
    };
    const pre = planAudioTail(routedProject, [note(3.9, 0.1)], 0, 4);
    const post = planAudioTail({
      ...routedProject,
      audioRouting: {
        ...routedProject.audioRouting,
        sends: [{ ...routedProject.audioRouting.sends[0]!, position: 'post-fader' }],
      },
    }, [note(3.9, 0.1)], 0, 4);

    expect(post.uncappedTailSeconds - pre.uncappedTailSeconds).toBeCloseTo(
      MASTER_LIMITER_LOOKAHEAD_SECONDS,
      10,
    );
  });

  it('preserves a full post-song fade before the limiter cleanup window', () => {
    // kick pre-master end = 1.651s onset + 0.35s source = song end + 1ms
    const plan = planAudioTail(project(drumTrack()), [drum(3.302, 'kick')], 0, 4);

    expect(plan.uncappedTailSeconds).toBeCloseTo(0.007, 10);
    expect(plan.tailSeconds).toBeCloseTo(
      FINAL_TAIL_FADE_SECONDS + MASTER_LIMITER_LOOKAHEAD_SECONDS,
      10,
    );
    expect(plan.fadeStartSeconds).toBeCloseTo(2, 10);
    expect(plan.fadeEndSeconds).toBeCloseTo(2.05, 10);
    expect(plan.totalSeconds).toBeCloseTo(2.056, 10);
  });

  it('allocates no limiter tail or fade when every audible event ends inside the body', () => {
    const plan = planAudioTail(project(drumTrack()), [drum(0, 'openHat')], 0, 4);

    expect(plan.tailSeconds).toBe(0);
    expect(plan.postLimiterTailSeconds).toBe(0);
    expect(plan.fadeStartSeconds).toBeNull();
    expect(plan.fadeEndSeconds).toBeNull();
    expect(plan.totalSeconds).toBe(2);
  });

  it('filters resolved onsets against the requested playback range', () => {
    const clip: Clip = {
      id: 'swung-clip',
      trackId: 'drums',
      type: 'drum',
      startBeat: 0,
      lengthBeats: 4,
      loop: false,
      stepsPerBar: 16,
      drumGroove: { swing: 1, probability: 1, humanizeVelocity: 0, seed: 1 },
      drumEvents: [{ id: 'swung-kick', lane: 'kick', stepIndex: 1, velocity: 100 }],
    };
    const track = drumTrack();
    track.clips = [clip];
    const tailProject = project(track);
    const raw = buildScheduleEvents(tailProject)[0];
    const resolved = raw ? resolveDrumOccurrence(raw, raw.beat) : null;

    expect(raw?.beat).toBe(0.25);
    expect(resolved?.beat).toBe(0.375);
    const plan = planAudioTail(tailProject, resolved ? [resolved] : [], 0.3, 0.5);

    expect(plan.totalSeconds).toBeCloseTo(0.3935, 10);
    expect(plan.uncappedTailSeconds).toBeCloseTo(0.2935, 10);
  });

  it('excludes sources silenced by the WAV mute/solo snapshot', () => {
    const muted = instrumentTrack();
    muted.mute = true;
    const mutedPlan = planAudioTail(project(muted), [note(3.9, 0.1)], 0, 4);
    expect(mutedPlan.tailSeconds).toBe(0);
    expect(mutedPlan.postLimiterTailSeconds).toBe(0);
    expect(mutedPlan.fadeStartSeconds).toBeNull();
    expect(mutedPlan.fadeEndSeconds).toBeNull();

    const nonSolo = instrumentTrack();
    const solo = drumTrack();
    solo.solo = true;
    const soloProject = project(nonSolo);
    soloProject.tracks = [nonSolo, solo];
    soloProject.audioRouting.outputs.push({
      sourceTrackId: solo.id,
      destination: { type: 'master' },
    });
    const nonSoloPlan = planAudioTail(soloProject, [note(3.9, 0.1)], 0, 4);
    expect(nonSoloPlan.tailSeconds).toBe(0);
    expect(nonSoloPlan.postLimiterTailSeconds).toBe(0);
  });

  it('conservatively adds sequential reverb insert tails after the source', () => {
    const reverb = effect('reverb', { wet: 1, decay: 1 });
    const reverbTail = estimateReverbTailSeconds(reverb);
    const plan = planAudioTail(
      project(drumTrack([reverb, { ...reverb, id: 'reverb-2' }])),
      [drum(3.75, 'openHat')],
      0,
      4,
    );

    expect(plan.uncappedTailSeconds).toBeCloseTo(
      0.245 + reverbTail * 2 + MASTER_LIMITER_LOOKAHEAD_SECONDS,
      10,
    );
  });

  it('fits one max delay and reverb after the worst built-in source without capping', () => {
    const delay = effect('delay', { delayTime: 1, feedback: 1, mix: 1 });
    const reverb = effect('reverb', { wet: 1, decay: 1 });
    const plan = planAudioTail(
      project(instrumentTrack([delay, reverb])),
      [note(3.9, 0.1)],
      0,
      4,
    );

    expect(plan.uncappedTailSeconds).toBeCloseTo(
      1.47 +
        estimateDelayTailSeconds(delay) +
        estimateReverbTailSeconds(reverb) +
        MASTER_LIMITER_LOOKAHEAD_SECONDS,
      10,
    );
    expect(plan.capped).toBe(false);
    expect(plan.tailSeconds).toBeLessThan(MAX_AUDIO_TAIL_SECONDS);
  });

  it('caps recursive multi-insert tails at 40 seconds and reserves the final 50ms fade', () => {
    const delay = effect('delay', { delayTime: 1, feedback: 1, mix: 1 });
    const plan = planAudioTail(
      project(instrumentTrack([delay, { ...delay, id: 'delay-2' }])),
      [note(3.9, 0.1)],
      0,
      4,
    );

    expect(plan.uncappedTailSeconds).toBeGreaterThan(MAX_AUDIO_TAIL_SECONDS);
    expect(plan.tailSeconds).toBe(MAX_AUDIO_TAIL_SECONDS);
    expect(plan.totalSeconds).toBe(42);
    expect(plan.fadeEndSeconds).toBe(42 - MASTER_LIMITER_LOOKAHEAD_SECONDS);
    expect(plan.fadeStartSeconds).toBe(
      42 - MASTER_LIMITER_LOOKAHEAD_SECONDS - FINAL_TAIL_FADE_SECONDS,
    );
    expect(plan.capped).toBe(true);
  });
});

it('plans the same slow synchronized repeats as the WAV graph', () => {
  const delay = effect('delay', { tempoSync: 8, feedback: 0.5, mix: 1 });
  const base = project(instrumentTrack([delay]));
  const slow = { ...base, bpm: 60, tempoMap: [{ ...base.tempoMap[0]!, bpm: 60 }] };
  const expected = estimateDelayTailSeconds(delay, 120) * 2;
  expect(expected).toBeGreaterThan(2);
  expect(estimateDelayTailSeconds(delay, 60)).toBeCloseTo(expected);
  const plan = planAudioTail(slow, [], 0, 4, 48000, [{ trackId: 'instrument', endSeconds: 4 }]);
  expect(plan.tailSeconds).toBeCloseTo(expected + MASTER_LIMITER_LOOKAHEAD_SECONDS);
});

it('includes automated Master RT60 and independent delay maxima before limiting', () => {
  const p = project(instrumentTrack([effect('delay', { mix: 0, delayTime: 1, feedback: 0 })]));
  p.tracks.push({ ...busTrack('m', [effect('reverb', { wet: 0, decay: 0 })]), type: 'master' });
  for (const param of ['wet', 'decay', 'mix', 'feedback'] as const) {
    const t = p.tracks[param === 'wet' || param === 'decay' ? 1 : 0]!;
    p.automationLanes.push({
      id: param, target: { type: 'track-insert-param', trackId: t.id, effectId: t.effects[0]!.id, param },
      bypassed: false, points: [{ id: param, beat: 2, value: 1, interpolation: 'hold' }]
    });
  }
  const result = planAudioTail(p, [], 0, 4, 48000, [{ trackId: 'instrument', endSeconds: 2 }]);
  expect(result.uncappedTailSeconds).toBeCloseTo(6 + Math.round(48000 * 0.0437) / 48000 +
    estimateDelayTailSeconds(effect('delay', { mix: 1, delayTime: 1, feedback: 1 })) + MASTER_LIMITER_LOOKAHEAD_SECONDS, 8);
});

it.each([false, true])('6E-3 sampler stop and WAV tail agree for loop=%s', async loop => {
  const { createTrackSampler } = await import('@cts/project-model');
  const track = instrumentTrack();
  const p = project(track);
  const asset = { id: 'a', availability: 'ready' as const, originalName: 'a.wav', mediaType: 'audio/wav' as const,
    sampleRate: 48000, frameCount: 4800, channelCount: 1, byteLength: 9644, checksumSha256: 'a'.repeat(64) };
  p.audioAssets = [asset];
  track.sampler = createTrackSampler(asset);
  track.sampler.loop.enabled = loop;
  track.clips = [{ id: 'clip', type: 'midi', trackId: track.id, startBeat: 0, lengthBeats: 4, loop: false,
    notes: [{ id: 'n', pitch: 60, velocity: 100, startBeat: 3.9, durationBeats: 0.1 }] }];
  const seconds = 1.95 + (loop ? 0.13 + 0.16 : 0.1) + 0.02 + MASTER_LIMITER_LOOKAHEAD_SECONDS;
  expect(planAudioTail(p, [note(3.9, 0.1)], 0, 4).totalSeconds).toBeCloseTo(seconds, 10);
  const { planRuntimeAudioTail } = await import('../src/audio/playback');
  const live = planRuntimeAudioTail(p, p.tracks, buildScheduleEvents(p), 0, 4, new Set([track.id]));
  expect(live.totalSeconds).toBeCloseTo(seconds, 10);
  const plan = planWavRender(p);
  expect(Math.abs(plan.frames - seconds * plan.sampleRate)).toBeLessThanOrEqual(1);
});

it('A1 plans scaled synth and sampler releases, including the trim limit at minimum bend', async () => {
  const { resolvePreset } = await import('../src/audio/presets');
  const { samplerLifetime } = await import('../src/audio/sampler');
  const track = instrumentTrack();
  const p = project(track);
  const event = note(3, 0.25);
  const options = { attackScale: 4, releaseScale: 4 };
  (event.payload as NoteScheduleEvent).performance = { ...options, durationBeats: 1, velocity: 127 };
  const env = resolvePreset('softPad').env;
  const end = 1.5 + Math.max(0.5, env.attack * 4 + env.decay) + env.release * 4 + 0.02;
  expect(planAudioTail(p, [event], 0, 4).totalSeconds).toBeCloseTo(end + MASTER_LIMITER_LOOKAHEAD_SECONDS);
  const patch = { rootPitch: 60, envelope: { attack: 3, decay: 0.1, release: 4 } };
  const bend = { pitchBendCurve: [{ cents: -5000 }] };
  expect(samplerLifetime(patch, 60, 1, 0.1, bend, options)).toBeCloseTo(0.1 * 2 ** (5000 / 1200) + 0.02);
  expect(samplerLifetime({ ...patch, loop: true }, 60, 1, 0.1, bend, options)).toBeCloseTo(20.12);
});
