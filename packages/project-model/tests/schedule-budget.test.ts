import { describe, expect, it } from 'vitest';
import {
  MAX_PERSISTED_EFFECTIVE_SCHEDULE_EVENTS,
  MAX_RUNTIME_EVENTS_PER_DENSITY_WINDOW,
  MAX_RUNTIME_SCHEDULE_EVENTS,
  PPQ,
  RUNTIME_SCHEDULE_EVENT_BUDGET,
  ScheduleEventLimitError,
  WAV_SCHEDULE_EVENT_BUDGET,
  assertScheduleEventBudget,
  createEmptyProject,
  preflightScheduleEventBudget,
  validateProject,
  type Clip,
  type NoteEvent,
} from '../src/index';

const clock = () => new Date('2026-07-12T00:00:00.000Z');

function linkedNoteProject(notesPerSource: number, instanceCount: number) {
  const project = createEmptyProject({ lengthBars: 1, clock });
  const track = project.tracks.find((candidate) => candidate.name === 'Melody');
  const source = track?.clips[0];
  if (!track || !source) throw new Error('Melody fixture is missing');

  source.notes = Array.from({ length: notesPerSource }, (_, index): NoteEvent => ({
    id: `budget-note-${index}`,
    pitch: 60,
    startBeat: 0,
    durationBeats: 1,
    velocity: 90,
  }));
  const aliases = Array.from({ length: instanceCount - 1 }, (_, index): Clip => ({
    id: `budget-alias-${index}`,
    trackId: track.id,
    type: 'midi',
    startBeat: 0,
    lengthBeats: source.lengthBeats,
    loop: false,
    aliasOf: source.id,
  }));
  track.clips = [source, ...aliases];
  return project;
}

function drumDensityProject(variableSignature: boolean) {
  const project = createEmptyProject({ lengthBars: 4, clock });
  if (variableSignature) {
    project.lengthBeats = 13;
    project.timeSignatureMap = [
      { ...project.timeSignatureMap[0]!, beat: 0, numerator: 4, denominator: 4 },
      { id: 'density-three-four', beat: 4, numerator: 3, denominator: 4 },
    ];
  }
  const drumClip = project.tracks.find((track) => track.type === 'drum')?.clips[0];
  if (!drumClip) throw new Error('Drum fixture is missing');
  drumClip.lengthBeats = project.lengthBeats;
  drumClip.drumEvents = [
    { id: 'density-drum-a', lane: 'kick', stepIndex: 16, velocity: 100 },
    { id: 'density-drum-b', lane: 'snare', stepIndex: 19, velocity: 100 },
  ];
  return project;
}

