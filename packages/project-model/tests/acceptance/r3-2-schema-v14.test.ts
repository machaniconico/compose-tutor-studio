// R3-2: スキーマ v14 永続フォーマットとマイグレーションの独立受け入れテスト (AC-01〜AC-46)。
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CURRENT_SCHEMA_VERSION,
  INSERT_AUTOMATION_PARAMS,
  MAX_SIDECHAIN_ROUTES,
  MAX_TRACK_FREEZES,
  MAX_VCA_GROUPS,
  MIGRATIONS,
  ProjectMigrationError,
  addAutomationPoint,
  automationTargetKey,
  automationTargetTypesForTrack,
  collectReferencedAudioAssetIds,
  createDefaultProject,
  createEmptyProject,
  setTrackSampler, createTrackSampler,
  createVcaGroup,
  decodeProject,
  decodeProjectJson,
  deleteAudioClip,
  deleteAudioTake,
  deleteSection,
  encodeProjectJson,
  migrateProject,
  reconcileMixerReferences,
  removeAudioSend,
  removeTrack,
  validateProject,
  type Project,
} from '../../src';

// 壊れた入力を作るため、JSON は意図的に型を緩めて扱う。
type Json = any;

const FIXTURES = join(import.meta.dirname, '..', 'fixtures', 'r3-2');
const GOLDEN = join(import.meta.dirname, '..', 'golden');

const text = (...parts: string[]): string => readFileSync(join(FIXTURES, ...parts), 'utf8').trimEnd();
const json = (...parts: string[]): Json => JSON.parse(text(...parts));
const base = (): Json => json('base-v14.json');
const currentBaseText = () => text('base-v14.json').replace('"schemaVersion":14', '"schemaVersion":16')
  .replace('"trackFreezes":[]', '"trackFreezes":[],"trackVersions":[],"modulationRoutes":[],"midiTakeFolders":[],"expressionMaps":[],"liveLoopGrid":{"scenes":[],"cells":[],"defaultLaunchQuantize":"bar"}');
const baseV13 = (): Json => json('base-v13.json');

const manifest: { cases: { file: string; expect: 'accept' | 'reject'; tsPath?: string }[] } =
  json('manifest.json');

function corpus(...names: string[]): void {
  for (const name of names) {
    const file = `cases/${name}.json`;
    const entry = manifest.cases.find((candidate) => candidate.file === file);
    expect(entry, file).toBeDefined();
    const result = decodeProjectJson(text(file));
    expect(result.ok, file).toBe(entry!.expect === 'accept');
    if (!result.ok && entry!.tsPath !== undefined) {
      expect(result.error.issues.map((issue) => issue.path), file).toContain(entry!.tsPath);
    }
  }
}

function accept(value: Json): Project {
  const result = decodeProject(value);
  expect(result.ok ? [] : result.error.issues).toEqual([]);
  if (!result.ok) throw new Error('rejected');
  return result.project;
}

function rejectPaths(value: Json): string[] {
  const result = decodeProject(value);
  expect(result.ok).toBe(false);
  return result.ok ? [] : result.error.issues.map((issue) => issue.path);
}

function reject(value: Json, path?: string): void {
  const paths = rejectPaths(value);
  if (path !== undefined) expect(paths).toContain(path);
}

function withChange(change: (project: Json) => void, source: Json = base()): Json {
  change(source);
  return source;
}

function encoded(project: Project): string {
  const result = encodeProjectJson(project);
  expect(result.ok ? [] : result.error.issues).toEqual([]);
  if (!result.ok) throw new Error('not encodable');
  return result.json;
}

const m1 = (v13: Json): Json => ({
  ...v13,
  schemaVersion: 16,
  vcaGroups: [],
  sidechains: [],
  trackFreezes: [], trackVersions: [], modulationRoutes: [], midiTakeFolders: [], expressionMaps: [], liveLoopGrid: { scenes: [], cells: [], defaultLaunchQuantize: 'bar' },
});

const track = (project: Json, id: string): Json => project.tracks.find((t: Json) => t.id === id);

const readyAsset = (id: string, hex: string): Json => ({
  id,
  availability: 'ready',
  checksumSha256: hex.repeat(64),
  originalName: `${id}.wav`,
  mediaType: 'audio/wav',
  byteLength: 96044,
  sampleRate: 48000,
  channelCount: 1,
  frameCount: 48000,
});

const sampler = (assetId: string, overrides: Json = {}): Json => ({
  audioAssetId: assetId,
  rootNote: 60,
  gain: 0.9,
  trimStartFrame: 0,
  trimEndFrame: 48000,
  loop: { enabled: false, startFrame: 0, endFrame: 48000 },
  envelope: { attack: 0.01, decay: 0.12, sustain: 0.75, release: 0.16 },
  ...overrides,
});

const route = (id: string, target: string, source: string, overrides: Json = {}): Json => ({
  id,
  targetTrackId: target,
  sourceTrackId: source,
  enabled: true,
  amount: 0.5,
  attackSeconds: 0.01,
  releaseSeconds: 0.2,
  ...overrides,
});

const vca = (id: string, members: string[], overrides: Json = {}): Json => ({
  id,
  name: id,
  gain: 1,
  mute: false,
  memberTrackIds: members,
  ...overrides,
});

const lane = (id: string, target: Json, values: number[] = []): Json => ({
  id,
  bypassed: false,
  target,
  points: values.map((value, index) => ({
    id: `${id}-p${index}`,
    beat: index,
    value,
    interpolation: 'linear',
  })),
});

const sendTarget = { type: 'track-send-level', trackId: 'track-inst-a', sendId: 'send-1' };
const insertTarget = (trackId: string, effectId: string, param: string): Json =>
  ({ type: 'track-insert-param', trackId, effectId, param });
