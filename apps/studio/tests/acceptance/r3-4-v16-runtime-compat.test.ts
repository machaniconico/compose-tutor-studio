import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import * as midi from '@cts/midi-io';
import { exportProjectToMidi } from '@cts/midi-io';
import { decodeProject, encodeProjectJson, removeTrack, setProjectLengthBars, type Project } from '@cts/project-model';
import * as model from '@cts/project-model';
import {
  AUDIO, DRUM, INST, fixture, meaningfulV15, sampler, snapshotAudio, track, type Wire,
} from '../../../../packages/project-model/tests/acceptance/r3-3-fixtures';
import { samplerFixture } from '../../e2e/samplerFixture';
import { getAudioAssetPlaybackCache, setAudioAssetBytesResolver } from '../../src/audio/audioAssetResolver';
import { startLiveLoopRuntime } from '../../src/audio/liveLoopRuntime';
import { getAudioEngine } from '../../src/audio/engine';
import { getReservedHeavyAudioResourceBytes } from '../../src/audio/audioResourceReservation';
import { buildScheduleEvents } from '../../src/audio/events';
import { acquireRuntimeProjectAudioBuffers, hasScheduleContentChanged, initAudioBridge } from '../../src/audio/playback';
import { computeTrackFreezeKey } from '../../src/audio/trackFreeze';
import { buildWavScheduleEvents, renderProjectToWav, renderSelectedTrackToWav } from '../../src/audio/wav';
import { evaluateExportChecklist } from '../../src/features/export/exportChecklist';
import { buildNoSoundInput } from '../../src/features/transport/diagnoseNoSound';
import { executeOrphanAudioGc, previewOrphanAudioGc } from '../../src/platform/orphanAudioGc';
import { hasPlaybackTopologyChanged, useStore } from '../../src/state/store';
import { installRecordingContext, liveContext, wavBytes } from './phase6h-context';
import { localHarness, openProject, storeByte } from './r3-1-orphan-audio-gc-helpers';

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const asProject = (q: unknown) => q as unknown as Project;
const get = () => useStore.getState();
const defaults = () => ({
  midiTakeFolders: [], expressionMaps: [], liveLoopGrid: { scenes: [], cells: [], defaultLaunchQuantize: 'bar' },
});
const work = (p: Wire) => track(p, INST).clips[0].notes[0];
const inTake = (p: Wire) => p.midiTakeFolders[0].takes[0].notes[0];
const currentGrid = (p: Wire) => p.liveLoopGrid;
const cellAsset = 'runtime-cell-only';
const secondaryAsset = 'runtime-cell-same-sha';
const snapshotAsset = 'runtime-snapshot-only';
const runtimeKeys = ['launchQueue', 'playingCells', 'armedCellId', 'recordingBuffer'];

function edit(p: Wire, change: (q: Wire) => void): Wire {
  const q = structuredClone(p);
  change(q);
  return q;
}
function accepted(raw: Wire): Project {
  const result = decodeProject(raw);
  expect(result).toMatchObject({ ok: true, sourceSchemaVersion: raw.schemaVersion, migrated: raw.schemaVersion !== 16 });
  if (!result.ok) throw new Error('authored Project was rejected');
  expect(result.project.schemaVersion).toBe(16);
  return result.project;
}
function audioMetadata(template: Wire, id: string, checksumSha256: string, byteLength: number) {
  return {
    ...template, id, originalName: `${id}.wav`, checksumSha256, byteLength,
    availability: 'ready', mediaType: 'audio/wav', sampleRate: 48_000, channelCount: 2, frameCount: 16,
  };
}
function runtimeFixture(resolved = false) {
  const pcm = Uint8Array.from(samplerFixture());
  const v14 = fixture('r3-2/base-v14.json');
  v14.swing = resolved ? 0.4 : 0;
  v14.hiHatChoke = resolved;
  track(v14, INST).sampler = sampler('asset-1');
  track(v14, DRUM).clips[0].drumEvents[0].stepIndex = 1;
  Object.assign(v14.audioAssets[0], { channelCount: 2, byteLength: pcm.length, checksumSha256: sha(pcm) });
  const source = meaningfulV15(v14);
  const savedAudio = snapshotAudio(source);
  savedAudio.audioAssetId = snapshotAsset;
  savedAudio.sourceStartFrame = 0;
  savedAudio.sourceFrameCount = 8;
  savedAudio.fadeInFrames = 0;
  savedAudio.fadeOutFrames = 0;
  const prior = source.audioAssets.findIndex((a: Wire) => a.id === 'snapshot-asset');
  source.audioAssets[prior] = audioMetadata(source.audioAssets[0], snapshotAsset, sha(Uint8Array.of(1)), 1);
  const raw: Wire = { ...structuredClone(source), ...defaults(), schemaVersion: 16 };
  const extension = () => ({ expression: { pitchBendCents: 275, timbre: 0, pressure: 0.75 }, articulationId: 'runtime-art-z' });
  Object.assign(work(raw), extension());
  Object.assign(raw.trackVersions[0].versions[0].clips[0].notes[0], extension());
  raw.expressionMaps = [{
    id: 'runtime-map', name: 'Lead articulations', trackId: INST,
    articulations: [
      { id: 'runtime-art-z', name: 'Accent', shortName: 'A', keyswitchPitch: 9, ccNumber: 79, ccValue: 92,
        velocityOffset: 20, gateRatio: 0.5, attackScale: 2, releaseScale: 1.75 },
      { id: 'runtime-art-a', name: 'Soft', shortName: 'S' },
    ],
  }];
  raw.midiTakeFolders = [{
    id: 'runtime-folder', trackId: INST, startBeat: 4, lengthBeats: 4,
    takes: [
      { id: 'runtime-take-z', name: 'Active', notes: [{ id: 'runtime-take-note', pitch: 13, startBeat: 0, durationBeats: 0.5, velocity: 37, ...extension() }] },
      { id: 'runtime-take-a', name: 'Alternate', notes: [], controlEvents: [] },
    ],
    compSegments: [{ id: 'runtime-comp', takeId: 'runtime-take-z', offsetBeats: 0, lengthBeats: 4 }],
  }];
  const pool = audioMetadata(source.audioAssets[0], cellAsset, sha(Uint8Array.of(2)), 1);
  raw.audioAssets.push(pool, { ...pool, id: secondaryAsset, originalName: 'same-object.wav' });
  raw.liveLoopGrid = {
    scenes: [
      { id: 'runtime-scene-z', name: 'Active-looking scene', launchQuantize: 'none', color: '#abcF' },
      { id: 'runtime-scene-a', name: 'Empty scene', launchQuantize: 'half-bar' },
    ],
    cells: [
      {
        id: 'runtime-midi-cell', trackId: INST, sceneId: 'runtime-scene-z', loop: true, lengthBeats: 4,
        launchQuantize: 'none', notes: [{ id: 'runtime-cell-note', pitch: 11, startBeat: 0.125, durationBeats: 0.5, velocity: 40, ...extension() }],
      },
      {
        id: 'runtime-drum-cell', trackId: DRUM, sceneId: 'runtime-scene-z', loop: true, lengthBeats: 4,
        drumEvents: [{ id: 'runtime-cell-hit', lane: 'clap', beat: 0.3, velocity: 127 }],
      },
      {
        id: 'runtime-audio-cell', trackId: AUDIO, sceneId: 'runtime-scene-z', loop: true, lengthBeats: 4,
        audioAssetId: cellAsset, sourceStartFrame: 1, sourceFrameCount: 15, fadeInFrames: 7, fadeOutFrames: 8, gainDb: -6,
      },
    ],
    defaultLaunchQuantize: 'beat',
  };
  return { source, raw, pcm };
}

