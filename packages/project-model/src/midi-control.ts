import { MAX_MIDI_CONTROL_POINTS_PER_CLIP } from './limits';
import type { Clip, MidiControlPoint, MidiControlType, NoteEvent, Project } from './types';

export const MIDI_CONTROL_TYPES = [
  'sustain',
  'modulation',
  'expression',
  'pitchBend',
] as const;

export const MIDI_CONTROL_VALUE_RANGES = {
  sustain: [0, 1],
  modulation: [0, 1],
  expression: [0, 1],
  pitchBend: [-1, 1],
} as const satisfies Record<MidiControlType, readonly [number, number]>;

export const MIDI_CONTROL_DEFAULTS = {
  sustain: 0,
  modulation: 0,
  expression: 1,
  pitchBend: 0,
} as const satisfies Record<MidiControlType, number>;

export const MIDI_SUSTAIN_THRESHOLD = 0.5;

export function isMidiControlType(value: unknown): value is MidiControlType {
  return typeof value === 'string' && Object.hasOwn(MIDI_CONTROL_VALUE_RANGES, value);
}

export function midiControlValueRange(control: MidiControlType): readonly [number, number] {
  return MIDI_CONTROL_VALUE_RANGES[control];
}

export function clampMidiControlValue(control: MidiControlType, value: number): number {
  const [min, max] = MIDI_CONTROL_VALUE_RANGES[control];
  if (!Number.isFinite(value)) return MIDI_CONTROL_DEFAULTS[control];
  return Math.min(max, Math.max(min, value));
}

export function sortMidiControlPoints(
  points: readonly MidiControlPoint[],
): MidiControlPoint[] {
  return [...points].sort(
    (a, b) =>
      a.beat - b.beat
      || a.control.localeCompare(b.control)
      || a.id.localeCompare(b.id),
  );
}

