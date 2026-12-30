import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import {
  beatTick,
  MIN_EVENT_DURATION_BEATS,
  planLiveLoopCommit,
  PPQ,
  resolveDrumOccurrence,
  type LiveLoopCell,
  type Project,
} from '@cts/project-model';
import {
  AUDIO,
  DRUM,
  INST,
  baseV15,
  note,
  sampler,
  track,
} from '../../../packages/project-model/tests/acceptance/r3-3-fixtures';
import { samplerFixture } from '../e2e/samplerFixture';
import { setAudioAssetBytesResolver } from '../src/audio/audioAssetResolver';
import type { AudioClipPlaybackBufferLease } from '../src/audio/audioClipBuffers';
import { planAudioClipPlaybackWindow, type AudioClipPlaybackPlan } from '../src/audio/audioClipPlanner';
import { DrumVoiceManager } from '../src/audio/drums';
import { getAudioEngine } from '../src/audio/engine';
import { buildScheduleEvents, type NoteScheduleEvent, type SchedulePayload } from '../src/audio/events';
import { createLiveLoopRuntime, startLiveLoopRuntime, type LiveLoopPosition, type LiveLoopTransition } from '../src/audio/liveLoopRuntime';
import { createProjectMusicalTime } from '../src/audio/musicalTime';
import { initAudioBridge, startRuntimeAudition } from '../src/audio/playback';
import type { DueEvent } from '../src/audio/scheduler';
import { SynthVoiceManager } from '../src/audio/synth';
import { planAudioTail } from '../src/audio/tail';
import { DRUM_VOICE_TIMING, HAT_CHOKE_FADE_SECONDS } from '../src/audio/voiceTiming';
import { buildWavAudioClipPlans, buildWavScheduleEvents } from '../src/audio/wav';
import { createLiveLoopSession } from '../src/state/liveLoopSession';
import { useStore } from '../src/state/store';
import { liveContext } from './acceptance/phase6h-context';

function fixture(): Project {
  const common = { sceneId: 's', lengthBeats: 1, loop: true };
  return {
    ...baseV15(),
    schemaVersion: 16,
    midiTakeFolders: [],
    expressionMaps: [],
    hiHatChoke: false,
    liveLoopGrid: {
      defaultLaunchQuantize: 'bar',
      scenes: [
        { id: 's', name: 'A', launchQuantize: 'none' },
        { id: 'b', name: 'B', launchQuantize: 'beat' },
      ],
      cells: [
        { ...common, trackId: INST, id: 'key', notes: [note('n')] },
        {
          ...common,
          trackId: DRUM,
          id: 'kit',
          launchQuantize: 'beat',
          loop: false,
          drumEvents: [{ id: 'd', beat: 0, lane: 'kick', velocity: 80 }],
        },
        {
          ...common,
          trackId: AUDIO,
          id: 'audio',
          audioAssetId: 'asset-1',
          sourceStartFrame: 480,
          sourceFrameCount: 24000,
          fadeInFrames: 480,
          fadeOutFrames: 960,
          gainDb: -6,
        },
        { ...common, trackId: INST, sceneId: 'b', id: 'other', notes: [{ ...note('m'), pitch: 61 }] },
      ],
    },
  };
}
function buffer() {
  return { release: vi.fn() } as unknown as AudioClipPlaybackBufferLease;
}
function harness(p = fixture(), acquire = vi.fn(async (_p: Project, _signal: AbortSignal) => buffer())) {
  const events: DueEvent[] = [],
    plans: AudioClipPlaybackPlan[] = [],
    transitions: LiveLoopTransition[] = [];
  const states: LiveLoopPosition[] = [];
  let now = 10,
    frontier = 0.2;
  const groups: Array<{
    id: string;
    voiceEndTime: number;
    cut: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
  }> = [];
  const runtime = createLiveLoopRuntime(p, 'v', {
    transition: (e) => transitions.push(e),
    position: (s) => states.push(s),
  });
  runtime.attach({
    anchorTime: 10,
    anchorBeat: 0,
    tempo: createProjectMusicalTime(p).tempo,
    now: () => now,
    frontier: () => frontier,
    acquire,
    group(t) {
      const group = {
        id: t.id,
        voiceEndTime: -Infinity,
        cut: vi.fn(),
        dispose: vi.fn(),
        fire(d: DueEvent[], a: AudioClipPlaybackPlan[]) {
          events.push(...d);
          plans.push(...a);
        },
      };
      groups.push(group);
      return group;
    },
  });
  return {
    runtime,
    events,
    plans,
    groups,
    states,
    transitions,
    acquire,
    window(end: number, start = frontier) {
      runtime.schedule(start, end);
      frontier = end;
    },
    reach(beat: number) {
      now = 10 + beat / 2;
      runtime.position(beat);
    },
  };
}
it('A1 schedules a mixed batch on one frontier, publishes at the clock and cuts instrument and audio voices', async () => {
  const h = harness();
  expect(await h.runtime.launchScene('s')).toBe(true);
  h.window(0.4);
  h.reach(0.15);
  expect(h.states.at(-1)!.playing).toHaveLength(0);
  expect(h.states.at(-1)!.queued.map((e) => e.beat)).toEqual([0.2, 0.2, 1]);
  expect(h.events[0]).toMatchObject({ beat: 0.2, time: 10.1, payload: { kind: 'note', pitch: 60 } });
  expect(h.plans[0]).toMatchObject({ assetId: 'asset-1', sourceOffsetSeconds: 0.01, loopStartSeconds: null });
  expect(h.plans[0]!.startBeat).toBeCloseTo(0.2);
  expect(h.plans[0]!.gainPoints).toHaveLength(4);
  h.groups.find((group) => group.id === AUDIO)!.voiceEndTime = 10.6;
  expect(h.runtime.tailSources()).toEqual([{ trackId: AUDIO, endSeconds: expect.closeTo(0.6) }]);
  h.reach(0.2);
  expect(h.transitions.map((x) => x.cellId)).toEqual(['key', 'audio']);
  await h.runtime.launchCell('other');
  h.runtime.stopTrack(AUDIO, 'beat');
  h.window(0.9);
  h.window(1.1);
  expect(h.events.slice(1).map((e) => e.time)).toEqual([10.5, 10.5]);
  expect(h.events.find((e) => e.beat === 1 && (e.payload as { pitch: number }).pitch === 61)).toBeDefined();
  expect(h.groups[0]!.cut).toHaveBeenCalledWith(10.5);
  expect(h.groups[1]!.cut).toHaveBeenCalledWith(10.5);
  expect(h.runtime.tailSources()).toEqual([{ trackId: AUDIO, endSeconds: 0.5 }]);
  expect(h.transitions).toHaveLength(2);
  h.reach(1);
  expect(
    h.states
      .at(-1)!
      .playing.map((e) => e.cellId)
      .sort(),
  ).toEqual(['kit', 'other']);
  h.window(1.5);
  h.window(2.1);
  const kit = h.groups.find((g) => g.id === DRUM)!;
  expect(kit.cut).not.toHaveBeenCalled();
  h.reach(2);
  expect(h.states.at(-1)!.playing.map((e) => e.cellId)).toEqual(['other']);
  expect(kit.dispose).not.toHaveBeenCalled();
  expect(h.events.filter(({ payload }) => (payload as SchedulePayload).kind === 'drum').map(({ beat }) => beat))
    .toEqual([1]);
  h.runtime.dispose();
  for (const g of h.groups) expect(g.dispose).toHaveBeenCalledTimes(1);
});