function withoutPlaybackAssets(): Wire {
  const { raw } = runtimeFixture();
  track(raw, INST).clips = [];
  delete track(raw, INST).sampler;
  track(raw, DRUM).clips = [];
  track(raw, AUDIO).clips = [];
  raw.audioAssets = raw.audioAssets.filter((asset: Wire) => asset.id === cellAsset || asset.id === secondaryAsset);
  raw.trackVersions = [];
  raw.audioTakeFolders = [];
  return raw;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('v16_without_folders_working_notes_affect_audio_and_smf_stays_unchanged', async () => {
  for (const resolved of [false, true]) {
    const { source, raw, pcm } = runtimeFixture(resolved);
    const before = accepted(source);
    raw.midiTakeFolders = [];
    const after = accepted(raw);
    expect(work(after as Wire).expression).toEqual({ pitchBendCents: 275, timbre: 0, pressure: 0.75 });
    const dormant = accepted(edit(raw, q => {
      delete work(q).expression;
      delete work(q).articulationId;
    }));
    const mapped = accepted({ ...before, expressionMaps: raw.expressionMaps });
    expect(hasScheduleContentChanged(mapped, dormant)).toBe(false);
    expect(hasPlaybackTopologyChanged(mapped, dormant)).toBe(false);
    expect(computeTrackFreezeKey(mapped, INST)).toBe(computeTrackFreezeKey(dormant, INST));
    const live = buildScheduleEvents(before);
    const wav = buildWavScheduleEvents(before);
    expect(live.length).toBeGreaterThanOrEqual(2);
    expect(wav.length).toBeGreaterThanOrEqual(2);
    expect(buildScheduleEvents(dormant)).toEqual(live);
    expect(buildWavScheduleEvents(dormant)).toEqual(wav);
    expect(buildScheduleEvents(after)).not.toEqual(live);
    expect(buildWavScheduleEvents(after)).not.toEqual(wav);
    const oldSmf = exportProjectToMidi(before);
    expect(oldSmf).toBeDefined();
    // Exact byte equality covers all note, CC, pitch bend, and channel messages.
    expect(exportProjectToMidi(after)).toEqual(oldSmf);
    expect(exportProjectToMidi(dormant)).toEqual(oldSmf);
    const freezeKey = computeTrackFreezeKey(before, INST);
    expect(freezeKey).toEqual(expect.any(String));
    expect(computeTrackFreezeKey(after, INST)).not.toBe(freezeKey);
    const resolver = { audioAssetResolver: { resolve: async () => pcm } };
    for (const render of [
      (p: Project) => renderProjectToWav(p, resolver),
      (p: Project) => renderSelectedTrackToWav(p, INST, resolver),
    ]) {
      const first: string[] = [];
      const second: string[] = [];
      installRecordingContext(first);
      const expected = await wavBytes(render(before));
      installRecordingContext(second);
      const actual = await wavBytes(render(dormant));
      expect(expected.subarray(44).some(value => value !== 0)).toBe(true);
      expect(actual.equals(expected)).toBe(true);
      const params = (log: string[]) => log.filter(entry => /\.(setValueAtTime|linearRampToValueAtTime)\(/.test(entry));
      expect(params(first).length).toBeGreaterThan(0);
      expect(params(second)).toEqual(params(first));
      const active: string[] = [];
      installRecordingContext(active);
      await wavBytes(render(after));
      expect(params(active)).not.toEqual(params(first));
    }
  }
}, 30_000);

it('v16_bundle_assets_stay_out_of_arrangement_audio_preflight', async () => {
  const { source, raw, pcm } = runtimeFixture();
  const before = accepted(source);
  const project = accepted(raw);
  const resolve = vi.fn(async (reference: { id?: string; audioAssetId?: string }) => {
    const id = reference.id ?? reference.audioAssetId;
    if (id === cellAsset || id === snapshotAsset) throw new Error(`unexpected off-Arrangement fetch: ${id}`);
    return pcm;
  });
  const resolvedIds = () => resolve.mock.calls.map(([r]) => r.id ?? r.audioAssetId);
  const log: string[] = [];
  const context = liveContext(log);
  const restore = setAudioAssetBytesResolver({ resolve });
  try {
    const expected = await acquireRuntimeProjectAudioBuffers(before, context, () => true);
    expected.release();
    const expectedReads = resolvedIds();
    resolve.mockClear();
    log.length = 0;
    const actual = await acquireRuntimeProjectAudioBuffers(project, liveContext(log), () => true);
    actual.release();
    expect(resolvedIds()).not.toContain(cellAsset);
    expect(resolvedIds()).not.toContain(snapshotAsset);
    expect(expectedReads).toContain('asset-1');
    expect(expectedReads).not.toContain(snapshotAsset);
    expect(hasPlaybackTopologyChanged(before, project)).toBe(true);
    expect(hasScheduleContentChanged(before, project)).toBe(true);
    for (const render of [
      () => renderProjectToWav(project, { audioAssetResolver: { resolve } }),
      () => renderSelectedTrackToWav(project, INST, { audioAssetResolver: { resolve } }),
    ]) {
      resolve.mockClear();
      installRecordingContext(log);
      await wavBytes(render());
      expect(resolvedIds()).not.toContain(cellAsset);
      expect(resolvedIds()).not.toContain(snapshotAsset);
    }
    const audible = accepted(edit(raw, q => {
      Object.assign(track(q, AUDIO).clips[0], {
        audioAssetId: cellAsset, sourceStartFrame: 0, sourceFrameCount: 8, fadeInFrames: 0, fadeOutFrames: 0,
      });
    }));
    expect(hasPlaybackTopologyChanged(project, audible)).toBe(true);
    resolve.mockClear();
    await expect(renderProjectToWav(audible, { audioAssetResolver: { resolve } })).rejects.toBeDefined();
    expect(resolvedIds()).toContain(cellAsset);
  } finally {
    restore();
  }
});

it('v16_metadata_only_edits_preserve_transport_and_freeze', async () => {
  const { raw, pcm } = runtimeFixture();
  const initial = get();
  const project = accepted({ ...raw, id: initial.project.id });
  const log: string[] = [];
  liveContext(log);
  const restore = setAudioAssetBytesResolver({ resolve: async () => pcm });
  const dispose = initAudioBridge();
  useStore.setState({ project });
  try {
    get().play();
    await vi.waitFor(() => expect(get().transport.phase).toBe('playing'));
    const request = get().transport.playbackRequestId;
    const key = computeTrackFreezeKey(project, INST);
    for (const change of [
      (q: Wire) => { q.midiTakeFolders[0].takes[0].name = 'Renamed'; },
      (q: Wire) => { q.midiTakeFolders[0].takes[1].notes.push({ ...inTake(q), id: 'unused' }); },
      (q: Wire) => { q.trackVersions[0].versions[0].clips[0].notes[0].expression.pressure = 0.25; },
      (q: Wire) => { currentGrid(q).cells[0].notes[0].articulationId = 'runtime-art-a'; },
      (q: Wire) => { currentGrid(q).defaultLaunchQuantize = 'two-bars'; },
      (q: Wire) => { q.audioAssets.find((a: Wire) => a.id === cellAsset).originalName = 'renamed-cell.wav'; },
    ]) {
      const prev = get().project;
      const next = accepted(edit(prev as Wire, change));
      expect(hasScheduleContentChanged(prev, next)).toBe(false);
      expect(hasPlaybackTopologyChanged(prev, next)).toBe(false);
      expect(get().applyProjectChange(() => next)).toBe(true);
      expect(get().transport).toMatchObject({ phase: 'playing', playbackRequestId: request });
      expect(computeTrackFreezeKey(get().project, INST)).toBe(key);
      expect(get().project.trackFreezes).toEqual(project.trackFreezes);
    }
    const active = get().project;
    const pitched = accepted(edit(active as Wire, q => { inTake(q).pitch += 1; }));
    expect(hasScheduleContentChanged(active, pitched)).toBe(true);
    expect(get().applyProjectChange(() => pitched)).toBe(true);
    expect(computeTrackFreezeKey(get().project, INST)).not.toBe(key);
  } finally {
    get().stop();
    dispose();
    restore();
    useStore.setState(initial);
  }
});

const extension = (p: Wire) => ({
  expression: work(p).expression, articulationId: work(p).articulationId,
});
const metadata = (p: Wire) => ({
  midiTakeFolders: p.midiTakeFolders, expressionMaps: p.expressionMaps, liveLoopGrid: p.liveLoopGrid,
});
type Result = { ok: boolean; project?: Project };

function entry<T>(owner: unknown, name: string): T {
  const fn = (owner as Record<string, unknown>)[name];
  expect(fn, name).toEqual(expect.any(Function));
  return fn as T;
}

it('studio_save_open_undo_redo_roundtrip_v16_through_normal_paths', async () => {
  const { source, raw, pcm } = runtimeFixture();
  const { audio, store, repository } = await localHarness();
  const migrated = accepted(source);
  await openProject(store, migrated);
  expect(metadata(store.getState().project as Wire)).toEqual(defaults());
  const saved1 = await storeByte(audio, 1);
  const saved2 = await storeByte(audio, 2);
  const project = accepted(edit(raw, q => {
    for (const asset of q.audioAssets) {
      if (asset.id === snapshotAsset) Object.assign(asset, { checksumSha256: saved1.checksumSha256 });
      if (asset.id === cellAsset || asset.id === secondaryAsset) Object.assign(asset, { checksumSha256: saved2.checksumSha256 });
    }
  }));
  await openProject(store, project);
  const revision = store.getState().saveState.revision;
  const next = edit(project as Wire, q => {
    work(q).pitch += 1;
    q.updatedAt = '2026-01-02T00:00:00.000Z';
  });
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date(next.updatedAt));
    expect(store.getState().applyProjectChange(() => asProject(next))).toBe(true);
  } finally {
    vi.useRealTimers();
  }
  expect(store.getState().saveState.revision).toBe(revision + 1);
  expect(store.getState().past).toHaveLength(1);
  expect(extension(store.getState().project as Wire)).toEqual(extension(raw));

  const restore = setAudioAssetBytesResolver({ resolve: async () => pcm });
  liveContext([]);
  try {
    store.getState().play();
    const save = vi.spyOn(repository, 'save');
    expect(await store.getState().saveToLocalStorage()).toBe(true);
    const result = await save.mock.results[0]?.value;
    expect(result).toMatchObject({ ok: true });
    const read = entry<typeof repository.load>(repository, 'load');
    const loaded = await read.call(repository, project.id);
    expect(loaded).toMatchObject({ ok: true, value: { project: next } });
    if (!loaded.ok || !loaded.value?.project) throw new Error('saved Project was not returned');
    const encoded = encodeProjectJson(loaded.value.project);
    expect(encoded).toMatchObject({ ok: true });
    if (encoded.ok) for (const key of runtimeKeys) expect(encoded.json).not.toContain(`"${key}"`);
    store.getState().undo();
    expect(store.getState().project).toEqual(project);
    expect(store.getState().saveState.revision).toBe(revision + 2);
    store.getState().redo();
    expect(store.getState().project).toEqual(next);
    expect(store.getState().saveState.revision).toBe(revision + 3);
    await openProject(store, loaded.value.project);
    expect(store.getState().project).toStrictEqual(next);
    expect(metadata(store.getState().project as Wire)).toEqual(metadata(raw));
    expect(extension(store.getState().project as Wire)).toEqual(extension(raw));
  } finally {
    store.getState().stop();
    restore();
  }
});

