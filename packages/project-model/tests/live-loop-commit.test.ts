import { expect, it, vi } from 'vitest';
import { buildScheduleEvents } from '../../../apps/studio/src/audio/events';
import {
  beatTick,
  compHasNotes,
  createEmptyProject,
  encodeProjectJson,
  indexLiveLoopCell,
  liveLoopCycleAt,
  liveLoopCycles,
  MIN_EVENT_DURATION_BEATS,
  planLiveLoopCommit,
  projectLiveLoopCycle,
  realizeChordTrack,
  resolveGrooveNoteSpan,
  resolveSustainedNotes,
  type LiveLoopSpan,
  type Project,
} from '../src';
import { evaluateMidiControlAtBeat } from '../src/midi-control';
import { AUDIO, DRUM, INST, baseV15, note, track, midiClip } from './acceptance/r3-3-fixtures';

function setup(gateRatio = 1.5): Project {
  const base = { sceneId: 'scene', loop: true, lengthBeats: 2 };
  const p: Project = {
    ...baseV15(),
    schemaVersion: 16,
    midiTakeFolders: [],
    expressionMaps: [
      {
        id: 'map',
        trackId: INST,
        name: 'Lead',
        articulations: [{ id: 'art', name: 'Gate', shortName: 'G', gateRatio }],
      },
    ],
    liveLoopGrid: {
      defaultLaunchQuantize: 'bar',
      scenes: [{ id: 'scene', name: 'A', launchQuantize: 'none' }],
      cells: [
        {
          ...base,
          id: 'keys',
          trackId: INST,
          notes: [{ ...note('n'), durationBeats: 0.25, expression: { pressure: 0.5 }, articulationId: 'art' }],
          controlEvents: [
            { id: 'pedal', beat: 0, control: 'sustain', value: 1 },
            { id: 'start', beat: 0, control: 'expression', value: 0 },
            { id: 'end', beat: 2, control: 'expression', value: 1 },
          ],
        },
        {
          ...base,
          id: 'kit',
          trackId: DRUM,
          drumEvents: [
            { id: 'a', beat: 0.125, lane: 'kick', velocity: 80, probability: 0.8 },
            { id: 'b', beat: 1.25, lane: 'snare', velocity: 92 },
          ],
        },
        {
          ...base,
          id: 'wave',
          trackId: AUDIO,
          audioAssetId: 'asset-1',
          sourceStartFrame: 3,
          sourceFrameCount: 47000,
          gainDb: -4,
          fadeInFrames: 500,
          fadeOutFrames: 800,
        },
      ],
    },
  };
  return p;
}
const keys = { cellId: 'keys', trackId: INST, startBeat: 8, endBeat: 11 };
function run(project: Project, spans: LiveLoopSpan[] = [keys], idFactory?: (kind: string) => string) {
  return planLiveLoopCommit(
    project,
    'active',
    { project, activationId: 'active', finalized: true, spans },
    { idFactory },
  );
}
it('C1 materializes adjacent partial cycles, controller endpoints, expression, local hits and native audio', () => {
  const p = setup();
  p.timeSignatureMap.push({ id: 'odd', beat: 8, numerator: 7, denominator: 8 });
  p.lengthBeats = 15;
  const baseline = structuredClone(p);
  const r = run(
    p,
    p.liveLoopGrid.cells.map((c) => ({ ...keys, cellId: c.id, trackId: c.trackId })),
  );
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  expect(p).toEqual(baseline);
  expect(encodeProjectJson(r.project).ok).toBe(true);
  for (const k of ['expressionMaps', 'liveLoopGrid', 'audioAssets', 'midiTakeFolders', 'tempoMap'] as const)
    expect(r.project[k]).toBe(p[k]);
  expect(r.project.tracks[1]).toBe(p.tracks[1]);
  const clips = track(r.project, INST).clips;
  expect(clips.map((x: { startBeat: number }) => x.startBeat)).toEqual([0, 8, 10]);
  const last = clips.at(-1);
  expect(last.notes[0]).toMatchObject({ expression: { pressure: 0.5 }, articulationId: 'art' });
  expect(last.notes[0].id).not.toBe('n');
  expect(last.controlPoints.at(-1)).toMatchObject({ beat: 1, value: 0.5, control: 'expression' });
  expect(resolveSustainedNotes(last.notes, last.controlPoints, last.lengthBeats)[0]!.durationBeats).toBe(1);
  const drums = track(r.project, DRUM).clips.slice(1);
  expect(drums.map((x: { startBeat: number }) => x.startBeat)).toEqual([8.125, 9.25, 10.125]);
  expect(drums[0]).toMatchObject({
    lengthBeats: 1.125,
    drumEvents: [{ stepIndex: 0, probability: 1, velocity: 80 }],
  });
  expect(track(r.project, AUDIO).clips.at(-1)).toMatchObject({
    startBeat: 10,
    lengthBeats: 1,
    loop: false,
    audioAssetId: 'asset-1',
    sourceStartFrame: 3,
    sourceFrameCount: 24000,
    fadeInFrames: 500,
    fadeOutFrames: 0,
    gainDb: -4,
  });
});
it('C1 replaces only a stock empty clip, and cuts a note at the exact recorded end', () => {
  const p = createEmptyProject();
  const t = p.tracks[1]!;
  p.liveLoopGrid = setup().liveLoopGrid;
  p.liveLoopGrid.cells = [
    { id: 'keys', trackId: t.id, sceneId: 'scene', loop: false, lengthBeats: 2, notes: [note('single')] },
  ];
  const span = { ...keys, trackId: t.id, startBeat: 0, endBeat: 0.375 };
  const r = run(p, [span]);
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  expect(r.project.tracks[1]!.clips).toMatchObject([{ lengthBeats: 0.375, notes: [{ durationBeats: 0.375 }] }]);
  t.clips[0]!.controlPoints = [{ id: 'cc', beat: 0, value: 1, control: 'sustain' }];
  expect(run(p, [span])).toMatchObject({ error: { code: 'placement-conflict' } });
});

