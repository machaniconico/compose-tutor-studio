import { expect, it, vi } from 'vitest';
import * as model from '../../src';
import {
  createDefaultProject, createEmptyProject, decodeProject, decodeProjectJson, duplicateClip,
  encodeProjectJson, migrateProject, removeTrack, setProjectLengthBars, splitClip, unlinkClip,
  type Project,
} from '../../src';
import {
  AUDIO, BUS, DRUM, INST, MASTER, alias, baseV15, fixture, meaningfulV15, midiClip, sampler,
  resolvedStoredProject, totalItemsProject, track, type Wire,
} from './r3-3-fixtures';

const secondInstrument = 'track-inst-b';
const quantum = 1 / 960;
const budget = 200_000;
const maxFrame = 9_007_199_254_740_991;
const rootKeys = (
  'id schemaVersion swing hiHatChoke title bpm timeSignature key scale lengthBars lengthBeats tempoMap ' +
  'timeSignatureMap audioAssets audioTakeFolders automationLanes automationReadState audioRouting ' +
  'vcaGroups sidechains trackFreezes trackVersions modulationRoutes midiTakeFolders expressionMaps ' +
  'liveLoopGrid tracks chordTrack sections createdAt updatedAt'
).split(' ');
const quantizes = ['none', 'beat', 'half-bar', 'bar', 'two-bars'];
const lanes = ['kick', 'snare', 'closedHat', 'openHat', 'clap', 'perc'];
const defaults = () => ({
  midiTakeFolders: [], expressionMaps: [],
  liveLoopGrid: { scenes: [], cells: [], defaultLaunchQuantize: 'bar' },
});
const current = (p = baseV15()): Wire => ({ ...p, schemaVersion: 16, ...defaults() });
const asProject = (p: unknown) => p as unknown as Project;
const sourceNote = (p: Wire) => track(p, INST).clips[0].notes[0];
const inactiveNote = (p: Wire) => p.trackVersions[0].versions[1].clips[0].notes[0];
const folder = (p: Wire) => p.midiTakeFolders[0];
const take = (p: Wire) => folder(p).takes[0];
const map = (p: Wire) => p.expressionMaps[0];
const art = (p: Wire) => map(p).articulations[0];
const grid = (p: Wire) => p.liveLoopGrid;
const cell = (p: Wire) => grid(p).cells[0];
const drumCell = (p: Wire) => grid(p).cells[1];
const audioCell = (p: Wire) => grid(p).cells[2];
const scene = (p: Wire) => grid(p).scenes[0];
const midiNote = (id: string, startBeat = 0) => ({ id, pitch: 62, startBeat, durationBeats: quantum, velocity: 90 });
const hit = (id: string, beat = 0.137, lane = 'kick') => ({ id, lane, beat, velocity: 90 });
const cc = (id: string, beat = 0, control = 'expression', value = 0.5) => ({ id, control, beat, value });
const expression = () => ({ pitchBendCents: -0.0000001, timbre: 0.000001, pressure: 0 });
const segment = (id: string, takeId: string, offsetBeats = 0, lengthBeats = 1) =>
  ({ id, takeId, offsetBeats, lengthBeats });
const makeFolder = (id: string, trackId = INST, startBeat = 0, lengthBeats = 1) => {
  const payload = () => trackId === DRUM ? { drumEvents: [] } : { notes: [] };
  return {
    id, trackId, startBeat, lengthBeats,
    takes: [
      { id: id + '-z', name: 'Same name', ...payload() },
      { id: id + '-a', name: 'Same name', ...payload() },
    ],
    compSegments: [segment(id + '-comp', id + '-z', 0, lengthBeats)],
  };
};
const makeScene = (id: string) => ({ id, name: 'Same name', launchQuantize: 'beat' });
const makeCell = (id: string, trackId: string, sceneId: string, payload: Wire, lengthBeats = 1) =>
  ({ id, trackId, sceneId, loop: false, lengthBeats, ...payload });
const articulation = (id: string) => ({ id, name: 'Accent', shortName: 'Acc' });
const makeMap = (id: string, trackId: string, articulations: Wire[] = []) =>
  ({ id, name: 'Map', trackId, articulations });

function decorated(): Wire {
  const p = current(meaningfulV15());
  const decorate = (n: Wire) => Object.assign(n, { expression: expression(), articulationId: 'v16-art-z' });
  decorate(sourceNote(p));
  const set = p.trackVersions[0];
  set.versions[1].clips = [{ ...midiClip('v16-inactive'), notes: [decorate(midiNote('inactive-note'))] }];
  set.activeVersionId = set.versions[0].id;
  p.expressionMaps = [makeMap('v16-map', INST, [
    {
      ...articulation('v16-art-z'), keyswitchPitch: 0, ccNumber: 1, ccValue: 127,
      velocityOffset: -126, gateRatio: 0.125, attackScale: 4, releaseScale: 1,
    },
    articulation('v16-art-a'),
  ])];
  p.midiTakeFolders = [makeFolder('v16-midi'), makeFolder('v16-drum', DRUM)];
  take(p).notes = [decorate(midiNote('take-note')), midiNote('plain-take-note')];
  take(p).controlEvents = [cc('take-cc-end', 1, 'sustain'), cc('take-cc-start')];
  folder(p).takes[1].controlEvents = [];
  p.midiTakeFolders[1].takes[0].drumEvents = [{ ...hit('take-hit'), probability: 0 }];
  p.midiTakeFolders[1].takes[1].drumEvents = [hit('take-hit-plain')];
  const asset = {
    ...p.audioAssets[0], id: 'cell-asset', originalName: '空.wav', checksumSha256: 'ab'.repeat(32),
    byteLength: 88, frameCount: 8,
  };
  p.audioAssets.push(asset);
  p.liveLoopGrid = {
    scenes: [{ ...makeScene('scene-z'), color: '#Ab9F' }, makeScene('scene-a')],
    cells: [
      makeCell('cell-midi', INST, 'scene-z', {
        launchQuantize: 'none', notes: [decorate(midiNote('cell-note'))], controlEvents: [],
      }),
      makeCell('cell-drums', DRUM, 'scene-z', { drumEvents: [hit('cell-hit')] }),
      makeCell('cell-audio', AUDIO, 'scene-a', {
        audioAssetId: asset.id, sourceStartFrame: 2, sourceFrameCount: 6, fadeInFrames: 2, fadeOutFrames: 4, gainDb: 0,
      }),
    ],
    defaultLaunchQuantize: 'two-bars',
  };
  return p;
}

type Change = (p: Wire) => void;
type At = (p: Wire) => Wire;
const changed = (p: Wire, edit: Change) => {
  const copy = structuredClone(p);
  edit(copy);
  return copy;
};
function freeze(value: unknown): void {
  if (value === null || typeof value !== 'object') return;
  Object.values(value).forEach(freeze);
  Object.freeze(value);
}
function accept(p: Wire, label = 'valid v16'): Project {
  const result = decodeProject(p);
  expect(result, label).toMatchObject({ ok: true, sourceSchemaVersion: 16, migrated: false });
  if (!result.ok) throw new Error(label);
  expect(result.project, label).toStrictEqual(p);
  expect(decodeProjectJson(JSON.stringify(p)), label).toEqual(result);
  expect(encodeProjectJson(asProject(p)), label).toMatchObject({ ok: true });
  return result.project;
}
function invalid(p: Wire, label: string, issue?: string, json = true): void {
  const results = [decodeProject(p), encodeProjectJson(asProject(p))];
  if (json) results.push(decodeProjectJson(JSON.stringify(p)));
  for (const result of results) {
    expect(result, label).toMatchObject({
      ok: false, error: {
        code: 'invalid-project',
        ...(issue ? { issues: expect.arrayContaining([expect.objectContaining({ code: issue })]) } : {}),
      },
    });
  }
}
const rejectEdits = (p: Wire, edits: [string, Change][]) => {
  for (const [label, edit] of edits) invalid(changed(p, edit), label);
};
const legacy = (version: number): Wire => {
  if (version === 15) return meaningfulV15();
  if (version === 14) return fixture('r3-2/base-v14.json');
  if (version >= 11) return { ...fixture('r3-2/base-v13.json'), schemaVersion: version };
  return fixture(`main/project-v${version}.json`);
};
const firstLegacyNote = (p: Wire) => p.tracks.flatMap((t: Wire) => t.clips ?? [])
  .flatMap((c: Wire) => c.notes ?? [])[0];
