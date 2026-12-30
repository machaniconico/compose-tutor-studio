import { expect, it, vi } from 'vitest';
import {
  addMidiClipToTakeFolder, buildNoteMidiExpression, compileExpression, createEmptyProject, createMidiClip, decodeProject, deleteMidiTakeFolder,
  deleteUnusedMidiTake, duplicateMidiTake, evaluateMidiControlAtBeat, encodeProjectJson, flattenMidiTakeFolder,
  groupMidiClipsIntoTakeFolder as group, midiCompInputs, MIN_EVENT_DURATION_BEATS as min,
  MAX_CLIPS_PER_TRACK, MAX_MIDI_CONTROL_POINTS_PER_CLIP, resolveSustainedNotes,
  moveMidiCompBoundary, paintMidiCompRange, preflightScheduleEventBudget, retainWavSources, selectMidiTake,
  cutSwingOverlaps, PPQ, resolveGrooveNoteSpan,
  WAV_SCHEDULE_EVENT_BUDGET, type DrumLane, type MidiTakeFolder, type V15Result,
} from '../src';
import { compSwingGates } from '../src/midi-comp-projection';

function ok<T>(result: V15Result<T>) {
  if (!result.ok) throw Error(JSON.stringify(result.error));
  return result;
}
const failure = (code: string) => ({ ok: false, error: { code } });
const note = { pitch: 64, velocity: 80, durationBeats: 1, startBeat: 0, expression: { pressure: 0 } };
const control = { control: 'expression' as const, beat: 0, value: 0 };
function fixture(drum = false) {
  const p = createEmptyProject({ lengthBars: 2 });
  const t = p.tracks[drum ? 3 : 1]!;
  const template = t.clips[0]!;
  const clipIds = ['c0','c1','c2'];
  t.clips = clipIds.map(id => drum ? { ...template, id,
    drumGroove: { seed: 1, swing: 0, humanizeVelocity: 0, probability: 0.3 },
    drumEvents: [{ id: id+'h', lane: id === 'c2' ? 'clap' : 'kick', stepIndex: 0, velocity: 100, probability: 0 },
      { id: id+'s', lane: id === 'c2' ? 'perc' : 'snare', stepIndex: 20, velocity: 90 }] }
    : { ...template, id, notes: [{ ...note, id: id+'n', pitch: id === 'c2' ? 67 : note.pitch, articulationId: 'art' }],
      controlPoints: [{ ...control, id: id+'cc' }] });
  if (!drum) p.expressionMaps = [{ id: 'map', name: 'Map', trackId: t.id,
    articulations: [{ id: 'art', name: 'Art', shortName: 'A' }] }];
  return { p, t, clipIds: clipIds.slice(0,2) };
}
function packed() {
  const { p, clipIds } = fixture();
  const { project, folderId, takeIds } = ok(group(p,{ clipIds }));
  const f = project.midiTakeFolders[0]!;
  return { project, f, folderId, a: { folderId, takeId: takeIds[0]! }, b: { folderId, takeId: takeIds[1]! } };
}

it.each([4, 8])('S5 preserves every CC64 point at right beat %s and the resolved note duration', right => {
  const { p, t, clipIds } = fixture();
  t.clips = t.clips.slice(0, 2);
  for (const clip of t.clips) {
    clip.controlPoints = [
      { id: clip.id + '-down', control: 'sustain', beat: 0, value: 1 },
      { id: clip.id + '-z', control: 'sustain', beat: right, value: 1 },
      { id: clip.id + '-a', control: 'sustain', beat: right, value: 0 },
    ];
  }
  const source = t.clips[0]!;
  const { project, folderId, takeIds } = ok(group(p, { clipIds }));
  const comp = right === 8 ? project : ok(paintMidiCompRange(project, {
    folderId, takeId: takeIds[1]!, startBeat: right, endBeat: 8,
  })).project;
  const flat = ok(flattenMidiTakeFolder(comp, { folderId })).project;
  const clip = flat.tracks[1]!.clips[0]!;
  expect(clip.lengthBeats).toBe(right);
  expect(clip.controlPoints).toEqual(source.controlPoints);
  expect(resolveSustainedNotes(clip.notes!, clip.controlPoints, clip.lengthBeats)[0]?.durationBeats).toBe(right);
  expect(encodeProjectJson(flat)).toMatchObject({ ok: true });
});

it.each([false, true])('S5 retains controller data across segments (has notes=%s)', hasNotes => {
  const { p, t, clipIds } = fixture();
  t.clips = t.clips.slice(0, 2);
  const [first, second] = t.clips;
  if (!hasNotes) first!.notes = [];
  second!.notes = [];
  first!.controlPoints = [{ ...control, id: 'first-cc', beat: 1, value: 0.5 }];
  second!.controlPoints = [{ ...control, id: 'second-cc', beat: 5, value: 0.75 }];
  const { project, folderId, takeIds } = ok(group(p, { clipIds }));
  const comp = ok(paintMidiCompRange(project, {
    folderId, takeId: takeIds[1]!, startBeat: 4, endBeat: 8,
  })).project;
  const flat = ok(flattenMidiTakeFolder(comp, { folderId })).project;
  const clips = flat.tracks[1]!.clips;
  expect(clips).toMatchObject([
    { startBeat: 0, lengthBeats: 4, controlPoints: first!.controlPoints },
    { startBeat: 4, lengthBeats: 4, notes: [], controlPoints: [{ ...second!.controlPoints[0], beat: 1 }] },
  ]);
  expect(clips[0]!.notes).toHaveLength(hasNotes ? 1 : 0);
  expect(encodeProjectJson(flat)).toMatchObject({ ok: true });
});

it('S5 counts endpoint CC64 points and controller-only clips at their v16 limits', () => {
  const { p, t, clipIds } = fixture();
  t.clips = t.clips.slice(0, 2);
  for (const clip of t.clips) {
    clip.notes = [];
    clip.controlPoints = Array.from({ length: MAX_MIDI_CONTROL_POINTS_PER_CLIP }, (_, i) => ({
      id: clip.id + '-pedal-' + i, control: 'sustain', beat: clip.id === clipIds[0] ? 4 : 8, value: 0,
    }));
  }
  const { project, folderId, takeIds } = ok(group(p, { clipIds }));
  const comp = ok(paintMidiCompRange(project, {
    folderId, takeId: takeIds[1]!, startBeat: 4, endBeat: 8,
  })).project;
  const track = comp.tracks[1]!;
  track.clips = Array.from({ length: MAX_CLIPS_PER_TRACK - 2 }, () => createMidiClip(track.id, 0, 1));
  const flat = ok(flattenMidiTakeFolder(comp, { folderId })).project;
  const clips = flat.tracks[1]!.clips;
  expect(clips).toHaveLength(MAX_CLIPS_PER_TRACK);
  expect(clips.at(-2)!.controlPoints).toEqual(t.clips[0]!.controlPoints);
  expect(clips.at(-1)!.controlPoints).toEqual(t.clips[1]!.controlPoints!.map(point => ({ ...point, beat: 4 })));
  expect(encodeProjectJson(flat)).toMatchObject({ ok: true });
  track.clips.push(createMidiClip(track.id, 0, 1));
  expect(flattenMidiTakeFolder(comp, { folderId })).toMatchObject(failure('project-limit'));
  clips.at(-1)!.controlPoints!.push({ ...control, id: 'one-cc-too-many' });
  expect(encodeProjectJson(flat)).toMatchObject({ ok: false });
});