it('studio_v16_cascades_and_limit_rejections_are_atomic', async () => {
  const { raw } = runtimeFixture();
  const { store } = await localHarness();
  const project = accepted(raw);
  await openProject(store, project);
  const state = () => store.getState();
  const commit = (mutate: (p: Project) => Result) => state().applyProjectChange(p => {
    const result = mutate(p);
    return result.ok && result.project ? result.project : p;
  });
  const duplicate = entry<(p: Project, id: string) => Result>(model, 'duplicateTrack');
  const deleteScene = entry<(p: Project, id: string) => Result>(model, 'deleteLiveLoopScene');
  const before = state();
  expect(commit(p => duplicate(p, INST))).toBe(true);
  expect(state().saveState.revision).toBe(before.saveState.revision + 1);
  expect(state().past).toHaveLength(before.past.length + 1);
  const copied = state().project as Wire;
  const newTrack = copied.tracks.find((t: Wire) => !raw.tracks.some((prior: Wire) => prior.id === t.id));
  const newMap = copied.expressionMaps.find((map: Wire) => map.trackId === newTrack.id);
  const newCell = copied.liveLoopGrid.cells.find((cell: Wire) => cell.trackId === newTrack.id);
  expect(newMap.id).not.toBe(raw.expressionMaps[0].id);
  expect(newCell.sceneId).toBe('runtime-scene-z');
  expect(newCell.notes[0].articulationId).toBe(newMap.articulations[0].id);
  expect(newCell.notes[0].id).not.toBe('runtime-cell-note');
  state().undo();
  expect(state().project).toEqual(project);
  for (const mutate of [
    (p: Project) => removeTrack(p, AUDIO),
    (p: Project) => deleteScene(p, 'runtime-scene-z'),
  ]) {
    const prev = state();
    expect(commit(mutate)).toBe(true);
    expect(state().saveState.revision).toBe(prev.saveState.revision + 1);
    expect(state().past).toHaveLength(prev.past.length + 1);
    expect(state().project.audioAssets.map(asset => asset.id)).not.toContain(cellAsset);
    expect(state().project.audioAssets.map(asset => asset.id)).toContain(secondaryAsset);
    state().undo();
    expect(state().project).toEqual(project);
  }

  state().selectClip(track(raw, INST).clips[0].id);
  const same = state();
  const dangling = asProject(edit(raw, q => { work(q).articulationId = 'bad-binding'; }));
  for (const reject of [() => commit(p => setProjectLengthBars(p, 1)), () => state().applyProjectChange(() => dangling)]) {
    expect(reject()).toBe(false);
    expect(state().project).toEqual(same.project);
    expect(state().past).toEqual(same.past);
    expect(state().future).toEqual(same.future);
    expect(state().editor).toEqual(same.editor);
    expect(state().saveState).toEqual(same.saveState);
  }
  const cap = edit(raw, q => {
    const scenes = q.liveLoopGrid.scenes;
    for (let i = scenes.length; i < 64; i += 1) scenes.push({ id: `studio-scene-${i}`, name: 'Scene', launchQuantize: 'bar' });
    const template = track(q, INST);
    for (let i = 0; i < 8; i += 1) {
      const id = `studio-cap-owner-${i}`;
      const { sampler: _sampler, ...plain } = template;
      q.tracks.push({ ...plain, id, effects: [], clips: [] });
      q.audioRouting.outputs.push({ sourceTrackId: id, destination: { type: 'master' } });
    }
    const pairs = q.tracks.filter((t: Wire) => t.id.startsWith('studio-cap-owner-')).flatMap((t: Wire) =>
      scenes.map((s: Wire) => ({ id: t.id + '-' + s.id, trackId: t.id, sceneId: s.id, loop: false, lengthBeats: 1, notes: [] })));
    q.liveLoopGrid.cells.push(...pairs.slice(0, 512 - q.liveLoopGrid.cells.length));
  });
  await openProject(store, accepted(cap));
  const held = state();
  expect(commit(p => duplicate(p, INST))).toBe(false);
  for (const field of ['project', 'past', 'future', 'editor', 'saveState'] as const) {
    expect(state()[field]).toEqual(held[field]);
  }
});

