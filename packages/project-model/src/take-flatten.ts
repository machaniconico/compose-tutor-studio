import { MAX_CLIPS_PER_TRACK } from './limits';
import { encodeProjectJson } from './project-codec';
import { collectProjectEntityIds, makeId } from './ids';
import { compileMusicalTime, secondsBetweenBeats } from './time';
import type { AudioClip, Project } from './types';

/**
 * Flatten an AudioTakeFolder's active compSegments into ordinary non-destructive
 * AudioClips on the same Audio Track, removing the folder in one immutable update.
 */
export function flattenAudioTakeFolder(
  project: Project,
  folderId: string,
  createId = () => makeId('clip'),
): Project | null {
  try {
    return flatten(project, folderId, createId);
  } catch {
    return null;
  }
}

function flatten(
  project: Project,
  folderId: string,
  createId: () => string,
): Project | null {
  const folder = project.audioTakeFolders.find((f) => f.id === folderId);
  if (!folder) return null;
  const track = project.tracks.find((t) => t.id === folder.trackId && t.type === 'audio');
  if (!track || track.clips.length + folder.compSegments.length > MAX_CLIPS_PER_TRACK
    || project.audioTakeFolders.filter(f => f.id === folderId).length !== 1
    || folder.crossfadeMs < 0 || folder.crossfadeMs > 50) return null;
  const ids = collectProjectEntityIds(project);
  let offset = 0;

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
    if (!take || Math.abs(offset - segment.offsetBeats) > 1e-9
      || segment.offsetBeats < take.offsetBeats
      || segment.offsetBeats + segment.lengthBeats > take.offsetBeats + take.lengthBeats) return null;
    offset = segment.offsetBeats + segment.lengthBeats;
    const asset = readyAssets.get(take.audioAssetId);
    if (!asset || take.sourceStartFrame < 0
      || take.sourceStartFrame + take.sourceFrameCount > asset.frameCount) return null;
    const id = createId();
    if (ids.has(id)) return null;
    ids.add(id);

    const segStartBeat = folder.startBeat + segment.offsetBeats;
    const segEndBeat = segStartBeat + segment.lengthBeats;
    const takeStartBeat = folder.startBeat + take.offsetBeats;
    const frameOffsetAt = (beat: number) =>
      secondsBetweenBeats(mt, takeStartBeat, beat) * asset.sampleRate;
    const startOffset = Math.round(frameOffsetAt(segStartBeat));
    const requiredFrames = frameOffsetAt(segEndBeat);
    // Match validateProject's one-frame tolerance without reading past the take.
    if (requiredFrames > take.sourceFrameCount + 1) return null;
    const endOffset = Math.min(Math.round(requiredFrames), take.sourceFrameCount);
    if (startOffset < 0 || endOffset <= startOffset) return null;
    const sourceStartFrame = take.sourceStartFrame + startOffset;
    const sourceFrameCount = endOffset - startOffset;
    const fadeFrames = Math.min(
      Math.floor(sourceFrameCount / 2),
      Math.round((folder.crossfadeMs / 1000) * asset.sampleRate),
    );

    flattenedClips.push({
      id,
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

  if (!flattenedClips.length || Math.abs(offset - folder.lengthBeats) > 1e-9) return null;

  const next = {
    ...project,
    audioTakeFolders: project.audioTakeFolders.filter((f) => f.id !== folderId),
    tracks: project.tracks.map((t) =>
      t.id === track.id ? { ...t, clips: [...t.clips, ...flattenedClips] } : t,
    ),
  };
  return encodeProjectJson(next).ok ? next : null;
}