const ordered = (p: Wire) => Object.fromEntries(rootKeys.filter(key => Object.hasOwn(p, key)).map(key => [key, p[key]]));
const reverse = (value: unknown): unknown =>
  Array.isArray(value) ? value.map(reverse) : value && typeof value === 'object'
    ? Object.fromEntries(Object.entries(value).reverse().map(([key, item]) => [key, reverse(item)]))
    : value;

it('migration_v15_changes_only_schema_and_three_roots', () => {
  const input = meaningfulV15();
  const work = track(input, INST).clips;
  work.push(alias('migration-alias', work[0]));
  track(input, INST).sampler = sampler(input.audioAssets[0].id);
  const saved = input.trackVersions[0].versions[0].clips[0];
  saved.controlPoints = [cc('migration-saved-cc', 1, 'pitchBend', -0.5)];
  const before = structuredClone(input);
  const expected = current(before);
  freeze(input);

  const now = vi.spyOn(Date, 'now');
  try {
    expect(migrateProject(input)).toStrictEqual(expected);
    expect(now).not.toHaveBeenCalled();
  } finally {
    now.mockRestore();
  }
  expect(input).toStrictEqual(before);
  expect(migrateProject(expected)).toStrictEqual(expected);
  accept(expected);
  for (let version = 1; version <= 15; version += 1) {
    const source = version === 15 ? input : legacy(version);
    expect(decodeProject(source), `source v${version}`).toMatchObject({
      ok: true, sourceSchemaVersion: version, migrated: true, project: { schemaVersion: 16, ...defaults() },
    });
  }
  const v1 = legacy(1);
  const noteClip = v1.tracks.flatMap((t: Wire) => t.clips).find((c: Wire) => c.notes?.length);
  noteClip.aliasOf = 'v1-inert-reference';
  expect(decodeProject(v1)).toMatchObject({ ok: true, project: { schemaVersion: 16 } });
  for (const make of [createEmptyProject, createDefaultProject]) {
    expect(make()).toMatchObject({ schemaVersion: 16, ...defaults() });
  }
});

it('declared_versions_reject_v16_smuggling_and_distinguish_future', () => {
  for (let version = 1; version <= 15; version += 1) {
    const p = legacy(version);
    expect(decodeProject(p), `baseline v${version}`).toMatchObject({ ok: true });
    for (const value of [[], {}, false, null, undefined]) {
      for (const key of Object.keys(defaults())) {
        invalid(changed(p, q => { q[key] = value; }), `v${version} root ${key}`, undefined, value !== undefined);
      }
      for (const key of ['expression', 'articulationId']) {
        invalid(changed(p, q => { firstLegacyNote(q)[key] = value; }), `v${version} note ${key}`, undefined, value !== undefined);
        if (version === 15) {
          const q = changed(p, next => {
            const set = next.trackVersions[0];
            set.versions[1].clips = [{ ...midiClip('legacy-inactive'), notes: [{ ...midiNote('legacy-note'), [key]: value }] }];
            set.activeVersionId = set.versions[0].id;
          });
          invalid(q, `v15 inactive note ${key}`, undefined, value !== undefined);
        }
      }
    }
  }
  const p = baseV15();
  appendTracks(p, 256 - p.tracks.length);
  expect(decodeProject(p)).toMatchObject({ ok: true, project: { schemaVersion: 16 } });
  invalid(changed(p, q => appendTracks(q, 1)), '257 v15 Tracks');
  const v14 = legacy(14);
  appendTracks(v14, 128 - v14.tracks.length);
  expect(decodeProject(v14)).toMatchObject({ ok: true, sourceSchemaVersion: 14 });
  invalid(changed(v14, q => appendTracks(q, 1)), '129 v14 Tracks');
  for (const version of [17, maxFrame, undefined, null, '16', 0, -0, 16.5, maxFrame + 1]) {
    const q = current();
    if (version === undefined) delete q.schemaVersion;
    else q.schemaVersion = version;
    const code = version === 17 || version === maxFrame ? 'future-schema-version' : 'invalid-schema-version';
    for (const result of [decodeProject(q), decodeProjectJson(JSON.stringify(q))]) {
      expect(result, String(version)).toMatchObject({ ok: false, error: { code } });
    }
  }
});

it('canonical_v16_json_preserves_order_and_optional_presence', () => {
  const p = decorated();
  track(p, INST).instrument.params = {
    '2': 2, '10': 10, '01': 1, '4294967295': 5, '\u{1f3b5}': 3, '\ue000': 4,
  };
  const expected = JSON.stringify(ordered(p));
  expect(expected).toContain('"params":{"2":2,"10":10,"01":1,"4294967295":5,"🎵":3,"\ue000":4}');
  expect(expected).toContain('"expression":{"pitchBendCents":-1e-7,"timbre":0.000001,"pressure":0},"articulationId":"v16-art-z"');
  const reversed = reverse(p);
  const encoded = encodeProjectJson(asProject(reversed));
  expect(encoded).toMatchObject({ ok: true, json: expected });
  const decoded = decodeProjectJson(expected);
  expect(decoded).toMatchObject({ ok: true, migrated: false, sourceSchemaVersion: 16 });
  if (!decoded.ok) throw new Error('canonical v16 JSON rejected');
  expect(decoded.project).toStrictEqual(p);
  expect(encodeProjectJson(decoded.project)).toEqual(encoded);
});

const scopes: [string, At, string, string?][] = [
  ['project', p => p, 'midiTakeFolders expressionMaps liveLoopGrid'],
  ['folder', folder, 'id trackId startBeat lengthBeats takes compSegments'],
  ['MIDI take', take, 'id name notes', 'controlEvents'],
  ['drum take', p => p.midiTakeFolders[1].takes[0], 'id name drumEvents'],
  ['segment', p => folder(p).compSegments[0], 'id takeId offsetBeats lengthBeats'],
  ['map', map, 'id name trackId articulations'],
  ['articulation', art, 'id name shortName', 'keyswitchPitch ccNumber ccValue velocityOffset gateRatio attackScale releaseScale'],
  ['working note', sourceNote, 'id pitch startBeat durationBeats velocity', 'expression articulationId'],
  ['saved note', inactiveNote, 'id pitch startBeat durationBeats velocity', 'expression articulationId'],
  ['take note', p => take(p).notes[0], 'id pitch startBeat durationBeats velocity', 'expression articulationId'],
  ['cell note', p => cell(p).notes[0], 'id pitch startBeat durationBeats velocity', 'expression articulationId'],
  ['expression', p => sourceNote(p).expression, '', 'pitchBendCents timbre pressure'],
  ['grid', grid, 'scenes cells defaultLaunchQuantize'],
  ['scene', scene, 'id name launchQuantize', 'color'],
  ['MIDI cell', cell, 'id trackId sceneId loop lengthBeats notes', 'launchQuantize controlEvents'],
  ['drum cell', drumCell, 'id trackId sceneId loop lengthBeats drumEvents', 'launchQuantize'],
  ['audio cell', audioCell, 'id trackId sceneId loop lengthBeats audioAssetId sourceStartFrame sourceFrameCount fadeInFrames fadeOutFrames gainDb', 'launchQuantize'],
  ['drum hit', p => p.midiTakeFolders[1].takes[0].drumEvents[0], 'id lane beat velocity', 'probability'],
  ['controller', p => take(p).controlEvents[0], 'id control beat value'],
  ['cell drum hit', p => drumCell(p).drumEvents[0], 'id lane beat velocity', 'probability'],
];

