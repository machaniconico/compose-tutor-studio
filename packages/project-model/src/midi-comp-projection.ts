import { MAX_PROJECT_STRING_LENGTH, MIN_EVENT_DURATION_BEATS as MIN } from './limits';
import { buildClipIndex, resolveClipContent } from './clip-resolution';
import { createDrumScheduleEvent } from './drum-schedule';
import { exportRangeOnsetBeforeEnd, type ExportRange } from './export-range';
import { iterateMidiClipNoteOccurrences, visitMidiLoopWindow, type MidiClipNoteOccurrence } from './midi-clip-loop';
import { compileMidiControlLane, evaluateMidiControlAtBeat, MIDI_CONTROL_TYPES, resolveSustainedNotes, sortMidiControlPoints } from './midi-control';
import { buildNoteMidiExpression, compileExpression, PITCH_BEND_RANGE_CENTS, type NoteMidiExpression } from './note-midi-expression';
import { MAX_SWING_PERCENT, SWING_GRID_BEATS } from './groove';
import { cutSwingOverlaps, isGrooveResolvedMode, resolveArticulationGate, resolveGrooveDrumEvent, resolveGrooveNoteSpan, type GrooveNoteSpan } from './groove-schedule';
import { beatTick, PPQ } from './ticks';
import { compileDrumStepProjector, compileMusicalTime, projectDrumStep } from './time';
import type { Clip, DrumLane, MidiControlPoint, MidiTake, MidiTakeFolder, NoteEvent, Project, Track } from './types';
import { reject } from './v15-mutation';

function lowerBound<T>(items: readonly T[], beat: number, position: (item: T) => number) {
  let lo = 0, hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (position(items[mid]!) < beat) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

const at = (event: { beat: number }) => event.beat;

type TakeNoteSpan = { startBeat: number; endBeat: number; originalEndBeat: number };

function controlIndex(points: MidiControlPoint[]) {
  const order = new Map(points.map((point, i) => [point, i]));
  const sorted = sortMidiControlPoints(points);
  const lanes = MIDI_CONTROL_TYPES.map(control => ({
    control, lane: sorted.filter(point => point.control === control),
  }));
  return (left: number, right: number, spans: ReadonlyMap<string, TakeNoteSpan>) => {
    const inside: MidiControlPoint[] = [], edges: MidiControlPoint[] = [];
    for (const { control, lane } of lanes) {
      const first = lowerBound(lane, left, at), last = lowerBound(lane, right, at);
      inside.push(...lane.slice(first, last));
      // Only the two adjacent samples participate in interpolation. Empty IDs
      // mark generated edges, replaced by fresh project IDs on flatten.
      if (first && lane[first]?.beat !== left) {
        edges.push({ id: '', control, beat: left,
          value: evaluateMidiControlAtBeat(lane.slice(first - 1, first + 1), control, left) });
      }
      const target = lane[last];
      if (control === 'sustain') {
        // Keep authored pedal changes at the cut, including same-beat ties.
        for (let i = last; lane[i]?.beat === right; i++) inside.push(lane[i]!);
        continue;
      }
      if (!target) continue;
      if (control === 'pitchBend') {
        if (target.beat === right) {
          // Keep all authored bend samples in evaluation order at the edge.
          for (let i = last; lane[i]?.beat === right; i++) edges.push({ ...lane[i]!, id: '' });
          continue;
        }
        // A later sample can complete a ramp only for a note that originally
        // sounded through that sample and was shortened by this segment.
        const cut = [...spans.values()].find(span => span.originalEndBeat >= target.beat);
        if (!cut) continue;
        let final = target;
        for (let i = last + 1; lane[i]?.beat === target.beat; i++) final = lane[i]!;
        // With no earlier sample, the ramp starts at this note's onset.
        const prior = lane[last - 1];
        const from = prior?.beat ?? cut.startBeat;
        const ratio = (right - from) / (target.beat - from);
        const cents = (prior?.value ?? 0) * PITCH_BEND_RANGE_CENTS;
        const value = (cents + ratio * (final.value * PITCH_BEND_RANGE_CENTS - cents)) / PITCH_BEND_RANGE_CENTS;
        edges.push({ id: '', control, beat: right, value });
        continue;
      }
      if (target.beat === right || last > 0) {
        edges.push({ id: '', control, beat: right, value: target.beat === right ? target.value
          : evaluateMidiControlAtBeat(lane.slice(last - 1, last + 1), control, right) });
      }
    }
    return inside.sort((a,b) => order.get(a)! - order.get(b)!).concat(edges);
  };
}

// A balanced interval tree prunes whole subtrees whose pedal-extended
// releases precede the query. Restore authored order after each query.
function noteIndex(notes: NoteEvent[], controls: MidiControlPoint[], length: number) {
  const sustained = resolveSustainedNotes(notes, controls, length);
  const rows = notes.map((note, i) => ({ note, i, sustained: sustained[i]!, end: note.startBeat + sustained[i]!.durationBeats }))
    .sort((a,b) => a.note.startBeat - b.note.startBeat);
  const ends = new Float64Array(rows.length);
  function build(lo: number, hi: number): number {
    if (lo >= hi) return 0;
    const mid = (lo + hi) >>> 1;
    const end = Math.max(rows[mid]!.end, build(lo, mid), build(mid + 1, hi));
    ends[mid] = end;
    return end;
  }
  build(0, rows.length);
  return (left: number, right: number, includeNote?: (note: NoteEvent) => boolean, includeReattack = true) => {
    const found: typeof rows = [];
    function query(lo: number, hi: number) {
      const mid = (lo + hi) >>> 1;
      if (lo >= hi || ends[mid]! <= left || rows[lo]!.note.startBeat >= right) return;
      // Every held note in this prefix would start at the same comp boundary.
      if (!includeReattack && rows[hi - 1]!.note.startBeat <= left) return;
      const row = rows[mid]!;
      if ((includeReattack || row.note.startBeat > left) && row.end > left &&
          row.note.startBeat < right && (!includeNote || includeNote(row.note))) found.push(row);
      query(lo, mid);
      query(mid + 1, hi);
    }
    query(0, rows.length);
    return found.sort((a,b) => a.i - b.i);
  };
}

function noteIndexByPitch(notes: NoteEvent[], controls: MidiControlPoint[], length: number) {
  const notesByPitch = new Map<number, NoteEvent[]>();
  const order = new Map<NoteEvent, number>();
  notes.forEach((note, index) => {
    let notes = notesByPitch.get(note.pitch);
    if (!notes) {
      notes = [];
      notesByPitch.set(note.pitch, notes);
    }
    notes.push(note);
    order.set(note, index);
  });

  const indexes = new Map<number, ReturnType<typeof noteIndex>>();
  return (
    left: number, right: number, pitches?: ReadonlySet<number>,
    includeOnset?: (start: number, pitch: number) => boolean,
  ) => {
    const found: ReturnType<ReturnType<typeof noteIndex>> = [];
    if (!pitches) return found;
    for (const pitch of pitches) {
      const notes = notesByPitch.get(pitch);
      if (!notes) continue;
      let index = indexes.get(pitch);
      if (!index) {
        // Sustain retriggers only depend on other notes at the same pitch.
        index = noteIndex(notes, controls, length);
        indexes.set(pitch, index);
      }
      const includeReattack = includeOnset?.(left, pitch) ?? true;
      for (const row of index(left, right, includeOnset
        ? note => note.startBeat <= left || includeOnset(note.startBeat, pitch)
        : undefined, includeReattack)) found.push(row);
    }
    return found.sort((a, b) => order.get(a.note)! - order.get(b.note)!);
  };
}

function drumPrefix(id: string) {
  const prefix = 'comp:' + id.length + ':' + id + ':';
  if (prefix.length + 32 <= MAX_PROJECT_STRING_LENGTH) return prefix;
  let hash = 2166136261;
  for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 16777619);
  return 'comp-long:' + (hash >>> 0) + ':';
}

