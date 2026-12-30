import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { parseMidiFile, projectToMidi } from '@cts/midi-io';
import {
  assertScheduleEventBudget, createEmptyProject, createTrack, createTrackSampler, decodeProjectJson,
  duplicateMidiTake, encodeProjectJson, flattenMidiTakeFolder, groupMidiClipsIntoTakeFolder, paintMidiCompRange, realizeChordTrack, resolveDrumOccurrence,
  resolveExportRange, retainWavSources, WAV_SCHEDULE_EVENT_BUDGET,
  MIN_EVENT_DURATION_BEATS, RUNTIME_SCHEDULE_EVENT_BUDGET, ScheduleEventLimitError, selectMidiTake, type DrumLane, type MidiTakeFolder, type NoteEvent, type Project, type V15Result,
} from '@cts/project-model';
import { samplerFixture } from '../../e2e/samplerFixture';
import { setAudioAssetBytesResolver } from '../../src/audio/audioAssetResolver';
import { DrumVoiceManager } from '../../src/audio/drums';
import { getAudioEngine } from '../../src/audio/engine';
import { buildScheduleEvents, type NoteScheduleEvent } from '../../src/audio/events';
import { buildLiveSchedule, hasScheduleContentChanged, initAudioBridge } from '../../src/audio/playback';
import { createScheduleEventIndex, preflightLoopScheduleDensity } from '../../src/audio/scheduler';
import { triggerContentChanged } from '../../src/audio/sidechain';
import { SynthVoiceManager } from '../../src/audio/synth';
import { SamplerVoiceManager } from '../../src/audio/sampler';
import { computeTrackFreezeKey } from '../../src/audio/trackFreeze';
import * as wav from '../../src/audio/wav';
import { freezeTrack, getFrozenEntry, getTrackFreezeStatus } from '../../src/features/mixer/trackFreezeStore';
import { hasPlaybackTopologyChanged, useStore } from '../../src/state/store';
import { installRecordingContext, liveContext, wavBytes } from './phase6h-context';

const state = useStore.getState;
const pcm = Uint8Array.from(samplerFixture());
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
function result<T>(r: V15Result<T>) {
  if (!r.ok) throw Error(JSON.stringify(r.error));
  return r.project;
}
function roundtrip(p: Project) {
  const encoded = encodeProjectJson(p);
  if (!encoded.ok) throw Error(JSON.stringify(encoded.error));
  const decoded = decodeProjectJson(encoded.json);
  if (!decoded.ok) throw Error('failed to reopen');
  return decoded.project;
}
function note(id:string, startBeat=0, durationBeats=1, pitch=60): NoteEvent {
  return {id,startBeat,durationBeats,pitch,velocity:80};
}
function fixture(sample=false) {
  const p = createEmptyProject({lengthBars:1,bpm:120});
  p.id = state().project.id;
  p.tempoMap = [{id:'tempo',beat:0,bpm:120,curve:'linear'},{id:'end',beat:2,bpm:80}];
  const t = p.tracks[1]!, d = p.tracks[3]!;
  t.clips = d.clips = [];
  if (sample) {
    const asset = {id:'pcm',availability:'ready' as const,originalName:'tone.wav',mediaType:'audio/wav' as const,
      frameCount:48000,sampleRate:48000,channelCount:2,byteLength:pcm.length,
      checksumSha256:createHash('sha256').update(pcm).digest('hex')};
    p.audioAssets.push(asset);
    t.sampler = createTrackSampler(asset);
    t.sampler.loop.enabled = true;
  }
  p.expressionMaps = [{id:'map',trackId:t.id,name:'Map',articulations:[
    {id:'art',name:'Accent',shortName:'A',gateRatio:0.125,velocityOffset:126,attackScale:4,releaseScale:0.125},
    {id:'unused',name:'Unused',shortName:'U'},
  ]}];
  const notes: NoteEvent[] = [{...note('n'),expression:{pressure:0,timbre:0,pitchBendCents:4800},articulationId:'art'}];
  const f: MidiTakeFolder = {id:'f',trackId:t.id,startBeat:0,lengthBeats:4,
    takes:[{id:'a',name:'A',notes,controlEvents:[
      {id:'bend',beat:0,control:'pitchBend',value:1},{id:'to',beat:1,control:'pitchBend',value:-1},
      {id:'exp',beat:0,control:'expression',value:0.8},{id:'mod',beat:0,control:'modulation',value:0.4},
    ]},{id:'b',name:'B',notes:[]}],
    compSegments:[{id:'s',takeId:'a',offsetBeats:0,lengthBeats:4}]};
  const drum: MidiTakeFolder = {id:'df',trackId:d.id,startBeat:0,lengthBeats:4,
    takes:[{id:'da',name:'Drums',drumEvents:[
      {id:'open',lane:'openHat',beat:0,velocity:86},
      {id:'kick',lane:'kick',beat:0,velocity:90,probability:0.65},
      {id:'close',lane:'closedHat',beat:0.0751,velocity:82},
    ]},{id:'db',name:'Rest',drumEvents:[]}],
    compSegments:[{id:'ds',takeId:'da',offsetBeats:0,lengthBeats:4}]};
  p.midiTakeFolders = [f,drum];
  return {p,t,d,f,drum,notes};
}

it.each([false,true])('A1/F2 cuts keys and pedal tails, restarts CC at each A and flattens exactly (resolved=%s)', resolved => {
  const {p,f,t} = fixture();
  p.hiHatChoke = resolved;
  p.midiTakeFolders = [f];
  const a = f.takes[0]!;
  if (!('notes' in a)) throw Error();
  a.notes.push(note('held',0,3,62),note('right',1,0.25,63),note('tiny',0.9995,0.01,64),note('again',2.5,0.25));
  a.controlEvents!.push({id:'down',control:'sustain',beat:0.5,value:0.5},
    {id:'up',control:'sustain',beat:3.5,value:0},{id:'cc11',control:'expression',beat:4,value:0},
    {id:'cc1',control:'modulation',beat:4,value:0.8},{id:'bend2',control:'pitchBend',beat:3,value:1});
  const aba = result(paintMidiCompRange(p,{folderId:f.id,takeId:'b',startBeat:1,endBeat:2}));
  const events = buildLiveSchedule(aba);
  const voices = events.events.map(e=>({beat:e.beat,...e.payload as NoteScheduleEvent}));
  expect(voices.filter(v=>v.beat===0).map(v=>v.pitch)).toEqual([60,62]);
  expect(voices.some(v=>v.beat>=1 && v.beat<2)).toBe(false);
  expect(voices[0]).toMatchObject({performance:{velocity:127,durationBeats:0.125,expression:{pressure:0}},
    midiExpression:{pitchBendCurve:[{offsetBeats:0.125,cents:150}]}});
  const restart = voices.find(v=>v.beat===2 && v.pitch===60)!;
  expect(restart.durationBeats).toBe(0.5);
  expect(restart.midiExpression!.expression).toBeCloseTo(0.4);
  expect(restart.midiExpression!.modulation).toBeCloseTo(0.6);
  expect(restart.midiExpression!.pitchBendCents ?? 0).toBe(0);
  expect(voices.find(v=>v.beat===2 && v.pitch===62)!.durationBeats).toBe(1.5);
  const flat = roundtrip(result(flattenMidiTakeFolder(aba,{folderId:f.id})));
  expect(flat.tracks.find(track=>track.id===t.id)!.clips).toHaveLength(3);
  expect(buildLiveSchedule(flat).events).toEqual(events.events);
  expect(wav.buildWavScheduleEvents(flat)).toEqual(wav.buildWavScheduleEvents(aba));
  const silent = result(selectMidiTake(aba,{folderId:f.id,takeId:'b'}));
  expect(result(flattenMidiTakeFolder(silent,{folderId:f.id})).tracks[1]!.clips).toMatchObject([{notes:[],lengthBeats:4}]);
});

it('A1 keeps CC ties and endpoint ramps without inventing a first point outside the cut', () => {
  const {p,f} = fixture();
  p.midiTakeFolders=[f];
  const a=f.takes[0]!;
  if (!('notes' in a)) throw Error();
  p.expressionMaps[0]!.articulations[0]!.gateRatio=4;
  a.controlEvents = [{id:'z',control:'expression',value:0.9,beat:0},{id:'a1',control:'expression',value:0,beat:0},
    {id:'outside',control:'pitchBend',beat:2,value:1}];
  const cut = () => buildScheduleEvents(result(paintMidiCompRange(p,{folderId:'f',takeId:'b',startBeat:1,endBeat:4})))[0]!.payload;
  expect(cut()).toMatchObject({performance:{durationBeats:1},midiExpression:{expression:0.9}});
  expect(cut()).not.toHaveProperty('midiExpression.pitchBendCurve');
  a.controlEvents.push({id:'at',control:'pitchBend',beat:1,value:0.5});
  expect(cut()).toHaveProperty('midiExpression.pitchBendCurve',[{offsetBeats:1,cents:100}]);
});

