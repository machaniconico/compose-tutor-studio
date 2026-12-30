import { MemoryAudioAssetRepository, storeAudioAssetBytes } from '../src/platform/audioAssetRepository';
import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { encodeProjectJson, type Project } from '@cts/project-model';
import { MemoryProjectRepository, type SaveRequest } from '@cts/project-persistence';
import { exportProjectToMidi } from '@cts/midi-io';
import {
  AUDIO,
  DRUM,
  INST,
  baseV15,
  note,
  track,
} from '../../../packages/project-model/tests/acceptance/r3-3-fixtures';
import { samplerFixture } from '../e2e/samplerFixture';
import { createStudioStore, useStore } from '../src/state/store';
import { createLiveLoopSession } from '../src/state/liveLoopSession';
import { commitLiveLoops } from '../src/state/v16EditorActions';
import type { LiveLoopHandlers } from '../src/audio/liveLoopRuntime';
import { buildScheduleEvents } from '../src/audio/events';
import { computeTrackFreezeKey } from '../src/audio/trackFreeze';
import { buildWavScheduleEvents, renderProjectToWav, renderSelectedTrackToWav } from '../src/audio/wav';
import { planAudioClipPlaybackWindow } from '../src/audio/audioClipPlanner';
import { installRecordingContext, wavBytes, liveContext } from './acceptance/phase6h-context';
import { initAudioBridge } from '../src/audio/playback';
import { setAudioAssetBytesResolver } from '../src/audio/audioAssetResolver';