it.each([
  { startBeat: 4, lengthBars: 4, durationBeats: 0.25 },
  { startBeat: 4, lengthBars: 4, durationBeats: 0.4 },
  { startBeat: 4, lengthBars: 3, durationBeats: 0.25 },
  { startBeat: 4, lengthBars: 3, durationBeats: 0.4 },
  { startBeat: 8, lengthBars: 4, durationBeats: 0.25 },
  { startBeat: 8, lengthBars: 4, durationBeats: 0.4 },
])('commits 20 fractional cycles from beat $startBeat in a $lengthBars-bar song with $durationBeats-beat notes', ({
  startBeat, lengthBars, durationBeats,
}) => {
  const p = createEmptyProject({ lengthBars });
  p.hiHatChoke = false;
  const target = p.tracks[1]!;
  const endBeat = startBeat + 8;
  const cell = {
    id: 'keys', trackId: target.id, sceneId: 'scene', loop: true, lengthBeats: 0.4,
    notes: [{ ...note('fractional'), durationBeats }],
  };
  p.liveLoopGrid.scenes = [{ id: 'scene', name: 'A', launchQuantize: 'none' }];
  p.liveLoopGrid.cells = [cell];
  const adjacent = {
    ...target.clips[0]!, startBeat: endBeat, lengthBeats: 1, notes: [note('adjacent')],
  };
  target.clips = endBeat < p.lengthBeats ? [adjacent] : [];
  const span = { cellId: cell.id, trackId: target.id, startBeat, endBeat };

  const result = run(p, [span]);
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  const clips = result.project.tracks[1]!.clips;
  const committed = clips.filter((clip) => clip.startBeat < endBeat);
  expect(committed).toHaveLength(20);
  expect(clips.slice(20)).toEqual(target.clips);
  for (const [i, clip] of committed.entries()) {
    expect(clip.notes).toHaveLength(1);
    expect(clip.notes![0]!.durationBeats).toBeCloseTo(durationBeats, 12);
    expect(clip.startBeat + clip.lengthBeats).toBeLessThanOrEqual(committed[i + 1]?.startBeat ?? endBeat);
  }
  expect(encodeProjectJson(result.project).ok).toBe(true);

  if (target.clips.length) {
    for (const overlap of [MIN_EVENT_DURATION_BEATS, 5e-10]) {
      target.clips = [{ ...adjacent, startBeat: endBeat - overlap }];
      expect(run(p, [span])).toMatchObject({ ok: false, error: { code: 'placement-conflict' } });
    }
  }
});