describe('effective schedule-event preflight', () => {
  it.each([false, true])('counts drum hits before the exclusive range end after clip swing (resolved=%s)', (resolved) => {
    const project = drumDensityProject(true);
    project.hiHatChoke = resolved;
    const clip = project.tracks.find(track => track.type === 'drum')!.clips[0]!;
    clip.drumGroove = { swing: 1, probability: 1, humanizeVelocity: 0, seed: 1 };
    // In 3/4, step 19 starts at 4.5625 and swing moves it to 4.65625 (tick 2235).
    const options = { limit: 1, projection: 'audible' } as const;
    expect(preflightScheduleEventBudget(project, { ...options, exportRange: { endTick: 2235 } }))
      .toEqual({ ok: true, eventCount: 1, limit: 1 });
    expect(preflightScheduleEventBudget(project, { ...options, exportRange: { endTick: 2236 } }))
      .toMatchObject({ ok: false, reason: 'total', observed: 2 });
    expect(preflightScheduleEventBudget(project, options))
      .toMatchObject({ ok: false, reason: 'total', observed: 2 });
  });

  it('counts linked loop occurrences at each placement before the exclusive range end', () => {
    const project = linkedNoteProject(1, 2);
    const [source, alias] = project.tracks.find(track => track.name === 'Melody')!.clips;
    source!.loop = alias!.loop = true;
    alias!.startBeat = 1.5;
    expect(preflightScheduleEventBudget(project, {
      limit: 4, projection: 'audible', exportRange: { endTick: 1200 },
    })).toEqual({ ok: true, eventCount: 4, limit: 4 });
  });

  it('counts sustained loop repeats using the linked instance length for audible totals', () => {
    const project = linkedNoteProject(1, 2);
    project.lengthBeats = 8;
    const [source, alias] = project.tracks.find(track => track.name === 'Melody')!.clips;
    source!.controlPoints = [{ id: 'held-pedal', control: 'sustain', beat: 0, value: 1 }];
    alias!.loop = true;
    alias!.lengthBeats = 6;

    const options = { limit: 2, projection: 'audible', includeMidiComp: true } as const;
    expect(assertScheduleEventBudget(project, options)).toBe(2);
    expect(assertScheduleEventBudget(project, { ...options, exportRange: { endTick: 5 * PPQ } })).toBe(2);
    expect(assertScheduleEventBudget(project, { ...options, limit: 7, includeMidiComp: false })).toBe(7);
    expect(assertScheduleEventBudget(project, { ...options, projection: 'resolved-stored' })).toBe(2);
  });

  it('applies pedal sustain to ranged loop repeats only when MIDI comping is enabled', () => {
    const project = linkedNoteProject(1, 1);
    const clip = project.tracks.find(track => track.name === 'Melody')!.clips[0]!;
    clip.loop = true;
    clip.controlPoints = [{ id: 'held-pedal', control: 'sustain', beat: 0, value: 1 }];
    const options = { limit: 4, projection: 'audible', exportRange: { endTick: 4 * PPQ } } as const;

    expect(assertScheduleEventBudget(project, { ...options, includeMidiComp: false })).toBe(4);
    expect(assertScheduleEventBudget(project, { ...options, includeMidiComp: true })).toBe(1);
  });

  it('uses each local drum-bar signature for density projection', () => {
    const options = {
      limit: 10,
      projection: 'audible',
      density: { windowBeats: 0.7, maxEventsPerWindow: 1 },
    } as const;

    expect(preflightScheduleEventBudget(drumDensityProject(true), options)).toMatchObject({
      ok: false,
      reason: 'density',
      observed: 2,
      windowStartBeat: 4,
    });
    expect(preflightScheduleEventBudget(drumDensityProject(false), options)).toEqual({
      ok: true,
      eventCount: 2,
      limit: 10,
    });
  });

  it('counts expanded MIDI clip loops only in the audible projection', () => {
    const project = linkedNoteProject(1, 1);
    const track = project.tracks.find((candidate) => candidate.name === 'Melody');
    const clip = track?.clips[0];
    if (!clip) throw new Error('Melody fixture is missing');
    clip.loop = true;

    expect(preflightScheduleEventBudget(project, {
      limit: 10,
      projection: 'resolved-stored',
    })).toEqual({ ok: true, eventCount: 1, limit: 10 });
    expect(preflightScheduleEventBudget(project, {
      limit: 10,
      projection: 'audible',
    })).toEqual({ ok: true, eventCount: 4, limit: 10 });
    expect(preflightScheduleEventBudget(project, {
      limit: 3,
      projection: 'audible',
    })).toMatchObject({
      ok: false,
      reason: 'total',
      limit: 3,
      observed: 4,
    });
  });

  it('uses each linked MIDI instance loop flag with the shared source notes', () => {
    const project = linkedNoteProject(1, 2);
    const track = project.tracks.find((candidate) => candidate.name === 'Melody');
    const [source, alias] = track?.clips ?? [];
    if (!source || !alias) throw new Error('linked Melody fixture is missing');
    source.loop = false;
    alias.loop = true;

    expect(preflightScheduleEventBudget(project, {
      limit: 10,
      projection: 'audible',
    })).toEqual({ ok: true, eventCount: 5, limit: 10 });
    expect(preflightScheduleEventBudget(project, {
      limit: 10,
      projection: 'resolved-stored',
    })).toEqual({ ok: true, eventCount: 2, limit: 10 });
  });

  it('applies density limits to expanded MIDI loop onsets', () => {
    const project = linkedNoteProject(1, 1);
    const track = project.tracks.find((candidate) => candidate.name === 'Melody');
    const clip = track?.clips[0];
    const note = clip?.notes?.[0];
    if (!clip || !note) throw new Error('Melody fixture is missing');
    clip.loop = true;
    note.durationBeats = 0.002;

    expect(preflightScheduleEventBudget(project, {
      limit: MAX_RUNTIME_SCHEDULE_EVENTS,
      projection: 'audible',
      density: {
        windowBeats: 0.75,
        maxEventsPerWindow: MAX_RUNTIME_EVENTS_PER_DENSITY_WINDOW,
      },
    })).toMatchObject({
      ok: false,
      reason: 'density',
      limit: MAX_RUNTIME_EVENTS_PER_DENSITY_WINDOW,
      observed: MAX_RUNTIME_EVENTS_PER_DENSITY_WINDOW + 1,
      windowStartBeat: 0,
    });
  });

  it('accepts exactly 20,000 expanded runtime notes and rejects one more', () => {
    const buildBoundary = (lengthBeats: number) => {
      const project = linkedNoteProject(1, 1);
      project.lengthBars = 2_048;
      const track = project.tracks.find((candidate) => candidate.name === 'Melody');
      const clip = track?.clips[0];
      if (!clip) throw new Error('Melody fixture is missing');
      clip.lengthBeats = lengthBeats;
      clip.loop = true;
      clip.notes = [
        { id: 'boundary-a', pitch: 60, startBeat: 0, durationBeats: 1, velocity: 90 },
        { id: 'boundary-b', pitch: 62, startBeat: 0.25, durationBeats: 0.25, velocity: 90 },
        { id: 'boundary-c', pitch: 64, startBeat: 0.5, durationBeats: 0.5, velocity: 90 },
      ];
      return project;
    };

    expect(preflightScheduleEventBudget(buildBoundary(6_666.5), {
      limit: MAX_RUNTIME_SCHEDULE_EVENTS,
      projection: 'audible',
    })).toEqual({
      ok: true,
      eventCount: 20_000,
      limit: MAX_RUNTIME_SCHEDULE_EVENTS,
    });
    expect(preflightScheduleEventBudget(buildBoundary(6_666.51), {
      limit: MAX_RUNTIME_SCHEDULE_EVENTS,
      projection: 'audible',
    })).toMatchObject({
      ok: false,
      reason: 'total',
      observed: 20_001,
    });
  });

  it('counts linked source payload once per timeline instance', () => {
    const project = linkedNoteProject(3, 4);
    expect(preflightScheduleEventBudget(project, {
      limit: MAX_RUNTIME_SCHEDULE_EVENTS,
      projection: 'audible',
    })).toEqual({
      ok: true,
      eventCount: 12,
      limit: MAX_RUNTIME_SCHEDULE_EVENTS,
    });
  });

  it('counts realized chord notes only in the runtime audible projection', () => {
    const project = createEmptyProject({ lengthBars: 1, clock });
    project.chordTrack = [{
      id: 'budget-chord',
      startBeat: 0,
      durationBeats: 1,
      symbol: 'C',
      root: 'C',
      quality: 'major',
      notes: [],
    }];

    expect(preflightScheduleEventBudget(project, {
      limit: 2,
      projection: 'resolved-stored',
    })).toEqual({ ok: true, eventCount: 0, limit: 2 });
    expect(preflightScheduleEventBudget(project, {
      limit: 2,
      projection: 'audible',
    })).toEqual({
      ok: false,
      code: 'schedule-event-limit-exceeded',
      reason: 'total',
      limit: 2,
      observed: 3,
    });
  });

  it('applies the rolling density window to realized chord notes', () => {
    const project = createEmptyProject({ lengthBars: 1, clock });
    project.chordTrack = Array.from({ length: 3 }, (_, index) => ({
      id: `dense-chord-${index}`,
      startBeat: 0,
      durationBeats: 1,
      symbol: 'cluster',
      root: 'C',
      quality: 'major',
      notes: Array.from({ length: 128 }, (__, pitch) => pitch),
    }));

    expect(() => assertScheduleEventBudget(project)).toThrowError(
      expect.objectContaining({
        reason: 'density',
        limit: MAX_RUNTIME_EVENTS_PER_DENSITY_WINDOW,
        observed: MAX_RUNTIME_EVENTS_PER_DENSITY_WINDOW + 1,
        windowStartBeat: 0,
      }) as ScheduleEventLimitError,
    );
  });

  it('keeps a runtime-rejected project persistable below the compatibility ceiling', () => {
    const project = linkedNoteProject(101, 1_000);

    expect(validateProject(project).ok).toBe(true);
    expect(() => assertScheduleEventBudget(project)).toThrowError(
      expect.objectContaining({
        name: 'ScheduleEventLimitError',
        code: 'schedule-event-limit-exceeded',
        limit: MAX_RUNTIME_SCHEDULE_EVENTS,
        observed: 101_000,
      }) as ScheduleEventLimitError,
    );
  });

  it('rejects linked amplification above the persisted compatibility ceiling', () => {
    const project = linkedNoteProject(201, 1_000);
    const preflight = preflightScheduleEventBudget(project, {
      limit: MAX_PERSISTED_EFFECTIVE_SCHEDULE_EVENTS,
      projection: 'resolved-stored',
    });

    expect(preflight).toMatchObject({
      ok: false,
      code: 'schedule-event-limit-exceeded',
      observed: 201_000,
    });
    expect(validateProject(project).errors).toEqual(expect.arrayContaining([
      expect.objectContaining({
        path: 'tracks',
        message: expect.stringContaining('resolved playback events'),
      }),
    ]));
  });

  it('accepts exactly the persisted effective-event ceiling', () => {
    const project = linkedNoteProject(200, 1_000);
    expect(preflightScheduleEventBudget(project, {
      limit: MAX_PERSISTED_EFFECTIVE_SCHEDULE_EVENTS,
      projection: 'resolved-stored',
    })).toEqual({
      ok: true,
      eventCount: MAX_PERSISTED_EFFECTIVE_SCHEDULE_EVENTS,
      limit: MAX_PERSISTED_EFFECTIVE_SCHEDULE_EVENTS,
    });
    expect(validateProject(project).ok).toBe(true);
  });

  it('rejects one occurrence above the persisted effective-event ceiling', () => {
    const project = linkedNoteProject(200, 1_000);
    const track = project.tracks.find((candidate) => candidate.name === 'Melody');
    if (!track) throw new Error('Melody fixture is missing');
    track.clips.push({
      id: 'one-over-independent',
      trackId: track.id,
      type: 'midi',
      startBeat: 0,
      lengthBeats: 4,
      loop: false,
      notes: [{
        id: 'one-over-note',
        pitch: 60,
        startBeat: 0,
        durationBeats: 1,
        velocity: 90,
      }],
    });
    expect(preflightScheduleEventBudget(project, {
      limit: MAX_PERSISTED_EFFECTIVE_SCHEDULE_EVENTS,
      projection: 'resolved-stored',
    })).toMatchObject({ ok: false, observed: 200_001 });
    expect(validateProject(project).ok).toBe(false);
  });
});