const masterPan = { type: 'master-pan', trackId: 'track-master' };
const tempo = { type: 'tempo', trackId: 'track-master' };

const addLanes = (...lanes: Json[]): Json => withChange((p) => p.automationLanes.push(...lanes));

const withSecondMaster = (project: Json): Json => {
  project.tracks.push({
    id: 'track-master-2',
    name: 'Master 2',
    type: 'master',
    role: 'general',
    clips: [],
    volume: 1,
    pan: 0,
    mute: false,
    solo: false,
    effects: [{ id: 'fx-9', type: 'eq', enabled: true, params: { lowGain: 0.5, midGain: 0.5, highGain: 0.5 } }],
  });
  return project;
};

function loaded(): Json {
  return withChange((p) => {
    p.vcaGroups = [vca('vca-a', ['track-inst-a']), vca('vca-bus', ['track-bus', 'track-drum'])];
    p.sidechains = [
      route('sc-1', 'track-inst-a', 'track-drum'),
      route('sc-2', 'track-bus', 'track-inst-a'),
    ];
    p.trackFreezes = [{ trackId: 'track-inst-a', contentKeySha256: '0'.repeat(64) }];
    p.audioAssets.push(readyAsset('asset-2', 'b'));
    track(p, 'track-inst-a').sampler = sampler('asset-2');
    p.automationLanes.push(
      lane('l-send', sendTarget, [1]),
      lane('l-fx1', insertTarget('track-inst-a', 'fx-1', 'cutoff'), [0.5]),
      lane('l-fx2', insertTarget('track-bus', 'fx-2', 'ratio'), [0.5]),
      lane('l-mpan', masterPan, [0]),
      lane('l-tempo', tempo),
    );
  });
}

const laneIds = (project: Project): string[] => project.automationLanes.map((l) => l.id);