it('rejects MIDI on the Chords track while its automatic accompaniment is active', () => {
  const p = createEmptyProject();
  const chords = p.tracks[0]!;
  p.chordTrack = [
    { id: 'chord', symbol: 'C', startBeat: 0, durationBeats: 4, root: 'C', quality: 'major', notes: [0, 4, 7] },
  ];
  p.liveLoopGrid.scenes = [{ id: 'scene', name: 'A', launchQuantize: 'none' }];
  p.liveLoopGrid.cells = [
    { id: 'keys', trackId: chords.id, sceneId: 'scene', loop: false, lengthBeats: 2, notes: [note('single')] },
  ];
  const baseline = structuredClone(p);
  const accompaniment = realizeChordTrack(p, compHasNotes);
  expect(accompaniment?.track).toBe(chords);
  expect(accompaniment?.notes).toHaveLength(3);

  const allocate = vi.fn((kind: string) => `commit-${kind}`);
  expect(run(p, [{ ...keys, trackId: chords.id, endBeat: 10 }], allocate)).toMatchObject({
    ok: false,
    error: { code: 'placement-conflict', message: expect.stringContaining('コードトラックの伴奏') },
  });
  expect(allocate).not.toHaveBeenCalled();
  expect(p).toEqual(baseline);
  expect(realizeChordTrack(p, compHasNotes)).toEqual(accompaniment);
});
it('C2 refuses stale snapshots, invalid spans, occupied windows and silent passes before allocating IDs', () => {
  const p = setup(),
    baseline = structuredClone(p),
    allocate = vi.fn(() => 'bad');
  const capture = { project: p, activationId: 'active', finalized: true as const, spans: [keys] };
  expect(planLiveLoopCommit({ ...p }, 'active', capture)).toMatchObject({ error: { code: 'stale-performance' } });
  expect(planLiveLoopCommit(p, 'other', capture)).toMatchObject({ error: { code: 'stale-performance' } });
  for (const [spans, code] of [
    [[], 'empty-performance'],
    [[{ ...keys, endBeat: 17 }], 'invalid-performance'],
    [[{ ...keys, trackId: DRUM }], 'invalid-performance'],
    [[{ ...keys, endBeat: 8.00001 }], 'unrepresentable-performance'],
    [[keys, keys], 'placement-conflict'],
    [[{ ...keys, startBeat: 7.99, endBeat: 9.99 }], 'placement-conflict'],
  ] as [LiveLoopSpan[], string][])
    expect(run(p, spans, allocate)).toMatchObject({ error: { code } });
  expect(p).toEqual(baseline);
  p.midiTakeFolders.push({
    id: 'folder',
    trackId: INST,
    startBeat: 10,
    lengthBeats: 2,
    takes: ['x', 'y'].map((id) => ({ id, name: id, notes: [] })),
    compSegments: [{ id: 'seg', takeId: 'x', offsetBeats: 0, lengthBeats: 2 }],
  });
  expect(run(p, [keys], allocate)).toMatchObject({ error: { code: 'placement-conflict' } });
  p.audioAssets = [{ id: 'asset-1', availability: 'unresolved', reason: 'missing-reference' }];
  track(p, AUDIO).clips = [];
  Object.assign(p.liveLoopGrid.cells[2]!, {
    sourceStartFrame: 0,
    sourceFrameCount: 0,
    fadeInFrames: 0,
    fadeOutFrames: 0,
  });
  expect(run(p, [{ ...keys, trackId: AUDIO, cellId: 'wave' }], allocate)).toMatchObject({
    error: { code: 'empty-performance' },
  });
  expect(allocate).not.toHaveBeenCalled();
});
it('C2 rejects unrepresentable swing, clip capacity, dense loops, WAV totals and encoded overflow', () => {
  const p = setup();
  p.swing = 60;
  Object.assign(p.liveLoopGrid.cells[1]!, {
    drumEvents: [
      { id: 'one', beat: 0.25, lane: 'kick', velocity: 99 },
      { id: 'two', beat: 0.26, lane: 'snare', velocity: 99 },
    ],
  });
  expect(run(p, [{ ...keys, cellId: 'kit', trackId: DRUM }])).toMatchObject({
    error: { code: 'unrepresentable-performance' },
  });
  const q = setup();
  track(q, INST).clips = Array.from({ length: 1024 }, (_, i) => midiClip('clip' + i));
  expect(run(q)).toMatchObject({ error: { code: 'project-limit' } });
  const dense = setup();
  Object.assign(dense.liveLoopGrid.cells[0]!, { notes: Array.from({ length: 257 }, (_, i) => note('note' + i)) });
  expect(run(dense)).toMatchObject({ error: { code: 'schedule-budget' } });
  const long = setup();
  long.lengthBars = 256;
  long.lengthBeats = 1024;
  Object.assign(long.liveLoopGrid.cells[0]!, { notes: Array.from({ length: 20 }, (_, i) => note('note' + i)) });
  expect(run(long, [{ ...keys, endBeat: 1024 }])).toMatchObject({ error: { code: 'schedule-budget' } });
  let n = 0;
  expect(run(long, [{ ...keys, endBeat: 420 }], () => 'x'.repeat(4080) + n++)).toMatchObject({
    error: { code: 'project-limit' },
  });
});

it('C1 keeps authored lane precedence and reconstructs a pitch ramp at a partial cut', () => {
  const p = setup();
  Object.assign(p.liveLoopGrid.cells[0]!, {
    notes: [{ ...note('ramp'), durationBeats: 2 }],
    controlEvents: [{ id: 'bend', beat: 2, control: 'pitchBend', value: 1 }],
  });
  Object.assign(p.liveLoopGrid.cells[1]!, {
    drumEvents: [
      { id: 'early', beat: 0.5001, lane: 'kick', velocity: 95 },
      { id: 'other', beat: 0.75, lane: 'snare', velocity: 99 },
      { id: 'late', beat: 0.5, lane: 'kick', velocity: 60 },
    ],
  });
  const r = run(p, [
    { ...keys, endBeat: 9 },
    { ...keys, trackId: DRUM, cellId: 'kit', endBeat: 9 },
  ]);
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  expect(track(r.project, INST).clips.at(-1).controlPoints).toMatchObject([
    { control: 'pitchBend', beat: 1, value: 0.5 },
  ]);
  expect(track(r.project, DRUM).clips.slice(1)).toMatchObject([
    { startBeat: 8.5, drumEvents: [{ lane: 'kick', velocity: 60 }] },
    { startBeat: 8.75, drumEvents: [{ lane: 'snare', velocity: 99 }] },
  ]);
});