export type MidiCompInput = {
  folderId: string; takeId: string; clip: Clip; endBeat: number;
  /** Pedal releases resolved before cutting, while retriggers are still distinct. */
  resolvedNotes?: NoteEvent[];
  /** Notes ending at the exact clip-local comp boundary. */
  notesEndingAtBoundary?: ReadonlySet<string>;
  /** Absolute positions avoid reassociating fractional additions. */
  starts: Map<string, number>;
  /** Controller samples and sounding note spans in the original take coordinates. */
  takeControls?: {
    points: MidiControlPoint[];
    expression: ReturnType<typeof compileExpression>;
    endBeat: number;
    noteSpans: Map<string, TakeNoteSpan>;
    projectedPoints: MidiControlPoint[];
  };
};

export function buildCompNoteMidiExpression(
  controls: NonNullable<MidiCompInput['takeControls']>,
  noteId: string,
  gate: number,
  unalteredGate: boolean,
  remaining: number,
) {
  const span = controls.noteSpans.get(noteId)!;
  const end = unalteredGate ? span.endBeat : Math.min(controls.endBeat, span.startBeat + gate);
  return buildNoteMidiExpression(controls.expression, span.startBeat, gate, end, span.originalEndBeat,
    { beat: controls.endBeat, offsetBeats: remaining });
}

type CompInputLookahead = {
  /** Pitched lookahead only. Select before projecting any notes in the segment. */
  selectPitches?: (startBeat: number, endBeat: number) => ReadonlySet<number>;
  includeOnset?: (raw: number, endBeat: number, pitch?: number) => boolean;
  countOccurrence?: () => void;
  livePrefixEndBeat?: number;
};

type MidiTakePlacement = Pick<MidiTakeFolder, 'id' | 'trackId' | 'startBeat' | 'lengthBeats'>;