it('closed_shapes_reject_wrong_variants_and_prototype_fields', () => {
  const p = decorated();
  accept(p);
  for (const [label, at, required, optional = ''] of scopes) {
    for (const key of required.split(' ').filter(Boolean)) {
      invalid(changed(p, q => { delete at(q)[key]; }), `${label} missing ${key}`, 'required');
    }
    for (const key of optional.split(' ').filter(Boolean)) {
      invalid(changed(p, q => { at(q)[key] = null; }), `${label} null ${key}`, 'invalid-type');
      invalid(changed(p, q => { at(q)[key] = undefined; }), `${label} own undefined ${key}`, undefined, false);
    }
    for (const key of ['extra', '__proto__', 'prototype', 'constructor']) {
      invalid(changed(p, q => { Object.defineProperty(at(q), key, { enumerable: true, value: 1 }); }),
        `${label} unknown ${key}`, 'unknown-key');
    }
  }
  for (const key of ['launchQueue', 'playingCells', 'armedCellId', 'recordingBuffer']) {
    for (const at of [grid, cell, (q: Wire) => q]) invalid(changed(p, q => { at(q)[key] = []; }), key);
  }
  for (const [at, keys] of [
    [take, ['drumEvents']], [(q: Wire) => q.midiTakeFolders[1].takes[0], ['notes', 'controlEvents']],
    [cell, ['drumEvents', 'audioAssetId']], [drumCell, ['notes', 'controlEvents']], [audioCell, ['notes', 'drumEvents', 'controlEvents']],
  ] as [At, string[]][]) {
    for (const key of keys) invalid(changed(p, q => { at(q)[key] = []; }), `wrong variant ${key}`);
  }
  for (const [label, edit] of [
    ['sparse', (q: Wire) => { delete grid(q).cells[0]; }],
    ['array with extra key', (q: Wire) => { grid(q).scenes.extra = 0; }],
    ['array with symbol key', (q: Wire) => {
      Object.defineProperty(take(q).notes, Symbol('extra'), { value: 0 });
    }],
    ['object presented as array', (q: Wire) => { grid(q).scenes = { ...grid(q).scenes }; }],
    ['array with altered prototype', (q: Wire) => { Object.setPrototypeOf(folder(q).takes, null); }],
    ['inherited name', (q: Wire) => { const { name, ...rest } = scene(q); grid(q).scenes[0] = Object.assign(Object.create({ name }), rest); }],
    ['accessor', (q: Wire) => {
      Object.defineProperty(take(q), 'name', { get: () => { throw new Error('accessor invoked'); } });
    }],
  ] as [string, Change][]) invalid(changed(p, edit), label, undefined, false);

  const raw = JSON.stringify(ordered(p));
  for (const text of [
    raw.replace('"schemaVersion":16', '"schemaVersion":15,"schemaVersion":16'),
    raw.replace('"loop":false', '"loop":true,"l\\u006fop":false'),
    raw.replace('"pitch":62', '"pitch":63,"p\\u0069tch":62'),
    raw.replace('"bpm":', '"bpm":120,"b\\u0070m":'),
    raw.replace('"params":{', '"params":{"gain":1,"g\\u0061in":2,'),
  ]) {
    expect(text).not.toBe(raw);
    expect(decodeProjectJson(text)).toMatchObject({ ok: false, error: { code: 'invalid-project' } });
  }
  const names = changed(p, q => {
    scene(q).id = '__proto__';
    cell(q).sceneId = drumCell(q).sceneId = '__proto__';
    take(q).notes[0].id = 'constructor';
    drumCell(q).id = 'prototype';
    track(q, INST).instrument.params = JSON.parse('{"__proto__":2,"constructor":3,"prototype":4}');
  });
  const decoded = accept(names);
  const params = track(decoded as Wire, INST).instrument.params;
  expect(Object.getOwnPropertyDescriptor(params, '__proto__')?.value).toBe(2);
  expect([Object.prototype, null]).toContain(Object.getPrototypeOf(params));
});

it('new_text_enforces_utf16_limits_and_control_exclusions', () => {
  const p = decorated();
  accept(p);
  const labels: [At, string][] = [
    [take, 'name'], [map, 'name'], [art, 'name'], [scene, 'name'],
    ...scopes.filter(([, , keys]) => keys.startsWith('id') && keys !== 'id pitch startBeat durationBeats velocity')
      .map(([, at]) => [at, 'id'] as [At, string]),
    [p => take(p).notes[0], 'id'], [p => cell(p).notes[0], 'id'],
  ];
  const refs: [At, string, At][] = [
    [folder, 'trackId', q => track(q, INST)], [map, 'trackId', q => track(q, INST)],
    [cell, 'trackId', q => track(q, INST)], [cell, 'sceneId', scene],
    [p => folder(p).compSegments[0], 'takeId', take], [audioCell, 'audioAssetId', q => q.audioAssets.at(-1)],
    [sourceNote, 'articulationId', art], [inactiveNote, 'articulationId', art],
    [q => take(q).notes[0], 'articulationId', art], [q => cell(q).notes[0], 'articulationId', art],
  ];
  for (const [at, key] of [...labels, ...refs]) {
    for (const value of ['', 'x'.repeat(4097), '🎵'.repeat(2048) + 'x', 'a\u001fb', 'a\u007fb', 'a\u009fb',
      '\ud800', '\udc00', '\udc00\ud800']) {
      invalid(changed(p, q => { at(q)[key] = value; }), `invalid v16 text in ${key}`);
    }
  }
  for (const value of ['x', 'x'.repeat(4096), '🎵'.repeat(2048)]) {
    accept(changed(p, q => {
      take(q).name = value;
      take(q).id = value;
      folder(q).compSegments[0].takeId = value;
      art(q).id = value + (value.length < 4096 ? 'A' : '');
      if (art(q).id === take(q).id) take(q).id = folder(q).compSegments[0].takeId = 'short-distinct-id';
      for (const n of [sourceNote(q), inactiveNote(q), take(q).notes[0], cell(q).notes[0]]) n.articulationId = art(q).id;
    }));
  }
  accept(changed(p, q => {
    art(q).shortName = '🎵'.repeat(16);
    grid(q).scenes = ['A', 'a', 'é', 'e\u0301', 'scene-z', 'scene-a'].map(makeScene);
  }));
  invalid(changed(p, q => { art(q).shortName = '🎵'.repeat(16) + 'x'; }), '33 UTF-16 units');
});