it.each(['after release', 'on teardown'] as const)('lets a one-shot instrument release naturally and cleans up %s', async (cleanup) => {
  const p = fixture();
  p.swing = 0;
  track(p, INST).sampler = sampler('asset-1');
  Object.assign(p.liveLoopGrid.cells[0]!, {
    launchQuantize: 'beat', loop: false, lengthBeats: 2, notes: [{ ...note('n'), durationBeats: 2 }],
  });
  const lease = buffer();
  const h = harness(p, vi.fn(async () => lease));
  expect(await h.runtime.launchCell('key')).toBe(true);
  h.window(1.1);
  const group = h.groups[0]!;
  group.voiceEndTime = 11.65; // Beat 3 at 11.5, plus 150 ms of release.
  h.window(3.1);
  h.reach(3);
  h.window(4);

  expect(h.events).toMatchObject([{ beat: 1, time: 10.5, payload: { kind: 'note', durationBeats: 2 } }]);
  expect(h.transitions.at(-1)).toEqual({ trackId: INST, cellId: null, beat: 3 });
  expect(h.states.at(-1)!.playing).toEqual([]);
  expect(group.cut).not.toHaveBeenCalled();
  expect(group.dispose).not.toHaveBeenCalled();
  expect(lease.release).not.toHaveBeenCalled();

  if (cleanup === 'after release') {
    h.reach(3.4);
    expect(group.dispose).toHaveBeenCalledTimes(1);
    expect(lease.release).toHaveBeenCalledTimes(1);
  }
  h.runtime.dispose();
  expect(group.dispose).toHaveBeenCalledTimes(1);
  expect(lease.release).toHaveBeenCalledTimes(1);
});

it('cuts a one-shot instrument when an explicit stop is queued at its natural end', async () => {
  const p = fixture();
  p.liveLoopGrid.cells[0]!.loop = false;
  p.liveLoopGrid.cells[0]!.launchQuantize = 'beat';
  const h = harness(p);
  expect(await h.runtime.launchCell('key')).toBe(true);
  h.window(1.1);
  const group = h.groups[0]!;
  group.voiceEndTime = 11.15;
  expect(h.runtime.stopTrack(INST, 'beat')).toBe(true);
  h.window(2);
  expect(group.cut).toHaveBeenCalledExactlyOnceWith(11);
  expect(h.runtime.tailSources()).toEqual([{ trackId: INST, endSeconds: 1 }]);
  h.reach(2);
  expect(group.dispose).toHaveBeenCalledTimes(1);
  expect(h.runtime.tailSources()).toEqual([{ trackId: INST, endSeconds: 1 }]);
  h.runtime.dispose();
});

it('records the natural cell end when the clock jumps past the scheduled window', async () => {
  const initial = useStore.getState();
  const project = { ...fixture(), id: initial.project.id, swing: 0 };
  project.liveLoopGrid.cells[0]!.loop = false;
  useStore.setState({ project });
  let now = 0;
  const transition = vi.fn();
  let runtime!: ReturnType<typeof createLiveLoopRuntime>;
  const session = createLiveLoopSession((handlers = {}) => {
    runtime = createLiveLoopRuntime(project, initial.saveState.activationId, {
      ...handlers,
      transition(event) {
        transition(event);
        handlers.transition?.(event);
      },
    });
    runtime.attach({
      anchorBeat: 0, anchorTime: 0, tempo: createProjectMusicalTime(project).tempo,
      now: () => now, frontier: () => 14, acquire: async () => buffer(),
      group: () => ({ voiceEndTime: 7.6, fire() {}, cut() {}, dispose() {} }),
    });
    return {
      ...runtime,
      stop: () => { runtime.dispose(); runtime.stopped(); },
    };
  });
  try {
    session.arm();
    await session.launch('cell', 'key');
    runtime.schedule(14, 14.9);
    now = 7.45;
    runtime.position(14.9);
    expect(transition.mock.calls.map(([event]) => event)).toMatchObject([
      { trackId: INST, cellId: 'key', beat: 14 },
    ]);

    now = 8;
    runtime.seal();
    runtime.position(16);
    runtime.dispose();
    runtime.stopped();

    expect(transition.mock.calls.slice(1)).toEqual([[{ trackId: INST, cellId: null, beat: 15 }]]);
    const take = session.getSnapshot().take!;
    expect(take?.spans).toEqual([{ trackId: INST, cellId: 'key', startBeat: 14, endBeat: 15 }]);
    expect(planLiveLoopCommit(project, initial.saveState.activationId, take)).toMatchObject({ ok: true });
  } finally {
    session.dispose();
    useStore.setState(initial);
  }
});