function indexTake(folder: MidiTakePlacement, take: MidiTake, lookahead: CompInputLookahead) {
  const { trackId, startBeat: base } = folder;
  const source = { folderId: folder.id, takeId: take.id };
  const { includeOnset, selectPitches, countOccurrence, livePrefixEndBeat } = lookahead;
  if ('drumEvents' in take) {
    const hits = take.drumEvents.map((hit, order) => ({ hit, order }))
      .sort((a, b) => a.hit.beat - b.hit.beat);
    const localBeat = (row: (typeof hits)[number]) => row.hit.beat;
    const absoluteBeat = (row: (typeof hits)[number]) => base + row.hit.beat;
    const prefix = drumPrefix(folder.id);
    return function* (left: number, right: number): Generator<MidiCompInput> {
      const endBeat = base + right;
      const first = lowerBound(hits, left, localBeat);
      const last = lowerBound(hits, right, localBeat);
      // Same-lane hits at a rounded tick use the last hit in authored order.
      const selected = hits.slice(first, last).sort((a, b) => a.order - b.order);
      const usedOnsets = new Set<number>();
      let i = 0;
      while (i < selected.length) {
        const firstHit = selected[i]!;
        const startBeat = absoluteBeat(firstHit);
        let onset = firstHit.hit.beat;
        const drumEvents = [];
        do {
          const { beat, ...hit } = selected[i++]!.hit;
          onset = Math.min(onset, beat);
          drumEvents.push({ ...hit, stepIndex: 0 });
        } while (i < selected.length && absoluteBeat(selected[i]!) === startBeat);
        if (includeOnset && !includeOnset(startBeat, endBeat)) continue;
        // A later run can revisit this onset. Keep its clip ID distinct and
        // deterministic so Flatten preserves the scheduler's drum payload.
        const id = prefix + onset + (usedOnsets.has(onset) ? ':' + firstHit.order : '');
        usedOnsets.add(onset);
        yield { ...source, endBeat, starts: new Map(), clip: {
          id, trackId, type: 'drum', loop: false, startBeat,
          lengthBeats: endBeat - startBeat, drumEvents,
        } };
      }
    };
  }
  const takePoints = take.controlEvents ?? [];
  const controls = controlIndex(takePoints);
  let takeExpression: ReturnType<typeof compileExpression>;
  const pitchedOverlaps = selectPitches
    ? noteIndexByPitch(take.notes, take.controlEvents ?? [], folder.lengthBeats)
    : undefined;
  const overlaps = pitchedOverlaps ? undefined : noteIndex(take.notes, take.controlEvents ?? [], folder.lengthBeats);
  return function* (left: number, right: number, lengthBeats: number, pitches?: ReadonlySet<number>): Generator<MidiCompInput> {
    const endBeat = livePrefixEndBeat ?? base + right;
    const rows = pitchedOverlaps
      ? pitchedOverlaps(left, right, pitches, includeOnset && ((start, pitch) => includeOnset(base + start, endBeat, pitch)))
      : overlaps!(left, right, includeOnset
        ? note => includeOnset(base + Math.max(left, note.startBeat), endBeat, note.pitch)
        : undefined);
    if ((pitches || includeOnset) && rows.length === 0) return;
    const noteSpans = new Map<string, TakeNoteSpan>();
    const notes: NoteEvent[] = [], resolvedNotes: NoteEvent[] = [], starts = new Map<string, number>();
    const notesEndingAtBoundary = new Set<string>();
    let clipLengthBeats = lengthBeats;
    for (const { note, end, sustained } of rows) {
      const start = Math.max(left, note.startBeat);
      const localStart = start - left;
      // Adding a sustain duration back to its onset can round below right.
      const endsAtBoundary = end >= right || sustained.durationBeats === right - note.startBeat;
      const remaining = lengthBeats - localStart;
      let minimumPrefixGate = false;
      if (livePrefixEndBeat !== undefined && endsAtBoundary) {
        // Compare on the same absolute beat axis as playback. Subtracting the
        // launch and then the local onset can round an exact minimum down.
        const minimumEnd = (base + start) + MIN;
        if (livePrefixEndBeat < minimumEnd) continue;
        minimumPrefixGate = livePrefixEndBeat === minimumEnd || remaining < MIN;
      }
      // A note covering the whole segment gets its stored length. For other
      // notes, use their intersection with the segment.
      const clippedDuration = minimumPrefixGate ? MIN : Math.min(end, right) - start;
      const intersection = start === left && endsAtBoundary ? lengthBeats
        : start === note.startBeat && end <= right ? sustained.durationBeats : clippedDuration;
      if (intersection < MIN) continue;
      countOccurrence?.();

      const boundaryDuration = minimumPrefixGate ? MIN : Math.max(remaining, MIN);
      // An exact absolute stop can round down when represented as a clip length.
      // Keep the serialized clip long enough to contain its minimum gate.
      if (minimumPrefixGate) clipLengthBeats = Math.max(clipLengthBeats, localStart + MIN);
      const keyEnd = note.startBeat + note.durationBeats;
      const keyEndsAtBoundary = keyEnd >= right || note.durationBeats === right - note.startBeat;
      // A pedal-only reattack needs a representable key interval even if
      // the original key was already up at the cut.
      const durationBeats = keyEndsAtBoundary ? boundaryDuration
        : start === note.startBeat ? note.durationBeats : Math.max(MIN, keyEnd - start);
      notes.push({ ...note, startBeat: localStart, durationBeats,
        ...(note.expression && { expression: { ...note.expression } }) });
      const projected = notes[notes.length - 1]!;
      const gate = endsAtBoundary ? boundaryDuration : start === note.startBeat ? sustained.durationBeats : intersection;
      resolvedNotes.push(gate === durationBeats ? projected : { ...projected, durationBeats: gate });
      starts.set(note.id, base + start);
      if (takePoints.length) noteSpans.set(note.id, {
        startBeat: start,
        endBeat: endsAtBoundary ? right : end,
        originalEndBeat: sustained.durationBeats === right - note.startBeat ? right : end,
      });
      if (endsAtBoundary) notesEndingAtBoundary.add(note.id);
    }
    const points = controls(left, right, noteSpans);
    let segmentExpression: ReturnType<typeof compileExpression>;
    const takeControls: MidiCompInput['takeControls'] = points.length ? {
      points: takePoints,
      get expression() {
        takeExpression ??= compileExpression(takePoints)!;
        // CC1 and CC11 sample the projected segment at note-on. Pitch bend
        // needs the authored lane and release to decide whether a ramp exists.
        return segmentExpression ??= {
          ...takeExpression,
          expression: compileMidiControlLane(points, 'expression'),
          modulation: compileMidiControlLane(points, 'modulation'),
        };
      },
      endBeat: right,
      noteSpans,
      projectedPoints: points,
    } : undefined;
    yield { ...source, endBeat, starts, resolvedNotes, notesEndingAtBoundary, takeControls, clip: {
      id: folder.id, trackId, type: 'midi', loop: false, startBeat: base + left,
      lengthBeats: clipLengthBeats, notes, controlPoints: points.map(point => ({
        ...point, beat: point.beat === right ? clipLengthBeats : point.beat - left,
      })),
    } };
  };
}

