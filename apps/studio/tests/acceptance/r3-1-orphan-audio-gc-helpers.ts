// R3-1 (Web IndexedDB orphan audio GC) acceptance helpers. Written from the SPEC BEFORE the implementation.
import { createEmptyProject, type Project, type ReadyAudioAsset } from '@cts/project-model';
import {
  LocalStorageProjectRepository,
  MemoryProjectRepository,
  type ProjectLockManager,
  type ProjectRepository,
} from '@cts/project-persistence';
import { expect, vi } from 'vitest';
import {
  activeAudioAssetActivities,
  audioAssetActivityEpoch,
} from '../../src/platform/audioAssetActivity';
import {
  MemoryAudioAssetRepository,
  storeAudioAssetBytes,
  supportsAudioAssetGc,
  type AudioAssetGcCapability,
  type AudioAssetReference,
  type AudioAssetRepository,
} from '../../src/platform/audioAssetRepository';
import type { OrphanAudioGcDependencies, OrphanGcLockPort } from '../../src/platform/orphanAudioGc';
import { createStudioStore, type StudioStore } from '../../src/state/store';

export type GcAudioRepository = AudioAssetRepository & AudioAssetGcCapability;

export type Deferred<T> = Readonly<{
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}>;

export function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** Map-based StorageLike with injectable failures. */
export class MapStorage {
  readonly data = new Map<string, string>();
  failSet: ((key: string) => boolean) | null = null;
  failGet: ((key: string) => boolean) | null = null;
  failKey = false;

  get length(): number {
    return this.data.size;
  }

  key(index: number): string | null {
    if (this.failKey) throw new Error('key() failed');
    return [...this.data.keys()][index] ?? null;
  }

  getItem(key: string): string | null {
    if (this.failGet?.(key)) throw new Error('getItem failed');
    return this.data.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    if (this.failSet?.(key)) {
      throw Object.assign(new Error('storage write failed'), { name: 'QuotaExceededError' });
    }
    this.data.set(key, value);
  }

  removeItem(key: string): void {
    this.data.delete(key);
  }

  clear(): void {
    this.data.clear();
  }

