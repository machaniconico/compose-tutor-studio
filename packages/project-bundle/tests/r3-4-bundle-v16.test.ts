import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import * as bundleApi from '../src';
import { decodePortableProjectBundle, encodePortableProjectBundle, PortableProjectBundleError } from '../src';
import {
  AUDIO, INST, DRUM, ROOT_KEYS, fixture, meaningfulV15, midiCc, midiClip, note, route, track, type Wire,
} from '../../project-model/tests/acceptance/r3-3-fixtures';

type Project = Parameters<typeof encodePortableProjectBundle>[0];
type ErrorCode = ConstructorParameters<typeof PortableProjectBundleError>[0];
type Descriptor = { checksumSha256: string; byteLength: number };
const bytes = (text: string) => Buffer.from(text, 'utf8');
const sha = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const limit = 16_777_216;
const legacyBundle = readFileSync(new URL('../fixtures/main-v10-two-assets.ctsbundle', import.meta.url));
const shared = Uint8Array.of(4, 6, 1, 8);
const unused = Uint8Array.of(8, 5, 7);
const files = new Map([[sha(shared), shared], [sha(unused), unused]]);
const asProject = (value: unknown) => value as unknown as Project;
const defaults = () => ({
  midiTakeFolders: [], expressionMaps: [], liveLoopGrid: { scenes: [], cells: [], defaultLaunchQuantize: 'bar' },
});
const rootKeys = [
  ...ROOT_KEYS.slice(0, ROOT_KEYS.indexOf('tracks')),
  'midiTakeFolders', 'expressionMaps', 'liveLoopGrid',
  ...ROOT_KEYS.slice(ROOT_KEYS.indexOf('tracks')),
];
const object = (p: Wire) => Object.fromEntries(rootKeys.filter(key => Object.hasOwn(p, key)).map(key => [key, p[key]]));
const projectText = (p: Wire) => JSON.stringify(object(p));
const digestSet = (values: Map<string, Uint8Array>) => [...values.keys()].sort(compare).map(checksumSha256 => ({
  checksumSha256, byteLength: values.get(checksumSha256)!.length,
}));
const descriptors = digestSet(files);
const payload = Buffer.concat(descriptors.map(({ checksumSha256 }) => files.get(checksumSha256)!));
const readBlobs = (values: ReadonlyMap<string, Uint8Array> = files) =>
  vi.fn(async ({ checksumSha256 }: { checksumSha256: string }) => {
  const value = values.get(checksumSha256);
  if (!value) throw new Error(`unexpected read ${checksumSha256}`);
  return value;
});
const manifestText = (project: Uint8Array, assets: Descriptor[]) => JSON.stringify({
  format: 'ctsbundle', version: 1,
  project: { byteLength: project.length, checksumSha256: sha(project) }, assets,
});

function pack(text: string, assets: Descriptor[] = [], assetBytes: Uint8Array = new Uint8Array()): Buffer {
  const project = bytes(text);
  const manifest = bytes(manifestText(project, assets));
  const header = Buffer.alloc(32);
  header.write('CTSBNDL1', 0, 'ascii');
  header.writeUInt32LE(1, 8);
  header.writeUInt32LE(manifest.length, 12);
  header.writeUInt32LE(project.length, 16);
  header.writeUInt32LE(assets.length, 20);
  header.writeBigUInt64LE(BigInt(32 + manifest.length + project.length + assetBytes.length), 24);
  return Buffer.concat([header, manifest, project, assetBytes]);
}
function unpack(input: Uint8Array) {
  const bundle = Buffer.from(input);
  const manifestEnd = 32 + bundle.readUInt32LE(12);
  const projectEnd = manifestEnd + bundle.readUInt32LE(16);
  const manifest = bundle.subarray(32, manifestEnd);
  return {
    manifest,
    assets: (JSON.parse(manifest.toString('utf8')) as { assets: Descriptor[] }).assets,
    project: bundle.subarray(manifestEnd, projectEnd),
    payload: bundle.subarray(projectEnd),
  };
}
function mutate(p: Wire, edit: (q: Wire) => void): Wire {
  const q = structuredClone(p);
  edit(q);
  return q;
}
const rejected = async (data: Uint8Array, code: ErrorCode) => {
  await expect(decodePortableProjectBundle(data)).rejects.toMatchObject({ code });
};
const workNote = (p: Wire) => track(p, INST).clips[0].notes[0];
const savedNote = (p: Wire) => p.trackVersions[0].versions[0].clips[0].notes[0];

