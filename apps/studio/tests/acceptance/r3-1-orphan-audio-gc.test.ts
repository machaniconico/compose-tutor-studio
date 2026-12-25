// R3-1 acceptance tests (orphan audio GC, node). Written from the SPEC BEFORE the implementation; do not edit.
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CURRENT_SCHEMA_VERSION } from '@cts/project-model';
import {
  canInspectRetainedSnapshots,
  MemoryProjectRepository,
  projectHeadKey,
  type ProjectRepository,
  type RetainedSnapshotInspection,
  type RetainedSnapshotSource,
} from '@cts/project-persistence';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CanonicalAudioAssetResult } from '../../src/audio/canonicalAudioAsset';
import type { SourceAudioDescriptor } from '../../src/audio/sourceAudio';
import { collectReachableAssetChecksums } from '../../src/platform/assetPool';
import {
  __resetAudioAssetActivityForTest,
  activeAudioAssetActivities,
  audioAssetActivityEpoch,
  beginAudioAssetActivity,
} from '../../src/platform/audioAssetActivity';
import {
  AUDIO_ASSET_DATABASE_NAME,
  AUDIO_ASSET_GC_LOCK_NAME,
  AUDIO_ASSET_OBJECT_STORE,
  AudioAssetRepositoryError,
  IndexedDbAudioAssetRepository,
  NativeAudioAssetRepository,
  storeAudioAssetBytes,
  supportsAudioAssetGc,
  type AudioAssetReference,
  type AudioAssetRepository,
} from '../../src/platform/audioAssetRepository';
import {
  __resetOrphanAudioGcForTest,
  createWebLocksOrphanGcLockPort,
  executeOrphanAudioGc,
  isOrphanAudioGcRunning,
  previewOrphanAudioGc,
  type OrphanAudioGcDependencies,
  type OrphanAudioGcExecution,
  type OrphanAudioGcPreview,
} from '../../src/platform/orphanAudioGc';
import {
  __resetWebTabPresenceForTest,
  registerWebTabPresence,
  WEB_TAB_PRESENCE_LOCK_NAME,
} from '../../src/platform/webTabPresence';
import type { StudioStore } from '../../src/state/store';
import {
  checksums,
  deferred,
  dependencies,
  expectRawOracle,
  fakeLockPort,
  generationsHarness,
  localHarness,
  localRepository,
  MapStorage,
  memoryAudio,
  memoryHarness,
  openProject,
  projectWith,
  saveGeneration,
  setMemoryProject,
  sortedRefs,
  storeByte,
  totalBytes,
  type GcAudioRepository,
} from './r3-1-orphan-audio-gc-helpers';

