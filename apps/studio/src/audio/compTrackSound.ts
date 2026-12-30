import {
  canReachAnyScheduleWindow,
  effectiveOnsetBeat,
  ScheduleEventLimitError,
  type Project,
} from '@cts/project-model';
import { buildScheduleEvents, type SchedulePayload } from './events';

/** Counts playable arrangement events for tracks with MIDI comp folders. */
export function countCompTrackSound(project: Project): ReadonlyMap<string, number> {
  const counts = new Map(project.midiTakeFolders.map((folder) => [folder.trackId, 0]));
  if (counts.size === 0) return counts;

  for (const track of project.tracks) {
    if (!counts.has(track.id)) continue;
    // Linked clips resolve to a source on the same track. Keep all its clips
    // while limiting schedule preflight to this track's arrangement events.
    const trackProject: Project = {
      ...project,
      tracks: [track],
      midiTakeFolders: project.midiTakeFolders.filter((folder) => folder.trackId === track.id),
    };
    try {
      let count = 0;
      for (const event of buildScheduleEvents(trackProject)) {
        const payload = event.payload as SchedulePayload;
        // A nonzero probability can sound on a later loop pass. At this point
        // resolved mode has already kept the last drum hit for each tick/lane.
        const canSound = payload.kind === 'note'
          ? (payload.performance?.durationBeats ?? payload.durationBeats) > 0
          : payload.probability > 0 && canReachAnyScheduleWindow(event)
            && effectiveOnsetBeat(event) < project.lengthBeats;
        if (canSound) count += 1;
      }
      counts.set(track.id, count);
    } catch (error) {
      // A rejected track has no playable events within its own schedule budget.
      if (!(error instanceof ScheduleEventLimitError)) throw error;
    }
  }
  return counts;
}