describe('R3-2 schema v14: version and migration', () => {
  it('R3-2-AC-01 new projects are v15 with empty mixer arrays and no sampler', () => {
    expect(CURRENT_SCHEMA_VERSION).toBe(16);
    for (const project of [createEmptyProject(), createDefaultProject()] as Json[]) {
      expect(project.schemaVersion).toBe(16);
      expect(project.vcaGroups).toEqual([]);
      expect(project.sidechains).toEqual([]);
      expect(project.trackFreezes).toEqual([]);
      expect(project.tracks.every((t: Json) => !('sampler' in t))).toBe(true);
      expect(validateProject(project).errors).toEqual([]);
    }
  });

  it('R3-2-AC-02 canonical top-level key order places the new arrays after audioRouting', () => {
    expect(Object.keys(JSON.parse(encoded(accept(base()))))).toEqual([
      'id', 'schemaVersion', 'swing', 'hiHatChoke', 'title', 'bpm', 'timeSignature', 'key', 'scale',
      'lengthBars', 'lengthBeats', 'tempoMap', 'timeSignatureMap', 'audioAssets', 'audioTakeFolders',
      'automationLanes', 'automationReadState', 'audioRouting', 'vcaGroups', 'sidechains',
      'trackFreezes', 'trackVersions', 'modulationRoutes', 'midiTakeFolders', 'expressionMaps', 'liveLoopGrid', 'tracks', 'chordTrack', 'sections', 'createdAt', 'updatedAt',
    ]);
  });

  it('R3-2-AC-03 factories return the documented defaults and stay valid', () => {
    expect([MAX_VCA_GROUPS, MAX_SIDECHAIN_ROUTES, MAX_TRACK_FREEZES]).toEqual([32, 128, 128]);
    const group = createVcaGroup('Drums');
    expect(group).toEqual({ id: expect.any(String), name: 'Drums', gain: 1, mute: false, memberTrackIds: [] });
    const asset = readyAsset('asset-2', 'b');
    const created = createTrackSampler(asset);
    expect(created).toEqual(sampler('asset-2'));
    accept(withChange((p) => {
      p.vcaGroups = [group];
      p.audioAssets.push(asset);
      track(p, 'track-inst-a').sampler = created;
    }));
  });

  it('R3-2-AC-04 v13 migrates to the exact v15 base without touching the input', () => {
    const input = baseV13();
    const snapshot = structuredClone(input);
    const migrated = migrateProject(input);
    expect(migrated).toEqual(m1(base()));
    expect(migrated).not.toBe(input);
    expect(input).toEqual(snapshot);
  });

  it('R3-2-AC-05 migration is idempotent and encode/decode is byte stable', () => {
    const once = migrateProject(baseV13());
    expect(migrateProject(once)).toEqual(once);
    let current = text('base-v14.json');
    for (let round = 0; round < 2; round += 1) {
      const result = decodeProjectJson(current);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      current = encoded(result.project);
      expect(current).toBe(currentBaseText());
    }
  });

  it('R3-2-AC-06 current golden outputs are exactly M-1 of the frozen v13 goldens', () => {
    const frozen: Record<string, string> = {
      'default-factory': '1b64b4feff7323f4e108c25ffc24071ae2f04d06aef268b211cff71991b042a9',
      'default-empty': 'fabb105d5942770a75547a75b660090ace11edef955dc1c07c80bf51735e4675',
      'template-8bar-pop': '764ea7478d6a05609694ca33d0cc0c3970f43b8806f94d19d694d2c1f243e8c1',
      'template-16bar-pop': '7660f2e7ca7fedc43cad6cd61333488a7db4c42ae6bc4f029ece882f852293ea',
      'template-bgm-loop': '56731f8e1530ec18a8e4fc3a7c87a85f80cec7b2fd2365abb4c53c63c6e0988e',
      'template-game-loop': 'a8525954e0ded3ff837a2ff51d7cf969322c676bb73dab68c3ee0043da69894d',
      'template-jingle-15s': 'c12435d6a70d840d8702d543332cb3104559e0771c92c71943c00b1aa90d50ad',
      'template-jingle-30s': 'dd3ec1c37479a3640a176faa67093baed26a716cd8b7750416beca0253299043',
      'template-lofi-chill': '4dd84a69d4c945649525b39e278c95f5684fe2db8fd9325bf9acbc3df5d9bbfb',
      'fixture-v10-automation-routing': '5d3345a8a1a6e681c6dab88f798ca9d0d6e83a4712de396674327524757242af',
      'fixture-v10-drum-loop-alias': 'c403c7e58776231899c1297235228353bf51a56642a7077d42017cd9f03d1555',
      'fixture-v10-tempo-meter-map': '610560e144b45c7a16adfd8fc1f7ae52b544c32ce4ade68e8f64e07bc0e0ef7f',
      'migrated-v1-legacy': 'a16ffc0ed9ade6af0a6aee9904499babce93a2206ada853418cc47488cd4763d',
      'migrated-v2-legacy': 'a7bb63f8eb077fea3aeb93f550c2db0769d125fe12f2cfaa88730742ed5cb267',
    };
    for (const [name, hash] of Object.entries(frozen)) {
      const before = text('golden-v13', `${name}.json`);
      expect(createHash('sha256').update(before).digest('hex'), name).toBe(hash);
      const after = JSON.parse(readFileSync(join(GOLDEN, 'expected', `${name}.json`), 'utf8'));
      expect(after, name).toEqual(m1(JSON.parse(before)));
    }
  });

  it('R3-2-AC-07 legacy v1, v2 and v10 projects load as v15', () => {
    for (const version of [1, 2, 10]) {
      const result = decodeProject(json('migration', `v${version}.json`));
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(result.migrated).toBe(true);
      expect(result.project).toEqual(m1(json('migration', `expected-v14-from-v${version}.json`)));
    }
    for (const name of [
      'v1-legacy', 'v2-legacy', 'v10-automation-routing', 'v10-drum-loop-alias', 'v10-tempo-meter-map',
    ]) {
      const result = decodeProject(JSON.parse(readFileSync(join(GOLDEN, 'fixtures', `${name}.json`), 'utf8')));
      expect(result.ok, name).toBe(true);
      if (!result.ok) continue;
      expect(result.migrated, name).toBe(true);
      expect(result.project, name).toMatchObject({
        schemaVersion: 16, vcaGroups: [], sidechains: [], trackFreezes: [],
      });
    }
  });

  it('R3-2-AC-08 older versions carrying a v14 top-level key are refused', () => {
    let v3: Json = json('migration', 'v1.json');
    for (const from of [1, 2]) v3 = MIGRATIONS.find((m) => m.from === from)!.migrate(v3);
    const sources = [v3, json('migration', 'v10.json'), json('migration', 'v12.json'), baseV13()];
    for (const source of sources) {
      for (const key of ['vcaGroups', 'sidechains', 'trackFreezes']) {
        const input = { ...structuredClone(source), [key]: [] };
        let thrown: unknown;
        try {
          migrateProject(input);
        } catch (error) {
          thrown = error;
        }
        expect(thrown).toBeInstanceOf(ProjectMigrationError);
        expect((thrown as ProjectMigrationError).code).toBe('migration-failed');
        reject(input, key);
      }
    }
  });

  it('R3-2-AC-09 v13 carrying a v14 sampler, target type or sendId is refused', () => {
    const cases: [string, (p: Json) => void][] = [
      ['tracks[0].sampler', (p) => { p.tracks[0].sampler = sampler('asset-1'); }],
      ...[sendTarget, insertTarget('track-inst-a', 'fx-1', 'cutoff'), masterPan, tempo].map(
        (target): [string, (p: Json) => void] => [
          'automationLanes[0].target.type',
          (p) => { p.automationLanes[0] = lane('lane-new', target); },
        ],
      ),
      ['automationLanes[0].target.sendId', (p) => { p.automationLanes[0].target.sendId = 'send-1'; }],
    ];
    for (const [path, change] of cases) {
      const input = withChange(change, baseV13());
      expect(() => migrateProject(input)).toThrow(ProjectMigrationError);
      reject(input, path);
    }
  });

  it('R3-2-AC-10 future and malformed schema versions are told apart', () => {
    for (const version of [17, 99]) {
      const input = { ...base(), schemaVersion: version };
      expect(() => migrateProject(input)).toThrow(ProjectMigrationError);
      const result = decodeProject(input);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe('future-schema-version');
    }
    for (const version of [14.5, '14', 0]) {
      const result = decodeProject({ ...base(), schemaVersion: version });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe('invalid-schema-version');
    }
  });

  it('R3-2-AC-11 v14 requires all three arrays', () => {
    for (const key of ['vcaGroups', 'sidechains', 'trackFreezes']) {
      reject(withChange((p) => { delete p[key]; }), key);
      reject(withChange((p) => { p[key] = null; }), key);
      reject(withChange((p) => { p[key] = {}; }), key);
    }
  });
});