it('studio_gc_protects_cell_only_assets_in_all_held_evidence', async () => {
  for (const location of ['active', 'retained-generation', 'branch', 'draft', 'undo', 'redo', 'pool']) {
    const { audio, store, repository, deps } = await localHarness();
    const kept = await storeByte(audio, 42);
    const orphan = await storeByte(audio, 43);
    const raw = withoutPlaybackAssets();
    const metadataOnly = audioMetadata(raw.audioAssets[0], 'unreferenced-pool-id', kept.checksumSha256, 1);
    raw.audioAssets = location === 'pool' ? [metadataOnly] : raw.audioAssets.map((asset: Wire) => ({
      ...asset, checksumSha256: kept.checksumSha256, byteLength: 1,
    }));
    if (location === 'pool') currentGrid(raw).cells = currentGrid(raw).cells.filter((c: Wire) => !Object.hasOwn(c, 'audioAssetId'));
    const held = accepted(raw);
    const empty = accepted(edit(raw, q => {
      q.id = 's7-unrelated-active';
      q.audioAssets = [];
      q.liveLoopGrid.cells = q.liveLoopGrid.cells.filter((c: Wire) => !Object.hasOwn(c, 'audioAssetId'));
    }));
    await openProject(store, location === 'active' || location === 'pool' ? held : empty);
    const snapshot = () => ({
      complete: true, problems: [], snapshots: [{ projectId: held.id, source: location, project: held }],
    });
    const retained = vi.spyOn(repository, 'inspectRetainedSnapshots');
    if (location === 'retained-generation') {
      expect(await repository.save({
        project: held, activationId: 's7-retained', revision: 1, writeId: 's7-held-write', expectedHeadVersion: null,
      })).toMatchObject({ ok: true });
    }
    if (location === 'branch' || location === 'draft') {
      retained.mockResolvedValue(snapshot() as Awaited<ReturnType<typeof repository.inspectRetainedSnapshots>>);
    }
    if (location === 'undo') store.setState({ past: [held] });
    if (location === 'redo') store.setState({ future: [held] });
    expect(await previewOrphanAudioGc(deps()), location).toMatchObject({
      status: 'ready', candidates: [expect.objectContaining({ checksumSha256: orphan.checksumSha256 })],
    });
    retained.mockResolvedValue({ complete: true, problems: [], snapshots: [] });
    await openProject(store, empty);
    store.setState({ past: [], future: [] });
    expect(await previewOrphanAudioGc(deps()), `${location} released`).toMatchObject({
      status: 'ready', candidates: expect.arrayContaining([
        expect.objectContaining({ checksumSha256: kept.checksumSha256 }),
        expect.objectContaining({ checksumSha256: orphan.checksumSha256 }),
      ]),
    });
  }
  for (const kind of ['future', 'dangling', 'smuggled']) {
    const { audio, store, repository, deps } = await localHarness();
    const orphan = await storeByte(audio, 45);
    const raw = withoutPlaybackAssets();
    const good = accepted(edit(raw, q => {
      q.audioAssets = [];
      q.liveLoopGrid.cells = q.liveLoopGrid.cells.filter((c: Wire) => !Object.hasOwn(c, 'audioAssetId'));
    }));
    await openProject(store, good);
    const bad = edit(raw, q => {
      if (kind === 'future') q.schemaVersion = 17;
      if (kind === 'dangling') q.liveLoopGrid.cells.find((c: Wire) => c.audioAssetId).audioAssetId = 'missing-cell-asset';
      if (kind === 'smuggled') q.schemaVersion = 15;
    });
    vi.spyOn(repository, 'inspectRetainedSnapshots').mockResolvedValue({
      complete: true, problems: [], snapshots: [{ projectId: bad.id, source: 'retained-generation', project: asProject(bad) }],
    });
    const remove = vi.spyOn(audio, 'deleteByChecksum');
    await executeOrphanAudioGc({ confirmedChecksums: [orphan.checksumSha256] }, deps());
    expect(remove, kind).not.toHaveBeenCalled();
  }
});

