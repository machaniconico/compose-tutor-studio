// Conservative Project -> playback occurrence preflight.
//
// The persisted ceiling preserves the historical 200,000-item codec envelope.
// Runtime scheduling is intentionally tighter because every occurrence becomes
// an object and may create Web Audio nodes during offline rendering.

import { compHasNotes, compOnsets, midiCompInputs, type MidiCompInput } from './midi-comp-projection';
import { applyDrumSwingToOccurrenceBeat, createDrumScheduleEvent } from './drum-schedule';
import { exportRangeOnsetBeforeEnd, type ExportRange } from './export-range';
import { isGrooveResolvedMode, resolveGrooveDrumEvent, resolveGrooveNoteSpan } from './groove-schedule';
import { beatTick, PPQ } from './ticks';
import { buildClipIndex, resolveClipSource, type ClipIndex } from './clip-resolution';
import {
  countRealizedChordNotes,
  visitRealizedChordPitches,
} from './chord-realization';
import {
  countMidiClipNoteOccurrences,
  iterateMidiClipNoteOccurrences,
  visitMidiClipNoteOccurrences,
} from './midi-clip-loop';
import { resolveSustainedNotes } from './midi-control';
import {
  beatsPerBar,
  compileDrumStepProjector,
  compileMusicalTime,
  projectDrumStep,
} from './time';
import type { ChordEvent, Clip, Project } from './types';

export { MAX_PERSISTED_EFFECTIVE_SCHEDULE_EVENTS } from './limits';
/** Live allocation/scan ceiling; offline WAV applies a lower caller limit. */
export const MAX_RUNTIME_SCHEDULE_EVENTS = 20_000;
/** Wider than the 0.6 beats covered by 120ms at the validated 300 BPM maximum. */
export const RUNTIME_SCHEDULE_DENSITY_WINDOW_BEATS = 0.75;
export const MAX_RUNTIME_EVENTS_PER_DENSITY_WINDOW = 256;

export type ScheduleEventBudgetResult =
  | Readonly<{ ok: true; eventCount: number; limit: number }>
  | Readonly<{
      ok: false;
      code: 'schedule-event-limit-exceeded';
      reason: 'total' | 'density';
      limit: number;
      /** Lower bound at the point preflight stopped scanning. */
      observed: number;
      windowStartBeat?: number;
    }>;

export type ScheduleEventBudgetProjection = 'resolved-stored' | 'audible';

export type ScheduleEventBudgetOptions = Readonly<{
  limit: number;
  /** Persisted validation excludes derived chord notes for legacy compatibility. */
  projection: ScheduleEventBudgetProjection;
  /** Opt in to arrangement MIDI comping and pedal-extended loop periods for audio. */
  includeMidiComp?: boolean;
  /** Apply the WAV range's exclusive tick end to clip, MIDI comp and chord onsets, including pre-roll. */
  exportRange?: Pick<ExportRange, 'endTick'>;
  clipIndex?: ClipIndex;
  density?: Readonly<{
    windowBeats: number;
    maxEventsPerWindow: number;
  }>;
}>;

export const RUNTIME_SCHEDULE_EVENT_BUDGET = {
  limit: MAX_RUNTIME_SCHEDULE_EVENTS,
  projection: 'audible',
  density: {
    windowBeats: RUNTIME_SCHEDULE_DENSITY_WINDOW_BEATS,
    maxEventsPerWindow: MAX_RUNTIME_EVENTS_PER_DENSITY_WINDOW,
  },
} as const satisfies ScheduleEventBudgetOptions;

/** Offline rendering eagerly creates every source node for the whole song. */
export const MAX_WAV_SCHEDULE_EVENTS = 10_000;
export const WAV_SCHEDULE_EVENT_BUDGET = {
  ...RUNTIME_SCHEDULE_EVENT_BUDGET,
  limit: MAX_WAV_SCHEDULE_EVENTS,
  includeMidiComp: true,
} as const satisfies ScheduleEventBudgetOptions;