it('rejects a pitch bend cut across a tempo change and commits the same cut at constant tempo', () => {
  const p = setup(1);
  p.swing = 0;
  p.hiHatChoke = false;
  p.tempoMap = [{ id: 't0', beat: 0, bpm: 120 }];
  Object.assign(p.liveLoopGrid.cells[0]!, {
    notes: [{ ...note('ramp'), durationBeats: 2 }],
    controlEvents: [{ id: 'bend', beat: 2, control: 'pitchBend', value: 1 }],
  });
  const span = { ...keys, endBeat: 9 };
  const result = run(p, [span]);
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  expect(track(result.project, INST).clips.at(-1).controlPoints).toMatchObject([
    { control: 'pitchBend', beat: 1, value: 0.5 },
  ]);

  p.tempoMap.push({ id: 't1', beat: 10, bpm: 60 });
  expect(run(p, [span])).toMatchObject({ ok: true });

  p.tempoMap[1] = { id: 't1', beat: 9, bpm: 60 };
  expect(run(p, [span])).toMatchObject({
    ok: false,
    error: { code: 'unrepresentable-performance', message: '音の変化を保てません。録音を止める位置を変えてください。' },
  });
});

it('rejects a swung pitch bend whose ramp crosses a tempo change at the cut', () => {
  const p = setup(1);
  p.swing = 50;
  p.hiHatChoke = false;
  p.tempoMap = [{ id: 't0', beat: 0, bpm: 120 }, { id: 't1', beat: 9, bpm: 60 }];
  Object.assign(p.liveLoopGrid.cells[0]!, {
    notes: [{ ...note('ramp'), startBeat: 0.25, durationBeats: 1.5 }],
    controlEvents: [{ id: 'bend', beat: 1, control: 'pitchBend', value: 1 }],
  });

  expect(run(p, [{ ...keys, endBeat: 9 }])).toMatchObject({
    ok: false,
    error: { code: 'unrepresentable-performance', message: '音の変化を保てません。録音を止める位置を変えてください。' },
  });
});

it('C2 protects audio take windows and allows exact adjacency', () => {
  const p = setup();
  p.audioTakeFolders = [
    {
      id: 'audio-folder',
      trackId: AUDIO,
      startBeat: 8,
      lengthBeats: 1,
      crossfadeMs: 0,
      takes: ['x', 'y'].map((id) => ({
        id,
        audioAssetId: 'asset-1',
        offsetBeats: 0,
        lengthBeats: 1,
        sourceStartFrame: 0,
        sourceFrameCount: 48000,
        fadeInFrames: 0,
        fadeOutFrames: 0,
        gainDb: 0,
      })),
      compSegments: [{ id: 'comp', takeId: 'x', offsetBeats: 0, lengthBeats: 1 }],
    },
  ];
  const span = { ...keys, trackId: AUDIO, cellId: 'wave' };
  expect(run(p, [span])).toMatchObject({ error: { code: 'placement-conflict' } });
  expect(run(p, [{ ...span, startBeat: 9 }])).toMatchObject({ ok: true });
});

it.each([false, true])('freezes live drum draws before re-keying (choke %s)', (hiHatChoke) => {
  const p = createEmptyProject();
  p.hiHatChoke = hiHatChoke;
  const t = p.tracks.find((t) => t.type === 'drum')!;
  p.audioRouting.outputs.find((o) => o.sourceTrackId === t.id)!.sourceTrackId = 'D';
  t.id = 'D';
  t.clips = [];
  p.liveLoopGrid = {
    ...setup().liveLoopGrid,
    cells: [{
      id: 'kit', trackId: 'D', sceneId: 'scene', lengthBeats: 2, loop: true,
      drumEvents: [{ id: 'e', beat: 0, lane: 'kick', velocity: 80, probability: 0.5 }],
    }],
  };
  const span = { cellId: 'kit', trackId: 'D', startBeat: 0, endBeat: 4 };
  const allocate = vi.fn((kind: string) => kind + '1');
  const result = run(p, [span], allocate);
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  expect(track(result.project, 'D').clips).toMatchObject([{
    id: 'clip1', startBeat: 0, drumEvents: [{ id: 'hit1', probability: 1 }],
  }]);
  expect(run(p, [{ ...span, startBeat: 2 }], allocate)).toMatchObject({ error: { code: 'empty-performance' } });
  expect(allocate).toHaveBeenCalledTimes(2);
});

it.each([false, true])('rejects a cut that would gate a note twice (choke %s)', (hiHatChoke) => {
  const p = setup(0.5);
  p.hiHatChoke = hiHatChoke;
  const allocate = vi.fn(() => 'unused');
  const span = { ...keys, endBeat: 9 };
  // The pedal holds the short authored note through the full two-beat cycle.
  expect(run(p, [span], allocate)).toMatchObject({ error: { code: 'unrepresentable-performance' } });
  Object.assign(p.liveLoopGrid.cells[0]!, {
    notes: [{ ...note('n'), durationBeats: 2, articulationId: 'art' }], controlEvents: [],
  });
  expect(run(p, [span], allocate)).toMatchObject({ error: { code: 'unrepresentable-performance' } });
  expect(allocate).not.toHaveBeenCalled();
  expect(run(p, [{ ...keys, endBeat: 10 }])).toMatchObject({ ok: true });
});

