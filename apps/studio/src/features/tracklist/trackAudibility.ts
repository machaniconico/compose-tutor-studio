import { resolveVcaByTrack } from '../../audio/mixState';
import { resolveAudioRoutingMix } from '../../audio/graph';
import { compileAudioRouting, type Project, type Track } from '@cts/project-model';

export type TrackSilenceReason = 'muted' | 'vca-muted' | 'not-soloed' | null;

/**
 * Matches `computeAudibleTracks` in `audio/graph.ts`:
 * - Master tracks are never silenced by channel mute/solo.
 * - Muted tracks are always `'muted'`.
 * - If any unmuted non-master track is soloed, non-soloed tracks are `'not-soloed'`.
 */
export function trackSilenceReason(
  tracks: readonly Track[],
  track: Track,
  groups?: ReturnType<typeof resolveVcaByTrack>,
  routedAudible?: ReadonlySet<string>,
): TrackSilenceReason {
  if (track.type === 'master') return null;
  if (track.mute) return 'muted';
  if (groups?.get(track.id)?.mute) return 'vca-muted';
  if (routedAudible) return routedAudible.has(track.id) ? null : 'not-soloed';
  const anySolo = tracks.some(
    (candidate) => candidate.type !== 'master' && candidate.solo && !candidate.mute && !groups?.get(candidate.id)?.mute,
  );
  if (anySolo && !track.solo) return 'not-soloed';
  return null;
}

export function trackSilenceLabel(reason: TrackSilenceReason): string | null {
  switch (reason) {
    case 'vca-muted':
      return '音量グループでミュート中';
    case 'muted':
      return 'ミュート中';
    case 'not-soloed':
      return 'ソロ対象外';
    default:
      return null;
  }
}

export function projectSilenceReasons(project: Project) {
  const groups = resolveVcaByTrack(project.vcaGroups);
  const routing = project.tracks.some(t => t.solo) && compileAudioRouting(project);
  const audible = routing && routing.ok ? resolveAudioRoutingMix(project, routing.plan).audibleChannelIds : undefined;
  return (track: Track) => trackSilenceReason(project.tracks, track, groups, audible);
}