/** Plain, typed failure raised before a playback schedule is allocated. */
export class ScheduleEventLimitError extends Error {
  readonly code = 'schedule-event-limit-exceeded' as const;

  constructor(
    readonly limit: number,
    readonly observed: number,
    readonly reason: 'total' | 'density' = 'total',
    readonly windowStartBeat?: number,
  ) {
    super(
      reason === 'density'
        ? `Project would create more than ${limit} playback events in one short timeline window; reduce simultaneous notes, drum hits, or linked clip copies`
        : `Project would create more than ${limit} playback events; reduce notes, drum hits, or linked clip copies`,
    );
    this.name = 'ScheduleEventLimitError';
  }
}

function appendFiniteOnset(onsets: number[], onsetBeat: number): void {
  if (Number.isFinite(onsetBeat)) onsets.push(onsetBeat);
}

function saturatingAdd(total: number, amount: number): number {
  if (
    !Number.isSafeInteger(total)
    || total < 0
    || !Number.isSafeInteger(amount)
    || amount < 0
    || total > Number.MAX_SAFE_INTEGER - amount
  ) {
    return Number.MAX_SAFE_INTEGER;
  }
  return total + amount;
}

function midiLoopProjectionNotes(instance: Clip, source: Clip) {
  // The loop period depends on the sustained note ends at this placement.
  if (!instance.loop || !source.notes) return source.notes;
  return resolveSustainedNotes(source.notes, source.controlPoints, instance.lengthBeats);
}

function countUnrangedClipEvents(
  instance: Clip, source: Clip, projection: ScheduleEventBudgetProjection, applySustain: boolean,
): number {
  const notes = projection === 'audible' && instance.type === 'midi'
    ? countMidiClipNoteOccurrences({
        lengthBeats: instance.lengthBeats,
        loop: instance.loop,
        notes: applySustain ? midiLoopProjectionNotes(instance, source) : source.notes,
      })
    : source.notes?.length ?? 0;
  return saturatingAdd(notes, source.drumEvents?.length ?? 0);
}

function realizedChordOnset(project: Project, chord: ChordEvent, resolved: boolean): number | undefined {
  if (!resolved) return chord.startBeat;
  const span = resolveGrooveNoteSpan(
    project, chord.startBeat, chord.durationBeats, chord.startBeat + chord.durationBeats,
  );
  return span ? span.onsetTick / PPQ : undefined;
}

/**
 * Count effective MIDI notes, drum hits and generated chord notes without
 * materializing schedule-event objects. Linked clips count their resolved
 * source payload once per timeline instance.
 */