function appendTracks(p: Wire, count: number) {
  const template = track(p, secondInstrument);
  for (let i = 0; i < count; i += 1) {
    const id = `additional-track-${p.tracks.length}`;
    p.tracks.push({ ...template, id, effects: [], clips: [] });
    p.audioRouting.outputs.push({ sourceTrackId: id, destination: { type: 'master' } });
  }
}
function atFolderCap(): Wire {
  const p = current();
  p.midiTakeFolders = Array.from({ length: 1024 }, (_, i) => makeFolder(`folder-${i}`, INST, i / 1024));
  return p;
}
it('midi_take_folders_validate_owner_window_and_caps', () => {
  accept(current());
  const p = decorated();
  accept(p);
  const max = atFolderCap();
  accept(max);
  invalid(changed(max, q => q.midiTakeFolders.push(makeFolder('over-cap', INST, 2))), '1025 folders');
  accept(changed(p, q => {
    q.midiTakeFolders.push(makeFolder('tiny', INST, q.lengthBeats - quantum, quantum));
    q.midiTakeFolders.push(makeFolder('same-window-other-track', secondInstrument));
    q.midiTakeFolders.push(makeFolder('same-start-different-length', INST, 0, 2));
    q.midiTakeFolders.push(makeFolder('overlap', INST, 0.5, 1));
  }));
  const manyTakes = changed(p, q => {
    folder(q).takes.push(...Array.from({ length: 126 }, (_, i) => ({ id: `take-${i}`, name: 'Silent', notes: [] })));
  });
  accept(manyTakes);
  invalid(changed(manyTakes, q => folder(q).takes.push({ id: 'one-more-take', name: 'Silent', notes: [] })), '129 takes');
  rejectEdits(p, [
    ...[BUS, MASTER, AUDIO, 'missing-track'].map((id): [string, Change] => [id, q => { folder(q).trackId = id; }]),
    ['short folder', q => { folder(q).lengthBeats = quantum - 1e-10; }],
    ['length above 8192', q => { folder(q).lengthBeats = 8193; }],
    ['past end', q => { folder(q).startBeat = q.lengthBeats - 0.5; }],
    ['duplicate owner window', q => { q.midiTakeFolders.push(makeFolder('repeat-window')); }],
    ['one take', q => { folder(q).takes.pop(); }],
  ]);
});

it('midi_comp_segments_exactly_partition_the_window', () => {
  const p = decorated();
  accept(p);
  const three = changed(p, q => {
    const [a, b] = folder(q).takes;
    folder(q).compSegments = [
      segment('head', a.id, 0, 0.25), segment('middle', b.id, 0.25, 0.25), segment('tail', a.id, 0.5, 0.5),
    ];
  });
  expect((accept(three) as Wire).midiTakeFolders[0].takes).toEqual(folder(p).takes);
  const many = current();
  Object.assign(many, { lengthBars: 256, lengthBeats: 1024 });
  const dense = makeFolder('dense-comp', INST, 0, 1024);
  many.midiTakeFolders = [{
    ...dense, compSegments: Array.from({ length: 4096 }, (_, i) =>
      segment(`comp-${i}`, dense.id + (i % 2 === 0 ? '-z' : '-a'), i / 4, 0.25)),
  }];
  accept(many);
  invalid(changed(many, q => {
    const last = folder(q).compSegments.at(-1);
    last.lengthBeats = 0.125;
    folder(q).compSegments.push(segment('over-cap', dense.id + '-z', 1023.875, 0.125));
  }), '4097 segments');
  const middle = (q: Wire) => folder(q).compSegments[1];
  rejectEdits(three, [
    ['no segments', q => { folder(q).compSegments = []; }],
    ['foreign take', q => { middle(q).takeId = q.midiTakeFolders[1].takes[0].id; }],
    ['dangling take', q => { middle(q).takeId = 'missing'; }],
    ['first offset', q => { folder(q).compSegments[0].offsetBeats = Number.EPSILON; }],
    ['tiny gap', q => { middle(q).offsetBeats += Number.EPSILON; }],
    ['tiny overlap', q => { middle(q).offsetBeats -= Number.EPSILON; }],
    ['equal offset', q => { middle(q).offsetBeats = 0; }],
    ['descending offset', q => { folder(q).compSegments.reverse(); }],
    ['zero length', q => { middle(q).lengthBeats = 0; }],
    ['short segment', q => { middle(q).lengthBeats = quantum / 2; }],
    ['inexact final end', q => { folder(q).compSegments.at(-1).lengthBeats -= Number.EPSILON; }],
    ['adjacent same take', q => { middle(q).takeId = take(q).id; }],
  ]);
});

it('local_note_drum_and_control_payloads_use_exact_bounds', () => {
  const p = decorated();
  accept(p);
  for (const at of [take, cell]) {
    accept(changed(p, q => {
      at(q).notes = [
        { ...midiNote('edge-low'), pitch: 0, velocity: 1 },
        { ...midiNote('edge-high', 0.75), pitch: 127, velocity: 127, durationBeats: 0.25 },
      ];
      at(q).controlEvents = [
        ...['modulation', 'expression', 'sustain', 'pitchBend'].flatMap(control => [
          cc(`end-${control}`, 1, control, 1), cc(`start-${control}`, 0, control, control === 'pitchBend' ? -1 : 0),
        ]), cc('coincident', 0, 'sustain', 0.625),
      ];
    }));
    for (const [field, make, cap] of [['notes', midiNote, 20_000], ['controlEvents', cc, 1024]] as const) {
      accept(changed(p, q => { at(q)[field] = []; }));
      const max = changed(p, q => { at(q)[field] = Array.from({ length: cap }, (_, i) => make(`dense-${i}`)); });
      accept(max);
      invalid(changed(max, q => at(q)[field].push(make('one-over'))), `${field} cap + 1`);
    }
    for (const [key, value] of [
      ['pitch', -1], ['pitch', 128], ['pitch', 1.5], ['velocity', 0], ['velocity', 128], ['velocity', 1.5],
      ['startBeat', -0.01], ['startBeat', 1], ['durationBeats', quantum / 2], ['durationBeats', 1 + Number.EPSILON],
    ] as const) invalid(changed(p, q => { at(q).notes[0][key] = value; }), `note ${key}=${value}`);
    for (const [key, value] of [['control', 'pan'], ['beat', -0.01], ['beat', 1 + Number.EPSILON],
      ['value', -0.01], ['value', 1.01]] as const) {
      invalid(changed(p, q => { at(q).controlEvents = [{ ...cc('invalid-control'), [key]: value }]; }), `control ${key}=${value}`);
    }
  }
  for (const at of [p => p.midiTakeFolders[1].takes[0], drumCell] as At[]) {
    accept(changed(p, q => {
      at(q).drumEvents = lanes.map((lane, i) => ({ ...hit(`lane-${i}`, i === 0 ? 0 : 0.133, lane), probability: i % 2 }));
    }));
    accept(changed(p, q => { at(q).drumEvents = []; }));
    const dense = changed(p, q => { at(q).drumEvents = Array.from({ length: 20_000 }, (_, i) => hit(`local-hit-${i}`)); });
    accept(dense);
    invalid(changed(dense, q => at(q).drumEvents.push(hit('extra-hit'))), '20001 drum hits');
    for (const [key, value] of [
      ['beat', -0.01], ['beat', 1], ['lane', 'tom'], ['stepIndex', 1],
      ['probability', -0.01], ['probability', 1.01], ['velocity', 0], ['velocity', 128], ['velocity', 1.5],
    ] as const) invalid(changed(p, q => { at(q).drumEvents[0][key] = value; }), `drum ${key}=${value}`);
    invalid(changed(p, q => { at(q).controlEvents = []; }), 'drum control key by presence');
  }
}, 30_000);

