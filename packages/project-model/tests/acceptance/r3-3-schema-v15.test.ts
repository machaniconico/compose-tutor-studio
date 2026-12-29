import { expect, it } from 'vitest';
import {
  createDefaultProject, createEmptyProject, decodeProject, decodeProjectJson, deleteAudioClip,
  duplicateClip, encodeProjectJson, migrateProject, removeAudioSend, removeTrack,
  resizeClip, setProjectLengthBars, splitClip, unlinkClip, type Project,
} from '../../src';
import {
  AUDIO, BUS, DRUM, INST, MASTER, alias, baseV15, expectedV15, fixture, insert, lfo,
  meaningfulV15, midiCc, midiClip, note, point, region, resolvedStoredProject, richV14,
  route, sendTarget, syncLfo, totalItemsProject, track, versions, volume, type Wire,
} from './r3-3-fixtures';
function currentProject({ tracks, chordTrack, sections, createdAt, updatedAt, ...fields }: Wire): Wire {
  return { ...fields, schemaVersion: 16, midiTakeFolders: [], expressionMaps: [], liveLoopGrid: { scenes: [], cells: [], defaultLaunchQuantize: 'bar' },
    tracks, chordTrack, sections, createdAt, updatedAt };
}


type Change = (p: Wire) => void;
const asProject = (value: unknown): Project => value as Project;
const work = (p: Wire) => track(p, INST).clips[0];
const snapshot = (p: Wire) => p.trackVersions[0].versions[0].clips[0];
const lane = (p: Wire) => work(p).automationLanes[0];
const source = (p: Wire) => p.modulationRoutes[0].source;
const changed = (original: Wire, change: Change): Wire => {
  const p = structuredClone(original);
  change(p);
  return p;
};

function accept(p: Wire, label = 'valid v15'): Project {
  const object = decodeProject(p);
  expect(object, label).toMatchObject({ ok: true, sourceSchemaVersion: 16, migrated: false });
  if (!object.ok) throw new Error(label);
  expect(object.project, label).toEqual(p);
  expect(decodeProjectJson(JSON.stringify(p)), label).toEqual(object);
  expect(encodeProjectJson(asProject(p)), label).toMatchObject({ ok: true });
  return object.project;
}

function reject(p: Wire, path?: string, issue?: string, label = path ?? 'invalid v15'): void {
  for (const result of [decodeProject(p), decodeProjectJson(JSON.stringify(p)), encodeProjectJson(asProject(p))]) {
    expect(result, label).toMatchObject({ ok: false, error: { code: 'invalid-project' } });
    if (path !== undefined && !result.ok) {
      expect(result.error.issues, label).toContainEqual(expect.objectContaining({
        path, ...(issue === undefined ? {} : { code: issue }),
      }));
    }
  }
}

function rejectObject(p: Wire, path: string, issue?: string): void {
  for (const result of [decodeProject(p), encodeProjectJson(asProject(p))]) {
    expect(result).toMatchObject({ ok: false, error: { code: 'invalid-project' } });
    if (!result.ok) {
      expect(result.error.issues).toContainEqual(expect.objectContaining({
        path, ...(issue === undefined ? {} : { code: issue }),
      }));
    }
  }
}

function freeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

function reverseKeys(value: Wire): Wire {
  if (Array.isArray(value)) return value.map(reverseKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).reverse().map(([key, child]) => [key, reverseKeys(child)]));
  }
  return value;
}

it('migration_v14_adds_only_two_empty_arrays', () => {
  const input = richV14();
  const before = structuredClone(input);
  freeze(input);
  const expected = currentProject(expectedV15(before));
  const migrated = migrateProject(input);
  expect(migrated).toEqual(expected);
  expect(input).toEqual(before);
  expect(migrateProject(migrated)).toEqual(expected);
  expect(decodeProject(input)).toMatchObject({
    ok: true, sourceSchemaVersion: 14, migrated: true, project: expected,
  });
  for (const make of [createDefaultProject, createEmptyProject]) {
    expect(make()).toMatchObject({ schemaVersion: 16, trackVersions: [], modulationRoutes: [], midiTakeFolders: [], expressionMaps: [], liveLoopGrid: { scenes: [], cells: [], defaultLaunchQuantize: 'bar' } });
  }
});