it.each([false,true])('D1 consumes only selected clips, copies independent events and protects active takes (drums=%s)', drum => {
  const { p, t, clipIds } = fixture(drum);
  if (drum) {
    p.timeSignatureMap.push({ id: 'meter', beat: 4, numerator: 4, denominator: 8 });
    p.lengthBars = 3;
  }
  const before = structuredClone(p);
  const { project, folderId, takeIds } = ok(group(p,{ clipIds, preferredClipId: 'c1' }));
  expect(p).toEqual(before);
  expect(project.tracks.find(x => x.id === t.id)!.clips.map(c => c.id)).toEqual(['c2']);
  const f = project.midiTakeFolders[0]!;
  const source = f.takes[1]!;
  expect(f.compSegments[0]!.takeId).toBe(takeIds[1]);
  if ('notes' in source) {
    expect(source.notes[0]).toMatchObject({ articulationId: 'art', expression: { pressure: 0 } });
    expect(source.controlEvents![0]!.value).toBe(0);
  } else expect(source.drumEvents).toMatchObject([{ probability: 0 }, { beat: 4.5, probability: 0.3 }]);
  const target = { folderId, takeId: source.id };
  expect(deleteUnusedMidiTake(project,target)).toMatchObject(failure('midi-take-in-use'));
  expect(deleteUnusedMidiTake(project,{ folderId,takeId: takeIds[0]! })).toMatchObject(failure('midi-take-minimum'));
  const added = ok(addMidiClipToTakeFolder(project,{ folderId, clipId: 'c2' }));
  const copy = ok(duplicateMidiTake(added.project,target));
  const last = copy.project.midiTakeFolders[0]!.takes.at(-1)!;
  expect(last.name).toBe('テイク 2のコピー');
  if ('notes' in last && 'notes' in source) {
    expect(last.notes[0]!.id).not.toBe(source.notes[0]!.id);
    expect(last.notes[0]!.expression).not.toBe(source.notes[0]!.expression);
    expect(last.controlEvents![0]!.id).not.toBe(source.controlEvents![0]!.id);
  }
  const selected = ok(selectMidiTake(copy.project,{ folderId, takeId: copy.takeId }));
  const removed = ok(deleteUnusedMidiTake(selected.project,target));
  expect(removed.project.midiTakeFolders[0]!.takes).toHaveLength(3);
  expect(ok(deleteMidiTakeFolder(removed.project,{ folderId })).project.midiTakeFolders).toEqual([]);
});

it.each([
  { name: 'choke', choke: true, swing: 0, reject: true },
  { name: 'project swing', choke: false, swing: 20, reject: true },
  { name: 'legacy playback', choke: false, swing: 0, reject: false },
])('S5 protects a later unselected kick in $name mode', ({ choke, swing, reject }) => {
  const { p, t, clipIds } = fixture(true);
  p.hiHatChoke = choke;
  p.swing = swing;
  const [a, b, c] = t.clips;
  for (const clip of [a!, b!, c!]) {
    clip.drumEvents = [{ id: clip.id + '-kick', lane: 'kick', stepIndex: swing ? 1 : 0, velocity: 90,
      probability: clip === c ? 1 : 0 }];
  }
  const original = structuredClone(p);
  const input = { clipIds, preferredClipId: a!.id };
  const idFactory = vi.fn((kind: string) => `packed-${kind}`);
  if (reject) {
    expect(group(p, input, { idFactory })).toMatchObject(failure('midi-pack-onset-conflict'));
    expect(idFactory).not.toHaveBeenCalled();
  } else {
    expect(ok(group(p, input)).removedClipIds).toEqual(clipIds);
  }
  expect(p).toEqual(original);
  expect(ok(group(p, { clipIds: [...clipIds, c!.id] })).project.tracks[3]!.clips).toEqual([]);

  t.clips = [c!, a!, b!];
  expect(ok(group(p, input)).project.tracks[3]!.clips).toEqual([c]);
  t.clips = [a!, c!, b!];
  expect(ok(group(p, { clipIds, preferredClipId: b!.id })).project.tracks[3]!.clips).toEqual([c]);
  t.clips = [a!, b!, c!];
  c!.drumEvents![0]!.stepIndex++;
  expect(ok(group(p, input)).project.tracks[3]!.clips).toEqual([c]);
});

it('S5 checks same-pitch note ties at the resolved tick, including linked loop occurrences', () => {
  const { p, t, clipIds } = fixture();
  const [a, , source] = t.clips;
  p.hiHatChoke = true;
  a!.notes![0]!.startBeat = 1.0001;
  source!.startBeat = 4;
  source!.lengthBeats = 4;
  source!.notes![0]!.pitch = note.pitch;
  t.clips.push({ id: 'linked-loop', trackId: t.id, type: 'midi', aliasOf: source!.id,
    startBeat: 0, lengthBeats: source!.lengthBeats, loop: true });
  expect(group(p, { clipIds })).toMatchObject(failure('midi-pack-onset-conflict'));
  source!.notes![0]!.pitch++;
  expect(ok(group(p, { clipIds })).project.tracks[1]!.clips).toEqual(t.clips.slice(2));
});

it.each(['instrument', 'drum'] as const)('S5 packs the preferred %s clip ahead of an existing folder', kind => {
  const p = createEmptyProject({ lengthBars: 2 });
  p.swing = 60;
  const trackIndex = kind === 'drum' ? 3 : 1;
  const track = p.tracks[trackIndex]!;
  const template = track.clips[0]!;
  track.clips = ['D', 'C', 'B', 'A'].map(id => {
    const clip = { ...template, id, lengthBeats: id === 'A' || id === 'B' ? 4 : 8 };
    if (kind === 'drum') {
      return { ...clip, drumEvents: id === 'A' || id === 'C'
        ? [{ id: `${id}-kick`, lane: 'kick', stepIndex: 1, velocity: id === 'A' ? 70 : 90 }]
        : [] };
    }
    return { ...clip, notes: id === 'A' ? [{ ...note, id: 'x', startBeat: 0.25, durationBeats: 0.25, velocity: 70 }]
      : id === 'C' ? [
        { ...note, id: 'y', startBeat: 0.25, durationBeats: 0.25, velocity: 90 },
        { ...note, id: 'z', startBeat: 0.5, durationBeats: 0.25, velocity: 100 },
      ] : [] };
  });
  const first = ok(group(p, { clipIds: ['A', 'B'] }));
  const input = { clipIds: ['C', 'D'] };
  const second = ok(group(first.project, input));
  expect(second.project.midiTakeFolders.map(f => f.id)).toEqual([second.folderId, first.folderId]);
  expect(second.project.tracks[trackIndex]!.clips).toEqual([]);

  const later = { ...track.clips[3]!, id: 'E' };
  if (kind === 'drum') later.drumEvents = [{ ...later.drumEvents![0]!, id: 'E-kick' }];
  else later.notes = [{ ...later.notes![0]!, id: 'E-note' }];
  first.project.tracks[trackIndex]!.clips.push(later);
  if (kind === 'drum') {
    expect(ok(group(first.project, input)).project.tracks[trackIndex]!.clips).toEqual([later]);
    expect(group({ ...first.project, midiTakeFolders: [] }, input)).toMatchObject(failure('midi-pack-onset-conflict'));
  } else {
    expect(group(first.project, input)).toMatchObject(failure('midi-pack-onset-conflict'));
  }
});

it('D1 rejects unsupported placements, links, automation and invalid selections atomically', () => {
  const { p,t,clipIds } = fixture();
  const reject = (code: string, selection = clipIds) => {
    const before = structuredClone(p);
    expect(group(p,{ clipIds: selection })).toMatchObject(failure(code));
    expect(p).toEqual(before);
  };
  reject('invalid-clip-selection',['c1','c1']);
  reject('invalid-clip-selection',['c1']);
  reject('clip-not-found',['c1','absent']);
  reject('clip-window-mismatch',['c1',p.tracks[3]!.clips[0]!.id]);
  expect(group(p,{clipIds,preferredClipId:'c2'})).toMatchObject(failure('invalid-clip-selection'));
  t.clips[0]!.loop = true;
  reject('ineligible-clip');
  t.clips[0]!.loop = false;
  t.clips[0]!.lengthBeats = 7;
  reject('clip-window-mismatch');
  t.clips[0]!.lengthBeats = 8;
  t.clips[2] = { ...createMidiClip(t.id,0,8), id:'c2', aliasOf:'c0' };
  delete t.clips[2].notes;
  reject('ineligible-clip');
  reject('ineligible-clip',['c1','c2']);
  t.clips.pop();
  t.clips[0]!.automationLanes = [{ id:'automation', bypassed:false, target:{type:'track-volume',trackId:t.id}, points:[] }];
  reject('ineligible-clip');
  for (const patch of [{ seed: 2 },{ swing: 0.1 },{ humanizeVelocity: 1 }]) {
    const drums = fixture(true);
    Object.assign(drums.t.clips[0]!.drumGroove!,patch);
    expect(group(drums.p,{clipIds})).toMatchObject(failure('ineligible-clip'));
  }
});