function midiFixture(): Uint8Array {
  const events = Buffer.from([
    0, 0xc0, 0,          // Program
    0, 0xb0, 1, 64,      // Supported modulation CC
    0, 0xe0, 0, 96,      // Supported channel pitch bend
    0, 0xd0, 73,         // Unsupported channel pressure
    0, 0x90, 9, 79,      // Low pitch is an ordinary note
    24, 0x80, 9, 0,
    0, 0x90, 64, 96,
    24, 0x80, 64, 0,
    0, 0xff, 0x2f, 0,
  ]);
  const header = Buffer.from([0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, 0, 96]);
  const trackHeader = Buffer.alloc(8);
  trackHeader.write('MTrk', 0, 'ascii');
  trackHeader.writeUInt32BE(events.length, 4);
  return Buffer.concat([header, trackHeader, events]);
}

it('smf_import_keeps_v16_project_and_does_not_infer_expression', async () => {
  const { raw } = runtimeFixture();
  const { store } = await localHarness();
  const project = accepted(raw);
  await openProject(store, project);
  const before = store.getState();
  const importIntoProject = entry<(p: Project, bytes: Uint8Array) => Result & { warnings: unknown[] }>(
    midi, 'importMidiIntoProject',
  );
  const imported = importIntoProject(project, midiFixture());
  expect(imported).toMatchObject({ ok: true, warnings: expect.any(Array) });
  expect(imported.warnings.length).toBeGreaterThan(0);
  expect(imported.project).toBeDefined();
  if (!imported.project) throw new Error('SMF import did not return a Project');
  expect(store.getState().applyProjectChange(() => imported.project!)).toBe(true);
  const next = store.getState();
  expect(next.saveState.revision).toBe(before.saveState.revision + 1);
  expect(next.past).toHaveLength(before.past.length + 1);
  expect(metadata(next.project as Wire)).toStrictEqual(metadata(raw));
  expect(work(next.project as Wire)).toStrictEqual(work(raw));
  const existingIds = new Set(raw.tracks.map((t: Wire) => t.id));
  const clips = (next.project as Wire).tracks.filter((t: Wire) => !existingIds.has(t.id)).flatMap((t: Wire) => t.clips);
  const notes = clips.flatMap((c: Wire) => c.notes ?? []);
  expect(notes.map((n: Wire) => [n.pitch, n.startBeat, n.durationBeats, n.velocity]))
    .toEqual([[9, 0, 0.25, 79], [64, 0.25, 0.25, 96]]);
  for (const n of notes) {
    expect(n).not.toHaveProperty('expression');
    expect(n).not.toHaveProperty('articulationId');
  }
  const controls = clips.flatMap((c: Wire) => c.controlPoints ?? []);
  expect(controls).toEqual(expect.arrayContaining([
    expect.objectContaining({ control: 'modulation', beat: 0, value: 64 / 127 }),
    expect.objectContaining({ control: 'pitchBend', beat: 0, value: 4096 / 8191 }),
  ]));
  const projected = edit(next.project as Wire, p => {
    Object.assign(p, defaults());
    for (const collection of [p.tracks, ...p.trackVersions.map((set: Wire) => set.versions)]) {
      for (const owner of collection) for (const clip of owner.clips ?? []) {
        for (const n of clip.notes ?? []) {
          delete n.expression;
          delete n.articulationId;
        }
      }
    }
  });
  expect(exportProjectToMidi(next.project)).toEqual(exportProjectToMidi(accepted(projected)));
});