function poolAsset(id: string, originalName: string, data: Uint8Array) {
  return {
    id, availability: 'ready', checksumSha256: sha(data), originalName, mediaType: 'audio/wav',
    byteLength: data.length, sampleRate: 48_000, channelCount: 1, frameCount: 8,
  };
}
function v15Source(): Wire {
  const p = meaningfulV15(fixture('r3-2/base-v14.json'));
  p.audioAssets = [];
  p.audioTakeFolders = [];
  track(p, AUDIO).clips = [];
  p.trackVersions.filter((set: Wire) => set.trackId === AUDIO)
    .forEach((set: Wire) => set.versions.forEach((version: Wire) => { version.clips = []; }));
  p.modulationRoutes.push(route('bundle-cc-route', midiCc()));
  return p;
}
function complete(): Wire {
  const p = { ...v15Source(), schemaVersion: 16, ...defaults() } as Wire;
  p.audioAssets = [
    poolAsset('cell-z', '第二.wav', shared),
    poolAsset('unused-ready', 'spare.wav', unused),
    poolAsset('cell-a', 'first.wav', shared),
  ];
  const decorated = { expression: { pitchBendCents: -23, pressure: 0 }, articulationId: 'bundle-accent' };
  for (const n of [workNote(p), savedNote(p)]) Object.assign(n, structuredClone(decorated));
  p.midiTakeFolders = [
    {
      id: 'instrument-folder', trackId: INST, startBeat: 0, lengthBeats: 1,
      takes: [
        { id: 'instrument-take-z', name: 'Alternative', notes: [{ ...note('bundle-take-note'), ...decorated }], controlEvents: [] },
        { id: 'instrument-take-a', name: 'Silence', notes: [] },
      ],
      compSegments: [{ id: 'instrument-comp', takeId: 'instrument-take-a', offsetBeats: 0, lengthBeats: 1 }],
    },
    {
      id: 'drum-folder', trackId: DRUM, startBeat: 1, lengthBeats: 1,
      takes: [
        { id: 'drum-take-z', name: 'Drums', drumEvents: [{ id: 'bundle-hit', lane: 'perc', beat: 0.13, velocity: 78, probability: 0 }] },
        { id: 'drum-take-a', name: 'Silence', drumEvents: [] },
      ],
      compSegments: [{ id: 'drum-comp', takeId: 'drum-take-z', offsetBeats: 0, lengthBeats: 1 }],
    },
  ];
  p.expressionMaps = [{
    id: 'bundle-map', name: 'Acoustic', trackId: INST, articulations: [
      { id: 'bundle-accent', name: 'Accent', shortName: 'Acc', keyswitchPitch: 7, ccNumber: 1, ccValue: 0 },
    ],
  }];
  const base = (id: string, trackId: string, sceneId: string) => ({ id, trackId, sceneId, loop: true, lengthBeats: 1 });
  const window = (id: string) => ({
    audioAssetId: id, sourceStartFrame: 1, sourceFrameCount: 7, fadeInFrames: 4, fadeOutFrames: 3, gainDb: -6,
  });
  p.liveLoopGrid = {
    scenes: [
      { id: 'scene-z', name: 'First', launchQuantize: 'half-bar', color: '#aBc' },
      { id: 'scene-a', name: 'Second', launchQuantize: 'two-bars' },
    ],
    cells: [
      { ...base('cell-midi', INST, 'scene-z'), launchQuantize: 'none', notes: [{ ...note('bundle-cell-note'), ...decorated }] },
      { ...base('cell-drums', DRUM, 'scene-z'), drumEvents: [{ id: 'scene-hit', lane: 'clap', beat: 0, velocity: 127 }] },
      { ...base('cell-audio-z', AUDIO, 'scene-z'), ...window('cell-z') },
      { ...base('cell-audio-a', AUDIO, 'scene-a'), ...window('cell-a') },
    ],
    defaultLaunchQuantize: 'bar',
  };
  return p;
}
function sortedPool(p: Wire): Wire {
  return mutate(p, q => {
    q.audioAssets.sort((a: Wire, b: Wire) =>
      compare(a.checksumSha256 ?? '', b.checksumSha256 ?? '') || compare(a.availability, b.availability) || compare(a.id, b.id));
  });
}
function source(version: number): Wire {
  if (version === 16) return sortedPool(complete());
  if (version === 15) return v15Source();
  const p = version === 14
    ? fixture('r3-2/base-v14.json')
    : JSON.parse(unpack(legacyBundle).project.toString('utf8')) as Wire;
  p.schemaVersion = version;
  if (version >= 11) Object.assign(p, { swing: 0, hiHatChoke: false });
  if (version === 14) {
    p.vcaGroups = [{ id: 'bundle-vca', name: 'VCA', gain: 0.5, mute: false, memberTrackIds: [INST] }];
    p.sidechains = [{
      id: 'bundle-sidechain', targetTrackId: INST, sourceTrackId: DRUM, enabled: true,
      amount: 0.5, attackSeconds: 0.01, releaseSeconds: 0.2,
    }];
    p.trackFreezes = [{ trackId: DRUM, contentKeySha256: '0'.repeat(64) }];
    p.audioTakeFolders = [];
    track(p, AUDIO).clips = [];
    p.audioAssets = [];
  }
  const instrument = p.tracks.find((t: Wire) => t.instrument)?.instrument;
  instrument.params = { '2': 2, '10': 10, z: 1, a: 2, '01': 3 };
  return p;
}
function expectedMigration(p: Wire): Wire {
  return {
    swing: 0, hiHatChoke: false, vcaGroups: [], sidechains: [], trackFreezes: [],
    trackVersions: [], modulationRoutes: [], ...p, ...defaults(), schemaVersion: 16,
  };
}

