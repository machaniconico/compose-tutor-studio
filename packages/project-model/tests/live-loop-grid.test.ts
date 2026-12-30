import { expect, it } from 'vitest';
import * as m from '../src';
import {
  AUDIO,
  DRUM,
  INST,
  alias,
  baseV15,
  note,
  resolvedStoredProject,
  totalItemsProject,
  track,
} from './acceptance/r3-3-fixtures';

function project(raw = baseV15()): m.Project {
  return {
    ...raw,
    schemaVersion: 16,
    expressionMaps: [],
    midiTakeFolders: [],
    liveLoopGrid: { defaultLaunchQuantize: 'bar', scenes: [], cells: [] },
  };
}
function ok<T extends { ok: boolean }>(value: T): Extract<T, { ok: true }> {
  if (!value.ok) throw new Error(JSON.stringify(value));
  return value as Extract<T, { ok: true }>;
}
const slot = { sceneId: 's', trackId: INST, lengthBeats: 4, loop: true };
const scene = { id: 's', name: 'A', launchQuantize: 'beat' as const };

it('D1 edits scene order and defaults independently, and clears overrides without serializing undefined', () => {
  const first = ok(m.addLiveLoopScene(project(), { name: 'Intro', color: '#abc' }));
  let p = ok(m.setLiveLoopDefault(first.project, 'two-bars')).project;
  const second = ok(m.addLiveLoopScene(p, { name: 'Next' }));
  p = ok(m.reorderLiveLoopScene(second.project, second.id, 0)).project;
  expect(p.liveLoopGrid.scenes.map((s) => s.launchQuantize)).toEqual(['two-bars', 'bar']);
  expect(ok(m.reorderLiveLoopScene(p, second.id, 0)).project).toBe(p);
  p = ok(m.updateLiveLoopScene(p, first.id, { color: null, name: 'Verse' })).project;
  expect(p.liveLoopGrid.scenes[1]).toEqual({ name: 'Verse', launchQuantize: 'bar', id: first.id });
  const created = ok(m.createLiveLoopCell(p, { ...slot, sceneId: first.id, notes: [note('n')] }));
  p = created.project;
  for (const launchQuantize of ['none', 'beat', 'half-bar', 'bar', 'two-bars'] as const) {
    p = ok(m.updateLiveLoopCell(p, created.id, { launchQuantize })).project;
    expect(m.liveLoopQuantize(p, p.liveLoopGrid.cells[0]!)).toBe(launchQuantize);
  }
  p = ok(m.updateLiveLoopCell(p, created.id, { launchQuantize: null })).project;
  expect(p.liveLoopGrid.cells[0]).not.toHaveProperty('launchQuantize');
  expect(m.liveLoopQuantize(p, p.liveLoopGrid.cells[0]!)).toBe('bar');
  expect(ok(m.updateLiveLoopCell(p, created.id, { loop: true })).project).toBe(p);
  expect(m.updateLiveLoopCell(p, created.id, { lengthBeats: 0.5 })).toMatchObject({
    error: { code: 'invalid-cell' },
  });
  expect(m.addLiveLoopScene(p, { name: 'X' }, { idFactory: () => created.id })).toMatchObject({
    error: { code: 'duplicate-id' },
  });
  expect(m.moveLiveLoopCell(p, 'gone', first.id)).toMatchObject({ error: { code: 'cell-not-found' } });
});