const pcm = Uint8Array.from(samplerFixture());
function fixture(): Project {
  const base = baseV15();
  Object.assign(base.audioAssets[0], {
    channelCount: 2,
    byteLength: pcm.length,
    checksumSha256: createHash('sha256').update(pcm).digest('hex'),
  });
  const common = { sceneId: 's', lengthBeats: 2, loop: true };
  return {
    ...base,
    schemaVersion: 16,
    midiTakeFolders: [],
    expressionMaps: [],
    liveLoopGrid: {
      scenes: [{ id: 's', name: 'A', launchQuantize: 'beat' }],
      defaultLaunchQuantize: 'bar',
      cells: [
        { ...common, id: 'key', trackId: INST, notes: [note('new-note')] },
        {
          ...common,
          id: 'drums',
          trackId: DRUM,
          drumEvents: [{ id: 'hit', beat: 0, lane: 'kick', velocity: 100 }],
        },
        {
          ...common,
          id: 'sound',
          trackId: AUDIO,
          audioAssetId: 'asset-1',
          sourceStartFrame: 480,
          sourceFrameCount: 24000,
          gainDb: -3,
          fadeInFrames: 48,
          fadeOutFrames: 96,
        },
      ],
    },
  };
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function setup(limit?: number, p = fixture()) {
  const drafts: SaveRequest[] = [];
  const repo = Object.assign(new MemoryProjectRepository(), {
    async stageCrashDraft(request: SaveRequest) {
      drafts.push(request);
      const encoded = encodeProjectJson(request.project);
      if (!encoded.ok) throw Error('invalid draft');
      return {
        ok: true as const,
        value: {
          projectId: request.project.id,
          activationId: request.activationId,
          revision: request.revision,
          writeId: request.writeId,
          protectedAt: new Date().toISOString(),
          bytes: encoded.bytes,
        },
      };
    },
  });
  const audioAssetRepository = new MemoryAudioAssetRepository();
  await storeAudioAssetBytes(audioAssetRepository, pcm);
  const store = createStudioStore(repo, { audioAssetRepository });
  const get = store.getState;
  vi.spyOn(useStore, 'getState').mockImplementation(get);
  vi.spyOn(useStore, 'subscribe').mockImplementation(store.subscribe);
  vi.spyOn(useStore, 'setState').mockImplementation(store.setState);
  store.setState({ project: { ...p, id: get().project.id } });
  let beat = 0,
    events: LiveLoopHandlers = {};
  const session = createLiveLoopSession((handlers = {}) => {
    events = handlers;
    return {
      stop: () => events.stopped?.(beat, false),
      sync: () => events.position?.({ beat, playing: [], queued: [] }),
      launchScene: async () => true,
      launchCell: async () => true,
      stopTrack: () => true,
    };
  }, limit);
  const before = get();
  session.arm();
  await session.launch('scene', 's');
  function reach(time: number, count = 3) {
    beat = time;
    for (const c of p.liveLoopGrid.cells.slice(0, count))
      events.transition?.({ cellId: c.id, trackId: c.trackId, beat });
  }
  function finish(time: number) {
    beat = time;
    session.finish();
    session.stop();
    return session.getSnapshot().take!;
  }
  return { session, store, get, before, reach, finish, events, drafts, repo };
}
const clean = (value: unknown) =>
  expect(JSON.stringify(value)).not.toMatch(
    /"(launchQueue|playingCells|playhead|armed|recordingBuffer|finalized)":/,
  );
it('C3 mixed pass uses one revision, one undo, no transient data in drafts or history, replay rejected', async () => {
  const { session, get, before, reach, finish, drafts } = await setup();
  reach(8);
  const take = finish(11);
  expect(get()).toBe(before);
  expect(drafts).toHaveLength(0);
  const result = commitLiveLoops(take, undefined, session);
  expect(result).toMatchObject({ ok: true });
  expect(commitLiveLoops(take, undefined, session).ok).toBe(false);
  const after = get();
  expect(after.past).toEqual([before.project]);
  expect(after.saveState.revision).toBe(before.saveState.revision + 1);
  expect(after.editor.activeView).toBe('arranger');
  for (const id of [INST, DRUM, AUDIO]) expect(track(after.project, id).clips.at(-1).startBeat).toBe(10);
  await after.flushPendingSave();
  expect(drafts).toHaveLength(1);
  clean(drafts);
  clean(after.past);
  clean(encodeProjectJson(after.project));
  get().undo();
  clean(get().future);
  expect(get().project.tracks).toEqual(before.project.tracks);
  get().redo();
  expect(get().project.tracks).toEqual(after.project.tracks);
  expect(session.getSnapshot().take).toBeNull();
  await get().flushPendingSave();
  session.dispose();
});

it('C3 conflicts keep the take and a same-ID activation drops it', async () => {
  const { get, session, reach, finish } = await setup();
  reach(0);
  const take = finish(2);
  expect(commitLiveLoops(take, undefined, session)).toMatchObject({
    ok: false,
    message: expect.stringContaining('小節'),
  });
  expect(session.getSnapshot().take).toBe(take);
  expect(get().past).toHaveLength(0);
  const activation = get().saveState.activationId;
  expect(await get().replaceProject(structuredClone(get().project))).toBe(true);
  expect(get().saveState.activationId).not.toBe(activation);
  expect(session.getSnapshot().take).toBeNull();
  session.dispose();
});
it('C3 rejects synchronous re-entry during ID allocation and stale edits', async () => {
  const { get, session, reach, finish } = await setup();
  reach(8);
  const take = finish(10);
  let i = 0;
  const result = commitLiveLoops(
    take,
    {
      idFactory: () => {
        if (!i) session.discard(take);
        return 'new' + ++i;
      },
    },
    session,
  );
  expect(result.ok).toBe(false);
  expect(get().past).toHaveLength(0);
  session.arm();
  await session.launch('scene', 's');
  reach(8);
  const next = finish(10);
  get().setTitle('変更');
  expect(session.getSnapshot().stale).toBe(true);
  expect(commitLiveLoops(next, undefined, session).ok).toBe(false);
  session.dispose();
});
it('captures reached transitions only, bounds open spans and retains the prefix', async () => {
  const { session, reach, events } = await setup(2);
  session.finish();
  expect(session.getSnapshot()).toMatchObject({ running: true, take: null });
  reach(1, 1);
  session.arm();
  events.transition?.({ trackId: INST, cellId: null, beat: 2 });
  reach(3, 1);
  reach(4, 1);
  reach(5, 1);
  expect(session.getSnapshot()).toMatchObject({
    armed: false,
    running: true,
    message: expect.stringContaining('上限'),
    take: {
      spans: [
        { startBeat: 3, endBeat: 4 },
        { startBeat: 4, endBeat: 5 },
      ],
    },
  });
  session.dispose();
});
it.each(['play', 'record', 'edit', 'unmount'])('interrupts grid on %s', async (mode) => {
  const { session, store, get, reach } = await setup();
  reach(1);
  if (mode === 'play') get().play();
  if (mode === 'record') store.setState({ midiRecordingActive: true });
  if (mode === 'edit') get().setTitle('編集');
  if (mode === 'unmount') session.dispose();
  expect(session.getSnapshot()).toMatchObject({
    running: false,
    armed: false,
    playingCells: [],
    launchQueue: [],
  });
  session.dispose();
});

it('A3 committed ordinary clips reproduce live, full and selected WAV, Freeze and MIDI after repository reopen', async () => {
  const p = fixture();
  for (const t of p.tracks) t.clips = [];
  const { get, session, reach, finish, repo, before } = await setup(undefined, p);
  reach(0);
  const take = finish(3);
  expect(commitLiveLoops(take, undefined, session).ok).toBe(true);
  const project = get().project;
  expect(await get().saveToLocalStorage()).toBe(true);
  const saved = await repo.load(project.id);
  if (!saved.ok || !saved.value) throw Error('save failed');
  const resolver = { resolve: async () => pcm };
  const restore = setAudioAssetBytesResolver(resolver);
  async function trace(project: Project) {
    const live: string[] = [];
    liveContext(live);
    const dispose = initAudioBridge();
    try {
      get().play();
      await vi.waitFor(() => expect(get().transport.phase).toBe('playing'));
      expect(live.some((s) => s.includes('.start('))).toBe(true);
    } finally {
      get().stop();
      dispose();
    }
    const wav: string[][] = [];
    for (const id of [null, INST, DRUM, AUDIO]) {
      const log: string[] = [];
      installRecordingContext(log);
      const options = { audioAssetResolver: resolver };
      await wavBytes(
        id ? renderSelectedTrackToWav(project, id, options) : renderProjectToWav(project, options),
      );
      expect(log.some((s) => s.includes('.start('))).toBe(true);
      wav.push(log);
    }
    const plans = planAudioClipPlaybackWindow(project, { windowStartBeat: 0, windowEndBeat: 4 });
    expect(plans.map((a) => [a.startBeat, a.sourceOffsetSeconds, a.durationSeconds])).toEqual([
      [0, 0.01, 0.5],
      [2, 0.01, 0.5],
    ]);
    const events = buildScheduleEvents(project);
    expect(events.map((e) => e.beat)).toEqual([0, 2, 0, 2]);
    expect(buildWavScheduleEvents(project)).toMatchObject([...events].sort((a, b) => a.beat - b.beat));
    return {
      live,
      wav,
      plans,
      events,
      keys: [INST, DRUM].map((id) => computeTrackFreezeKey(project, id)),
      smf: exportProjectToMidi(project),
    };
  }
  try {
    const first = await trace(project);
    expect(first.keys[0]).not.toBe(computeTrackFreezeKey(before.project, INST));
    expect(first.smf).not.toEqual(exportProjectToMidi(before.project));
    const ordinary = { ...project, liveLoopGrid: { ...project.liveLoopGrid, cells: [] } };
    expect(exportProjectToMidi(ordinary)).toEqual(first.smf);
    expect(computeTrackFreezeKey(ordinary, INST)).toEqual(first.keys[0]);
    expect(await get().replaceProject(saved.value.project)).toBe(true);
    expect(await trace(get().project)).toEqual(first);
  } finally {
    restore();
    session.dispose();
  }
});

it('C3 U4 density refusal keeps a retryable capture without a draft', async () => {
  const p = fixture();
  Object.assign(p.liveLoopGrid.cells[0]!, {
    notes: Array.from({ length: 257 }, (_, i) => note('dense' + i)),
  });
  const { session, reach, finish, get, drafts } = await setup(undefined, p);
  reach(8, 1);
  const take = finish(10);
  expect(commitLiveLoops(take, undefined, session)).toMatchObject({
    ok: false,
    message: expect.stringContaining('多すぎ'),
  });
  expect(session.getSnapshot().take).toBe(take);
  expect(get().past).toHaveLength(0);
  expect(drafts).toHaveLength(0);
  session.dispose();
});

it('U4 loading, cancellation before launch and blocked retry never enter history', async () => {
  const { session, store, get, drafts, events } = await setup();
  const pending = session.launch('cell', 'key');
  expect(session.getSnapshot().loading).toBe(1);
  events.position?.({ beat: 0, playing: [], queued: [{ trackId: INST, beat: 4, cellId: 'key' }] });
  expect(session.getSnapshot().launchQueue).toHaveLength(1);
  session.stop();
  await pending;
  expect(session.getSnapshot()).toMatchObject({ loading: 0, launchQueue: [], take: null, armed: false });
  store.setState({ projectOperationBusy: true });
  await session.launch('scene', 's');
  expect(session.getSnapshot().message).toContain('操作を終えて');
  expect(get().past).toHaveLength(0);
  expect(drafts).toHaveLength(0);
  session.dispose();
});