describe('R3-2 VCA groups', () => {
  it('R3-2-AC-12 accepts several groups, an empty group and the gain bounds', () => {
    corpus('ok-vca-groups');
    const project = accept(withChange((p) => {
      p.vcaGroups = [
        vca('v1', ['track-inst-a', 'track-drum'], { gain: 0 }),
        vca('v2', ['track-bus'], { gain: 2, mute: true }),
        vca('v3', []),
      ];
    }));
    expect(Object.keys(JSON.parse(encoded(project)).vcaGroups[0])).toEqual(
      ['id', 'name', 'gain', 'mute', 'memberTrackIds'],
    );
  });

  it('R3-2-AC-13 rejects duplicate ids, bad scalar fields and unknown keys', () => {
    corpus('ng-vca-id-dup-track', 'ng-vca-gain-high', 'ng-vca-mute-number', 'ng-vca-unknown-key');
    const groups = (...list: Json[]): Json => withChange((p) => { p.vcaGroups = list; });
    reject(groups(vca('v', []), vca('v', [])), 'vcaGroups[1].id');
    reject(groups(vca('v', [], { gain: -0.01 })), 'vcaGroups[0].gain');
    reject(groups(vca('v', [], { gain: 2.01 })), 'vcaGroups[0].gain');
    reject(groups(vca('v', [], { mute: 1 })), 'vcaGroups[0].mute');
    accept(groups(vca('v', [], { name: 'x'.repeat(4096) })));
    reject(groups(vca('v', [], { name: 'x'.repeat(4097) })), 'vcaGroups[0].name');
    reject(groups(vca('v', [], { parentGroupId: 'p' })));
    reject(groups(vca('v', [], { solo: false })));
  });

  it('R3-2-AC-14 rejects invalid membership at the member index', () => {
    corpus('ng-vca-member-missing', 'ng-vca-member-master', 'ng-vca-member-dup', 'ng-vca-member-two-groups');
    const groups = (...list: Json[]): Json => withChange((p) => { p.vcaGroups = list; });
    reject(groups(vca('v', ['nope'])), 'vcaGroups[0].memberTrackIds[0]');
    reject(groups(vca('v', ['track-master'])), 'vcaGroups[0].memberTrackIds[0]');
    reject(groups(vca('v', ['track-drum', 'track-drum'])), 'vcaGroups[0].memberTrackIds[1]');
    reject(groups(vca('a', ['track-drum']), vca('b', ['track-drum'])), 'vcaGroups[1].memberTrackIds[0]');
    reject(groups(vca('a', []), vca('b', ['a'])), 'vcaGroups[1].memberTrackIds[0]');
  });

  it('R3-2-AC-15 allows 32 groups and rejects 33', () => {
    corpus('ok-vca-32', 'ng-vca-33');
  });

  it('R3-2-AC-16 validateProject rejects non-finite VCA gain', () => {
    for (const gain of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const project = withChange((p) => { p.vcaGroups = [vca('v', [], { gain })]; });
      expect(validateProject(project).errors.map((e) => e.path)).toContain('vcaGroups[0].gain');
    }
  });
});