it.each([
  { name: 'uncut notes', durations: [1], canFlatten: true, hasOnsetPoint: true },
  { name: 'cut notes', durations: [2], canFlatten: true, hasOnsetPoint: true },
  { name: 'mixed notes', durations: [1, 2], canFlatten: false, hasOnsetPoint: true },
  { name: 'a cut note with its first bend after the edge', durations: [2], canFlatten: true, hasOnsetPoint: false },
])('S5 preserves the original pitch bend at a comp edge with $name', ({ durations, canFlatten, hasOnsetPoint }) => {
  const { p, f } = fixture();
  p.hiHatChoke = false;
  p.expressionMaps = [];
  p.midiTakeFolders = [f];
  f.lengthBeats = f.compSegments[0]!.lengthBeats = 2;
  const take = f.takes[0]!;
  if (!('notes' in take)) throw new Error('MIDI take expected');
  take.notes = durations.map(duration => note('note-' + duration, 0, duration, 59 + duration));
  take.controlEvents = [
    { id: 'bend-start', beat: 0, control: 'pitchBend', value: 0 },
    { id: 'bend-end', beat: 2, control: 'pitchBend', value: 1 },
  ];
  if (!hasOnsetPoint) take.controlEvents.shift();
  const bends = (events: ReturnType<typeof buildScheduleEvents>) =>
    events.map(({ payload }) => (payload as NoteScheduleEvent).midiExpression);
  const expectedBends = (cents: number, offsetBeats: number) => durations.map(duration =>
    duration === 1 ? undefined : { pitchBendCents: 0, pitchBendCurve: [{ offsetBeats, cents }] });
  expect(bends(buildScheduleEvents(p))).toEqual(expectedBends(200, 2));

  const comp = result(paintMidiCompRange(p, { folderId: f.id, takeId: 'b', startBeat: 1, endBeat: 2 }));
  const live = buildLiveSchedule(comp).events;
  expect(live).toMatchObject(durations.map(duration => ({ beat: 0, payload: { pitch: 59 + duration, durationBeats: 1 } })));
  expect(bends(live)).toEqual(expectedBends(100, 1));
  expect(wav.buildWavScheduleEvents(comp)).toEqual(live);

  const before = structuredClone(comp);
  const idFactory = vi.fn((kind: string) => kind + '-flatten-' + idFactory.mock.calls.length);
  const flattened = flattenMidiTakeFolder(comp, { folderId: f.id }, { idFactory });
  expect(comp).toEqual(before);
  if (!canFlatten) {
    expect(flattened).toMatchObject({ ok: false, error: { code: 'midi-flatten-unrepresentable' } });
    expect(idFactory).not.toHaveBeenCalled();
    return;
  }
  const flat = roundtrip(result(flattened));
  const expectedPoints = hasOnsetPoint ? [[0, 0]] : [];
  if (durations.includes(2)) expectedPoints.push([1, 0.5]);
  expect(flat.tracks[1]!.clips[0]!.controlPoints?.map(({ beat, value }) => [beat, value])).toEqual(expectedPoints);
  expect(buildLiveSchedule(flat).events).toEqual(live);
  expect(wav.buildWavScheduleEvents(flat)).toEqual(live);
  const midiTrack = parseMidiFile(projectToMidi(flat)).tracks.find(track => track.name === flat.tracks[1]!.name)!;
  const exportedBends = midiTrack.controlEvents?.filter(point => point.control === 'pitchBend');
  expect(exportedBends?.map(({ beat, value }) => [beat, value]))
    .toEqual(expectedPoints.map(([beat, value]) => [beat, value === 0.5 ? 4096 / 8191 : value]));
});

it('D1/A1 preserves bend interpolation and the shortened ramp at the same comp boundary', () => {
  const { p, f, notes } = fixture();
  p.midiTakeFolders = [f];
  p.expressionMaps[0]!.articulations[0]!.gateRatio = 0.5;
  notes[0]!.durationBeats = 2;
  notes.push(note('short', 1, 0.5, 62));
  const take = f.takes[0]!;
  if (!('notes' in take)) throw new Error('MIDI take expected');
  take.controlEvents = [
    { id: 'bend-start', beat: 0, control: 'pitchBend', value: 0 },
    { id: 'bend-z', beat: 2, control: 'pitchBend', value: 1 },
    { id: 'bend-a', beat: 2, control: 'pitchBend', value: -1 },
  ];
  // Keep the left clip exactly at the CC limit, including both boundary points.
  take.controlEvents.push(...Array.from({ length: 1021 }, (_, i) => ({
    id: 'mod-' + i, beat: 0, control: 'modulation' as const, value: 0,
  })));
  const cut = result(paintMidiCompRange(p, { folderId: f.id, takeId: 'b', startBeat: 2, endBeat: 4 }));
  const bends = (project: Project) => buildScheduleEvents(project).map(({ payload }) =>
    (payload as NoteScheduleEvent).midiExpression);
  const expected = [
    { pitchBendCents: 0, pitchBendCurve: [{ offsetBeats: 1, cents: 100 }] },
    { pitchBendCents: -100 },
  ];
  expect(bends(p)).toEqual(expected);
  expect(bends(cut)).toEqual(expected);

  let id = 0;
  const flat = result(flattenMidiTakeFolder(cut, { folderId: f.id }, {
    idFactory: kind => kind + '-' + (9999 - id++),
  }));
  expect(flat.tracks[1]!.clips[0]!.controlPoints).toHaveLength(1024);
  expect(bends(roundtrip(flat))).toEqual(expected);
});

function fractionalLegacyComp(durationBeats: number) {
  const { p, f } = fixture();
  p.hiHatChoke = false;
  p.midiTakeFolders = [f];
  p.expressionMaps = [];
  const take = f.takes[0]!;
  if (!('notes' in take)) throw new Error('MIDI take expected');
  take.notes = [note('fractional', 0.13, durationBeats)];
  take.controlEvents = [
    { id: 'bend-start', beat: 0, control: 'pitchBend', value: 0 },
    { id: 'bend-a', beat: 1.14, control: 'pitchBend', value: -1 },
    { id: 'bend-z', beat: 1.14, control: 'pitchBend', value: 1 },
  ];
  f.compSegments = [
    { id: 'left', takeId: 'a', offsetBeats: 0, lengthBeats: 1.14 },
    { id: 'right', takeId: 'b', offsetBeats: 1.14, lengthBeats: 4 - 1.14 },
  ];

  return { p, f, take };
}

it.each(['same tick and lane', 'different lane', 'different tick', 'unselected take'] as const)(
  'F2 only lets a later selected drum hit cover a Flatten collision at the same tick and lane (%s)', scenario => {
    const { p, d } = fixture();
    p.hiHatChoke = true;
    const folders: MidiTakeFolder[] = [1, 2, 3].map(lengthBeats => {
      const id = `drums-${lengthBeats}`;
      const later = lengthBeats === 3;
      return {
        id, trackId: d.id, startBeat: 0, lengthBeats,
        takes: [{ id: `${id}-hits`, name: 'Hits', drumEvents: [{
          id: `${id}-hit`, lane: later && scenario === 'different lane' ? 'snare' : 'kick',
          beat: later && scenario === 'different tick' ? 0.25 : 0, velocity: 60 + 10 * lengthBeats,
        }] }, { id: `${id}-empty`, name: 'Rest', drumEvents: [] }],
        compSegments: [{
          id: `${id}-segment`, takeId: later && scenario === 'unselected take' ? `${id}-empty` : `${id}-hits`,
          offsetBeats: 0, lengthBeats,
        }],
      };
    });
    p.midiTakeFolders = folders;

    const flattened = flattenMidiTakeFolder(p, { folderId: folders[1]!.id });
    if (scenario !== 'same tick and lane') {
      expect(flattened).toMatchObject({ ok: false, error: { code: 'midi-flatten-unrepresentable' } });
      return;
    }

    const before = buildScheduleEvents(p);
    expect(before).toHaveLength(1);
    expect(before[0]).toMatchObject({ beat: 0, payload: { lane: 'kick', velocity: 90 } });
    const flat = result(flattened);
    expect(flat.midiTakeFolders).toEqual([folders[0], folders[2]]);
    expect(buildScheduleEvents(flat)).toEqual(before);
    expect(wav.buildWavScheduleEvents(flat)).toEqual(wav.buildWavScheduleEvents(p));
  },
);

it.each([
  { laterBeat: 0, probability: 1 },
  { laterBeat: 0.0005, probability: 0 },
])('F2 preserves drum schedule order when a later kick replaces an earlier kick (probability=$probability)', ({
  laterBeat, probability,
}) => {
  const { p, d } = fixture();
  p.hiHatChoke = true;
  const lanes: DrumLane[] = ['kick', 'snare', 'kick'];
  p.midiTakeFolders = lanes.map((lane, index) => {
    const id = `f${index}`;
    const takeId = `${id}-hits`;
    const lengthBeats = index + 1;
    return {
      id, trackId: d.id, startBeat: 0, lengthBeats,
      takes: [{ id: takeId, name: 'Hits', drumEvents: [{
        id: `${id}-hit`, lane, beat: index === 2 ? laterBeat : 0,
        velocity: 70 + index * 10, probability: index === 2 ? probability : 1,
      }] }, { id: `${id}-empty`, name: 'Rest', drumEvents: [] }],
      compSegments: [{ id: `${id}-segment`, takeId, offsetBeats: 0, lengthBeats }],
    };
  });

  const before = buildScheduleEvents(p);
  expect(before).toMatchObject([
    { beat: 0, payload: { lane: 'snare', eventId: 'f1-hit', velocity: 80, probability: 1 } },
    { beat: 0, payload: { lane: 'kick', eventId: 'f2-hit', velocity: 90, probability } },
  ]);
  const flat = result(flattenMidiTakeFolder(p, { folderId: 'f1' }));
  expect(buildScheduleEvents(flat)).toEqual(before);
});

const fractionalEndBends = [
  { offsetBeats: 1.14 - 0.13, cents: -200 },
  { offsetBeats: 1.14 - 0.13, cents: 200 },
];

it('F2 keeps both bends after flattening a fractional legacy comp endpoint', () => {
  const { p, f } = fractionalLegacyComp(1.5);
  const live = buildLiveSchedule(p).events;
  expect(live).toHaveLength(1);
  expect(live[0]!.payload).toHaveProperty('midiExpression.pitchBendCurve', fractionalEndBends);

  const flat = roundtrip(result(flattenMidiTakeFolder(p, { folderId: f.id })));
  expect(buildLiveSchedule(flat).events).toEqual(live);
  expect(wav.buildWavScheduleEvents(flat)).toEqual(live);
});

it('A1 keeps both bends when CC64 releases at a fractional legacy comp endpoint', () => {
  const { p, f, take } = fractionalLegacyComp(0.5);
  take.controlEvents!.push(
    { id: 'pedal-down', beat: 0.25, control: 'sustain', value: 1 },
    { id: 'pedal-up', beat: 1.14, control: 'sustain', value: 0 },
  );

  const live = buildLiveSchedule(p).events;
  expect(live).toHaveLength(1);
  expect(live[0]!.payload).toMatchObject({
    durationBeats: 1.14 - 0.13,
    midiExpression: { pitchBendCurve: fractionalEndBends },
  });
  expect(wav.buildWavScheduleEvents(p)).toEqual(live);

  const flat = roundtrip(result(flattenMidiTakeFolder(p, { folderId: f.id })));
  expect(buildLiveSchedule(flat).events).toEqual(live);
});