it('matches the Arrangement delay tail after the one-shot Bass group is disposed', async () => {
  const p = fixture();
  const bass = track(p, INST);
  bass.instrument = { type: 'synth', preset: 'bass' };
  bass.clips = [];
  bass.effects = [{ id: 'bass-delay', type: 'delay', enabled: true, params: { delayTime: 1, feedback: 0, mix: 1 } }];
  Object.assign(p.liveLoopGrid.cells[0]!, { loop: false, notes: [note('bass-note')] });
  expect(p).toMatchObject({ bpm: 120, lengthBeats: 16 });

  const h = harness(p);
  h.window(14);
  expect(await h.runtime.launchCell('key')).toBe(true);
  h.window(15);
  expect(h.events).toMatchObject([{ beat: 14, time: 17, payload: { kind: 'note', durationBeats: 1 } }]);
  const group = h.groups[0]!;
  group.voiceEndTime = 17.67; // Beat 15 plus the Bass release and oscillator stop padding.
  h.reach(15.5);
  expect(group.dispose).toHaveBeenCalledTimes(1);
  expect(group.cut).not.toHaveBeenCalled();

  const arrangement = commit(p, 'key', INST, 15, 14);
  if (!arrangement.ok) throw new Error(JSON.stringify(arrangement.error));
  const arrangementTail = planAudioTail(arrangement.project, buildScheduleEvents(arrangement.project));
  expect(arrangementTail.tailSeconds).toBeCloseTo(0.432, 6);

  h.reach(16);
  const sources = h.runtime.tailSources();
  expect(sources).toEqual([{ trackId: INST, endSeconds: expect.closeTo(7.67, 6) }]);
  const liveTail = planAudioTail(h.runtime.timeline, [], 0, p.lengthBeats, undefined, sources);
  expect(liveTail.tailSeconds).toBeCloseTo(arrangementTail.tailSeconds, 6);
  h.runtime.dispose();
  expect(h.runtime.tailSources()).toEqual([]);
});