it('D1 copies linked content and local drum/audio payloads, moves, duplicates, replaces and cascades', () => {
  let p = project();
  const clip = track(p, INST).clips[0];
  clip.notes[0].expression = { pressure: 0.3 };
  clip.controlPoints = [{ id: 'cc', beat: 0, control: 'expression', value: 1 }];
  track(p, INST).clips.push({ ...alias('link', clip), startBeat: 8, lengthBeats: 8 });
  p.liveLoopGrid.scenes = [scene, { ...scene, id: 'b' }, { ...scene, id: 'c' }];
  for (const clipId of ['link', 'clip-d', 'clip-audio']) {
    const copy = ok(m.copyClipToLiveLoop(p, { clipId, sceneId: 's' }));
    const x = copy.project.liveLoopGrid.cells.at(-1)!;
    if ('notes' in x) {
      expect(x.lengthBeats).toBe(8);
      expect(x.notes[0]!.expression).toEqual({ pressure: 0.3 });
      expect(x.notes[0]!.expression).not.toBe(clip.notes[0].expression);
      expect(x.controlEvents![0]!.id).not.toBe('cc');
    }
    if ('drumEvents' in x) expect(x.drumEvents[0]!.beat).toBe(0);
    const moved = ok(m.moveLiveLoopCell(copy.project, x.id, 'b'));
    const dup = ok(m.duplicateLiveLoopCell(moved.project, x.id, 'c'));
    expect(m.moveLiveLoopCell(dup.project, x.id, 'c')).toMatchObject({ error: { code: 'slot-occupied' } });
    const replaced = ok(m.copyClipToLiveLoop(dup.project, { clipId, sceneId: 'c', replaceId: dup.id }));
    p = ok(m.deleteLiveLoopCell(replaced.project, replaced.id)).project;
  }
  expect(ok(m.deleteLiveLoopScene(p, 'b')).project.liveLoopGrid.cells).toEqual([]);
  track(p, INST).clips.pop();
  clip.loop = true;
  expect(m.copyClipToLiveLoop(p, { clipId: clip.id, sceneId: 's' })).toMatchObject({
    error: { code: 'ineligible-clip' },
  });
});

it.each([
  ['audio', 'clip-audio'],
  ['MIDI', 'clip-a'],
  ['drum', 'clip-d'],
])('treats replacing a saved %s cell with the same clip as a no-op', (_type, clipId) => {
  const p = project();
  p.liveLoopGrid.scenes = [scene];
  const midiClip = track(p, INST).clips[0];
  midiClip.notes[0].expression = { pressure: 0.3, timbre: 0.5 };
  midiClip.controlPoints = [{ id: 'cc', beat: 0, control: 'expression', value: 1 }];

  const input = { clipId, sceneId: scene.id };
  const copied = ok(m.copyClipToLiveLoop(p, input));
  const encoded = ok(m.encodeProjectJson(copied.project));
  const decoded = ok(m.decodeProjectJson(encoded.json)).project;

  const result = ok(m.copyClipToLiveLoop(decoded, { ...input, replaceId: copied.id }));

  expect(result.changed).toBe(false);
  expect(result.project).toBe(decoded);
  expect(result.id).toBe(copied.id);
});

it('D2 enforces frame equality and retains shared bytes until the last reference disappears', () => {
  let p = project();
  track(p, AUDIO).clips = [];
  p.audioAssets.push({ id: 'lost', availability: 'unresolved', reason: 'missing-reference' });
  p.liveLoopGrid.scenes = [scene, { ...scene, id: 'b' }];
  const a = ok(m.addLiveLoopAudio(p, { ...slot, trackId: AUDIO, audioAssetId: 'asset-1' }));
  p = ok(
    m.updateLiveLoopCell(a.project, a.id, {
      sourceStartFrame: 47998,
      sourceFrameCount: 2,
      fadeInFrames: 1,
      fadeOutFrames: 1,
    }),
  ).project;
  expect(m.updateLiveLoopCell(p, a.id, { fadeInFrames: 2 })).toMatchObject({
    error: { code: 'invalid-audio-range' },
  });
  const b = ok(m.duplicateLiveLoopCell(p, a.id, 'b'));
  const missing = {
    ...slot,
    trackId: AUDIO,
    audioAssetId: 'lost',
    sourceStartFrame: 0,
    sourceFrameCount: 0,
    fadeInFrames: 0,
    fadeOutFrames: 0,
    gainDb: 0,
  };
  const r = ok(m.replaceLiveLoopCell(b.project, a.id, missing));
  expect(r.project.audioAssets).toHaveLength(2);
  expect(m.updateLiveLoopCell(r.project, r.id, { sourceFrameCount: 1 }).ok).toBe(false);
  expect(ok(m.deleteLiveLoopCell(r.project, b.id)).project.audioAssets.map((x) => x.id)).toEqual(['lost']);
  expect(ok(m.replaceLiveLoopCell(p, a.id, missing)).project.audioAssets).toHaveLength(1);
});

