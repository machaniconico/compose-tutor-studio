// Project -> scheduled-event extraction.
//
// Pure translation of a Project into a flat list of beat-stamped note and drum
// events. Shared by the live playback layer (playback.ts) and the offline WAV
// render (wav.ts) so both play exactly the same thing. The drum step -> beat
// conversion lives here and is unit tested.

import {
  assertScheduleEventBudget,
  buildClipIndex,
  compileDrumStepProjector,
  compileMusicalTime,
  createDrumScheduleEvent,
  cutSwingOverlaps,
  evaluateMidiControlAtBeat,
  finalizeGrooveTrackDrums,
  GROOVE_RESOLVER_PPQ,
  isGrooveResolvedMode,
  MAX_RUNTIME_EVENTS_PER_DENSITY_WINDOW,
  MAX_RUNTIME_SCHEDULE_EVENTS,
  MIN_EVENT_DURATION_BEATS,
  realizeChordTrack,
  resolveClipContent,
  resolveSustainedNotes,
  projectDrumStep,
  RUNTIME_SCHEDULE_DENSITY_WINDOW_BEATS,
  resolveGrooveDrumEvent,
  resolveGrooveNoteSpan,
  visitMidiClipNoteOccurrences,
  type DrumScheduleOccurrence,
  type GrooveNoteSpan,
  type MidiControlPoint,
  type Project, type NoteExpression,
} from '@cts/project-model';
import type { ScheduledEvent } from './scheduler';

/** Default steps per bar for a drum clip when not specified. */
export const DEFAULT_STEPS_PER_BAR = 16;

/** Default pitch bend range (±2 semitones = ±200 cents). */
export const PITCH_BEND_RANGE_CENTS = 200;

export type NoteMidiExpression = Readonly<{
  pitchBendCents?: number;
  pitchBendCurve?: readonly Readonly<{ offsetBeats: number; cents: number }>[];
  expression?: number;
  modulation?: number;
}>;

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