  dump(): [string, string][] {
    return [...this.data.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  }
}

export function serialLockManager(): ProjectLockManager {
  let tail: Promise<unknown> = Promise.resolve();
  const manager: ProjectLockManager = {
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
  return manager;
}

export function localRepository(storage: MapStorage): LocalStorageProjectRepository {
  return new LocalStorageProjectRepository({
    storage,
    retainGenerations: 3,
    lockManager: serialLockManager(),
  });
}

export function memoryAudio(): GcAudioRepository {
  const repository: AudioAssetRepository = new MemoryAudioAssetRepository();
  if (!supportsAudioAssetGc(repository)) {
    throw new Error('MemoryAudioAssetRepository must support the GC capability');
  }
  return repository;
}

export async function storeByte(
  repository: AudioAssetRepository,
  value: number,
): Promise<AudioAssetReference> {
  const stored = await storeAudioAssetBytes(repository, new Uint8Array([value]));
  return { checksumSha256: stored.checksumSha256, byteLength: stored.byteLength };
}

export function sortedRefs(refs: readonly AudioAssetReference[]): AudioAssetReference[] {
  return [...refs].sort((a, b) => (a.checksumSha256 < b.checksumSha256 ? -1 : 1));
}

export function totalBytes(refs: readonly AudioAssetReference[]): number {
  return refs.reduce((sum, ref) => sum + ref.byteLength, 0);
}

export function checksums(refs: readonly AudioAssetReference[]): string[] {
  return refs.map((ref) => ref.checksumSha256);
}

export function readyAsset(ref: AudioAssetReference): ReadyAudioAsset {
  return {
    id: `asset-${ref.checksumSha256.slice(0, 16)}`,
    availability: 'ready',
    checksumSha256: ref.checksumSha256,
    originalName: `${ref.checksumSha256.slice(0, 8)}.wav`,
    mediaType: 'audio/wav',
    byteLength: ref.byteLength,
    sampleRate: 48_000,
    channelCount: 1,
    frameCount: 1,
  };
}

export function projectWith(refs: readonly AudioAssetReference[], id?: string): Project {
  const base = createEmptyProject({ clock: () => new Date('2026-01-01T00:00:00.000Z') });
  return { ...base, ...(id ? { id } : {}), audioAssets: refs.map(readyAsset) };
}

export async function readyStore(
  repository: ProjectRepository,
  audio: AudioAssetRepository,
): Promise<StudioStore> {
  const store = createStudioStore(repository, { audioAssetRepository: audio });
  await store.getState().initializePersistence();
  return store;
}

/** Replaces the current project and waits until it is durably saved. */
export async function openProject(store: StudioStore, project: Project): Promise<void> {
  expect(await store.getState().replaceProject(project)).toBe(true);
  await store.getState().flushPendingSave();
}

/** Writes one new persisted generation of the CURRENT project that references exactly `refs`. */
export async function saveGeneration(
  store: StudioStore,
  refs: readonly AudioAssetReference[],
  title: string,
): Promise<boolean> {
  store.setState({ project: { ...store.getState().project, audioAssets: refs.map(readyAsset) } });
  store.getState().setTitle(title);
  return store.getState().saveToLocalStorage();
}

/** Drops undo/redo history and sets the in-memory project without saving it. */
export function setMemoryProject(store: StudioStore, refs: readonly AudioAssetReference[]): void {
  store.setState({
    project: { ...store.getState().project, audioAssets: refs.map(readyAsset) },
    past: [],
    future: [],
  });
}

export type FakeLockOptions = Readonly<{
  acquired?: boolean;
  countOtherTabs?: () => Promise<number>;
}>;

export function fakeLockPort(options: FakeLockOptions = {}) {
  const runExclusive = vi.fn();
  const port: OrphanGcLockPort = {
    async runExclusive(callback) {
      runExclusive();
      if (options.acquired === false) return { acquired: false };
      const value = await callback({
        countOtherTabs: options.countOtherTabs ?? (async () => 0),
      });
      return { acquired: true, value };
    },
  };
  return { port, runExclusive };
}

export function dependencies(
  store: StudioStore,
  projectRepository: ProjectRepository,
  audioAssets: AudioAssetRepository,
  overrides: Partial<OrphanAudioGcDependencies> = {},
): OrphanAudioGcDependencies {
  return {
    runtimeKind: 'web',
    store,
    projectRepository,
    audioAssets,
    locks: fakeLockPort().port,
    isStorageFenced: () => false,
    activity: { active: activeAudioAssetActivities, epoch: audioAssetActivityEpoch },
    ...overrides,
  };
}

export async function localHarness() {
  const storage = new MapStorage();
  const repository = localRepository(storage);
  const audio = memoryAudio();
  const store = await readyStore(repository, audio);
  const deps = (overrides: Partial<OrphanAudioGcDependencies> = {}) =>
    dependencies(store, repository, audio, overrides);
  return { storage, repository, audio, store, deps };
}

export async function memoryHarness() {
  const repository = new MemoryProjectRepository();
  const audio = memoryAudio();
  const store = await readyStore(repository, audio);
  return { repository, audio, store };
}

/** AC-44 layout: generation 1 -> A, generation 2 -> B, memory -> C, D unreferenced. */
export async function generationsHarness() {
  const harness = await localHarness();
  const a = await storeByte(harness.audio, 1);
  const b = await storeByte(harness.audio, 2);
  const c = await storeByte(harness.audio, 3);
  const d = await storeByte(harness.audio, 4);
  expect(await saveGeneration(harness.store, [a], 'gen-1')).toBe(true);
  expect(await saveGeneration(harness.store, [b], 'gen-2')).toBe(true);
  setMemoryProject(harness.store, [c]);
  return { ...harness, a, b, c, d };
}

/**
 * Raw-value oracle (SPEC 6.0): a checksum present in any raw project record is either reachable
 * or the inspection declares itself incomplete.
 */
export function expectRawOracle(
  storage: MapStorage,
  candidates: readonly AudioAssetReference[],
  reachable: ReadonlySet<string>,
  complete: boolean,
): void {
  for (const [key, value] of storage.data) {
    if (!key.startsWith('cts.persistence.v1.project.') && !key.startsWith('cts.project.')) continue;
    for (const { checksumSha256 } of candidates) {
      if (value.includes(checksumSha256)) {
        expect(reachable.has(checksumSha256) || !complete, key).toBe(true);
      }
    }
  }
}
