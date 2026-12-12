import {
  clearMidiControlPoints,
  clipContentOwnerId,
  deleteMidiControlPoint,
  findClip,
  upsertMidiControlPoint,
  type MidiControlPoint,
  type MidiControlType,
} from '@cts/project-model';
import { uid } from './ids';
import { useStore } from './store';

/** Add or update a MIDI control point on the owning MIDI clip (1 Undo). */
export function commitMidiControlPoint(
  clipId: string,
  control: MidiControlType,
  beat: number,
  value: number,
  existingPointId?: string,
): boolean {
  const state = useStore.getState();
  const ownerId = clipContentOwnerId(state.project, clipId);
  if (!ownerId) return false;
  const located = findClip(state.project, ownerId);
  if (!located || located.clip.type !== 'midi') return false;

  const point: MidiControlPoint = {
    id: existingPointId ?? uid('cc'),
    control,
    beat,
    value,
  };
  return state.applyProjectChange((project) =>
    upsertMidiControlPoint(project, located.track.id, ownerId, point),
  );
}

/** Delete one MIDI control point from the owning MIDI clip (1 Undo). */
export function removeMidiControlPoint(clipId: string, pointId: string): boolean {
  const state = useStore.getState();
  const ownerId = clipContentOwnerId(state.project, clipId);
  if (!ownerId) return false;
  const located = findClip(state.project, ownerId);
  if (!located || located.clip.type !== 'midi') return false;

  if (!located.clip.controlPoints?.some((p) => p.id === pointId)) return false;
  return state.applyProjectChange((project) =>
    deleteMidiControlPoint(project, located.track.id, ownerId, pointId),
  );
}

/** Clear all MIDI control points of a single controller type on the owning MIDI clip (1 Undo). */
export function clearClipMidiControlLane(
  clipId: string,
  control: MidiControlType,
): boolean {
  const state = useStore.getState();
  const ownerId = clipContentOwnerId(state.project, clipId);
  if (!ownerId) return false;
  const located = findClip(state.project, ownerId);
  if (!located || located.clip.type !== 'midi') return false;

  if (!located.clip.controlPoints?.some((p) => p.control === control)) return false;
  return state.applyProjectChange((project) =>
    clearMidiControlPoints(project, located.track.id, ownerId, control),
  );
}
