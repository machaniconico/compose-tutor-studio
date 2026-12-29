// R3-2: schema v14 の保存層受け入れテスト (AC-53〜AC-57)。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeProjectJson, type Project } from '@cts/project-model';
import { describe, expect, it } from 'vitest';
import { crc32 } from '../src/checksum';
import {
  LocalStorageProjectRepository,
  MemoryProjectRepository,
  NativeRecoveryJournal,
  legacyProjectKey,
  type ProjectLockManager,
} from '../src';

type Json = any;

const CORPUS = join(import.meta.dirname, '..', '..', 'project-model', 'tests', 'fixtures', 'r3-2');
const text = (name: string): string => readFileSync(join(CORPUS, name), 'utf8').trimEnd();
const V13 = text('base-v13.json');
const V14 = text('base-v14.json');
const V15 = V14.replace('"schemaVersion":14', '"schemaVersion":16')
  .replace('"trackFreezes":[]', '"trackFreezes":[],"trackVersions":[],"modulationRoutes":[],"midiTakeFolders":[],"expressionMaps":[],"liveLoopGrid":{"scenes":[],"cells":[],"defaultLaunchQuantize":"bar"}');
const V16 = JSON.stringify({ ...JSON.parse(V14), schemaVersion: 17 });
const ID = 'r3-2-base';

function decode(json: string): Project {
  const result = decodeProjectJson(json);
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('fixture rejected');
  return result.project;
}

class MapStorage {
  readonly data = new Map<string, string>();
  get length(): number { return this.data.size; }
  key(index: number): string | null { return [...this.data.keys()][index] ?? null; }
  getItem(key: string): string | null { return this.data.get(key) ?? null; }
  setItem(key: string, value: string): void { this.data.set(key, value); }
  removeItem(key: string): void { this.data.delete(key); }
  dump(): [string, string][] { return [...this.data.entries()].sort(([a], [b]) => a.localeCompare(b)); }
}

function serialLockManager(): ProjectLockManager {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    request<T>(
      _name: string,
      _options: Readonly<{ mode: 'exclusive'; signal?: AbortSignal }>,
      callback: () => Promise<T> | T,
    ): Promise<T> {
      const result = tail.then(() => callback());
      tail = result.catch(() => undefined);
      return result;
    },
  };
}

const repositoryOn = (storage: MapStorage) =>
  new LocalStorageProjectRepository({ storage, retainGenerations: 3, lockManager: serialLockManager() });

const request = (project: Project, revision: number, expectedHeadVersion?: unknown): never => ({
  project,
  activationId: 'activation-1',
  revision,
  writeId: `write-${revision}`,
  ...(expectedHeadVersion === undefined ? {} : { expectedHeadVersion }),
}) as never;

const byteLength = (value: string): number => new TextEncoder().encode(value).byteLength;

const generationKeys = (storage: MapStorage): string[] =>
  [...storage.data.keys()].filter((key) => key.includes('.gen.'));

/** Saves one v14 generation, then rewrites it (and its head) to hold `projectJson`. */
async function storageHolding(projectJson: string): Promise<MapStorage> {
  const storage = new MapStorage();
  const repository = repositoryOn(storage);
  await repository.initialize();
  expect((await repository.save(request(decode(V14), 1, null))).ok).toBe(true);
  await repository.close();

  const [generationKey] = generationKeys(storage);
  const generation = JSON.parse(storage.getItem(generationKey!)!) as Json;
  const previousJson: string = generation.projectJson;
  const previousChecksum: string = generation.checksum;
  const { checksum, ...body } = generation;
  const coversRecord = crc32(JSON.stringify(body)) === checksum;
  if (!coversRecord) expect(crc32(previousJson)).toBe(checksum);
  Object.assign(body, { projectJson, bytes: byteLength(projectJson) });
  const nextChecksum = coversRecord ? crc32(JSON.stringify(body)) : crc32(projectJson);
  storage.setItem(generationKey!, JSON.stringify({ ...body, checksum: nextChecksum }));

  const headKey = [...storage.data.keys()].find((key) => key.endsWith('.head'))!;
  const { checksum: _headChecksum, ...head } = JSON.parse(storage.getItem(headKey)!) as Json;
  head.payloadChecksum = head.payloadChecksum === previousChecksum ? nextChecksum : crc32(projectJson);
  storage.setItem(headKey, JSON.stringify({ ...head, checksum: crc32(JSON.stringify(head)) }));

  if (storage.getItem(legacyProjectKey(ID)) === previousJson) {
    storage.setItem(legacyProjectKey(ID), projectJson);
  }
  return storage;
}

