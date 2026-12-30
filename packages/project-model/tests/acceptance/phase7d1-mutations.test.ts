import { expect, it } from 'vitest';
import {
  createExpressionMap, upsertArticulation, deleteArticulation, deleteExpressionMap, setNotesPerformance,
  decodeProject, encodeProjectJson, switchTrackVersion, type Project,
} from '../../src';
import { INST, DRUM, alias, meaningfulV15, note, track, type Wire } from './r3-3-fixtures';

function ok<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  if (!result.ok) throw new Error(JSON.stringify(result));
  return result as Extract<T, { ok: true }>;
}
function reopen(p: Project) {
  const copy = ok(decodeProject(JSON.parse(ok(encodeProjectJson(p)).json))).project;
  expect(copy).toEqual(p);
  return copy;
}
const base = () => ok(decodeProject(meaningfulV15())).project;
const trackId = INST;
const standard = { name: '標準', shortName: '標' };
const preset = { trackId, name: '基本の奏法', articulations: [
  standard, { name: '短く', shortName: '短', gateRatio: 0.5 }, { name: '強調', shortName: '強', velocityOffset: 20 },
] };
it('D1 creates empty and preset maps with fresh IDs and edits in place preserving MIDI details', () => {
  const p = base();
  expect(ok(createExpressionMap(p, { trackId, name: '空' })).project.expressionMaps[0]!.articulations).toEqual([]);
  const { project, mapId } = ok(createExpressionMap(p, preset));
  const rows = reopen(project).expressionMaps[0]!.articulations;
  expect(new Set([mapId, ...rows.map(a => a.id)]).size).toBe(4);
  const input = { trackId, mapId, values: { ...standard, keyswitchPitch: 0, ccNumber: 1, ccValue: 127 } };
  const added = ok(upsertArticulation(project, input));
  const update = { trackId, mapId, articulationId: added.articulationId, values: { ...standard, releaseScale: 4 } };
  const edited = reopen(ok(upsertArticulation(added.project, update)).project);
  expect(edited.expressionMaps[0]!.articulations).toEqual([...rows, { ...input.values, id: added.articulationId, releaseScale: 4 }]);
  expect(ok(upsertArticulation(edited, update)).project).toBe(edited);
  expect(upsertArticulation(edited, { ...update, articulationId: 'missing' })).toMatchObject({ error: { code: 'articulation-not-found' } });
  expect(createExpressionMap(project, preset)).toMatchObject({ error: { code: 'expression-map-exists' } });
});
it('D1 enforces map and row caps and rejects invalid fields and failed allocation atomically', () => {
  const p = base();
  const snapshot = structuredClone(p);
  for (const fields of [{ shortName: '😀'.repeat(16) + 'x' }, { name: '\ud800' }, { name: 'a\nb' },
    { gateRatio: 0.124 }, { attackScale: 4.1 }, { releaseScale: Infinity }, { ccNumber: 0 }, { ccValue: 127 },
    { velocityOffset: -0 }, { velocityOffset: 127 }, { velocityOffset: 1.1 }, { keyswitchPitch: -1 }]) {
    expect(createExpressionMap(p, { ...preset, articulations: [{ ...standard, ...fields }] }).ok).toBe(false);
  }
  for (const idFactory of [() => INST, () => 'duplicate', () => '', () => { throw Error(); }]) {
    expect(createExpressionMap(p, preset, { idFactory }).ok).toBe(false);
  }
  expect(createExpressionMap(p, { ...preset, trackId: DRUM }).ok).toBe(false);
  const articulations = Array.from({ length: 128 }, () => ({ ...standard, shortName: '😀'.repeat(16) }));
  const full = ok(createExpressionMap(p, { ...preset, articulations }));
  expect(upsertArticulation(full.project, { trackId, mapId: full.mapId, values: standard }).ok).toBe(false);
  expect(createExpressionMap(p, { ...preset, articulations: [...articulations, standard] }).ok).toBe(false);
  expect(p).toEqual(snapshot);
  for (let i = 0; i < 127; i++) {
    const id = 'owner-' + i;
    p.tracks.push({ ...track(p, 'track-inst-b'), id, effects: [], clips: [] });
    p.audioRouting.outputs.push({ sourceTrackId: id, destination: { type: 'master' } });
    p.expressionMaps.push({ trackId: id, id: 'map-' + i, name: id, articulations: [] });
  }
  const capped = ok(createExpressionMap(p, preset)).project;
  expect(createExpressionMap(capped, { ...preset, trackId: 'track-inst-b' })).toMatchObject({ error: { code: 'project-limit' } });
});
it('D2 patches linked selections atomically and clears only matching bindings in every payload', () => {
  const { project: p, mapId } = ok(createExpressionMap(base(), preset));
  const [a, b] = p.expressionMaps[0]!.articulations;
  const articulationId = a!.id;
  const lead = track(p, INST);
  const source = lead.clips[0];
  source.notes = [note('one'), note('two'), note('three')];
  lead.clips.push({ ...alias('link', source), startBeat: 8 });
  const bound = (id: string) => ({ ...note(id), articulationId, expression: { pressure: 0 } });
  p.trackVersions[0]!.versions[0]!.clips[0]!.notes = [bound('saved')];
  p.trackVersions[0]!.activeVersionId = 'a-empty';
  p.midiTakeFolders = [{ trackId, id: 'folder', startBeat: 0, lengthBeats: 4, compSegments: [{ id: 'segment', takeId: 'take', offsetBeats: 0, lengthBeats: 4 }],
    takes: [{ id: 'take', name: 'A', notes: [bound('taken')] }, { id: 'alt', name: 'B', notes: [] }] }];
  p.liveLoopGrid.scenes.push({ id: 'scene', name: 'scene', launchQuantize: 'bar' });
  p.liveLoopGrid.cells.push({ id: 'cell', sceneId: 'scene', trackId, lengthBeats: 4, loop: true, notes: [bound('cell-note')] });
  const input = { clipId: 'link', noteIds: ['one', 'two', 'one'], patch: { articulationId, expression: { pressure: 0, timbre: 1 } } };
  const q = ok(setNotesPerformance(p, input)).project;
  const notes = (project: Project) => track(project, INST).clips[0].notes;
  expect(notes(q)[2]).toBe(source.notes[2]);
  expect(ok(setNotesPerformance(q, input)).project).toBe(q);
  expect(ok(setNotesPerformance(q, { ...input, noteIds: [] })).project).toBe(q);
  expect(setNotesPerformance(p, { ...input, noteIds: ['one', 'gone'] }).ok).toBe(false);
  const other = ok(createExpressionMap(p, { ...preset, trackId: 'track-inst-b' })).project;
  for (const patch of [{ articulationId: other.expressionMaps[1]!.articulations[0]!.id }, { articulationId: 'bad' },
    { bogus: 0 }, { expression: undefined }, ...[{}, { bogus: true }, { timbre: undefined }, { pressure: -0 },
      { pitchBendCents: 4801 }, { timbre: NaN }, { pressure: 1.01 }, { pressure: '0' }].map(expression => ({ expression }))]) {
    expect(setNotesPerformance(other, { ...input, patch: patch as Wire }).ok).toBe(false);
  }
  expect(notes(p)[0]).toEqual(note('one'));
  const mixed = ok(setNotesPerformance(q, { ...input, noteIds: ['two'], patch: { articulationId: b!.id, expression: { timbre: null } } })).project;
  expect(notes(mixed)[1].expression).toEqual({ pressure: 0 });
  for (const expression of [null, { pressure: null }]) {
    const cleared = ok(setNotesPerformance(mixed, { ...input, noteIds: ['two'], patch: { articulationId: null, expression } }));
    expect(notes(cleared.project)[1]).toEqual(note('two'));
  }
  const single = ok(deleteArticulation(mixed, { trackId, mapId, articulationId }));
  expect(single.clearedCount).toBe(4);
  expect(notes(single.project)[1].articulationId).toBe(b!.id);
  const all = ok(deleteExpressionMap(mixed, { trackId, mapId }));
  expect(all.clearedCount).toBe(5);
  expect(notes(mixed)[0].articulationId).toBe(articulationId);
  for (const result of [single, all]) {
    const restored = ok(switchTrackVersion(reopen(result.project), trackId, 'z-saved')).project;
    expect(notes(restored)[0]).toEqual({ ...note('saved'), expression: { pressure: 0 } });
    expect(JSON.stringify(result.project)).not.toContain('"articulationId":"' + articulationId + '"');
  }
});