const articulationRanges: [string, number, number, boolean][] = [
  ['keyswitchPitch', 0, 127, true], ['ccNumber', 0, 127, true], ['ccValue', 0, 127, true],
  ['velocityOffset', -126, 126, true], ['gateRatio', 0.125, 4, false], ['attackScale', 0.125, 4, false],
  ['releaseScale', 0.125, 4, false],
];
it('expression_maps_validate_binding_and_all_articulation_fields', () => {
  accept(current());
  const p = decorated();
  accept(p);
  const many = current();
  appendTracks(many, 129);
  const owners = many.tracks.filter((t: Wire) => t.type === 'instrument');
  many.expressionMaps = owners.slice(0, 128).map((t: Wire, i: number) => makeMap(`map-${i}`, t.id));
  accept(many);
  invalid(changed(many, q => q.expressionMaps.push(makeMap('extra-map', owners[128].id))), '129 maps');
  const dense = changed(p, q => {
    map(q).articulations.push(...Array.from({ length: 126 }, (_, i) => ({ ...art(q), id: `articulation-${i}` })));
  });
  accept(dense);
  invalid(changed(dense, q => map(q).articulations.push(articulation('extra-art'))), '129 articulations');
  for (const keys of [['keyswitchPitch'], ['ccNumber', 'ccValue'], ['ccNumber', 'ccValue', 'keyswitchPitch'], []]) {
    accept(changed(p, q => {
      map(q).articulations[0] = {
        ...articulation(art(q).id), ...Object.fromEntries(keys.map(key => [key, 127])),
      };
    }));
  }
  for (const [key, min, max, integer] of articulationRanges) {
    for (const value of [min, max]) accept(changed(p, q => { art(q)[key] = value; }));
    const step = integer ? 1 : 1e-10;
    for (const value of [min - step, max + step, ...(integer ? [min + 0.5] : [])]) {
      invalid(changed(p, q => { art(q)[key] = value; }), `articulation ${key}=${value}`);
    }
  }
  rejectEdits(p, [
    ['duplicate Track map', q => q.expressionMaps.push(makeMap('duplicate-owner', INST))],
    ...[DRUM, AUDIO, BUS, MASTER, 'absent'].map((id): [string, Change] => [id, q => { q.expressionMaps.push(makeMap('bad-owner', id)); }]),
    ['no CC number', q => { delete art(q).ccNumber; }], ['no CC value', q => { delete art(q).ccValue; }],
  ]);
});

const notes = [sourceNote, inactiveNote, (p: Wire) => take(p).notes[0], (p: Wire) => cell(p).notes[0]] as const;
it('note_expression_and_articulation_share_one_validation_contract', () => {
  const p = decorated();
  accept(p);
  for (const at of notes) {
    for (const fields of [
      {}, { expression: { pressure: 0 } }, { articulationId: 'v16-art-z' },
      { expression: { pitchBendCents: -4800, timbre: 0, pressure: 1 }, articulationId: 'v16-art-a' },
      { expression: { pitchBendCents: 4800, timbre: 1, pressure: 0 }, articulationId: 'v16-art-z' },
    ]) accept(changed(p, q => {
      delete at(q).expression;
      delete at(q).articulationId;
      Object.assign(at(q), fields);
    }));
    const cross = changed(p, q => {
      q.expressionMaps.push(makeMap('other-map', secondInstrument, [articulation('other-art')]));
    });
    accept(cross);
    for (const id of ['missing', 'other-art', 'scene-z']) {
      invalid(changed(cross, q => { at(q).articulationId = id; }), `binding to ${id}`);
    }
    for (const expr of [{}, { lanes: [] }, { pitchBendCents: -4800.01 }, { pitchBendCents: 4800.01 },
      { timbre: -0.01 }, { timbre: 1.01 }, { pressure: -0.01 }, { pressure: 1.01 }]) {
      invalid(changed(p, q => { at(q).expression = expr; }), `expression ${JSON.stringify(expr)}`);
    }
  }
  accept(changed(p, q => {
    take(q).notes[1].expression = { timbre: 1 };
    take(q).notes[1].articulationId = 'v16-art-a';
  }));
  invalid(changed(p, q => track(q, INST).clips.push({
    ...alias('alias-with-notes', track(q, INST).clips[0]), notes: [{ ...sourceNote(q), id: 'alias-illegal-note' }],
  })), 'alias contains decorated note');
  invalid(changed(p, q => {
    track(q, DRUM).clips.push({ ...midiClip('non-instrument-midi', DRUM), notes: [{ ...sourceNote(q), id: 'non-instrument-note' }] });
  }), 'non-instrument Clip owner');
});

const numericSlots: [At, string, boolean][] = [
  [folder, 'startBeat', false], [folder, 'lengthBeats', false],
  [p => folder(p).compSegments[0], 'offsetBeats', false], [p => folder(p).compSegments[0], 'lengthBeats', false],
  ...articulationRanges.map(([key, , , int]): [At, string, boolean] => [art, key, int]),
  ...notes.flatMap((at): [At, string, boolean][] =>
    ['pitchBendCents', 'timbre', 'pressure'].map(key => [p => at(p).expression, key, false])),
  ...[notes[2], notes[3]].flatMap((at): [At, string, boolean][] =>
    [['pitch', true], ['velocity', true], ['startBeat', false], ['durationBeats', false]].map(([key, int]) => [at, key as string, int as boolean])),
  ...([p => p.midiTakeFolders[1].takes[0].drumEvents[0], p => drumCell(p).drumEvents[0]] as At[])
    .flatMap((at): [At, string, boolean][] => [['beat', false], ['probability', false], ['velocity', true]].map(([key, int]) => [at, key as string, int as boolean])),
  ...([p => take(p).controlEvents[0], p => cell(p).controlEvents[0]] as At[])
    .flatMap((at): [At, string, boolean][] => [[at, 'beat', false], [at, 'value', false]]),
  [cell, 'lengthBeats', false], [drumCell, 'lengthBeats', false], [audioCell, 'lengthBeats', false],
  ...['sourceStartFrame', 'sourceFrameCount', 'fadeInFrames', 'fadeOutFrames'].map((key): [At, string, boolean] => [audioCell, key, true]),
  [audioCell, 'gainDb', false],
];
it('v16_numeric_validation_keeps_signed_zero_and_integer_semantics_in_parity', () => {
  const p = changed(decorated(), q => {
    cell(q).controlEvents.push(cc('numeric-cell-cc'));
    drumCell(q).drumEvents[0].probability = 1;
  });
  accept(p);
  for (const [at, key, integer] of numericSlots) {
    const value = at(p)[key] as number;
    for (const invalidValue of [-0, NaN, Infinity, -Infinity, String(value), ...(integer ? [value + 0.5] : [])]) {
      invalid(changed(p, q => { at(q)[key] = invalidValue; }), `${key} rejects ${String(invalidValue)}`, undefined, false);
    }
    const template = JSON.stringify(changed(p, q => { at(q)[key] = 'NUMBER_TOKEN'; }));
    for (const token of ['-0', '-0.0', '-0e0', '-1e-999', '1e999', '-1e999']) {
      expect(decodeProjectJson(template.replace('"NUMBER_TOKEN"', token)), `${key} rejects raw ${token}`)
        .toMatchObject({ ok: false, error: { code: 'invalid-project' } });
    }
    if (integer) {
      for (const token of [`${value}.0`, `${value}e0`]) {
        const result = decodeProjectJson(template.replace('"NUMBER_TOKEN"', token));
        expect(result, `${key} accepts raw ${token}`).toMatchObject({ ok: true, project: p });
        if (!result.ok) throw new Error('new mathematical integer rejected');
        expect(encodeProjectJson(result.project)).toMatchObject({ ok: true, json: JSON.stringify(ordered(p)) });
      }
    }
  }
  const inherited = changed(p, q => { sourceNote(q).startBeat = 0; });
  const text = JSON.stringify(changed(inherited, q => { sourceNote(q).startBeat = 'NUMBER_TOKEN'; }));
  const parsed = decodeProjectJson(text.replace('"NUMBER_TOKEN"', '-0'));
  expect(parsed).toMatchObject({ ok: true });
  if (parsed.ok) expect(encodeProjectJson(parsed.project)).toMatchObject({
    ok: true, json: JSON.stringify(ordered(inherited)),
  });
}, 30_000);