function buildNoteMidiExpression(
  controlPoints: readonly MidiControlPoint[] | undefined,
  localStartBeat: number,
  durationBeats: number,
  originalDurationBeats: number,
): NoteMidiExpression | undefined {
  if (!controlPoints || controlPoints.length === 0) return undefined;
  const bendStart = evaluateMidiControlAtBeat(controlPoints, 'pitchBend', localStartBeat);
  const expr = evaluateMidiControlAtBeat(controlPoints, 'expression', localStartBeat);
  const mod = evaluateMidiControlAtBeat(controlPoints, 'modulation', localStartBeat);

  const localEndBeat = localStartBeat + durationBeats;
  const originalEndBeat = localStartBeat + originalDurationBeats;
  let next: MidiControlPoint | undefined;
  const bendCurve: Array<{ offsetBeats: number; cents: number }> = [];
  for (const pt of controlPoints) {
    if (pt.control !== 'pitchBend' || pt.beat <= localStartBeat + 1e-9) continue;
    if (pt.beat <= localEndBeat) {
      bendCurve.push({
        offsetBeats: pt.beat - localStartBeat,
        cents: pt.value * PITCH_BEND_RANGE_CENTS,
      });
    } else if (pt.beat <= originalEndBeat && (!next || pt.beat < next.beat)) {
      next = pt;
    }
  }
  if (bendCurve.length > 0) {
    bendCurve.sort((a, b) => a.offsetBeats - b.offsetBeats);
  }

  // Clip only a ramp that was present in the original note.
  if (next) {
    const last = bendCurve.at(-1);
    const from = last?.offsetBeats ?? 0;
    if (durationBeats > from + 1e-9) {
      const ratio = (durationBeats - from) / (next.beat - localStartBeat - from);
      const cents = last?.cents ?? bendStart * PITCH_BEND_RANGE_CENTS;
      bendCurve.push({ offsetBeats: durationBeats, cents: cents + ratio * (next.value * PITCH_BEND_RANGE_CENTS - cents) });
    }
  }

  const pitchBendCents = bendStart * PITCH_BEND_RANGE_CENTS;
  const hasBend = Math.abs(pitchBendCents) > 1e-6 || bendCurve.length > 0;
  const hasExpr = Math.abs(expr - 1) > 1e-6;
  const hasMod = mod > 1e-6;
  if (!hasBend && !hasExpr && !hasMod) return undefined;

  return {
    ...(hasBend ? { pitchBendCents } : {}),
    ...(bendCurve.length > 0 ? { pitchBendCurve: bendCurve } : {}),
    ...(hasExpr ? { expression: expr } : {}),
    ...(hasMod ? { modulation: mod } : {}),
  };
}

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
    onClipNote?: (payload: NoteScheduleEvent, source: Readonly<{ clipId: string; noteId: string }>) => void;
    /** Reports which Chord Track event a realized chord note came from. */
    onChordNote?: (payload: NoteScheduleEvent, source: Readonly<{ chordId: string }>) => void;
    /** Edit checks compare "who sounds how" before the swing overlap cut. */
    skipSwingCut?: boolean;
  }> = {},
): ScheduledEvent[] {
  const { onClipNote, onChordNote, skipSwingCut = false } = options;
  const musicalTime = compileMusicalTime(project);
  const clipIndex = buildClipIndex(project);
  assertScheduleEventBudget(project, {
    limit: MAX_RUNTIME_SCHEDULE_EVENTS,
    projection: 'audible',
    clipIndex,
    density: {
      windowBeats: RUNTIME_SCHEDULE_DENSITY_WINDOW_BEATS,
      maxEventsPerWindow: MAX_RUNTIME_EVENTS_PER_DENSITY_WINDOW,
    },
  });
  const events: ScheduledEvent[] = [];
  const maps = new Map(project.expressionMaps.map(m => [m.trackId, new Map(m.articulations.map(a => [a.id, a]))]));
  const realizedChords = realizeChordTrack(project);
  const resolved = isGrooveResolvedMode(project);

  for (const track of project.tracks) {
    if (track.type === 'master') continue;

    const preset = track.instrument?.preset ?? 'warmPad';
    const articulations = maps.get(track.id);
    const finishNotes: Array<() => void> = [];
    const trackDrums: DrumScheduleOccurrence[] = [];
    // Resolved-mode notes of this track, so swing overlaps can be cut once at the end.
    const trackNotes: Array<{ payload: NoteScheduleEvent; span: GrooveNoteSpan }> = [];

    // Chord Track events are project-level harmony metadata rather than clip
    // notes. Realize them onto the dedicated Chords instrument so live playback
    // and the shared WAV path hear the same harmony. The domain helper returns
    // null when that track already contains authored notes, preventing doubling.
    if (realizedChords?.track.id === track.id) {
      for (const note of realizedChords.notes) {
        let beat = note.startBeat;
        let durationBeats = note.durationBeats;
        let span: GrooveNoteSpan | null = null;
        if (resolved) {
          span = resolveGrooveNoteSpan(
            project, note.startBeat, note.durationBeats, note.startBeat + note.durationBeats,
          );
          if (!span) continue;
          beat = span.onsetTick / GROOVE_RESOLVER_PPQ;
          durationBeats = (span.endTick - span.onsetTick) / GROOVE_RESOLVER_PPQ;
        }
        const payload: NoteScheduleEvent = {
          kind: 'note',
          trackId: track.id,
          preset,
          pitch: note.pitch,
          durationBeats,
          velocity: note.velocity,
        };
        if (span) trackNotes.push({ payload, span });
        events.push({ beat, payload });
        onChordNote?.(payload, { chordId: note.chordId });
      }
    }

    for (const clip of track.clips) {
      const effectiveClip = resolveClipContent(project, clip, clipIndex);
      if (!effectiveClip) continue;
      // Instrument note clips. The shared domain projector expands the clip's
      // natural MIDI pattern and clips a final partial note at its end.
      if (
        effectiveClip.type === 'midi'
        && effectiveClip.notes
        && effectiveClip.notes.length > 0
      ) {
        const controlPoints = effectiveClip.controlPoints;
        const resolvedClip = controlPoints && controlPoints.length > 0
          ? {
              ...effectiveClip,
              notes: [...resolveSustainedNotes(effectiveClip.notes, controlPoints, effectiveClip.lengthBeats)],
            }
          : effectiveClip;
        visitMidiClipNoteOccurrences(
          resolvedClip,
          MAX_RUNTIME_SCHEDULE_EVENTS,
          (occurrence) => {
            const { note } = occurrence;
            let beat = effectiveClip.startBeat + occurrence.localStartBeat;
            let durationBeats = occurrence.durationBeats;
            let span: GrooveNoteSpan | null = null;
            if (resolved) {
              span = resolveGrooveNoteSpan(
                project,
                beat,
                durationBeats,
                effectiveClip.startBeat + effectiveClip.lengthBeats,
              );
              if (!span) return;
              beat = span.onsetTick / GROOVE_RESOLVER_PPQ;
              durationBeats = (span.endTick - span.onsetTick) / GROOVE_RESOLVER_PPQ;
            }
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
              let gate = payload.durationBeats;
              if (ratio !== 1) {
                const end = Math.min(project.lengthBeats, effectiveClip.startBeat + effectiveClip.lengthBeats);
                const limit = gate < durationBeats ? Math.min(gate, end - beat) : end - beat;
                gate = Math.max(0, Math.min(limit, Math.max(MIN_EVENT_DURATION_BEATS, gate * ratio)));
              }
              if (art || note.expression) {
                payload.performance = {
                  durationBeats: gate,
                  velocity: Math.max(1, Math.min(127, note.velocity + (art?.velocityOffset ?? 0))),
                  ...(note.expression && { expression: { ...note.expression } }),
                  ...(art?.attackScale !== undefined && { attackScale: art.attackScale }),
                  ...(art?.releaseScale !== undefined && { releaseScale: art.releaseScale }),
                };
              }
              const midi = buildNoteMidiExpression(controlPoints, occurrence.localStartBeat,
                ratio === 1 ? durationBeats : gate, durationBeats);
              if (midi) payload.midiExpression = midi;
            };
            if (span && (art || note.expression)) finishNotes.push(finish);
            else finish();
            if (span) trackNotes.push({ payload, span });
            events.push({ beat, payload });
            onClipNote?.(payload, { clipId: clip.id, noteId: note.id });
          },
        );
      }

      // Drum clips.
      if (effectiveClip.drumEvents && effectiveClip.drumEvents.length > 0) {
        const stepsPerBar = safeStepsPerBar(effectiveClip.stepsPerBar);
        const drumProjector = compileDrumStepProjector(
          stepsPerBar,
          effectiveClip.startBeat,
          musicalTime,
        );
        for (const drum of effectiveClip.drumEvents) {
          const timing = projectDrumStep(drumProjector, drum.stepIndex);
          const event = createDrumScheduleEvent(
            track.id,
            clip.id,
            effectiveClip,
            drum,
            timing.beat,
            stepsPerBar,
            timing.beatsPerBar,
          );
          if (!resolved) {
            events.push(event);
            continue;
          }
          const resolvedEvent = resolveGrooveDrumEvent(project, event);
          if (resolvedEvent) trackDrums.push(resolvedEvent);
        }
      }
    }
    // Swing may push a note into the next same-pitch onset: cut the earlier one there.
    if (!skipSwingCut && trackNotes.length > 1) {
      const cut = cutSwingOverlaps(
        trackNotes.map(({ payload, span }) => ({ group: String(payload.pitch), span })),
      );
      trackNotes.forEach(({ payload, span }, index) => {
        payload.durationBeats = (cut[index]!.endTick - span.onsetTick) / GROOVE_RESOLVER_PPQ;
      });
    }
    for (const finish of finishNotes) finish();
    if (trackDrums.length > 0) events.push(...finalizeGrooveTrackDrums(project, trackDrums));
  }

  return events;
}