function compBudget(count: number, spacing = 0) {
  const p = createEmptyProject({ lengthBars:64, clock });
  const notes = Array.from({length:count},(_,i) => ({
    id:'picked'+i, pitch:60, startBeat:i*spacing, velocity:80, durationBeats:0.01,
  }));
  const unused: NoteEvent[] = [];
  p.midiTakeFolders.push({id:'folder',trackId:p.tracks[1]!.id,startBeat:0,lengthBeats:256,
    takes:[{id:'a',name:'A',notes},{id:'b',name:'B',notes:unused}],
    compSegments:[{id:'all',takeId:'a',offsetBeats:0,lengthBeats:256}]});
  return {p,notes,unused};
}

const audioBudget = { ...RUNTIME_SCHEDULE_EVENT_BUDGET, includeMidiComp: true } as const;

it.each([
  { name: 'whole-song', exportRange: undefined },
  { name: 'ranged', exportRange: { endTick: 3.5 * PPQ } },
])('B1 counts a pedal-extended loop repeat against $name WAV density', ({ exportRange }) => {
  const { p, notes } = compBudget(MAX_RUNTIME_EVENTS_PER_DENSITY_WINDOW);
  p.lengthBeats = 4;
  const folder = p.midiTakeFolders[0]!;
  folder.lengthBeats = folder.compSegments[0]!.lengthBeats = 4;
  for (const note of notes) note.startBeat = 3;

  const loop = p.tracks[2]!.clips[0]!;
  loop.lengthBeats = 4;
  loop.loop = true;
  loop.notes = [{ id: 'loop-note', pitch: 64, startBeat: 0, durationBeats: 2, velocity: 80 }];
  loop.controlPoints = [
    { id: 'pedal-on', control: 'sustain', beat: 0, value: 1 },
    { id: 'pedal-off', control: 'sustain', beat: 3, value: 0 },
  ];

  expect(preflightScheduleEventBudget(p, { ...WAV_SCHEDULE_EVENT_BUDGET, exportRange })).toEqual({
    ok: false,
    code: 'schedule-event-limit-exceeded',
    reason: 'density',
    limit: 256,
    observed: 257,
    windowStartBeat: 3,
  });
});