it('bundle_v1_roundtrips_r3_4_fields_and_cell_only_assets', async () => {
  const p = complete();
  const canonical = sortedPool(p);
  const expectedProject = projectText(canonical);
  const read = readBlobs();
  const encoded = await encodePortableProjectBundle(asProject(p), { read });
  expect(Buffer.from(encoded.subarray(0, 8)).toString('ascii')).toBe('CTSBNDL1');
  expect(Buffer.from(encoded).readUInt32LE(8)).toBe(1);
  const actual = unpack(encoded);
  expect(actual.project).toEqual(bytes(expectedProject));
  expect(actual.manifest).toEqual(bytes(manifestText(bytes(expectedProject), descriptors)));
  expect(actual.payload).toEqual(payload);
  expect(read).toHaveBeenCalledTimes(2);
  const decoded = await decodePortableProjectBundle(encoded);
  expect(decoded.project).toStrictEqual(canonical);
  expect(decoded.project.audioAssets.map(asset => asset.id)).toEqual(canonical.audioAssets.map((asset: Wire) => asset.id));
  expect(decoded.project.audioAssets.map(asset => 'originalName' in asset ? asset.originalName : undefined))
    .toEqual(canonical.audioAssets.map((asset: Wire) => asset.originalName));
  expect(decoded.payloads.map(entry => entry.checksumSha256)).toEqual(descriptors.map(asset => asset.checksumSha256));
  expect(Buffer.from(await encodePortableProjectBundle(decoded.project, { read }))).toEqual(Buffer.from(encoded));
  const conflicting = mutate(p, q => { q.audioAssets[0].frameCount = 9; });
  await expect(encodePortableProjectBundle(asProject(conflicting), { read })).rejects.toMatchObject({ code: 'asset-metadata-conflict' });
  await rejected(pack(projectText(sortedPool(conflicting)), descriptors, payload), 'asset-metadata-conflict');
});