it.each([false, true])('preserves the pitch ramp on a shortened articulation gate (choke %s)', (hiHatChoke) => {
  const p = setup(0.5);
  p.swing = 0;
  p.hiHatChoke = hiHatChoke;
  const target = p.tracks.find((t) => t.id === INST)!;
  const cell = {
    id: keys.cellId, trackId: INST, sceneId: 'scene', lengthBeats: 2, loop: true,
    notes: [{ ...note('n'), articulationId: 'art' }],
    controlEvents: [{ id: 'bend', beat: 1, control: 'pitchBend' as const, value: 1 }],
  };
  p.liveLoopGrid.cells = [cell];
  const span = { ...keys, endBeat: 9.5 };
  const cycle = liveLoopCycleAt(cell, span.startBeat, p.lengthBeats, 0);
  const clips = projectLiveLoopCycle(indexLiveLoopCell(cell), cycle);
  const liveEvents = buildScheduleEvents({ ...p, tracks: [{ ...target, clips }] });
  expect(liveEvents).toMatchObject([{
    beat: 8,
    payload: {
      performance: { durationBeats: 0.5 },
      midiExpression: { pitchBendCurve: [{ offsetBeats: 0.5, cents: 100 }] },
    },
  }]);

  const result = run(p, [span]);
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  const committedEvents = buildScheduleEvents(result.project).filter(({ beat, payload }) =>
    typeof payload === 'object' && payload !== null && 'trackId' in payload && payload.trackId === INST && beat >= span.startBeat && beat < span.endBeat,
  );
  expect(committedEvents).toEqual(liveEvents);
});

it('rejects a cut that loses the pitch ramp created by the song end at unity gate', () => {
  const p = setup(1);
  p.lengthBeats = 16;
  p.swing = 0;
  p.hiHatChoke = false;
  const first = { ...note('a'), startBeat: 0, durationBeats: 1.5, articulationId: 'art' };
  p.liveLoopGrid.cells = [{
    id: keys.cellId, trackId: INST, sceneId: 'scene', lengthBeats: 2, loop: true,
    notes: [first, { ...note('b'), pitch: first.pitch + 1, startBeat: 1, durationBeats: 1 }],
    controlEvents: [{ id: 'bend', beat: 2, control: 'pitchBend', value: 1 }],
  }];

  expect(run(p, [{ ...keys, startBeat: 14.5, endBeat: 15 }])).toMatchObject({
    ok: false,
    error: { code: 'unrepresentable-performance' },
  });
});

it('rejects a cut that drops a pitch ramp on an articulation-extended note', () => {
  const p = setup();
  p.swing = 0;
  p.hiHatChoke = false;
  const target = p.tracks.find((t) => t.id === INST)!;
  const bend = { id: 'bend', beat: 1.5, control: 'pitchBend' as const, value: 1 };
  const cell = {
    id: keys.cellId, trackId: INST, sceneId: 'scene', lengthBeats: 2, loop: true,
    notes: [{ ...note('n'), articulationId: 'art' }], controlEvents: [bend],
  };
  p.liveLoopGrid.cells = [cell];
  const cycle = liveLoopCycleAt(cell, keys.startBeat, p.lengthBeats, 0);
  const clips = projectLiveLoopCycle(indexLiveLoopCell(cell), cycle);
  expect(buildScheduleEvents({ ...p, tracks: [{ ...target, clips }] })).toMatchObject([{
    beat: 8,
    payload: {
      performance: { durationBeats: 1.5 },
      midiExpression: { pitchBendCurve: [{ offsetBeats: 1.5, cents: 200 }] },
    },
  }]);

  const span = { ...keys, endBeat: 9.25 };
  expect(run(p, [span])).toMatchObject({ ok: false, error: { code: 'unrepresentable-performance' } });
  bend.beat = 1.75;
  expect(run(p, [span])).toMatchObject({ ok: true });
});

it('rejects a cut that drops a pitch ramp on a tick-extended note', () => {
  const p = setup(1);
  p.swing = 0;
  p.hiHatChoke = true;
  const target = p.tracks.find((t) => t.id === INST)!;
  const cell = {
    id: keys.cellId, trackId: INST, sceneId: 'scene', lengthBeats: 2, loop: true,
    notes: [{ ...note('n'), startBeat: 0.0009, durationBeats: 1.0003, articulationId: 'art' }],
    controlEvents: [{ id: 'bend', beat: 1.0018, control: 'pitchBend' as const, value: 1 }],
  };
  p.liveLoopGrid.cells = [cell];
  const cycle = liveLoopCycleAt(cell, keys.startBeat, p.lengthBeats, 0);
  const clips = projectLiveLoopCycle(indexLiveLoopCell(cell), cycle);
  expect(buildScheduleEvents({ ...p, tracks: [{ ...target, clips }] })).toMatchObject([{
    beat: 8,
    payload: {
      durationBeats: 481 / 480,
      midiExpression: { pitchBendCurve: [{ cents: 200 }] },
    },
  }]);

  expect(run(p, [{ ...keys, endBeat: 9 }])).toMatchObject({
    ok: false, error: { code: 'unrepresentable-performance' },
  });
});