it('D2 restores and reapplies every binding in one history step', async () => {
  const { raw } = runtimeFixture();
  const { store } = await localHarness();
  const read = store.getState;
  for (const remove of [
    (p: Project) => model.deleteArticulation(p, { trackId: INST, mapId: 'runtime-map', articulationId: 'runtime-art-z' }),
    (p: Project) => model.deleteExpressionMap(p, { trackId: INST, mapId: 'runtime-map' }),
  ]) {
    await openProject(store, accepted(raw));
    const before = read();
    const result = remove(before.project);
    if (!result.ok) throw Error(result.error.message);
    expect(result.clearedCount).toBe(4);
    expect(read().applyProjectChange(() => result.project)).toBe(true);
    const after = read();
    expect(after.past.length).toBe(before.past.length + 1);
    expect(after.saveState.revision).toBe(before.saveState.revision + 1);
    read().undo();
    expect(read().project).toEqual(before.project);
    read().redo();
    expect(read().project).toEqual(after.project);
  }
});

it('isolates comp audio from SMF and dormant cells in both timing modes', async () => {
  for (const resolved of [false,true]) {
    const raw = withoutPlaybackAssets();
    raw.hiHatChoke = resolved;
    raw.expressionMaps = [];
    raw.chordTrack = [];
    raw.liveLoopGrid = defaults().liveLoopGrid;
    const folder = raw.midiTakeFolders[0];
    delete inTake(raw).expression;
    delete inTake(raw).articulationId;
    folder.takes[0].controlEvents = [{id:'cc',beat:0,control:'expression',value:0.5}];
    raw.midiTakeFolders.push({id:'drums',trackId:DRUM,startBeat:0,lengthBeats:4,
      takes:[{id:'d1',name:'A',drumEvents:[{id:'hit',beat:0.33,velocity:100,lane:'kick'}]},
        {id:'d2',name:'B',drumEvents:[]}],compSegments:[{id:'ds',takeId:'d1',offsetBeats:0,lengthBeats:4}]});
    const active = accepted(raw);
    const silent = accepted(edit(raw,q=>{
      for (const f of q.midiTakeFolders) f.compSegments[0].takeId = f.takes[1].id;
    }));
    const cell = accepted(edit(raw,q=>{
      q.liveLoopGrid.scenes = [{id:'scene',name:'One',launchQuantize:'bar'}];
      q.liveLoopGrid.cells = [{id:'cell',sceneId:'scene',trackId:INST,loop:true,lengthBeats:4,
        notes:[{...inTake(q),id:'cell-note',pitch:120}]}];
    }));
    for (const build of [buildScheduleEvents,buildWavScheduleEvents]) {
      expect(build(active)).toHaveLength(2);
      expect(build(active)).toContainEqual(expect.objectContaining({payload:expect.objectContaining({
        kind:'note',midiExpression:{expression:0.5},
      })}));
      expect(build(silent)).toEqual([]);
      expect(build(cell)).toEqual(build(active));
    }
    for (const id of [INST,DRUM]) {
      expect(computeTrackFreezeKey(active,id)).not.toEqual(computeTrackFreezeKey(silent,id));
      expect(computeTrackFreezeKey(active,id)).toEqual(computeTrackFreezeKey(cell,id));
    }
    expect(hasPlaybackTopologyChanged(active,cell)).toBe(false);
    expect(hasScheduleContentChanged(active,cell)).toBe(false);
    expect(hasPlaybackTopologyChanged(active,silent)).toBe(false);
    expect(hasScheduleContentChanged(active,silent)).toBe(true);
    expect(exportProjectToMidi(active)).toEqual(exportProjectToMidi(silent));
    expect(exportProjectToMidi(active)).toEqual(exportProjectToMidi(accepted({...raw,midiTakeFolders:[]})));
    const trace = async (p: Project) => {
      const log: string[] = [];
      installRecordingContext(log);
      await wavBytes(renderProjectToWav(p));
      return log;
    };
    expect(await trace(active)).not.toEqual(await trace(silent));
    expect(await trace(active)).toEqual(await trace(cell));
  }
});

