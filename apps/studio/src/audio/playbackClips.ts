import type { Clip } from '@cts/project-model';

/** Region lanes are persisted metadata until playback supports them. */
export function playbackClips(clips: readonly Clip[]) {
  return clips.map(({ automationLanes: _lanes, ...clip }) => clip);
}

export function samePlaybackClips(a: readonly Clip[], b: readonly Clip[]): boolean {
  return a === b || (a.length === b.length && JSON.stringify(playbackClips(a)) === JSON.stringify(playbackClips(b)));
}