it('D2 accepts 64 scenes and 512 cells and rejects the next', () => {
  let p = project();
  for (let i = 0; i < 7; i++) p = ok(m.addTrack(p, 'instrument')).project;
  p.liveLoopGrid.scenes = Array.from({ length: 63 }, (_, i) => ({ ...scene, id: 's' + i }));
  p = ok(m.addLiveLoopScene(p, { name: '64' })).project;
  expect(m.addLiveLoopScene(p, { name: '65' })).toMatchObject({ error: { code: 'grid-limit' } });
  const owners = p.tracks.filter((t) => t.type === 'instrument');
  p.liveLoopGrid.cells = owners.slice(0, 8).flatMap((t) =>
    p.liveLoopGrid.scenes.map((s) => ({
      ...slot,
      trackId: t.id,
      sceneId: s.id,
      id: t.id + s.id,
      notes: [],
    })),
  );
  const last = p.liveLoopGrid.cells.pop()!;
  p = ok(m.createLiveLoopCell(p, last)).project;
  expect(m.createLiveLoopCell(p, { ...slot, trackId: owners[8]!.id, sceneId: 's0', notes: [] })).toMatchObject({
    error: { code: 'grid-limit' },
  });
});
it('D2 distinguishes stored items, resolved aliases, incompatible owners, controls and event limits', () => {
  expect(m.addLiveLoopScene(project(totalItemsProject()), { name: 'extra' })).toMatchObject({
    error: { code: 'project-limit' },
  });
  const p = project(resolvedStoredProject());
  p.liveLoopGrid.scenes.push(scene);
  expect(m.createLiveLoopCell(p, { ...slot, notes: [note('n')] })).toMatchObject({
    error: { code: 'schedule-budget' },
  });
  expect(m.createLiveLoopCell(p, { ...slot, trackId: DRUM, notes: [] })).toMatchObject({
    error: { code: 'ineligible-track' },
  });
  for (const payload of [
    { notes: Array(20001).fill(note('n')) },
    { notes: [], controlEvents: Array(1025).fill({}) },
    { trackId: DRUM, drumEvents: Array(20001).fill({}) },
  ]) {
    expect(m.createLiveLoopCell(p, { ...slot, ...payload })).toMatchObject({ error: { code: 'grid-limit' } });
  }
});

it('D3 follows denominator pulses, actual midpoints and global parity through 4/4, 7/8 and 3/4', () => {
  const time = m.compileMusicalTime({
    lengthBeats: 13.5,
    timeSignatureMap: [
      { id: 'a', beat: 0, numerator: 4, denominator: 4 },
      { id: 'b', beat: 4, numerator: 7, denominator: 8 },
      { id: 'c', beat: 7.5, numerator: 3, denominator: 4 },
    ],
    tempoMap: [
      { id: 'a', beat: 0, bpm: 120 },
      { id: 'b', beat: 4, bpm: 60, curve: 'linear' },
      { id: 'c', beat: 8, bpm: 120 },
    ],
  });
  for (const [frontier, q, expected] of [
    [0, 'two-bars', 0],
    [0.2, 'two-bars', 7.5],
    [4, 'bar', 4],
    [4.01, 'beat', 4.5],
    [5, 'half-bar', 5.75],
    [5.75, 'half-bar', 5.75],
    [5.751, 'half-bar', 7.5],
    [7.501, 'half-bar', 9],
    [10.51, 'two-bars', null],
    [13.5, 'none', null],
    [4.1234567, 'none', 4.1234567],
  ] as const)
    expect(m.liveLoopBoundary(time, frontier, q)).toBe(expected);
  const clock = m.liveLoopClock(time, 2, 20);
  expect(clock.at(4)).toBe(21);
  expect(clock.at(8)).toBeCloseTo(21 + 4 * Math.log(2), 10);
  expect(clock.beat(clock.at(6.123))).toBeCloseTo(6.123, 10);
});