it('preserves the winning same-beat expression with canonically equivalent control IDs', () => {
  const p = setup(1);
  const controlEvents = [
    { id: 'z', beat: 0, control: 'expression' as const, value: 1 },
    { id: 'a', beat: 0, control: 'expression' as const, value: 0 },
  ];
  p.liveLoopGrid.cells = [{ ...p.liveLoopGrid.cells[0]!, controlEvents }];
  const liveValue = evaluateMidiControlAtBeat(controlEvents, 'expression', 0);
  expect(liveValue).toBe(1);

  const controlIds = ['é', 'e\u0301'];
  const result = run(p, [{ ...keys, endBeat: 10 }], (kind) =>
    kind === 'control' ? controlIds.shift()! : `committed-${kind}`,
  );
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  const committed = result.project.tracks.find((t) => t.id === INST)!.clips.at(-1)!;
  expect(evaluateMidiControlAtBeat(committed.controlPoints, 'expression', 0)).toBe(liveValue);
});

it('keeps authored drum clip order and same-tick kick precedence after commit', () => {
  const p = setup();
  p.swing = 0;
  p.hiHatChoke = true;
  const target = p.tracks.find((t) => t.id === DRUM)!;
  target.clips = [
    {
      id: 'clip-at-1', trackId: DRUM, type: 'drum', startBeat: 1, lengthBeats: 1, loop: false,
      drumEvents: [{ id: 'kick-120', stepIndex: 0, lane: 'kick', velocity: 120 }],
    },
    {
      id: 'clip-at-0', trackId: DRUM, type: 'drum', startBeat: 0, lengthBeats: 2, loop: false,
      drumEvents: [{ id: 'kick-20', stepIndex: 4, lane: 'kick', velocity: 20 }],
    },
  ];
  Object.assign(p.liveLoopGrid.cells[1]!, { drumEvents: [{ id: 'live-kick', beat: 0, lane: 'kick', velocity: 80 }] });
  const drumsAtOne = (project: Project) => buildScheduleEvents({
    ...project, tracks: project.tracks.filter((t) => t.id === DRUM),
  }).filter(({ beat }) => beat === 1);
  const winningKick = [{ payload: { kind: 'drum', lane: 'kick', velocity: 20 } }];
  expect(drumsAtOne(p)).toMatchObject(winningKick);

  const result = run(p, [{ ...keys, cellId: 'kit', trackId: DRUM, endBeat: 10 }]);
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  expect(track(result.project, DRUM).clips).toMatchObject([
    { id: 'clip-at-1', startBeat: 1 }, { id: 'clip-at-0', startBeat: 0 }, { startBeat: 8 },
  ]);
  expect(drumsAtOne(result.project)).toMatchObject(winningKick);
});

it('does not revive an earlier lane hit when the winning draw is silent', () => {
  const p = setup();
  Object.assign(p.liveLoopGrid.cells[1]!, {
    drumEvents: [
      { id: 'first', beat: 0.0001, lane: 'kick', velocity: 90 },
      { id: 'e', beat: 0, lane: 'kick', velocity: 80, probability: 0.5 },
    ],
  });
  expect(run(p, [{ ...keys, trackId: DRUM, cellId: 'kit', endBeat: 9 }])).toMatchObject({
    error: { code: 'empty-performance' },
  });
});

it('keeps only the fades that finish before the recorded audio cut', () => {
  const p = setup();
  const audio = p.liveLoopGrid.cells[2]!;
  Object.assign(audio, { sourceStartFrame: 0, sourceFrameCount: 48000, fadeInFrames: 12000, fadeOutFrames: 24000 });
  const span = { ...keys, cellId: 'wave', trackId: AUDIO, endBeat: 9 };
  const result = run(p, [span]);
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  expect(track(result.project, AUDIO).clips.at(-1)).toMatchObject({
    sourceFrameCount: 24000, fadeInFrames: 12000, fadeOutFrames: 0,
  });
  for (const endBeat of [8.25, 9.5]) {
    expect(run(p, [{ ...span, endBeat }])).toMatchObject({ error: { code: 'unrepresentable-performance' } });
  }
  expect(run(p, [{ ...span, endBeat: 8.5 }])).toMatchObject({ ok: true });
  expect(run(p, [{ ...span, endBeat: 10 }])).toMatchObject({ ok: true });
});

it('rejects a recorded cut that rounds onto a MIDI onset that played live', () => {
  const p = setup();
  p.swing = 50;
  const second = { ...note('second'), startBeat: 0.25, durationBeats: 0.25, pitch: 64 };
  Object.assign(p.liveLoopGrid.cells[0]!, { notes: [{ ...note('first'), durationBeats: 0.125 }, second], controlEvents: [] });
  const endBeat = 8.3759;
  const onset = keys.startBeat + second.startBeat;
  expect(beatTick(endBeat)).toBe(4020);
  expect(resolveGrooveNoteSpan(p, onset, second.durationBeats, 10)).toMatchObject({ onsetTick: 4020 });
  expect(resolveGrooveNoteSpan(p, onset, endBeat - onset, endBeat)).toBeNull();
  expect(run(p, [{ ...keys, endBeat }])).toMatchObject({ error: { code: 'unrepresentable-performance' } });
  expect(run(p, [{ ...keys, endBeat: 8.375 }])).toMatchObject({ ok: true });
});