it('bundle_reads_exact_canonical_source_v10_through_v15', async () => {
  const original = unpack(legacyBundle);
  const legacy = await decodePortableProjectBundle(legacyBundle);
  expect(legacy.project).toStrictEqual(expectedMigration(JSON.parse(original.project.toString('utf8'))));
  expect(Buffer.concat(legacy.payloads.map(p => p.bytes))).toEqual(original.payload);
  for (let version = 10; version <= 15; version += 1) {
    const p = source(version);
    const text = projectText(p);
    const assets = version < 14 ? original.assets : [];
    const assetBytes = version < 14 ? original.payload : new Uint8Array();
    const data = pack(text, assets, assetBytes);
    expect(unpack(data).project).toEqual(bytes(text));
    const decoded = await decodePortableProjectBundle(data);
    expect(decoded.project, `migrated v${version}`).toStrictEqual(expectedMigration(p));
    expect(Buffer.concat(decoded.payloads.map(entry => entry.bytes))).toEqual(Buffer.from(assetBytes));
    if (version < 15) {
      expect(text).toContain('"2":2,"10":10,"z":1,"a":2,"01":3');
      const swapped = text.replace('"z":1,"a":2', '"a":2,"z":1');
      const accepted = await decodePortableProjectBundle(pack(swapped, assets, assetBytes));
      expect(accepted.project).toStrictEqual(decoded.project);
    }
    const blobs = new Map(decoded.payloads.map(entry => [entry.checksumSha256, entry.bytes]));
    const next = await encodePortableProjectBundle(decoded.project, { read: readBlobs(blobs) });
    expect(JSON.parse(unpack(next).project.toString('utf8'))).toStrictEqual(expectedMigration(p));
  }
  for (const edit of [
    (q: Wire) => { q.midiTakeFolders = complete().midiTakeFolders; },
    (q: Wire) => { q.expressionMaps = complete().expressionMaps; },
    (q: Wire) => { q.liveLoopGrid = { ...defaults().liveLoopGrid, defaultLaunchQuantize: 'beat' }; },
    (q: Wire) => { workNote(q).expression = { pressure: 0 }; },
    (q: Wire) => { savedNote(q).articulationId = 'bundle-accent'; },
  ]) await rejected(pack(projectText(mutate(source(15), edit))), 'invalid-project');
});

function exactLength(version: 15 | 16): Wire {
  const p = version === 15 ? v15Source() : expectedMigration(v15Source());
  const clips = track(p, INST).clips;
  let remaining = limit - bytes(projectText(p)).length;
  let i = 0;
  while (remaining > 0) {
    const clip = midiClip(`size-clip-${i}`);
    clips.push(clip);
    remaining -= 1 + bytes(JSON.stringify(clip)).length;
    for (let j = 0; j < 200 && remaining > 0; j += 1) {
      const entry = note(`size-note-${i}-${j}-界`);
      const overhead = (j ? 1 : 0) + bytes(JSON.stringify(entry)).length;
      const capacity = 4096 - entry.id.length;
      let pad = Math.min(capacity, remaining - overhead);
      // Leave enough room for the smallest next note if the current ID is full.
      if (remaining > overhead + capacity && remaining - overhead - capacity < 256) pad -= 256;
      expect(pad).toBeGreaterThanOrEqual(0);
      entry.id += 'x'.repeat(pad);
      clip.notes.push(entry);
      remaining -= overhead + pad;
    }
    i += 1;
  }
  expect(bytes(projectText(p)).length).toBe(limit);
  return p;
}

