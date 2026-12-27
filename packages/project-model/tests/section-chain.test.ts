import { expect, it } from 'vitest';
import {
  createEmptyProject, createMidiClip, flattenSectionChainToProject,
  MAX_AUTOMATION_POINTS_PER_LANE, MAX_PROJECT_LENGTH_BARS, PPQ, validateProject,
  type AutomationPoint,
} from '../src';

const step = { id: 'step', sectionId: 'part', repeats: 1 };

function twoSectionProject() {
  const project = createEmptyProject();
  const track = project.tracks.find(t => t.type === 'instrument')!;
  project.lengthBars = 2;
  project.lengthBeats = 8;
  project.sections = ['A', 'B'].map((name, startBar) => ({
    id: name, name, type: 'verse', startBar, lengthBars: 1,
  }));
  for (const track of project.tracks) track.clips = [];
  return { project, track };
}

function valueAt(points: AutomationPoint[], beat: number) {
  let index = points.length - 1;
  while (index >= 0 && points[index]!.beat > beat) index--;
  const from = points[index]!;
  const to = points[index + 1];
  if (!to || from.interpolation === 'hold') return from.value;
  return from.value + (to.value - from.value) * (beat - from.beat) / (to.beat - from.beat);
}

it.each([
  { chain: ['B', 'A'], expected: [0.5, 0.625, 0.75, 0.875, 0, 0.125, 0.25, 0.375, 0.5] },
  { chain: ['A'], expected: [0, 0.125, 0.25, 0.375, 0.5] },
])('preserves straight ramps through the end of $chain', ({ chain, expected }) => {
  const { project, track } = twoSectionProject();
  project.automationLanes = [{
    id: 'lane', bypassed: false, target: { type: 'track-volume', trackId: track.id },
    points: [
      { id: 'start', beat: 0, value: 0, interpolation: 'linear' },
      { id: 'end', beat: 8, value: 1, interpolation: 'linear' },
    ],
  }];
  const result = flattenSectionChainToProject(project, chain.map(sectionId => ({ ...step, sectionId })))!;
  expect(validateProject(result).valid).toBe(true);
  const points = result.automationLanes[0]!.points;
  expected.forEach((value, beat) => expect(valueAt(points, beat)).toBeCloseTo(value, 10));
  expect(points).toHaveLength(chain.length * 2);
  if (chain.length === 2) {
    expect(points[1]!.beat).toBeCloseTo(4 - 1 / PPQ, 10);
    expect(points[1]!.value).toBeCloseTo(1 - 1 / (8 * PPQ), 10);
  }
});

it.each([
  { type: 'track-volume', master: false, base: 0.8 },
  { type: 'track-pan', master: false, base: -0.4 },
  { type: 'track-filter-cutoff', master: false, base: 0 },
  { type: 'track-volume', master: true, base: 0.8 },
] as const)('restores $type before its first point (master=$master)', ({ type, master, base }) => {
  const { project, track } = twoSectionProject();
  const target = master ? project.tracks.find(t => t.type === 'master')! : track;
  target.volume = 0.8;
  if (!master) target.pan = -0.4;
  project.automationLanes = [{
    id: 'lane', bypassed: false, target: { type, trackId: target.id },
    points: [{ id: 'first', beat: 4, value: 0.2, interpolation: 'hold' }],
  }];
  const result = flattenSectionChainToProject(project, ['B', 'A'].map(sectionId => ({ ...step, sectionId })))!;
  expect(validateProject(result).valid).toBe(true);
  const points = result.automationLanes[0]!.points;
  expect(points).toMatchObject([
    { beat: 0, value: 0.2, interpolation: 'hold' },
    { beat: 4, value: base, interpolation: 'hold' },
  ]);
  for (let beat = 0; beat <= 8; beat++) expect(valueAt(points, beat)).toBe(beat < 4 ? 0.2 : base);
});

it('holds the final linear point through each repeat in chain [A, A]', () => {
  const { project, track } = twoSectionProject();
  project.automationLanes = [{
    id: 'lane', bypassed: false, target: { type: 'track-volume', trackId: track.id },
    points: [
      { id: 'start', beat: 0, value: 0.2, interpolation: 'linear' },
      { id: 'end', beat: 2, value: 0.8, interpolation: 'linear', curve: 0.5 },
    ],
  }];
  const result = flattenSectionChainToProject(project, [{ ...step, sectionId: 'A', repeats: 2 }])!;
  const points = result.automationLanes[0]!.points;
  expect(valueAt(points, 3)).toBe(0.8);
  expect(valueAt(points, 4)).toBe(0.2);
  expect(valueAt(points, 7)).toBe(0.8);
  const terminalPoint = points.find(point => point.beat === 2);
  expect(terminalPoint?.interpolation).toBe('hold');
  expect(terminalPoint).not.toHaveProperty('curve');
});

it('holds the final linear point until the base volume reset in chain [B, A]', () => {
  const { project, track } = twoSectionProject();
  track.volume = 0.8;
  project.automationLanes = [{
    id: 'lane', bypassed: false, target: { type: 'track-volume', trackId: track.id },
    points: [{ id: 'end', beat: 4, value: 0.2, interpolation: 'linear' }],
  }];
  const result = flattenSectionChainToProject(project, ['B', 'A'].map(sectionId => ({
    ...step, id: `step-${sectionId}`, sectionId,
  })))!;
  const points = result.automationLanes[0]!.points;
  expect(valueAt(points, 2)).toBe(0.2);
  expect(valueAt(points, 4)).toBe(0.8);
  expect(points[1]).toMatchObject({ beat: 4, value: 0.8, interpolation: 'hold' });
});