it('rejects a full resolved MIDI cycle whose first onset rounds before launch', () => {
  const p = setup();
  p.hiHatChoke = true;
  Object.assign(p.liveLoopGrid.cells[0]!, {
    lengthBeats: 1, notes: [{ ...note('first'), durationBeats: 0.25 }], controlEvents: [],
  });
  const startBeat = 8.0005;
  expect(run(p, [{ ...keys, startBeat, endBeat: startBeat + 1 }])).toMatchObject({
    error: { code: 'unrepresentable-performance' },
  });
});

it.each([
  { loop: false, lengthBeats: 1.0015, endBeat: 1.0015 },
  { loop: true, lengthBeats: 2, endBeat: 3.0015 },
])('rejects a resolved MIDI gate rounded past the stop at $endBeat', ({ loop, lengthBeats, endBeat }) => {
  const p = setup();
  p.swing = 0;
  p.hiHatChoke = true;
  track(p, INST).clips = [];
  Object.assign(p.liveLoopGrid.cells[0]!, {
    lengthBeats, loop, notes: [{ ...note('held'), durationBeats: lengthBeats }], controlEvents: [],
  });
  expect(run(p, [{ ...keys, startBeat: 0, endBeat }])).toMatchObject({
    error: { code: 'unrepresentable-performance' },
  });
});

it('preserves a note cut at its minimum duration within a MIDI prefix', () => {
  const p = setup();
  p.swing = 0;
  p.hiHatChoke = false;
  track(p, INST).clips = [];
  Object.assign(p.liveLoopGrid.cells[0]!, {
    lengthBeats: 2, notes: [{ ...note('held'), startBeat: 1, durationBeats: 1 }], controlEvents: [],
  });
  const min = MIN_EVENT_DURATION_BEATS;
  const span = { ...keys, startBeat: 0, endBeat: 1 + min };
  const result = run(p, [span]);
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  expect(track(result.project, INST).clips).toMatchObject([{
    startBeat: 0, lengthBeats: span.endBeat, notes: [{ startBeat: 1, durationBeats: min }],
  }]);
  expect(encodeProjectJson(result.project).ok).toBe(true);
  expect(run(p, [{ ...span, endBeat: 1 + min / 2 }])).toMatchObject({
    error: { code: 'unrepresentable-performance' },
  });
});

it.each([0.25, 0.2])('commits a minimum MIDI gate at local beat %s after a non-zero launch', (offset) => {
  const p = setup();
  p.swing = 0;
  p.hiHatChoke = false;
  track(p, INST).clips = [];
  Object.assign(p.liveLoopGrid.cells[0]!, {
    lengthBeats: 2, notes: [{ ...note('held'), startBeat: offset, durationBeats: 1 }], controlEvents: [],
  });
  const startBeat = 1;
  const onset = startBeat + offset;
  const min = MIN_EVENT_DURATION_BEATS;
  const span = { ...keys, startBeat, endBeat: onset + min };
  const result = run(p, [span]);
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  expect(track(result.project, INST).clips).toMatchObject([{
    startBeat, notes: [{ startBeat: offset, durationBeats: min }],
  }]);
  expect(encodeProjectJson(result.project).ok).toBe(true);
  expect(run(p, [{ ...span, endBeat: onset + min / 2 }])).toMatchObject({
    error: { code: 'unrepresentable-performance' },
  });
});

it('excludes a MIDI note exactly at the absolute stop beat', () => {
  const p = createEmptyProject();
  p.hiHatChoke = false;
  const target = p.tracks[1]!;
  const first = { ...note('first'), startBeat: 0, durationBeats: 0.05 };
  const second = { ...note('second'), pitch: first.pitch + 1, startBeat: 0.1, durationBeats: 1 };
  const cell = { id: 'keys', trackId: target.id, sceneId: 'scene', loop: true, lengthBeats: 2, notes: [first, second] };
  p.liveLoopGrid.scenes = [{ id: 'scene', name: 'A', launchQuantize: 'none' }];
  p.liveLoopGrid.cells = [cell];
  const span = { ...keys, trackId: target.id, startBeat: 1, endBeat: 1.1 };
  const cycle = liveLoopCycleAt(cell, span.startBeat, p.lengthBeats, 0);
  const clips = projectLiveLoopCycle(indexLiveLoopCell(cell), cycle);
  const liveEvents = buildScheduleEvents({ ...p, tracks: [{ ...target, clips }] });
  expect(liveEvents.map(({ beat }) => beat)).toEqual([span.startBeat, span.endBeat]);

  const result = run(p, [span]);
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  const committed = result.project.tracks[1]!.clips;
  expect(committed).toHaveLength(1);
  expect(committed[0]!.notes).toEqual([{ ...first, id: expect.any(String) }]);
  expect(encodeProjectJson(result.project).ok).toBe(true);
  expect(buildScheduleEvents(result.project)).toEqual(liveEvents.filter(({ beat }) => beat < span.endBeat));

  second.startBeat -= 1 / 1920;
  expect(run(p, [span])).toMatchObject({ ok: false, error: { code: 'unrepresentable-performance' } });
});