/** A Live Loop prefix shares comp projection and preserves its exact minimum stop. */
export function projectLiveLoopMidiPrefix(
  placement: MidiTakePlacement,
  take: Extract<MidiTake, { notes: NoteEvent[] }>,
  lengthBeats: number,
  endBeat: number,
): MidiCompInput {
  return indexTake(placement, take, { livePrefixEndBeat: endBeat })(0, lengthBeats, lengthBeats)
    .next().value as MidiCompInput;
}

/** Lazy so preflight can stop before expanding a highly fragmented comp. */
export function midiCompInputs(
  folder: MidiTakeFolder,
  includeSegment?: (startBeat: number, endBeat: number) => boolean,
  selectPitches?: (startBeat: number, endBeat: number) => ReadonlySet<number>,
  countOccurrence?: () => void,
): Generator<MidiCompInput> {
  return projectCompInputs(folder, { selectPitches, countOccurrence }, includeSegment);
}

function* projectCompInputs(
  folder: MidiTakeFolder,
  lookahead: CompInputLookahead,
  includeSegment?: (startBeat: number, endBeat: number) => boolean,
): Generator<MidiCompInput> {
  const takes = new Map(folder.takes.map(t => [t.id, t]));
  const indexes = new Map<string, ReturnType<typeof indexTake>>();
  for (const { takeId, offsetBeats, lengthBeats } of folder.compSegments) {
    const right = offsetBeats + lengthBeats;
    const start = folder.startBeat + offsetBeats;
    const end = folder.startBeat + right;
    if (includeSegment && !includeSegment(start, end)) continue;
    const pitches = lookahead.selectPitches?.(start, end);
    if (pitches?.size === 0) continue;
    let index = indexes.get(takeId);
    if (!index) {
      const take = takes.get(takeId)!;
      if (lookahead.selectPitches && 'drumEvents' in take) continue;
      index = indexTake(folder, take, lookahead);
      indexes.set(takeId, index);
    }
    yield* index(offsetBeats, right, lengthBeats, pitches);
  }
}

function compTakeOnsetIndex(
  take: MidiTake, folder: MidiTakeFolder, onsetAt: (local: number) => number | undefined,
  lane?: DrumLane,
) {
  const hits = 'drumEvents' in take
    ? (lane === undefined ? take.drumEvents : take.drumEvents.filter(hit => hit.lane === lane))
    : undefined;
  const notes = 'notes' in take && lane === undefined
    ? resolveSustainedNotes(take.notes, take.controlEvents, folder.lengthBeats) : [];
  const rows = notes.map(note => ({ beat: note.startBeat, end: note.startBeat + note.durationBeats,
    duration: note.durationBeats })).sort((a, b) => a.beat - b.beat);
  const starts = new Map<number, { beat: number; end: number }[]>();
  for (const row of hits ? [...hits].sort((a, b) => a.beat - b.beat).map(hit => ({ beat: hit.beat, end: Infinity })) : rows) {
    const onset = onsetAt(row.beat);
    if (onset === undefined) continue;
    const group = starts.get(onset) ?? [];
    group.push({ beat: row.beat, end: row.end });
    starts.set(onset, group);
  }
  // Within a rounded onset, a shorter note may fit even if the first one is cut below MIN.
  for (const group of starts.values()) {
    for (let i = group.length - 2; i >= 0; i--) group[i]!.end = Math.min(group[i]!.end, group[i + 1]!.end);
  }
  let furthest = -Infinity;
  const prefixEnds = rows.map(row => furthest = Math.max(furthest, row.end));
  let releases: typeof rows | undefined;

  return {
    hasStart(beat: number, left: number, right: number) {
      const group = starts.get(beat);
      if (!group) return false;
      const first = group[lowerBound(group, left, at)];
      return first !== undefined && first.beat < right &&
        (hits !== undefined || first.beat === left || first.end <= right || right - first.beat >= MIN);
    },
    hasReattack(left: number, right: number, length: number) {
      const before = lowerBound(rows, left, at);
      const end = prefixEnds[before - 1] ?? -Infinity;
      if (end <= left) return false;
      if (end >= right) return length >= MIN;
      if (end - left >= MIN) return true;
      // A duration can reach the boundary in relative beats even when adding
      // it back rounds the release just below right, as in indexTake.
      const nearRight = right - Number.EPSILON * right;
      if (end < nearRight || length < MIN) return false;
      releases ??= [...rows].sort((a, b) => a.end - b.end);
      const first = lowerBound(releases, nearRight, row => row.end);
      for (let i = first; i < releases.length && releases[i]!.end <= end; i++) {
        const row = releases[i]!;
        if (row.beat < left && row.end > left && row.duration === right - row.beat) return true;
      }
      return false;
    },
  };
}