export function preflightScheduleEventBudget(
  project: Project,
  options: ScheduleEventBudgetOptions,
): ScheduleEventBudgetResult {
  const { limit, projection, includeMidiComp = false } = options;
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new RangeError('schedule event limit must be a positive safe integer');
  }

  const clipIndex = options.clipIndex ?? buildClipIndex(project);
  const exportRange = projection === 'audible' ? options.exportRange : undefined;
  const rangedOnsets: number[] | undefined = exportRange && options.density ? [] : undefined;
  const clipTiming = exportRange ? createClipOnsetTiming(project) : undefined;
  const additionalChordTrackNotes = includeMidiComp ? compHasNotes : undefined;
  let eventCount = 0;
  if (exportRange && clipTiming) {
    visitRealizedChordPitches(project, (chord) => {
      const beat = realizedChordOnset(project, chord, clipTiming.resolved);
      if (beat === undefined || !exportRangeOnsetBeforeEnd(beat, exportRange)) return;
      eventCount = saturatingAdd(eventCount, 1);
      rangedOnsets?.push(beat);
    }, additionalChordTrackNotes);
  } else if (projection === 'audible') {
    eventCount = countRealizedChordNotes(project, additionalChordTrackNotes);
  }
  for (const track of project.tracks) {
    if (track.type === 'master') continue;
    for (const clip of track.clips) {
      const source = resolveClipSource(project, clip, clipIndex);
      if (!source) continue;
      if (exportRange && clipTiming) {
        for (const beat of rangedClipOnsetsFor(project, clip, source, clipTiming, exportRange, includeMidiComp)) {
          eventCount = saturatingAdd(eventCount, 1);
          if (eventCount > limit) {
            return { ok: false, code: 'schedule-event-limit-exceeded', reason: 'total', limit, observed: eventCount };
          }
          rangedOnsets?.push(beat);
        }
        continue;
      }
      eventCount = saturatingAdd(eventCount, countUnrangedClipEvents(clip, source, projection, includeMidiComp));
    }
  }

  if (projection === 'audible' && includeMidiComp && eventCount <= limit) {
    const includeSegment = exportRange ? (start: number) => exportRangeOnsetBeforeEnd(start, exportRange) : undefined;
    for (const folder of project.midiTakeFolders) {
      if (includeSegment && !includeSegment(folder.startBeat)) continue;
      for (const input of midiCompInputs(folder, includeSegment)) {
        const { clip } = input;
        if (exportRange && clipTiming) {
          for (const beat of rangedClipOnsetsFor(project, clip, clip, clipTiming, exportRange, includeMidiComp, input)) {
            eventCount = saturatingAdd(eventCount, 1);
            if (eventCount > limit) {
              return { ok: false, code: 'schedule-event-limit-exceeded', reason: 'total', limit, observed: eventCount };
            }
            rangedOnsets?.push(beat);
          }
          continue;
        }
        // A selected slice or hit costs the same as its flattened clip event.
        // Swing can reduce density, but cannot discount the unranged total.
        eventCount = saturatingAdd(eventCount, countUnrangedClipEvents(clip, clip, projection, includeMidiComp));
        if (eventCount > limit) {
          return { ok: false, code: 'schedule-event-limit-exceeded', reason: 'total', limit, observed: eventCount };
        }
      }
    }
  } else if (projection === 'resolved-stored') {
    for (const container of [...project.midiTakeFolders.flatMap(folder => folder.takes), ...project.liveLoopGrid.cells]) {
      const count = 'notes' in container ? container.notes.length : 'drumEvents' in container ? container.drumEvents.length : 0;
      if (count > limit - eventCount) {
        return { ok: false, code: 'schedule-event-limit-exceeded', reason: 'total', limit, observed: eventCount + count };
      }
      eventCount += count;
    }
    for (const set of project.trackVersions) {
      const owner = project.tracks.find(track => track.id === set.trackId);
      if (!owner) continue;
      for (const { clips } of set.versions) {
        const index = buildClipIndex({ ...project, tracks: [{ ...owner, clips }] });
        for (const clip of clips) {
          const source = resolveClipSource(project, clip, index);
          const count = (source?.notes?.length ?? 0) + (source?.drumEvents?.length ?? 0);
          if (count > limit - eventCount) {
            return { ok: false, code: 'schedule-event-limit-exceeded', reason: 'total', limit, observed: eventCount + count };
          }
          eventCount += count;
        }
      }
    }
  }

  return eventCount > limit
    ? {
        ok: false,
        code: 'schedule-event-limit-exceeded',
        reason: 'total',
        limit,
        observed: eventCount,
      }
    : preflightDensity(project, options, clipIndex, eventCount, rangedOnsets);
}

function createClipOnsetTiming(project: Project) {
  return {
    resolved: isGrooveResolvedMode(project),
    musicalTime: project.timeSignatureMap.length > 0 && project.tempoMap.length > 0
      ? compileMusicalTime(project)
      : null,
    fixedBarBeats: beatsPerBar(project.timeSignature),
  };
}