function firstAfter(beats: readonly number[], beat: number) {
  let lo = 0, hi = beats.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (beats[mid]! <= beat) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Resolve CC64 sustain pedal extensions for a clip's notes.
 * Returns the original array reference untouched when no sustain points exist.
 */
export function resolveSustainedNotes(
  notes: readonly NoteEvent[],
  controlPoints: readonly MidiControlPoint[] | undefined,
  clipLengthBeats: number,
): readonly NoteEvent[] {
  if (notes.length === 0 || !controlPoints || controlPoints.length === 0) {
    return notes;
  }
  const sustainPoints = controlPoints
    .filter((point) => point.control === 'sustain')
    .sort((a, b) => a.beat - b.beat || a.id.localeCompare(b.id));
  if (sustainPoints.length === 0) return notes;

  // Group sorted note start beats by pitch so sustained notes stop before re-triggering.
  const startsByPitch = new Map<number, number[]>();
  for (const note of notes) {
    let list = startsByPitch.get(note.pitch);
    if (!list) {
      list = [];
      startsByPitch.set(note.pitch, list);
    }
    list.push(note.startBeat);
  }
  for (const list of startsByPitch.values()) {
    list.sort((a, b) => a - b);
  }

  const pedalBeats = sustainPoints.map(point => point.beat);
  const releases = sustainPoints.filter(point => point.value < MIDI_SUSTAIN_THRESHOLD).map(point => point.beat);
  let changed = false;
  const resolved = notes.map((note) => {
    const endBeat = note.startBeat + note.durationBeats;
    const pedal = sustainPoints[firstAfter(pedalBeats, endBeat + 1e-9) - 1];
    if (!pedal || pedal.value < MIDI_SUSTAIN_THRESHOLD) return note;
    const release = releases[firstAfter(releases, endBeat + 1e-9)];
    const starts = startsByPitch.get(note.pitch)!;
    const retrigger = starts[firstAfter(starts, note.startBeat + 1e-9)];
    const targetEndBeat = Math.min(clipLengthBeats, release ?? clipLengthBeats, retrigger ?? clipLengthBeats);

    const nextDuration = Math.max(note.durationBeats, targetEndBeat - note.startBeat);
    if (Math.abs(nextDuration - note.durationBeats) <= 1e-9) {
      return note;
    }
    changed = true;
    return {
      ...note,
      durationBeats: nextDuration,
    };
  });

  return changed ? resolved : notes;
}

/**
 * Evaluate a MIDI controller's effective value at a clip-local beat.
 * Sustain uses step-hold semantics; modulation, expression, and pitchBend
 * linearly interpolate between adjacent points.
 */
export function evaluateMidiControlAtBeat(
  points: readonly MidiControlPoint[] | undefined,
  control: MidiControlType,
  beat: number,
): number {
  if (!points?.length || !Number.isFinite(beat)) return MIDI_CONTROL_DEFAULTS[control];
  return compileMidiControlLane(points, control)(beat);
}

/** Compile once per clip for repeated onset samples, including same-beat ID ties. */
export function compileMidiControlLane(points: readonly MidiControlPoint[], control: MidiControlType) {
  const lane = sortMidiControlPoints(points.filter(point => point.control === control));
  const beats = lane.map(point => point.beat);
  return (beat: number) => {
    const i = firstAfter(beats, beat);
    const prev = lane[i - 1], next = lane[i];
    if (!prev) return MIDI_CONTROL_DEFAULTS[control];
    if (!next || control === 'sustain') return prev.value;
    const ratio = (beat - prev.beat) / (next.beat - prev.beat);
    return prev.value + (next.value - prev.value) * ratio;
  };
}

/** Split a clip's controlPoints at `splitOffsetBeats` (clip-local). */
export function splitMidiControlPoints(
  points: readonly MidiControlPoint[] | undefined,
  splitOffsetBeats: number,
  createId: (originalId: string) => string,
): { left: MidiControlPoint[] | undefined; right: MidiControlPoint[] | undefined } {
  if (!points || points.length === 0) {
    return { left: undefined, right: undefined };
  }
  const left: MidiControlPoint[] = [];
  const right: MidiControlPoint[] = [];
  for (const point of points) {
    if (point.beat <= splitOffsetBeats) {
      left.push({ ...point });
    } else {
      right.push({
        ...point,
        id: createId(point.id),
        beat: point.beat - splitOffsetBeats,
      });
    }
  }
  return {
    left: left.length > 0 ? sortMidiControlPoints(left) : undefined,
    right: right.length > 0 ? sortMidiControlPoints(right) : undefined,
  };
}

function updateMidiClip(
  project: Project,
  trackId: string,
  clipId: string,
  updater: (clip: Clip) => Clip | null,
): Project {
  let changed = false;
  const tracks = project.tracks.map((track) => {
    if (track.id !== trackId) return track;
    const clips = track.clips.map((clip) => {
      if (clip.id !== clipId || clip.type !== 'midi' || clip.aliasOf !== undefined) {
        return clip;
      }
      const next = updater(clip);
      if (next === null || next === clip) return clip;
      changed = true;
      return next;
    });
    return changed ? { ...track, clips } : track;
  });
  return changed ? { ...project, tracks } : project;
}

/** Add or update a MIDI control point on a non-alias MIDI clip. */
export function upsertMidiControlPoint(
  project: Project,
  trackId: string,
  clipId: string,
  point: MidiControlPoint,
): Project {
  return updateMidiClip(project, trackId, clipId, (clip) => {
    if (
      !Number.isFinite(point.beat)
      || point.beat < 0
      || point.beat > clip.lengthBeats
      || !isMidiControlType(point.control)
    ) {
      return null;
    }
    const clampedValue = clampMidiControlValue(point.control, point.value);
    const existing = clip.controlPoints ?? [];
    const index = existing.findIndex((candidate) => candidate.id === point.id);
    if (index < 0 && existing.length >= MAX_MIDI_CONTROL_POINTS_PER_CLIP) {
      return null;
    }
    const normalized: MidiControlPoint = {
      id: point.id,
      control: point.control,
      beat: point.beat,
      value: clampedValue,
    };
    const nextPoints = index >= 0
      ? existing.map((candidate, i) => (i === index ? normalized : candidate))
      : [...existing, normalized];
    return {
      ...clip,
      controlPoints: sortMidiControlPoints(nextPoints),
    };
  });
}

/** Delete a MIDI control point by ID from a non-alias MIDI clip. */
export function deleteMidiControlPoint(
  project: Project,
  trackId: string,
  clipId: string,
  pointId: string,
): Project {
  return updateMidiClip(project, trackId, clipId, (clip) => {
    const existing = clip.controlPoints;
    if (!existing || existing.length === 0) return null;
    const nextPoints = existing.filter((point) => point.id !== pointId);
    if (nextPoints.length === existing.length) return null;
    if (nextPoints.length === 0) {
      const { controlPoints: _removed, ...rest } = clip;
      return rest;
    }
    return { ...clip, controlPoints: nextPoints };
  });
}

/** Clear MIDI control points (for one controller type or all) on a non-alias MIDI clip. */
export function clearMidiControlPoints(
  project: Project,
  trackId: string,
  clipId: string,
  control?: MidiControlType,
): Project {
  return updateMidiClip(project, trackId, clipId, (clip) => {
    const existing = clip.controlPoints;
    if (!existing || existing.length === 0) return null;
    const nextPoints = control === undefined
      ? []
      : existing.filter((point) => point.control !== control);
    if (nextPoints.length === existing.length) return null;
    if (nextPoints.length === 0) {
      const { controlPoints: _removed, ...rest } = clip;
      return rest;
    }
    return { ...clip, controlPoints: nextPoints };
  });
}