it('canonical_v15_json_is_byte_stable', () => {
  const expected = currentProject(meaningfulV15());
  const lead = track(expected, INST);
  const { automationLanes, ...plain } = lead.clips[0];
  lead.clips[0] = { ...plain, controlPoints: [{ id: 'canonical-cc', control: 'modulation', beat: 1, value: 0.5 }], automationLanes };
  lead.clips.push(midiClip('work-without-region'));
  const saved = expected.trackVersions[0].versions[0].clips;
  const { automationLanes: savedLanes, ...savedPlain } = saved[0];
  saved[0] = { ...savedPlain, controlPoints: [{ ...lead.clips[0].controlPoints[0], id: 'saved-cc' }], automationLanes: savedLanes };
  // No additional asset is needed to test object order. Keep canonical Project asset ordering.
  expected.audioAssets.pop();
  expected.trackVersions[1].versions[0].clips[0].audioAssetId = 'asset-1';
  expected.trackVersions.reverse();
  const expectedBytes = Buffer.from(JSON.stringify(expected), 'utf8');
  let input = reverseKeys(expected);
  for (let round = 0; round < 2; round += 1) {
    const decoded = accept(input);
    const encoded = encodeProjectJson(decoded);
    expect(encoded.ok).toBe(true);
    if (!encoded.ok) throw new Error('valid v15 did not encode');
    expect(Buffer.from(encoded.json, 'utf8').equals(expectedBytes)).toBe(true);
    input = JSON.parse(encoded.json);
  }
  expect(work(input).automationLanes[0].points[0]).toHaveProperty('curve', 0);
  expect(track(input, INST).clips[1]).not.toHaveProperty('automationLanes');
  expect(input.trackVersions[1].versions[0].clips[1]).toHaveProperty('automationLanes', []);
});

it('legacy_smuggling_and_future_versions_are_distinct', () => {
  for (let version = 1; version <= 14; version += 1) {
    const input = version <= 10 ? fixture(`main/project-v${version}.json`)
      : version === 14 ? fixture('r3-2/base-v14.json')
        : { ...fixture('r3-2/base-v13.json'), schemaVersion: version };
    expect(decodeProject(input), `v${version} control`).toMatchObject({
      ok: true, migrated: true, sourceSchemaVersion: version, project: { schemaVersion: 16 },
    });
    for (const value of [[], null, false]) {
      for (const key of ['trackVersions', 'modulationRoutes']) {
        reject(changed(input, p => { p[key] = value; }), key, 'unknown-key', `v${version} ${key}`);
      }
      reject(changed(input, p => { p.tracks[0].clips[0].automationLanes = value; }),
        'tracks[0].clips[0].automationLanes', 'unknown-key', `v${version} clip`);
    }
  }
  const v15 = currentProject(baseV15());
  for (const schemaVersion of [17, 9_007_199_254_740_991, undefined, null, '15', 0, 15.5, 9_007_199_254_740_992]) {
    const code = schemaVersion === 17 || schemaVersion === 9_007_199_254_740_991
      ? 'future-schema-version' : 'invalid-schema-version';
    const p = { ...v15, schemaVersion };
    if (schemaVersion === undefined) delete p.schemaVersion;
    for (const result of [decodeProject(p), decodeProjectJson(JSON.stringify(p))]) {
      expect(result, String(schemaVersion)).toMatchObject({ ok: false, error: { code } });
    }
  }
  const legacy = fixture('r3-2/base-v14.json');
  legacy.tracks[0].instrument.params = { trackVersions: 1, modulationRoutes: 0, automationLanes: 0 };
  expect(decodeProject(legacy)).toMatchObject({ ok: true, project: currentProject(expectedV15(legacy)) });
});