describe('R3-2 sidechains and freezes', () => {
  const routes = (...list: Json[]): Json => withChange((p) => { p.sidechains = list; });

  it('R3-2-AC-17 accepts drum to bus routes at the bounds, including disabled ones', () => {
    corpus('ok-sidechain-bounds');
    accept(routes(route('s', 'track-bus', 'track-drum', {
      amount: 0, attackSeconds: 0.002, releaseSeconds: 0.03, enabled: false,
    })));
    const project = accept(routes(route('s', 'track-bus', 'track-drum', {
      amount: 1, attackSeconds: 0.05, releaseSeconds: 0.6,
    })));
    expect(Object.keys(JSON.parse(encoded(project)).sidechains[0])).toEqual(
      ['id', 'targetTrackId', 'sourceTrackId', 'enabled', 'amount', 'attackSeconds', 'releaseSeconds'],
    );
  });

  it('R3-2-AC-18 rejects invalid endpoints and duplicates', () => {
    corpus(
      'ng-sc-self', 'ng-sc-source-bus', 'ng-sc-target-master', 'ng-sc-source-missing',
      'ng-sc-target-dup', 'ng-sc-id-dup',
    );
    reject(routes(route('s', 'track-inst-a', 'track-inst-a')), 'sidechains[0].sourceTrackId');
    reject(routes(route('s', 'track-inst-a', 'track-bus')), 'sidechains[0].sourceTrackId');
    reject(routes(route('s', 'track-inst-a', 'track-master')), 'sidechains[0].sourceTrackId');
    reject(routes(route('s', 'track-master', 'track-drum')), 'sidechains[0].targetTrackId');
    reject(routes(route('s', 'nope', 'track-drum')), 'sidechains[0].targetTrackId');
    reject(
      routes(route('a', 'track-bus', 'track-drum'), route('b', 'track-bus', 'track-inst-a')),
      'sidechains[1].targetTrackId',
    );
    reject(
      routes(route('a', 'track-bus', 'track-drum'), route('a', 'track-inst-a', 'track-drum')),
      'sidechains[1].id',
    );
  });

  it('R3-2-AC-19 rejects cycles, including cycles through disabled routes', () => {
    corpus('ng-sc-cycle2', 'ng-sc-cycle3-disabled');
    const inputs = [
      routes(route('a', 'track-inst-a', 'track-inst-b'), route('b', 'track-inst-b', 'track-inst-a')),
      routes(
        route('a', 'track-inst-a', 'track-inst-b'),
        route('b', 'track-inst-b', 'track-drum', { enabled: false }),
        route('c', 'track-drum', 'track-inst-a'),
      ),
    ];
    for (const input of inputs) {
      expect(rejectPaths(input).some((path) => /^sidechains\[\d+\]\.sourceTrackId$/.test(path))).toBe(true);
    }
  });

  it('R3-2-AC-20 accepts an acyclic chain', () => {
    corpus('ok-sidechain-chain-freeze');
    accept(routes(route('a', 'track-inst-a', 'track-inst-b'), route('b', 'track-inst-b', 'track-drum')));
  });

  it('R3-2-AC-21 rejects out-of-range envelope values and unknown keys', () => {
    corpus('ng-sc-amount-high', 'ng-sc-attack-low', 'ng-sc-release-high', 'ng-sc-unknown-key');
    const bad: [string, number][] = [
      ['amount', -0.001], ['amount', 1.001], ['attackSeconds', 0.0019], ['attackSeconds', 0.0501],
      ['releaseSeconds', 0.0299], ['releaseSeconds', 0.6001],
    ];
    for (const [field, value] of bad) {
      reject(routes(route('s', 'track-bus', 'track-drum', { [field]: value })), `sidechains[0].${field}`);
    }
    reject(routes(route('s', 'track-bus', 'track-drum', { ratio: 2 })));
  });

  const freezes = (...list: Json[]): Json => withChange((p) => { p.trackFreezes = list; });
  const freeze = (trackId: string, hash = '0123456789abcdef'.repeat(4)): Json =>
    ({ trackId, contentKeySha256: hash });

  it('R3-2-AC-22 accepts instrument and drum freezes with only two keys', () => {
    const project = accept(freezes(freeze('track-inst-a'), freeze('track-drum')));
    for (const record of JSON.parse(encoded(project)).trackFreezes) {
      expect(Object.keys(record)).toEqual(['trackId', 'contentKeySha256']);
    }
  });

  it('R3-2-AC-23 rejects freezes on unsupported, missing or repeated tracks', () => {
    corpus('ng-fz-audio', 'ng-fz-missing', 'ng-fz-dup');
    for (const id of ['track-audio', 'track-bus', 'track-master', 'nope']) {
      reject(freezes(freeze(id)), 'trackFreezes[0].trackId');
    }
    reject(freezes(freeze('track-drum'), freeze('track-drum')), 'trackFreezes[1].trackId');
  });

  it('R3-2-AC-24 rejects malformed content keys and audio payload fields', () => {
    corpus('ng-fz-hash-upper', 'ng-fz-hash-short', 'ng-fz-unknown-key');
    for (const hash of ['A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64), `${'a'.repeat(64)}\n`]) {
      reject(freezes(freeze('track-drum', hash)), 'trackFreezes[0].contentKeySha256');
    }
    for (const key of ['pcmLeft', 'sampleRate', 'cacheKey']) {
      reject(freezes({ ...freeze('track-drum'), [key]: 1 }));
    }
  });

  it('R3-2-AC-25 accepts a stale but well-formed content key', () => {
    const project = accept(freezes(freeze('track-inst-a', '0'.repeat(64))));
    expect((project as Json).trackFreezes[0].contentKeySha256).toBe('0'.repeat(64));
  });
});

describe('R3-2 track sampler', () => {
  const samplerOn = (trackId: string, value: Json): Json => withChange((p) => {
    p.audioAssets.push(readyAsset('asset-2', 'b'));
    track(p, trackId).sampler = value;
  });

  it('R3-2-AC-26 accepts sampler bounds and encodes sampler before effects', () => {
    corpus('ok-sampler');
    for (const value of [
      sampler('asset-2', { rootNote: 0, gain: 0 }),
      sampler('asset-2', { rootNote: 127, gain: 2, loop: { enabled: true, startFrame: 100, endFrame: 200 } }),
    ]) {
      const project = accept(samplerOn('track-inst-a', value));
      const stored = JSON.parse(encoded(project)).tracks[0];
      expect(stored.sampler).toEqual(value);
      const keys = Object.keys(stored);
      expect(keys.indexOf('sampler')).toBe(keys.indexOf('effects') - 1);
      expect(Object.keys(stored.sampler)).toEqual(
        ['audioAssetId', 'rootNote', 'gain', 'trimStartFrame', 'trimEndFrame', 'loop', 'envelope'],
      );
    }
  });

  it('R3-2-AC-27 rejects a sampler on non-instrument tracks', () => {
    corpus('ng-smp-on-drum');
    for (const [index, id] of [
      [2, 'track-drum'], [3, 'track-audio'], [4, 'track-bus'], [5, 'track-master'],
    ] as const) {
      reject(samplerOn(id, sampler('asset-2')), `tracks[${index}].sampler`);
    }
  });

  it('R3-2-AC-28 rejects a missing or unresolved sampler asset', () => {
    corpus('ng-smp-asset-missing', 'ng-smp-asset-unresolved');
    reject(samplerOn('track-inst-a', sampler('nope')), 'tracks[0].sampler.audioAssetId');
    reject(withChange((p) => {
      p.audioAssets.push({ id: 'asset-u', availability: 'unresolved', reason: 'missing-reference' });
      p.tracks[0].sampler = sampler('asset-u');
    }), 'tracks[0].sampler.audioAssetId');
  });

  it('R3-2-AC-29 rejects out-of-range, inconsistent, missing and unknown sampler fields', () => {
    corpus(
      'ng-smp-rootnote-128', 'ng-smp-gain-high', 'ng-smp-trim-over', 'ng-smp-trim-empty',
      'ng-smp-loop-outside', 'ng-smp-loop-empty', 'ng-smp-sustain-high', 'ng-smp-unknown-key',
    );
    const envelope = { attack: 0, decay: 0, sustain: 0, release: 0 };
    const bad: Json[] = [
      { rootNote: -1 }, { rootNote: 128 }, { rootNote: 60.5 }, { gain: 2.01 }, { gain: -0.01 },
      { trimEndFrame: 48001, loop: { enabled: false, startFrame: 0, endFrame: 48000 } },
      { trimStartFrame: 100, trimEndFrame: 100, loop: { enabled: false, startFrame: 100, endFrame: 100 } },
      { trimStartFrame: 100 },
      { loop: { enabled: false, startFrame: 0, endFrame: 48001 } },
      { loop: { enabled: true, startFrame: 50, endFrame: 50 } },
      { envelope: { ...envelope, attack: -0.1 } },
      { envelope: { ...envelope, release: 10.1 } },
      { envelope: { ...envelope, decay: 10.1 } },
      { envelope: { ...envelope, sustain: 1.1 } },
      { reverse: true },
    ];
    for (const overrides of bad) {
      reject(samplerOn('track-inst-a', sampler('asset-2', overrides)));
    }
    for (const key of ['audioAssetId', 'rootNote', 'gain', 'trimStartFrame', 'trimEndFrame', 'loop', 'envelope']) {
      const value = sampler('asset-2');
      delete value[key];
      reject(samplerOn('track-inst-a', value));
    }
  });

  it('R3-2-AC-30 lets two instruments share one asset', () => {
    accept(withChange((p) => {
      p.tracks[0].sampler = sampler('asset-1');
      p.tracks[1].sampler = sampler('asset-1');
    }));
  });

  it('R3-2-AC-31 keeps a sampler asset when clips, takes, tracks or sections are deleted', () => {
    const start = accept(withChange((p) => { p.tracks[1].sampler = sampler('asset-1'); }));
    expect([...collectReferencedAudioAssetIds(start)]).toEqual(['asset-1']);
    const assetIds = (project: Project): string[] => project.audioAssets.map((a) => a.id);

    const removed = removeTrack(start, 'track-audio');
    expect(removed.ok).toBe(true);
    if (removed.ok) expect(assetIds(removed.project)).toContain('asset-1');

    const clipDeleted = deleteAudioClip(start, 'clip-audio');
    expect(clipDeleted.ok).toBe(true);
    if (clipDeleted.ok) expect(assetIds(clipDeleted.project)).toContain('asset-1');

    const takeProject = accept(withChange((p) => {
      p.tracks[1].sampler = sampler('asset-1');
      p.audioAssets.push(readyAsset('asset-3', 'c'), readyAsset('asset-4', 'd'));
      track(p, 'track-audio').clips = [];
      const take = (id: string, assetId: string): Json => ({
        id, audioAssetId: assetId, offsetBeats: 0, lengthBeats: 2, sourceStartFrame: 0,
        sourceFrameCount: 48000, fadeInFrames: 0, fadeOutFrames: 0, gainDb: 0,
      });
      p.audioTakeFolders = [{
        id: 'folder-1', trackId: 'track-audio', startBeat: 0, lengthBeats: 2, crossfadeMs: 5,
        takes: [take('take-1', 'asset-3'), take('take-2', 'asset-4'), take('take-3', 'asset-1')],
        compSegments: [{ id: 'segment-1', takeId: 'take-1', offsetBeats: 0, lengthBeats: 2 }],
      }];
    }));
    const takeDeleted = deleteAudioTake(takeProject, 'folder-1', 'take-3');
    expect(takeDeleted.ok).toBe(true);
    if (takeDeleted.ok) expect(assetIds(takeDeleted.project)).toContain('asset-1');

    const sectionProject = accept(withChange((p) => {
      p.tracks[1].sampler = sampler('asset-1');
      p.tracks[0].clips = [];
      p.automationLanes = [];
      p.sections = [{ id: 'section-1', name: 'A', type: 'verse', startBar: 0, lengthBars: 1 }];
    }));
    const sectionDeleted = deleteSection(sectionProject, 'section-1');
    expect(sectionDeleted.ok).toBe(true);
    expect(assetIds(sectionDeleted.project)).toContain('asset-1');
  });

  it('R3-2-AC-32 drops an asset when its only sampler owner track is removed', () => {
    const project = accept(samplerOn('track-inst-a', sampler('asset-2')));
    expect(collectReferencedAudioAssetIds(project)).toEqual(new Set(['asset-1', 'asset-2']));
    const result = removeTrack(project, 'track-inst-a');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.project.audioAssets.map((a) => a.id)).toEqual(['asset-1']);
  });
});