function someSiblingCompOnset(
  project: Project, target: MidiTakeFolder, siblings: readonly MidiTakeFolder[],
  onsets: ReadonlySet<number>, lane?: DrumLane, onMatch: (beat: number) => boolean = () => true,
) {
  if (!onsets.size) return false;
  const resolved = isGrooveResolvedMode(project);
  const ordered = [...onsets].sort((a, b) => a - b);
  for (const folder of siblings) {
    if (folder.trackId !== target.trackId || folder.startBeat >= target.startBeat + target.lengthBeats ||
        target.startBeat >= folder.startBeat + folder.lengthBeats) continue;
    const takes = new Map(folder.takes.map(take => [take.id, take]));
    const indexes = new Map<string, ReturnType<typeof compTakeOnsetIndex>>();
    const base = folder.startBeat;
    for (const { takeId, offsetBeats: left, lengthBeats } of folder.compSegments) {
      const right = left + lengthBeats;
      const start = base + left, end = base + right;
      // Swing only delays onsets. The resolver drops any at or beyond the end tick.
      const first = lowerBound(ordered, resolved ? beatTick(start) / PPQ : start, beat => beat);
      const limit = Math.min(end, project.lengthBeats);
      const stop = resolved ? beatTick(limit) / PPQ : limit;
      if (first === ordered.length || ordered[first]! >= stop) continue;

      let index = indexes.get(takeId);
      if (!index) {
        // Index once per take. Each segment applies its own local bounds and audible end.
        index = compTakeOnsetIndex(takes.get(takeId)!, folder,
          local => compOnsetBeat(project, base + local, project.lengthBeats, resolved), lane);
        indexes.set(takeId, index);
      }
      const reattack = compOnsetBeat(project, start, end, resolved);
      if (reattack !== undefined && onsets.has(reattack) && index.hasReattack(left, right, lengthBeats) && onMatch(reattack)) return true;
      for (let i = first; i < ordered.length && ordered[i]! < stop; i++) {
        const beat = ordered[i]!;
        if (onsets.has(beat) && index.hasStart(beat, left, right) && onMatch(beat)) return true;
      }
    }
  }
  return false;
}

const drumLanes: readonly DrumLane[] = ['kick', 'snare', 'closedHat', 'openHat', 'clap', 'perc'];

/** Packing crosses only unselected clips after the preferred clip. */
export function hasCompPackCollision(project: Project, target: MidiTakeFolder, later: readonly Clip[]) {
  if (!later.length) return false;
  const onsets = new Map<DrumLane | number, Set<number>>();
  for (const input of midiCompInputs(target)) {
    for (const { beat, event } of compOnsets(project, input)) {
      const key = 'lane' in event ? event.lane : event.pitch;
      const beats = onsets.get(key) ?? new Set<number>();
      beats.add(beat);
      onsets.set(key, beats);
    }
  }
  for (const lane of drumLanes) {
    const beats = onsets.get(lane);
    if (!beats) continue;
    // Existing folders still win same-tick, same-lane ties after packing.
    someSiblingCompOnset(project, target, project.midiTakeFolders, beats, lane, beat => {
      beats.delete(beat);
      return beats.size === 0;
    });
    if (!beats.size) onsets.delete(lane);
  }
  if (!onsets.size) return false;

  const clipIndex = buildClipIndex(project);
  const musicalTime = compileMusicalTime(project);
  for (const clip of later) {
    const effective = resolveClipContent(project, clip, clipIndex);
    if (!effective) continue;
    if (effective.type === 'drum' && effective.drumEvents?.length) {
      const steps = effective.stepsPerBar ?? 16;
      const projector = compileDrumStepProjector(steps, effective.startBeat, musicalTime);
      for (const hit of effective.drumEvents) {
        const beats = onsets.get(hit.lane);
        if (!beats) continue;
        const timing = projectDrumStep(projector, hit.stepIndex);
        const event = createDrumScheduleEvent(clip.trackId, clip.id, effective, hit, timing.beat, steps, timing.beatsPerBar);
        const resolved = resolveGrooveDrumEvent(project, event);
        if (resolved && beats.has(resolved.beat)) return true;
      }
    }
    if (effective.type === 'midi' && effective.notes?.length && hasPackedNoteTie(project, effective, onsets, target)) return true;
  }
  return false;
}