it('required_optional_and_unknown_fields_are_closed', () => {
  const p = currentProject(meaningfulV15());
  const scope: [string, (p: Wire) => Wire, string[]][] = [
    ['', x => x, ['trackVersions', 'modulationRoutes']],
    ['tracks[0].clips[0]', work, ['id', 'trackId', 'type', 'startBeat', 'lengthBeats', 'loop', 'notes']],
    ['trackVersions[0]', x => x.trackVersions[0], ['trackId', 'activeVersionId', 'versions']],
    ['trackVersions[0].versions[0]', x => x.trackVersions[0].versions[0], ['id', 'name', 'clips']],
    ['trackVersions[0].versions[0].clips[0]', snapshot, ['id', 'trackId', 'type', 'startBeat', 'lengthBeats', 'loop', 'notes']],
    ['tracks[0].clips[0].automationLanes[0]', lane, ['id', 'bypassed', 'target', 'points']],
    ['tracks[0].clips[0].automationLanes[0].points[0]', x => lane(x).points[0], ['id', 'beat', 'value', 'interpolation']],
    ['modulationRoutes[0]', x => x.modulationRoutes[0], ['id', 'source', 'target']],
    ['modulationRoutes[0].source', source, ['type', 'waveform', 'rateHz', 'depth', 'bipolar', 'phase', 'enabled']],
    ['modulationRoutes[1].source', x => x.modulationRoutes[1].source, ['type', 'waveform', 'tempoSyncDivision', 'depth', 'bipolar', 'phase', 'enabled']],
    ['modulationRoutes[2].source', x => x.modulationRoutes[2].source, ['type', 'ccNumber', 'channel', 'min', 'max', 'depth', 'enabled']],
  ];
  for (const [target, keys] of [
    [volume(), ['type', 'trackId']],
    [{ type: 'track-pan', trackId: INST }, ['type', 'trackId']],
    [{ type: 'track-filter-cutoff', trackId: INST }, ['type', 'trackId']],
    [sendTarget, ['type', 'trackId', 'sendId']],
    [insert(INST, 'fx-1', 'cutoff'), ['type', 'trackId', 'effectId', 'param']],
    [{ type: 'master-pan', trackId: MASTER }, ['type', 'trackId']],
  ] as const) {
    const q = changed(p, x => { x.modulationRoutes[0].target = target; });
    accept(q);
    for (const key of keys) {
      reject(changed(q, x => { delete x.modulationRoutes[0].target[key]; }),
        `modulationRoutes[0].target.${key}`, 'required');
    }
    reject(changed(q, x => { x.modulationRoutes[0].target.extra = 0; }),
      'modulationRoutes[0].target.extra', 'unknown-key');
  }
  accept(p);
  for (const [path, at, required] of scope) {
    const keyPath = (key: string) => path ? `${path}.${key}` : key;
    for (const key of required) {
      reject(changed(p, x => { delete at(x)[key]; }), keyPath(key), 'required');
      reject(changed(p, x => { at(x)[key] = null; }), keyPath(key), 'invalid-type');
    }
    reject(changed(p, x => { at(x).extra = 0; }), keyPath('extra'), 'unknown-key');
  }
  const arrays: [string, (p: Wire) => Wire, string][] = [
    ['trackVersions', x => x, 'trackVersions'],
    ['modulationRoutes', x => x, 'modulationRoutes'],
    ['trackVersions[0].versions', x => x.trackVersions[0], 'versions'],
    ['trackVersions[0].versions[0].clips', x => x.trackVersions[0].versions[0], 'clips'],
    ['tracks[0].clips[0].automationLanes', work, 'automationLanes'],
    ['tracks[0].clips[0].automationLanes[0].points', lane, 'points'],
  ];
  for (const [path, at, key] of arrays) {
    reject(changed(p, x => { at(x)[key] = {}; }), path, 'invalid-type');
    const sparse = changed(p, x => { at(x)[key] = new Array(1); });
    rejectObject(sparse, `${path}[0]`);
    reject(changed(p, x => { at(x)[key] = [null]; }), `${path}[0]`, 'invalid-type');
  }
  for (const [path, at, key] of [
    ['tracks[0].clips[0].automationLanes', work, 'automationLanes'],
    ['trackVersions[0].versions[0].clips[0].automationLanes', snapshot, 'automationLanes'],
    ['tracks[0].clips[0].automationLanes[0].points[0].curve', (x: Wire) => lane(x).points[0], 'curve'],
    ['modulationRoutes[0].source.tempoSyncDivision', source, 'tempoSyncDivision'],
    ['modulationRoutes[1].source.rateHz', (x: Wire) => x.modulationRoutes[1].source, 'rateHz'],
  ] as const) {
    reject(changed(p, x => { at(x)[key] = null; }), path, 'invalid-type');
    rejectObject(changed(p, x => { at(x)[key] = undefined; }), path, 'invalid-type');
  }
});

it('track_versions_validate_scope_and_caps', () => {
  const p = currentProject(baseV15());
  p.trackVersions = [
    versions(INST, 'lead-version', [midiClip('other-work')]),
    versions(DRUM, 'drum-version', [{ ...track(p, DRUM).clips[0], id: 'saved-drums', drumEvents: [] }]),
    versions(AUDIO, 'audio-version', [{ ...track(p, AUDIO).clips[0], id: 'saved-audio' }]),
  ];
  accept(p);
  const max = changed(p, q => {
    const set = q.trackVersions[0];
    set.versions[0].clips = Array.from({ length: 1024 }, (_, i) => midiClip(`clip-cap-${i}`));
    set.versions.push(...Array.from({ length: 15 }, (_, i) => ({ id: `v-${i}`, name: 'Empty', clips: [] })));
  });
  accept(max);
  reject(changed(max, q => { q.trackVersions[0].versions.push({ id: 'v-extra', name: 'Empty', clips: [] }); }));
  reject(changed(max, q => { q.trackVersions[0].versions[0].clips.push(midiClip('clip-extra')); }));
  for (const change of [
    (q: Wire) => { q.trackVersions[0].versions = []; },
    (q: Wire) => { q.trackVersions.push(versions(INST, 'duplicate-owner')); },
    (q: Wire) => { q.trackVersions[0].activeVersionId = 'drum-version'; },
    (q: Wire) => { snapshot(q).trackId = 'track-inst-b'; },
    (q: Wire) => { q.trackVersions[0].versions[0].clips = [{ ...track(q, DRUM).clips[0],
      id: 'wrong-kind', trackId: INST, drumEvents: [] }]; },
    ...[BUS, MASTER, 'missing-track'].map(id => (q: Wire) => { q.trackVersions.push(versions(id, 'bad-owner')); }),
  ]) reject(changed(p, change));
  const cap = currentProject(baseV15());
  cap.trackVersions = [];
  for (let i = 0; i < 129; i += 1) {
    const trackId = `eligible-${i}`;
    cap.tracks.push({ ...track(cap, 'track-inst-b'), id: trackId });
    cap.audioRouting.outputs.push({ sourceTrackId: trackId, destination: { type: 'master' } });
    if (i < 128) cap.trackVersions.push(versions(trackId, `empty-${i}`));
  }
  accept(cap);
  reject(changed(cap, q => { q.trackVersions.push(versions('eligible-128', 'empty-128')); }), 'trackVersions');
});