it('B1 counts all adopted slices and applies the exclusive end tick to ranged WAV', () => {
  const { p, notes } = compBudget(3);
  p.lengthBeats = 2;
  p.hiHatChoke = false;
  notes[0]!.startBeat = 1;
  notes[1]!.startBeat = 2 - 0.0005;
  notes[2]!.startBeat = 2;
  const options = { projection: 'audible', includeMidiComp: true, limit: 3 } as const;
  const ranged = { ...options, exportRange: { endTick: 960 } };

  expect(assertScheduleEventBudget(p, options)).toBe(3);
  expect(assertScheduleEventBudget(p, ranged)).toBe(1);
  p.hiHatChoke = true;
  expect(assertScheduleEventBudget(p, options)).toBe(3);
  expect(assertScheduleEventBudget(p, ranged)).toBe(1);

  p.lengthBeats = 1.875;
  p.swing = 60;
  notes[1]!.startBeat = 1.75;
  expect(assertScheduleEventBudget(p, options)).toBe(3);
  expect(assertScheduleEventBudget(p, { ...options, exportRange: { endTick: 900 } })).toBe(1);
});

it.each([false, true])('B1 uses the WAV range end for comp total and density (resolved=%s)', resolved => {
  const { p, notes } = compBudget(258);
  p.lengthBeats = 4;
  p.hiHatChoke = resolved;
  for (const note of notes) note.startBeat = 3.9995;
  notes[0]!.startBeat = 3.998;

  const options = { ...audioBudget, exportRange: { endTick: 1920 } };
  expect(preflightScheduleEventBudget(p, options)).toEqual({ ok: true, eventCount: 1, limit: audioBudget.limit });
  expect(preflightScheduleEventBudget(p, { ...options, limit: 1 })).toEqual({ ok: true, eventCount: 1, limit: 1 });
});