it('exports identical SMF bytes when a v16 comp exceeds the audio density limit', () => {
  const project = model.createEmptyProject({ lengthBars: 1 });
  project.hiHatChoke = true;
  const melody = project.tracks.find((candidate) => candidate.name === 'Melody')!;
  const note = { id: 'ordinary-note', pitch: 60, startBeat: 0, durationBeats: 1, velocity: 80 };
  melody.clips[0]!.notes = [note];
  const notes = Array.from({ length: model.MAX_RUNTIME_EVENTS_PER_DENSITY_WINDOW }, (_, index) => ({
    ...note, id: `comp-note-${index}`,
  }));
  project.midiTakeFolders.push({
    id: 'dense-folder', trackId: melody.id, startBeat: 0, lengthBeats: 4,
    takes: [{ id: 'empty', name: 'Empty', notes: [] }, { id: 'dense', name: 'Dense', notes }],
    compSegments: [{ id: 'selection', takeId: 'empty', offsetBeats: 0, lengthBeats: 4 }],
  });
  const empty = accepted(project);
  const denseProject = structuredClone(project);
  denseProject.midiTakeFolders[0]!.compSegments[0]!.takeId = 'dense';
  const dense = accepted(denseProject);
  const expected = exportProjectToMidi(empty);
  expect(() => buildScheduleEvents(dense)).toThrow(model.ScheduleEventLimitError);
  expect(() => buildWavScheduleEvents(dense)).toThrow(model.ScheduleEventLimitError);
  expect(() => buildNoSoundInput(dense, melody.id)).not.toThrow();
  expect(() => evaluateExportChecklist(dense)).not.toThrow();
  expect(exportProjectToMidi(dense)).toEqual(expected);
});

it('A2 grid edits preserve Arrangement bridge, live and WAV traces, Freeze keys and SMF bytes', async () => {
  const { raw, pcm } = runtimeFixture(true);
  const initial = get();
  const before = accepted({ ...raw, id: initial.project.id });
  const result = model.duplicateLiveLoopCell(before, 'runtime-audio-cell', 'runtime-scene-a');
  if (!result.ok) throw new Error(result.error.message);
  const after = result.project;
  const restore = setAudioAssetBytesResolver({ resolve: async () => pcm });
  async function trace(project: Project) {
    const live: string[] = [];
    liveContext(live);
    useStore.setState({ project, transport: initial.transport });
    const dispose = initAudioBridge();
    try {
      get().play();
      await vi.waitFor(() => expect(get().transport.phase).toBe('playing'));
      expect(live.some((line) => line.includes('.start('))).toBe(true);
    } finally {
      get().stop();
      dispose();
      vi.restoreAllMocks();
    }
    const wav: string[][] = [];
    for (const id of [null, INST]) {
      const log: string[] = [];
      installRecordingContext(log);
      const options = { audioAssetResolver: { resolve: async () => pcm } };
      await wavBytes(id ? renderSelectedTrackToWav(project, id, options) : renderProjectToWav(project, options));
      wav.push(log);
    }
    return {
      live,
      wav,
      events: buildScheduleEvents(project),
      offline: buildWavScheduleEvents(project),
      keys: [INST, DRUM].map((id) => computeTrackFreezeKey(project, id)),
      smf: exportProjectToMidi(project),
    };
  }
  try {
    expect(await trace(after)).toEqual(await trace(before));
  } finally {
    restore();
    useStore.setState(initial);
  }
});

it('A2 stopped seek aborts a pending grid batch without publishing a partial launch or retaining PCM', async () => {
  const { raw, pcm } = runtimeFixture();
  const initial = get();
  const project = accepted({ ...raw, id: initial.project.id });
  const log: string[] = [];
  liveContext(log);
  let finish!: (bytes: Uint8Array) => void;
  const resolve = vi.fn(
    () =>
      new Promise<Uint8Array>((done) => {
        finish = done;
      }),
  );
  const restore = setAudioAssetBytesResolver({ resolve });
  const before = getReservedHeavyAudioResourceBytes();
  const dispose = initAudioBridge();
  useStore.setState({ project });
  try {
    const stopped = vi.fn(),
      transition = vi.fn();
    const grid = startLiveLoopRuntime({ stopped, transition })!;
    const launch = grid.launchCell('runtime-midi-cell');
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledTimes(1));
    const request = get().transport.playbackRequestId;
    get().setPosition(1);
    expect(get().transport).toMatchObject({ phase: 'stopped', playbackRequestId: request });
    expect(stopped).toHaveBeenCalledTimes(1);
    finish(pcm);
    expect(await launch).toBe(false);
    expect(transition).not.toHaveBeenCalled();
    expect(log.some((line) => line.includes('.disconnect('))).toBe(true);
    expect(log.some((line) => line.includes('decodeAudioData:'))).toBe(false);
    await vi.waitFor(() => expect(getReservedHeavyAudioResourceBytes()).toBe(before));
  } finally {
    dispose();
    restore();
    useStore.setState(initial);
  }
});