function hasPackedNoteTie(
  project: Project, clip: Clip, onsets: ReadonlyMap<DrumLane | number, Set<number>>, target: MidiTakeFolder,
) {
  const endBeat = clip.startBeat + clip.lengthBeats;
  const notes = resolveSustainedNotes(clip.notes!, clip.controlPoints, clip.lengthBeats);
  const pattern = { ...clip, notes };
  function matches({ note, localStartBeat, durationBeats }: MidiClipNoteOccurrence) {
    const beats = onsets.get(note.pitch);
    if (!beats) return false;
    const span = resolveGrooveNoteSpan(project, clip.startBeat + localStartBeat, durationBeats, endBeat);
    return span !== null && beats.has(span.onsetTick / PPQ);
  }
  if (!clip.loop) {
    for (const occurrence of iterateMidiClipNoteOccurrences(pattern)) if (matches(occurrence)) return true;
    return false;
  }

  const maxDelay = SWING_GRID_BEATS * MAX_SWING_PERCENT / 100;
  const window = {
    startBeat: target.startBeat - clip.startBeat - maxDelay - 1 / PPQ,
    endBeat: target.startBeat + target.lengthBeats - clip.startBeat + 1 / PPQ,
  };
  let found = false;
  visitMidiLoopWindow(pattern, note => !found && onsets.has(note.pitch) ? window : null, occurrence => {
    found = matches(occurrence);
    return !found;
  });
  return found;
}

/** Flatten appends clips ahead of folders, reversing ties with earlier folders. */
export function hasCompFlattenCollision(
  project: Project, target: MidiTakeFolder, onsetsByLane: ReadonlyMap<DrumLane | undefined, ReadonlySet<number>>,
) {
  const targetIndex = project.midiTakeFolders.indexOf(target);
  if (targetIndex <= 0) return false;
  const earlier = project.midiTakeFolders.slice(0, targetIndex);
  const later = project.midiTakeFolders.slice(targetIndex + 1);
  const laneIndependent = onsetsByLane.get(undefined);
  if (laneIndependent) return someSiblingCompOnset(project, target, earlier, laneIndependent);

  function removeLaterHits(onsets: Set<number>, lane: DrumLane) {
    // Resolved drums keep the last same-tick hit on each lane before probability or choke.
    someSiblingCompOnset(project, target, later, onsets, lane, beat => {
      onsets.delete(beat);
      return onsets.size === 0;
    });
  }

  const uncoveredOnsets = new Set<number>();
  for (const [lane, onsets] of onsetsByLane) {
    if (lane === undefined) continue;
    const uncovered = new Set(onsets);
    if (later.length) removeLaterHits(uncovered, lane);
    for (const beat of uncovered) uncoveredOnsets.add(beat);
  }
  if (!uncoveredOnsets.size) return false;
  if (!later.length) return someSiblingCompOnset(project, target, earlier, uncoveredOnsets);

  // An earlier hit can change the tie only if it also survives in one of the
  // two source orders. Keep its lane even when the target hit is on another lane.
  for (const lane of drumLanes) {
    const earlierHits = new Set<number>();
    someSiblingCompOnset(project, target, earlier, uncoveredOnsets, lane, beat => {
      earlierHits.add(beat);
      return earlierHits.size === uncoveredOnsets.size;
    });
    removeLaterHits(earlierHits, lane);
    if (earlierHits.size) return true;
  }
  return false;
}