it('snapshot_clip_validation_matches_clip_contract', () => {
  const p = currentProject(baseV15());
  p.trackVersions = [versions(AUDIO, 'audio-version', [{
    ...track(p, AUDIO).clips[0], id: 'saved-audio',
    startBeat: 16 - 1 / 960, lengthBeats: 1 / 960,
    sourceStartFrame: 1, sourceFrameCount: 47999, fadeInFrames: 1, fadeOutFrames: 47998,
  }])];
  accept(p);
  for (const patch of [
    { lengthBeats: 1 / 1920 }, { startBeat: 16 }, { sourceStartFrame: 2 },
    { fadeOutFrames: 47999 }, { audioAssetId: 'missing' }, { startBeat: -1 / 960 },
  ]) reject(changed(p, q => Object.assign(snapshot(q), patch)));
  const unresolved = changed(p, q => {
    q.audioAssets[0] = { id: 'asset-1', availability: 'unresolved', reason: 'missing-reference' };
    track(q, AUDIO).clips = [];
    Object.assign(snapshot(q), { sourceStartFrame: 0, sourceFrameCount: 0, fadeInFrames: 0, fadeOutFrames: 0 });
  });
  accept(unresolved);
  for (const key of ['sourceStartFrame', 'sourceFrameCount', 'fadeInFrames', 'fadeOutFrames']) {
    reject(changed(unresolved, q => { snapshot(q)[key] = 1; }));
  }
});

it('ids_are_global_and_aliases_are_collection_local', () => {
  const p = currentProject(meaningfulV15());
  const set = p.trackVersions[0];
  set.versions[0].clips.unshift(alias('alias-first', set.versions[0].clips[0]));
  set.versions[1].clips = [midiClip('another-version-source')];
  track(p, 'track-inst-b').clips = [midiClip('other-track-source', 'track-inst-b')];
  accept(p);
  const first = (q: Wire) => snapshot(q);
  for (const aliasOf of ['clip-a', 'other-track-source', 'another-version-source', 'alias-first', 'missing']) {
    reject(changed(p, q => { first(q).aliasOf = aliasOf; }));
  }
  for (const change of [
    (q: Wire) => { first(q).type = 'drum'; },
    (q: Wire) => { first(q).lengthBeats += 1; },
    (q: Wire) => { q.trackVersions[0].versions[0].clips.push(alias('chain', first(q))); },
    (q: Wire) => { const clips = q.trackVersions[0].versions[0].clips; clips[1] = alias(clips[1].id, first(q)); },
  ]) reject(changed(p, change));
  const ids = currentProject(meaningfulV15());
  snapshot(ids).controlPoints = [{ id: 'saved-cc', control: 'modulation', beat: 1, value: 0.5 }];
  ids.trackVersions.push(versions(DRUM, 'saved-drum-version', [{
    ...track(ids, DRUM).clips[0], id: 'saved-drum-clip',
    drumEvents: [{ ...track(ids, DRUM).clips[0].drumEvents[0], id: 'saved-hit' }],
  }]));
  accept(ids);
  const entities = [
    (q: Wire) => q.trackVersions[0].versions[1], snapshot, (q: Wire) => snapshot(q).notes[0],
    (q: Wire) => snapshot(q).controlPoints[0], (q: Wire) => q.trackVersions[2].versions[0].clips[0].drumEvents[0],
    (q: Wire) => snapshot(q).automationLanes[0], (q: Wire) => snapshot(q).automationLanes[0].points[0],
    (q: Wire) => q.modulationRoutes[2],
  ];
  for (const entity of entities) {
    for (const duplicate of ['note-1', 'z-hz']) reject(changed(ids, q => { entity(q).id = duplicate; }));
  }
});