it('A2 live grid owns only its generation and disposes active gates and shared sampler/audio leases', async () => {
  const { raw, pcm } = runtimeFixture();
  const initial = get();
  raw.liveLoopGrid.cells[2].audioAssetId = 'asset-1';
  const project = accepted({ ...raw, id: initial.project.id });
  const log: string[] = [];
  const ctx = liveContext(log);
  vi.spyOn(getAudioEngine(), 'now').mockImplementation(() => ctx.currentTime);
  const resolve = vi.fn(async () => pcm);
  const restore = setAudioAssetBytesResolver({ resolve });
  const dispose = initAudioBridge();
  useStore.setState({ project });
  const cache = getAudioAssetPlaybackCache();
  try {
    const old = startLiveLoopRuntime()!;
    const stopped = vi.fn(),
      transition = vi.fn();
    const grid = startLiveLoopRuntime({ stopped, transition })!;
    old.stop();
    expect(await grid.launchScene('runtime-scene-z')).toBe(true);
    expect(resolve).toHaveBeenCalledTimes(1);
    Object.assign(ctx, { currentTime: 0.1 });
    await vi.waitFor(() => expect(log.some((x) => x.includes('BufferSource') && x.includes('.start('))).toBe(true));
    expect(transition).not.toHaveBeenCalled();
    Object.assign(ctx, { currentTime: 0.2 });
    await vi.waitFor(() => expect(transition).toHaveBeenCalledTimes(3));
    const connects = log.filter((x) => x.includes('.disconnect(')).length;
    expect(get().project).toBe(project);
    get().stop();
    grid.stop();
    expect(stopped).toHaveBeenCalledTimes(1);
    expect(log.filter((x) => x.includes('.disconnect(')).length).toBeGreaterThan(connects);
    cache.clearUnused();
    expect(cache.retainedDecodedBytes).toBe(0);
  } finally {
    dispose();
    restore();
    useStore.setState(initial);
  }
});

it.each([
  'play',
  'edit',
  'undo',
  'redo',
  'audio',
  'midi',
  'automation',
  'busy',
  'activation',
  'section',
  'bridge',
  'context',
  'end',
])('A2 releases queued bytes and disposes the grid graph on %s', async (path) => {
  const { raw, pcm } = runtimeFixture();
  const initial = get();
  const project = accepted({ ...raw, id: initial.project.id });
  const log: string[] = [];
  const context = liveContext(log);
  vi.spyOn(getAudioEngine(), 'now').mockImplementation(() => context.currentTime);
  const listeners = vi.spyOn(getAudioEngine(), 'subscribeStateChange');
  const restore = setAudioAssetBytesResolver({ resolve: async () => pcm });
  const dispose = initAudioBridge();
  const other = { ...project, title: 'Another title' };
  useStore.setState({ project, past: [other], future: [other] });
  try {
    const stopped = vi.fn();
    const grid = startLiveLoopRuntime({ stopped })!;
    expect(await grid.launchCell('runtime-midi-cell')).toBe(true);
    const cache = getAudioAssetPlaybackCache();
    cache.clearUnused();
    expect(cache.retainedDecodedBytes).toBeGreaterThan(0);
    switch (path) {
      case 'play':
        get().play();
        break;
      case 'edit':
        get().applyProjectChange(() => other);
        break;
      case 'undo':
        get().undo();
        break;
      case 'redo':
        get().redo();
        break;
      case 'audio':
        useStore.setState({ audioRecordingOperationId: 1 });
        break;
      case 'midi':
        useStore.setState({ midiRecordingActive: true });
        break;
      case 'automation':
        useStore.setState({
          automationRecording: {
            ...initial.automationRecording,
            ownership: {} as NonNullable<typeof initial.automationRecording.ownership>,
          },
        });
        break;
      case 'busy':
        useStore.setState({ projectOperationBusy: true });
        break;
      case 'activation':
        useStore.setState({ saveState: { ...initial.saveState, activationId: 'new' } });
        break;
      case 'section': {
        const { startRuntimeAudition } = await import('../../src/audio/playback');
        const stop = startRuntimeAudition(
          project,
          () => {},
          () => {},
        );
        stop?.();
        break;
      }
      case 'bridge':
        dispose();
        break;
      case 'context':
        listeners.mock.calls.at(-1)![0]('suspended');
        break;
      case 'end':
        Object.assign(context, { currentTime: 100 });
        break;
    }
    await vi.waitFor(() => expect(stopped).toHaveBeenCalledTimes(1));
    if (path === 'end') expect(stopped.mock.calls[0]![0]).toBe(project.lengthBeats);
    expect(stopped.mock.calls[0]![1]).toBe(path === 'activation');
    expect(log.some((line) => line.includes('.disconnect('))).toBe(true);
    get().stop();
    grid.stop();
    cache.clearUnused();
    expect(cache.retainedDecodedBytes).toBe(0);
  } finally {
    dispose();
    restore();
    useStore.setState(initial);
  }
});