beforeEach(() => {
  __resetAudioAssetActivityForTest();
  __resetOrphanAudioGcForTest();
  __resetWebTabPresenceForTest();
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function inspect(repository: ProjectRepository): Promise<RetainedSnapshotInspection> {
  if (!canInspectRetainedSnapshots(repository)) throw new Error('inspection capability missing');
  return repository.inspectRetainedSnapshots();
}

function reachable(inspection: RetainedSnapshotInspection): ReadonlySet<string> {
  return new Set(collectReachableAssetChecksums(inspection.snapshots.map((s) => s.project)));
}

async function listed(audio: GcAudioRepository): Promise<string[]> {
  return checksums(await audio.listStoredAssets());
}

function ready(preview: OrphanAudioGcPreview) {
  if (preview.status !== 'ready') throw new Error(`preview was ${JSON.stringify(preview)}`);
  return preview;
}

function completed(execution: OrphanAudioGcExecution) {
  if (execution.status !== 'completed') throw new Error(`execution was ${JSON.stringify(execution)}`);
  return execution;
}

async function previewChecksums(deps: OrphanAudioGcDependencies): Promise<string[]> {
  return checksums(ready(await previewOrphanAudioGc(deps)).candidates);
}

/** Local harness with A referenced by the current project and B, C orphaned. */
async function oneReferencedTwoOrphans() {
  const harness = await localHarness();
  const a = await storeByte(harness.audio, 1);
  const b = await storeByte(harness.audio, 2);
  const c = await storeByte(harness.audio, 3);
  setMemoryProject(harness.store, [a]);
  return { ...harness, a, b, c, orphans: sortedRefs([b, c]) };
}

async function threeOrphans() {
  const harness = await localHarness();
  const orphans = sortedRefs([
    await storeByte(harness.audio, 1),
    await storeByte(harness.audio, 2),
    await storeByte(harness.audio, 3),
  ]);
  return { ...harness, orphans };
}

function afterFirstDelete(audio: GcAudioRepository, hook: () => void) {
  const original = audio.deleteByChecksum.bind(audio);
  let calls = 0;
  return vi.spyOn(audio, 'deleteByChecksum').mockImplementation(async (checksum) => {
    const result = await original(checksum);
    calls += 1;
    if (calls === 1) hook();
    return result;
  });
}

function observeBusy(store: StudioStore) {
  const seen = { busy: false };
  store.subscribe((state) => {
    if (state.projectOperationBusy) seen.busy = true;
  });
  return seen;
}

const STORE_GATES: readonly [string, (store: StudioStore) => void][] = [
  ['persistence-not-ready', (s) => s.setState({ persistenceReady: false })],
  [
    'local-data-erase',
    (s) => s.setState({ localDataErase: { phase: 'quiescing', eraseId: null, message: null } }),
  ],
  ['project-busy', (s) => s.setState({ projectOperationBusy: true })],
  ['audio-recording', (s) => s.setState({ audioRecordingOperationId: 7 })],
  ['midi-recording', (s) => s.setState({ midiRecordingActive: true })],
  [
    'transport-active',
    (s) => s.setState({ transport: { ...s.getState().transport, phase: 'playing' } }),
  ],
  [
    'transport-active',
    (s) => s.setState({ transport: { ...s.getState().transport, phase: 'starting' } }),
  ],
  ['edit-in-progress', (s) => expect(s.getState().beginProjectTransaction({}, 1)).toBe(true)],
];

describe('R3-1 A. audio repository GC capability', () => {
  it('R3-1-AC-01 empty memory repository lists nothing', async () => {
    await expect(memoryAudio().listStoredAssets()).resolves.toEqual([]);
  });

  it('R3-1-AC-02 lists checksum and byteLength only, in checksum order', async () => {
    const audio = memoryAudio();
    const refs = [await storeByte(audio, 1), await storeByte(audio, 2), await storeByte(audio, 3)];
    const stored = await audio.listStoredAssets();
    expect(stored).toHaveLength(3);
    for (const item of stored) {
      expect(Object.keys(item).sort()).toEqual(['byteLength', 'checksumSha256']);
    }
    expect(stored).toEqual(sortedRefs(refs));
  });

  it('R3-1-AC-03 deleteByChecksum removes only the target', async () => {
    const audio = memoryAudio();
    const a = await storeByte(audio, 1);
    const b = await storeByte(audio, 2);
    const c = await storeByte(audio, 3);
    await expect(audio.deleteByChecksum(b.checksumSha256)).resolves.toBe(true);
    expect(await listed(audio)).not.toContain(b.checksumSha256);
    await expect(audio.read(b)).rejects.toMatchObject({ code: 'missing' });
    await expect(audio.verify(a)).resolves.not.toBe(false);
    await expect(audio.verify(c)).resolves.not.toBe(false);
  });

  it('R3-1-AC-04 delete is idempotent', async () => {
    const audio = memoryAudio();
    const a = await storeByte(audio, 1);
    await expect(audio.deleteByChecksum('f'.repeat(64))).resolves.toBe(false);
    expect(await listed(audio)).toEqual([a.checksumSha256]);
    await expect(audio.deleteByChecksum(a.checksumSha256)).resolves.toBe(true);
    await expect(audio.deleteByChecksum(a.checksumSha256)).resolves.toBe(false);
  });

  it('R3-1-AC-05 delete rejects malformed checksums', async () => {
    const audio = memoryAudio();
    const a = await storeByte(audio, 1);
    for (const bad of ['', 'A'.repeat(64), 'a'.repeat(63)]) {
      const attempt = audio.deleteByChecksum(bad);
      await expect(attempt).rejects.toBeInstanceOf(AudioAssetRepositoryError);
      await expect(audio.deleteByChecksum(bad)).rejects.toMatchObject({ code: 'invalid-request' });
    }
    expect(await listed(audio)).toEqual([a.checksumSha256]);
  });

  it('R3-1-AC-06 supportsAudioAssetGc detects the capability', () => {
    const memory = memoryAudio();
    expect(supportsAudioAssetGc(memory)).toBe(true);
    expect(supportsAudioAssetGc(new IndexedDbAudioAssetRepository(null))).toBe(true);
    const NativeConstructor = NativeAudioAssetRepository as unknown as new () => AudioAssetRepository;
    expect(supportsAudioAssetGc(new NativeConstructor())).toBe(false);
    const plain: AudioAssetRepository = {
      kind: 'memory',
      store: (...args) => memory.store(...args),
      read: (...args) => memory.read(...args),
      verify: (...args) => memory.verify(...args),
    };
    expect(supportsAudioAssetGc(plain)).toBe(false);
  });

  it('R3-1-AC-07 IndexedDB repository without factory reports storage-unavailable', async () => {
    const repository = new IndexedDbAudioAssetRepository(null);
    if (!supportsAudioAssetGc(repository)) throw new Error('capability missing');
    await expect(repository.listStoredAssets()).rejects.toMatchObject({ code: 'storage-unavailable' });
    await expect(repository.deleteByChecksum('a'.repeat(64))).rejects.toMatchObject({
      code: 'storage-unavailable',
    });
    await expect(repository.deleteByChecksum('x')).rejects.toMatchObject({ code: 'invalid-request' });
  });

  it('R3-1-AC-08 a deleted asset can be stored again', async () => {
    const audio = memoryAudio();
    const b = await storeByte(audio, 2);
    await audio.deleteByChecksum(b.checksumSha256);
    const receipt = await storeAudioAssetBytes(audio, new Uint8Array([2]));
    expect(receipt).toMatchObject({ checksumSha256: b.checksumSha256, deduplicated: false });
    expect([...new Uint8Array(await audio.read(b))]).toEqual([2]);
  });
});

describe('R3-1 B. retained snapshot inspection', () => {
  it('R3-1-AC-09 canInspectRetainedSnapshots detects the capability', () => {
    expect(canInspectRetainedSnapshots(localRepository(new MapStorage()))).toBe(true);
    expect(canInspectRetainedSnapshots(new MemoryProjectRepository())).toBe(true);
    expect(canInspectRetainedSnapshots({} as unknown as ProjectRepository)).toBe(false);
  });

  it('R3-1-AC-10 empty storage is complete and empty', async () => {
    await expect(inspect(localRepository(new MapStorage()))).resolves.toEqual({
      complete: true,
      snapshots: [],
      problems: [],
    });
  });

  it('R3-1-AC-11 retained generations are all reachable', async () => {
    const { audio, store, repository } = await localHarness();
    const refs = [await storeByte(audio, 1), await storeByte(audio, 2), await storeByte(audio, 3)];
    for (const [index, ref] of refs.entries()) {
      expect(await saveGeneration(store, [ref], `gen-${index}`)).toBe(true);
    }
    const result = await inspect(repository);
    expect(result.complete).toBe(true);
    for (const ref of refs) expect(reachable(result).has(ref.checksumSha256)).toBe(true);
    const projectId = store.getState().project.id;
    expect(result.snapshots.every((s) => s.projectId === projectId)).toBe(true);
  });

  it('R3-1-AC-12 every project is enumerated', async () => {
    const { audio, store, repository } = await localHarness();
    const a = await storeByte(audio, 1);
    const b = await storeByte(audio, 2);
    await openProject(store, projectWith([a], 'r3-project-x'));
    await openProject(store, projectWith([b], 'r3-project-y'));
    const result = await inspect(repository);
    expect(reachable(result).has(a.checksumSha256)).toBe(true);
    expect(reachable(result).has(b.checksumSha256)).toBe(true);
    const ids = result.snapshots.map((s) => s.projectId);
    expect(ids).toContain('r3-project-x');
    expect(ids).toContain('r3-project-y');
  });

  it('R3-1-AC-13 recovery journal snapshots are reachable', async () => {
    const { audio, store, repository } = await localHarness();
    const d = await storeByte(audio, 4);
    await openProject(store, projectWith([]));
    store.setState({ project: { ...store.getState().project, audioAssets: projectWith([d]).audioAssets } });
    store.getState().setTitle('journal only');
    expect(store.getState().flushPendingSaveSynchronously()).toBe(true);
    const result = await inspect(repository);
    expect(reachable(result).has(d.checksumSha256)).toBe(true);
    expect(result.snapshots.some((s) => s.source === 'recovery-journal')).toBe(true);
    await store.getState().flushPendingSave();
  });

  it('R3-1-AC-14 a lone legacy mirror is reachable', async () => {
    const { audio, store, storage } = await localHarness();
    const e = await storeByte(audio, 5);
    await openProject(store, projectWith([e], 'r3-legacy'));
    const key = 'cts.project.r3-legacy';
    const raw = storage.getItem(key);
    expect(raw).not.toBeNull();
    const lone = new MapStorage();
    lone.setItem(key, raw!);
    const result = await inspect(localRepository(lone));
    expect(result.complete).toBe(true);
    expect(reachable(result).has(e.checksumSha256)).toBe(true);
  });

  it('R3-1-AC-15 an interrupted save keeps the raw-value oracle', async () => {
    const { audio, store, storage, repository } = await localHarness();
    const a = await storeByte(audio, 1);
    const b = await storeByte(audio, 2);
    expect(await saveGeneration(store, [a], 'first')).toBe(true);
    storage.failSet = (key) => key.endsWith('.head');
    expect(await saveGeneration(store, [b], 'second')).toBe(false);
    storage.failSet = null;
    const result = await inspect(repository);
    expectRawOracle(storage, [a, b], reachable(result), result.complete);
  });

  it('R3-1-AC-16 a corrupt head is reported', async () => {
    const { audio, store, storage, repository } = await localHarness();
    await openProject(store, projectWith([await storeByte(audio, 1)], 'r3-corrupt-head'));
    storage.setItem(projectHeadKey('r3-corrupt-head'), '{broken');
    const result = await inspect(repository);
    expect(result.complete).toBe(false);
    expect(result.problems).toContainEqual({ projectId: 'r3-corrupt-head', code: 'corrupt-data' });
  });

  it('R3-1-AC-17 a corrupt generation makes the result incomplete', async () => {
    const { audio, store, storage, repository } = await localHarness();
    await openProject(store, projectWith([await storeByte(audio, 1)]));
    const key = [...storage.data.keys()].find((k) => k.includes('.gen.'));
    expect(key).toBeDefined();
    storage.setItem(key!, '{broken');
    expect((await inspect(repository)).complete).toBe(false);
  });

  it('R3-1-AC-18 unknown keys and future schema fail closed', async () => {
    const unknown = new MapStorage();
    unknown.setItem('cts.persistence.v1.project.p1.mystery', '{}');
    const first = await inspect(localRepository(unknown));
    expect(first.complete).toBe(false);
    expect(first.problems.map((p) => p.code)).toContain('unknown-record');

    const { store, storage } = await localHarness();
    await openProject(store, projectWith([], 'r3-future'));
    const raw = storage.getItem('cts.project.r3-future');
    expect(raw).not.toBeNull();
    const future = new MapStorage();
    future.setItem(
      'cts.project.r3-future',
      JSON.stringify({ ...(JSON.parse(raw!) as object), schemaVersion: 999 }),
    );
    const second = await inspect(localRepository(future));
    expect(second.complete).toBe(false);
    expect(second.problems.length).toBeGreaterThan(0);
  });

  it('R3-1-AC-19 read exceptions are reported without rejecting', async () => {
    const { store, storage, repository } = await localHarness();
    await openProject(store, projectWith([], 'r3-read-fail'));
    storage.failGet = (key) => key === projectHeadKey('r3-read-fail');
    const first = await inspect(repository);
    expect(first.complete).toBe(false);
    expect(first.problems.map((p) => p.code)).toContain('read-failed');

    storage.failGet = null;
    storage.failKey = true;
    const second = await inspect(repository);
    expect(second.complete).toBe(false);
    expect(second.problems).toContainEqual({ projectId: null, code: 'read-failed' });
  });

  it('R3-1-AC-20 unreadable residue of a deleted project is exempt', async () => {
    const { audio, store, storage, repository } = await localHarness();
    const a = await storeByte(audio, 1);
    const id = 'r3-deleted-project';
    await openProject(store, projectWith([a], id));
    expect(await store.getState().deleteProject(id)).toBe(true);
    const removed = await inspect(repository);
    expect(removed.complete).toBe(true);
    expectRawOracle(storage, [a], reachable(removed), removed.complete);

    storage.setItem(`cts.persistence.v1.project.${id}.gen.000000000099.x`, '{broken');
    const withResidue = await inspect(repository);
    expect(withResidue.complete).toBe(true);
    expectRawOracle(storage, [a], reachable(withResidue), withResidue.complete);
  });

  it('R3-1-AC-21 inspection never writes', async () => {
    const { audio, store, storage, repository } = await localHarness();
    expect(await saveGeneration(store, [await storeByte(audio, 1)], 'one')).toBe(true);
    store.getState().setTitle('journal');
    expect(store.getState().flushPendingSaveSynchronously()).toBe(true);
    await store.getState().flushPendingSave();
    const before = storage.dump();
    const set = vi.spyOn(storage, 'setItem');
    const remove = vi.spyOn(storage, 'removeItem');
    await inspect(repository);
    expect(set).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(storage.dump()).toEqual(before);
  });

  it('R3-1-AC-22 memory repository excludes deleted projects', async () => {
    const { audio, store, repository } = await memoryHarness();
    const a = await storeByte(audio, 1);
    const b = await storeByte(audio, 2);
    await openProject(store, projectWith([a], 'r3-memory-x'));
    await openProject(store, projectWith([b], 'r3-memory-y'));
    expect(await store.getState().deleteProject('r3-memory-y')).toBe(true);
    const result = await inspect(repository);
    expect(result.complete).toBe(true);
    expect(reachable(result).has(a.checksumSha256)).toBe(true);
    expect(reachable(result).has(b.checksumSha256)).toBe(false);
  });
});

describe('R3-1 C. activity, presence, lock port', () => {
  it('R3-1-AC-23 activity release is idempotent and epoch is monotonic', () => {
    const before = audioAssetActivityEpoch();
    const release = beginAudioAssetActivity('export');
    expect(activeAudioAssetActivities()).toContain('export');
    expect(audioAssetActivityEpoch()).toBe(before + 1);
    release();
    expect(activeAudioAssetActivities()).toEqual([]);
    release();
    expect(activeAudioAssetActivities()).toEqual([]);
    expect(audioAssetActivityEpoch()).toBeGreaterThanOrEqual(before + 1);
  });

  it('R3-1-AC-24 storeAudioAssetBytes holds the asset-store activity', async () => {
    const inner = memoryAudio();
    for (const outcome of ['resolve', 'reject'] as const) {
      const gate = deferred();
      const store = vi.fn(async (...args: Parameters<AudioAssetRepository['store']>) => {
        await gate.promise;
        return inner.store(...args);
      });
      const wrapper: AudioAssetRepository = {
        kind: 'memory',
        store,
        read: (...args) => inner.read(...args),
        verify: (...args) => inner.verify(...args),
      };
      const before = audioAssetActivityEpoch();
      const pending = storeAudioAssetBytes(wrapper, new Uint8Array([9]));
      const settled = pending.then(() => 'resolve', () => 'reject');
      await vi.waitFor(() => expect(store).toHaveBeenCalled());
      expect(activeAudioAssetActivities()).toContain('asset-store');
      if (outcome === 'resolve') gate.resolve();
      else gate.reject(new Error('store failed'));
      await expect(settled).resolves.toBe(outcome);
      expect(activeAudioAssetActivities()).toEqual([]);
      expect(audioAssetActivityEpoch()).toBeGreaterThan(before);
    }
  });

  it('R3-1-AC-25 importStudioAudioTrack holds the audio-lease activity', async () => {
    const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    // The import action uses the app store singleton, so load a fresh module graph
    // after localStorage exists. The activity registry must come from the same graph.
    vi.resetModules();
    try {
      const { installLocalStorage } = await import('../localStorageStub');
      installLocalStorage();
      const { useStore } = await import('../../src/state/store');
      const { importStudioAudioTrack } = await import('../../src/state/audioTrackActions');
      const activity = await import('../../src/platform/audioAssetActivity');
      expect(await useStore.getState().createNewProject('R3-1 audio lease')).toBe(true);

      const bytes = new Uint8Array([82, 73, 70, 70, 1, 2, 3, 4]);
      const descriptor: SourceAudioDescriptor = {
        format: 'wav',
        mimeType: 'audio/wav',
        sampleRate: 48_000,
        channelCount: 1,
        decodeChannelCountUpperBound: 1,
        containerDurationSeconds: 2,
        decodeDurationSeconds: 2,
      };
      const canonical: CanonicalAudioAssetResult = {
        sampleRate: 48_000,
        channelCount: 1,
        frameCount: 96_000,
        byteLength: bytes.byteLength,
        requiresResample: false,
        bytes,
      };

      for (const outcome of ['complete', 'fail'] as const) {
        const gate = deferred();
        const canonicalize = vi.fn(async () => {
          await gate.promise;
          return canonical;
        });
        expect(activity.activeAudioAssetActivities()).toEqual([]);
        const pending = importStudioAudioTrack(
          {
            fileName: 'reference take.wav',
            blob: new Blob([bytes], { type: 'audio/wav' }),
            byteLength: bytes.byteLength,
            descriptor,
            trackName: `Reference ${outcome}`,
          },
          {
            repository: memoryAudio(),
            decodeSource: async () => ({}) as AudioBuffer,
            canonicalize,
            createAssetId: () => `asset-r3-lease-${outcome}`,
          },
        );
        await vi.waitFor(() => expect(canonicalize).toHaveBeenCalled());
        expect(activity.activeAudioAssetActivities()).toContain('audio-lease');
        if (outcome === 'complete') gate.resolve();
        else gate.reject(new Error('canonicalize failed'));
        await expect(pending).resolves.toMatchObject({ ok: outcome === 'complete' });
        expect(activity.activeAudioAssetActivities()).toEqual([]);
      }
      await useStore.getState().flushPendingSave();
    } finally {
      if (originalStorage) Object.defineProperty(globalThis, 'localStorage', originalStorage);
      else Reflect.deleteProperty(globalThis, 'localStorage');
    }
  });

  it('R3-1-AC-26lock port is null without usable Web Locks', () => {
    expect(createWebLocksOrphanGcLockPort(null)).toBeNull();
    expect(createWebLocksOrphanGcLockPort({ request: vi.fn() } as unknown as LockManager)).toBeNull();
  });

  it('R3-1-AC-27 lock port requests an exclusive ifAvailable lock', async () => {
    let grant: unknown = null;
    const request = vi.fn(
      async (_name: string, _options: unknown, callback: (lock: unknown) => Promise<unknown>) =>
        callback(grant),
    );
    const port = createWebLocksOrphanGcLockPort({ request, query: vi.fn() } as unknown as LockManager);
    expect(port).not.toBeNull();
    const callback = vi.fn(async () => 42);
    await expect(port!.runExclusive(callback)).resolves.toEqual({ acquired: false });
    expect(callback).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledWith(
      AUDIO_ASSET_GC_LOCK_NAME,
      { mode: 'exclusive', ifAvailable: true },
      expect.any(Function),
    );
    grant = { name: AUDIO_ASSET_GC_LOCK_NAME, mode: 'exclusive' };
    await expect(port!.runExclusive(callback)).resolves.toEqual({ acquired: true, value: 42 });
  });

  it('R3-1-AC-28 countOtherTabs counts distinct foreign presence clients', async () => {
    const gc = { name: AUDIO_ASSET_GC_LOCK_NAME, clientId: 'me', mode: 'exclusive' };
    const presence = (clientId: string) => ({
      name: WEB_TAB_PRESENCE_LOCK_NAME,
      clientId,
      mode: 'shared',
    });
    let snapshot = {
      held: [gc, presence('me'), presence('other')],
      pending: [presence('third'), { name: 'unrelated', clientId: 'x', mode: 'shared' }],
    };
    const port = createWebLocksOrphanGcLockPort({
      request: async (_n: string, _o: unknown, callback: (lock: unknown) => Promise<unknown>) =>
        callback(gc),
      query: async () => snapshot,
    } as unknown as LockManager);
    await expect(port!.runExclusive((s) => s.countOtherTabs())).resolves.toEqual({
      acquired: true,
      value: 2,
    });
    snapshot = { held: [gc, presence('me')], pending: [] };
    await expect(port!.runExclusive((s) => s.countOtherTabs())).resolves.toEqual({
      acquired: true,
      value: 0,
    });
  });

  it('R3-1-AC-29 presence registers once and never releases', async () => {
    const held: Promise<unknown>[] = [];
    const request = vi.fn((_name: string, _options: unknown, callback: () => Promise<unknown>) => {
      const result = callback();
      held.push(result);
      return result;
    });
    const locks = { request, query: vi.fn() } as unknown as LockManager;
    registerWebTabPresence(locks);
    registerWebTabPresence(locks);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(
      WEB_TAB_PRESENCE_LOCK_NAME,
      { mode: 'shared' },
      expect.any(Function),
    );
    await vi.waitFor(() => expect(held).toHaveLength(1));
    const marker = new Promise((resolve) => setTimeout(() => resolve('still-pending'), 10));
    await expect(Promise.race([held[0]!, marker])).resolves.toBe('still-pending');

    __resetWebTabPresenceForTest();
    const noQuery = vi.fn();
    expect(() => registerWebTabPresence({ request: noQuery } as unknown as LockManager)).not.toThrow();
    expect(() => registerWebTabPresence(null)).not.toThrow();
    expect(noQuery).not.toHaveBeenCalled();
  });
});

describe('R3-1 D. runExclusiveStorageMaintenance', () => {
  it('R3-1-AC-30 holds busy during the operation without touching project state', async () => {
    const { store } = await localHarness();
    const { project, past, future, persistenceNotice } = store.getState();
    const gate = deferred<string>();
    const pending = store.getState().runExclusiveStorageMaintenance(() => gate.promise);
    expect(store.getState().projectOperationBusy).toBe(true);
    gate.resolve('done');
    await expect(pending).resolves.toEqual({ ran: true, value: 'done' });
    expect(store.getState().projectOperationBusy).toBe(false);
    expect(store.getState().project).toBe(project);
    expect(store.getState().past).toBe(past);
    expect(store.getState().future).toBe(future);
    expect(store.getState().persistenceNotice).toBe(persistenceNotice);
  });

  it('R3-1-AC-31 each gate refuses without running the operation', async () => {
    for (const [reason, arrange] of STORE_GATES) {
      const { store } = await localHarness();
      arrange(store);
      const busy = store.getState().projectOperationBusy;
      const operation = vi.fn(async () => 1);
      await expect(store.getState().runExclusiveStorageMaintenance(operation)).resolves.toEqual({
        ran: false,
        reason,
      });
      expect(operation).not.toHaveBeenCalled();
      expect(store.getState().projectOperationBusy).toBe(busy);
    }
  });

  it('R3-1-AC-32 a rejecting operation propagates and releases busy', async () => {
    const { store } = await localHarness();
    const error = new Error('x');
    await expect(
      store.getState().runExclusiveStorageMaintenance(async () => {
        throw error;
      }),
    ).rejects.toBe(error);
    expect(store.getState().projectOperationBusy).toBe(false);
  });

  it('R3-1-AC-33 refuses when the pending save cannot settle', async () => {
    const { store, storage } = await localHarness();
    await openProject(store, projectWith([]));
    storage.failSet = () => true;
    store.getState().setTitle('cannot be saved');
    const operation = vi.fn(async () => 1);
    await expect(store.getState().runExclusiveStorageMaintenance(operation)).resolves.toEqual({
      ran: false,
      reason: 'save-unsettled',
    });
    expect(operation).not.toHaveBeenCalled();
    expect(store.getState().projectOperationBusy).toBe(false);
  });

  it('R3-1-AC-34 undo and edits are rejected while the operation runs', async () => {
    const { store } = await localHarness();
    store.getState().setTitle('undoable');
    await store.getState().flushPendingSave();
    await store.getState().runExclusiveStorageMaintenance(async () => {
      const { project, past, future } = store.getState();
      store.getState().undo();
      store.getState().setTitle('blocked');
      expect(store.getState().project).toBe(project);
      expect(store.getState().past).toBe(past);
      expect(store.getState().future).toBe(future);
    });
  });

  it('R3-1-AC-35 re-entrant maintenance is refused', async () => {
    const { store } = await localHarness();
    const outer = await store
      .getState()
      .runExclusiveStorageMaintenance(() =>
        store.getState().runExclusiveStorageMaintenance(async () => 1),
      );
    expect(outer).toEqual({ ran: true, value: { ran: false, reason: 'project-busy' } });
  });
});

describe('R3-1 E. preview reachability', () => {
  it('R3-1-AC-36 nothing stored yields an empty ready preview', async () => {
    const { deps } = await localHarness();
    await expect(previewOrphanAudioGc(deps())).resolves.toEqual({
      status: 'ready',
      candidates: [],
      totalBytes: 0,
      storedCount: 0,
      reachableStoredCount: 0,
    });
  });

  it('R3-1-AC-37 previews orphans without deleting', async () => {
    const { audio, deps, orphans } = await oneReferencedTwoOrphans();
    const remove = vi.spyOn(audio, 'deleteByChecksum');
    const preview = ready(await previewOrphanAudioGc(deps()));
    expect(preview.candidates).toEqual(orphans);
    expect(preview.totalBytes).toBe(totalBytes(orphans));
    expect(preview.storedCount).toBe(3);
    expect(preview.reachableStoredCount).toBe(1);
    expect(remove).not.toHaveBeenCalled();
    expect(await listed(audio)).toHaveLength(3);
  });

  it('R3-1-AC-38 past history is reachable', async () => {
    const { store, deps, b, c } = await oneReferencedTwoOrphans();
    store.setState({ past: [projectWith([b])] });
    await expect(previewChecksums(deps())).resolves.toEqual([c.checksumSha256]);
  });

  it('R3-1-AC-39 redo history is reachable', async () => {
    const { store, deps, b, c } = await oneReferencedTwoOrphans();
    store.setState({ future: [projectWith([c])] });
    await expect(previewChecksums(deps())).resolves.toEqual([b.checksumSha256]);
  });

  it('R3-1-AC-40 every snapshot source protects its assets', async () => {
    const sources: readonly RetainedSnapshotSource[] = [
      'head-generation',
      'retained-generation',
      'recovery-journal',
      'legacy-mirror',
    ];
    for (const source of sources) {
      const { repository, store, deps, b, c } = await oneReferencedTwoOrphans();
      vi.spyOn(repository, 'inspectRetainedSnapshots').mockResolvedValue({
        complete: true,
        snapshots: [{ projectId: store.getState().project.id, source, project: projectWith([b]) }],
        problems: [],
      });
      await expect(previewChecksums(deps()), source).resolves.toEqual([c.checksumSha256]);
    }
  });

  it('R3-1-AC-41 other projects snapshots protect their assets', async () => {
    const { repository, deps, b, c } = await oneReferencedTwoOrphans();
    vi.spyOn(repository, 'inspectRetainedSnapshots').mockResolvedValue({
      complete: true,
      snapshots: [
        {
          projectId: 'r3-another',
          source: 'head-generation',
          project: projectWith([b], 'r3-another'),
        },
      ],
      problems: [],
    });
    await expect(previewChecksums(deps())).resolves.toEqual([c.checksumSha256]);
  });

  it('R3-1-AC-42 unused assets listed in the project are kept', async () => {
    const { store, deps, a, b, c } = await oneReferencedTwoOrphans();
    setMemoryProject(store, [a, b]);
    await expect(previewChecksums(deps())).resolves.toEqual([c.checksumSha256]);
  });

  it('R3-1-AC-43 unresolved assets do not break the preview', async () => {
    const { store, deps } = await oneReferencedTwoOrphans();
    const base = store.getState().project;
    const unresolved = {
      ...base.audioAssets[0]!,
      id: 'asset-unresolved',
      availability: 'unresolved',
    } as unknown as (typeof base.audioAssets)[number];
    store.setState({ project: { ...base, audioAssets: [...base.audioAssets, unresolved] } });
    expect((await previewOrphanAudioGc(deps())).status).toBe('ready');
  });

  it('R3-1-AC-44 generations and memory are reachable with a real repository', async () => {
    const { deps, d } = await generationsHarness();
    await expect(previewChecksums(deps())).resolves.toEqual([d.checksumSha256]);
  });
});

describe('R3-1 F. fail-closed', () => {
  async function orphanHarness() {
    const harness = await localHarness();
    const d = await storeByte(harness.audio, 4);
    const inspectSpy = vi.spyOn(harness.repository, 'inspectRetainedSnapshots');
    const list = vi.spyOn(harness.audio, 'listStoredAssets');
    const remove = vi.spyOn(harness.audio, 'deleteByChecksum');
    return { ...harness, d, inspectSpy, list, remove };
  }

  async function expectBoth(
    deps: OrphanAudioGcDependencies,
    d: AudioAssetReference,
    expected: Readonly<{ status: 'refused' | 'failed'; reason: string }>,
  ) {
    await expect(previewOrphanAudioGc(deps)).resolves.toMatchObject(expected);
    await expect(
      executeOrphanAudioGc({ confirmedChecksums: [d.checksumSha256] }, deps),
    ).resolves.toMatchObject({ ...expected, deleted: [], freedBytes: 0 });
  }

  it('R3-1-AC-45 incomplete inspection deletes nothing', async () => {
    const { audio, deps, d, inspectSpy, remove } = await orphanHarness();
    inspectSpy.mockResolvedValue({
      complete: false,
      snapshots: [],
      problems: [{ projectId: null, code: 'read-failed' }],
    });
    await expectBoth(deps(), d, { status: 'failed', reason: 'snapshot-inspection-incomplete' });
    expect(remove).not.toHaveBeenCalled();
    expect(await listed(audio)).toEqual([d.checksumSha256]);
  });

  it('R3-1-AC-46 rejecting inspection deletes nothing', async () => {
    const { audio, deps, d, inspectSpy, remove } = await orphanHarness();
    inspectSpy.mockRejectedValue(new Error('inspection failed'));
    await expectBoth(deps(), d, { status: 'failed', reason: 'snapshot-inspection-incomplete' });
    expect(remove).not.toHaveBeenCalled();
    expect(await listed(audio)).toEqual([d.checksumSha256]);
  });

  it('R3-1-AC-47 asset listing failure deletes nothing', async () => {
    const { deps, d, list, remove } = await orphanHarness();
    list.mockRejectedValue(new AudioAssetRepositoryError('corrupt'));
    await expectBoth(deps(), d, { status: 'failed', reason: 'asset-listing-failed' });
    expect(remove).not.toHaveBeenCalled();
  });

  it('R3-1-AC-48 fenced storage is refused before any access', async () => {
    const { deps, d, inspectSpy, list, remove } = await orphanHarness();
    await expectBoth(deps({ isStorageFenced: () => true }), d, {
      status: 'refused',
      reason: 'storage-fenced',
    });
    expect(inspectSpy).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it('R3-1-AC-49 native runtime is refused without touching anything', async () => {
    const { store, deps, d, inspectSpy, list, remove } = await orphanHarness();
    const lock = fakeLockPort();
    const seen = observeBusy(store);
    await expectBoth(deps({ runtimeKind: 'native', locks: lock.port }), d, {
      status: 'refused',
      reason: 'unsupported-runtime',
    });
    expect(inspectSpy).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(lock.runExclusive).not.toHaveBeenCalled();
    expect(seen.busy).toBe(false);
  });

  it('R3-1-AC-50 missing capabilities are unsupported', async () => {
    const { audio, deps, d, remove } = await orphanHarness();
    const expected = { status: 'refused', reason: 'unsupported-runtime' } as const;
    const plain: AudioAssetRepository = {
      kind: 'memory',
      store: (...args) => audio.store(...args),
      read: (...args) => audio.read(...args),
      verify: (...args) => audio.verify(...args),
    };
    await expectBoth(deps({ audioAssets: plain }), d, expected);
    await expectBoth(deps({ projectRepository: {} as unknown as ProjectRepository }), d, expected);
    expect(remove).not.toHaveBeenCalled();
    expect(await listed(audio)).toEqual([d.checksumSha256]);
  });

  it('R3-1-AC-51 missing Web Locks is refused', async () => {
    const { audio, deps, d, remove } = await orphanHarness();
    await expectBoth(deps({ locks: null }), d, { status: 'refused', reason: 'locks-unavailable' });
    expect(remove).not.toHaveBeenCalled();
    expect(await listed(audio)).toEqual([d.checksumSha256]);
  });

  it('R3-1-AC-52 an unrelated corrupt head stops execution', async () => {
    const { storage, audio, store, deps } = await localHarness();
    await openProject(store, projectWith([], 'r3-unrelated'));
    await openProject(store, projectWith([], 'r3-current'));
    const a = await storeByte(audio, 1);
    const b = await storeByte(audio, 2);
    const c = await storeByte(audio, 3);
    const d = await storeByte(audio, 4);
    expect(await saveGeneration(store, [a], 'gen-1')).toBe(true);
    expect(await saveGeneration(store, [b], 'gen-2')).toBe(true);
    setMemoryProject(store, [c]);
    storage.setItem(projectHeadKey('r3-unrelated'), '{broken');
    await expect(
      executeOrphanAudioGc({ confirmedChecksums: [d.checksumSha256] }, deps()),
    ).resolves.toMatchObject({
      status: 'failed',
      reason: 'snapshot-inspection-incomplete',
      deleted: [],
    });
    expect(await listed(audio)).toContain(d.checksumSha256);
  });
});

describe('R3-1 G. exclusion and refusal', () => {
  it('R3-1-AC-53 store refusals surface from execute', async () => {
    const cases: [string, (store: StudioStore, storage: MapStorage) => void][] = [
      ...STORE_GATES.map(
        ([reason, arrange]) =>
          [reason, (store: StudioStore) => arrange(store)] as [
            string,
            (store: StudioStore, storage: MapStorage) => void,
          ],
      ),
      [
        'save-unsettled',
        (store, storage) => {
          storage.failSet = () => true;
          store.getState().setTitle('cannot be saved');
        },
      ],
    ];
    for (const [reason, arrange] of cases) {
      const { storage, repository, audio, store, deps } = await localHarness();
      await openProject(store, projectWith([]));
      const d = await storeByte(audio, 4);
      const inspectSpy = vi.spyOn(repository, 'inspectRetainedSnapshots');
      const list = vi.spyOn(audio, 'listStoredAssets');
      const remove = vi.spyOn(audio, 'deleteByChecksum');
      arrange(store, storage);
      await expect(
        executeOrphanAudioGc({ confirmedChecksums: [d.checksumSha256] }, deps()),
      ).resolves.toEqual({ status: 'refused', reason, deleted: [], freedBytes: 0 });
      expect(inspectSpy).not.toHaveBeenCalled();
      expect(list).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
    }
  });

  it('R3-1-AC-54 active audio work refuses the preview', async () => {
    for (const kind of ['audio-lease', 'export', 'asset-store'] as const) {
      const { store, deps } = await localHarness();
      const seen = observeBusy(store);
      const release = beginAudioAssetActivity(kind);
      await expect(previewOrphanAudioGc(deps())).resolves.toEqual({
        status: 'refused',
        reason: 'asset-activity',
      });
      expect(seen.busy).toBe(false);
      release();
    }
  });

  it('R3-1-AC-55 a held GC lock reports storage-busy', async () => {
    const { store, deps } = await localHarness();
    await expect(
      previewOrphanAudioGc(deps({ locks: fakeLockPort({ acquired: false }).port })),
    ).resolves.toEqual({ status: 'refused', reason: 'storage-busy' });
    expect(store.getState().projectOperationBusy).toBe(false);
  });

  it('R3-1-AC-56 other tabs or unknown presence are refused', async () => {
    const { repository, audio, deps } = await localHarness();
    const inspectSpy = vi.spyOn(repository, 'inspectRetainedSnapshots');
    const list = vi.spyOn(audio, 'listStoredAssets');
    await expect(
      previewOrphanAudioGc(deps({ locks: fakeLockPort({ countOtherTabs: async () => 1 }).port })),
    ).resolves.toEqual({ status: 'refused', reason: 'other-tab-open' });
    const failing = fakeLockPort({
      countOtherTabs: async () => {
        throw new Error('query failed');
      },
    });
    await expect(previewOrphanAudioGc(deps({ locks: failing.port }))).resolves.toEqual({
      status: 'refused',
      reason: 'locks-unavailable',
    });
    expect(inspectSpy).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
  });

  it('R3-1-AC-57 re-entry is refused while running', async () => {
    const { audio, deps } = await localHarness();
    const gate = deferred();
    const original = audio.listStoredAssets.bind(audio);
    const list = vi.spyOn(audio, 'listStoredAssets').mockImplementationOnce(async () => {
      await gate.promise;
      return original();
    });
    const first = previewOrphanAudioGc(deps());
    await vi.waitFor(() => expect(list).toHaveBeenCalled());
    await expect(previewOrphanAudioGc(deps())).resolves.toEqual({
      status: 'refused',
      reason: 'gc-in-progress',
    });
    expect(isOrphanAudioGcRunning()).toBe(true);
    gate.resolve();
    await expect(first).resolves.toMatchObject({ status: 'ready' });
    expect(isOrphanAudioGcRunning()).toBe(false);
    await expect(previewOrphanAudioGc(deps())).resolves.toMatchObject({ status: 'ready' });
  });

  it('R3-1-AC-58 busy and running are released on every path', async () => {
    for (const path of ['ready', 'failed', 'refused'] as const) {
      const { audio, store, deps } = await localHarness();
      const gate = deferred();
      const reached = vi.fn();
      const hold = async () => {
        reached();
        await gate.promise;
      };
      let overrides: Partial<OrphanAudioGcDependencies> = {};
      if (path === 'refused') {
        overrides = {
          locks: fakeLockPort({
            countOtherTabs: async () => {
              await hold();
              return 1;
            },
          }).port,
        };
      } else {
        const original = audio.listStoredAssets.bind(audio);
        vi.spyOn(audio, 'listStoredAssets').mockImplementation(async () => {
          await hold();
          if (path === 'failed') throw new AudioAssetRepositoryError('corrupt');
          return original();
        });
      }
      const pending = previewOrphanAudioGc(deps(overrides));
      await vi.waitFor(() => expect(reached).toHaveBeenCalled());
      expect(store.getState().projectOperationBusy).toBe(true);
      gate.resolve();
      await expect(pending).resolves.toMatchObject({ status: path });
      expect(store.getState().projectOperationBusy).toBe(false);
      expect(isOrphanAudioGcRunning()).toBe(false);
    }
  });
});

describe('R3-1 H. execution and TOCTOU', () => {
  it('R3-1-AC-59 deletes the confirmed orphans', async () => {
    const { audio, deps, a, orphans } = await oneReferencedTwoOrphans();
    const preview = ready(await previewOrphanAudioGc(deps()));
    const result = completed(
      await executeOrphanAudioGc({ confirmedChecksums: checksums(preview.candidates) }, deps()),
    );
    expect(result.deleted).toEqual(orphans);
    expect(result.freedBytes).toBe(totalBytes(orphans));
    expect(result.skippedChecksums).toEqual([]);
    expect(result.remainingOrphanCount).toBe(0);
    expect(await listed(audio)).toEqual([a.checksumSha256]);
    await expect(audio.verify(a)).resolves.not.toBe(false);
  });

  it('R3-1-AC-60 an empty confirmation deletes nothing', async () => {
    const { audio, deps } = await oneReferencedTwoOrphans();
    const remove = vi.spyOn(audio, 'deleteByChecksum');
    const result = completed(await executeOrphanAudioGc({ confirmedChecksums: [] }, deps()));
    expect(result.deleted).toEqual([]);
    expect(result.remainingOrphanCount).toBe(2);
    expect(remove).not.toHaveBeenCalled();
  });

  it('R3-1-AC-61 only the confirmed subset is deleted', async () => {
    const { audio, deps, b, c } = await oneReferencedTwoOrphans();
    const result = completed(
      await executeOrphanAudioGc({ confirmedChecksums: [b.checksumSha256] }, deps()),
    );
    expect(result.deleted).toEqual([b]);
    expect(await listed(audio)).toContain(c.checksumSha256);
    expect(result.remainingOrphanCount).toBe(1);
  });

  it('R3-1-AC-62 reachability is recomputed at execution', async () => {
    const { audio, store, deps, a, b, c } = await oneReferencedTwoOrphans();
    const preview = ready(await previewOrphanAudioGc(deps()));
    setMemoryProject(store, [a, b]);
    const result = completed(
      await executeOrphanAudioGc({ confirmedChecksums: checksums(preview.candidates) }, deps()),
    );
    expect(result.deleted).toEqual([c]);
    expect(result.skippedChecksums).toEqual([b.checksumSha256]);
    expect([...new Uint8Array(await audio.read(b))]).toEqual([2]);
  });

  it('R3-1-AC-63 orphans created after the preview are kept', async () => {
    const { audio, deps, b } = await oneReferencedTwoOrphans();
    ready(await previewOrphanAudioGc(deps()));
    const e = await storeByte(audio, 5);
    const result = completed(
      await executeOrphanAudioGc({ confirmedChecksums: [b.checksumSha256] }, deps()),
    );
    expect(result.deleted).toEqual([b]);
    expect(await listed(audio)).toContain(e.checksumSha256);
    expect(result.remainingOrphanCount).toBe(2);
  });

  it('R3-1-AC-64 reachable, unknown and malformed entries are skipped', async () => {
    const { audio, deps, a } = await oneReferencedTwoOrphans();
    const remove = vi.spyOn(audio, 'deleteByChecksum');
    const confirmed = [a.checksumSha256, 'f'.repeat(64), 'not-a-checksum'];
    const result = completed(await executeOrphanAudioGc({ confirmedChecksums: confirmed }, deps()));
    expect(result.deleted).toEqual([]);
    expect(result.skippedChecksums).toEqual([...confirmed].sort());
    expect(remove).not.toHaveBeenCalled();
    expect([...new Uint8Array(await audio.read(a))]).toEqual([1]);
  });

  async function expectStopAfterFirst(
    harness: Awaited<ReturnType<typeof threeOrphans>>,
    hook: () => void,
    overrides: Partial<OrphanAudioGcDependencies> = {},
  ) {
    const remove = afterFirstDelete(harness.audio, hook);
    const result = await executeOrphanAudioGc(
      { confirmedChecksums: checksums(harness.orphans) },
      harness.deps(overrides),
    );
    expect(result).toEqual({
      status: 'failed',
      reason: 'concurrent-change',
      deleted: [harness.orphans[0]],
      freedBytes: harness.orphans[0]!.byteLength,
    });
    expect(remove).toHaveBeenCalledTimes(1);
  }

  it('R3-1-AC-65 new asset activity stops deletion', async () => {
    const harness = await threeOrphans();
    await expectStopAfterFirst(harness, () => beginAudioAssetActivity('asset-store')());
  });

  it('R3-1-AC-66 a storage fence stops deletion', async () => {
    const harness = await threeOrphans();
    let fenced = false;
    await expectStopAfterFirst(
      harness,
      () => {
        fenced = true;
      },
      { isStorageFenced: () => fenced },
    );
  });

  it('R3-1-AC-67 a history change stops deletion', async () => {
    const harness = await threeOrphans();
    await expectStopAfterFirst(harness, () => {
      harness.store.setState({ past: [...harness.store.getState().past] });
    });
  });

  it('R3-1-AC-68 a delete failure stops and reports progress', async () => {
    const { audio, store, deps, orphans } = await threeOrphans();
    const original = audio.deleteByChecksum.bind(audio);
    const remove = vi
      .spyOn(audio, 'deleteByChecksum')
      .mockImplementationOnce(original)
      .mockRejectedValueOnce(new Error('delete failed'));
    const result = await executeOrphanAudioGc(
      { confirmedChecksums: checksums(orphans) },
      deps(),
    );
    expect(result).toMatchObject({
      status: 'failed',
      reason: 'delete-failed',
      deleted: [orphans[0]],
    });
    expect(remove).toHaveBeenCalledTimes(2);
    expect(store.getState().projectOperationBusy).toBe(false);
    expect(isOrphanAudioGcRunning()).toBe(false);
  });

  it('R3-1-AC-69 an already missing target is skipped', async () => {
    const { audio, deps, b } = await oneReferencedTwoOrphans();
    vi.spyOn(audio, 'deleteByChecksum').mockResolvedValue(false);
    const result = completed(
      await executeOrphanAudioGc({ confirmedChecksums: [b.checksumSha256] }, deps()),
    );
    expect(result.deleted).toEqual([]);
    expect(result.skippedChecksums).toEqual([b.checksumSha256]);
  });

  it('R3-1-AC-70 execution leaves project state and storage unchanged', async () => {
    const { storage, store, deps, d } = await generationsHarness();
    const { project, past, future } = store.getState();
    const before = storage.dump();
    const result = completed(
      await executeOrphanAudioGc({ confirmedChecksums: [d.checksumSha256] }, deps()),
    );
    expect(result.deleted).toEqual([d]);
    expect(store.getState().project).toBe(project);
    expect(store.getState().past).toBe(past);
    expect(store.getState().future).toBe(future);
    expect(storage.dump()).toEqual(before);
  });

  it('R3-1-AC-71 unexpected errors never reject', async () => {
    const { repository, audio, store } = await localHarness();
    const deps = dependencies(store, repository, audio, {
      store: {
        getState: () => {
          throw new Error('boom');
        },
      },
    });
    await expect(previewOrphanAudioGc(deps)).resolves.toEqual({
      status: 'failed',
      reason: 'unexpected',
    });
    await expect(executeOrphanAudioGc({ confirmedChecksums: [] }, deps)).resolves.toMatchObject({
      status: 'failed',
      reason: 'unexpected',
      deleted: [],
    });
  });

  it('R3-1-AC-72 deletes in ascending checksum order', async () => {
    const { audio, deps, orphans } = await threeOrphans();
    const remove = vi.spyOn(audio, 'deleteByChecksum');
    completed(
      await executeOrphanAudioGc(
        { confirmedChecksums: checksums(orphans).reverse() },
        deps(),
      ),
    );
    expect(remove.mock.calls.map(([checksum]) => checksum)).toEqual(checksums(orphans));
  });
});

const SOURCE_ROOT = fileURLToPath(new URL('../../src', import.meta.url));

function sourceFiles(directory: string = SOURCE_ROOT): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

function importersOf(moduleName: string): string[] {
  const pattern = new RegExp(
    `(?:\\bfrom\\s*|\\bimport\\s*\\(\\s*|\\bimport\\s+)['"][^'"]*/${moduleName}(?:\\.tsx?)?['"]`,
  );
  return sourceFiles()
    .filter((path) => pattern.test(readFileSync(path, 'utf8')))
    .map((path) => relative(SOURCE_ROOT, path).split(sep).join('/'));
}

describe('R3-1 J. static and regression', () => {
  it('R3-1-AC-88 GC modules are reachable only from the project menu', () => {
    const gcImporters = importersOf('orphanAudioGc');
    expect(gcImporters.length).toBeGreaterThan(0);
    expect(gcImporters.filter((path) => !path.startsWith('features/projectMenu/'))).toEqual([]);
    expect(importersOf('OrphanAudioCleanupSection').map((path) => basename(path))).toEqual([
      'ProjectMenuContent.tsx',
    ]);
  });

  it('R3-1-AC-89 new modules contain no network access', () => {
    const names = [
      'orphanAudioGc.ts',
      'OrphanAudioCleanupSection.tsx',
      'audioAssetActivity.ts',
      'webTabPresence.ts',
    ];
    const paths = sourceFiles().filter((path) => names.includes(basename(path)));
    expect(paths).toHaveLength(names.length);
    for (const path of paths) {
      const source = readFileSync(path, 'utf8');
      for (const token of [
        'fetch(',
        'XMLHttpRequest',
        'WebSocket',
        'sendBeacon',
        'http://',
        'https://',
      ]) {
        expect(source.includes(token), `${basename(path)}: ${token}`).toBe(false);
      }
    }
  });

  it('R3-1-AC-90 schema and database constants are unchanged', () => {
    expect(CURRENT_SCHEMA_VERSION).toBe(13);
    expect(AUDIO_ASSET_DATABASE_NAME).toBe('compose-tutor-studio-audio-assets-v1');
    expect(AUDIO_ASSET_OBJECT_STORE).toBe('assets');
  });
});
