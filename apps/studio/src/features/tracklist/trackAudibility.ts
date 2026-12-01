import type { Track } from '@cts/project-model';

export type TrackSilenceReason = 'muted' | 'not-soloed' | null;

/**
 * Matches `computeAudibleTracks` in `audio/graph.ts`:
 * - Master tracks are never silenced by channel mute/solo.
 * - Muted tracks are always `'muted'`.
 * - If any unmuted non-master track is soloed, non-soloed tracks are `'not-soloed'`.
 */
export function trackSilenceReason(
  tracks: readonly Track[],
  track: Track,
): TrackSilenceReason {
  if (track.type === 'master') return null;
  if (track.mute) return 'muted';
  const anySolo = tracks.some(
    (candidate) => candidate.type !== 'master' && candidate.solo && !candidate.mute,
  );
  if (anySolo && !track.solo) return 'not-soloed';
  return null;
}

export function trackSilenceLabel(reason: TrackSilenceReason): string | null {
  switch (reason) {
    case 'muted':
      return 'ミュート中';
    case 'not-soloed':
      return 'ソロ対象外';
    default:
      return null;
  }
}
