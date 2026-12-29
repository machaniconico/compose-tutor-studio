import { storedClips } from '@cts/project-model';
import type { AudioAsset, Project } from '@cts/project-model';

export type ProjectAssetSummary = Readonly<{
  asset: AudioAsset;
  clipRefCount: number;
  takeRefCount: number;
  cellRefCount: number;
  totalRefCount: number;
  durationSeconds: number;
  byteLength: number;
  unused: boolean;
}>;

/** Inspect all AudioAssets in a project with reference counts and unused status. */
export function summarizeProjectAssets(project: Project): ProjectAssetSummary[] {
  const clipCounts = new Map<string, number>();
  const samplerCounts = new Map<string, number>();
  const cellCounts = new Map<string, number>();
  for (const c of project.liveLoopGrid.cells) {
    if ('audioAssetId' in c) cellCounts.set(c.audioAssetId, (cellCounts.get(c.audioAssetId) ?? 0) + 1);
  }
  const takeCounts = new Map<string, number>();

  for (const track of project.tracks) {
    if (track.sampler) {
      const id = track.sampler.audioAssetId;
      samplerCounts.set(id, (samplerCounts.get(id) ?? 0) + 1);
    }
  }
  for (const clip of storedClips(project)) {
    if (clip.type === 'audio' && clip.audioAssetId) {
      clipCounts.set(clip.audioAssetId, (clipCounts.get(clip.audioAssetId) ?? 0) + 1);
    }
  }
  for (const folder of project.audioTakeFolders) {
    for (const take of folder.takes) {
      takeCounts.set(take.audioAssetId, (takeCounts.get(take.audioAssetId) ?? 0) + 1);
    }
  }

  return project.audioAssets.map((asset) => {
    const clipRefCount = clipCounts.get(asset.id) ?? 0;
    const takeRefCount = takeCounts.get(asset.id) ?? 0;
    const cellRefCount = cellCounts.get(asset.id) ?? 0;
    const totalRefCount = cellRefCount + clipRefCount + takeRefCount + (samplerCounts.get(asset.id) ?? 0);
    const durationSeconds = asset.availability === 'ready' && asset.sampleRate > 0
      ? asset.frameCount / asset.sampleRate
      : 0;
    const byteLength = asset.availability === 'ready' ? asset.byteLength : 0;
    return {
      asset,
      clipRefCount,
      takeRefCount,
      cellRefCount,
      totalRefCount,
      durationSeconds,
      byteLength,
      unused: totalRefCount === 0,
    };
  });
}

/**
 * Collect every ready AudioAsset SHA-256 checksum reachable from all retained
 * project generations and crash recovery drafts.
 */
export function collectReachableAssetChecksums(
  retainedSnapshots: readonly Project[],
): Set<string> {
  const reachable = new Set<string>();
  for (const project of retainedSnapshots) {
    for (const asset of project.audioAssets) {
      if (asset.availability === 'ready' && asset.checksumSha256) {
        reachable.add(asset.checksumSha256);
      }
    }
  }
  return reachable;
}

export type OrphanGcResult = Readonly<{
  inspectedCount: number;
  deletedChecksums: readonly string[];
  retainedCount: number;
}>;

/**
 * Generation-aware Web IndexedDB orphan GC: deletes only stored binary objects
 * that are NOT referenced by any retained project generation or crash draft.
 */
export async function pruneOrphanWebAudioAssets(
  storedChecksums: readonly string[],
  reachableChecksums: ReadonlySet<string>,
  deleteByChecksum: (checksum: string) => Promise<void>,
): Promise<OrphanGcResult> {
  const deleted: string[] = [];
  for (const checksum of storedChecksums) {
    if (!reachableChecksums.has(checksum)) {
      await deleteByChecksum(checksum);
      deleted.push(checksum);
    }
  }
  return {
    inspectedCount: storedChecksums.length,
    deletedChecksums: deleted,
    retainedCount: storedChecksums.length - deleted.length,
  };
}