it('A2/B1 charges comp swing drops to the unranged total and applies the ordinary ranged predicate', () => {
  const { p, notes } = compBudget(10_001);
  p.lengthBeats = 4;
  p.swing = 60;
  const folder = p.midiTakeFolders[0]!;
  folder.lengthBeats = 4;
  folder.compSegments = [
    { id: 'active', takeId: 'a', offsetBeats: 0, lengthBeats: 0.375 },
    { id: 'rest', takeId: 'b', offsetBeats: 0.375, lengthBeats: 3.625 },
  ];
  for (const note of notes) {
    note.startBeat = 0.25;
    note.durationBeats = 0.05;
  }
  const options = { ...audioBudget, limit: 10_000 };
  expect(preflightScheduleEventBudget(p, options)).toMatchObject({
    ok: false, reason: 'total', limit: options.limit, observed: 10_001,
  });
  expect(assertScheduleEventBudget(p, { ...options, exportRange: { endTick: 1920 } })).toBe(0);
  expect(assertScheduleEventBudget(p, { ...audioBudget })).toBe(10_001);
});

it('B1 separates stored take + cell counts from audible fragments and stops at runtime limits', () => {
  const {p,notes,unused} = compBudget(20000,0.01);
  unused.push(...notes.map(n => ({...n,id:'unused'+n.id,startBeat:0})));
  p.liveLoopGrid.scenes.push({id:'scene',name:'Scene',launchQuantize:'bar'});
  p.liveLoopGrid.cells.push({id:'cell',sceneId:'scene',trackId:p.tracks[1]!.id,loop:true,lengthBeats:1,
    notes:[{...notes[0]!,id:'cellNote'}]});
  expect(assertScheduleEventBudget(p, audioBudget)).toBe(20000);
  expect(assertScheduleEventBudget(p,{projection:'resolved-stored',limit:40001})).toBe(40001);
  p.tracks[2]!.clips[0]!.notes = [{...notes[0]!,id:'extra'}];
  expect(preflightScheduleEventBudget(p, { projection: 'audible', limit: 20000, includeMidiComp: true }))
    .toMatchObject({ ok: false, observed: 20001 });
  expect(assertScheduleEventBudget(p)).toBe(1);
  const split = compBudget(1);
  split.notes[0]!.durationBeats = 256;
  split.p.midiTakeFolders[0]!.compSegments = ['a','b','a'].map((takeId,i) => ({
    id:'part'+i,takeId,offsetBeats:i,lengthBeats:i===2?254:1,
  }));
  expect(assertScheduleEventBudget(split.p, audioBudget)).toBe(2);
  expect(assertScheduleEventBudget(split.p,{projection:'resolved-stored',limit:1})).toBe(1);
});