it('new_strings_use_utf16_lengths_without_rewriting', () => {
  const p = currentProject(meaningfulV15());
  const version = (q: Wire) => q.trackVersions[0].versions[0];
  const fields: [string, (q: Wire, s: string) => void][] = [
    ['version id', (q, s) => { version(q).id = s; q.trackVersions[0].activeVersionId = s; }],
    ['version name', (q, s) => { version(q).name = s; }],
    ['lane id', (q, s) => { lane(q).id = s; }],
    ['point id', (q, s) => { lane(q).points[0].id = s; }],
    ['route id', (q, s) => { q.modulationRoutes[0].id = s; }],
  ];
  for (const [label, set] of fields) {
    for (const value of ['x', 'x'.repeat(4096), '😀'.repeat(2048)]) {
      accept(changed(p, q => set(q, value)), label);
    }
    for (const value of ['', 'x'.repeat(4097), '😀'.repeat(2048) + 'x', '\ud800', '\udc00', '\udc00\ud800']) {
      reject(changed(p, q => set(q, value)), undefined, undefined, label);
    }
  }
  const names = changed(p, q => {
    const set = q.trackVersions[0];
    set.activeVersionId = 'É';
    set.versions[0].id = 'É';
    set.versions[0].name = ' same ';
    set.versions[1] = { id: 'é', name: ' same ', clips: [] };
    set.versions.push({ id: 'e\u0301', name: ' same ', clips: [] });
  });
  const result = encodeProjectJson(accept(names));
  expect(result).toMatchObject({ ok: true, json: expect.stringContaining('"id":"e\u0301","name":" same "') });
  if (!result.ok) throw new Error('names did not encode');
  for (const id of ['É', 'é', 'e\u0301']) {
    expect(Buffer.from(result.json).includes(Buffer.from(`"id":"${id}","name":" same "`))).toBe(true);
  }
});

it('region_automation_is_clip_local_and_bounded', () => {
  for (const [owner, index] of [[INST, 0], [DRUM, 2], [AUDIO, 3]] as const) {
    const p = currentProject(baseV15());
    const clip = track(p, owner).clips[0];
    Object.assign(clip, { startBeat: 4, lengthBeats: 4, automationLanes: [region('region', volume(owner), [
      { ...point('p-0', 0, 0, 'hold'), curve: -1 },
      { ...point('p-1', 0.123, 1), curve: 0 },
      { ...point('p-2', 4, 2), curve: 1 },
    ])] });
    accept(p);
    const points = (q: Wire) => track(q, owner).clips[0].automationLanes[0].points;
    for (const [at, beat] of [[0, -1 / 960], [2, 4 + 1 / 960], [1, 0], [1, 4.001]]) {
      reject(changed(p, q => { points(q)[at!].beat = beat; }));
    }
    for (const curve of [-1.001, 1.001]) {
      reject(changed(p, q => { points(q)[0].curve = curve; }), `tracks[${index}].clips[0].automationLanes[0].points[0].curve`);
    }
  }
  const p = currentProject(baseV15());
  work(p).automationLanes = [];
  accept(p);
  const atPointCap = changed(p, q => {
    work(q).automationLanes = [region('dense-region', volume(),
      Array.from({ length: 1024 }, (_, i) => point(`p-${i}`, i / 1024)))];
  });
  accept(atPointCap);
  reject(changed(atPointCap, q => { lane(q).points.push(point('p-over', 1)); }),
    'tracks[0].clips[0].automationLanes[0].points');
  const atLaneCap = changed(p, q => {
    track(q, INST).effects = Array.from({ length: 22 }, (_, i) => ({
      id: `delay-${i}`, type: 'delay', enabled: false, params: { delayTime: 0.5, feedback: 0.5, mix: 0.5 },
    }));
    work(q).automationLanes = Array.from({ length: 64 }, (_, i) =>
      region(`r-${i}`, insert(INST, `delay-${Math.floor(i / 3)}`, ['delayTime', 'feedback', 'mix'][i % 3]!), []));
  });
  accept(atLaneCap);
  reject(changed(atLaneCap, q => { work(q).automationLanes.push(region('r-over', insert(INST, 'delay-21', 'feedback'), [])); }),
    'tracks[0].clips[0].automationLanes');
  const a = alias('work-alias', work(p));
  accept(changed(p, q => { track(q, INST).clips.push(a); }));
  reject(changed(p, q => { track(q, INST).clips.push({ ...a, automationLanes: [] }); }),
    'tracks[0].clips[1].automationLanes');
  reject(changed(p, q => {
    const { notes: _notes, ...plain } = work(q);
    track(q, INST).clips = [{ ...plain, type: 'automation' }];
  }), 'tracks[0].clips[0].automationLanes');
});

const insertParams = {
  filter: ['cutoff', 'resonance'],
  delay: ['delayTime', 'feedback', 'mix'],
  reverb: ['wet', 'decay'],
  eq: ['lowGain', 'midGain', 'highGain'],
  compressor: ['threshold', 'ratio', 'attack', 'release'],
};