it('keeps the live Bass launch group connected for its scheduled synth release', async () => {
  const initial = useStore.getState();
  const p = fixture();
  p.swing = 0;
  track(p, INST).instrument = { preset: 'bass' };
  Object.assign(p.liveLoopGrid.cells[0]!, {
    launchQuantize: 'beat', loop: false, lengthBeats: 2, notes: [{ ...note('n'), durationBeats: 2 }],
  });

  vi.useFakeTimers();
  const log: string[] = [];
  const context = liveContext(log);
  vi.spyOn(getAudioEngine(), 'now').mockImplementation(() => context.currentTime);
  const noteOn = vi.spyOn(SynthVoiceManager.prototype, 'noteOn');
  const disposeSynth = vi.spyOn(SynthVoiceManager.prototype, 'dispose');
  const disposeBridge = initAudioBridge();
  useStore.setState({ project: { ...p, id: initial.project.id } });
  async function tick(time: number) {
    Object.assign(context, { currentTime: time });
    await vi.advanceTimersByTimeAsync(50);
  }
  try {
    const grid = startLiveLoopRuntime()!;
    expect(await grid.launchCell('key')).toBe(true);
    await tick(0.45);
    await tick(1.4);
    await tick(1.5);
    expect(noteOn.mock.calls.map(([, time, duration]) => [time, duration])).toEqual([[0.5, 1]]);
    const voiceManager = noteOn.mock.contexts[0];
    const stopAt = noteOn.mock.results[0]?.value?.stopAt;
    expect(stopAt).toBeGreaterThanOrEqual(1.65);
    expect(log).not.toContainEqual(expect.stringMatching(/\.gain\.setValueAtTime\(\[0,1\.5\]\)/));
    expect(disposeSynth.mock.contexts).not.toContain(voiceManager);

    await tick(stopAt! + 0.01);
    expect(disposeSynth.mock.contexts).toContain(voiceManager);
    grid.stop();
    expect(disposeSynth.mock.contexts.filter(manager => manager === voiceManager)).toHaveLength(1);
  } finally {
    disposeBridge();
    useStore.setState(initial);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it.each(['natural completion', 'explicit stop'] as const)('drains a Bass cell at song end until %s', async (completion) => {
  const initial = useStore.getState();
  const p = fixture();
  p.swing = 0;
  track(p, INST).instrument = { preset: 'bass' };
  Object.assign(p.liveLoopGrid.cells[0]!, {
    launchQuantize: 'beat', loop: false, lengthBeats: 2, notes: [{ ...note('n'), durationBeats: 2 }],
  });
  expect(p).toMatchObject({ bpm: 120, lengthBeats: 16 });

  vi.useFakeTimers({ now: 0 });
  const context = liveContext([]);
  Object.defineProperty(context, 'currentTime', { get: () => Date.now() / 1_000 });
  vi.spyOn(getAudioEngine(), 'now').mockImplementation(() => context.currentTime);
  const noteOn = vi.spyOn(SynthVoiceManager.prototype, 'noteOn');
  const disposeSynth = vi.spyOn(SynthVoiceManager.prototype, 'dispose');
  const disposeBridge = initAudioBridge();
  const stopped = vi.fn();
  const position = vi.fn();
  useStore.setState({
    project: { ...p, id: initial.project.id },
    transport: { ...initial.transport, positionBeat: 13 },
  });
  try {
    const grid = startLiveLoopRuntime({ stopped, position })!;
    expect(await grid.launchCell('key')).toBe(true);
    await vi.advanceTimersByTimeAsync(1_500);

    expect(noteOn.mock.calls.map(([, time, duration]) => [time, duration])).toEqual([[0.5, 1]]);
    const voiceManager = noteOn.mock.contexts[0];
    const stopAt = noteOn.mock.results[0]!.value!.stopAt;
    expect(stopAt).toBeGreaterThanOrEqual(1.65);
    expect(position).toHaveBeenLastCalledWith({ beat: 16, playing: [], queued: [] });
    expect(disposeSynth.mock.contexts).not.toContain(voiceManager);
    expect(stopped).not.toHaveBeenCalled();
    expect(await grid.launchCell('key')).toBe(false);
    expect(await grid.launchScene('s')).toBe(false);
    expect(grid.stopTrack(INST)).toBe(false);

    if (completion === 'explicit stop') {
      grid.stop();
    } else {
      await vi.advanceTimersByTimeAsync(Math.floor(stopAt * 1_000) - Date.now() - 1);
      expect(disposeSynth.mock.contexts).not.toContain(voiceManager);
      expect(stopped).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(disposeSynth.mock.contexts.filter(manager => manager === voiceManager)).toHaveLength(1);
    expect(stopped).toHaveBeenCalledExactlyOnceWith(16, false, undefined);
    await vi.advanceTimersByTimeAsync(250);
    expect(disposeSynth.mock.contexts.filter(manager => manager === voiceManager)).toHaveLength(1);
    expect(stopped).toHaveBeenCalledTimes(1);
  } finally {
    disposeBridge();
    useStore.setState(initial);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it.each(['natural completion', 'explicit stop'] as const)('drains audio-cell Delay at song end until %s', async (completion) => {
  const initial = useStore.getState();
  const project = { ...fixture(), id: initial.project.id, swing: 0 };
  const pcm = Uint8Array.from(samplerFixture());
  Object.assign(project.audioAssets[0]!, {
    channelCount: 2, frameCount: 48_000, byteLength: pcm.length,
    checksumSha256: createHash('sha256').update(pcm).digest('hex'),
  });
  Object.assign(project.liveLoopGrid.cells.find((cell) => cell.id === 'audio')!, {
    launchQuantize: 'beat', loop: false, lengthBeats: 2,
    sourceStartFrame: 0, sourceFrameCount: 48_000,
  });
  track(project, AUDIO).effects = [{
    id: 'echo', type: 'delay', enabled: true, params: { delayTime: 1, feedback: 0, mix: 1 },
  }];

  vi.useFakeTimers({ now: 0 });
  const log: string[] = [];
  const context = liveContext(log);
  Object.defineProperty(context, 'currentTime', { get: () => Date.now() / 1_000 });
  vi.spyOn(getAudioEngine(), 'now').mockImplementation(() => context.currentTime);
  const restoreResolver = setAudioAssetBytesResolver({ resolve: async () => pcm });
  const disposeBridge = initAudioBridge();
  const stopped = vi.fn();
  useStore.setState({
    project,
    transport: { ...initial.transport, positionBeat: 13 },
  });
  const runtime = createLiveLoopRuntime(project, initial.saveState.activationId, { stopped });
  try {
    const stop = startRuntimeAudition(runtime.timeline, runtime.position, runtime.stopped, runtime)!;
    expect(await runtime.launchCell('audio')).toBe(true);
    await vi.advanceTimersByTimeAsync(1_200);
    expect(log).toContainEqual(expect.stringMatching(/^BufferSource#\d+\.start\(\[0\.5,0,1\]\)$/));
    expect(runtime.tailSources()).toEqual([{ trackId: AUDIO, endSeconds: 1.5 }]);

    const delayNode = log.find((line) => /^Delay#\d+=new/.test(line))!.split('=')[0];
    const delayDisconnections = () => log.filter((line) => line === `${delayNode}.disconnect([])`);
    // The 750 ms echo from the 1.5 s clip end is still draining at 2.2 s.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(stopped).not.toHaveBeenCalled();
    expect(runtime.tailSources()).toEqual([{ trackId: AUDIO, endSeconds: 1.5 }]);
    expect(delayDisconnections()).toHaveLength(0);

    if (completion === 'explicit stop') stop();
    else await vi.advanceTimersByTimeAsync(100);
    expect(delayDisconnections()).toHaveLength(1);
    expect(stopped).toHaveBeenCalledExactlyOnceWith(16, false, undefined);
    await vi.advanceTimersByTimeAsync(500);
    expect(delayDisconnections()).toHaveLength(1);
    expect(stopped).toHaveBeenCalledTimes(1);
  } finally {
    disposeBridge();
    restoreResolver();
    useStore.setState(initial);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it('drains a drum one-shot that outlasts the song', async () => {
  const initial = useStore.getState();
  const p = fixture();
  p.swing = 0;
  Object.assign(p.liveLoopGrid.cells.find(cell => cell.id === 'kit')!, {
    lengthBeats: 2,
    drumEvents: [{ id: 'late-kick', beat: 1.875, lane: 'kick', velocity: 80 }],
  });

  vi.useFakeTimers({ now: 0 });
  const context = liveContext([]);
  Object.defineProperty(context, 'currentTime', { get: () => Date.now() / 1_000 });
  vi.spyOn(getAudioEngine(), 'now').mockImplementation(() => context.currentTime);
  const trigger = vi.spyOn(DrumVoiceManager.prototype, 'trigger');
  const disposeDrums = vi.spyOn(DrumVoiceManager.prototype, 'dispose');
  const disposeBridge = initAudioBridge();
  const stopped = vi.fn();
  useStore.setState({
    project: { ...p, id: initial.project.id },
    transport: { ...initial.transport, positionBeat: 13 },
  });
  try {
    const grid = startLiveLoopRuntime({ stopped })!;
    expect(await grid.launchCell('kit')).toBe(true);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(trigger.mock.calls.map(([lane, time]) => [lane, time])).toEqual([['kick', 1.4375]]);
    const endTime = 1.4375 + DRUM_VOICE_TIMING.kick.bodySourceStopSeconds;
    await vi.advanceTimersByTimeAsync(Math.floor(endTime * 1_000) - Date.now());
    expect(disposeDrums).not.toHaveBeenCalled();
    expect(stopped).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(disposeDrums).toHaveBeenCalledTimes(1);
    expect(stopped).toHaveBeenCalledExactlyOnceWith(16, false, undefined);
  } finally {
    disposeBridge();
    useStore.setState(initial);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it.each(['within one cell', 'across cells'])('matches the Arrangement tail when a closed hat chokes an open hat %s', async (placement) => {
  const initial = useStore.getState();
  const project = { ...fixture(), id: initial.project.id, swing: 0, hiHatChoke: true };
  expect(project).toMatchObject({ bpm: 120, lengthBeats: 16 });
  track(project, DRUM).clips = [];
  const kit = project.liveLoopGrid.cells.find((cell) => cell.id === 'kit')!;
  if (!('drumEvents' in kit)) throw new Error('Expected a drum cell');
  const acrossCells = placement === 'across cells';
  const closedHat = { id: 'closed', beat: 1.7, lane: 'closedHat', velocity: 80 } as const;
  kit.lengthBeats = acrossCells ? 1.65 : 2;
  kit.drumEvents = [{ id: 'open', beat: 1.6, lane: 'openHat', velocity: 80 }];
  const boundary = 15.65;
  const spans = [{ trackId: DRUM, cellId: 'kit', startBeat: 14, endBeat: 14 + kit.lengthBeats }];
  if (acrossCells) {
    project.liveLoopGrid.cells.push({
      ...kit, id: 'closed-kit', sceneId: 'b', launchQuantize: 'none',
      lengthBeats: 0.35, drumEvents: [{ ...closedHat, beat: 0.05 }],
    });
    spans.push({ trackId: DRUM, cellId: 'closed-kit', startBeat: boundary, endBeat: 16 });
  } else {
    kit.drumEvents.push(closedHat);
  }

  vi.useFakeTimers();
  const context = liveContext([]);
  vi.spyOn(getAudioEngine(), 'now').mockImplementation(() => context.currentTime);
  const disposeBridge = initAudioBridge();
  useStore.setState({ project });
  const activationId = initial.saveState.activationId;
  const runtime = createLiveLoopRuntime(project, activationId);
  let frontier = 14;
  try {
    const stop = startRuntimeAudition(runtime.timeline, runtime.position, runtime.stopped, {
      ...runtime,
      attach: (host) => runtime.attach({ ...host, frontier: () => frontier }),
      schedule() {}, // Drive the windows explicitly while using the real audio groups.
    })!;
    expect(await runtime.launchCell('kit')).toBe(true);
    runtime.schedule(14, boundary);
    expect(runtime.tailSources()).toEqual([{ trackId: DRUM, endSeconds: expect.closeTo(8.17, 6) }]);
    if (acrossCells) {
      frontier = boundary;
      expect(await runtime.launchCell('closed-kit')).toBe(true);
    }
    runtime.schedule(boundary, 16);

    const result = planLiveLoopCommit(project, activationId, { project, activationId, finalized: true, spans });
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    const arrangementTail = planAudioTail(result.project, buildScheduleEvents(result.project));
    expect(arrangementTail.tailSeconds).toBe(0);

    const sources = runtime.tailSources();
    expect(sources).toEqual([{
      trackId: DRUM, endSeconds: expect.closeTo(15.7 / 2 + DRUM_VOICE_TIMING.closedHat.sourceStopSeconds, 6),
    }]);
    expect(planAudioTail(runtime.timeline, [], 0, 16, undefined, sources).tailSeconds).toBe(arrangementTail.tailSeconds);
    stop();
  } finally {
    disposeBridge();
    useStore.setState(initial);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it('lets a late open hat decay past the cell end and shares choke state with the next cell', async () => {
  const initial = useStore.getState();
  const p = fixture();
  p.swing = 0;
  p.hiHatChoke = true;
  track(p, DRUM).clips = [];
  const kit = p.liveLoopGrid.cells.find((c) => c.id === 'kit')!;
  if (!('drumEvents' in kit)) throw new Error('Expected a drum cell');
  kit.drumEvents = [
    { id: 'open', beat: 0.99, lane: 'openHat', velocity: 80 },
    { id: 'at-rounded-end', beat: 0.9999, lane: 'closedHat', velocity: 80 },
  ];
  p.liveLoopGrid.cells.push({
    ...kit, id: 'closed-kit', sceneId: 'b', launchQuantize: 'none',
    drumEvents: [{ id: 'closed', beat: 0, lane: 'closedHat', velocity: 90 }],
  });

  vi.useFakeTimers();
  const log: string[] = [];
  const context = liveContext(log);
  vi.spyOn(getAudioEngine(), 'now').mockImplementation(() => context.currentTime);
  const trigger = vi.spyOn(DrumVoiceManager.prototype, 'trigger');
  const disposeDrums = vi.spyOn(DrumVoiceManager.prototype, 'dispose');
  const disposeBridge = initAudioBridge();
  const transition = vi.fn();
  useStore.setState({ project: { ...p, id: initial.project.id } });
  async function tick(time: number) {
    Object.assign(context, { currentTime: time });
    await vi.advanceTimersByTimeAsync(50);
  }
  try {
    const grid = startLiveLoopRuntime({ transition })!;
    expect(await grid.launchCell('kit')).toBe(true);
    await tick(0.45); // Schedule the launch at beat 1.
    await tick(0.91); // Schedule the open hat and look ahead past beat 2.
    await tick(1.13); // The cell has ended and the frontier is now beat 2.5.
    expect(transition.mock.calls.map(([event]) => event)).toMatchObject([
      { trackId: DRUM, cellId: 'kit', beat: 1 },
      { trackId: DRUM, cellId: null, beat: 2 },
    ]);
    const openBeat = beatTick(1 + 0.99) / PPQ;
    const openTime = openBeat / 2;
    expect(trigger.mock.calls.map(([lane, time]) => [lane, time])).toEqual([['openHat', openTime]]);
    const openSource = log.find((line) => /^BufferSource#\d+\.start\(/.test(line))?.split('.')[0];
    expect(openSource).toBeDefined();
    const naturalStop = openTime + DRUM_VOICE_TIMING.openHat.sourceStopSeconds;
    expect(log.filter((line) => line.startsWith(`${openSource}.stop(`)))
      .toEqual([`${openSource}.stop([${naturalStop}])`]);
    expect(log).not.toContainEqual(expect.stringMatching(/\.gain\.setValueAtTime\(\[0,1\]\)/));
    expect(disposeDrums).not.toHaveBeenCalled();

    expect(await grid.launchCell('closed-kit')).toBe(true);
    await tick(1.15);
    expect(trigger.mock.calls.map(([lane, time]) => [lane, time])).toEqual([
      ['openHat', openTime], ['closedHat', 1.25],
    ]);
    expect(trigger.mock.contexts[1]).toBe(trigger.mock.contexts[0]);
    expect(log).toContain(`${openSource}.stop([${1.25 + HAT_CHOKE_FADE_SECONDS}])`);

    const spans = [
      { cellId: 'kit', trackId: DRUM, startBeat: 1, endBeat: 2 },
      { cellId: 'closed-kit', trackId: DRUM, startBeat: 2.5, endBeat: 3.5 },
    ];
    for (const recorded of [spans.slice(0, 1), spans]) {
      const result = planLiveLoopCommit(p, 'v', { project: p, activationId: 'v', finalized: true, spans: recorded });
      if (!result.ok) throw new Error(JSON.stringify(result.error));
      for (const build of [buildScheduleEvents, buildWavScheduleEvents]) {
        const hats = build(result.project).flatMap(({ beat, payload }) => {
          const event = payload as SchedulePayload;
          return event.kind === 'drum' ? [{ beat, lane: event.lane, chokedAtBeat: event.chokedAtBeat }] : [];
        });
        expect(hats).toEqual(recorded.length === 1
          ? [{ beat: openBeat, lane: 'openHat', chokedAtBeat: undefined }]
          : [{ beat: openBeat, lane: 'openHat', chokedAtBeat: 2.5 }, { beat: 2.5, lane: 'closedHat', chokedAtBeat: undefined }]);
      }
    }

    grid.stop();
    expect(disposeDrums).toHaveBeenCalledTimes(1);
    expect(disposeDrums.mock.contexts[0]).toBe(trigger.mock.contexts[0]);
    expect(log).toContain(`${openSource}.disconnect([])`);
  } finally {
    disposeBridge();
    useStore.setState(initial);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it('A1 drops missed intents, handles rapid clicks and seeks to fractional cycles without drift or backlog', async () => {
  const p = fixture();
  Object.assign(p.liveLoopGrid.cells[0]!, { lengthBeats: 0.037, notes: [{ ...note('n'), durationBeats: 0.02 }] });
  const h = harness(p);
  await h.runtime.launchCell('kit');
  h.window(4.2, 4);
  expect(h.events).toEqual([]);
  const a = h.runtime.launchCell('key'),
    b = h.runtime.launchCell('key');
  expect(await Promise.all([a, b])).toEqual([false, true]);
  h.window(4.3);
  h.window(15.5, 15.4);
  expect(h.events.map((e) => e.beat)).toEqual([0, 1, 2, 303, 304, 305].map((i) => 4.2 + i * 0.037));
  h.window(16, 15.9);
  await expect(h.runtime.launchCell('kit')).rejects.toThrow(/終わり/);
  h.reach(16);
  expect(h.states.at(-1)!.playing).toEqual([]);
});
it('A1 rejects dense events before dispatch, including density across windows', async () => {
  const p = fixture();
  Object.assign(p.liveLoopGrid.cells[0]!, {
    lengthBeats: 0.5,
    notes: Array.from({ length: 129 }, (_, i) => ({ ...note('n' + i), durationBeats: 0.25 })),
  });
  const h = harness(p);
  await h.runtime.launchCell('key');
  h.window(0.6);
  expect(() => h.window(0.9)).toThrow();
  expect(h.events).toHaveLength(129);
});
it('A1 bounds audio plans even with tiny cells and never fires a partial batch', async () => {
  const p = fixture();
  const audio = p.liveLoopGrid.cells[2]!;
  audio.lengthBeats = 1 / 960;
  for (let i = 0; i < 18; i++) {
    const id = 't' + i;
    p.tracks.push({ ...track(p, AUDIO), id });
    p.liveLoopGrid.cells.push({ ...audio, id: 'cell' + i, trackId: id });
  }
  const h = harness(p);
  await h.runtime.launchScene('s');
  expect(() => h.window(0.8)).toThrow();
  expect(h.groups).toHaveLength(0);
  h.runtime.dispose();
});
it('A2 delays all tracks until ready, shares sampler/audio leases and releases a late result exactly once', async () => {
  const p = fixture();
  track(p, INST).sampler = sampler('asset-1');
  const lease = buffer();
  let finish!: (value: AudioClipPlaybackBufferLease) => void;
  const h = harness(
    p,
    vi.fn(
      (_p: Project, _signal: AbortSignal) =>
        new Promise<AudioClipPlaybackBufferLease>((resolve) => {
          finish = resolve;
        }),
    ),
  );
  const start = h.runtime.launchScene('s');
  await Promise.resolve();
  h.window(0.45);
  expect(h.groups).toHaveLength(0);
  finish(lease);
  expect(await start).toBe(true);
  expect(h.acquire).toHaveBeenCalledTimes(1);
  h.window(0.7);
  expect(h.events[0]!.beat).toBe(0.45);
  expect(h.plans[0]!.startBeat).toBeCloseTo(0.45);
  h.runtime.stopTrack(AUDIO, 'none');
  h.window(0.9);
  h.reach(0.7);
  expect(lease.release).not.toHaveBeenCalled();
  h.runtime.dispose();
  h.runtime.dispose();
  expect(lease.release).toHaveBeenCalledTimes(1);
  const late = buffer();
  const h2 = harness(p, h.acquire);
  const stale = h2.runtime.launchScene('s');
  await Promise.resolve();
  h2.runtime.stopTrack(AUDIO);
  finish(late);
  expect(await stale).toBe(false);
  expect(late.release).toHaveBeenCalledTimes(1);
  h2.window(0.5);
  expect(h2.groups).toEqual([]);
});
it('A2 releases partial scene acquisitions on failure and permits a silent unresolved replacement', async () => {
  const p = fixture();
  track(p, INST).sampler = sampler('sampler');
  const lease = buffer();
  const h = harness(
    p,
    vi.fn(async (q: Project, _signal: AbortSignal) => {
      if (q.tracks[0]!.id === AUDIO) throw new Error('missing');
      return lease;
    }),
  );
  await expect(h.runtime.launchScene('s')).rejects.toThrow(/音声/);
  h.window(0.4);
  expect(h.groups).toEqual([]);
  expect(lease.release).toHaveBeenCalledTimes(1);
  const missing: LiveLoopCell = { ...p.liveLoopGrid.cells[2]!, id: 'missing', sceneId: 'b' } as LiveLoopCell;
  Object.assign(missing, {
    audioAssetId: 'missing-id',
    sourceFrameCount: 0,
    sourceStartFrame: 0,
    fadeInFrames: 0,
    fadeOutFrames: 0,
  });
  p.liveLoopGrid.cells.push(missing);
  const silent = harness(p);
  await silent.runtime.launchCell('audio');
  silent.window(0.4);
  await silent.runtime.launchCell('missing');
  silent.window(1.1);
  silent.reach(1);
  expect(silent.acquire).toHaveBeenCalledTimes(1);
  expect(silent.plans).toHaveLength(1);
  expect(silent.transitions.at(-1)).toMatchObject({ cellId: 'missing', unresolved: true });
  expect(silent.groups[0]!.cut).toHaveBeenCalledWith(10.5);
});

it('A1 charges the 20,000 raw event ceiling before expanding the next track', async () => {
  const p = fixture();
  p.lengthBeats = 128;
  p.lengthBars = 32;
  const c = p.liveLoopGrid.cells[0]!;
  const notes = Array.from({ length: 10001 }, (_, i) => ({
    ...note('a' + i),
    startBeat: i / 100,
    durationBeats: 0.01,
  }));
  Object.assign(c, { lengthBeats: 120, notes });
  p.liveLoopGrid.cells = [
    c,
    {
      ...c,
      id: 'second',
      trackId: 'track-inst-b',
      notes: notes.map((n) => ({ ...n, id: 'b' + n.id })),
    } as LiveLoopCell,
  ];
  const h = harness(p);
  await h.runtime.launchScene('s');
  expect(() => h.window(0.45)).toThrow(/音が多すぎます/);
  expect(h.groups).toEqual([]);
});

function commit(p: Project, cellId: string, trackId: string, endBeat: number, startBeat = 8) {
  return planLiveLoopCommit(p, 'v', {
    project: p, activationId: 'v', finalized: true,
    spans: [{ cellId, trackId, startBeat, endBeat }],
  });
}

it.each([
  { frontier: 14.000000000000002, boundary: 15 },
  { frontier: 14, boundary: 14 },
])('plays fresh MIDI, drum and audio beat zero once at beat $boundary (frontier $frontier)', async ({ frontier, boundary }) => {
  const p = fixture();
  p.liveLoopGrid.scenes[0]!.launchQuantize = 'beat';
  const h = harness(p);

  h.window(frontier);
  expect(await h.runtime.launchScene('s')).toBe(true);
  h.reach(frontier);
  expect(h.states.at(-1)!.queued.map(({ beat }) => beat)).toEqual([boundary, boundary, boundary]);
  h.window(boundary);
  expect(h.events).toEqual([]);
  expect(h.plans).toEqual([]);

  h.window(boundary + 0.5);
  h.window(boundary + 1);
  const newEvents = [
    { beat: boundary, payload: { kind: 'note', pitch: 60 } },
    { beat: boundary, payload: { kind: 'drum', lane: 'kick' } },
  ];
  const newPlans = [{ startBeat: boundary, assetId: 'asset-1' }];
  expect(h.events).toMatchObject(newEvents);
  expect(h.plans).toMatchObject(newPlans);

  const result = planLiveLoopCommit(p, 'v', {
    project: p,
    activationId: 'v',
    finalized: true,
    spans: p.liveLoopGrid.cells.filter(({ sceneId }) => sceneId === 's').map(({ id, trackId }) => ({
      cellId: id, trackId, startBeat: boundary, endBeat: boundary + 1,
    })),
  });
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  expect(buildScheduleEvents(result.project).filter(({ beat }) => beat === boundary)).toMatchObject(newEvents);
  expect(planAudioClipPlaybackWindow(result.project, { windowStartBeat: boundary, windowEndBeat: boundary + 1 }))
    .toMatchObject(newPlans);
  h.runtime.dispose();
});

it('retriggers a looping kick on the next beat without duplicating the already scheduled kick', async () => {
  const p = fixture();
  p.liveLoopGrid.cells[1]!.loop = true;
  const h = harness(p);
  h.window(13);
  expect(await h.runtime.launchCell('kit')).toBe(true);
  h.window(14.000000000000002);
  expect(h.events.map(({ beat }) => beat)).toEqual([13, 14]);

  expect(await h.runtime.launchCell('kit')).toBe(true);
  h.window(15);
  expect(h.events.map(({ beat }) => beat)).toEqual([13, 14]);
  h.window(15.5);
  expect(h.events.map(({ beat }) => beat)).toEqual([13, 14, 15]);
  h.reach(15);
  expect(h.transitions.map(({ beat }) => beat)).toEqual([13, 15]);

  const result = planLiveLoopCommit(p, 'v', {
    project: p,
    activationId: 'v',
    finalized: true,
    spans: [
      { cellId: 'kit', trackId: DRUM, startBeat: 13, endBeat: 15 },
      { cellId: 'kit', trackId: DRUM, startBeat: 15, endBeat: 15.5 },
    ],
  });
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  expect(buildScheduleEvents(result.project).filter(({ beat }) => beat >= 13 && beat < 15.5))
    .toMatchObject(h.events.map(({ beat }) => ({ beat, payload: { kind: 'drum', lane: 'kick' } })));
  h.runtime.dispose();
});

it('stops a looping kit at the next beat when the frontier has passed a kick', async () => {
  const p = fixture();
  p.liveLoopGrid.cells[1]!.loop = true;
  const h = harness(p);
  h.window(13);
  expect(await h.runtime.launchCell('kit')).toBe(true);
  h.window(14.000000000000002);
  expect(h.runtime.stopTrack(DRUM)).toBe(true);
  h.window(15.5);
  h.reach(15);
  expect(h.transitions.at(-1)).toEqual({ trackId: DRUM, cellId: null, beat: 15 });
  expect(h.events.map(({ beat }) => beat)).toEqual([13, 14]);
  h.runtime.dispose();
});

it('rejects a full resolved MIDI cycle when live playback clamps its rounded onset', async () => {
  const p = fixture();
  p.hiHatChoke = true;
  const startBeat = 8.0005;
  const endBeat = startBeat + 1;
  const h = harness(p);
  h.window(startBeat);
  expect(await h.runtime.launchCell('key')).toBe(true);
  h.window(endBeat);
  expect(h.events).toMatchObject([{ beat: startBeat, payload: { kind: 'note', pitch: 60 } }]);
  expect(commit(p, 'key', INST, endBeat, startBeat)).toMatchObject({
    error: { code: 'unrepresentable-performance' },
  });
  h.runtime.dispose();
});

it.each([1, 2])('matches Arrangement playback for %s minimum-length MIDI cycles', async (cycles) => {
  const p = fixture();
  const lengthBeats = MIN_EVENT_DURATION_BEATS;
  Object.assign(p.liveLoopGrid.cells[0]!, { lengthBeats, notes: [{ ...note('short'), durationBeats: lengthBeats }] });
  const endBeat = 8 + cycles * lengthBeats;
  const h = harness(p);
  h.window(8);
  expect(await h.runtime.launchCell('key')).toBe(true);
  h.window(endBeat);
  expect(h.events).toHaveLength(cycles);
  expect(h.events).toMatchObject(Array.from({ length: cycles }, (_, i) => ({
    beat: 8 + i * lengthBeats, payload: { kind: 'note', durationBeats: lengthBeats },
  })));
  const result = commit(p, 'key', INST, endBeat);
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  expect(buildScheduleEvents(result.project).filter(({ beat }) => beat >= 8))
    .toEqual(h.events.map(({ beat, payload }) => ({ beat, payload })));
  h.runtime.dispose();
});

it.each([[0, 1], [1, 0.25]])('matches Arrangement for a minimum MIDI gate at launch %s, offset %s', async (startBeat, offset) => {
  const p = fixture();
  p.swing = 0;
  track(p, INST).clips = [];
  Object.assign(p.liveLoopGrid.cells[0]!, {
    lengthBeats: 2, notes: [{ ...note('held'), startBeat: offset, durationBeats: 1 }],
  });
  const h = harness(p);
  h.window(startBeat, 0);
  h.reach(-1);
  expect(await h.runtime.launchCell('key')).toBe(true);
  const onset = startBeat + offset;
  const endBeat = onset + MIN_EVENT_DURATION_BEATS;
  h.window(endBeat);
  expect(h.events).toMatchObject([{ beat: onset, payload: { kind: 'note', durationBeats: 1 } }]);
  expect(h.runtime.stopTrack(INST, 'none')).toBe(true);
  h.window(1.5);
  const stopTime = 10 + endBeat / 2;
  expect(h.groups[0]!.cut).toHaveBeenCalledWith(stopTime);

  const result = commit(p, 'key', INST, endBeat, startBeat);
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  const [live] = h.events;
  const notes = buildScheduleEvents(result.project).filter(({ payload }) => (payload as SchedulePayload).kind === 'note');
  expect(notes).toEqual([{
    beat: live!.beat,
    payload: { ...(live!.payload as NoteScheduleEvent), durationBeats: MIN_EVENT_DURATION_BEATS },
  }]);
  const [arrangement] = notes;
  expect(10 + (arrangement!.beat + MIN_EVENT_DURATION_BEATS) / 2).toBe(stopTime);
  h.runtime.dispose();
});

it.each([1, 2])('matches Arrangement and WAV gain at a half-second audio cut (cycle %s beats)', async (lengthBeats) => {
  const p = fixture();
  Object.assign(p.liveLoopGrid.cells[2]!, {
    lengthBeats, sourceStartFrame: 0, sourceFrameCount: 48000,
    fadeInFrames: 12000, fadeOutFrames: 24000, gainDb: 0,
  });
  const h = harness(p);
  h.window(8);
  expect(await h.runtime.launchCell('audio')).toBe(true);
  h.window(8.5);
  expect(h.runtime.stopTrack(AUDIO, 'beat')).toBe(true);
  h.window(9.1);
  expect(h.groups[0]!.cut).toHaveBeenCalledWith(14.5);
  const [live] = h.plans;
  const prefix = live!.gainPoints.filter(({ offsetSeconds }) => offsetSeconds <= 0.5);
  expect(prefix).toEqual([
    { offsetSeconds: 0, value: 0 },
    { offsetSeconds: 0.25, value: 1 },
    { offsetSeconds: 0.5, value: 1 },
  ]);

  const result = commit(p, 'audio', AUDIO, 9);
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  const arrangement = planAudioClipPlaybackWindow(result.project, { windowStartBeat: 8, windowEndBeat: 9 });
  const wav = buildWavAudioClipPlans(result.project).filter(({ startBeat }) => startBeat === 8);
  for (const plans of [arrangement, wav]) {
    expect(plans).toMatchObject([{ durationSeconds: 0.5, sourceOffsetSeconds: 0, gainPoints: prefix }]);
  }
  h.runtime.dispose();
});

it('rejects Commit when the live stop falls just after a swung onset on the same tick', async () => {
  const p = fixture();
  p.swing = 50;
  Object.assign(p.liveLoopGrid.cells[0]!, {
    lengthBeats: 2,
    notes: [
      { ...note('first'), durationBeats: 0.125 },
      { ...note('second'), startBeat: 0.25, durationBeats: 0.25, pitch: 64 },
    ],
  });
  const endBeat = 8.3759;
  const h = harness(p);
  h.window(8);
  expect(await h.runtime.launchCell('key')).toBe(true);
  h.window(endBeat);
  expect(h.runtime.stopTrack(INST, 'none')).toBe(true);
  h.window(8.5);
  expect(h.groups[0]!.cut).toHaveBeenCalledWith(10 + endBeat / 2);
  expect(h.events).toMatchObject([
    { beat: 8, payload: { pitch: 60 } },
    { beat: 8.375, payload: { pitch: 64 } },
  ]);
  expect(commit(p, 'key', INST, endBeat)).toMatchObject({ error: { code: 'unrepresentable-performance' } });

  const aligned = commit(p, 'key', INST, 8.5);
  if (!aligned.ok) throw new Error(JSON.stringify(aligned.error));
  const arrangement = buildScheduleEvents(aligned.project).filter(({ beat }) => beat >= 8);
  expect(arrangement).toMatchObject([
    { beat: 8, payload: { pitch: 60, durationBeats: 0.125 } },
    { beat: 8.375, payload: { pitch: 64, durationBeats: 0.125 } },
  ]);
  h.runtime.dispose();
});

it.each([false, true])('replays only the drum draws fired by the live scheduler (choke %s)', async (hiHatChoke) => {
  const p = fixture();
  p.hiHatChoke = hiHatChoke;
  Object.assign(p.liveLoopGrid.cells[1]!, {
    loop: true,
    drumEvents: [{ id: 'e', beat: 0.125, lane: 'kick', velocity: 80, probability: 0.5 }],
  });
  const h = harness(p);
  h.window(8);
  await h.runtime.launchCell('kit');
  h.window(12);
  expect(h.events[0]).toMatchObject({ beat: 8.125, payload: { clipId: 'e', eventId: 'e' } });
  expect(h.events.length).toBeLessThan(4);
  const result = commit(p, 'kit', DRUM, 12);
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  const hits = buildScheduleEvents(result.project)
    .filter((e) => e.beat >= 8)
    .flatMap((e) => resolveDrumOccurrence(e) ?? []);
  expect(hits).toMatchObject(h.events.map(({ beat }) => ({
    beat, payload: { kind: 'drum', lane: 'kick', velocity: 80, probability: 1 },
  })));
  h.runtime.dispose();
});

it.each([0.5, 1.5])('checks the live gate before committing a stopped cycle (ratio %s)', async (gateRatio) => {
  const p = fixture();
  p.expressionMaps = [{
    id: 'map', trackId: INST, name: 'Lead',
    articulations: [{ id: 'art', name: 'Gate', shortName: 'G', gateRatio }],
  }];
  Object.assign(p.liveLoopGrid.cells[0]!, {
    lengthBeats: 2,
    notes: [{ ...note('n'), durationBeats: 2, articulationId: 'art' }],
  });
  const h = harness(p);
  h.window(8);
  await h.runtime.launchCell('key');
  h.window(8.5);
  h.runtime.stopTrack(INST, 'beat');
  h.window(9.1);
  expect(h.groups[0]!.cut).toHaveBeenCalledWith(14.5);
  const liveGate = 2 * Math.min(1, gateRatio);
  expect(h.events).toMatchObject([{ beat: 8, payload: { performance: { durationBeats: liveGate } } }]);
  const full = commit(p, 'key', INST, 10);
  if (!full.ok) throw new Error(JSON.stringify(full.error));
  expect(buildScheduleEvents(full.project).find((e) => e.beat === 8)?.payload).toEqual(h.events[0]!.payload);
  const cut = commit(p, 'key', INST, 9);
  if (gateRatio === 0.5) {
    expect(cut).toMatchObject({ error: { code: 'unrepresentable-performance' } });
  } else {
    if (!cut.ok) throw new Error(JSON.stringify(cut.error));
    expect(buildScheduleEvents(cut.project).find((e) => e.beat === 8)?.payload).toMatchObject({
      performance: { durationBeats: Math.min(1, liveGate) },
    });
  }
  h.runtime.dispose();
});