function atCellCap(): Wire {
  const p = current();
  appendTracks(p, 8);
  grid(p).scenes = Array.from({ length: 64 }, (_, i) => makeScene(`capacity-scene-${i}`));
  const owners = p.tracks.filter((t: Wire) => t.id.startsWith('additional-track-'));
  grid(p).cells = owners.flatMap((t: Wire, i: number) =>
    grid(p).scenes.map((s: Wire, j: number) => makeCell(`capacity-cell-${i}-${j}`, t.id, s.id, { notes: [] })));
  return p;
}
it('live_loop_grid_enforces_scene_cell_cap_and_launch_contract', () => {
  accept(current());
  const p = decorated();
  accept(p);
  const dense = atCellCap();
  expect(grid(dense).cells).toHaveLength(512);
  accept(dense);
  invalid(changed(dense, q => grid(q).scenes.push(makeScene('overflow'))), '65 scenes');
  invalid(changed(dense, q => grid(q).cells.push(makeCell('overflow', INST, scene(q).id, { notes: [] }))), '513 cells');
  for (const quantize of quantizes) accept(changed(p, q => {
    grid(q).defaultLaunchQuantize = quantize;
    scene(q).launchQuantize = quantize;
    cell(q).launchQuantize = quantize;
    delete drumCell(q).launchQuantize;
    grid(q).cells.push(makeCell('other-scene-cell', INST, grid(q).scenes[1].id, { notes: [] }));
  }));
  for (const color of ['#AbC', '#AbCd', '#aBcDeF', '#0123aBcD']) {
    accept(changed(p, q => { scene(q).color = color; }));
  }
  const changedDefault = changed(p, q => { grid(q).defaultLaunchQuantize = 'none'; });
  expect((accept(changedDefault) as Wire).liveLoopGrid.scenes).toEqual(grid(p).scenes);
  for (const at of [grid, scene, cell]) {
    invalid(changed(p, q => { at(q)[at === grid ? 'defaultLaunchQuantize' : 'launchQuantize'] = 'quarter-bar'; }), 'invalid quantize');
  }
  rejectEdits(p, [
    ['duplicate coordinate', q => grid(q).cells.push({ ...cell(q), id: 'duplicate-coordinate', notes: [] })],
    ['missing scene', q => { cell(q).sceneId = 'missing-scene'; }],
    ...[BUS, MASTER, 'missing-track'].map((id): [string, Change] => [id, q => { cell(q).trackId = id; }]),
    ...['#AB', '#12345', '#1234567', '#123456789', '#aBZ', 'ABC'].map((color): [string, Change] => [color, q => { scene(q).color = color; }]),
    ['short window', q => { cell(q).lengthBeats = quantum / 2; }],
    ['past P', q => { cell(q).lengthBeats = q.lengthBeats + 1; }],
    ['wrong cell payload', q => { audioCell(q).drumEvents = []; }],
  ]);
});

const frameKeys = ['sourceStartFrame', 'sourceFrameCount', 'fadeInFrames', 'fadeOutFrames'];
it('audio_cells_follow_ready_and_unresolved_clip_window_rules', () => {
  const p = decorated();
  accept(p);
  for (const gainDb of [-96, 24]) accept(changed(p, q => { audioCell(q).gainDb = gainDb; }));
  const nearMax = changed(p, q => {
    q.audioAssets.at(-1).frameCount = maxFrame;
    Object.assign(audioCell(q), { sourceStartFrame: maxFrame - 2, sourceFrameCount: 2, fadeInFrames: 1, fadeOutFrames: 1 });
  });
  accept(nearMax);
  for (const [key, value] of [
    ['sourceStartFrame', maxFrame + 1], ['sourceStartFrame', maxFrame - 1],
    ['sourceFrameCount', 3], ['fadeOutFrames', 2], ['sourceFrameCount', 0],
    ['sourceStartFrame', 0.5], ['sourceFrameCount', 1.5], ['fadeInFrames', 0.5], ['fadeOutFrames', 0.5],
    ['audioAssetId', 'absent-asset'], ['trackId', BUS], ['gainDb', -96.000001], ['gainDb', 24.000001],
  ] as const) invalid(changed(nearMax, q => { audioCell(q)[key] = value; }), `invalid audio window ${key}=${value}`);
  const unresolved = changed(p, q => {
    q.audioAssets[q.audioAssets.length - 1] = { id: audioCell(q).audioAssetId, availability: 'unresolved', reason: 'missing-reference' };
    for (const key of frameKeys) audioCell(q)[key] = 0;
  });
  accept(unresolved);
  for (const key of frameKeys) invalid(changed(unresolved, q => { audioCell(q)[key] = 1; }), `unresolved ${key}`);
});

it('global_ids_include_new_entities_and_leave_references_unreserved', () => {
  const p = decorated();
  accept(p);
  const idRecords = scopes.filter(([, , keys]) => keys.startsWith('id') && keys.includes(' '));
  for (const [label, at] of idRecords) {
    for (const id of [p.id, DRUM, inactiveNote(p).id, 'v16-art-a']) {
      if (at(p).id === id) continue;
      invalid(changed(p, q => {
        const record = at(q);
        if (record === scene(q)) cell(q).sceneId = drumCell(q).sceneId = id;
        if (record === take(q)) folder(q).compSegments[0].takeId = id;
        if (record === art(q)) for (const note of notes) note(q).articulationId = id;
        record.id = id;
      }), `${label} duplicates ${id}`);
    }
  }
  invalid(changed(p, q => { folder(q).takes[1].notes.push(midiNote(sourceNote(q).id)); }), 'unselected take ID');
  const withAliases = changed(p, q => {
    const working = track(q, INST).clips;
    const inactive = q.trackVersions[0].versions[1].clips;
    working.unshift(alias('working-forward-alias', working[0]));
    inactive.unshift(alias('saved-forward-alias', inactive[0]));
  });
  accept(withAliases);
  rejectEdits(withAliases, [
    ['working alias resolves into saved Version', q => {
      const working = track(q, INST).clips;
      working[0] = alias(working[0].id, q.trackVersions[0].versions[1].clips[1]);
    }],
    ['saved alias resolves into working timeline', q => {
      const saved = q.trackVersions[0].versions[1].clips;
      saved[0] = alias(saved[0].id, track(q, INST).clips[1]);
    }],
  ]);
});

