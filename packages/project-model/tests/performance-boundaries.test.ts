import { expect, it } from 'vitest';
import { decodeProject, migrateProject } from '../src';
import { DRUM, INST, meaningfulV15 } from './acceptance/r3-3-fixtures';

function current() {
  return {
    ...meaningfulV15(), schemaVersion: 16, midiTakeFolders: [], expressionMaps: [],
    liveLoopGrid: { scenes: [], cells: [], defaultLaunchQuantize: 'bar' },
  };
}

it('accepts 4096 quarter-beat comp segments ending at the 256-bar timeline limit', () => {
  const folder = {
    id: 'folder', trackId: INST, startBeat: 0, lengthBeats: 1024,
    takes: ['left', 'right'].map(id => ({ id, name: id, notes: [] })),
    compSegments: Array.from({ length: 4096 }, (_, i) => ({
      id: 'segment-' + i, takeId: i % 2 ? 'right' : 'left', offsetBeats: i / 4, lengthBeats: 0.25,
    })),
  };
  const project = { ...current(), lengthBars: 256, lengthBeats: 1024, midiTakeFolders: [folder] };
  expect(decodeProject(project).ok).toBe(true);
  expect(decodeProject({ ...project, lengthBars: 257, lengthBeats: 1028 })).toMatchObject({
    ok: false, error: { issues: expect.arrayContaining([expect.objectContaining({ path: 'lengthBars' })]) },
  });
});

it('accepts 20000 local hits and rejects a collision with a working drum event', () => {
  const project = current();
  const drumEvents = Array.from({ length: 20000 }, (_, i) => ({
    id: 'local-hit-' + i, lane: 'kick', beat: 0.137, velocity: 90,
  }));
  project.liveLoopGrid.scenes = [{ id: 'scene', name: 'Intro', launchQuantize: 'beat' }];
  project.liveLoopGrid.cells = [{
    id: 'cell', sceneId: 'scene', trackId: DRUM, loop: false, lengthBeats: 1, drumEvents,
  }];
  expect(decodeProject(project).ok).toBe(true);
  drumEvents[1]!.id = 'hit-1';
  expect(decodeProject(project)).toMatchObject({
    ok: false, error: { issues: expect.arrayContaining([expect.objectContaining({ code: 'duplicate-id' })]) },
  });
});

it('checks own legacy fields before cloning or applying defaults during migration', () => {
  const project = meaningfulV15();
  Object.defineProperty(project, 'midiTakeFolders', { value: undefined });
  expect(() => migrateProject(project)).toThrow(/midiTakeFolders/);
});