it('D2 preserves exact partitions, left IDs and no-op identity before allocation', () => {
  const { project, f, a, b } = packed();
  const idFactory = vi.fn(() => { throw Error(); });
  const same = ok(paintMidiCompRange(project,{ ...a,startBeat: 1,endBeat: 2 },{idFactory}));
  expect(same.changed).toBe(false);
  expect(same.project).toBe(project);
  expect(idFactory).not.toHaveBeenCalled();
  expect(selectMidiTake(project,b,{idFactory})).toMatchObject(failure('id-factory-failed'));
  for (const [value,code] of [[project.id,'duplicate-id'],['','invalid-id']] as const) {
    expect(selectMidiTake(project,b,{idFactory: () => value})).toMatchObject(failure(code));
  }
  for (const n of [-0, -1, NaN, Infinity, -Infinity, min/2, 8]) {
    expect(paintMidiCompRange(project,{...b,startBeat:n,endBeat:8})).toMatchObject(failure('invalid-comp-range'));
  }
  expect(paintMidiCompRange(project,{...b,startBeat:0,endBeat:min/2})).toMatchObject(failure('invalid-comp-range'));
  const split = ok(paintMidiCompRange(project,{...b,startBeat:min,endBeat:3.5})).project;
  const segments = split.midiTakeFolders[0]!.compSegments;
  expect(segments[0]!.id).toBe(f.compSegments[0]!.id);
  const pair = { folderId:f.id, leftSegmentId:segments[0]!.id, rightSegmentId:segments[1]!.id };
  const moved = ok(moveMidiCompBoundary(split,{...pair,offsetBeats:0.125})).project;
  expect(moved.midiTakeFolders[0]!.compSegments.map(s => s.id)).toEqual(segments.map(s => s.id));
  expect(moveMidiCompBoundary(split,{...pair,offsetBeats:0})).toMatchObject(failure('invalid-comp-range'));
  const merged = ok(paintMidiCompRange(moved,{...a,startBeat:0.125,endBeat:3.5})).project;
  expect(merged).toEqual(project);
  expect(moveMidiCompBoundary(merged,{...pair,offsetBeats:1})).toMatchObject(failure('midi-boundary-not-found'));
  const encoded = encodeProjectJson(moved);
  if (!encoded.ok) throw Error();
  expect(decodeProject(JSON.parse(encoded.json))).toMatchObject({ok:true,project:moved});
});

it.each([false, true])('S5 paints a minimum-length range at a rounded offset (replacing=%s)', replacing => {
  const { project, f, a, b } = packed();
  const startBeat = 1;
  const endBeat = startBeat + min;
  expect(endBeat - startBeat).toBeLessThan(min);
  if (replacing) {
    f.takes.push({ id: 'middle-take', name: 'Middle', notes: [] });
    f.compSegments = [
      { id: 'before', takeId: a.takeId, offsetBeats: 0, lengthBeats: startBeat },
      { id: 'middle', takeId: 'middle-take', offsetBeats: startBeat, lengthBeats: min },
      { id: 'after', takeId: a.takeId, offsetBeats: endBeat, lengthBeats: f.lengthBeats - endBeat },
    ];
  }
  expect(encodeProjectJson(project).ok).toBe(true);

  const painted = ok(paintMidiCompRange(project, { ...b, startBeat, endBeat })).project;
  expect(painted.midiTakeFolders[0]!.compSegments).toMatchObject([
    { takeId: a.takeId, offsetBeats: 0, lengthBeats: startBeat },
    { takeId: b.takeId, offsetBeats: startBeat, lengthBeats: min },
    { takeId: a.takeId, offsetBeats: endBeat, lengthBeats: f.lengthBeats - endBeat },
  ]);
  expect(encodeProjectJson(painted).ok).toBe(true);
});

it.each(['left', 'right'] as const)('S5 moves a boundary to create a minimum-length %s segment at a rounded offset', side => {
  const { project, b } = packed();
  const start = 1;
  const end = start + min;
  const isLeft = side === 'left';
  const split = ok(paintMidiCompRange(project, {
    ...b, startBeat: isLeft ? start : 0.5, endBeat: isLeft ? 2 : end,
  })).project;
  const segments = split.midiTakeFolders[0]!.compSegments;
  const boundary = {
    folderId: b.folderId,
    leftSegmentId: segments[isLeft ? 1 : 0]!.id,
    rightSegmentId: segments[isLeft ? 2 : 1]!.id,
  };
  expect(encodeProjectJson(split).ok).toBe(true);
  const moved = ok(moveMidiCompBoundary(split, { ...boundary, offsetBeats: isLeft ? end : start })).project;
  expect(moved.midiTakeFolders[0]!.compSegments[1]).toEqual({
    id: segments[1]!.id, takeId: b.takeId, offsetBeats: start, lengthBeats: min,
  });
  expect(encodeProjectJson(moved).ok).toBe(true);

  const tooClose = isLeft ? end - Number.EPSILON : start + Number.EPSILON;
  expect(moveMidiCompBoundary(split, { ...boundary, offsetBeats: tooClose }))
    .toMatchObject(failure('invalid-comp-range'));
});

it('S5 rejects sub-minimum, empty, and reversed paint ranges at a non-zero offset', () => {
  const { project, b } = packed();
  const startBeat = 1;
  for (const endBeat of [startBeat + min - Number.EPSILON, startBeat, startBeat - min]) {
    expect(paintMidiCompRange(project, { ...b, startBeat, endBeat }))
      .toMatchObject(failure('invalid-comp-range'));
  }
});

function empty(trackId: string, i: number): MidiTakeFolder {
  return { trackId, id:'f'+i, startBeat:i/256, lengthBeats:1,
    takes:[{ id:'a'+i,name:'A',notes:[] },{ id:'b'+i,name:'B',notes:[] }],
    compSegments:[{ id:'s'+i, takeId:'a'+i, offsetBeats:0,lengthBeats:1 }] };
}
it('D2 allows overlapping windows up to 1024 and rejects exact duplicates', () => {
  const {p,t,clipIds} = fixture();
  p.midiTakeFolders = Array.from({length:1023},(_,i) => empty(t.id,i));
  const full = ok(group(p,{clipIds})).project;
  expect(full.midiTakeFolders).toHaveLength(1024);
  p.midiTakeFolders.push(empty(t.id,1023));
  expect(group(p,{clipIds})).toMatchObject(failure('midi-folder-limit'));
  p.midiTakeFolders = [{...empty(t.id,0),lengthBeats:8,compSegments:[{id:'s',takeId:'a0',offsetBeats:0,lengthBeats:8}]}];
  expect(group(p,{clipIds})).toMatchObject(failure('midi-folder-window-conflict'));
});

it('D2 checks take and segment limits after merging, and rejects empty partitions', () => {
  const {project,f,a,b} = packed();
  for (let i=2;i<127;i++) f.takes.push({id:'t'+i,name:'T',notes:[]});
  expect(duplicateMidiTake(ok(duplicateMidiTake(project,a)).project,a)).toMatchObject(failure('midi-take-limit'));
  f.compSegments = Array.from({length:4096},(_,i) => ({id:'s'+i,takeId:i%2 ? b.takeId : a.takeId,
    offsetBeats:i/512,lengthBeats:1/512}));
  expect(encodeProjectJson(project).ok).toBe(true);
  expect(paintMidiCompRange(project,{folderId:f.id,takeId:'t2',startBeat:0,endBeat:min})).toMatchObject(failure('midi-segment-limit'));
  expect(ok(selectMidiTake(project,a)).project.midiTakeFolders[0]!.compSegments).toHaveLength(1);
  f.compSegments = [];
  expect(selectMidiTake(project,a)).toMatchObject(failure('invalid-project'));
});