it('region_targets_use_exact_values_and_lane_scope', () => {
  const p = currentProject(baseV15());
  const lead = track(p, INST);
  p.audioRouting.sends[0].enabled = false;
  const targets: { target: ReturnType<typeof volume>; min: number; max: number }[] = [
    { target: volume(), min: 0, max: 2 },
    { target: { type: 'track-pan', trackId: INST }, min: -1, max: 1 },
    { target: { type: 'track-filter-cutoff', trackId: INST }, min: -3.321928094887362, max: 3.321928094887362 },
    { target: sendTarget, min: 0, max: 2 },
  ];
  for (const [type, params] of Object.entries(insertParams)) {
    const id = `fixture-${type}`;
    lead.effects.push({ id, type, enabled: false, params: Object.fromEntries(params.map(param => [param, 0.5])) });
    for (const param of params) targets.push({ target: insert(INST, id, param), min: 0, max: 1 });
  }
  for (const { target, min, max } of targets) {
    const q = changed(p, x => { work(x).automationLanes = [region('region', target, [point('start', 0, min), point('end', 8, max)])]; });
    accept(q, JSON.stringify(target));
    for (const [index, value] of [[0, min - 0.001], [1, max + 0.001]]) {
      reject(changed(q, x => { lane(x).points[index!].value = value; }),
        `tracks[0].clips[0].automationLanes[0].points[${index}].value`);
    }
  }
  const withVolume = changed(p, q => {
    work(q).automationLanes = [region('region')];
    track(q, INST).clips.push({ ...midiClip('different-clip'), automationLanes: [region('different-region')] });
    q.trackVersions = [versions(INST, 'another-scope', [
      { ...midiClip('saved-scope'), automationLanes: [region('saved-scope-region')] },
    ])];
  });
  accept(withVolume);
  reject(changed(withVolume, q => { work(q).automationLanes.push({ ...region('duplicate', volume(), []), bypassed: true }); }),
    'tracks[0].clips[0].automationLanes[1].target');
  for (const target of [
    volume('track-inst-b'), { type: 'tempo', trackId: INST },
    { ...sendTarget, sendId: 'wrong-owner' },
    insert(INST, 'fx-2', 'ratio'), insert(INST, 'fx-1', 'mix'),
    { type: 'master-pan', trackId: MASTER },
  ]) {
    reject(changed(withVolume, q => {
      q.audioRouting.sends.push({ ...q.audioRouting.sends[0], id: 'wrong-owner', sourceTrackId: 'track-inst-b' });
      work(q).automationLanes = [{ ...region('bad-target', target, []), bypassed: true }];
    }), 'tracks[0].clips[0].automationLanes[0].target');
  }
  reject(changed(p, q => {
    track(q, DRUM).clips[0].automationLanes = [region('cutoff', { type: 'track-filter-cutoff', trackId: DRUM }, [])];
  }), 'tracks[2].clips[0].automationLanes[0].target');
});

it('lfo_source_validates_xor_and_scalar_bounds', () => {
  const p = currentProject(baseV15());
  p.modulationRoutes = [route('lfo')];
  for (const waveform of ['sine', 'triangle', 'saw', 'square', 'randomHold']) {
    accept(changed(p, q => { source(q).waveform = waveform; }));
  }
  for (const tempoSyncDivision of ['1/1', '1/2', '1/4', '1/8', '1/16', '1/32', '1/64']) {
    accept(changed(p, q => { q.modulationRoutes[0].source = { ...syncLfo(), tempoSyncDivision }; }));
  }
  for (const value of [0, 1]) {
    accept(changed(p, q => Object.assign(source(q), {
      rateHz: value ? 20 : 0.01, depth: value, phase: value, bipolar: Boolean(value), enabled: Boolean(value),
    })));
  }
  for (const [key, values] of Object.entries({
    rateHz: [0.009, 20.001, '1'], depth: [-0.001, 1.001, '0'], phase: [-0.001, 1.001, '1'],
    bipolar: [1], enabled: [0], waveform: ['noise'],
  })) {
    for (const value of values) reject(changed(p, q => { source(q)[key] = value; }), `modulationRoutes[0].source.${key}`);
  }
  for (const rateHz of [NaN, -Infinity, Infinity]) {
    rejectObject(changed(p, q => { source(q).rateHz = rateHz; }), 'modulationRoutes[0].source.rateHz');
  }
  for (const tempoSyncDivision of ['1/128', '1/8T']) {
    reject(changed(p, q => { q.modulationRoutes[0].source = { ...syncLfo(), tempoSyncDivision }; }),
      'modulationRoutes[0].source.tempoSyncDivision');
  }
  reject(changed(p, q => { source(q).tempoSyncDivision = '1/8'; }));
  reject(changed(p, q => { delete source(q).rateHz; }));
  reject(changed(p, q => { source(q).ccNumber = 1; }), 'modulationRoutes[0].source.ccNumber', 'unknown-key');
});

it('midi_cc_source_validates_integer_and_mapping_bounds', () => {
  const p = currentProject(baseV15());
  p.modulationRoutes = [route('cc', midiCc())];
  for (const channel of [0, 15, 'any']) {
    for (const ccNumber of [0, 127]) {
      accept(changed(p, q => Object.assign(source(q), { channel, ccNumber, min: 0, max: 1, depth: 1 })));
      accept(changed(p, q => Object.assign(source(q), { channel, ccNumber, min: 1, max: 1, depth: 0, enabled: false })));
    }
  }
  for (const [key, values] of Object.entries({
    ccNumber: [-1, 128, 1.5, '1'], channel: [-1, 16, 1.5, '15', 'Any'],
    min: [-0.001, 1.001], max: [-0.001, 1.001], depth: [-0.001, 1.001], enabled: ['false', 0],
  })) {
    for (const value of values) reject(changed(p, q => { source(q)[key] = value; }), `modulationRoutes[0].source.${key}`);
  }
  reject(changed(p, q => { source(q).max = 0.5; source(q).min = 1; }));
  reject(changed(p, q => { q.modulationRoutes[0].enabled = true; }), 'modulationRoutes[0].enabled', 'unknown-key');
  const value = decodeProjectJson(JSON.stringify(p).replace('"ccNumber":1', '"ccNumber":1.0'));
  expect(value).toMatchObject({ ok: true, project: p });
  if (!value.ok) throw new Error('TS integer value rejected');
  expect(encodeProjectJson(value.project)).toMatchObject({ ok: true, json: expect.stringContaining('"ccNumber":1,') });
});