it.each([
  { lengthBeats: 1, endBeat: 14.000000000000002, liveBeats: [13, 14] },
  { lengthBeats: 0.9999999995, endBeat: 14, liveBeats: [13, 13.9999999995] },
  { lengthBeats: 1, endBeat: 14, liveBeats: [13] },
])('commits only representable drum cycles of length $lengthBeats stopped at $endBeat', ({ lengthBeats, endBeat, liveBeats }) => {
  const p = setup();
  p.swing = 0;
  p.hiHatChoke = false;
  const target = p.tracks.find((t) => t.id === DRUM)!;
  target.clips = [];
  const cell = {
    id: 'kit', trackId: DRUM, sceneId: 'scene', loop: true, lengthBeats,
    drumEvents: [{ id: 'kick', beat: 0, lane: 'kick' as const, velocity: 80 }],
  };
  p.liveLoopGrid.cells = [cell];
  const span = { cellId: cell.id, trackId: DRUM, startBeat: 13, endBeat };
  const source = indexLiveLoopCell(cell);
  const clips = [...liveLoopCycles(cell, span.startBeat, p.lengthBeats, span.startBeat, endBeat)]
    .flatMap((cycle) => projectLiveLoopCycle(source, cycle));
  const liveEvents = buildScheduleEvents({ ...p, tracks: [{ ...target, clips }] });
  expect(liveEvents.map(({ beat }) => beat)).toEqual(liveBeats);

  const result = run(p, [span]);
  if (liveBeats.length > 1) {
    expect(result).toMatchObject({ ok: false, error: { code: 'unrepresentable-performance' } });
  } else {
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    const drumTracks = result.project.tracks.filter((t) => t.id === DRUM);
    const committedEvents = buildScheduleEvents({ ...result.project, tracks: drumTracks });
    expect(committedEvents.map(({ beat }) => beat)).toEqual(liveBeats);
  }
});

it.each([1, 2])('commits %s full minimum-length cycles for MIDI, drums and audio', (cycles) => {
  const p = setup();
  p.hiHatChoke = false;
  const lengthBeats = MIN_EVENT_DURATION_BEATS;
  Object.assign(p.liveLoopGrid.cells[0]!, {
    lengthBeats, notes: [{ ...note('short'), durationBeats: lengthBeats }], controlEvents: [],
  });
  Object.assign(p.liveLoopGrid.cells[1]!, {
    lengthBeats, drumEvents: [{ id: 'short-hit', beat: 0, lane: 'kick', velocity: 80 }],
  });
  Object.assign(p.liveLoopGrid.cells[2]!, {
    lengthBeats, sourceFrameCount: 25, fadeInFrames: 0, fadeOutFrames: 0,
  });
  const spans = p.liveLoopGrid.cells.map(({ id, trackId }) => ({
    cellId: id, trackId, startBeat: 8, endBeat: 8 + cycles * lengthBeats,
  }));
  const result = run(p, spans);
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  expect(encodeProjectJson(result.project).ok).toBe(true);
  for (const { trackId } of spans) {
    const clips = result.project.tracks.find((t) => t.id === trackId)!.clips.filter((c) => c.startBeat >= 8);
    expect(clips).toMatchObject(
      Array.from({ length: cycles }, (_, i) => ({ startBeat: 8 + i * lengthBeats, lengthBeats })),
    );
    if (cycles === 2) expect(clips[0]!.startBeat + clips[0]!.lengthBeats).toBe(clips[1]!.startBeat);
  }
});

it('rejects a one-ULP overlap between minimum-length MIDI cycles before allocating IDs', () => {
  const p = setup();
  p.hiHatChoke = false;
  const min = MIN_EVENT_DURATION_BEATS;
  Object.assign(p.liveLoopGrid.cells[0]!, {
    lengthBeats: min, notes: [{ ...note('short'), durationBeats: min }], controlEvents: [],
  });
  const baseline = structuredClone(p);
  let serial = 0;
  const allocate = vi.fn((kind: string) => `commit-${kind}-${serial++}`);
  const span = { ...keys, endBeat: keys.startBeat + 3 * min };
  expect(run(p, [span], allocate)).toMatchObject({ ok: false, error: { code: 'unrepresentable-performance' } });

  const boundary = keys.startBeat + 2 * min;
  expect(run(p, [{ ...span, endBeat: boundary }, { ...span, startBeat: boundary }], allocate)).toMatchObject({
    ok: false, error: { code: 'placement-conflict' },
  });
  expect(allocate).not.toHaveBeenCalled();
  expect(p).toEqual(baseline);
});

it('commits a minimum-length prefix and rejects genuinely shorter spans and cycles', () => {
  const p = setup();
  p.hiHatChoke = false;
  const min = MIN_EVENT_DURATION_BEATS;
  const startBeat = 1;
  track(p, INST).clips = [];
  Object.assign(p.liveLoopGrid.cells[0]!, {
    lengthBeats: 2 * min, notes: [{ ...note('short'), durationBeats: 2 * min }], controlEvents: [],
  });
  const result = run(p, [{ ...keys, startBeat, endBeat: startBeat + min }]);
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  expect(track(result.project, INST).clips.at(-1)).toMatchObject({
    lengthBeats: min, notes: [{ durationBeats: min }],
  });
  for (const length of [min / 2, min - 1e-10, 2.5 * min]) {
    expect(run(p, [{ ...keys, startBeat, endBeat: startBeat + length }])).toMatchObject({
      error: { code: 'unrepresentable-performance' },
    });
  }
});