// The §4 ledger counts every variable array slot and every own parameter entry.
function persistedItems(value: unknown, key = ''): number {
  if (Array.isArray(value)) {
    return (key === 'timeSignature' ? 0 : value.length)
      + value.reduce<number>((sum, item) => sum + persistedItems(item), 0);
  }
  if (value === null || typeof value !== 'object') return 0;
  const entries = Object.entries(value);
  if (key === 'params') return entries.length;
  return entries.reduce((sum, [name, item]) => sum + persistedItems(item, name), 0);
}
function padItems(p: Wire, count: number): Wire {
  const chordSeed = totalItemsProject().chordTrack;
  p.chordTrack = chordSeed.map((chord: Wire, i: number) => ({ ...chord, id: `ledger-chord-${i}`, notes: [] }));
  const headroom = count - persistedItems(p);
  expect(headroom).toBeGreaterThan(100_000);
  p.chordTrack[0].notes = Array(100_000).fill(60);
  p.chordTrack[1].notes = Array(headroom - 100_000).fill(60);
  expect(persistedItems(p)).toBe(count);
  return p;
}
it('persisted_items_charge_each_new_array_entry_once', () => {
  const p = decorated();
  accept(padItems(structuredClone(p), budget), 'exactly 200000 stored items');
  invalid(padItems(structuredClone(p), budget + 1), '200001 stored items', 'out-of-range');
  const additions: [string, number, Change][] = [
    ['folder plus children', 4, q => { q.midiTakeFolders.push(makeFolder('ledger-folder', INST, 1)); }],
    ['take', 1, q => { folder(q).takes.push({ id: 'ledger-take', name: 'Ledger', notes: [] }); }],
    ['comp segment', 1, q => {
      folder(q).compSegments[0].lengthBeats = 0.5;
      folder(q).compSegments.push(segment('ledger-segment', folder(q).takes[1].id, 0.5, 0.5));
    }],
    ['take note', 1, q => { take(q).notes.push(midiNote('ledger-note')); }],
    ['take controller', 1, q => { take(q).controlEvents.push(cc('ledger-control')); }],
    ['take drum', 1, q => { q.midiTakeFolders[1].takes[1].drumEvents.push(hit('ledger-hit')); }],
    ['map', 1, q => { q.expressionMaps.push(makeMap('ledger-map', secondInstrument)); }],
    ['articulation', 1, q => { map(q).articulations.push(articulation('ledger-art')); }],
    ['scene', 1, q => { grid(q).scenes.push(makeScene('ledger-scene')); }],
    ['cell', 1, q => { grid(q).cells.push(makeCell('ledger-cell', secondInstrument, scene(q).id, { notes: [] })); }],
    ['cell note', 1, q => { cell(q).notes.push(midiNote('ledger-cell-note')); }],
    ['cell controller', 1, q => { cell(q).controlEvents.push(cc('ledger-cell-control')); }],
    ['cell hit', 1, q => { drumCell(q).drumEvents.push(hit('ledger-cell-hit')); }],
  ];
  for (const [label, delta, add] of additions) {
    const under = padItems(structuredClone(p), budget - delta);
    accept(changed(under, add), `${label}: reaches cap`);
    const over = padItems(structuredClone(p), budget - delta + 1);
    accept(over, `${label}: valid before addition`);
    const candidate = changed(over, add);
    expect(persistedItems(candidate), label).toBe(budget + 1);
    invalid(candidate, label, 'out-of-range');
  }
  const scalarOnly = padItems(structuredClone(p), budget);
  take(scalarOnly).notes[1].expression = { pitchBendCents: 0, timbre: 0, pressure: 0 };
  audioCell(scalarOnly).gainDb = 24;
  expect(persistedItems(scalarOnly)).toBe(budget);
  accept(scalarOnly);
}, 120_000);

function resolvedBoundary(drum: boolean): Wire {
  const p = current(resolvedStoredProject(drum));
  const dense = p.trackVersions[0].versions[0];
  dense.clips.pop();
  expect(dense.clips).toHaveLength(999);
  for (const t of p.tracks) {
    if (t.id === INST || t.id === DRUM) t.clips = [];
  }
  const extra = makeFolder('budget-folder');
  p.midiTakeFolders = [{
    ...extra, takes: [
      { ...extra.takes[0], notes: Array.from({ length: 197 }, (_, i) => midiNote(`budget-note-${i}`)) },
      { ...extra.takes[1], notes: [midiNote('unselected-budget-note')] },
    ],
  }];
  grid(p).scenes.push(makeScene('budget-scene'));
  grid(p).cells.push(
    makeCell('budget-midi-cell', INST, 'budget-scene', { notes: [midiNote('budget-cell-note')] }),
    makeCell('budget-drum-cell', DRUM, 'budget-scene', { drumEvents: [hit('budget-cell-drum')] }),
  );
  p.trackVersions[0].activeVersionId = p.trackVersions[0].versions[1].id;
  return p;
}

type Mutation = { ok: boolean; project?: Project; error?: unknown };
function resultProject(result: Mutation): Wire {
  expect(result).toMatchObject({ ok: true, project: expect.any(Object) });
  if (!result.project) throw new Error('mutation result did not include a Project');
  return result.project as Wire;
}

// These operations need an S8 export or an entrypoint outside the predecessor's
// imports. Resolve them at runtime so the suite can load on the v15 baseline.
function domain<T>(name: string): T {
  const fn = (model as unknown as Record<string, unknown>)[name];
  expect(fn, name).toEqual(expect.any(Function));
  return fn as T;
}

it('resolved_stored_counts_snapshots_every_take_and_every_cell', () => {
  for (const drum of [false, true]) {
    const p = resolvedBoundary(drum);
    accept(p, '199800 resolved snapshot events + 198 take notes + 2 cell events');
    const preflight = domain<(project: Project, options: { projection: 'resolved-stored'; limit: number }) => unknown>(
      'preflightScheduleEventBudget',
    );
    const options = { projection: 'resolved-stored', limit: budget } as const;
    expect(preflight(asProject(p), options)).toMatchObject({ ok: true });
    for (const [label, edit] of [
      ['unused take', q => { folder(q).takes[1].notes.push(midiNote('over-take')); }],
      ['MIDI cell', q => { cell(q).notes.push(midiNote('over-midi')); }],
      ['drum cell', q => { drumCell(q).drumEvents.push(hit('over-drum')); }],
      ['working Clip', q => { track(q, INST).clips = [{ ...midiClip('over-work'), notes: [midiNote('over-work-event')] }]; }],
    ] as [string, Change][]) {
      const candidate = changed(p, edit);
      invalid(candidate, label, 'out-of-range');
      expect(preflight(asProject(candidate), options), label).toMatchObject({
        ok: false, code: 'schedule-event-limit-exceeded', reason: 'total', limit: budget,
      });
    }
    const same = changed(p, q => {
      folder(q).compSegments[0].lengthBeats = 0.5;
      folder(q).compSegments.push(segment('budget-comp-second', folder(q).takes[1].id, 0.5, 0.5));
      take(q).controlEvents = [cc('budget-cc')];
      take(q).notes[0].expression = { pressure: 0 };
      cell(q).loop = true;
      q.trackVersions[0].activeVersionId = q.trackVersions[0].versions[0].id;
    });
    accept(same);
    expect(preflight(asProject(same), options)).toMatchObject({ ok: true });
  }
}, 30_000);

type DuplicateTrack = (p: Project, trackId: string, options?: { idFactory: () => string }) => Mutation;
type DeleteGridEntity = (p: Project, id: string) => Mutation;
function collectIds(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(collectIds);
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, item]) => key === 'id' && typeof item === 'string' ? [item] : collectIds(item));
}
it('track_duplicate_remaps_all_owned_v16_ids_and_references', () => {
  const p = decorated();
  accept(p);
  const duplicateTrack = domain<DuplicateTrack>('duplicateTrack');
  for (const owner of [INST, DRUM, AUDIO]) {
    let ordinal = 0;
    const allocate = () => `copied-${owner}-${++ordinal}`;
    const before = structuredClone(p);
    freeze(before);
    const q = resultProject(duplicateTrack(asProject(before), owner, { idFactory: allocate }));
    const newTrack = q.tracks.find((t: Wire) => !before.tracks.some((t0: Wire) => t0.id === t.id));
    expect(newTrack).toMatchObject({ id: expect.any(String), role: 'general' });
    const folders = q.midiTakeFolders.slice(before.midiTakeFolders.length);
    const maps = q.expressionMaps.slice(before.expressionMaps.length);
    const cells = grid(q).cells.slice(grid(before).cells.length);
    expect(q.trackVersions).toEqual(before.trackVersions);
    expect(q.modulationRoutes).toEqual(before.modulationRoutes);
    expect(grid(q).scenes).toEqual(grid(before).scenes);
    expect(q.audioAssets).toEqual(before.audioAssets);
    expect(cells.map((c: Wire) => c.sceneId)).toEqual(grid(before).cells.filter((c: Wire) => c.trackId === owner).map((c: Wire) => c.sceneId));
    for (const data of [folders, maps, cells]) {
      for (const copy of data) expect(copy.trackId).toBe(newTrack.id);
    }
    const originals = new Set(collectIds(before));
    const added = collectIds([newTrack, folders, maps, cells]);
    expect(new Set(added).size).toBe(added.length);
    expect(added.every(id => !originals.has(id))).toBe(true);
    for (const copy of folders) {
      const orig = before.midiTakeFolders.find((f: Wire) => f.trackId === owner);
      expect(copy.compSegments.map((s: Wire) => copy.takes.findIndex((t: Wire) => t.id === s.takeId)))
        .toEqual(orig.compSegments.map((s: Wire) => orig.takes.findIndex((t: Wire) => t.id === s.takeId)));
    }
    if (owner === INST) {
      const remapped = maps[0].articulations[0].id;
      for (const n of [newTrack.clips[0].notes[0], folders[0].takes[0].notes[0], cells[0].notes[0]]) {
        expect(n.articulationId).toBe(remapped);
        expect(n.expression).toEqual(expression());
        expect(n.expression).not.toBe(sourceNote(before).expression);
      }
    }
    if (owner === AUDIO) expect(cells[0].audioAssetId).toBe(audioCell(p).audioAssetId);
    accept(q);
  }
  for (const candidate of [p, atCellCap(), resolvedBoundary(false)]) {
    const source = candidate === p ? INST
      : candidate.liveLoopGrid.cells.length === 512 ? cell(candidate).trackId : INST;
    for (const idFactory of candidate === p
      ? [() => inactiveNote(p).id, () => 'repeated-allocated-id']
      : [(() => { let i = 0; return () => `limit-copy-${++i}`; })()]) {
      const before = structuredClone(candidate);
      expect(duplicateTrack(asProject(candidate), source, { idFactory })).toMatchObject({ ok: false });
      expect(candidate).toEqual(before);
    }
  }
});

