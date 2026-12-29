import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { decodeProject, decodeProjectJson, duplicateTrack, encodeProjectJson } from '../src';
import { INST, insert, meaningfulV15, region, track } from './acceptance/r3-3-fixtures';
function currentProject({ tracks, chordTrack, sections, createdAt, updatedAt, ...fields }: Record<string, any>): any {
  return { ...fields, schemaVersion: 16, midiTakeFolders: [], expressionMaps: [], liveLoopGrid: { scenes: [], cells: [], defaultLaunchQuantize: 'bar' },
    tracks, chordTrack, sections, createdAt, updatedAt };
}


it('agrees with the native acceptance corpus on every stored document', () => {
  const corpus: { cases: { json: string; name: string; accept: boolean }[] } = JSON.parse(
    readFileSync(new URL('./fixtures/r3-3/shared-corpus.json', import.meta.url), 'utf8'),
  );
  for (const { json, name, accept } of corpus.cases) {
    const decoded = decodeProjectJson(json);
    expect(decoded.ok, name).toBe(accept);
    if (decoded.ok) expect(decoded.project, name).toEqual(currentProject(JSON.parse(json)));
  }
});

it('duplicates work regions with independent points and the new track, send and effect IDs', () => {
  const raw = currentProject(meaningfulV15());
  track(raw, INST).clips[0].automationLanes.push(region('filter', insert(INST, 'fx-1', 'cutoff')));
  const decoded = decodeProject(raw);
  if (!decoded.ok) throw new Error(JSON.stringify(decoded.error));
  const result = duplicateTrack(decoded.project, INST);
  if (!result.ok) throw new Error(result.error.message);
  const { project, trackId } = result;
  const copy = project.tracks.find(t => t.id === trackId)!;
  const send = project.audioRouting.sends.find(s => s.sourceTrackId === trackId)!;
  const lanes = copy.clips[0]!.automationLanes!;
  expect(lanes.map(lane => lane.target)).toEqual([
    { type: 'track-volume', trackId },
    { type: 'track-send-level', trackId, sendId: send.id },
    { type: 'track-insert-param', trackId, effectId: copy.effects[0]!.id, param: 'cutoff' },
  ]);
  expect(lanes[0]!.points[0]!.id).not.toBe('z-first');
  expect(project.trackVersions).toEqual(raw.trackVersions);
  expect(project.modulationRoutes).toEqual(raw.modulationRoutes);
  expect(project.automationLanes).toEqual(raw.automationLanes);
  expect(decoded.project).toEqual(raw);
  expect(encodeProjectJson(project).ok).toBe(true);
});