it('B1 counts the half-open density window after swing including ordinary notes and zero-probability hits', () => {
  const {p,notes} = compBudget(256);
  for (const n of notes) n.startBeat = 0.25;
  p.tracks[2]!.clips[0]!.notes = [{...notes[0]!,id:'extra',startBeat:1}];
  expect(assertScheduleEventBudget(p, audioBudget)).toBe(257);
  p.swing = 50;
  expect(() => assertScheduleEventBudget(p, audioBudget)).toThrow(ScheduleEventLimitError);
  p.swing = 0;
  p.midiTakeFolders.push({id:'drums',trackId:p.tracks[3]!.id,startBeat:0,lengthBeats:4,
    takes:[{id:'d1',name:'D1',drumEvents:[{id:'hit',lane:'kick',beat:0.25,probability:0,velocity:100}]},
      {id:'d2',name:'D2',drumEvents:[]}],compSegments:[{id:'s',takeId:'d1',offsetBeats:0,lengthBeats:4}]});
  expect(() => assertScheduleEventBudget(p, audioBudget)).toThrow(ScheduleEventLimitError);
});

it('B1 applies the 200000 saved ceiling to unused takes alongside resolved placements', () => {
  const p = linkedNoteProject(200,999);
  const {p:source,unused} = compBudget(0);
  const folder = source.midiTakeFolders[0]!;
  folder.trackId = p.tracks[1]!.id;
  folder.lengthBeats = folder.compSegments[0]!.lengthBeats = 4;
  p.midiTakeFolders.push(folder);
  for (let i=0;i<200;i++) unused.push({id:'u'+i,startBeat:0,durationBeats:1,pitch:60,velocity:80});
  expect(validateProject(p).ok).toBe(true);
  unused.push({...unused[0]!,id:'over'});
  expect(validateProject(p).ok).toBe(false);
});