it('D2 checks 8192 beats, song end, per-take note and CC limits independently', () => {
  const p = createEmptyProject({ lengthBars:256,timeSignature:[32,4] });
  const t = p.tracks[1]!;
  t.clips.push(createMidiClip(t.id,0,8192));
  const result = ok(group(p,{clipIds:t.clips.map(c=>c.id)}));
  const f = result.project.midiTakeFolders[0]!;
  expect(f.lengthBeats).toBe(8192);
  for (const patch of [{startBeat:min},{lengthBeats:8192+min}]) {
    const copy = structuredClone(result.project);
    Object.assign(copy.midiTakeFolders[0]!,patch);
    expect(encodeProjectJson(copy).ok).toBe(false);
  }
  const take = f.takes[0]!;
  if (!('notes' in take)) throw Error();
  take.notes = Array.from({length:20000},(_,i)=>({...note,id:'n'+i}));
  expect(encodeProjectJson(result.project).ok).toBe(true);
  take.notes.push({...note,id:'over'});
  expect(encodeProjectJson(result.project).ok).toBe(false);
  take.notes = [];
  take.controlEvents = Array.from({length:1024},(_,i)=>({...control,id:'cc'+i}));
  expect(encodeProjectJson(result.project).ok).toBe(true);
  take.controlEvents.push({...control,id:'over'});
  expect(encodeProjectJson(result.project).ok).toBe(false);
});

it('F2 rejects short drums, ID collisions, too many clips, and accepts the maximum projected CC count', () => {
  const {p,t,clipIds} = fixture(true);
  const result = ok(group(p,{clipIds}));
  const f = result.project.midiTakeFolders[0]!;
  const take = f.takes[0]!;
  if (!('drumEvents' in take)) throw Error();
  const virtual = [...midiCompInputs(f)][0]!.clip.id;
  result.project.tracks[3]!.clips[0]!.id = virtual;
  expect(flattenMidiTakeFolder(result.project,result)).toMatchObject(failure('duplicate-id'));
  result.project.tracks[3]!.clips[0]!.id = t.clips[2]!.id;
  take.drumEvents[0]!.beat = 8-min/2;
  expect(flattenMidiTakeFolder(result.project,result)).toMatchObject(failure('midi-flatten-unrepresentable'));
  const {project,b} = packed();
  const other = project.midiTakeFolders[0]!.takes[1]!;
  if (!('notes' in other)) throw Error();
  other.controlEvents = Array.from({length:1024},(_,i)=>({...control,beat:i ? 1.5 : 0,id:'cc'+i}));
  other.controlEvents[1023] = {...control,id:'last',beat:3};
  other.notes[0]!.durationBeats = 3;
  const painted = ok(paintMidiCompRange(project,{...b,startBeat:1,endBeat:2})).project;
  // 1022 actual points plus both synthetic edges fit exactly.
  expect(ok(flattenMidiTakeFolder(painted,b)).clipIds).toHaveLength(3);
  const active = painted.midiTakeFolders[0]!.takes[1]!;
  if (!('notes' in active)) throw Error();
  active.controlEvents![1] = {...control,control:'modulation',beat:0,id:'extra'};
  active.controlEvents![2] = {...control,control:'modulation',beat:3,id:'extra2'};
  const track = painted.tracks[1]!;
  track.clips = Array.from({length:1021},()=>createMidiClip(track.id,0,1));
  expect(ok(flattenMidiTakeFolder(painted,b)).project.tracks[1]!.clips).toHaveLength(1024);
  track.clips.push(createMidiClip(track.id,0,1));
  expect(flattenMidiTakeFolder(painted,b)).toMatchObject(failure('project-limit'));
});

it('D2 rejects an inexact partition and stale targets without allocating IDs', () => {
  const { project, b } = packed();
  const idFactory = vi.fn(() => 'never');
  expect(0.03 + (0.29 - 0.03)).not.toBe(0.29);
  expect(paintMidiCompRange(project, { ...b, startBeat: 0.03, endBeat: 0.29 }, { idFactory }))
    .toMatchObject(failure('invalid-comp-range'));
  expect(selectMidiTake(project, { ...b, takeId: 'missing' }, { idFactory })).toMatchObject(failure('midi-take-not-found'));
  expect(duplicateMidiTake(project, { ...b, folderId: 'missing' }, { idFactory })).toMatchObject(failure('midi-folder-not-found'));
  expect(idFactory).not.toHaveBeenCalled();
});

it.each([false, true])('F2 rejects only actual ties with an earlier overlapping folder (resolved=%s)', resolved => {
  const { project, f, folderId } = packed();
  project.hiHatChoke = resolved;
  const prior = empty(f.trackId,0);
  const take = prior.takes[0]!;
  if (!('notes' in take)) throw Error();
  take.notes.push({ ...note, id:'prior', startBeat: resolved ? 0.0005 : 0, durationBeats:0.25 });
  project.midiTakeFolders.unshift(prior);
  expect(flattenMidiTakeFolder(project,{folderId})).toMatchObject(failure('midi-flatten-unrepresentable'));
  take.notes[0]!.startBeat = 0.25;
  expect(ok(flattenMidiTakeFolder(project,{folderId})).project.midiTakeFolders).toEqual([prior]);
});

it('F2 detects an earlier note reattacked at a comp boundary by sustain', () => {
  const { p, t } = fixture();
  t.clips = [];
  const prior = empty(t.id, 0);
  const target = empty(t.id, 1);
  target.startBeat = 0;
  target.lengthBeats = 2;
  target.compSegments[0]!.lengthBeats = 2;
  const priorTake = prior.takes[0]!, targetTake = target.takes[0]!;
  if (!('notes' in priorTake) || !('notes' in targetTake)) throw Error('Expected MIDI note takes');
  priorTake.notes = [{ ...note, id: 'held', durationBeats: 0.125 }];
  priorTake.controlEvents = [{ id: 'pedal', control: 'sustain', beat: 0, value: 1 }];
  prior.compSegments = [
    { id: 'empty-segment', takeId: prior.takes[1]!.id, offsetBeats: 0, lengthBeats: 0.5 },
    { id: 'held-segment', takeId: priorTake.id, offsetBeats: 0.5, lengthBeats: 0.5 },
  ];
  targetTake.notes = [{ ...note, id: 'target-note', startBeat: 0.5, durationBeats: 0.25 }];
  p.midiTakeFolders = [prior, target];

  expect(flattenMidiTakeFolder(p, { folderId: target.id })).toMatchObject(failure('midi-flatten-unrepresentable'));
  priorTake.controlEvents = [];
  expect(ok(flattenMidiTakeFolder(p, { folderId: target.id })).project.midiTakeFolders).toEqual([prior]);
});

it('F2 indexes swung drum ties inside the selected segment', () => {
  const { p, t } = fixture(true);
  t.clips = [];
  p.swing = 60;
  const drumFolder = (id: string, beat: number, lengthBeats: number): MidiTakeFolder => ({
    id, trackId: t.id, startBeat: 0, lengthBeats,
    takes: [
      { id: id + '-take', name: 'Hits', drumEvents: [{ id: id + '-hit', lane: 'kick', beat, velocity: 100 }] },
      { id: id + '-empty', name: 'Empty', drumEvents: [] },
    ],
    compSegments: [{ id: id + '-segment', takeId: id + '-take', offsetBeats: 0, lengthBeats }],
  });
  const prior = drumFolder('prior', 0.25, 1);
  const target = drumFolder('target', 0.4, 2);
  p.midiTakeFolders = [prior, target];

  expect(flattenMidiTakeFolder(p, { folderId: target.id })).toMatchObject(failure('midi-flatten-unrepresentable'));
  // The prior hit is outside its selected segment even though it shares the swung tick.
  prior.compSegments = [
    { ...prior.compSegments[0]!, lengthBeats: 0.25 },
    { id: 'empty-drum-segment', takeId: 'prior-empty', offsetBeats: 0.25, lengthBeats: 0.75 },
  ];
  expect(ok(flattenMidiTakeFolder(p, { folderId: target.id })).project.midiTakeFolders).toEqual([prior]);
});