it.each([1, 0.7])('F2 keeps the terminal bend in legacy comp [0.1, 1) with key duration %s', duration => {
  const { p, f, take } = fractionalLegacyComp(duration);
  const left = 0.1, right = 1, start = 0.3;
  const length = right - left;
  take.notes = [note('fractional', start, duration)];
  take.controlEvents = [{ id: 'bend-end', beat: right, control: 'pitchBend', value: 1 }];
  f.compSegments = [
    { id: 'left', takeId: 'b', offsetBeats: 0, lengthBeats: left },
    { id: 'middle', takeId: 'a', offsetBeats: left, lengthBeats: length },
    { id: 'right', takeId: 'b', offsetBeats: right, lengthBeats: 4 - right },
  ];

  const live = buildLiveSchedule(p).events;
  expect(live).toHaveLength(1);
  expect(live[0]!.payload).toHaveProperty('midiExpression.pitchBendCurve', [{ offsetBeats: expect.any(Number), cents: 200 }]);
  const flat = result(flattenMidiTakeFolder(p, { folderId: f.id }));
  expect(buildLiveSchedule(flat).events).toEqual(live);
  expect(buildLiveSchedule(roundtrip(flat)).events).toEqual(live);
  const localDuration = length - (start - left);
  expect(live[0]!.payload).toMatchObject({
    durationBeats: localDuration,
    midiExpression: { pitchBendCurve: [{ offsetBeats: localDuration, cents: 200 }] },
  });
});

function fractionalLegacyCompWindow(left: number, length: number) {
  const { p, f, take } = fractionalLegacyComp(1);
  const right = left + length;
  f.compSegments = [
    { id: 'left', takeId: 'b', offsetBeats: 0, lengthBeats: left },
    { id: 'middle', takeId: 'a', offsetBeats: left, lengthBeats: length },
    { id: 'right', takeId: 'b', offsetBeats: right, lengthBeats: 4 - right },
  ];
  return { p, f, take, right };
}

it.each([
  { left: 0.0015, length: 0.0026416666666666663, start: 0.0031, canFlatten: true },
  { left: 0.0061, length: 0.001731666666666666, start: 0.00679, canFlatten: false },
])('A1/F2 preserves a right-clipped note one ULP below the local minimum at $left', ({
  left, length, start, canFlatten,
}) => {
  const { p, f, take, right } = fractionalLegacyCompWindow(left, length);
  const min = MIN_EVENT_DURATION_BEATS;
  const localStart = start - left;
  expect(right - start).toBeGreaterThanOrEqual(min);
  expect(min - (length - localStart)).toBe(2 ** -62);
  expect(localStart + min <= length).toBe(canFlatten);

  take.notes = [note('clipped', start), note('too-short', start + min / 2, 1, 62)];
  take.controlEvents = [
    { id: 'bend-end', beat: right, control: 'pitchBend', value: 1 },
    { id: 'cc11', beat: start, control: 'expression', value: 0 },
  ];

  const live = buildLiveSchedule(p).events;
  expect(live).toHaveLength(1);
  expect(live[0]).toMatchObject({
    beat: start,
    payload: { pitch: 60, durationBeats: min, midiExpression: {
      expression: 0,
      pitchBendCurve: [{ offsetBeats: expect.closeTo(min, 15), cents: 200 }],
    } },
  });
  expect(buildLiveSchedule(roundtrip(p)).events).toEqual(live);
  expect(wav.buildWavScheduleEvents(p)).toEqual(live);
  const before = structuredClone(p);
  const idFactory = vi.fn(() => 'unused-id');
  const flatten = flattenMidiTakeFolder(p, { folderId: f.id }, canFlatten ? undefined : { idFactory });
  if (!canFlatten) {
    expect(flatten).toMatchObject({ ok: false, error: { code: 'midi-flatten-unrepresentable' } });
    expect(idFactory).not.toHaveBeenCalled();
    expect(p).toEqual(before);
    return;
  }
  const flat = result(flatten);
  const clip = flat.tracks[1]!.clips.find(clip => clip.notes?.length)!;
  const projected = clip.notes![0]!;
  expect(projected.startBeat).toBe(localStart);
  expect(clip.startBeat + projected.startBeat).toBe(start);
  expect(projected.durationBeats).toBe(min);
  expect(projected.startBeat + projected.durationBeats).toBe(clip.lengthBeats);
  expect(buildLiveSchedule(flat).events).toEqual(live);
  const reloaded = roundtrip(flat);
  expect(buildLiveSchedule(reloaded).events).toEqual(live);
  expect(wav.buildWavScheduleEvents(reloaded)).toEqual(live);
});

it('Round 13 A1/F2 samples CC11 at the authored onset of a minimum gate', () => {
  const left = 0.0061, length = 0.001731666666666666, start = 0.00679;
  const { p, take, right } = fractionalLegacyCompWindow(left, length);
  const min = MIN_EVENT_DURATION_BEATS;
  expect(right - start).toBeGreaterThanOrEqual(min);
  expect((start - left) + min - length).toBe(2 ** -62);
  take.notes = [note('clipped', start)];
  take.controlEvents = [{ id: 'cc11', beat: start, control: 'expression', value: 0 }];

  const live = buildLiveSchedule(p).events;
  expect(live).toMatchObject([{ beat: start, payload: { durationBeats: min, midiExpression: { expression: 0 } } }]);
  expect(wav.buildWavScheduleEvents(roundtrip(p))).toEqual(live);
});

it.each([0, 1])('A1/F2 preserves CC11 before its first point and rejects the local beat collision (folder start %s)', base => {
  const left = 0.125 + 2 ** -54, start = 0.75, ccBeat = start + 2 ** -53;
  const { p, f, take } = fractionalLegacyCompWindow(left, 1 - left);
  f.startBeat = base;
  p.lengthBars = 2;
  p.lengthBeats = 8;
  expect(ccBeat).toBeGreaterThan(start);
  expect(ccBeat - left).toBe(start - left);
  expect((base + left) + (start - left)).toBe(base + start);
  take.notes = [note('before-cc', start, 0.125)];
  take.controlEvents = [{ id: 'cc11', beat: ccBeat, control: 'expression', value: 0 }];

  const live = buildLiveSchedule(p).events;
  expect(live).toHaveLength(1);
  expect.soft(live[0]!.payload).not.toHaveProperty('midiExpression');
  expect(wav.buildWavScheduleEvents(roundtrip(p))).toEqual(live);

  const before = structuredClone(p);
  let id = 0;
  const idFactory = vi.fn((kind: string) => 'round25-' + kind + '-' + id++);
  expect.soft(flattenMidiTakeFolder(p, { folderId: f.id }, { idFactory }))
    .toMatchObject({ ok: false, error: { code: 'midi-flatten-unrepresentable' } });
  expect.soft(idFactory).not.toHaveBeenCalled();
  expect(p).toEqual(before);
});

it('Round 13 A1 excludes a take intersection one ULP below the minimum', () => {
  const left = 0.0011, length = 0.0012416666666666665, start = 0.0013;
  const { p, f, take, right } = fractionalLegacyCompWindow(left, length);
  const min = MIN_EVENT_DURATION_BEATS;
  expect(min - (right - start)).toBe(2 ** -62);
  expect(length - (start - left)).toBe(min);
  take.notes = [note('too-short', start)];
  take.controlEvents = [];

  expect(buildLiveSchedule(p).events).toEqual([]);
  expect(wav.buildWavScheduleEvents(roundtrip(p))).toEqual([]);
  const flat = result(flattenMidiTakeFolder(p, { folderId: f.id }));
  expect(flat.tracks[1]!.clips).toMatchObject([{ notes: [], lengthBeats: f.lengthBeats }]);
  expect(buildLiveSchedule(roundtrip(flat)).events).toEqual([]);
});

it.each([2, 4])('S5 preserves live and WAV pedal releases ending at beat %s', right => {
  const { p, f } = fixture();
  p.midiTakeFolders = [f];
  const take = f.takes[0]!;
  if (!('notes' in take)) throw Error();
  take.notes = [note('held')];
  take.controlEvents = [
    { id: 'down', beat: 0, control: 'sustain', value: 1 },
    { id: 'b-up', beat: right, control: 'sustain', value: 0 },
    { id: 'a-down', beat: right, control: 'sustain', value: 1 },
  ];
  const comp = right === f.lengthBeats ? p : result(paintMidiCompRange(p, {
    folderId: f.id, takeId: 'b', startBeat: right, endBeat: f.lengthBeats,
  }));
  const flat = roundtrip(result(flattenMidiTakeFolder(comp, { folderId: f.id })));
  expect(flat.tracks[1]!.clips[0]!.controlPoints).toEqual(take.controlEvents);
  const live = buildLiveSchedule(comp).events;
  expect(live).toMatchObject([{ beat: 0, payload: { pitch: 60, durationBeats: right } }]);
  expect(buildLiveSchedule(flat).events).toEqual(live);
  expect(wav.buildWavScheduleEvents(flat)).toEqual(wav.buildWavScheduleEvents(comp));
});

it.each([0.043, 0.03])('A1/F2 preserves a minimum-length CC64 tail starting at %s', left => {
  const { p, f, take } = fractionalLegacyComp(0.01);
  const length = MIN_EVENT_DURATION_BEATS;
  const right = left + length;
  take.notes = [note('held', 0, 0.01)];
  take.controlEvents = [
    { id: 'pedal-down', beat: 0, control: 'sustain', value: 1 },
    { id: 'pedal-up', beat: right, control: 'sustain', value: 0 },
  ];
  f.compSegments = [
    { id: 'left', takeId: 'b', offsetBeats: 0, lengthBeats: left },
    { id: 'middle', takeId: 'a', offsetBeats: left, lengthBeats: length },
    { id: 'right', takeId: 'b', offsetBeats: right, lengthBeats: 4 - right },
  ];

  const live = buildLiveSchedule(p).events;
  expect(live).toHaveLength(1);
  const flat = result(flattenMidiTakeFolder(p, { folderId: f.id }));
  expect(buildLiveSchedule(flat).events).toEqual(live);
  expect(buildLiveSchedule(roundtrip(flat)).events).toEqual(live);
  expect(live).toMatchObject([{ beat: left, payload: { pitch: 60, durationBeats: length } }]);
});