/** Post-cut durations for the target folder's notes with controller data. */
export function compSwingGates(
  project: Project, track: Track, target: MidiTakeFolder, inputs: readonly MidiCompInput[],
): ReadonlyMap<NoteEvent, number> {
  const gates = new Map<NoteEvent, number>();
  const controlledSpans = new Map<NoteEvent, GrooveNoteSpan>();
  const windowsByPitch = new Map<number, { start: number; end: number }[]>();
  const onsetsByPitch = new Map<number, number[]>();
  for (const input of inputs) {
    if (!input.takeControls) continue;
    for (const note of input.resolvedNotes ?? []) {
      const span = resolveGrooveNoteSpan(project, input.starts.get(note.id)!, note.durationBeats, input.endBeat);
      if (!span) continue;
      controlledSpans.set(note, span);
      const windows = windowsByPitch.get(note.pitch) ?? [];
      windows.push({ start: span.onsetTick, end: span.endTick });
      windowsByPitch.set(note.pitch, windows);
      const onsets = onsetsByPitch.get(note.pitch) ?? [];
      onsets.push(span.onsetTick);
      onsetsByPitch.set(note.pitch, onsets);
    }
  }
  if (controlledSpans.size === 0) return gates;

  // Include equal onsets: their order can block a cut by a later note.
  // Merge windows so gaps between controlled notes can also be skipped.
  for (const windows of windowsByPitch.values()) {
    windows.sort((a, b) => a.start - b.start);
    let size = 0;
    for (const window of windows) {
      const prior = windows[size - 1];
      if (prior && window.start <= prior.end) prior.end = Math.max(prior.end, window.end);
      else windows[size++] = window;
    }
    windows.length = size;
  }
  for (const onsets of onsetsByPitch.values()) onsets.sort((a, b) => a - b);

  const overlaps = (pitch: number, start: number, end: number) => {
    const windows = windowsByPitch.get(pitch);
    if (!windows) return false;
    const next = windows[lowerBound(windows, start + 1, window => window.end)];
    return next !== undefined && next.start < end;
  };
  const selectPitches = (start: number, end: number) => {
    const left = beatTick(start);
    const right = Math.min(beatTick(end), beatTick(project.lengthBeats));
    return new Set([...windowsByPitch.keys()].filter(pitch => left < right && overlaps(pitch, left, right)));
  };

  const maxLookaheadNotes = 20_000;
  let lookaheadNotes = 0;
  function countOccurrence() {
    if (++lookaheadNotes > maxLookaheadNotes) {
      reject('schedule-budget', '同じトラックに重なる音が多すぎるため、確定できません。');
    }
  }

  const trackNotes: { group: string; span: GrooveNoteSpan; controlledNote?: NoteEvent }[] = [];
  const candidatesByPitch = new Map<number, Map<number, GrooveNoteSpan>>();
  function rememberCandidate(pitch: number, span: GrooveNoteSpan) {
    const onsets = onsetsByPitch.get(pitch)!;
    const index = lowerBound(onsets, span.onsetTick, tick => tick);
    // A same-tick successor can block a cut by the first strictly later note.
    // Keep it apart from the earliest onset between consecutive target ticks.
    const slot = 2 * index + Number(onsets[index] === span.onsetTick);
    let candidates = candidatesByPitch.get(pitch);
    if (!candidates) {
      candidates = new Map();
      candidatesByPitch.set(pitch, candidates);
    }
    const first = candidates.get(slot);
    if (!first || span.onsetTick < first.onsetTick) candidates.set(slot, span);
  }
  function appendCandidates() {
    for (const [pitch, candidates] of candidatesByPitch) {
      for (const span of candidates.values()) trackNotes.push({ group: String(pitch), span });
    }
    candidatesByPitch.clear();
  }

  function append(clip: Clip, input?: MidiCompInput, pitches?: ReadonlySet<number>) {
    if (clip.type !== 'midi' || !clip.notes?.length) return;
    const endBeat = input?.endBeat ?? clip.startBeat + clip.lengthBeats;
    const resolvedNotes = input?.resolvedNotes ?? resolveSustainedNotes(clip.notes, clip.controlPoints, clip.lengthBeats);
    const pattern = { ...clip, notes: resolvedNotes };
    function appendOccurrence({ note, localStartBeat, durationBeats }: MidiClipNoteOccurrence) {
      if (!windowsByPitch.has(note.pitch)) return;
      const startBeat = input?.starts.get(note.id) ?? clip.startBeat + localStartBeat;
      const controlled = controlledSpans.get(note);
      const span = controlled ?? resolveGrooveNoteSpan(project, startBeat, durationBeats, endBeat);
      if (span && overlaps(note.pitch, span.onsetTick, span.onsetTick + 1)) {
        if (pitches) countOccurrence();
        if (input?.folderId === target.id) {
          trackNotes.push({ group: String(note.pitch), span, controlledNote: controlled ? note : undefined });
        } else {
          rememberCandidate(note.pitch, span);
        }
      }
    }
    if (clip.loop && pitches) {
      const maxDelay = SWING_GRID_BEATS * MAX_SWING_PERCENT / 100;
      visitMidiLoopWindow(pattern, note => {
        if (!pitches.has(note.pitch)) return null;
        const windows = windowsByPitch.get(note.pitch)!;
        return {
          // Allow for swing delay, tick rounding and the loop window's tolerance.
          startBeat: (windows[0]!.start - 1) / PPQ - maxDelay - clip.startBeat,
          endBeat: (windows.at(-1)!.end + 1) / PPQ - clip.startBeat,
        };
      }, appendOccurrence);
    } else {
      for (const occurrence of iterateMidiClipNoteOccurrences(pattern)) {
        if (pitches && !pitches.has(occurrence.note.pitch)) continue;
        appendOccurrence(occurrence);
      }
    }
  }

  // The target's explicit notes suppress generated chord voices. Preserve the
  // scheduler's ordinary-clip and folder order for ties on the same tick.
  const clipIndex = buildClipIndex(project);
  for (const clip of track.clips) {
    const effective = resolveClipContent(project, clip, clipIndex);
    if (!effective || effective.type !== 'midi') continue;
    const pitches = selectPitches(effective.startBeat, effective.startBeat + effective.lengthBeats);
    if (pitches.size) append(effective, undefined, pitches);
  }
  const lookahead: CompInputLookahead = {
    selectPitches,
    includeOnset(raw, endBeat, pitch) {
      const span = resolveGrooveNoteSpan(project, raw, MIN, endBeat);
      return pitch !== undefined && span !== null && overlaps(pitch, span.onsetTick, span.onsetTick + 1);
    },
    countOccurrence,
  };
  for (const folder of project.midiTakeFolders) {
    if (folder.trackId !== track.id) continue;
    // Keep equal-tick candidates from each side of the target in scheduler order.
    if (folder === target) appendCandidates();
    const nearby = folder === target ? inputs : projectCompInputs(folder, lookahead);
    for (const input of nearby) append(input.clip, input);
  }
  appendCandidates();

  if (trackNotes.length < 2) return gates;
  const cut = cutSwingOverlaps(trackNotes);
  trackNotes.forEach(({ controlledNote, span }, i) => {
    if (controlledNote) gates.set(controlledNote, (cut[i]!.endTick - span.onsetTick) / PPQ);
  });
  return gates;
}

