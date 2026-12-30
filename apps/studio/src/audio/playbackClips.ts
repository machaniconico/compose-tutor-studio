import type { Clip, Project } from '@cts/project-model';

/** Keep the historical empty array for linked placements in Freeze keys. */
export function playbackClips(clips: readonly Clip[]) {
  return clips.map(({ automationLanes: _lanes, ...clip }) =>
    clip.type === 'midi' ? { ...clip, notes: clip.notes ?? [] } : clip);
}

export function samePlaybackClips(a: readonly Clip[], b: readonly Clip[]): boolean {
  return a === b || (a.length === b.length && JSON.stringify(playbackClips(a)) === JSON.stringify(playbackClips(b)));
}

export function usedArticulationsChanged(previous: Project, next: Project) {
  if (previous.expressionMaps === next.expressionMaps) return false;
  for (const track of next.tracks) {
    const map = (p: Project) => p.expressionMaps.find(m => m.trackId === track.id);
    const before = map(previous), after = map(next);
    if (before === after) continue;
    const used = new Set<string>();
    for (const clip of track.clips) for (const note of clip.notes ?? []) {
      if (note.articulationId) used.add(note.articulationId);
    }
    for (const id of used) {
      const a = before?.articulations.find(row => row.id === id);
      const b = after?.articulations.find(row => row.id === id);
      if ((a?.velocityOffset ?? 0) !== (b?.velocityOffset ?? 0) ||
          (a?.gateRatio ?? 1) !== (b?.gateRatio ?? 1) ||
          (a?.attackScale ?? 1) !== (b?.attackScale ?? 1) ||
          (a?.releaseScale ?? 1) !== (b?.releaseScale ?? 1)) return true;
    }
  }
  return false;
}