it('keeps the reset at a splice even when the source lane is full', () => {
  const { project, track } = twoSectionProject();
  project.automationLanes = [{
    id: 'lane', bypassed: false, target: { type: 'track-volume', trackId: track.id },
    points: Array.from({ length: MAX_AUTOMATION_POINTS_PER_LANE }, (_, i) => ({
      id: `p-${i}`, beat: 4 + i * 3 / MAX_AUTOMATION_POINTS_PER_LANE, value: 0.2, interpolation: 'hold',
    })),
  }];
  const result = flattenSectionChainToProject(project, ['B', 'A'].map(sectionId => ({ ...step, sectionId })))!;
  expect(result).not.toBeNull();
  expect(validateProject(result).valid).toBe(true);
  const points = result.automationLanes[0]!.points;
  expect(points.length).toBeLessThanOrEqual(MAX_AUTOMATION_POINTS_PER_LANE);
  expect(valueAt(points, 0)).toBe(0.2);
  expect(valueAt(points, 4)).toBe(track.volume);
});

it.each([
  { chain: ['B'], interpolation: 'hold' },
  { chain: ['B', 'A'], interpolation: 'hold' },
  { chain: ['B'], interpolation: 'linear' },
  { chain: ['A', 'B'], interpolation: 'hold' },
] as const)('carries the last $interpolation value into chain $chain', ({ chain, interpolation }) => {
  const { project, track } = twoSectionProject();
  project.automationLanes = [{
    id: 'lane', bypassed: false, target: { type: 'track-volume', trackId: track.id },
    points: [{ id: 'source-point', beat: 0, value: 0.5, interpolation }],
  }];
  expect(validateProject(project).valid).toBe(true);

  const result = flattenSectionChainToProject(project, chain.map(sectionId => ({
    id: `step-${sectionId}`, sectionId, repeats: 1,
  })));
  expect(result?.automationLanes[0]?.points.map(({ beat, value }) => [beat, value])).toEqual(
    chain.map((_, index) => [index * 4, 0.5]),
  );
});

it('refuses an overlong chain before copying clips', () => {
  const project = createEmptyProject();
  project.sections = [{ id: 'part', name: 'A', type: 'verse', startBar: 0, lengthBars: 4 }];
  const chain = Array.from({ length: MAX_PROJECT_LENGTH_BARS / 4 + 1 }, (_, i) => ({ ...step, id: String(i) }));
  expect(flattenSectionChainToProject(project, chain)).toBeNull();
});

it('remaps meter, tempo, automation and a spanning clip when shortening the song', () => {
  const project = createEmptyProject();
  project.lengthBars = 4;
  project.lengthBeats = 14;
  for (const t of project.tracks) t.clips = [];
  project.sections = [{ id: 'part', name: 'B', type: 'verse', startBar: 2, lengthBars: 1 }];
  project.timeSignatureMap.push({ id: 'three', beat: 8, numerator: 3, denominator: 4 });
  project.tempoMap.push({ id: 'fast', beat: 8, bpm: 140 }, { id: 'slow', beat: 12, bpm: 90 });
  const track = project.tracks.find(t => t.type === 'instrument')!;
  const clip = createMidiClip(track.id, 0, 14);
  clip.notes = [{ id: 'n', pitch: 60, velocity: 90, startBeat: 9, durationBeats: 1 }];
  track.clips = [clip];
  project.automationLanes = [{
    id: 'lane', bypassed: false, target: { type: 'track-volume', trackId: track.id },
    points: [9, 12].map(beat => ({ id: String(beat), beat, interpolation: 'hold', value: 0.5 })),
  }];
  expect(validateProject(project)).toMatchObject({ valid: true });
  const result = flattenSectionChainToProject(project, [step])!;
  expect(result).toMatchObject({ lengthBeats: 3, bpm: 140, timeSignature: [3, 4] });
  expect(result.automationLanes[0]?.points.map(p => p.beat)).toEqual([1]);
  expect(result.tracks.find(t => t.id === track.id)?.clips[0]?.notes?.[0]?.startBeat).toBe(1);
  expect(validateProject(result).valid).toBe(true);
});

it.each([false, true])('gives repeated region lanes and points fresh IDs (alias=%s)', withAlias => {
  const { project, track } = twoSectionProject();
  const source = createMidiClip(track.id, 0, 2);
  source.automationLanes = [{
    id: 'region', bypassed: false, target: { type: 'track-volume', trackId: track.id },
    points: [{ id: 'point', beat: 1, value: 0.5, interpolation: 'linear' }],
  }];
  track.clips.push(source);
  if (withAlias) {
    track.clips.push({
      id: 'alias', trackId: track.id, type: 'midi', startBeat: 2, lengthBeats: 2,
      loop: false, aliasOf: source.id,
    });
  }
  expect(validateProject(project).valid).toBe(true);

  const result = flattenSectionChainToProject(project, [{ ...step, sectionId: 'A', repeats: 2 }])!;
  expect(result).not.toBeNull();
  expect(validateProject(result).valid).toBe(true);
  const clips = result.tracks.find(t => t.id === track.id)!.clips;
  expect(clips.map(c => c.startBeat)).toEqual(withAlias ? [0, 2, 4, 6] : [0, 4]);
  const ids = [source.id, 'alias', 'region', 'point'];
  for (const clip of clips) {
    expect(clip.aliasOf).toBeUndefined();
    expect(clip.automationLanes).toMatchObject([{
      target: { type: 'track-volume', trackId: track.id },
      points: [{ beat: 1, value: 0.5, interpolation: 'linear' }],
    }]);
    const lane = clip.automationLanes![0]!;
    ids.push(clip.id, lane.id, lane.points[0]!.id);
  }
  expect(new Set(ids).size).toBe(ids.length);
});
