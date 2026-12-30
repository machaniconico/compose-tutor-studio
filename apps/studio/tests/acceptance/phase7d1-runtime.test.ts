import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { createEmptyProject, createTrackSampler, type Project } from '@cts/project-model';
import { samplerFixture } from '../../e2e/samplerFixture';
import { setAudioAssetBytesResolver } from '../../src/audio/audioAssetResolver';
import { getAudioEngine } from '../../src/audio/engine';
import { buildScheduleEvents, type NoteScheduleEvent } from '../../src/audio/events';
import { beatDurationSeconds, createProjectMusicalTime, mappedBeatDurationSeconds } from '../../src/audio/musicalTime';
import { noteVoice } from '../../src/audio/notePerformance';
import { hasScheduleContentChanged, initAudioBridge } from '../../src/audio/playback';
import { SynthVoiceManager } from '../../src/audio/synth';
import { SamplerVoiceManager } from '../../src/audio/sampler';
import { computeTrackFreezeKey } from '../../src/audio/trackFreeze';
import { renderFrozenTrackPcm, renderProjectToWav, renderSelectedTrackToWav } from '../../src/audio/wav';
import { useStore } from '../../src/state/store';
import { installRecordingContext, liveContext, wavBytes } from './phase6h-context';

const pcm = Uint8Array.from(samplerFixture());
const state = useStore.getState;
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function fixture(sample = false) {
  const p = createEmptyProject({ bpm: 120, lengthBars: 1 });
  p.id = state().project.id;
  p.tempoMap = [{ id: 'tempo', beat: 0, bpm: 120, curve: 'linear' }, { id: 'end', beat: 2, bpm: 80 }];
  const t = p.tracks[1]!;
  const c = t.clips[0]!;
  const n = { pitch: 60, durationBeats: 1, velocity: 80, startBeat: 0 };
  c.notes = [
    { ...n, id: 'first', articulationId: 'a', expression: { pitchBendCents: 4800, timbre: 0, pressure: 0 } },
    { ...n, id: 'other' },
  ];
  c.controlPoints = [
    { id: 'bend', beat: 0, control: 'pitchBend', value: 1 },
    { id: 'down', beat: 0.125, control: 'pitchBend', value: -1 },
    { id: 'mod', beat: 0, control: 'modulation', value: 0.4 },
    { id: 'exp', beat: 0, control: 'expression', value: 0.8 },
  ];
  p.expressionMaps = [{ id: 'map', trackId: t.id, name: 'Map', articulations: [
    { id: 'a', name: 'Accent', shortName: 'A', velocityOffset: 126, gateRatio: 0.125, attackScale: 0.125, releaseScale: 4 },
    { id: 'b', name: 'Unused', shortName: 'U' },
  ] }];
  if (sample) {
    const asset = { id: 'pcm', availability: 'ready' as const, originalName: 'tone.wav', mediaType: 'audio/wav' as const,
      frameCount: 48000, sampleRate: 48000, channelCount: 2, byteLength: pcm.length,
      checksumSha256: createHash('sha256').update(pcm).digest('hex') };
    p.audioAssets.push(asset);
    t.sampler = createTrackSampler(asset);
    t.sampler.loop.enabled = true;
  }
  return p;
}

