// Project -> scheduled-event extraction.
//
// Pure translation of a Project into a flat list of beat-stamped note and drum
// events. Shared by the live playback layer (playback.ts) and the offline WAV
// render (wav.ts) so both play exactly the same thing. The drum step -> beat
// conversion lives here and is unit tested.

import {
  applyDrumSwingToOccurrenceBeat,
  assertScheduleEventBudget,
  buildCompNoteMidiExpression, buildNoteMidiExpression,
  buildClipIndex, compHasNotes, midiCompInputs, beatTick, type Clip, type MidiCompInput,
  compileDrumStepProjector,
  compileMusicalTime,
  createDrumScheduleEvent,
  cutSwingOverlaps,
  compileExpression,
  exportRangeOnsetBeforeEnd,
  finalizeGrooveTrackDrums,
  GROOVE_RESOLVER_PPQ,
  isGrooveResolvedMode,
  MAX_RUNTIME_SCHEDULE_EVENTS,
  MAX_SWING_PERCENT,
  realizeChordTrack,
  resolveClipContent,
  resolveSustainedNotes,
  projectDrumStep,
  RUNTIME_SCHEDULE_EVENT_BUDGET,
  resolveArticulationGate,
  resolveGrooveDrumEvent,
  resolveGrooveNoteSpan,
  visitMidiClipNoteOccurrences,
  visitMidiLoopWindow,
  SWING_GRID_BEATS,
  type DrumScheduleOccurrence,
  type ExportRange,
  type GrooveNoteSpan,
  type NoteMidiExpression,
  type MidiClipNoteOccurrence,
  type Project, type NoteExpression,
} from '@cts/project-model';
import type { ScheduledEvent } from './scheduler';

/** Default steps per bar for a drum clip when not specified. */
export const DEFAULT_STEPS_PER_BAR = 16;

export { PITCH_BEND_RANGE_CENTS, type NoteMidiExpression } from '@cts/project-model';

/** A note to be played on an instrument track. */
export type NoteScheduleEvent = {
  kind: 'note';
  trackId: string;
  preset: string;
  pitch: number;
  durationBeats: number;
  velocity: number;
  midiExpression?: NoteMidiExpression;
  performance?: {
    durationBeats: number;
    velocity: number;
    expression?: NoteExpression;
    attackScale?: number;
    releaseScale?: number;
  };
};

export type { DrumScheduleEvent } from '@cts/project-model';
import type { DrumScheduleEvent } from '@cts/project-model';

/** Discriminated payload carried by a ScheduledEvent. */
export type SchedulePayload = NoteScheduleEvent | DrumScheduleEvent;

function safeStepsPerBar(value: number | undefined): number {
  return Number.isSafeInteger(value) && value !== undefined && value > 0
    ? value
    : DEFAULT_STEPS_PER_BAR;
}

/**
 * Convert a drum step index to an absolute beat.
 *
 * A drum clip divides each bar into `stepsPerBar` equal steps. Step `i` sits at
 * `i * (beatsPerBar / stepsPerBar)` beats from the clip start; the clip start is
 * `clipStartBeat` on the project timeline. Pure + unit tested.
 */
export function drumStepToBeat(
  stepIndex: number,
  stepsPerBar: number,
  beatsPerBar: number,
  clipStartBeat: number,
): number {
  const steps = stepsPerBar > 0 ? stepsPerBar : DEFAULT_STEPS_PER_BAR;
  const bpb = beatsPerBar > 0 ? beatsPerBar : 4;
  const beatsPerStep = bpb / steps;
  return clipStartBeat + stepIndex * beatsPerStep;
}

/**
 * Flatten a project into beat-stamped scheduled events.
 *
 * Instrument tracks: every note of every clip becomes a note event at
 * `clip.startBeat + note.startBeat`, tagged with the track preset.
 * Drum tracks: every drum event becomes a hit at the step's beat.
 *
 * The result is unsorted; the scheduler sorts by resolved time. Pure.
 *
 * Legacy mode (`swing === 0 && !hiHatChoke`) is main's v10 projection. In
 * resolved mode every onset, drop and end comes from the shared 480 PPQ groove
 * resolver in `@cts/project-model`, so WAV and MIDI hear the same events.
 * `options.onClipNote` reports which clip note each note event came from and
 * `options.onChordNote` which Chord Track event a realized chord note came from;
 * `options.skipSwingCut` returns the notes before the swing overlap cut.
 */
