import { makeId } from './ids';
import { compileMusicalTime, secondsBetweenBeats } from './time';
import type { AudioClip, Project } from './types';

/**
 * Flatten an AudioTakeFolder's active compSegments into ordinary non-destructive
 * AudioClips on the same Audio Track, removing the folder in one immutable update.
 */
export function flattenAudioTakeFolder(
  project: Project,
  folderId: string,
): Project | null {
  const folder = project.audioTakeFolders.find((f) => f.id === folderId);
  if (!folder) return null;
  const track = project.tracks.find((t) => t.id === folder.trackId && t.type === 'audio');
  if (!track) return null;

  const takesById = new Map(folder.takes.map((t) => [t.id, t]));
  const readyAssets = new Map(
    project.audioAssets
      .filter((a) => a.availability === 'ready')
      .map((a) => [a.id, a]),
  );
  const mt = compileMusicalTime(project);
  const flattenedClips: AudioClip[] = [];

  for (const segment of folder.compSegments) {
    const take = takesById.get(segment.takeId);
    if (!take) continue;
    const asset = readyAssets.get(take.audioAssetId);
    if (!asset) continue;

    const segStartBeat = folder.startBeat + segment.offsetBeats;
    const segEndBeat = segStartBeat + segment.lengthBeats;
    const takeStartBeat = folder.startBeat + take.offsetBeats;
    const deltaSeconds = Math.max(0, secondsBetweenBeats(mt, takeStartBeat, segStartBeat));
    const segDurationSeconds = Math.max(0, secondsBetweenBeats(mt, segStartBeat, segEndBeat));
    const sourceStartFrame = Math.min(
      asset.frameCount - 1,
      take.sourceStartFrame + Math.round(deltaSeconds * asset.sampleRate),
    );
    const maxFrames = Math.max(1, asset.frameCount - sourceStartFrame);
    const sourceFrameCount = Math.min(
      maxFrames,
      Math.max(1, Math.round(segDurationSeconds * asset.sampleRate)),
    );
    const fadeFrames = Math.min(
      Math.floor(sourceFrameCount / 2),
      Math.round((folder.crossfadeMs / 1000) * asset.sampleRate),
    );

    flattenedClips.push({
      id: makeId('clip'),
      trackId: track.id,
      type: 'audio',
      startBeat: segStartBeat,
      lengthBeats: segment.lengthBeats,
      loop: false,
      audioAssetId: take.audioAssetId,
      sourceStartFrame,
      sourceFrameCount,
      fadeInFrames: fadeFrames,
      fadeOutFrames: fadeFrames,
      gainDb: take.gainDb,
    });
  }

  if (flattenedClips.length === 0) return null;

  return {
    ...project,
    audioTakeFolders: project.audioTakeFolders.filter((f) => f.id !== folderId),
    tracks: project.tracks.map((t) =>
      t.id === track.id ? { ...t, clips: [...t.clips, ...flattenedClips] } : t,
    ),
  };
}