describe('R3-2 automation targets', () => {
  it('R3-2-AC-33 leaves v13 automation targets byte identical', () => {
    const project = accept(baseV13());
    const lanes = JSON.parse(encoded(project)).automationLanes;
    expect(JSON.stringify(lanes)).toBe(JSON.stringify(baseV13().automationLanes));
    expect(Object.keys(lanes[0].target)).toEqual(['type', 'trackId']);
    expect(encoded(project)).toBe(currentBaseText());
  });

  it('R3-2-AC-34 keeps the v13 target type lists', () => {
    const project = accept(withSecondMaster(base()));
    const types = (id: string): unknown => automationTargetTypesForTrack(project, id);
    expect(types('track-inst-a')).toEqual(['track-volume', 'track-pan', 'track-filter-cutoff']);
    for (const id of ['track-drum', 'track-audio', 'track-bus']) {
      expect(types(id)).toEqual(['track-volume', 'track-pan']);
    }
    expect(types('track-master')).toEqual(['track-volume']);
    expect(types('track-master-2')).toEqual([]);
  });

  it('R3-2-AC-35 accepts send level 0 and 2', () => {
    const project = accept(addLanes(lane('l', sendTarget, [0, 2])));
    expect(Object.keys(JSON.parse(encoded(project)).automationLanes[2].target)).toEqual(
      ['type', 'trackId', 'sendId'],
    );
  });

  it('R3-2-AC-36 rejects invalid send level lanes', () => {
    corpus('ng-send-missing', 'ng-send-track-mismatch', 'ng-send-range', 'ng-send-dup-lane', 'ng-send-extra-key');
    reject(addLanes(lane('l', { ...sendTarget, sendId: 'nope' })), 'automationLanes[2].target.sendId');
    reject(addLanes(lane('l', { ...sendTarget, trackId: 'track-inst-b' })), 'automationLanes[2].target.trackId');
    reject(addLanes(lane('l', sendTarget, [2.01])));
    reject(addLanes(lane('l', sendTarget, [-0.01])));
    reject(addLanes(lane('l', sendTarget), lane('m', sendTarget)), 'automationLanes[3].target');
    reject(addLanes(lane('l', { type: 'track-send-level', trackId: 'track-inst-a' })));
    reject(addLanes(lane('l', { ...sendTarget, effectId: 'fx-1' })));
  });

  it('R3-2-AC-37 accepts all fourteen insert parameters', () => {
    corpus('ok-auto-insert-all');
    expect(INSERT_AUTOMATION_PARAMS).toEqual({
      filter: ['cutoff', 'resonance'],
      delay: ['delayTime', 'feedback', 'mix'],
      reverb: ['wet', 'decay'],
      eq: ['lowGain', 'midGain', 'highGain'],
      compressor: ['threshold', 'ratio', 'attack', 'release'],
    });
    const all = json('cases', 'ok-auto-insert-all.json');
    const effects = new Map<string, string>(
      all.tracks.flatMap((t: Json) => t.effects.map((e: Json) => [e.id, e.type])),
    );
    const pairs = new Set(
      all.automationLanes.map((l: Json) => `${effects.get(l.target.effectId)}.${l.target.param}`),
    );
    expect(pairs.size).toBe(14);
    const project = accept(addLanes(
      lane('l', insertTarget('track-inst-a', 'fx-1', 'cutoff'), [0, 1]),
      lane('m', insertTarget('track-inst-a', 'fx-1', 'resonance'), [0, 1]),
      lane('n', insertTarget('track-master', 'fx-3', 'lowGain'), [0, 1]),
    ));
    expect(Object.keys(JSON.parse(encoded(project)).automationLanes[2].target)).toEqual(
      ['type', 'trackId', 'effectId', 'param'],
    );
  });

  it('R3-2-AC-38 rejects invalid insert parameter lanes', () => {
    corpus('ng-ins-wrong-track', 'ng-ins-eq-cutoff', 'ng-ins-tempo-sync', 'ng-ins-range', 'ng-ins-second-master');
    reject(addLanes(lane('l', insertTarget('track-inst-b', 'fx-1', 'cutoff'))));
    reject(addLanes(lane('l', insertTarget('track-inst-a', 'nope', 'cutoff'))));
    reject(addLanes(lane('l', insertTarget('track-master', 'fx-3', 'cutoff'))), 'automationLanes[2].target.param');
    reject(withChange((p) => {
      p.tracks[1].effects = [{ id: 'fx-d', type: 'delay', enabled: true, params: { delayTime: 0.5, feedback: 0.5, mix: 0.5 } }];
      p.automationLanes.push(lane('l', insertTarget('track-inst-b', 'fx-d', 'tempoSync')));
    }), 'automationLanes[2].target.param');
    for (const value of [-0.01, 1.01]) {
      reject(addLanes(lane('l', insertTarget('track-inst-a', 'fx-1', 'cutoff'), [value])));
    }
    const target = insertTarget('track-inst-a', 'fx-1', 'cutoff');
    reject(addLanes(lane('l', target), lane('m', target)), 'automationLanes[3].target');
    reject(withSecondMaster(addLanes(lane('l', insertTarget('track-master-2', 'fx-9', 'lowGain')))));
  });

  it('R3-2-AC-39 accepts master pan -1 and 1', () => {
    accept(addLanes(lane('l', masterPan, [-1, 1])));
  });

  it('R3-2-AC-40 restricts master pan to one lane on the effective master', () => {
    corpus('ng-mpan-non-master', 'ng-mpan-second-master', 'ng-mpan-range', 'ng-trackpan-master');
    reject(addLanes(lane('l', { ...masterPan, trackId: 'track-bus' })));
    reject(withSecondMaster(addLanes(lane('l', { ...masterPan, trackId: 'track-master-2' }))));
    reject(addLanes(lane('l', masterPan), lane('m', masterPan)), 'automationLanes[3].target');
    reject(addLanes(lane('l', masterPan, [1.01])));
    reject(addLanes(lane('l', masterPan, [-1.01])));
    reject(addLanes(lane('l', { type: 'track-pan', trackId: 'track-master' })));
  });

  it('R3-2-AC-41 accepts an empty tempo lane, bypassed or not', () => {
    corpus('ok-auto-send-pan-tempo');
    for (const bypassed of [true, false]) {
      accept(addLanes({ ...lane('l', tempo), bypassed }));
    }
  });

  it('R3-2-AC-42 rejects tempo points, non-master tempo and duplicate tempo lanes', () => {
    corpus('ng-tempo-point', 'ng-tempo-non-master');
    reject(addLanes(lane('l', tempo, [120])), 'automationLanes[2].points');
    reject(addLanes(lane('l', { ...tempo, trackId: 'track-bus' })));
    reject(addLanes(lane('l', tempo), lane('m', tempo)), 'automationLanes[3].target');
  });

  it('R3-2-AC-43 builds distinct target keys', () => {
    const key = (target: Json): string => automationTargetKey(target);
    expect(key({ type: 'track-volume', trackId: 't' })).toBe('track-volume\u0000t');
    expect(key({ type: 'track-send-level', trackId: 't', sendId: 's' })).toBe('track-send-level\u0000t\u0000s');
    expect(key(insertTarget('t', 'e', 'mix'))).toBe('track-insert-param\u0000t\u0000e\u0000mix');
    expect(key({ type: 'master-pan', trackId: 't' })).toBe('master-pan\u0000t');
    expect(key({ type: 'tempo', trackId: 't' })).toBe('tempo\u0000t');
  });

  it('R3-2-AC-44 addAutomationPoint reuses new-kind lanes and refuses tempo and bad values', () => {
    const start = accept(base());
    const add = (project: Project, target: Json, beat: number, value: number): Json =>
      addAutomationPoint(project, { target, beat, value, interpolation: 'linear' } as never);
    for (const [target, value, tooBig] of [
      [sendTarget, 2, 2.01],
      [insertTarget('track-inst-a', 'fx-1', 'cutoff'), 1, 1.01],
      [masterPan, 1, 1.01],
    ] as const) {
      const first = add(start, target, 0, value);
      expect(first.ok).toBe(true);
      const second = add(first.project, target, 1, 0);
      expect(second.ok).toBe(true);
      expect(second.laneId).toBe(first.laneId);
      expect(second.project.automationLanes).toHaveLength(start.automationLanes.length + 1);
      expect(add(start, target, 0, tooBig)).toMatchObject({ ok: false, error: { code: 'invalid-value' } });
    }
    expect(add(start, tempo, 0, 120)).toMatchObject({ ok: false, error: { code: 'invalid-target' } });
  });

  it('R3-2-AC-45 removing sends and tracks cleans every mixer reference', () => {
    const project = accept(loaded()) as Json;

    const noSend: Json = removeAudioSend(project, 'send-1');
    expect(noSend.ok).toBe(true);
    expect(laneIds(noSend.project)).not.toContain('l-send');
    expect(validateProject(noSend.project).errors).toEqual([]);

    const noBus: Json = removeTrack(project, 'track-bus');
    expect(noBus.ok).toBe(true);
    expect(laneIds(noBus.project)).not.toContain('l-send');
    expect(laneIds(noBus.project)).not.toContain('l-fx2');
    expect(laneIds(noBus.project)).toContain('l-fx1');
    expect(noBus.project.vcaGroups[1].memberTrackIds).toEqual(['track-drum']);
    expect(noBus.project.sidechains.map((s: Json) => s.id)).toEqual(['sc-1']);
    expect(validateProject(noBus.project).errors).toEqual([]);

    const noLead: Json = removeTrack(project, 'track-inst-a');
    expect(noLead.ok).toBe(true);
    expect(noLead.project.vcaGroups.map((g: Json) => g.id)).toEqual(['vca-a', 'vca-bus']);
    expect(noLead.project.vcaGroups[0].memberTrackIds).toEqual([]);
    expect(noLead.project.sidechains).toEqual([]);
    expect(noLead.project.trackFreezes).toEqual([]);
    for (const id of ['l-send', 'l-fx1', 'lane-volume']) expect(laneIds(noLead.project)).not.toContain(id);
    expect(laneIds(noLead.project)).toEqual(expect.arrayContaining(['l-fx2', 'l-mpan', 'l-tempo']));
    expect(validateProject(noLead.project).errors).toEqual([]);
  });

  it('R3-2-AC-46 reconcileMixerReferences is identity when healthy and idempotent otherwise', () => {
    const healthy = accept(loaded());
    expect(reconcileMixerReferences(healthy)).toBe(healthy);
    const dangling = structuredClone(healthy) as Json;
    dangling.tracks = dangling.tracks.filter((t: Json) => t.id !== 'track-inst-a');
    dangling.audioRouting.outputs = dangling.audioRouting.outputs.filter(
      (o: Json) => o.sourceTrackId !== 'track-inst-a',
    );
    dangling.audioRouting.sends = [];
    dangling.automationLanes = dangling.automationLanes.filter(
      (l: Json) => !['lane-volume', 'l-fx1'].includes(l.id),
    );
    const once = reconcileMixerReferences(dangling) as Json;
    expect(once).not.toBe(dangling);
    expect(once.vcaGroups[0].memberTrackIds).toEqual([]);
    expect(once.sidechains).toEqual([]);
    expect(once.trackFreezes).toEqual([]);
    expect(laneIds(once)).not.toContain('l-send');
    expect(reconcileMixerReferences(once)).toBe(once);
  });
});