export function buildScheduleEvents(
  project: Project,
  options: Readonly<{
    /** Full song end for note gates and overlap cuts when WAV uses a shorter render project. */
    songEndBeat?: number;
    exportRange?: Pick<ExportRange, 'endTick'>;
    onTakeNote?: (payload: NoteScheduleEvent, source: {
      folderId: string; takeId: string; noteId: string; onset: number;
    }, span: GrooveNoteSpan | null) => void;
    /** Selected hits before same-tick lane deduplication. */
    onTakeDrum?: (event: DrumScheduleOccurrence) => void;
    onClipNote?: (payload: NoteScheduleEvent, source: Readonly<{ clipId: string; noteId: string }>) => void;
    /** Reports which Chord Track event a realized chord note came from. */
    onChordNote?: (payload: NoteScheduleEvent, source: Readonly<{ chordId: string }>) => void;
    /** Edit checks compare "who sounds how" before the swing overlap cut. */
    skipSwingCut?: boolean;
  }> = {},
): ScheduledEvent[] {
  const { exportRange, onClipNote, onChordNote, skipSwingCut = false } = options;
  const musicalTime = compileMusicalTime(project);
  const clipIndex = buildClipIndex(project);
  assertScheduleEventBudget(project, {
    ...RUNTIME_SCHEDULE_EVENT_BUDGET,
    clipIndex,
    includeMidiComp: true,
    exportRange,
  });
  const events: ScheduledEvent[] = [];
  const maps = new Map(project.expressionMaps.map(m => [m.trackId, new Map(m.articulations.map(a => [a.id, a]))]));
  const realizedChords = realizeChordTrack(project, compHasNotes);
  const resolved = isGrooveResolvedMode(project);
  const noteGroove = {
    swing: project.swing,
    hiHatChoke: project.hiHatChoke,
    lengthBeats: options.songEndBeat ?? project.lengthBeats,
  };
  const renderEndTick = exportRange?.endTick ?? beatTick(project.lengthBeats);
  const ranged = noteGroove.lengthBeats > project.lengthBeats
    || renderEndTick < beatTick(noteGroove.lengthBeats);

  for (const track of project.tracks) {
    if (track.type === 'master') continue;

    const preset = track.instrument?.preset ?? 'warmPad';
    const articulations = maps.get(track.id);
    const finishNotes: Array<() => void> = [];
    const trackDrums: DrumScheduleOccurrence[] = [];
    // Resolved-mode notes of this track, so swing overlaps can be cut once at the end.
    const trackNotes: Array<{ group: string; span: GrooveNoteSpan; payload?: NoteScheduleEvent }> = [];
    const overlapEnds = new Map<number, number>();
    const successors = new Map<number, GrooveNoteSpan>();
    const canFindEarlierSuccessor = (pitch: number, endTick: number, startTick: number) => {
      const successor = successors.get(pitch);
      return successor?.onsetTick !== renderEndTick && startTick < (successor?.onsetTick ?? endTick);
    };
    const keepSuccessor = (span: GrooveNoteSpan, pitch: number) => {
      const end = overlapEnds.get(pitch);
      if (end === undefined || span.onsetTick < renderEndTick || span.onsetTick >= end) return;
      const previous = successors.get(pitch);
      // Keep the first authored occurrence on a tie, as cutSwingOverlaps does.
      if (!previous || span.onsetTick < previous.onsetTick) successors.set(pitch, span);
    };

    // Chord Track events are project-level harmony metadata rather than clip
    // notes. Realize them onto the dedicated Chords instrument so live playback
    // and the shared WAV path hear the same harmony. The domain helper returns
    // null when that track already contains authored notes, preventing doubling.
    const scheduleChordNotes = (lookahead: boolean) => {
      if (realizedChords?.track.id !== track.id) return;
      for (const note of realizedChords.notes) {
        let beat = note.startBeat;
        let durationBeats = note.durationBeats;
        let span: GrooveNoteSpan | null = null;
        if (resolved) {
          span = resolveGrooveNoteSpan(
            noteGroove, note.startBeat, note.durationBeats, note.startBeat + note.durationBeats,
          );
          if (!span) continue;
          if (lookahead) {
            keepSuccessor(span, note.pitch);
            continue;
          }
          if (span.onsetTick >= renderEndTick) continue;
          beat = span.onsetTick / GROOVE_RESOLVER_PPQ;
          durationBeats = (span.endTick - span.onsetTick) / GROOVE_RESOLVER_PPQ;
        } else if (exportRange && !exportRangeOnsetBeforeEnd(beat, exportRange)) {
          continue;
        }
        const payload: NoteScheduleEvent = {
          kind: 'note',
          trackId: track.id,
          preset,
          pitch: note.pitch,
          durationBeats,
          velocity: note.velocity,
        };
        if (span) trackNotes.push({ group: String(note.pitch), payload, span });
        events.push({ beat, payload });
        onChordNote?.(payload, { chordId: note.chordId });
      }
    };

    const scheduleClip = (effectiveClip: Clip, input: MidiCompInput | undefined, lookahead: boolean) => {
      const endBeat = input?.endBeat ?? effectiveClip.startBeat + effectiveClip.lengthBeats;
      const limit = Math.min(endBeat, options.songEndBeat ?? project.lengthBeats);
      // Instrument note clips. The shared domain projector expands the clip's
      // natural MIDI pattern and clips a final partial note at its end.
      if (
        effectiveClip.type === 'midi'
        && effectiveClip.notes
        && effectiveClip.notes.length > 0
      ) {
        const controlPoints = effectiveClip.controlPoints;
        const takeControls = input?.takeControls;
        const controls = lookahead || takeControls ? undefined : compileExpression(controlPoints);
        const resolvedClip = input?.resolvedNotes
          ? { ...effectiveClip, notes: input.resolvedNotes }
          : controlPoints && controlPoints.length > 0
          ? {
              ...effectiveClip,
              notes: [...resolveSustainedNotes(effectiveClip.notes, controlPoints, effectiveClip.lengthBeats)],
            }
          : effectiveClip;
        const scheduleNote = (occurrence: MidiClipNoteOccurrence) => {
          const { note } = occurrence;
          let beat = input?.starts.get(note.id) ?? effectiveClip.startBeat + occurrence.localStartBeat;
          if (lookahead && resolvedClip.loop) {
            const overlapEnd = overlapEnds.get(note.pitch);
            if (overlapEnd === undefined || !canFindEarlierSuccessor(note.pitch, overlapEnd, beatTick(beat))) {
              return false;
            }
          }
          if (!resolved && (beat >= Math.min(limit, project.lengthBeats)
            || (exportRange && !exportRangeOnsetBeforeEnd(beat, exportRange)))) return;
          const originalDurationBeats = occurrence.durationBeats;
          let durationBeats = originalDurationBeats;
          let span: GrooveNoteSpan | null = null;
          if (resolved) {
            span = resolveGrooveNoteSpan(
              noteGroove,
              beat,
              durationBeats,
              endBeat,
            );
            if (!span) return;
            if (lookahead) {
              keepSuccessor(span, note.pitch);
              return;
            }
            if (span.onsetTick >= renderEndTick) return;
            beat = span.onsetTick / GROOVE_RESOLVER_PPQ;
            durationBeats = (span.endTick - span.onsetTick) / GROOVE_RESOLVER_PPQ;
          }
          const available = resolved ? (beatTick(limit) - span!.onsetTick) / GROOVE_RESOLVER_PPQ : limit - beat;
          // Legacy occurrences are already clipped in local beats. Subtracting
          // absolute positions here changes their last bits at fractional ends.
          if (resolved) durationBeats = Math.min(durationBeats, available);
          const payload: NoteScheduleEvent = {
            kind: 'note',
            trackId: track.id,
            preset,
            pitch: note.pitch,
            durationBeats,
            velocity: note.velocity,
          };
          const art = note.articulationId ? articulations?.get(note.articulationId) : undefined;
          const ratio = art?.gateRatio ?? 1;
          const finish = () => {
            const gate = resolveArticulationGate(payload.durationBeats, ratio, durationBeats, available);
            if (art || note.expression) {
              payload.performance = {
                durationBeats: gate,
                velocity: Math.max(1, Math.min(127, note.velocity + (art?.velocityOffset ?? 0))),
                ...(note.expression && { expression: { ...note.expression } }),
                ...(art?.attackScale !== undefined && { attackScale: art.attackScale }),
                ...(art?.releaseScale !== undefined && { releaseScale: art.releaseScale }),
              };
            }
            const { localStartBeat } = occurrence;
            // Subtracting a gate from the clip end and adding it back can lose the exact edge.
            const endsAtBoundary = input?.notesEndingAtBoundary?.has(note.id)
              || originalDurationBeats === effectiveClip.lengthBeats - localStartBeat;
            const originalEndBeat = endsAtBoundary
              ? effectiveClip.lengthBeats
              : localStartBeat + originalDurationBeats;
            const unalteredGate = gate === originalDurationBeats;
            const midi = takeControls
              ? buildCompNoteMidiExpression(takeControls, note.id, gate, unalteredGate,
                effectiveClip.lengthBeats - localStartBeat)
              : buildNoteMidiExpression(controls, localStartBeat, gate,
                unalteredGate ? originalEndBeat : localStartBeat + gate, originalEndBeat);
            if (midi) payload.midiExpression = midi;
          };
          if (span && (art || note.expression || takeControls || controlPoints?.length)) finishNotes.push(finish);
          else finish();
          if (span) trackNotes.push({ group: String(note.pitch), payload, span });
          events.push({ beat, payload });
          if (input) options.onTakeNote?.(payload, {
            folderId: input.folderId, takeId: input.takeId, noteId: note.id, onset: beat,
          }, span);
          else onClipNote?.(payload, { clipId: effectiveClip.id, noteId: note.id });
        };
        if (resolvedClip.loop && (exportRange || lookahead)) {
          const startBeat = effectiveClip.startBeat;
          if (lookahead) {
            // A raw onset just before the range end can swing into lookahead.
            const maxSwingDelay = SWING_GRID_BEATS * MAX_SWING_PERCENT / 100;
            const earliestBeat = (renderEndTick - 1) / GROOVE_RESOLVER_PPQ - maxSwingDelay;
            visitMidiLoopWindow(resolvedClip, ({ pitch }) => {
              const overlapEnd = overlapEnds.get(pitch);
              if (overlapEnd === undefined) return null;
              return {
                startBeat: earliestBeat - startBeat,
                endBeat: (successors.get(pitch)?.onsetTick ?? overlapEnd) / GROOVE_RESOLVER_PPQ - startBeat,
              };
            }, scheduleNote);
          } else {
            const window = { startBeat: 0, endBeat: renderEndTick / GROOVE_RESOLVER_PPQ - startBeat };
            visitMidiLoopWindow(resolvedClip, () => window, scheduleNote);
          }
        } else {
          visitMidiClipNoteOccurrences(resolvedClip, MAX_RUNTIME_SCHEDULE_EVENTS, scheduleNote);
        }
      }

      // Drum clips.
      if (!lookahead && effectiveClip.drumEvents && effectiveClip.drumEvents.length > 0) {
        const stepsPerBar = safeStepsPerBar(effectiveClip.stepsPerBar);
        const drumProjector = compileDrumStepProjector(
          stepsPerBar,
          effectiveClip.startBeat,
          musicalTime,
        );
        const legacyEnd = input ? Math.min(limit, project.lengthBeats) : endBeat;
        const swing = effectiveClip.drumGroove?.swing ?? 0;
        for (const drum of effectiveClip.drumEvents) {
          const timing = projectDrumStep(drumProjector, drum.stepIndex);
          if (!resolved) {
            if (input && timing.beat >= legacyEnd) continue;
            if (exportRange) {
              // Preflight excludes hits swung to or past the clip or comp segment end.
              const onset = applyDrumSwingToOccurrenceBeat(
                timing.beat, drum.stepIndex, swing, stepsPerBar, timing.beatsPerBar,
              );
              if (!(onset < legacyEnd) || !exportRangeOnsetBeforeEnd(onset, exportRange)) continue;
            }
          }
          const event = createDrumScheduleEvent(
            track.id,
            effectiveClip.id,
            effectiveClip,
            drum,
            timing.beat,
            stepsPerBar,
            timing.beatsPerBar,
          );
          if (input) event.payload.clipEndBeat = endBeat;
          if (!resolved) {
            events.push(event);
            continue;
          }
          const resolvedEvent = resolveGrooveDrumEvent(project, event);
          if (!resolvedEvent
            || (exportRange && !exportRangeOnsetBeforeEnd(resolvedEvent.beat, exportRange))) continue;
          if (input) options.onTakeDrum?.(resolvedEvent);
          trackDrums.push(resolvedEvent);
        }
      }
    };
    const visitTrackSources = (lookahead: boolean) => {
      const includeSegment = (startBeat: number, endBeat: number) => {
        if (!lookahead) {
          if (exportRange && !exportRangeOnsetBeforeEnd(startBeat, exportRange)) return false;
          return resolved ? beatTick(startBeat) < renderEndTick : startBeat < project.lengthBeats;
        }
        if (beatTick(endBeat) <= renderEndTick) return false;
        // Swing only delays onsets. A segment's raw start is a lower bound,
        // and the resolved in-range ends already include their swing delay.
        const startTick = beatTick(startBeat);
        for (const [pitch, endTick] of overlapEnds) {
          if (canFindEarlierSuccessor(pitch, endTick, startTick)) return true;
        }
        return false;
      };

      scheduleChordNotes(lookahead);
      for (const clip of track.clips) {
        if (lookahead && clip.type !== 'midi') continue;
        if (ranged && clip.type === 'midi' &&
            !includeSegment(clip.startBeat, clip.startBeat + clip.lengthBeats)) continue;
        const effective = resolveClipContent(project, clip, clipIndex);
        if (effective) scheduleClip(effective, undefined, lookahead);
      }
      const selectPitches = lookahead ? (startBeat: number) => {
        const startTick = beatTick(startBeat);
        const pitches = new Set<number>();
        for (const [pitch, endTick] of overlapEnds) {
          if (canFindEarlierSuccessor(pitch, endTick, startTick)) pitches.add(pitch);
        }
        return pitches;
      } : undefined;
      for (const folder of project.midiTakeFolders) {
        if (folder.trackId !== track.id) continue;
        for (const input of midiCompInputs(
          folder,
          lookahead ? (_start, end) => beatTick(end) > renderEndTick : includeSegment,
          selectPitches,
        )) {
          scheduleClip(input.clip, input, lookahead);
        }
      }
    };
    visitTrackSources(false);

    if (ranged && resolved && !skipSwingCut) {
      // Only the first successor of each pitch can cut a retained note.
      for (const { payload, span } of trackNotes) {
        if (payload && span.endTick > (overlapEnds.get(payload.pitch) ?? renderEndTick)) {
          overlapEnds.set(payload.pitch, span.endTick);
        }
      }
      if (overlapEnds.size > 0) {
        visitTrackSources(true);
        for (const [pitch, span] of successors) trackNotes.push({ group: String(pitch), span });
      }
    }
    // Swing may push a note into the next same-pitch onset: cut the earlier one there.
    if (!skipSwingCut && trackNotes.length > 1) {
      const cut = cutSwingOverlaps(trackNotes);
      trackNotes.forEach(({ payload, span }, index) => {
        if (payload) payload.durationBeats = (cut[index]!.endTick - span.onsetTick) / GROOVE_RESOLVER_PPQ;
      });
    }
    for (const finish of finishNotes) finish();
    if (trackDrums.length > 0) events.push(...finalizeGrooveTrackDrums(project, trackDrums));
  }

  return events;
}