function sameNoteMidiExpression(a: NoteMidiExpression | undefined, b: NoteMidiExpression | undefined) {
  if (a === undefined || b === undefined) return a === b;
  const curveA = a.pitchBendCurve, curveB = b.pitchBendCurve;
  return Object.is(a.pitchBendCents, b.pitchBendCents)
    && Object.is(a.expression, b.expression)
    && Object.is(a.modulation, b.modulation)
    && curveA?.length === curveB?.length
    && (curveA?.every((point, i) =>
      Object.is(point.offsetBeats, curveB![i]!.offsetBeats)
      && Object.is(point.cents, curveB![i]!.cents)) ?? true);
}

export function hasExactCompControls(
  { clip, endBeat, starts, takeControls, resolvedNotes }: MidiCompInput,
  folderStartBeat: number,
  project: Project,
  gateRatios: ReadonlyMap<string, number>,
  swingGates?: ReadonlyMap<NoteEvent, number>,
) {
  if (!takeControls || !clip.controlPoints) return true;
  const points = takeControls.projectedPoints.map((point, i) => ({
    point, localBeat: clip.controlPoints![i]!.beat,
  })).sort((a, b) => a.point.beat - b.point.beat);
  for (let i = 0; i < points.length; i++) {
    const { point, localBeat } = points[i]!;
    if (point.id && (clip.startBeat + localBeat !== folderStartBeat + point.beat ||
        (localBeat >= clip.lengthBeats && point.beat !== takeControls.endBeat))) return false;
    const prior = points[i - 1];
    if (prior && point.beat > prior.point.beat && localBeat <= prior.localBeat) return false;
  }

  const localExpression = compileExpression(clip.controlPoints);
  const limit = Math.min(endBeat, project.lengthBeats);
  const resolved = isGrooveResolvedMode(project);
  return resolvedNotes?.every(note => {
    const onset = starts.get(note.id)!;
    if (!resolved && onset >= limit) return true;
    let available = limit - onset;
    let duration = note.durationBeats;
    if (resolved) {
      // flattenPlan requires the same absolute onset and clip end in both versions.
      const rounded = resolveGrooveNoteSpan(project, onset, duration, endBeat);
      if (!rounded) return true;
      available = (beatTick(limit) - rounded.onsetTick) / PPQ;
      duration = Math.min(available, (rounded.endTick - rounded.onsetTick) / PPQ);
    }

    const ratio = note.articulationId ? gateRatios.get(note.articulationId) ?? 1 : 1;
    const gate = resolveArticulationGate(swingGates?.get(note) ?? duration, ratio, duration, available);
    const remaining = clip.lengthBeats - note.startBeat;
    const localOriginalEnd = note.durationBeats === remaining
      ? clip.lengthBeats : note.startBeat + note.durationBeats;
    const unalteredGate = gate === note.durationBeats;
    const take = buildCompNoteMidiExpression(takeControls, note.id, gate, unalteredGate, remaining);
    const local = buildNoteMidiExpression(
      localExpression, note.startBeat, gate,
      unalteredGate ? localOriginalEnd : note.startBeat + gate, localOriginalEnd,
    );
    return sameNoteMidiExpression(take, local);
  }) ?? true;
}

export function compHasNotes(p: Project, track: Track) {
  for (const folder of p.midiTakeFolders) {
    if (folder.trackId !== track.id) continue;
    for (const { clip } of midiCompInputs(folder)) if (clip.notes?.length) return true;
  }
  return false;
}

function compOnsetBeat(project: Project, raw: number, endBeat: number, resolved: boolean) {
  if (!resolved) return raw < Math.min(endBeat, project.lengthBeats) ? raw : undefined;
  const span = resolveGrooveNoteSpan(project, raw, MIN, endBeat);
  return span ? span.onsetTick / PPQ : undefined;
}

/** Step zero has no clip swing, so notes and hits share the same onset limit. */
export function* compOnsets(
  p: Project,
  { clip, starts, endBeat }: MidiCompInput,
  options: { exportRange?: Pick<ExportRange, 'endTick'> } = {},
) {
  const { exportRange } = options;
  const resolved = isGrooveResolvedMode(p);
  for (const event of clip.notes ?? clip.drumEvents ?? []) {
    const beat = compOnsetBeat(p, starts.get(event.id) ?? clip.startBeat, endBeat, resolved);
    if (beat === undefined || (exportRange && !exportRangeOnsetBeforeEnd(beat, exportRange))) continue;
    yield { beat, event };
  }
}

export function hasMidiCompSound(p: Project, trackId: string) {
  // In resolved mode a later, silent hit can replace an earlier hit on
  // the same tick/lane. Keep the last authored probability before deciding.
  const resolved = isGrooveResolvedMode(p);
  const hits = new Map<string, boolean>();
  for (const folder of p.midiTakeFolders) {
    if (folder.trackId !== trackId) continue;
    for (const input of midiCompInputs(folder)) for (const { beat, event } of compOnsets(p, input)) {
      if (!('lane' in event)) return true;
      if (resolved) hits.set(event.lane + ':' + beat, event.probability !== 0);
      else if (event.probability !== 0) return true;
    }
  }
  return [...hits.values()].some(Boolean);
}