it.each(['comp', 'clip'])('A1 preserves the pitch bend ramp when swing shortens a %s note', source => {
  const { p, t, f } = fixture();
  p.swing = 60;
  p.expressionMaps = [];
  const notes = [note('swung', 0.25, 0.75)];
  const controlPoints = [
    { id: 'bend-start', beat: 0.25, control: 'pitchBend' as const, value: 0 },
    { id: 'bend-end', beat: 1, control: 'pitchBend' as const, value: 1 },
  ];
  p.midiTakeFolders = source === 'comp' ? [{
    ...f, lengthBeats: 1,
    takes: [{ id: 'a', name: 'A', notes, controlEvents: controlPoints }],
    compSegments: [{ id: 's', takeId: 'a', offsetBeats: 0, lengthBeats: 1 }],
  }] : [];
  if (source === 'clip') {
    t.clips = [{ id: 'clip', trackId: t.id, type: 'midi', startBeat: 0, lengthBeats: 1,
      loop: false, notes, controlPoints }];
  }

  const expected = [{ beat: 0.4, payload: expect.objectContaining({
    durationBeats: 0.6,
    midiExpression: { pitchBendCents: 0, pitchBendCurve: [{ offsetBeats: 0.6, cents: expect.closeTo(160) }] },
  }) }];
  expect(buildLiveSchedule(p).events).toEqual(expected);
  expect(wav.buildWavScheduleEvents(p)).toEqual(expected);
});

it.each([['cc1', 'cc2'], ['cc2', 'cc1'], ['é', 'e\u0301']])(
  'D1/A1 preserves a shortened bend ramp with duplicate controls %s and %s',
  (first, second) => {
    const { p, f } = fixture();
    p.midiTakeFolders = [f];
    p.expressionMaps[0]!.articulations[0]!.gateRatio = 0.5;
    const take = f.takes[0]!;
    if (!('notes' in take)) throw new Error('MIDI take expected');
    take.notes[0]!.durationBeats = 2;
    take.controlEvents = [
      { id: 'bend-z', beat: 1.5, control: 'pitchBend', value: 1 },
      { id: 'bend-a', beat: 1.5, control: 'pitchBend', value: -1 },
      { id: 'bend-start', beat: 0, control: 'pitchBend', value: 0 },
    ];
    const ids = [first, second, 'new-start'];
    const copy = duplicateMidiTake(p, { folderId: f.id, takeId: take.id }, {
      idFactory: kind => kind === 'cc' ? ids.shift()! : 'new-' + kind,
    });
    if (!copy.ok) throw new Error(JSON.stringify(copy.error));
    const selected = result(selectMidiTake(copy.project, { folderId: f.id, takeId: copy.takeId }));
    const flattened = result(flattenMidiTakeFolder(selected, { folderId: f.id }));
    const curve = (project: Project) =>
      (buildScheduleEvents(project)[0]!.payload as NoteScheduleEvent).midiExpression?.pitchBendCurve;

    const expected = [{ offsetBeats: 1, cents: expect.closeTo(200 / 1.5) }];
    expect([curve(p), curve(selected), curve(roundtrip(selected)), curve(roundtrip(flattened))])
      .toEqual([expected, expected, expected, expected]);
  },
);

it('A1 suppresses chord backing before swing drop only for arrangement audio', () => {
  const {p,f,notes} = fixture();
  p.expressionMaps=[];
  notes[0]!.articulationId = undefined;
  p.midiTakeFolders=[f];
  f.trackId=p.tracks[0]!.id;
  p.chordTrack=[{id:'chord',startBeat:0,durationBeats:1,symbol:'C',root:'C',quality:'major',notes:[60,64,67]}];
  p.swing=60;
  Object.assign(notes[0]!,{startBeat:3.75,durationBeats:0.1});
  f.lengthBeats=f.compSegments[0]!.lengthBeats=3.875;
  expect(realizeChordTrack(p)!.notes.length).toBeGreaterThan(0);
  expect(buildScheduleEvents(p)).toEqual([]);
  expect(assertScheduleEventBudget(p, { ...RUNTIME_SCHEDULE_EVENT_BUDGET, includeMidiComp: true })).toBe(1);
  expect(assertScheduleEventBudget(p)).toBe(realizeChordTrack(p)!.notes.length);
  f.compSegments[0]!.takeId='b';
  expect(buildScheduleEvents(p)).toHaveLength(realizeChordTrack(p)!.notes.length);
});