it('A1 combines CC and per-note pitch once and maps the gate and ramps through the tempo change', () => {
  const p = fixture();
  const { index, tempo } = createProjectMusicalTime(p);
  const voices = buildScheduleEvents(p).map(({ payload }) => {
    const event = payload as NoteScheduleEvent;
    const live = noteVoice(event, beats => mappedBeatDurationSeconds(tempo, 0, beats));
    expect(live).toEqual(noteVoice(event, beats => beatDurationSeconds(index, 0, beats)));
    return live;
  });
  expect(voices[0]).toEqual({ durationSeconds: tempo.beatToSeconds(0.125), velocity: 127,
    options: { attackScale: 0.125, releaseScale: 4, midiExpression: {
      pitchBendCents: 5000, pressure: 0, timbre: 0, modulation: 0.4, expression: 0.8,
      pitchBendCurve: [{ offsetSeconds: tempo.beatToSeconds(0.125), cents: 4600 }],
    } } });
  expect(voices[1]!.options?.midiExpression).toEqual({ pitchBendCents: 200, modulation: 0.4, expression: 0.8,
    pitchBendCurve: [{ offsetSeconds: tempo.beatToSeconds(0.125), cents: -200 }] });
  p.tracks[1]!.clips[0]!.notes![0]!.expression!.pitchBendCents = -4800;
  const event = buildScheduleEvents(p)[0]!.payload as NoteScheduleEvent;
  expect(noteVoice(event, Number).options?.midiExpression?.pitchBendCurve![0]!.cents).toBe(-5000);
});

// Normalize graph-local node IDs and the clock only. Keep every voice parameter value and operation in order.
function writes(log: string[], origin: number) {
  const ids = new Map<string, number>();
  return log.flatMap(line => {
    const match = /^(.+)\.(setValueAtTime|linearRampToValueAtTime|exponentialRampToValueAtTime|start|stop)\((.*)\)$/.exec(line);
    if (!match) return [];
    const path = match[1]!.replace(/#\d+/g, id => {
      if (!ids.has(id)) ids.set(id, ids.size);
      return '#' + ids.get(id);
    });
    const args: number[] = JSON.parse(match[3]!);
    const time = ['start', 'stop'].includes(match[2]!) ? 0 : 1;
    args[time] = Math.round((args[time]! - origin) * 48000);
    return [[path, match[2], args]];
  });
}

it.each([false, true])('A2 matches all live, full, selected, range and Freeze voice writes for sampler=%s', async sample => {
  const initial = state();
  const project = fixture(sample);
  const id = project.tracks[1]!.id;
  const log: string[] = [];
  const context = liveContext(log);
  Object.assign(context, { currentTime: 3 });
  vi.spyOn(getAudioEngine(), 'now').mockImplementation(() => context.currentTime);
  const restore = setAudioAssetBytesResolver({ resolve: async () => pcm });
  const calls: unknown[] = [];
  const prototype = sample ? SamplerVoiceManager.prototype : SynthVoiceManager.prototype;
  const original = prototype.noteOn;
  let origin: number | undefined;
  vi.spyOn(prototype, 'noteOn').mockImplementation(function (this: typeof prototype, ...args) {
    const start = log.length;
    const result = Reflect.apply(original, this, args);
    origin ??= args[1];
    calls.push([args[0], args[2], args[3], args[4], writes(log.slice(start), origin)]);
    return result;
  });
  const dispose = initAudioBridge();
  useStore.setState({ project });
  try {
    state().play();
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    const live = calls.splice(0);
    expect(JSON.stringify(live)).toContain('detune');
    expect(JSON.stringify(live)).toContain('frequency');
    expect(JSON.stringify(live)).toContain('gain');
    state().stop();
    for (const render of [
      () => wavBytes(renderProjectToWav(project)),
      () => wavBytes(renderSelectedTrackToWav(project, id)),
      () => wavBytes(renderProjectToWav(project, { range: { startBeat: 0.25, endBeat: 3, startTick: 120, endTick: 1440 } })),
      async () => (await renderFrozenTrackPcm(project, id)).release(),
    ]) {
      origin = 0;
      installRecordingContext(log);
      await render();
      expect(calls.splice(0)).toEqual(live);
    }
  } finally {
    state().stop();
    dispose();
    restore();
    useStore.setState(initial);
  }
}, 20000);