it('route_targets_and_project_cap_are_enforced', () => {
  const p = currentProject(baseV15());
  p.modulationRoutes = Array.from({ length: 256 }, (_, i) => route(`route-${i}`));
  accept(p);
  reject(changed(p, q => { q.modulationRoutes.push(route('route-over')); }), 'modulationRoutes');
  p.tracks.push({ ...track(p, MASTER), id: 'second-master', effects: [
    { id: 'fx-second-master', type: 'eq', enabled: false, params: { lowGain: 0.5, midGain: 0.5, highGain: 0.5 } },
  ] });
  for (const target of [
    volume(MASTER), { type: 'master-pan', trackId: MASTER }, insert(MASTER, 'fx-3', 'lowGain'),
  ]) accept(changed(p, q => { q.modulationRoutes = [route('master', lfo(), target)]; }));
  for (const target of [
    volume('second-master'), { type: 'master-pan', trackId: 'second-master' },
    insert('second-master', 'fx-second-master', 'lowGain'),
    { type: 'track-pan', trackId: MASTER }, { type: 'tempo', trackId: MASTER },
    volume('missing-track'), { ...sendTarget, sendId: 'missing' }, { ...sendTarget, trackId: 'track-inst-b' },
    insert(INST, 'missing', 'cutoff'), insert(INST, 'fx-3', 'lowGain'), insert(INST, 'fx-1', 'mix'),
  ]) {
    for (const s of [lfo(), { ...lfo(), enabled: false }, { ...midiCc(), depth: 0 }]) {
      reject(changed(p, q => { q.modulationRoutes = [route('bad-target', s, target)]; }));
    }
  }
});

it('total_items_counts_snapshot_regions_and_routes', () => {
  const p = currentProject(totalItemsProject());
  accept(p, '200000 total items');
  for (const add of [
    (q: Wire) => { q.chordTrack[1].notes.push(60); },
    (q: Wire) => { snapshot(q).automationLanes[0].points.push(point('one-extra-point', 1)); },
    (q: Wire) => { q.modulationRoutes.push(route('one-extra-route')); },
  ]) reject(changed(p, add), undefined, undefined, '200001 total items');
});

it('resolved_stored_counts_all_versions_and_local_aliases', () => {
  for (const drum of [false, true]) {
    const p = currentProject(resolvedStoredProject(drum));
    accept(p, '200 * (1 + 999) = 200000 resolved items');
    const withRegion = changed(p, q => {
      for (const clip of q.trackVersions[0].versions[0].clips) clip.loop = true;
      snapshot(q).automationLanes = [region('stored-region', volume(drum ? DRUM : INST))];
    });
    for (const id of ['dense-version', 'empty-version']) {
      withRegion.trackVersions[0].activeVersionId = id;
      accept(withRegion);
      reject(changed(withRegion, q => {
        track(q, INST).clips = [{ ...midiClip('new-work'), notes: [note('one-work-note')] }];
      }), undefined, undefined, '200001 resolved items');
    }
  }
});

function mutationResult(result: Wire): Wire {
  expect(result).toMatchObject({ ok: true });
  accept(result.project);
  return result.project;
}