function* ordinaryDrumOnsets(
  project: Project,
  instance: Clip,
  source: Clip,
  { resolved, musicalTime, fixedBarBeats }: ReturnType<typeof createClipOnsetTiming>,
  compEnd?: number,
): Generator<number> {
  const clipEnd = compEnd ?? instance.startBeat + instance.lengthBeats;
  const legacyEnd = compEnd === undefined ? clipEnd : Math.min(clipEnd, project.lengthBeats);
  const stepsPerBar =
    Number.isSafeInteger(source.stepsPerBar) && (source.stepsPerBar ?? 0) > 0
      ? source.stepsPerBar!
      : 16;
  // Comp hits and their flattened clips use step zero, which lands at the clip
  // start without needing to project the remaining time signature map.
  const drumProjector = musicalTime && source.drumEvents?.some(drum => drum.stepIndex !== 0)
    ? compileDrumStepProjector(stepsPerBar, instance.startBeat, musicalTime)
    : null;
  const swing = source.drumGroove?.swing ?? 0;
  for (const drum of source.drumEvents ?? []) {
    const timing = drumProjector === null
      ? {
          beat: instance.startBeat
            + drum.stepIndex * (fixedBarBeats / stepsPerBar),
          beatsPerBar: fixedBarBeats,
        }
      : projectDrumStep(drumProjector, drum.stepIndex);
    if (resolved) {
      const occurrence = createDrumScheduleEvent(
        instance.trackId, instance.id, { ...source, startBeat: instance.startBeat, lengthBeats: instance.lengthBeats },
        drum, timing.beat, stepsPerBar, timing.beatsPerBar,
      );
      if (compEnd !== undefined) occurrence.payload.clipEndBeat = compEnd;
      const event = resolveGrooveDrumEvent(project, occurrence);
      if (event) yield event.beat;
      continue;
    }
    const onset = applyDrumSwingToOccurrenceBeat(
      timing.beat, drum.stepIndex, swing, stepsPerBar, timing.beatsPerBar,
    );
    // Ranged totals and density only charge hits that can reach a playback window.
    if (Number.isFinite(onset) && onset < legacyEnd) yield onset;
  }
}

function* rangedClipOnsetsFor(
  project: Project,
  instance: Clip,
  source: Clip,
  timing: ReturnType<typeof createClipOnsetTiming>,
  exportRange: Pick<ExportRange, 'endTick'>,
  includeMidiComp: boolean,
  comp?: MidiCompInput,
): Generator<number> {
  if (!exportRangeOnsetBeforeEnd(instance.startBeat, exportRange)) return;
  // Keep take-space positions exact even for comps that cannot be flattened.
  const clipEnd = comp?.endBeat ?? instance.startBeat + instance.lengthBeats;
  if (instance.type === 'midi') {
    const end = Math.min(clipEnd, project.lengthBeats);
    // Keep the authored loop period and skip repeats beyond the range. The
    // tick predicate below handles the half tick that rounds up to the end.
    const pattern = {
      lengthBeats: Math.min(instance.lengthBeats, exportRange.endTick / PPQ - instance.startBeat),
      loop: instance.loop,
      notes: includeMidiComp ? midiLoopProjectionNotes(instance, source) : source.notes,
    };
    for (const occurrence of iterateMidiClipNoteOccurrences(pattern)) {
      let beat = comp?.starts.get(occurrence.note.id) ?? instance.startBeat + occurrence.localStartBeat;
      if (timing.resolved) {
        const span = resolveGrooveNoteSpan(project, beat, occurrence.durationBeats, clipEnd);
        if (!span) continue;
        beat = span.onsetTick / PPQ;
      } else if (beat >= end) continue;
      if (exportRangeOnsetBeforeEnd(beat, exportRange)) yield beat;
    }
  }
  for (const beat of ordinaryDrumOnsets(project, instance, source, timing, comp?.endBeat)) {
    if (exportRangeOnsetBeforeEnd(beat, exportRange)) yield beat;
  }
}

