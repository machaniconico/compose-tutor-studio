import { decodeProject } from '@cts/project-model';
import { canInspectRetainedSnapshots, type ProjectRepository, type RetainedSnapshotInspectionCapability } from '@cts/project-persistence';
import { useStore, type StorageMaintenanceRefusal, type StudioStore } from '../state/store';
import { collectReachableAssetChecksums, pruneOrphanWebAudioAssets } from './assetPool';
import {
  activeAudioAssetActivities, audioAssetActivityEpoch, type AudioAssetActivityKind,
} from './audioAssetActivity';
import {
  AUDIO_ASSET_GC_LOCK_NAME, supportsAudioAssetGc, type AudioAssetReference, type AudioAssetRepository,
  type AudioAssetGcCapability,
} from './audioAssetRepository';
import { areRendererStorageWritesFenced } from './rendererStorageFence';
import { studioRuntime } from './runtime';
import { WEB_TAB_PRESENCE_LOCK_NAME } from './webTabPresence';

export type OrphanGcLockSession = Readonly<{ countOtherTabs(): Promise<number> }>;
export type OrphanGcLockPort = Readonly<{
  runExclusive<T>(
    callback: (session: OrphanGcLockSession) => Promise<T>,
  ): Promise<Readonly<{ acquired: true; value: T }> | Readonly<{ acquired: false }>>;
}>;
export function createWebLocksOrphanGcLockPort(
  locks: LockManager | null | undefined,
): OrphanGcLockPort | null {
  if (typeof locks?.query !== 'function') return null;
  return {
    async runExclusive(callback) {
      return locks.request(AUDIO_ASSET_GC_LOCK_NAME, { mode: 'exclusive', ifAvailable: true }, async lock => {
        if (!lock) return { acquired: false } as const;
        const value = await callback({
          async countOtherTabs() {
            const { held = [], pending = [] } = await locks.query();
            const self = held.find(item => item.name === AUDIO_ASSET_GC_LOCK_NAME)?.clientId;
            if (!self) throw new Error('Missing GC lock owner');
            return new Set([...held, ...pending]
              .filter(item => item.name === WEB_TAB_PRESENCE_LOCK_NAME && item.clientId !== self)
              .map(item => item.clientId)).size;
          },
        });
        return { acquired: true, value } as const;
      });
    },
  };
}

export type OrphanAudioGcRefusal =
  | 'unsupported-runtime' | 'storage-fenced' | 'locks-unavailable' | 'gc-in-progress'
  | 'asset-activity' | 'storage-busy' | 'other-tab-open' | StorageMaintenanceRefusal;
export type OrphanAudioGcFailure =
  | 'snapshot-inspection-incomplete' | 'asset-listing-failed'
  | 'concurrent-change' | 'delete-failed' | 'unexpected';

export type OrphanAudioGcPreview =
  | Readonly<{ status: 'ready'; candidates: readonly AudioAssetReference[]; totalBytes: number;
               storedCount: number; reachableStoredCount: number }>
  | Readonly<{ status: 'refused'; reason: OrphanAudioGcRefusal }>
  | Readonly<{ status: 'failed'; reason: OrphanAudioGcFailure }>;

export type OrphanAudioGcExecution =
  | Readonly<{ status: 'completed'; deleted: readonly AudioAssetReference[]; freedBytes: number;
               skippedChecksums: readonly string[]; remainingOrphanCount: number }>
  | Readonly<{ status: 'refused'; reason: OrphanAudioGcRefusal; deleted: readonly []; freedBytes: 0 }>
  | Readonly<{ status: 'failed'; reason: OrphanAudioGcFailure;
               deleted: readonly AudioAssetReference[]; freedBytes: number }>;

export type OrphanAudioGcRequest = Readonly<{ confirmedChecksums: readonly string[] }>;

export type OrphanAudioGcDependencies = Readonly<{
  runtimeKind: 'web' | 'native';
  store: Pick<StudioStore, 'getState'>;
  projectRepository: ProjectRepository;
  audioAssets: AudioAssetRepository;
  locks: OrphanGcLockPort | null;
  isStorageFenced: () => boolean;
  activity: Readonly<{ active(): readonly AudioAssetActivityKind[]; epoch(): number }>;
}>;

export function defaultOrphanAudioGcDependencies(): OrphanAudioGcDependencies {
  return {
    runtimeKind: studioRuntime.kind,
    store: useStore,
    projectRepository: studioRuntime.repository,
    audioAssets: studioRuntime.audioAssets,
    locks: studioRuntime.kind === 'web' ? createWebLocksOrphanGcLockPort(globalThis.navigator?.locks) : null,
    isStorageFenced: areRendererStorageWritesFenced,
    activity: { active: activeAudioAssetActivities, epoch: audioAssetActivityEpoch },
  };
}

let running = false;
export function isOrphanAudioGcRunning(): boolean {
  return running;
}

export function __resetOrphanAudioGcForTest(): void {
  running = false;
}

const refused = (reason: OrphanAudioGcRefusal) => ({ status: 'refused', reason } as const);
const failed = (reason: OrphanAudioGcFailure) => ({ status: 'failed', reason } as const);
const sumBytes = (assets: readonly AudioAssetReference[]) =>
  assets.reduce((sum, asset) => sum + asset.byteLength, 0);