it('track_scene_and_cell_deletions_cascade_and_prune_by_loss', () => {
  const p = decorated();
  accept(p);
  const deleteScene = domain<DeleteGridEntity>('deleteLiveLoopScene');
  const deleteCell = domain<DeleteGridEntity>('deleteLiveLoopCell');
  const withoutInstrument = resultProject(removeTrack(asProject(p), INST));
  expect(withoutInstrument.midiTakeFolders).toEqual(p.midiTakeFolders.slice(1));
  expect(withoutInstrument.expressionMaps).toEqual([]);
  expect(grid(withoutInstrument)).toEqual({ ...grid(p), cells: grid(p).cells.slice(1) });
  const withoutScene = resultProject(deleteScene(asProject(p), scene(p).id));
  expect(grid(withoutScene)).toEqual({ ...grid(p), scenes: grid(p).scenes.slice(1), cells: [audioCell(p)] });
  const withoutCells = resultProject(deleteCell(asProject(withoutScene), audioCell(p).id));
  expect(grid(withoutCells).cells).toEqual([]);
  expect(withoutCells.audioAssets).toEqual(p.audioAssets.filter((asset: Wire) => asset.id !== audioCell(p).audioAssetId));
  expect(grid(resultProject(deleteScene(asProject(withoutCells), grid(p).scenes[1].id))))
    .toEqual({ scenes: [], cells: [], defaultLaunchQuantize: 'two-bars' });
  const legacyClip = (q: Wire) => track(q, AUDIO).clips[0];
  for (const retain of [
    (q: Wire) => { grid(q).cells.push({ ...audioCell(q), id: 'shared-cell', sceneId: scene(q).id }); },
    (q: Wire, id: string) => { legacyClip(q).audioAssetId = id; },
    (q: Wire, id: string) => { track(q, INST).sampler = sampler(id); },
    (q: Wire, id: string) => {
      const saved = q.trackVersions.find((set: Wire) => set.trackId === AUDIO).versions[0].clips[0];
      saved.audioAssetId = id;
    },
  ]) {
    const shared = changed(p, q => {
      const asset = q.audioAssets.at(-1);
      const frameCount = q.audioAssets[0].frameCount;
      asset.frameCount = frameCount;
      q.audioAssets.push({ ...asset, id: 'unrelated-unused' });
      retain(q, asset.id);
    });
    const out = resultProject(deleteCell(accept(shared), audioCell(shared).id));
    expect(out.audioAssets).toEqual(shared.audioAssets);
  }
  expect(removeTrack(asProject(p), MASTER)).toMatchObject({ ok: false });
});

it('existing_clip_edits_and_length_changes_preserve_v16_metadata', () => {
  const p = decorated();
  const project = accept(p);
  const source = track(p, INST).clips[0];
  const independent = resultProject(duplicateClip(project, source.id, { id: 'v16-copy', startBeat: 8, linked: false }));
  const linked = resultProject(duplicateClip(project, source.id, { id: 'v16-link', startBeat: 8, linked: true }));
  const detached = resultProject(unlinkClip(asProject(linked), 'v16-link'));
  const copyNote = (q: Wire, id: string) => track(q, INST).clips.find((c: Wire) => c.id === id).notes[0];
  expect(track(linked, INST).clips.find((c: Wire) => c.id === 'v16-link'))
    .toEqual({ ...alias('v16-link', source), startBeat: 8 });
  for (const n of [copyNote(independent, 'v16-copy'), copyNote(detached, 'v16-link')]) {
    expect(n).toMatchObject({ expression: sourceNote(p).expression, articulationId: sourceNote(p).articulationId });
    expect(n.id).not.toBe(sourceNote(p).id);
  }
  const splittable = accept(changed(p, q => { track(q, INST).clips[0].automationLanes = []; }));
  const split = resultProject(splitClip(splittable, source.id, 4, () => new Date('2026-01-02T00:00:00Z')));
  expect(track(split, INST).clips.flatMap((c: Wire) => c.notes ?? [])).toContainEqual(expect.objectContaining({
    expression: sourceNote(p).expression, articulationId: sourceNote(p).articulationId,
  }));
  const capture = domain<(p: Project, id: string, name: string) => Mutation>('captureTrackVersion');
  const switchVersion = domain<(p: Project, id: string, versionId: string) => Mutation>('switchTrackVersion');
  const captured = resultProject(capture(project, INST, 'S7 saved'));
  const saved = captured.trackVersions.find((set: Wire) => set.trackId === INST).versions.at(-1);
  expect(saved.clips[0].notes[0]).toMatchObject({ expression: expression(), articulationId: art(p).id });
  expect(sourceNote(resultProject(switchVersion(asProject(captured), INST, saved.id))))
    .toMatchObject({ expression: expression(), articulationId: art(p).id });
  accept(changed(p, q => { sourceNote(q).pitch = 64; }));
  invalid(changed(p, q => {
    track(q, secondInstrument).clips = [{ ...midiClip('cross-owner-note', secondInstrument), notes: [
      { ...sourceNote(q), id: 'foreign-copy' },
    ] }];
  }), 'cross-owner copy');

  for (const kind of ['midi-take-folder', 'live-loop-cell']) {
    const bounds = current();
    for (const t of bounds.tracks) t.clips = [];
    if (kind === 'midi-take-folder') bounds.midiTakeFolders = [makeFolder('end-folder', INST, 4, 4)];
    else {
      grid(bounds).scenes.push(makeScene('end-scene'));
      grid(bounds).cells.push(makeCell('end-cell', INST, 'end-scene', { notes: [] }, 8));
    }
    const exact = resultProject(setProjectLengthBars(accept(bounds), 2));
    expect(exact.lengthBeats).toBe(8);
    const before = structuredClone(exact);
    expect(setProjectLengthBars(asProject(exact), 1)).toMatchObject({
      ok: false, error: { code: 'content-beyond-end', blockers: [
        expect.objectContaining({ kind, name: track(exact, INST).name, bar: kind === 'midi-take-folder' ? 2 : 1 }),
      ] },
    });
    expect(exact).toEqual(before);
  }
  const meter = domain<(p: Project, timeSignature: [number, number]) => Mutation>('setProjectTimeSignature');
  const remetered = resultProject(meter(project, [3, 4]));
  expect(remetered.midiTakeFolders).toEqual(p.midiTakeFolders);
  expect(remetered.liveLoopGrid).toEqual(p.liveLoopGrid);
});