it.each<{
  scenario: string;
  earlierLanes: DrumLane[];
  targetLane: DrumLane;
  laterBeat?: number;
  resolved?: boolean;
  canFlatten: boolean;
}>([
  { scenario: 'later kick overrides the earlier kick', earlierLanes: ['kick'], targetLane: 'snare', canFlatten: true },
  { scenario: 'earlier clap survives alongside the overridden kick', earlierLanes: ['kick', 'clap'], targetLane: 'snare', canFlatten: false },
  { scenario: 'earlier and target snare still compete', earlierLanes: ['kick', 'snare'], targetLane: 'snare', canFlatten: false },
  { scenario: 'later kick resolves to a different tick', earlierLanes: ['kick'], targetLane: 'snare', laterBeat: 0.25, canFlatten: false },
  { scenario: 'legacy scheduling keeps both kicks', earlierLanes: ['kick'], targetLane: 'snare', resolved: false, canFlatten: false },
])('F2 checks both sides of a drum tie when $scenario', ({
  earlierLanes, targetLane, laterBeat = 0, resolved = true, canFlatten,
}) => {
  const { p, t } = fixture(true);
  t.clips = [];
  p.hiHatChoke = resolved;
  p.midiTakeFolders = [earlierLanes, [targetLane], ['kick'] as const].map((lanes, index): MidiTakeFolder => {
    const id = `f${index}`;
    const lengthBeats = index + 1;
    const takeId = `${id}-hits`;
    return {
      id, trackId: t.id, startBeat: 0, lengthBeats,
      takes: [{ id: takeId, name: 'Hits', drumEvents: lanes.map(lane => ({
        id: `${id}-${lane}`, lane, beat: index === 2 ? laterBeat : 0, velocity: 70 + index * 10,
      })) }, { id: `${id}-empty`, name: 'Rest', drumEvents: [] }],
      compSegments: [{ id: `${id}-segment`, takeId, offsetBeats: 0, lengthBeats }],
    };
  });

  const result = flattenMidiTakeFolder(p, { folderId: 'f1' });
  if (canFlatten) {
    expect(ok(result).project.midiTakeFolders.map(folder => folder.id)).toEqual(['f0', 'f2']);
  } else {
    expect(result).toMatchObject(failure('midi-flatten-unrepresentable'));
  }
});

it('B1/F2 counts selected-track swing drops equally before and after Flatten', () => {
  const project = createEmptyProject({ lengthBars: 2 });
  project.swing = 60;
  const selected = project.tracks[1]!;
  const other = project.tracks[2]!;
  selected.clips[0]!.notes = [
    { ...note, id: 'ordinary-1' },
    { ...note, id: 'ordinary-2', startBeat: 1 },
  ];
  const droppedNotes = (prefix: string) => Array.from({ length: 9_999 }, (_, index) => ({
    id: prefix + index, pitch: 64, velocity: 80, startBeat: 7.75, durationBeats: 0.125,
  }));
  // Swing pushes these notes past their segment or clip end at 7.875.
  other.clips[0]!.lengthBeats = 7.875;
  other.clips[0]!.notes = droppedNotes('other-');
  const folder = empty(selected.id, 0);
  folder.lengthBeats = 7.875;
  folder.compSegments[0]!.lengthBeats = folder.lengthBeats;
  const take = folder.takes[0]!;
  if (!('notes' in take)) throw Error('Expected a MIDI note take');
  take.notes = droppedNotes('comp-');
  project.midiTakeFolders = [folder];

  const before = structuredClone(project);
  const flattened = ok(flattenMidiTakeFolder(project, { folderId: folder.id })).project;
  expect(project).toEqual(before);

  const rangeBudget = { ...WAV_SCHEDULE_EVENT_BUDGET, exportRange: { endTick: 3840 } };
  for (const candidate of [project, flattened]) {
    const scoped = retainWavSources(candidate, new Set([selected.id]));
    expect(preflightScheduleEventBudget(candidate, WAV_SCHEDULE_EVENT_BUDGET))
      .toMatchObject({ ok: false, reason: 'total' });
    expect(preflightScheduleEventBudget(candidate, { ...WAV_SCHEDULE_EVENT_BUDGET, limit: 20_000 }))
      .toMatchObject({ ok: true, eventCount: 20_000 });
    expect(preflightScheduleEventBudget(scoped, WAV_SCHEDULE_EVENT_BUDGET))
      .toMatchObject({ ok: false, reason: 'total', observed: 10_001 });
    expect(preflightScheduleEventBudget(candidate, rangeBudget)).toMatchObject({ ok: true, eventCount: 2 });
    expect(preflightScheduleEventBudget(scoped, rangeBudget)).toMatchObject({ ok: true, eventCount: 2 });
  }
});

it.each(['time window', 'pitch', 'budget', 'earlier folder', 'earlier folder without ties'] as const)(
  'B1/F2 bounds Flatten lookahead across 81,920,000 possible sibling notes (%s)', scenario => {
    const project = createEmptyProject({ lengthBars: 256, timeSignature: [5, 4] });
    project.swing = 60;
    const track = project.tracks[1]!;
    track.clips = [];
    const target = empty(track.id, 0);
    target.lengthBeats = 1025;
    target.compSegments[0]!.lengthBeats = target.lengthBeats;
    const take = target.takes[0]!;
    if (!('notes' in take)) throw Error('Expected a MIDI note take');
    const earlier = scenario === 'earlier folder' || scenario === 'earlier folder without ties';
    const startBeat = earlier ? 0.125 : 0;
    const durationBeats = earlier ? 0.0625
      : scenario === 'time window' ? 0.25 : scenario === 'pitch' ? 1024 : 1;
    take.notes = Array.from({ length: scenario === 'earlier folder without ties' ? 11 : 1 }, (_, i) => ({
      ...note, id: 'controlled-note-' + i, startBeat: startBeat + i / 2, durationBeats,
    }));
    take.controlEvents = [{ ...control, id: 'target-expression' }];
    const sibling: MidiTakeFolder = {
      id: 'dense-folder', trackId: track.id, startBeat: 0, lengthBeats: 1024,
      takes: ['dense-a', 'dense-b'].map(id => ({
        id, name: id, notes: Array.from({ length: 20_000 }, (_, i) => ({
          ...note, id: id + '-' + i, pitch: scenario === 'pitch' ? note.pitch + 1 : note.pitch,
          durationBeats: 1024,
        })),
      })),
      compSegments: Array.from({ length: 4096 }, (_, i) => ({
        id: 'dense-segment-' + i, takeId: i % 2 === 0 ? 'dense-a' : 'dense-b',
        offsetBeats: i / 4, lengthBeats: 0.25,
      })),
    };
    project.midiTakeFolders = earlier ? [sibling, target] : [target, sibling];
    let nextId = 0;
    const idFactory = vi.fn((kind: string) => `bounded-${kind}-${++nextId}`);

    const started = performance.now();
    const result = flattenMidiTakeFolder(project, { folderId: target.id }, { idFactory });
    expect(performance.now() - started).toBeLessThan(5000);
    if (scenario === 'budget') {
      expect(result).toMatchObject(failure('schedule-budget'));
      expect(idFactory).not.toHaveBeenCalled();
      expect(project.midiTakeFolders.map(folder => folder.id)).toEqual([target.id, sibling.id]);
    } else {
      const flattened = ok(result).project;
      expect(flattened.midiTakeFolders.map(folder => folder.id)).toEqual([sibling.id]);
      expect(flattened.tracks[1]!.clips[0]).toMatchObject({
        notes: take.notes.map(({ pitch, startBeat, durationBeats }) => ({ pitch, startBeat, durationBeats })),
        controlPoints: [{ ...control, id: 'target-expression' }],
      });
    }
  },
);