it('bundle_uses_source_project_byte_limit_before_v16_expansion', async () => {
  const old = exactLength(15);
  const text = projectText(old);
  const migrated = await decodePortableProjectBundle(pack(text));
  expect(migrated.project.schemaVersion).toBe(16);
  const read = readBlobs(new Map());
  await expect(encodePortableProjectBundle(migrated.project, { read })).rejects.toMatchObject({ code: 'too-large' });
  await rejected(pack(text.replace('"title":"', '"title":"x')), 'too-large');
  const p = exactLength(16);
  const data = pack(projectText(p));
  expect((await decodePortableProjectBundle(data)).project.schemaVersion).toBe(16);
  const encoded = await encodePortableProjectBundle(asProject(p), { read });
  expect(Buffer.from(encoded).equals(data)).toBe(true);
  expect(read).not.toHaveBeenCalled();
}, 60_000);

it('bundle_distinguishes_canonical_shape_and_version_errors', async () => {
  const original = unpack(legacyBundle);
  for (let version = 10; version <= 16; version += 1) {
    const p = source(version);
    const canonical = projectText(p);
    const assets = version < 14 ? original.assets : version === 16 ? descriptors : [];
    const data = version < 14 ? original.payload : version === 16 ? payload : new Uint8Array();
    expect((await decodePortableProjectBundle(pack(canonical, assets, data))).project.schemaVersion).toBe(16);
    const { id, ...rest } = object(p);
    const alternateNumbers = version === 16
      ? [canonical.replace('"keyswitchPitch":7', '"keyswitchPitch":7.0'), canonical.replace('"keyswitchPitch":7', '"keyswitchPitch":7e0')]
      : [canonical.replace('"volume":1', '"volume":1.0'), canonical.replace('"volume":1', '"volume":1e0')];
    for (const text of [
      JSON.stringify({ ...rest, id }), canonical.replace(':', ': '), '\ufeff' + canonical,
      canonical.replace('"id":"', '"\\u0069d":"'),
      ...alternateNumbers,
    ]) {
      expect(text).not.toBe(canonical);
      await rejected(pack(text, assets, data), 'non-canonical');
    }
  }
  for (const at of [workNote, savedNote]) {
    for (const [key, value] of [['expression', { pressure: 0 }], ['articulationId', 'bundle-accent']] as const) {
      await rejected(pack(projectText(mutate(source(15), p => { at(p)[key] = value; }))), 'invalid-project');
    }
  }
  for (const edit of [
    (p: Wire) => { delete p.expressionMaps; },
    (p: Wire) => { p.liveLoopGrid.cells[0].sceneId = 'ghost-scene'; },
  ]) await rejected(pack(projectText(mutate(source(16), edit)), descriptors, payload), 'invalid-project');
  await rejected(pack(projectText({ ...source(16), schemaVersion: 17 }), descriptors, payload), 'unsupported-version');
  await rejected(pack(JSON.stringify(fixture('main/project-v9.json'))), 'non-canonical');
});