it('A3 refreshes scheduled voices only and ignores unused or descriptive map edits', async () => {
  const initial = state();
  const project = fixture();
  const t = project.tracks[1]!;
  t.clips[0]!.notes![1]!.startBeat = 0.15;
  t.clips[0]!.notes![1]!.articulationId = 'a';
  const metadata = structuredClone(project);
  Object.assign(metadata.expressionMaps[0]!.articulations[0]!, { name: 'New', shortName: 'N', keyswitchPitch: 4, ccNumber: 1, ccValue: 3 });
  metadata.expressionMaps[0]!.articulations[1]!.velocityOffset = 20;
  expect(hasScheduleContentChanged(project, metadata)).toBe(false);
  const other = structuredClone(project);
  other.expressionMaps.push({ id: 'other-map', trackId: project.tracks[0]!.id, name: 'Other', articulations: [] });
  expect(computeTrackFreezeKey(other, t.id)).toBe(computeTrackFreezeKey(project, t.id));
  const context = liveContext([]);
  vi.spyOn(getAudioEngine(), 'now').mockImplementation(() => context.currentTime);
  const notes = vi.spyOn(SynthVoiceManager.prototype, 'noteOn');
  const release = vi.spyOn(SynthVoiceManager.prototype, 'releaseVoice');
  const dispose = initAudioBridge();
  useStore.setState({ project });
  try {
    state().play();
    await vi.waitFor(() => expect(notes).toHaveBeenCalledTimes(2));
    const request = state().transport.playbackRequestId;
    Object.assign(context, { currentTime: notes.mock.calls[0]![1] + 0.01 });
    const apply = (change: (p: Project) => void) => {
      const next = structuredClone(state().project);
      change(next);
      expect(state().applyProjectChange(() => next)).toBe(true);
    };
    apply(p => { p.expressionMaps[0]!.articulations[0]!.velocityOffset = 10; });
    await vi.waitFor(() => expect(notes).toHaveBeenCalledTimes(3));
    expect(notes.mock.calls[2]![3]).toBe(90);
    apply(p => { p.tracks[1]!.clips[0]!.notes![1]!.expression = { pressure: 0 }; });
    await vi.waitFor(() => expect(notes).toHaveBeenCalledTimes(4));
    expect(notes.mock.calls[3]![4]?.midiExpression?.pressure).toBe(0);
    expect(release.mock.calls.map(c => c[0])).toEqual([notes.mock.results[1]!.value, notes.mock.results[2]!.value]);
    expect(state().transport.playbackRequestId).toBe(request);
  } finally {
    state().stop();
    dispose();
    useStore.setState(initial);
  }
});

it('A2 preserves exact WAV gate and bend seconds at a 100 second live anchor', async () => {
  const initial = state();
  const project = fixture();
  const clip = project.tracks[1]!.clips[0]!;
  clip.notes = [{ ...clip.notes![0]!, startBeat: 0.125 }];
  clip.controlPoints = clip.controlPoints!.map(pt => pt.id === 'down' ? { ...pt, beat: 0.25 } : pt);
  const log: string[] = [];
  const context = liveContext(log);
  Object.assign(context, { currentTime: 100 });
  vi.spyOn(getAudioEngine(), 'now').mockReturnValue(100);
  const notes = vi.spyOn(SynthVoiceManager.prototype, 'noteOn');
  const dispose = initAudioBridge();
  useStore.setState({ project });
  try {
    state().play();
    await vi.waitFor(() => expect(notes).toHaveBeenCalledTimes(1));
    state().stop();
    installRecordingContext(log);
    await wavBytes(renderProjectToWav(project));
    expect(notes).toHaveBeenCalledTimes(2);
    const [live, wav] = notes.mock.calls;
    const seconds = beatDurationSeconds(createProjectMusicalTime(project).index, 0.125, 0.125);
    expect(wav![2]).toBe(seconds);
    expect(wav![4]?.midiExpression?.pitchBendCurve?.[0]?.offsetSeconds).toBe(seconds);
    expect.soft(live![2]).toBe(wav![2]);
    expect(live![4]?.midiExpression?.pitchBendCurve?.[0]?.offsetSeconds)
      .toBe(wav![4]?.midiExpression?.pitchBendCurve?.[0]?.offsetSeconds);
  } finally {
    state().stop();
    dispose();
    useStore.setState(initial);
  }
});