it.each(['sibling folder', 'ordinary clip'] as const)(
  'F2 excludes notes in gaps between controller-bearing notes from the Flatten budget (%s)', location => {
    const project = createEmptyProject({ lengthBars: 2 });
    project.swing = 60;
    const track = project.tracks[1]!;
    track.clips = [];
    const target = empty(track.id, 0);
    target.lengthBeats = 8;
    target.compSegments[0]!.lengthBeats = 8;
    const take = target.takes[0]!;
    if (!('notes' in take)) throw Error('Expected a MIDI note take');
    take.notes = [0, 4].map(startBeat => ({ ...note, id: 'controlled-' + startBeat, startBeat, durationBeats: 0.25 }));
    take.controlEvents = [{ ...control, id: 'target-expression' }];

    const sibling: MidiTakeFolder = {
      id: 'gap-folder', trackId: track.id, startBeat: 0, lengthBeats: 7.5,
      takes: [2, 6].map(startBeat => ({
        id: 'gap-take-' + startBeat, name: 'Gap ' + startBeat,
        notes: Array.from({ length: 10_001 }, (_, i) => ({
          ...note, id: 'gap-note-' + startBeat + '-' + i, startBeat, durationBeats: 0.25,
        })),
      })),
      compSegments: [
        { id: 'gap-segment-a', takeId: 'gap-take-2', offsetBeats: 0, lengthBeats: 4 },
        { id: 'gap-segment-b', takeId: 'gap-take-6', offsetBeats: 4, lengthBeats: 3.5 },
      ],
    };
    if (location === 'ordinary clip') {
      track.clips = sibling.takes.map(take => ({
        ...createMidiClip(track.id, 0, 7.5), notes: 'notes' in take ? take.notes : [],
      }));
    }
    const remainingFolders = location === 'sibling folder' ? [sibling] : [];
    project.midiTakeFolders = [target, ...remainingFolders];

    const flattened = ok(flattenMidiTakeFolder(project, { folderId: target.id })).project;
    expect(flattened.midiTakeFolders).toEqual(remainingFolders);
    expect(flattened.tracks[1]!.clips.at(-1)).toMatchObject({
      notes: take.notes.map(({ startBeat, durationBeats, pitch }) => ({ startBeat, durationBeats, pitch })),
      controlPoints: take.controlEvents,
    });
  },
);

it.each(['target first', 'sibling first'] as const)(
  'B1/F2 skips dense reattacks outside the controlled onsets of 4,096 comp segments (%s)', order => {
    const segmentCount = 4_096;
    const segmentLength = 0.25;
    const project = createEmptyProject({ lengthBars: 256, timeSignature: [5, 4] });
    project.swing = 60;
    const track = project.tracks[1]!;
    track.clips = [];
    const target = empty(track.id, 0);
    const siblingLength = segmentCount * segmentLength;
    target.lengthBeats = siblingLength + 1;
    target.compSegments[0]!.lengthBeats = target.lengthBeats;
    const take = target.takes[0]!;
    if (!('notes' in take)) throw Error('Expected a MIDI note take');
    take.controlEvents = [{ ...control, id: 'target-expression' }];
    take.notes = Array.from({ length: segmentCount }, (_, i) => ({
      ...note, id: 'controlled-' + i, startBeat: (i + 0.5) * segmentLength, durationBeats: 1 / 64,
    }));
    const sibling: MidiTakeFolder = {
      id: 'dense-reattacks', trackId: track.id, startBeat: 0, lengthBeats: siblingLength,
      takes: ['dense-a', 'dense-b'].map(id => ({
        id, name: id, notes: Array.from({ length: 20_000 }, (_, i) => ({
          ...note, id: id + '-' + i, durationBeats: siblingLength,
        })),
      })),
      compSegments: Array.from({ length: segmentCount }, (_, i) => ({
        id: 'dense-segment-' + i, takeId: i % 2 === 0 ? 'dense-a' : 'dense-b',
        offsetBeats: i * segmentLength, lengthBeats: segmentLength,
      })),
    };
    project.midiTakeFolders = order === 'target first' ? [target, sibling] : [sibling, target];

    const started = performance.now();
    const result = flattenMidiTakeFolder(project, { folderId: target.id });
    expect(performance.now() - started).toBeLessThan(1000);
    const flattened = ok(result).project;
    expect(flattened.midiTakeFolders).toEqual([sibling]);
    expect(flattened.tracks[1]!.clips.at(-1)?.notes).toHaveLength(segmentCount);
  },
);

it('F2 preserves the earliest swung successor and honors a same-tick successor only after the target', () => {
  const project = createEmptyProject({ lengthBars: 2 });
  project.swing = 60;
  const track = project.tracks[1]!;
  const target = empty(track.id, 0);
  const take = target.takes[0]!;
  if (!('notes' in take)) throw Error('Expected a MIDI note take');
  take.notes = [{ ...note, id: 'controlled', startBeat: 0.25, durationBeats: 0.1 }];
  take.controlEvents = [{ ...control, id: 'target-expression' }];
  const tiedNote = { ...note, id: 'tied', startBeat: 0.4, durationBeats: 0.1 };
  track.clips = [{
    ...createMidiClip(track.id, 0, 1),
    notes: [
      { ...tiedNote, id: 'later', startBeat: 0.45 },
      { ...tiedNote, id: 'first', startBeat: 0.425 },
      tiedNote,
    ],
  }];
  const inputs = [...midiCompInputs(target)];
  const controlled = inputs[0]!.resolvedNotes![0]!;
  project.midiTakeFolders = [target];
  expect(compSwingGates(project, track, target, inputs).get(controlled)).toBe(12 / PPQ);

  const sibling = empty(track.id, 1);
  sibling.startBeat = 0.125;
  const siblingTake = sibling.takes[0]!;
  if (!('notes' in siblingTake)) throw Error('Expected a MIDI note take');
  siblingTake.notes = [{ ...tiedNote, id: 'later-folder-tie', startBeat: 0.275 }];
  project.midiTakeFolders = [target, sibling];
  expect(compSwingGates(project, track, target, inputs).get(controlled)).toBe(48 / PPQ);
});

it('B1/F2 counts comp drum hits before groove and uses the same range boundary after Flatten', () => {
  const project = createEmptyProject({ lengthBars: 2 });
  project.swing = 60;
  const track = project.tracks.find(track => track.type === 'drum')!;
  track.clips = [];
  project.midiTakeFolders = [{
    id: 'drum-comp', trackId: track.id, startBeat: 0, lengthBeats: 7.875,
    takes: [
      { id: 'hits', name: 'Hits', drumEvents: [
        { id: 'early', lane: 'kick', beat: 1, velocity: 80 },
        { id: 'late', lane: 'kick', beat: 7.75, velocity: 80 },
      ] },
      { id: 'empty', name: 'Empty', drumEvents: [] },
    ],
    compSegments: [{ id: 'active', takeId: 'hits', offsetBeats: 0, lengthBeats: 7.875 }],
  }];
  const flattened = ok(flattenMidiTakeFolder(project, { folderId: 'drum-comp' })).project;
  for (const candidate of [project, flattened]) {
    expect(preflightScheduleEventBudget(candidate, WAV_SCHEDULE_EVENT_BUDGET)).toMatchObject({ ok: true, eventCount: 2 });
    for (const [endTick, eventCount] of [[480, 0], [481, 1], [3840, 1]] as const) {
      expect(preflightScheduleEventBudget(candidate, { ...WAV_SCHEDULE_EVENT_BUDGET, exportRange: { endTick } }))
        .toMatchObject({ ok: true, eventCount });
    }
  }
});

