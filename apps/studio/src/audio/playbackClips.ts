import type { Clip } from '@cts/project-model';

/** Compare event content separately from the automation graph. */
export function playbackClips(clips: readonly Clip[]) {
  return clips.map(({ automationLanes: _lanes, ...clip }) =>
    clip.type === 'midi' ? { ...clip, notes: (clip.notes ?? []).map(({ expression: _expression, articulationId: _art, ...note }) => note) } : clip);
}

export function samePlaybackClips(a: readonly Clip[], b: readonly Clip[]): boolean {
  return a === b || (a.length === b.length && JSON.stringify(playbackClips(a)) === JSON.stringify(playbackClips(b)));
}