it('6E-1 validates sampler mutations and preserves v14 round trips', () => {
  const p = accept(base());
  const id = 'track-inst-a';
  for (const n of [0, 1]) {
    const value = { ...sampler('asset-1'), rootNote: n * 127, gain: n * 2,
      trimStartFrame: 1, trimEndFrame: 2, loop: { enabled: false, startFrame: 1, endFrame: 1 },
      envelope: { attack: n * 10, decay: n * 10, sustain: n, release: n * 10 } };
    const change = setTrackSampler(p, id, value);
    if (!change.ok) throw new Error(change.code);
    expect(accept(JSON.parse(encoded(change.project))).tracks[0]?.sampler).toEqual(value);
    expect(setTrackSampler(change.project, id, value)).toMatchObject({ changed: false, project: change.project });
    const clear = setTrackSampler(change.project, id, null);
    if (!clear.ok) throw new Error(clear.code);
    expect(clear.project.tracks[0]).not.toHaveProperty('sampler');
    for (const patch of [{ gain: NaN }, { rootNote: Infinity }, { trimStartFrame: 0.5 },
      { audioAssetId: 'missing' }, { trimEndFrame: 48001 }, { loop: { ...value.loop, enabled: true } }]) {
      expect(setTrackSampler(p, id, { ...value, ...patch }).ok).toBe(false);
    }
    expect(setTrackSampler(p, 'track-drum', value).ok).toBe(false);
    expect(setTrackSampler({ ...p, audioAssets: [
      { id: 'asset-1', availability: 'unresolved', reason: 'missing-reference' },
    ] }, id, value).ok).toBe(false);
  }
});