it('filters local comp boundaries within tied absolute drum beats without reordering eligible hits', () => {
  const { t: track } = fixture(true);
  const left = 0.5, right = 1.5;
  const folder: MidiTakeFolder = {
    id: 'drum-boundaries', trackId: track.id, startBeat: 4, lengthBeats: 2,
    takes: [{ id: 'hits', name: 'Hits', drumEvents: [
      { id: 'after-left', lane: 'kick', beat: left + Number.EPSILON / 2, velocity: 80 },
      { id: 'before-left', lane: 'kick', beat: left - Number.EPSILON / 2, velocity: 80 },
      { id: 'at-left', lane: 'kick', beat: left, velocity: 80 },
      { id: 'before-right', lane: 'kick', beat: right - Number.EPSILON, velocity: 80 },
      { id: 'at-right', lane: 'kick', beat: right, velocity: 80 },
      { id: 'earlier-before-right', lane: 'kick', beat: right - 2 * Number.EPSILON, velocity: 80 },
    ] }],
    compSegments: [{ id: 'active', takeId: 'hits', offsetBeats: left, lengthBeats: right - left }],
  };

  expect([...midiCompInputs(folder)].map(({ clip }) => ({
    startBeat: clip.startBeat,
    ids: clip.drumEvents?.map(hit => hit.id),
  }))).toEqual([
    { startBeat: 4.5, ids: ['after-left', 'at-left'] },
    { startBeat: 5.5, ids: ['before-right', 'earlier-before-right'] },
  ]);
});

it('S5 preserves interleaved drum onsets inside a comp segment and flattens them with unique clip IDs', () => {
  const { p, t: track } = fixture(true);
  track.clips = [];
  const folder: MidiTakeFolder = {
    id: 'drum-order', trackId: track.id, startBeat: 0, lengthBeats: 2,
    takes: [{
      id: 'hits', name: 'Hits',
      drumEvents: [
        { id: 'first', lane: 'kick', beat: 0.5, velocity: 70 },
        { id: 'outside-right', lane: 'kick', beat: 1.5, velocity: 100 },
        { id: 'middle', lane: 'kick', beat: 0.5001, velocity: 80 },
        { id: 'outside-left', lane: 'kick', beat: 0.4999, velocity: 100 },
        { id: 'last', lane: 'kick', beat: 0.5, velocity: 90 },
      ],
    }, { id: 'rest', name: 'Rest', drumEvents: [] }],
    compSegments: [
      { id: 'intro', takeId: 'rest', offsetBeats: 0, lengthBeats: 0.5 },
      { id: 'active', takeId: 'hits', offsetBeats: 0.5, lengthBeats: 1 },
      { id: 'outro', takeId: 'rest', offsetBeats: 1.5, lengthBeats: 0.5 },
    ],
  };
  p.midiTakeFolders = [folder];

  const projected = [...midiCompInputs(folder)].map(({ clip }) => clip);
  expect(projected.map(clip => [clip.startBeat, clip.drumEvents?.map(hit => hit.id)])).toEqual([
    [0.5, ['first']], [0.5001, ['middle']], [0.5, ['last']],
  ]);
  const flattened = ok(flattenMidiTakeFolder(p, { folderId: folder.id }));
  expect(new Set(flattened.clipIds).size).toBe(3);
  expect(flattened.project.tracks[3]!.clips).toEqual(projected);
});

it('A1/F2 preserves an uncut one-tick note through projection, flatten and reload', () => {
  const { project, f, folderId } = packed();
  const take = f.takes[0]!;
  if (!('notes' in take)) throw Error();
  const timing = { startBeat: 1, durationBeats: 1 / 960 };
  take.notes = [{ ...take.notes[0]!, ...timing }];

  const [input] = midiCompInputs(f);
  expect.soft(input?.clip.notes).toMatchObject([timing]);

  const flattened = ok(flattenMidiTakeFolder(project, { folderId }));
  const clipId = flattened.clipIds[0];
  const clip = flattened.project.tracks[1]!.clips.find(clip => clip.id === clipId);
  expect.soft(clip?.notes).toMatchObject([timing]);

  const encoded = encodeProjectJson(flattened.project);
  if (!encoded.ok) throw Error(JSON.stringify(encoded.error));
  const decoded = decodeProject(JSON.parse(encoded.json));
  if (!decoded.ok) throw Error(JSON.stringify(decoded.error));
  const reloaded = decoded.project.tracks[1]!.clips.find(clip => clip.id === clipId);
  expect(reloaded?.notes).toMatchObject([timing]);
});

it.each([['cc1','cc2'], ['cc2','cc1'], ['é','e\u0301']])('D1 preserves tied CC11 evaluation with IDs %s and %s', (first, second) => {
  const { project, f, a } = packed();
  const source = f.takes[0]!;
  if (!('notes' in source)) throw Error();
  source.controlEvents = [{ ...control, id:'z', value:1 }, { ...control, id:'x', value:0 }];
  const ids = [first, second];
  const copy = ok(duplicateMidiTake(project, a, { idFactory: kind => kind === 'cc' ? ids.shift()! : 'new-' + kind }));
  const take = copy.project.midiTakeFolders[0]!.takes.at(-1)!;
  if (!('notes' in take)) throw Error();
  expect(evaluateMidiControlAtBeat(source.controlEvents, 'expression', 0)).toBe(1);
  expect(evaluateMidiControlAtBeat(take.controlEvents!, 'expression', 0)).toBe(1);
});

it('A1 rejects flatten when a cut would let CC64 extend a key past its source release', () => {
  const { project, f, b, folderId } = packed();
  const source = f.takes[0]!;
  if (!('notes' in source)) throw Error();
  source.notes = [{ ...note, id:'long', durationBeats:2 },
    { ...note, id:'short', startBeat:0.5, durationBeats:0.25 }];
  source.controlEvents = [{ id:'pedal', control:'sustain', beat:0, value:1 }];
  const cut = ok(paintMidiCompRange(project, { ...b, startBeat:0, endBeat:1 })).project;
  expect(flattenMidiTakeFolder(cut, { folderId })).toMatchObject(failure('midi-flatten-unrepresentable'));
});

it('F2 rejects flatten atomically when a shortened gate loses its exact pitch bend endpoint', () => {
  const { project, f, b, folderId } = packed();
  project.swing = 0;
  project.hiHatChoke = false;
  const source = f.takes[0]!;
  const leadIn = f.takes[1]!;
  if (!('notes' in source) || !('notes' in leadIn)) throw Error();
  const left = 0.01, startBeat = 0.02, durationBeats = 0.01, gateRatio = 0.5;
  const bendBeat = 0.025;
  source.notes = [{ ...source.notes[0]!, startBeat, durationBeats }];
  source.controlEvents = [{ id: 'bend', control: 'pitchBend', beat: bendBeat, value: 1 }];
  leadIn.notes = [];
  leadIn.controlEvents = [];
  project.expressionMaps[0]!.articulations[0]!.gateRatio = gateRatio;
  const cut = ok(paintMidiCompRange(project, { ...b, startBeat: 0, endBeat: left })).project;
  const before = structuredClone(cut);
  expect(startBeat + durationBeats * gateRatio).toBe(bendBeat);
  expect((startBeat - left) + durationBeats * gateRatio).toBeLessThan(bendBeat - left);

  let nextId = 0;
  const idFactory = vi.fn((kind: string) => `flatten-${kind}-${++nextId}`);
  expect(flattenMidiTakeFolder(cut, { folderId }, { idFactory }))
    .toMatchObject(failure('midi-flatten-unrepresentable'));
  expect(idFactory).not.toHaveBeenCalled();
  expect(cut).toEqual(before);
});