describe('R3-2 persistence v14', () => {
  it('R3-2-AC-53 loads and inspects a v13 LocalStorage generation as v15', async () => {
    const repository = repositoryOn(await storageHolding(V13));
    await repository.initialize();
    const loaded = await repository.load(ID);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.value!.recovered).toBe(false);
    expect(loaded.value!.project).toEqual(JSON.parse(V15));
    const inspection = await repository.inspectRetainedSnapshots();
    expect(inspection.complete).toBe(true);
    expect(inspection.snapshots.length).toBeGreaterThan(0);
    for (const snapshot of inspection.snapshots) expect((snapshot.project as Json).schemaVersion).toBe(16);
  });

  it('R3-2-AC-54 saves canonical v15 and keeps the older generation readable', async () => {
    const storage = await storageHolding(V13);
    const repository = repositoryOn(storage);
    await repository.initialize();
    const loaded = await repository.load(ID);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    const saved = await repository.save(request(loaded.value!.project, 2, loaded.value!.headVersion));
    expect(saved.ok).toBe(true);
    const stored = generationKeys(storage).sort().map((key) => JSON.parse(storage.getItem(key)!).projectJson);
    expect(stored).toEqual([V13, V15]);
    const reloaded = await repository.load(ID);
    expect(reloaded.ok && reloaded.value!.project).toEqual(JSON.parse(V15));
    const inspection = await repository.inspectRetainedSnapshots();
    expect(inspection.complete).toBe(true);
    for (const snapshot of inspection.snapshots) expect((snapshot.project as Json).schemaVersion).toBe(16);
  });

  it('R3-2-AC-55 reports a v16 generation as unsupported without writing', async () => {
    const storage = await storageHolding(V16);
    const before = storage.dump();
    const repository = repositoryOn(storage);
    await repository.initialize();
    const loaded = await repository.load(ID);
    expect(loaded).toMatchObject({ ok: false, error: { code: 'unsupported-version' } });
    const inspection = await repository.inspectRetainedSnapshots();
    expect(inspection.complete).toBe(false);
    expect(inspection.problems.map((problem) => problem.code)).toContain('unsupported-version');
    expect(storage.dump()).toEqual(before);
  });

  it('R3-2-AC-56 upgrades v13 in the memory repository and the native recovery journal', async () => {
    const memory = new MemoryProjectRepository();
    await memory.initialize();
    expect((await memory.save(request(decode(V14), 1, null))).ok).toBe(true);
    const entries = (memory as unknown as { projects: Map<string, Json> }).projects;
    entries.set(ID, { ...entries.get(ID), json: V13 });
    const loaded = await memory.load(ID);
    expect(loaded.ok && loaded.value!.project).toEqual(JSON.parse(V15));

    const storage = new MapStorage();
    const journal = new NativeRecoveryJournal({ storage });
    journal.saveRecoverySynchronously(request(decode(V14), 1));
    const key = [...storage.data.keys()].find((candidate) => candidate.startsWith('cts.native-recovery.'))!;
    const { checksum: _checksum, ...record } = JSON.parse(storage.getItem(key)!) as Json;
    Object.assign(record, { projectJson: V13, bytes: byteLength(V13) });
    storage.setItem(key, JSON.stringify({ ...record, checksum: crc32(JSON.stringify(record)) }));
    const listed = (await journal.list(ID)) as Json;
    expect(listed.ok).toBe(true);
    expect(listed.value).toHaveLength(1);
    expect(listed.value[0].status).toBe('ready');
    expect(listed.value[0].project).toEqual(JSON.parse(V15));
  });

  it('R3-2-AC-57 keeps a sampler-only asset reachable from retained snapshots', async () => {
    const project = JSON.parse(V14) as Json;
    project.audioAssets.push({ ...project.audioAssets[0], id: 'asset-2', checksumSha256: 'b'.repeat(64) });
    project.tracks[0].sampler = {
      audioAssetId: 'asset-2', rootNote: 60, gain: 0.9, trimStartFrame: 0, trimEndFrame: 48000,
      loop: { enabled: false, startFrame: 0, endFrame: 48000 },
      envelope: { attack: 0.01, decay: 0.12, sustain: 0.75, release: 0.16 },
    };
    const repository = repositoryOn(new MapStorage());
    await repository.initialize();
    expect((await repository.save(request(decode(JSON.stringify(project)), 1, null))).ok).toBe(true);
    const inspection = await repository.inspectRetainedSnapshots();
    expect(inspection.complete).toBe(true);
    // Studio のソースをこのパッケージの型検査に取り込まないため、指定子を変数にする。
    const assetPool = '../../../apps/studio/src/platform/assetPool';
    const { collectReachableAssetChecksums } = (await import(assetPool)) as Json;
    const reachable = collectReachableAssetChecksums(inspection.snapshots.map((s) => s.project));
    expect(reachable).toEqual(new Set(['a'.repeat(64), 'b'.repeat(64)]));
  });
});