it('bundle_requires_cell_only_asset_descriptors_and_valid_payloads', async () => {
  const p = source(16);
  const text = projectText(p);
  const missing = mutate(p, q => { q.audioAssets = q.audioAssets.filter((asset: Wire) => asset.id !== 'cell-z'); });
  await rejected(pack(projectText(missing), descriptors, payload), 'invalid-project');
  const unresolved = mutate(p, q => {
    const index = q.audioAssets.findIndex((asset: Wire) => asset.id === 'cell-z');
    q.audioAssets[index] = { id: 'cell-z', availability: 'unresolved', reason: 'missing-reference' };
    Object.assign(q.liveLoopGrid.cells[2], { sourceStartFrame: 0, sourceFrameCount: 0, fadeInFrames: 0, fadeOutFrames: 0 });
  });
  const read = readBlobs();
  await expect(encodePortableProjectBundle(asProject(unresolved), { read })).rejects.toMatchObject({ code: 'unresolved-asset' });
  expect(read).not.toHaveBeenCalled();
  await rejected(pack(projectText(sortedPool(unresolved)), descriptors, payload), 'unresolved-asset');
  const remaining = descriptors.filter(entry => entry.checksumSha256 !== sha(shared));
  await rejected(pack(text, remaining, unused), 'invalid-manifest');
  const extra = Uint8Array.of(4);
  const extraneous = new Map([...files, [sha(extra), extra]]);
  const extraDescriptors = digestSet(extraneous);
  await rejected(pack(text, extraDescriptors, Buffer.concat(extraDescriptors.map(entry => extraneous.get(entry.checksumSha256)!))), 'invalid-manifest');
  const corrupted = Buffer.from(payload);
  const offset = descriptors[0]?.checksumSha256 === sha(shared) ? 0 : unused.length;
  corrupted.writeUInt8(corrupted.readUInt8(offset) ^ 1, offset);
  await rejected(pack(text, descriptors, corrupted), 'checksum-mismatch');
});

type ImportDependencies = {
  store: (payload: { checksumSha256: string; bytes: Uint8Array }) => Promise<Descriptor>;
  adopt: (project: Project) => void;
  signal: AbortSignal;
};
type ImportBundle = (data: Uint8Array, options: ImportDependencies) => Promise<unknown>;

it('bundle_import_adopts_once_after_cell_asset_receipts_match', async () => {
  const p = mutate(source(16), q => { q.audioAssets = q.audioAssets.filter((a: Wire) => a.checksumSha256 === sha(shared)); });
  const descriptor = { checksumSha256: sha(shared), byteLength: shared.length };
  const bundle = pack(projectText(p), [descriptor], shared);
  expect((await decodePortableProjectBundle(bundle)).project).toStrictEqual(p);
  const importBundle = (bundleApi as unknown as Record<string, unknown>).importPortableProjectBundle;
  expect(importBundle).toEqual(expect.any(Function));
  const run = importBundle as ImportBundle;
  const history: Project[] = [];
  const adopt = vi.fn((project: Project) => { history.push(project); });
  const store = vi.fn(async (entry: { checksumSha256: string; bytes: Uint8Array }) => {
    expect(history).toHaveLength(0);
    expect(entry.checksumSha256).toBe(descriptor.checksumSha256);
    expect(Buffer.from(entry.bytes)).toEqual(Buffer.from(shared));
    return descriptor;
  });
  await run(bundle, { store, adopt, signal: new AbortController().signal });
  expect(store).toHaveBeenCalledTimes(1);
  expect(adopt).toHaveBeenCalledTimes(1);
  expect(history).toHaveLength(1);
  expect(history[0]?.id).not.toBe(p.id);
  expect({ ...history[0], id: p.id }).toStrictEqual(p);
  for (const mode of ['wrong-sha', 'wrong-size', 'store-failed', 'cancelled']) {
    const before = history.slice();
    const cancel = new AbortController();
    const storeFailure = vi.fn(async () => {
      if (mode === 'store-failed') throw new Error('store failed');
      if (mode === 'cancelled') cancel.abort();
      if (mode === 'wrong-sha') return { ...descriptor, checksumSha256: sha(unused) };
      if (mode === 'wrong-size') return { ...descriptor, byteLength: descriptor.byteLength + 1 };
      return descriptor;
    });
    adopt.mockClear();
    await expect(run(bundle, { store: storeFailure, adopt, signal: cancel.signal })).rejects.toBeDefined();
    expect(adopt).not.toHaveBeenCalled();
    expect(history).toEqual(before);
  }
  const corrupted = pack(projectText(p), [descriptor], Uint8Array.of(0, 6, 1, 8));
  store.mockClear();
  await expect(run(corrupted, { store, adopt, signal: new AbortController().signal })).rejects.toBeDefined();
  expect(store).not.toHaveBeenCalled();
  expect(adopt).not.toHaveBeenCalled();
});