it('F2 rejects flatten atomically when pitch bend endpoint interpolation changes from 0 to 100 cents', () => {
  const { project, f, b, folderId } = packed();
  project.swing = 0;
  project.hiHatChoke = false;
  const [source, leadIn] = f.takes;
  if (!source || !leadIn || !('notes' in source) || !('notes' in leadIn)) throw Error();
  const left = 0.002, startBeat = 0.004, durationBeats = 0.036, gateRatio = 0.5;
  const bendBeat = 0.022, nextBendBeat = 0.022000000000000006;
  source.notes = [{ ...source.notes[0]!, startBeat, durationBeats }];
  source.controlEvents = [
    { id: 'bend-zero', control: 'pitchBend', beat: bendBeat, value: 0 },
    { id: 'bend-up', control: 'pitchBend', beat: nextBendBeat, value: 1 },
  ];
  leadIn.notes = [];
  leadIn.controlEvents = [];
  project.expressionMaps[0]!.articulations[0]!.gateRatio = gateRatio;
  const cut = ok(paintMidiCompRange(project, { ...b, startBeat: 0, endBeat: left })).project;
  const before = structuredClone(cut);
  const gate = durationBeats * gateRatio;
  const localStart = startBeat - left;
  // Both coordinate systems place the same point at the gate end.
  expect(startBeat + gate).toBe(bendBeat);
  expect(localStart + gate).toBe(bendBeat - left);
  const [, input] = midiCompInputs(cut.midiTakeFolders[0]!);
  const { clip, takeControls } = input!;
  const takeSpan = takeControls!.noteSpans.get(source.notes[0]!.id)!;
  const take = buildNoteMidiExpression(
    compileExpression(takeControls!.points), takeSpan.startBeat, gate, bendBeat, takeSpan.endBeat,
    { beat: takeControls!.endBeat, offsetBeats: clip.lengthBeats - localStart },
  );
  const local = buildNoteMidiExpression(
    compileExpression(clip.controlPoints), localStart, gate, bendBeat - left, localStart + durationBeats,
  );
  expect(take?.pitchBendCurve?.at(-1)).toEqual({ offsetBeats: gate, cents: 0 });
  expect(local?.pitchBendCurve?.at(-1)).toEqual({ offsetBeats: gate, cents: 100 });

  let nextId = 0;
  const idFactory = vi.fn((kind: string) => `flatten-${kind}-${++nextId}`);
  expect(flattenMidiTakeFolder(cut, { folderId }, { idFactory }))
    .toMatchObject(failure('midi-flatten-unrepresentable'));
  expect(idFactory).not.toHaveBeenCalled();
  expect(cut).toEqual(before);
});

it.each([
  { gateRatio: 1, durationBeats: 0.013, bendBeat: 0.044583333333333336 },
  { gateRatio: 0.5, durationBeats: 0.005, bendBeat: 0.033125 },
])('F2 rejects flatten atomically when PPQ rounding changes bend endpoint membership (gate ratio $gateRatio)', ({
  gateRatio, durationBeats, bendBeat,
}) => {
  const { project, f, b, folderId } = packed();
  project.swing = 0;
  project.hiHatChoke = true;
  const source = f.takes[0]!;
  const leadIn = f.takes[1]!;
  if (!('notes' in source) || !('notes' in leadIn)) throw Error();
  const left = 0.01, startBeat = 0.03;
  source.notes = [{ ...source.notes[0]!, startBeat, durationBeats }];
  source.controlEvents = [{ id: 'bend', control: 'pitchBend', beat: bendBeat, value: 1 }];
  leadIn.notes = [];
  leadIn.controlEvents = [];
  project.expressionMaps[0]!.articulations[0]!.gateRatio = gateRatio;
  const cut = ok(paintMidiCompRange(project, { ...b, startBeat: 0, endBeat: left })).project;
  const before = structuredClone(cut);

  const span = resolveGrooveNoteSpan(cut, startBeat, durationBeats, f.lengthBeats)!;
  const gate = (span.endTick - span.onsetTick) / PPQ * gateRatio;
  expect(startBeat + gate).toBe(bendBeat);
  expect((startBeat - left) + gate).toBeLessThan(bendBeat - left);
  expect(flattenMidiTakeFolder({ ...cut, hiHatChoke: false }, { folderId }).ok).toBe(true);

  let nextId = 0;
  const idFactory = vi.fn((kind: string) => `flatten-${kind}-${++nextId}`);
  expect(flattenMidiTakeFolder(cut, { folderId }, { idFactory }))
    .toMatchObject(failure('midi-flatten-unrepresentable'));
  expect(idFactory).not.toHaveBeenCalled();
  expect(cut).toEqual(before);
});

it.each([
  { location: 'same take', gateRatio: 1 },
  { location: 'same take', gateRatio: 0.5 },
  { location: 'same take', gateRatio: 2 },
  { location: 'ordinary clip', gateRatio: 1 },
  { location: 'linked loop', gateRatio: 1 },
  { location: 'another folder', gateRatio: 1 },
])('F2 rejects flatten atomically when a swing overlap cut loses bend points ($location, gate ratio $gateRatio)', ({
  location, gateRatio,
}) => {
  const { project, f, b, folderId } = packed();
  project.swing = 60;
  const source = f.takes[0]!;
  const leadIn = f.takes[1]!;
  if (!('notes' in source) || !('notes' in leadIn)) throw Error();
  const left = 0.009, startBeat = 0.25, durationBeats = 0.1;
  const nextBeat = gateRatio === 0.5 ? 0.416 : 0.408;
  const bendBeat = 0.25833333333333336;
  const first = { ...source.notes[0]!, startBeat, durationBeats };
  const successor = { ...first, id: 'successor', startBeat: nextBeat };
  source.notes = location === 'same take' ? [first, successor] : [first];
  source.controlEvents = [
    { id: 'bend-a', control: 'pitchBend', beat: bendBeat, value: -1 },
    { id: 'bend-b', control: 'pitchBend', beat: bendBeat, value: 1 },
  ];
  leadIn.notes = [];
  leadIn.controlEvents = [];
  project.expressionMaps[0]!.articulations[0]!.gateRatio = gateRatio;
  const track = project.tracks.find(track => track.id === f.trackId)!;
  if (location !== 'same take') {
    const clip = { ...createMidiClip(track.id, nextBeat, 0.25), id: 'successor-clip',
      notes: [{ ...successor, startBeat: 0 }] };
    if (location === 'linked loop') {
      track.clips.push({ ...clip, startBeat: 1 }, {
        id: 'successor-alias', trackId: track.id, type: 'midi', aliasOf: clip.id,
        startBeat: nextBeat - durationBeats, lengthBeats: 0.25, loop: true,
      });
    } else {
      track.clips.push(clip);
    }
    if (location === 'another folder') track.clips.push({ ...clip, id: 'empty-clip', notes: [] });
  }
  const arranged = location === 'another folder'
    ? ok(group(project, { clipIds: ['successor-clip', 'empty-clip'] })).project : project;
  const cut = ok(paintMidiCompRange(arranged, { ...b, startBeat: 0, endBeat: left })).project;
  const before = structuredClone(cut);

  const spans = [startBeat, nextBeat].map(beat => ({ group: String(first.pitch),
    span: resolveGrooveNoteSpan(cut, beat, durationBeats, f.lengthBeats)!,
  }));
  const [shortened] = cutSwingOverlaps(spans);
  expect(shortened!.endTick).toBeLessThan(spans[0]!.span.endTick);
  const cutGate = (shortened!.endTick - shortened!.onsetTick) / PPQ;
  const gate = cutGate * Math.min(1, gateRatio);
  expect(startBeat + gate).toBe(bendBeat);
  expect((startBeat - left) + gate).toBeLessThan(bendBeat - left);

  let nextId = 0;
  const idFactory = vi.fn((kind: string) => `flatten-${kind}-${++nextId}`);
  expect(flattenMidiTakeFolder(cut, { folderId }, { idFactory }))
    .toMatchObject(failure('midi-flatten-unrepresentable'));
  expect(idFactory).not.toHaveBeenCalled();
  expect(cut).toEqual(before);
});