it('mutation_cascades_preserve_other_owners_and_ids', () => {
  const raw = currentProject(meaningfulV15());
  const audio = track(raw, AUDIO).clips[0];
  audio.audioAssetId = 'snapshot-asset';
  audio.automationLanes = [region('audio-work-region', volume(AUDIO))];
  raw.automationLanes.push(region('project-send', sendTarget));
  raw.modulationRoutes.push(route('audio-route', lfo(), volume(AUDIO)));
  snapshot(raw).automationLanes.push(region('snapshot-send', sendTarget, []));
  const p = accept(raw);

  for (const result of [removeTrack(p, BUS), removeAudioSend(p, 'send-1')]) {
    const q = mutationResult(result);
    expect(work(q).automationLanes.map((r: Wire) => r.id)).toEqual(['z-work-volume']);
    expect(snapshot(q).automationLanes.map((r: Wire) => r.id)).toEqual(['saved-region']);
    expect(q.automationLanes.map((r: Wire) => r.id)).toEqual(['lane-volume', 'lane-pan']);
    expect(q.modulationRoutes.map((r: Wire) => r.id)).toEqual(['z-hz', 'a-cc', 'audio-route']);
  }
  const withoutWork = mutationResult(deleteAudioClip(p, 'clip-audio'));
  expect(track(withoutWork, AUDIO).clips).toEqual([]);
  expect(withoutWork.trackVersions).toEqual(raw.trackVersions);
  expect(withoutWork.modulationRoutes).toEqual(raw.modulationRoutes);
  expect(withoutWork.audioAssets.map((asset: Wire) => asset.id)).toContain('snapshot-asset');
  const withoutOwner = mutationResult(removeTrack(asProject(withoutWork), AUDIO));
  expect(withoutOwner.trackVersions.map((entry: Wire) => entry.trackId)).toEqual([INST]);
  expect(withoutOwner.audioAssets.map((asset: Wire) => asset.id)).toEqual(['asset-1']);
  expect(withoutOwner.modulationRoutes.map((r: Wire) => r.id)).toEqual(['z-hz', 'm-sync', 'a-cc']);

  const copy = (linked: boolean, id: string) => duplicateClip(p, 'clip-a', { startBeat: 8, linked, id });
  const independent = mutationResult(copy(false, 'independent-copy'));
  const linked = mutationResult(copy(true, 'linked-copy'));
  const find = (q: Wire, id: string): Wire => track(q, INST).clips.find((clip: Wire) => clip.id === id);
  expect(find(linked, 'linked-copy')).toEqual({ ...alias('linked-copy', work(raw)), startBeat: 8 });
  const unlinked = mutationResult(unlinkClip(asProject(linked), 'linked-copy'));
  const originalLanes = work(raw).automationLanes;
  for (const clip of [find(independent, 'independent-copy'), find(unlinked, 'linked-copy')]) {
    expect(clip.automationLanes).toHaveLength(originalLanes.length);
    clip.automationLanes.forEach((value: Wire, index: number) => {
      const original = originalLanes[index];
      expect(value.id).not.toBe(original.id);
      expect(value.points).toHaveLength(original.points.length);
      value.points.forEach((item: Wire, i: number) => {
        expect(item.id).not.toBe(original.points[i].id);
        expect({ ...item, id: original.points[i].id }).toEqual(original.points[i]);
      });
      expect({ ...value, id: original.id, points: original.points }).toEqual(original);
    });
  }
  const before = structuredClone(p);
  expect(copy(false, 'z-saved-clip')).toMatchObject({ ok: false });
  expect(p).toEqual(before);
});

it('clip_reshaping_with_region_lanes_is_lossless_or_rejected', () => {
  const raw = currentProject(meaningfulV15());
  track(raw, AUDIO).clips[0].automationLanes = [region('trim-region', volume(AUDIO), [point('end-point', 1)])];
  const p = accept(raw);
  const before = structuredClone(p);
  const clock = () => new Date('2026-01-02T00:00:00.000Z');
  expect(splitClip(p, 'clip-a', 4, clock)).toMatchObject({
    ok: false, error: { code: 'split-region-automation' },
  });
  expect(resizeClip(p, 'clip-audio', { startBeat: 0.5, lengthBeats: 1.5 }, clock)).toMatchObject({
    ok: false, error: { code: 'region-automation-locked' },
  });
  const empty = accept(changed(raw, q => { work(q).automationLanes = []; }));
  const split = mutationResult(splitClip(empty, 'clip-a', 4, clock));
  expect(track(split, INST).clips).toHaveLength(2);
  expect(track(split, INST).clips.map((clip: Wire) => clip.automationLanes)).toEqual([[], []]);
  const trimmed = mutationResult(resizeClip(p, 'clip-audio', { lengthBeats: 1 }, clock));
  expect(track(trimmed, AUDIO).clips[0].automationLanes).toEqual(track(raw, AUDIO).clips[0].automationLanes);
  expect(resizeClip(p, 'clip-audio', { lengthBeats: 1 - 1 / 960 }, clock)).toMatchObject({
    ok: false, error: { code: 'content-out-of-range' },
  });
  expect(p).toEqual(before);

  for (const [blocker, configure] of [
    ['automation-point', (q: Wire) => { work(q).startBeat = 1; lane(q).points[1].beat = 4; }],
    ['automation-point', (q: Wire) => { work(q).startBeat = 4; lane(q).points.length = 1; }],
    ['clip', (q: Wire) => { snapshot(q).startBeat = 4; lane(q).points[1].beat = 4; }],
  ] as const) {
    const candidate = changed(raw, configure);
    candidate.automationLanes[0].points.pop();
    const start = accept(candidate);
    const saved = structuredClone(start);
    expect(setProjectLengthBars(start, 1)).toMatchObject({
      ok: false, error: { code: 'content-beyond-end', blockers: expect.arrayContaining([
        expect.objectContaining({ kind: blocker }),
      ]) },
    });
    expect(start).toEqual(saved);
  }
});