type ScanResult = OrphanAudioGcPreview | Extract<OrphanAudioGcExecution, { status: 'completed' }>;

async function scanUnderLock(
  { store, activity, isStorageFenced }: OrphanAudioGcDependencies,
  session: OrphanGcLockSession,
  projectRepository: RetainedSnapshotInspectionCapability,
  audioAssets: AudioAssetGcCapability,
  deleted: AudioAssetReference[],
  request?: OrphanAudioGcRequest,
): Promise<ScanResult> {
  try {
    if (await session.countOtherTabs() > 0) return refused('other-tab-open');
  } catch {
    return refused('locks-unavailable');
  }

  const epoch = activity.epoch();
  const { project, past, future } = store.getState();
  if (activity.active().length) return refused('asset-activity');
  let inspection;
  try {
    inspection = await projectRepository.inspectRetainedSnapshots();
    if (!inspection.complete) return failed('snapshot-inspection-incomplete');
  } catch {
    return failed('snapshot-inspection-incomplete');
  }
  let stored;
  try {
    stored = await audioAssets.listStoredAssets();
  } catch {
    return failed('asset-listing-failed');
  }
  const evidence = [
    project, ...past, ...future, ...inspection.snapshots.map(snapshot => snapshot.project),
  ];
  if (request && evidence.some(item => !decodeProject(item).ok)) return failed('snapshot-inspection-incomplete');
  const reachable = collectReachableAssetChecksums(evidence);
  const candidates = stored.filter(asset => !reachable.has(asset.checksumSha256))
    .sort((a, b) => a.checksumSha256.localeCompare(b.checksumSha256));
  if (!request) {
    return {
      status: 'ready', candidates, totalBytes: sumBytes(candidates),
      storedCount: stored.length, reachableStoredCount: stored.length - candidates.length,
    };
  }

  const skipped = new Set(request.confirmedChecksums);
  const targets = new Map(candidates.filter(asset => skipped.has(asset.checksumSha256))
    .map(asset => [asset.checksumSha256, asset]));
  const changed = new Error('concurrent-change');
  const deleteFailed = new Error('delete-failed');
  try {
    await pruneOrphanWebAudioAssets([...targets.keys()], reachable, async checksum => {
      const state = store.getState();
      if (isStorageFenced() || epoch !== activity.epoch() || activity.active().length ||
        state.project !== project || state.past !== past || state.future !== future ||
        state.localDataErase.phase !== 'idle') throw changed;
      // The helper counts attempted deletes. Only count committed removals here.
      try {
        if (await audioAssets.deleteByChecksum(checksum)) {
          deleted.push(targets.get(checksum)!);
          skipped.delete(checksum);
        }
      } catch {
        throw deleteFailed;
      }
    });
  } catch (error) {
    if (error === changed) return failed('concurrent-change');
    if (error === deleteFailed) return failed('delete-failed');
    throw error;
  }
  return {
    status: 'completed', deleted, freedBytes: sumBytes(deleted),
    skippedChecksums: [...skipped].sort(), remainingOrphanCount: candidates.length - targets.size,
  };
}

async function scan(
  dependencies: OrphanAudioGcDependencies | undefined,
  deleted: AudioAssetReference[],
  request?: OrphanAudioGcRequest,
): Promise<ScanResult> {
  try {
    const deps = dependencies ?? defaultOrphanAudioGcDependencies();
    if (deps.runtimeKind !== 'web') return refused('unsupported-runtime');
    const { audioAssets, projectRepository, activity, locks, store, isStorageFenced } = deps;
    if (!supportsAudioAssetGc(audioAssets) || !canInspectRetainedSnapshots(projectRepository)) {
      return refused('unsupported-runtime');
    }
    if (isStorageFenced()) return refused('storage-fenced');
    if (!locks) return refused('locks-unavailable');
    if (running) return refused('gc-in-progress');
    if (activity.active().length) return refused('asset-activity');

    running = true;
    try {
      const outcome = await store.getState().runExclusiveStorageMaintenance(async () => {
        const lock = await locks.runExclusive(session =>
          scanUnderLock(deps, session, projectRepository, audioAssets, deleted, request));
        return lock.acquired ? lock.value : refused('storage-busy');
      });
      return outcome.ran ? outcome.value : refused(outcome.reason);
    } finally {
      running = false;
    }
  } catch {
    return failed('unexpected');
  }
}

export async function previewOrphanAudioGc(
  dependencies?: OrphanAudioGcDependencies,
): Promise<OrphanAudioGcPreview> {
  const result = await scan(dependencies, []);
  return result.status === 'completed' ? failed('unexpected') : result;
}

export async function executeOrphanAudioGc(
  request: OrphanAudioGcRequest, dependencies?: OrphanAudioGcDependencies,
): Promise<OrphanAudioGcExecution> {
  const deleted: AudioAssetReference[] = [];
  const result = await scan(dependencies, deleted, request);
  if (result.status === 'completed') return result;
  if (result.status === 'refused') return { ...result, deleted: [], freedBytes: 0 };
  return {
    status: 'failed', reason: result.status === 'failed' ? result.reason : 'unexpected',
    deleted, freedBytes: sumBytes(deleted),
  };
}