it.each([false,true])('A2/F2 matches live, WAV, selected, range, bus and frozen voices (sampler=%s)', async sample=>{
  const initial=state();
  const {p,t,d} = fixture(sample);
  const bus=createTrack('Output','bus');
  p.tracks.push(bus);
  p.audioRouting.outputs.find(o=>o.sourceTrackId===t.id)!.destination={type:'bus',trackId:bus.id};
  p.audioRouting.outputs.push({sourceTrackId:bus.id,destination:{type:'master'}});
  const flat=roundtrip(result(flattenMidiTakeFolder(result(flattenMidiTakeFolder(p,{folderId:'f'})),{folderId:'df'})));
  expect(buildLiveSchedule(flat).events).toEqual(buildLiveSchedule(p).events);
  const resolved=buildLiveSchedule(p).events.map(e=>resolveDrumOccurrence(e)).filter(Boolean);
  expect(wav.buildWavScheduleEvents(flat)).toEqual(resolved);
  expect(resolved).toContainEqual(expect.objectContaining({payload:expect.objectContaining({
    lane:'openHat',chokedAtBeat:0.075,voiceSeed:expect.any(Number),
  })}));
  const log:string[]=[];
  const context=liveContext(log);
  Object.assign(context,{currentTime:3});
  vi.spyOn(getAudioEngine(),'now').mockImplementation(()=>context.currentTime);
  const restore=setAudioAssetBytesResolver({resolve:async()=>pcm});
  const prototype=sample?SamplerVoiceManager.prototype:SynthVoiceManager.prototype;
  const writes: unknown[] = [];
  const original = prototype.noteOn;
  const notes = vi.spyOn(prototype,'noteOn').mockImplementation(function (this: typeof prototype, ...args) {
    const start = log.length;
    const voice = Reflect.apply(original, this, args);
    for (const line of log.slice(start)) {
      const match = /^(.+)\.(setValueAtTime|linearRampToValueAtTime|exponentialRampToValueAtTime)\((.*)\)$/.exec(line);
      if (!match) continue;
      const [value, time] = JSON.parse(match[3]!);
      writes.push([match[1]!.replace(/#\d+/g,''), match[2], value, Math.round((time-args[1])*48000)]);
    }
    return voice;
  });
  const hits=vi.spyOn(DrumVoiceManager.prototype,'trigger');
  const trace=(origin:number)=>({
    writes:writes.splice(0),
    notes:notes.mock.calls.splice(0).map(([pitch,time,...rest])=>[pitch,Math.round((time-origin)*48000),...rest]),
    hits:hits.mock.calls.splice(0).map(([lane,time,v,seed,choke])=>[lane,Math.round((time-origin)*48000),v,seed,
      choke && "stopTime" in choke ? Math.round((choke.stopTime-origin)*48000) : choke]),
  });
  const dispose=initAudioBridge();
  useStore.setState({project:p});
  try {
    state().play();
    await vi.waitFor(()=>expect(hits.mock.calls.length).toBe(resolved.length-1));
    const live=trace(notes.mock.calls[0]![1]);
    expect(live.notes).toHaveLength(1);
    expect(JSON.stringify(live.writes)).toContain("detune");
    state().stop();
    for (const project of [p,flat]) {
      installRecordingContext(log);
      await wavBytes(wav.renderProjectToWav(project));
      expect(trace(0)).toEqual(live);
      const range={startBeat:0.025,endBeat:0.1,startTick:12,endTick:48};
      await wavBytes(wav.renderProjectToWav(project,{range}));
      expect(trace(0)).toEqual(live);
      await wavBytes(wav.renderBusTrackToWav(project,bus.id));
      expect(trace(0)).toEqual({...live,hits:[]});
      for (const id of [t.id,d.id]) {
        const expected=id===t.id?{...live,hits:[]}:{...live,notes:[],writes:[]};
        await wavBytes(wav.renderSelectedTrackToWav(project,id));
        expect(trace(0)).toEqual(expected);
        (await wav.renderFrozenTrackPcm(project,id)).release();
        expect(trace(0)).toEqual(expected);
      }
    }
  } finally {
    state().stop(); dispose(); restore(); useStore.setState(initial);
  }
},20000);

it('A3 compares selected inputs and stops for sidechain onset changes only',()=>{
  const {p,t,d} = fixture();
  p.sidechains=[{id:'route',sourceTrackId:t.id,targetTrackId:d.id,enabled:true,amount:0.5,attackSeconds:0.01,releaseSeconds:0.1}];
  const metadata=structuredClone(p);
  metadata.midiTakeFolders[0]!.compSegments[0]!.id='new';
  metadata.expressionMaps[0]!.articulations[1]!.gateRatio=2;
  expect(hasScheduleContentChanged(p,metadata)).toBe(false);
  const art=structuredClone(p);
  art.expressionMaps[0]!.articulations[0]!.gateRatio=2;
  expect(hasScheduleContentChanged(p,art)).toBe(true);
  expect(hasPlaybackTopologyChanged(p,art)).toBe(false);
  const muted=result(selectMidiTake(p,{folderId:'f',takeId:'b'}));
  expect(hasPlaybackTopologyChanged(p,muted)).toBe(true);
  const drums=result(selectMidiTake(p,{folderId:'df',takeId:'db'}));
  expect(hasPlaybackTopologyChanged(p,drums)).toBe(false);
  expect(computeTrackFreezeKey(p,t.id)).toBe(computeTrackFreezeKey(drums,t.id));
  expect(computeTrackFreezeKey(p,d.id)).not.toBe(computeTrackFreezeKey(drums,d.id));
  p.sidechains[0]!.sourceTrackId=d.id;
  p.sidechains[0]!.targetTrackId=t.id;
  expect(hasPlaybackTopologyChanged(p,{...drums,sidechains:p.sidechains})).toBe(true);
});

it('B1 enforces seam, WAV, live and freeze limits before creating audio nodes',async()=>{
  const {p,f} = fixture();
  p.midiTakeFolders=[f];
  const a=f.takes[0]!;
  if (!('notes' in a)) throw Error();
  a.notes=Array.from({length:257},(_,i)=>note('n'+i,i<128?0:3.75,0.1));
  const index=createScheduleEventIndex(buildLiveSchedule(p).events,{startBeat:0,endBeat:4});
  expect(preflightLoopScheduleDensity(index,0.75,256).ok).toBe(false);
  const log:string[]=[];
  installRecordingContext(log);
  for (const n of a.notes) n.startBeat=0;
  expect(()=>buildLiveSchedule(p)).toThrow(ScheduleEventLimitError);
  await expect(wav.renderProjectToWav(p)).rejects.toThrow(ScheduleEventLimitError);
  await expect(wav.renderFrozenTrackPcm(p,f.trackId)).rejects.toThrow(ScheduleEventLimitError);
  expect(log).toEqual([]);
  p.lengthBars=32;
  f.lengthBeats=f.compSegments[0]!.lengthBeats=p.lengthBeats=128;
  a.controlEvents=[];
  a.notes=Array.from({length:10000},(_,i)=>note('n'+i,i/100,0.01));
  expect(wav.buildWavScheduleEvents(p)).toHaveLength(10000);
  a.notes.push(note('extra',110));
  expect(()=>wav.buildWavScheduleEvents(p)).toThrow(ScheduleEventLimitError);
  expect(buildLiveSchedule(p).events).toHaveLength(10001);
});

it.each([false, true])('F2/B1 exports the same 300-note WAV range before and after flattening a 10,001-note take (resolved=%s)', async (resolved) => {
  const { p, f } = fixture();
  p.lengthBars = 32;
  p.lengthBeats = 128;
  p.hiHatChoke = resolved;
  p.midiTakeFolders = [f];
  f.lengthBeats = 128;
  f.compSegments[0]!.lengthBeats = 128;
  f.takes[0] = {
    id: 'a', name: 'A',
    notes: Array.from({ length: 10_001 }, (_, i) =>
      note('range-note-' + i, i < 300 ? i / 80 : 4 + (i - 300) / 80, 0.01)),
  };
  const flat = result(flattenMidiTakeFolder(p, { folderId: f.id }));
  expect(flat.midiTakeFolders).toHaveLength(0);
  expect(flat.tracks.find(track => track.id === f.trackId)!.clips[0]!.notes).toHaveLength(10_001);
  const exported = resolveExportRange({ enabled: true, startBeat: 0, endBeat: 4 }, p.lengthBeats);
  if (!exported.ok) throw new Error(exported.message);
  const { range } = exported;

  installRecordingContext([]);
  const voices = vi.spyOn(SynthVoiceManager.prototype, 'noteOn');
  const before = await wavBytes(wav.renderProjectToWav(p, { range }));
  expect(voices).toHaveBeenCalledTimes(300);
  const callsBefore = voices.mock.calls.slice();
  voices.mockClear();
  const after = await wavBytes(wav.renderProjectToWav(flat, { range }));
  expect(voices.mock.calls).toEqual(callsBefore);
  expect(after).toEqual(before);

  for (const project of [p, flat]) {
    expect(assertScheduleEventBudget(project, { ...WAV_SCHEDULE_EVENT_BUDGET, exportRange: range })).toBe(300);
    expect(() => wav.buildWavScheduleEvents(project)).toThrow(expect.objectContaining({
      reason: 'total', limit: 10_000, observed: 10_001,
    }));
  }
});

it('A2 plays a legacy comp hit just before the song end in live and full WAV', async () => {
  const { p, drum } = fixture();
  p.hiHatChoke = false;
  p.midiTakeFolders = [drum];
  drum.takes[0] = { id: 'da', name: 'Drums', drumEvents: [
    { id: 'last-kick', beat: 3.9995, lane: 'kick', velocity: 90 },
  ] };
  const live = buildLiveSchedule(p).events.map(event => resolveDrumOccurrence(event)).filter(Boolean);
  expect(live).toMatchObject([{ beat: 3.9995, payload: { eventId: 'last-kick' } }]);

  installRecordingContext([]);
  const hits = vi.spyOn(DrumVoiceManager.prototype, 'trigger');
  (await wav.renderProjectToWav(p)).release();
  expect(hits).toHaveBeenCalledOnce();
  expect(wav.buildWavScheduleEvents(p)).toEqual(live);

  hits.mockClear();
  const range = { startBeat: 0, endBeat: 4, startTick: 0, endTick: 1920 };
  (await wav.renderProjectToWav(p, { range })).release();
  expect(hits).not.toHaveBeenCalled();
});

it('A2/B1 charges 10,001 swing drops before and after Flatten and exports the same ranged WAV', async () => {
  const { p, f } = fixture();
  p.swing = 60;
  p.midiTakeFolders = [f];
  f.takes[0] = {
    id: 'a', name: 'A',
    notes: Array.from({ length: 10_001 }, (_, i) => note('n' + i, 0.25, 0.05)),
  };
  f.compSegments = [
    { id: 'active', takeId: 'a', offsetBeats: 0, lengthBeats: 0.375 },
    { id: 'rest', takeId: 'b', offsetBeats: 0.375, lengthBeats: 3.625 },
  ];
  const range = { startBeat: 0, endBeat: 4, startTick: 0, endTick: 1920 };
  const flat = result(flattenMidiTakeFolder(p, { folderId: f.id }));
  const renderers = [
    (project: Project, options?: wav.WavRenderOptions) => wav.renderProjectToWav(project, options),
    (project: Project, options?: wav.WavRenderOptions) => wav.renderSelectedTrackToWav(project, f.trackId, options),
  ];
  const overflow = { code: 'schedule-event-limit-exceeded', reason: 'total', limit: 10_000, observed: 10_001 };

  for (const render of renderers) {
    await expect(render(p)).rejects.toMatchObject(overflow);
    await expect(render(flat)).rejects.toMatchObject(overflow);
    installRecordingContext([]);
    const before = await wavBytes(render(p, { range }));
    const after = await wavBytes(render(flat, { range }));
    expect(after).toEqual(before);
  }
  for (const project of [p, flat]) {
    expect(assertScheduleEventBudget(project, { ...WAV_SCHEDULE_EVENT_BUDGET, exportRange: range })).toBe(0);
    expect(buildLiveSchedule(project).events).toEqual([]);
  }
});

it('F2/B1 rejects the same over-budget live schedule before and after Flatten', () => {
  const { p, f } = fixture();
  p.swing = 60;
  p.lengthBars = 32;
  p.lengthBeats = f.lengthBeats = 128;
  p.midiTakeFolders = [f];
  f.takes = [
    { id: 'a', name: 'A', notes: Array.from({ length: 10_001 }, (_, i) => note('a' + i, 0.25, 0.05)) },
    { id: 'b', name: 'B', notes: Array.from({ length: 10_001 }, (_, i) => note('b' + i, 1 + i / 100, 0.01)) },
  ];
  f.compSegments = [
    { id: 'active', takeId: 'a', offsetBeats: 0, lengthBeats: 0.375 },
    { id: 'rest', takeId: 'b', offsetBeats: 0.375, lengthBeats: f.lengthBeats - 0.375 },
  ];
  const flat = result(flattenMidiTakeFolder(p, { folderId: f.id }));
  for (const project of [p, flat]) {
    expect(() => buildLiveSchedule(project)).toThrow(expect.objectContaining({
      reason: 'total', limit: 20_000, observed: 20_002,
    }));
  }
});

it.each([
  'output', 'automated send', 'nested send', 'sidechain', 'disabled send', 'outside MIDI CC send', 'selected MIDI CC send',
  'partial MIDI CC snapshot',
] as const)(
  'B1/F2 preserves the Bus WAV budget via %s',
  async (route) => {
    const p = createEmptyProject({ lengthBars: 2 });
    p.swing = 60;
    const selected = p.tracks[1]!;
    const upstream = p.tracks[2]!;
    const bus = createTrack('Export Bus', 'bus');
    const destination = { type: 'bus', trackId: bus.id } as const;
    p.tracks.push(bus);
    p.audioRouting.outputs.push({ sourceTrackId: bus.id, destination: { type: 'master' } });
    if (route !== 'sidechain') {
      p.audioRouting.outputs.find(output => output.sourceTrackId === upstream.id)!.destination = destination;
    }
    if (route === 'output' || route === 'outside MIDI CC send') {
      p.audioRouting.outputs.find(output => output.sourceTrackId === selected.id)!.destination = destination;
    } else if (route === 'sidechain') {
      p.sidechains = [selected, upstream].map((source, i) => ({
        id: 'bus-sidechain-' + i, sourceTrackId: source.id, targetTrackId: i === 0 ? bus.id : p.tracks[3]!.id,
        enabled: true, amount: 0.5, attackSeconds: 0.01, releaseSeconds: 0.1,
      }));
    } else {
      const viaMidiCc = route === 'selected MIDI CC send' || route === 'partial MIDI CC snapshot';
      const sendTarget = route === 'nested send' ? createTrack('Intermediate Bus', 'bus') : bus;
      if (route === 'nested send') {
        p.tracks.push(sendTarget);
        p.audioRouting.outputs.push({ sourceTrackId: sendTarget.id, destination });
      }
      p.audioRouting.sends.push({
        id: 'comp-send', sourceTrackId: selected.id, targetBusId: sendTarget.id,
        position: 'post-fader', enabled: route !== 'disabled send',
        gain: route === 'automated send' || viaMidiCc ? 0 : 1,
      });
      if (route === 'automated send') {
        p.automationLanes.push({
          id: 'send-lane', target: { type: 'track-send-level', trackId: selected.id, sendId: 'comp-send' },
          bypassed: false, points: [{ id: 'send-point', beat: 0, value: 1, interpolation: 'hold' }],
        });
      } else if (viaMidiCc) {
        p.modulationRoutes.push({
          id: 'comp-send-cc', target: { type: 'track-send-level', trackId: selected.id, sendId: 'comp-send' },
          source: { type: 'midi-cc', enabled: true, channel: 'any', ccNumber: 11, min: 0, max: 1, depth: 1 },
        });
      }
    }

    if (route === 'outside MIDI CC send' || route === 'partial MIDI CC snapshot') {
      const sourceTrackId = p.tracks[3]!.id;
      p.audioRouting.sends.push({
        id: 'outside-send', sourceTrackId, targetBusId: bus.id, position: 'post-fader', enabled: true, gain: 0,
      });
      p.modulationRoutes.push({
        id: 'outside-cc', target: { type: 'track-send-level', trackId: sourceTrackId, sendId: 'outside-send' },
        source: { type: 'midi-cc', enabled: true, channel: 'any', ccNumber: 1, min: 0, max: 1, depth: 1 },
      });
    }

    selected.clips[0]!.notes = [note('ordinary-in-bus')];
    upstream.clips[0]!.lengthBeats = 7.875;
    upstream.clips[0]!.notes = Array.from({ length: 9_999 }, (_, i) =>
      note('late-ordinary-' + i, 7.75, 0.125));
    p.tracks[3]!.clips[0]!.drumEvents = [{ id: 'ordinary-outside', lane: 'kick', stepIndex: 0, velocity: 80 }];
    p.midiTakeFolders = [{
      id: 'bus-comp', trackId: selected.id, startBeat: 0, lengthBeats: 7.875,
      takes: [{ id: 'late', name: 'Late', notes: [note('late-comp', 7.75, 0.125)] },
        { id: 'empty', name: 'Empty', notes: [] }],
      compSegments: [{ id: 'bus-segment', takeId: 'late', offsetBeats: 0, lengthBeats: 7.875 }],
    }];

    const cc11 = { channel: 0, ccNumber: 11, value7Bit: 127 };
    const cc1 = { channel: 0, ccNumber: 1, value7Bit: 127 };
    const usesSelectedCc = route === 'selected MIDI CC send' || route === 'partial MIDI CC snapshot';
    const options: wav.WavRenderOptions = usesSelectedCc ? { midiCcSnapshot: [cc11] } : {};
    const range = { startBeat: 0, endBeat: 8, startTick: 0, endTick: 3840 };
    const overflow = { code: 'schedule-event-limit-exceeded', reason: 'total', limit: 10_000, observed: 10_001 };

    const before = structuredClone(p);
    const flattened = result(flattenMidiTakeFolder(p, { folderId: 'bus-comp' }));
    expect(p).toEqual(before);
    installRecordingContext([]);
    for (const project of [p, flattened]) {
      if (route === 'disabled send') {
        (await wav.renderBusTrackToWav(project, bus.id)).release();
      } else {
        await expect(wav.renderBusTrackToWav(project, bus.id, options)).rejects.toMatchObject(overflow);
      }
      if (route === 'partial MIDI CC snapshot') {
        // CC1 adds the outside hit. With only CC1, the comp track is outside the Bus.
        (await wav.renderBusTrackToWav(project, bus.id, { midiCcSnapshot: [cc1] })).release();
        await expect(wav.renderBusTrackToWav(project, bus.id, { midiCcSnapshot: [cc11, cc1] }))
          .rejects.toMatchObject({ code: overflow.code, reason: overflow.reason, limit: overflow.limit });
        const bothCc = retainWavSources(project, new Set([selected.id, upstream.id, p.tracks[3]!.id, bus.id]));
        expect(assertScheduleEventBudget(bothCc, { ...WAV_SCHEDULE_EVENT_BUDGET, limit: 10_002 })).toBe(10_002);
      }
    }
    const beforeRange = await wavBytes(wav.renderBusTrackToWav(p, bus.id, { ...options, range }));
    const afterRange = await wavBytes(wav.renderBusTrackToWav(flattened, bus.id, { ...options, range }));
    expect(afterRange).toEqual(beforeRange);
  },
);

it('A3 changes pending notes, retains sounding identities and leaves scheduled drums at the frontier', async()=>{
  const initial=state();
  const {p,f,drum}=fixture();
  const a=f.takes[0]!, b=f.takes[1]!;
  if (!('notes' in a && 'notes' in b)) throw Error();
  a.notes.push(note('soon',0.15,0.5,62));
  b.notes.push(note('instead',0.15,0.5,71));
  const context=liveContext([]);
  vi.spyOn(getAudioEngine(),'now').mockImplementation(()=>context.currentTime);
  const notes=vi.spyOn(SynthVoiceManager.prototype,'noteOn');
  const releases=vi.spyOn(SynthVoiceManager.prototype,'releaseVoice');
  const drums=vi.spyOn(DrumVoiceManager.prototype,'trigger');
  useStore.setState({project:p});
  const dispose=initAudioBridge();
  try {
    state().play();
    await vi.waitFor(()=>expect(notes).toHaveBeenCalledTimes(2));
    const request=state().transport.playbackRequestId;
    const count=drums.mock.calls.length;
    Object.assign(context,{currentTime:notes.mock.calls[0]![1]+0.01});
    const apply=(project:Project)=>expect(state().applyProjectChange(()=>project)).toBe(true);
    apply(result(selectMidiTake(state().project,{folderId:drum.id,takeId:'db'})));
    apply(result(paintMidiCompRange(state().project,{folderId:f.id,takeId:'b',startBeat:0.1,endBeat:4})));
    await vi.waitFor(()=>expect(notes).toHaveBeenCalledTimes(3));
    expect(notes.mock.calls[2]![0]).toBe(71);
    expect(releases.mock.calls.map(c=>c[0])).toEqual([notes.mock.results[1]!.value]);
    apply(result(paintMidiCompRange(state().project,{folderId:f.id,takeId:'b',startBeat:0,endBeat:0.1})));
    await vi.waitFor(()=>expect(releases.mock.calls.map(c=>c[0])).toContain(notes.mock.results[0]!.value));
    expect(drums).toHaveBeenCalledTimes(count);
    expect(state().transport).toMatchObject({phase:'playing',playbackRequestId:request});
  } finally {
    state().stop(); dispose(); useStore.setState(initial);
  }
});

it('F1 invalidates only the changed frozen track and hands off future notes without replaying old ones',async()=>{
  const initial=state();
  const {p,t,d,f}=fixture();
  const a=f.takes[0]!;
  if (!('notes' in a)) throw Error();
  a.notes.push(note('soon',0.15,0.25,68));
  const log:string[]=[];
  const context=liveContext(log);
  vi.spyOn(getAudioEngine(),'now').mockImplementation(()=>context.currentTime);
  useStore.setState({project:p});
  const dispose=initAudioBridge();
  try {
    for (const id of [t.id,d.id]) expect(await freezeTrack(state().project,id)).toBe(true);
    const notes=vi.spyOn(SynthVoiceManager.prototype,'noteOn');
    log.length=0;
    state().play();
    await vi.waitFor(()=>expect(state().transport.phase).toBe('playing'));
    expect(notes).not.toHaveBeenCalled();
    const start=log.find(line=>/^BufferSource#\d+\.start/.test(line))!;
    const anchor=JSON.parse(start.slice(start.indexOf('(')+1,-1))[0];
    Object.assign(context,{currentTime:anchor+0.01});
    const edited=structuredClone(state().project);
    const active=edited.midiTakeFolders[0]!.takes[0]!;
    if (!('notes' in active)) throw Error();
    active.notes[1]!.pitch=69;
    expect(state().applyProjectChange(()=>edited)).toBe(true);
    await vi.waitFor(()=>expect(notes).toHaveBeenCalledOnce());
    expect(notes.mock.calls[0]![0]).toBe(69);
    expect(log.some(line=>/^BufferSource#\d+\.stop/.test(line))).toBe(true);
    expect(getFrozenEntry(state().project,t.id)).toBeNull();
    expect(getFrozenEntry(state().project,d.id)).not.toBeNull();
    await vi.waitFor(()=>expect(getTrackFreezeStatus(state().project,t.id)).toBe('stale'));
    expect(state().transport.phase).toBe('playing');
  } finally {
    state().stop(); dispose(); useStore.setState(initial);
  }
});

it.each(['undo','switch'])('F1 retires old pending PCM and releases its lease after %s',async mode=>{
  const initial=state();
  const {p,t}=fixture();
  useStore.setState({project:p,past:[],future:[]});
  const release=vi.fn();
  let finish!:()=>void;
  const waiting=new Promise<void>(resolve=>{finish=resolve;});
  const render=vi.spyOn(wav,'renderFrozenTrackPcm').mockImplementationOnce(async()=>{
    await waiting;
    return {pcmLeft:new Float32Array(8),pcmRight:new Float32Array(8),sampleRate:48000,channelCount:2,release};
  });
  try {
    const task=freezeTrack(p,t.id);
    await vi.waitFor(()=>expect(render).toHaveBeenCalledOnce());
    if (mode==='undo') {
      expect(state().applyProjectChange(q=>result(selectMidiTake(q,{folderId:'f',takeId:'b'})))).toBe(true);
      state().undo();
    } else useStore.setState({project:{...p,id:'other'}});
    finish();
    expect(await task).toBe(false);
    expect(release).toHaveBeenCalledOnce();
    expect(getFrozenEntry(state().project,t.id)).toBeNull();
  } finally {
    finish(); useStore.setState(initial);
  }
});

it('F2 performs one atomic replacement, undo and redo across a meter change and ordinary drum choke',()=>{
  const initial=state();
  const {p,d,drum}=fixture();
  p.lengthBars=2;
  p.lengthBeats=7;
  p.timeSignatureMap.push({id:'meter',beat:4,numerator:3,denominator:4});
  drum.startBeat=3;
  const take=drum.takes[0]!;
  if (!('drumEvents' in take)) throw Error();
  take.drumEvents.push({id:'late',beat:1.12345,lane:'openHat',velocity:90});
  d.clips=[{id:'ordinary',type:'drum',trackId:d.id,startBeat:4.5,lengthBeats:1,loop:false,
    drumEvents:[{id:'stop',lane:'closedHat',velocity:100,stepIndex:0}]}];
  useStore.setState({project:p,past:[],future:[]});
  try {
    const before=state();
    const expected=wav.buildWavScheduleEvents(p);
    expect(expected).toContainEqual(expect.objectContaining({payload:expect.objectContaining({eventId:'late',chokedAtBeat:4.5})}));
    expect(state().applyProjectChange(q=>result(flattenMidiTakeFolder(q,{folderId:drum.id})))).toBe(true);
    const after=state();
    expect(after.past).toHaveLength(1);
    expect(after.saveState.revision).toBe(before.saveState.revision+1);
    expect(wav.buildWavScheduleEvents(roundtrip(after.project))).toEqual(expected);
    state().undo();
    expect(state().project).toEqual(p);
    state().redo();
    expect(state().project).toEqual(after.project);
  } finally { useStore.setState(initial); }
});

it('A3 stops on a changed trigger and rebuilds the duck ramp at the next start', async () => {
  const initial = state();
  const { p, f, t, d } = fixture();
  p.sidechains = [{ id:'duck', sourceTrackId:t.id, targetTrackId:d.id, enabled:true,
    amount:0.5, attackSeconds:0.01, releaseSeconds:0.2 }];
  const b = f.takes[1]!;
  if (!('notes' in b)) throw Error();
  b.notes = [note('later',0.1)];
  const log: string[] = [];
  const context = liveContext(log);
  vi.spyOn(getAudioEngine(),'now').mockImplementation(()=>context.currentTime);
  const dispose = initAudioBridge();
  useStore.setState({project:p});
  const duckTime = () => {
    const line = log.find(row => row.includes('.linearRampToValueAtTime([' + 10 ** (-12 / 20) + ','));
    return line && JSON.parse(line.slice(line.indexOf('(')+1,-1))[1] as number;
  };
  try {
    state().play();
    await vi.waitFor(()=>expect(duckTime()).toEqual(expect.any(Number)));
    const first = Number(duckTime());
    expect(state().applyProjectChange(q=>result(selectMidiTake(q,{folderId:'f',takeId:'b'})))).toBe(true);
    expect(state().transport.phase).toBe('stopped');
    log.length=0;
    state().play();
    await vi.waitFor(()=>expect(Number(duckTime())).toBeGreaterThan(first));
  } finally {
    state().stop(); dispose(); useStore.setState(initial);
  }
});

it('D2/F2 leaves history, revision and redo intact after a no-op or rejection', () => {
  const initial = state();
  const {p} = fixture();
  useStore.setState({project:p,past:[],future:[]});
  try {
    expect(state().applyProjectChange(q=>result(selectMidiTake(q,{folderId:'f',takeId:'b'})))).toBe(true);
    state().undo();
    const before = state();
    for (const takeId of ['a','absent']) {
      expect(state().applyProjectChange(q=>{
        const change = selectMidiTake(q,{folderId:'f',takeId});
        return change.ok ? change.project : q;
      })).toBe(false);
      expect(state().project).toBe(before.project);
      expect(state().saveState.revision).toBe(before.saveState.revision);
      expect(state().past).toBe(before.past);
      expect(state().future).toBe(before.future);
    }
  } finally { useStore.setState(initial); }
});

it('B1 interrupts a running request before adopting a dense alternate take', async () => {
  const initial = state();
  const { p, f } = fixture();
  const b = f.takes[1]!;
  if (!('notes' in b)) throw Error();
  b.notes = Array.from({length:257}, (_,i) => note('dense'+i));
  liveContext([]);
  const dispose = initAudioBridge();
  const voices = vi.spyOn(SynthVoiceManager.prototype,'noteOn');
  useStore.setState({project:p});
  try {
    state().play();
    await vi.waitFor(()=>expect(voices).toHaveBeenCalledOnce());
    expect(state().applyProjectChange(q=>result(selectMidiTake(q,{folderId:f.id,takeId:b.id})))).toBe(true);
    await vi.waitFor(()=>expect(state().transport).toMatchObject({phase:'stopped',audioIssue:'audio-resource-limit'}));
    expect(voices).toHaveBeenCalledOnce();
  } finally {
    state().stop(); dispose(); useStore.setState(initial);
  }
});

it('F1 keys the swing cut against an ordinary note even for sub-tick edits', () => {
  const { p, f, t, notes } = fixture();
  p.midiTakeFolders = [f];
  p.swing = 20;
  t.clips = [{ id:'ordinary', trackId:t.id, startBeat:0, lengthBeats:4, type:'midi', loop:false,
    notes:[note('next',0.5)] }];
  notes[0] = note('n',0.25,0.25);
  const gate = () => (buildScheduleEvents(p).find(e => e.beat < 0.5)!.payload as NoteScheduleEvent).durationBeats;
  const key = computeTrackFreezeKey(p,t.id);
  expect(gate()).toBe(0.2);
  notes[0]!.durationBeats = 0.2501;
  expect(gate()).toBe(0.25);
  expect(computeTrackFreezeKey(p,t.id)).not.toBe(key);
});

it.each([false, true])('F1/A3 detects a changed comp gate across two folders and a clip (linked=%s)', linked => {
  const { p, f, t } = fixture();
  p.swing = 20;
  t.clips = [{ id:'ordinary', trackId:t.id, startBeat:0, lengthBeats:4, type:'midi', loop:false,
    notes:[note('intervening',0.45)] }];
  if (linked) {
    const owner = t.clips[0]!;
    t.clips = [{ ...owner, id:'linked', aliasOf:owner.id, notes:undefined }, { ...owner, startBeat:2, lengthBeats:2 }];
  }
  f.takes = [{ id:'a', name:'A', notes:[note('swing',0.25,0.25)] }];
  f.compSegments[0]!.lengthBeats = 0.525;
  p.midiTakeFolders = [f, { id:'later', trackId:t.id, startBeat:0.5, lengthBeats:1,
    takes:[{ id:'take', name:'Later', notes:[note('next')] }],
    compSegments:[{ id:'segment', takeId:'take', offsetBeats:0, lengthBeats:1 }] }];
  const next = structuredClone(p);
  next.midiTakeFolders[0]!.compSegments[0]!.lengthBeats = 0.575;
  const gate = (project: Project) => (buildScheduleEvents(project).find(e => e.beat === 0.3)!
    .payload as NoteScheduleEvent).durationBeats;
  expect(gate(p)).toBe(0.225);
  expect(gate(next)).toBe(0.25);
  expect(computeTrackFreezeKey(p,t.id)).not.toBe(computeTrackFreezeKey(next,t.id));
  expect(hasScheduleContentChanged(p,next)).toBe(true);
  const metadata = structuredClone(next);
  metadata.midiTakeFolders[0]!.compSegments[0]!.id = 'renamed-segment';
  metadata.midiTakeFolders[0]!.takes[0]!.name = 'Renamed take';
  metadata.midiTakeFolders[0]!.takes.push(
    { id:'unused', name:'Unused notes', notes:[note('unused')] },
    { id:'silent', name:'Silent take', notes:[] },
  );
  expect(computeTrackFreezeKey(metadata,t.id)).toBe(computeTrackFreezeKey(next,t.id));
  expect(hasScheduleContentChanged(next,metadata)).toBe(false);
});

it.each(['instrument', 'drum'] as const)('S5 preserves the swung %s schedule when packing beside an existing folder', kind => {
  const p = createEmptyProject({ lengthBars: 2 });
  p.swing = 60;
  const track = p.tracks[kind === 'drum' ? 3 : 1]!;
  const template = track.clips[0]!;
  track.clips = ['D', 'C', 'B', 'A'].map(id => {
    const clip = { ...template, id, lengthBeats: id === 'A' || id === 'B' ? 4 : 8 };
    if (kind === 'drum') {
      return { ...clip, drumEvents: id === 'A' || id === 'C'
        ? [{ id: `${id}-kick`, lane: 'kick', stepIndex: 1, velocity: id === 'A' ? 70 : 90 }]
        : [] };
    }
    return { ...clip, notes: id === 'A' ? [{ ...note('x', 0.25, 0.25), velocity: 70 }]
      : id === 'C' ? [{ ...note('y', 0.25, 0.25), velocity: 90 }, { ...note('z', 0.5, 0.25), velocity: 100 }]
      : [] };
  });
  const first = result(groupMidiClipsIntoTakeFolder(p, { clipIds: ['A', 'B'] }));
  const before = buildScheduleEvents(first);
  if (kind === 'drum') {
    expect(before).toMatchObject([{ beat: 0.4, payload: { eventId: 'A-kick', velocity: 70 } }]);
  } else {
    expect(before).toMatchObject([
      { beat: 0.4, payload: { velocity: 90, durationBeats: 0.25 } },
      { beat: 0.5, payload: { velocity: 100, durationBeats: 0.25 } },
      { beat: 0.4, payload: { velocity: 70, durationBeats: 0.1 } },
    ]);
  }
  const second = result(groupMidiClipsIntoTakeFolder(first, { clipIds: ['C', 'D'] }));
  expect(buildScheduleEvents(second)).toEqual(before);
});

it('S5 keeps a later unselected kick audible when packing is rejected', () => {
  const { p, d, drum } = fixture();
  p.hiHatChoke = true;
  p.swing = 0;
  p.midiTakeFolders = [];
  d.clips = ['a', 'b', 'c'].map(id => ({ id, trackId: d.id, type: 'drum', loop: false,
    startBeat: 0, lengthBeats: 4, stepsPerBar: 16,
    drumEvents: [{ id: `${id}-kick`, lane: 'kick', stepIndex: 0, velocity: 90, probability: id === 'c' ? 1 : 0 }],
  }));
  const input = { clipIds: ['a', 'b'], preferredClipId: 'a' };
  const before = buildScheduleEvents(p);
  expect(before).toMatchObject([{ beat: 0, payload: { eventId: 'c-kick', probability: 1 } }]);
  expect(groupMidiClipsIntoTakeFolder(p, input)).toMatchObject({ ok: false, error: { code: 'midi-pack-onset-conflict' } });
  expect(buildLiveSchedule(p).events).toEqual(before);
  expect(wav.buildWavScheduleEvents(p)).toEqual([resolveDrumOccurrence(before[0]!)]);

  drum.lengthBeats = 2;
  drum.compSegments[0]!.lengthBeats = 2;
  drum.takes = [
    { id: 'da', name: 'Kick', drumEvents: [{ id: 'folder-kick', lane: 'kick', beat: 0, velocity: 100, probability: 1 }] },
    { id: 'db', name: 'Rest', drumEvents: [] },
  ];
  p.midiTakeFolders = [drum];
  const covered = buildScheduleEvents(p);
  expect(covered).toMatchObject([{ beat: 0, payload: { eventId: 'folder-kick', probability: 1 } }]);
  const packed = result(groupMidiClipsIntoTakeFolder(p, input));
  expect(buildScheduleEvents(packed)).toEqual(covered);
  expect(wav.buildWavScheduleEvents(packed)).toEqual([resolveDrumOccurrence(covered[0]!)]);
});

it('keeps the last authored comp kick when distinct local beats round to the same absolute beat', () => {
  const { p, drum } = fixture();
  p.hiHatChoke = true;
  p.midiTakeFolders = [drum];
  drum.startBeat = 1.5;
  drum.lengthBeats = 2;
  drum.compSegments[0]!.lengthBeats = 2;
  const earlierLocalBeat = 0.5;
  const laterLocalBeat = earlierLocalBeat + Number.EPSILON / 2;
  expect(laterLocalBeat).toBeGreaterThan(earlierLocalBeat);
  expect(drum.startBeat + laterLocalBeat).toBe(drum.startBeat + earlierLocalBeat);
  drum.takes = [{ id: 'da', name: 'Kicks', drumEvents: [
    { id: 'silent-kick', lane: 'kick', beat: laterLocalBeat, velocity: 80, probability: 0 },
    { id: 'audible-kick', lane: 'kick', beat: earlierLocalBeat, velocity: 90, probability: 1 },
  ] }];

  const events = buildScheduleEvents(p);
  expect(events).toMatchObject([{ beat: 2, payload: { eventId: 'audible-kick', probability: 1 } }]);
  expect(resolveDrumOccurrence(events[0]!)).not.toBeNull();
});

it.each([false, true])('S5 keeps the last authored kick at the same PPQ tick across live, WAV, Freeze and Flatten (interleaved=%s)', async interleaved => {
  const { p, d, drum } = fixture();
  p.hiHatChoke = true;
  p.swing = 0;
  p.midiTakeFolders = [drum];
  const take = drum.takes[0]!;
  if (!('drumEvents' in take)) throw new Error('Drum take expected');
  take.drumEvents = [
    { id: 'silent', lane: 'kick', beat: 0.5001, velocity: 80, probability: 0 },
    { id: 'sound', lane: 'kick', beat: 0.5, velocity: 90, probability: 1 },
  ];
  if (interleaved) take.drumEvents.unshift({ id: 'first', lane: 'kick', beat: 0.5, velocity: 70 });

  const events = buildScheduleEvents(p);
  expect(events).toMatchObject([{ beat: 0.5, payload: { eventId: 'sound', velocity: 90, probability: 1 } }]);
  const sounding = resolveDrumOccurrence(events[0]!);
  expect(sounding).toMatchObject({ beat: 0.5, payload: { voiceSeed: expect.any(Number) } });

  const flat = roundtrip(result(flattenMidiTakeFolder(p, { folderId: drum.id })));
  installRecordingContext([]);
  const trigger = vi.spyOn(DrumVoiceManager.prototype, 'trigger');
  const expectedVoice = ['kick', expect.any(Number), 90, expect.any(Number), undefined];
  for (const project of [p, flat]) {
    expect(buildScheduleEvents(project)).toEqual(events);
    expect(buildLiveSchedule(project).events).toEqual(events);
    expect(wav.buildWavScheduleEvents(project)).toEqual([sounding]);

    await wavBytes(wav.renderProjectToWav(project));
    expect(trigger.mock.calls).toEqual([expectedVoice]);
    const wavCalls = trigger.mock.calls.slice();
    trigger.mockClear();

    (await wav.renderFrozenTrackPcm(project, d.id)).release();
    expect(trigger.mock.calls).toEqual(wavCalls);
    trigger.mockClear();
  }
});

it('A3 stops when a zero-probability comp hit replaces a sidechain source kick', async () => {
  const initial = state();
  const { p, d, t, drum } = fixture();
  p.hiHatChoke = true;
  d.clips = [{ id:'ordinary', trackId:d.id, startBeat:0, lengthBeats:4, type:'drum', loop:false,
    drumEvents:[{ id:'ordinary-kick', lane:'kick', stepIndex:0, velocity:90 }] }];
  drum.takes = [{ id:'db', name:'Rest', drumEvents:[] }, { id:'da', name:'Silent hit',
    drumEvents:[{ id:'comp-kick', lane:'kick', beat:0, velocity:90, probability:0 }] }];
  drum.compSegments[0]!.takeId = 'db';
  p.midiTakeFolders = [drum];
  p.sidechains = [{ id:'duck', sourceTrackId:d.id, targetTrackId:t.id, enabled:true,
    amount:0.5, attackSeconds:0.01, releaseSeconds:0.2 }];
  const next = result(selectMidiTake(p,{folderId:drum.id,takeId:'da'}));
  const triggerCount = (project: Project) => buildLiveSchedule(project).events
    .filter(event => resolveDrumOccurrence(event) !== null).length;
  expect(triggerCount(p)).toBe(1);
  expect(triggerCount(next)).toBe(0);
  const withoutFolder = { ...p, midiTakeFolders: [] };
  expect(triggerContentChanged(p,withoutFolder)).toBe(false);
  expect(triggerContentChanged(withoutFolder,next)).toBe(true);
  expect(triggerContentChanged(next,withoutFolder)).toBe(true);
  expect(hasScheduleContentChanged(p,withoutFolder)).toBe(true);
  expect(hasScheduleContentChanged(withoutFolder,p)).toBe(true);
  const log: string[] = [];
  const context = liveContext(log);
  vi.spyOn(getAudioEngine(),'now').mockImplementation(() => context.currentTime);
  const dispose = initAudioBridge();
  useStore.setState({project:p});
  try {
    state().play();
    await vi.waitFor(() => expect(log.some(row => row.includes('.linearRampToValueAtTime([' + 10 ** (-12 / 20) + ','))).toBe(true));
    expect(state().applyProjectChange(() => next)).toBe(true);
    expect(state().transport.phase).toBe('stopped');
    expect(triggerContentChanged(p,next)).toBe(true);
    expect(hasScheduleContentChanged(p,next)).toBe(true);
    expect(computeTrackFreezeKey(p,d.id)).not.toBe(computeTrackFreezeKey(next,d.id));
  } finally {
    state().stop(); dispose(); useStore.setState(initial);
  }
});

it('A3 compares drum timing and probability inputs and defers live budget failures', () => {
  const { p, d, t, drum } = fixture();
  p.midiTakeFolders = [drum];
  p.sidechains = [{ id:'duck', sourceTrackId:d.id, targetTrackId:t.id, enabled:true,
    amount:0.5, attackSeconds:0.01, releaseSeconds:0.2 }];
  d.clips = [{ id:'ordinary', trackId:d.id, startBeat:0, lengthBeats:4, type:'drum', loop:false,
    drumEvents:[{ id:'ordinary-kick', lane:'kick', stepIndex:2, velocity:90 }],
    drumGroove:{ probability:0.4, seed:3, swing:0, humanizeVelocity:0 } }];
  const moved = structuredClone(p);
  const take = moved.midiTakeFolders[0]!.takes[0]!;
  if (!('drumEvents' in take)) throw Error();
  take.drumEvents[1]!.beat = 0.25;
  expect(triggerContentChanged(p,moved)).toBe(true);
  const reseeded = structuredClone(p);
  reseeded.tracks[3]!.clips[0]!.drumGroove!.seed = 4;
  expect(triggerContentChanged(p,reseeded)).toBe(true);
  const probability = structuredClone(p);
  probability.tracks[3]!.clips[0]!.drumGroove!.probability = 0.6;
  expect(triggerContentChanged(p,probability)).toBe(true);
  take.drumEvents = Array.from({ length:257 }, (_, i) => ({ id:'dense'+i, beat:0, lane:'kick', velocity:90 }));
  expect(() => buildLiveSchedule(moved)).toThrow(ScheduleEventLimitError);
  expect(triggerContentChanged(p,moved)).toBe(false);
  expect(hasScheduleContentChanged(p,moved)).toBe(true);
});

it.each([0,255])('B1 detects a selected hit before tick deduplication alongside %i notes', count => {
  const { p, drum, t } = fixture();
  p.hiHatChoke = true;
  p.midiTakeFolders = [drum];
  t.clips = [{ id:'ordinary', trackId:t.id, startBeat:0, lengthBeats:4, type:'midi', loop:false,
    notes:Array.from({length:count}, (_,i) => note('n'+i,1)) }];
  const take = drum.takes[0]!;
  if (!('drumEvents' in take)) throw Error();
  take.drumEvents = [0.9998,1].map((beat,i) => ({ id:'k'+i, beat, lane:'kick', velocity:90 }));
  const cut = (endBeat:number) => result(paintMidiCompRange(p,{folderId:drum.id,takeId:'db',startBeat:0,endBeat}));
  const before = cut(1), after = cut(0.75);
  expect(buildLiveSchedule(before).events).toHaveLength(count+1);
  if (count) expect(() => buildLiveSchedule(after)).toThrow(ScheduleEventLimitError);
  else expect(buildLiveSchedule(after).events).toEqual(buildLiveSchedule(before).events);
  expect(hasScheduleContentChanged(before,after)).toBe(true);
});

it.each([false,true])('A1 preserves both source releases when CC64 reattacks coincide (resolved=%s)', resolved => {
  const { p, f } = fixture();
  p.hiHatChoke = resolved;
  p.midiTakeFolders = [f];
  const a = f.takes[0]!;
  if (!('notes' in a)) throw Error();
  a.notes = [note('long',0,2),note('short',0.5,0.25)];
  a.controlEvents = [{id:'pedal',control:'sustain',beat:0,value:1}];
  const cut = result(paintMidiCompRange(p,{folderId:f.id,takeId:'b',startBeat:0,endBeat:1}));
  for (const events of [buildLiveSchedule(cut).events,wav.buildWavScheduleEvents(cut)]) {
    expect(events.map(e => [e.beat, e.beat + (e.payload as NoteScheduleEvent).durationBeats])).toEqual([[1,2],[1,4]]);
  }
});
