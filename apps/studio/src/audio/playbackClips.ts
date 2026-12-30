import { buildScheduleEvents, type SchedulePayload } from './events';
import { assertScheduleEventBudget, compOnsets, findChordTrack, midiCompInputs, RUNTIME_SCHEDULE_EVENT_BUDGET, ScheduleEventLimitError, type Clip, type Project } from '@cts/project-model';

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
    for (const folder of next.midiTakeFolders) {
      if (folder.trackId !== track.id) continue;
      for (const input of midiCompInputs(folder)) for (const { event } of compOnsets(next, input)) {
        if ('pitch' in event && event.articulationId) used.add(event.articulationId);
      }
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

// Resolve the entire track so swing cuts, drum deduplication and choke can
// cross clip and folder boundaries. Linked clips keep their same-track owners.
export function compPlayback(p: Project, trackId: string, live = false) {
  const folders = p.midiTakeFolders.filter(f => f.trackId === trackId);
  const track = p.tracks.find(t => t.id === trackId);
  if (!track || !folders.length) return undefined;
  const sources = new WeakMap<object, object>();
  const rawHits: object[] = [];
  try {
    const events = buildScheduleEvents({
      ...p,
      tracks: [track],
      midiTakeFolders: folders,
      chordTrack: findChordTrack(p)?.id === trackId ? p.chordTrack : [],
    }, {
      // Live replacement uses the take identity to match sounding voices.
      onTakeNote: live ? (payload, source) => sources.set(payload, source) : undefined,
      onTakeDrum: live ? ({ beat, payload: { clipEndBeat: _limit, ...hit } }) => {
        rawHits.push({ beat, hit });
      } : undefined,
    });
    const rows = events.map(({ beat, payload }) => {
      const event = payload as SchedulePayload;
      if (event.kind === 'drum') {
        const { clipEndBeat: _limit, ...hit } = event;
        return { beat, event: hit };
      }
      return { beat, event, source: sources.get(event) };
    });
    return { version: 2, rows, ...(rawHits.length && { rawHits }) };
  } catch (error) {
    // A valid stored project can exceed the runtime budget. Let the live
    // planner interrupt playback, never throw from a store subscription.
    if (error instanceof ScheduleEventLimitError) return null;
    throw error;
  }
}

export function compContentChanged(a: Project, b: Project) {
  if (a.midiTakeFolders === b.midiTakeFolders || (!a.midiTakeFolders.length && !b.midiTakeFolders.length)) return false;
  // Density and total limits span all tracks and apply before drum deduplication.
  try {
    assertScheduleEventBudget(b, { ...RUNTIME_SCHEDULE_EVENT_BUDGET, includeMidiComp: true });
  } catch (error) {
    if (error instanceof ScheduleEventLimitError) return true;
    throw error;
  }
  for (const id of new Set([...a.midiTakeFolders, ...b.midiTakeFolders].map(f => f.trackId))) {
    const before = compPlayback(a, id, true), after = compPlayback(b, id, true);
    if (after === null || JSON.stringify(before) !== JSON.stringify(after)) return true;
  }
  return false;
}