function preflightDensity(
  project: Project,
  options: ScheduleEventBudgetOptions,
  clipIndex: ClipIndex,
  eventCount: number,
  rangedOnsets?: number[],
): ScheduleEventBudgetResult {
  const density = options.density;
  if (!density) return { ok: true, eventCount, limit: options.limit };
  if (
    !Number.isFinite(density.windowBeats)
    || density.windowBeats <= 0
    || !Number.isSafeInteger(density.maxEventsPerWindow)
    || density.maxEventsPerWindow <= 0
  ) {
    throw new RangeError('schedule density limits must be positive finite values');
  }

  const onsets = rangedOnsets ?? [];
  // Resolved mode counts the shared resolver's onsets; legacy mode is main's.
  const resolved = isGrooveResolvedMode(project);
  if (options.projection === 'audible' && !rangedOnsets) {
    visitRealizedChordPitches(project, (chord) => {
      const beat = realizedChordOnset(project, chord, resolved);
      if (beat !== undefined) onsets.push(beat);
    }, options.includeMidiComp ? compHasNotes : undefined);
    if (options.includeMidiComp) {
      for (const folder of project.midiTakeFolders) {
        for (const input of midiCompInputs(folder)) {
          for (const { beat } of compOnsets(project, input)) onsets.push(beat);
        }
      }
    }
  }

  if (!rangedOnsets) {
    const timing = createClipOnsetTiming(project);
    for (const track of project.tracks) {
      if (track.type === 'master') continue;
      for (const instance of track.clips) {
        const source = resolveClipSource(project, instance, clipIndex);
        if (!source) continue;
        if (options.projection === 'audible' && instance.type === 'midi') {
          const midiPattern = {
            lengthBeats: instance.lengthBeats,
            loop: instance.loop,
            notes: options.includeMidiComp ? midiLoopProjectionNotes(instance, source) : source.notes,
          } as const;
          const occurrenceCount = countMidiClipNoteOccurrences(midiPattern);
          visitMidiClipNoteOccurrences(midiPattern, occurrenceCount, (occurrence) => {
            const beat = instance.startBeat + occurrence.localStartBeat;
            if (!resolved) {
              appendFiniteOnset(onsets, beat);
              return;
            }
            const span = resolveGrooveNoteSpan(
              project, beat, occurrence.durationBeats, instance.startBeat + instance.lengthBeats,
            );
            if (span) onsets.push(span.onsetTick / PPQ);
          });
        } else {
          for (const note of source.notes ?? []) {
            appendFiniteOnset(onsets, instance.startBeat + note.startBeat);
          }
        }
        for (const beat of ordinaryDrumOnsets(project, instance, source, timing)) onsets.push(beat);
      }
    }
  }

  onsets.sort((left, right) => left - right);
  let windowStart = 0;
  for (let windowEnd = 0; windowEnd < onsets.length; windowEnd += 1) {
    const endBeat = onsets[windowEnd]!;
    while (
      windowStart < windowEnd
      && endBeat - onsets[windowStart]! >= density.windowBeats
    ) {
      windowStart += 1;
    }
    const observed = windowEnd - windowStart + 1;
    if (observed > density.maxEventsPerWindow) {
      return {
        ok: false,
        code: 'schedule-event-limit-exceeded',
        reason: 'density',
        limit: density.maxEventsPerWindow,
        observed,
        windowStartBeat: onsets[windowStart],
      };
    }
  }
  return { ok: true, eventCount, limit: options.limit };
}

export function assertScheduleEventBudget(
  project: Project,
  options: ScheduleEventBudgetOptions = RUNTIME_SCHEDULE_EVENT_BUDGET,
): number {
  const result = preflightScheduleEventBudget(project, options);
  if (!result.ok) {
    throw new ScheduleEventLimitError(
      result.limit,
      result.observed,
      result.reason,
      result.windowStartBeat,
    );
  }
  return result.eventCount;
}
