// Goal evaluation — project predicates and event matching

import {
  buildClipIndex,
  isLearningTrack,
  type Track,
  resolveClipContent,
  type Project,
} from '@cts/project-model';
import type {
  AppEvent,
  AppEventType,
  EventMatch,
  ProjectPredicate,
  StepGoal,
  TrackRef,
} from './types.js';

// ─── Project Predicate Evaluator ──────────────────────────────────────────────

export function resolvePredicateTracks(project: Project, ref: TrackRef): Track[] {
  if (ref.trackRole) {
    const owners = project.tracks.filter((track) => isLearningTrack(track, ref.trackRole));
    if (owners.length) return owners;
  }
  return project.tracks.filter((track) =>
    track.name === ref.trackName && (!ref.trackRole || track.role === 'general'),
  );
}

function* noteTracks(project: Project, ref: TrackRef, collectPitches: boolean) {
  const index = buildClipIndex(project);
  for (const track of resolvePredicateTracks(project, ref)) {
    const present = new Set<number>();
    let count = 0;
    for (const clip of track.clips) {
      const notes = resolveClipContent(project, clip, index)?.notes ?? [];
      count += notes.length;
      if (collectPitches) {
        for (const note of notes) present.add(note.pitch % 12);
      }
    }
    yield { name: track.name, count, present };
  }
}

export function bestNoteTrack(project: Project, ref: TrackRef) {
  let best: { name: string; count: number } | undefined;
  for (const { name, count } of noteTracks(project, ref, false)) {
    if (!best || count > best.count) best = { name, count };
  }
  return best;
}

/** Prefer coverage over raw note count. Never pool notes across tracks. */
export function pitchCoverage(
  predicate: Extract<ProjectPredicate, { type: 'pitchClassesPresent' }>,
  project: Project,
) {
  const required = new Set(predicate.pitchClasses);
  let best: { name: string; count: number; missing: number[]; extra: number[] } | undefined;
  for (const { name, count, present } of noteTracks(project, predicate, true)) {
    const missing = [...required].filter(pc => !present.has(pc));
    if (!best || missing.length < best.missing.length ||
        (missing.length === best.missing.length && count > best.count)) {
      const extra = [...present].filter(pc => !required.has(pc));
      best = { name, count, missing, extra };
    }
  }
  const remaining = Math.max(0, (predicate.minNotes ?? 0) - (best?.count ?? 0));
  return {
    track: best?.name,
    matched: required.size - (best?.missing.length ?? required.size),
    missing: best?.missing ?? [...required],
    extra: best?.extra ?? [],
    remaining,
    satisfied: best?.missing.length === 0 && remaining === 0,
  };
}

export function evaluateProjectPredicate(
  predicate: ProjectPredicate,
  project: Project,
): boolean {
  switch (predicate.type) {
    case 'chordCountAtLeast': {
      return project.chordTrack.length >= predicate.value;
    }

    case 'progressionEquals': {
      const symbols = project.chordTrack
        .slice()
        .sort((a, b) => a.startBeat - b.startBeat)
        .map((c) => c.symbol);
      if (symbols.length !== predicate.symbols.length) return false;
      return predicate.symbols.every((s, i) => symbols[i] === s);
    }

    case 'drumLaneActive': {
      const clipIndex = buildClipIndex(project);
      for (const track of project.tracks) {
        if (track.type !== 'drum') continue;
        let activeStepCount = 0;
        for (const clip of track.clips) {
          const effectiveClip = resolveClipContent(project, clip, clipIndex);
          if (!effectiveClip?.drumEvents) continue;
          activeStepCount += effectiveClip.drumEvents.filter(
            (e) => e.lane === predicate.lane,
          ).length;
          if (activeStepCount >= predicate.minSteps) return true;
        }
      }
      return false;
    }

    case 'pitchClassesPresent':
      return pitchCoverage(predicate, project).satisfied;

    case 'noteCountAtLeast': {
      const best = bestNoteTrack(project, predicate);
      return !!best && best.count >= predicate.value;
    }

    case 'hasSection': {
      return project.sections.some((s) => s.type === predicate.sectionType);
    }

    case 'bpmInRange': {
      return project.bpm >= predicate.min && project.bpm <= predicate.max;
    }

    case 'trackVolumeInRange': {
      for (const track of resolvePredicateTracks(project, predicate)) {
        if (track.volume >= predicate.min && track.volume <= predicate.max) {
          return true;
        }
      }
      return false;
    }

  }
}

// ─── Event Matching ───────────────────────────────────────────────────────────

/** Match keys compared for equality against the payload field of the same name. */
const EQUALITY_KEYS = [
  'pitch', 'inScale', 'key', 'scale', 'lane', 'trackName', 'format',
  'effectType', 'trackType', 'sampleRate', 'bitDepth',
] as const;

/**
 * Whether the event's payload satisfies every condition in `match`.
 *
 * The payload comes from app code but is treated as untrusted: it must be a
 * non-null, non-array object, only its own properties count, and any throw
 * (hostile getter, revoked Proxy) is a non-match rather than an exception.
 */
function matchesEventMatch(event: AppEvent, match: EventMatch, project?: Project): boolean {
  try {
    const payload: unknown = event.payload;
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return false;
    const read = (key: string): unknown => (
      Object.hasOwn(payload, key) ? (payload as Record<string, unknown>)[key] : undefined
    );
    if (match.chordSymbol !== undefined) {
      const symbol = read('chordSymbol');
      if ((symbol === undefined ? '' : symbol) !== match.chordSymbol) return false;
    }
    if (match.trackRole && project) {
      const trackId = read('trackId');
      const tracks = resolvePredicateTracks(project, {
        trackRole: match.trackRole,
        trackName: match.trackName ?? '',
      });
      if (!tracks.some((track) => track.id === trackId)) return false;
    }
    for (const key of EQUALITY_KEYS) {
      if (key === 'trackName' && match.trackRole && project) continue;
      const wanted = match[key];
      if (wanted !== undefined && read(key) !== wanted) return false;
    }
    if (match.swingAtLeast !== undefined) {
      const swing = read('swing');
      if (typeof swing !== 'number' || swing < match.swingAtLeast) return false;
    }
    return true;
  } catch {
    return false;
  }
}

// ─── Event-based goal evaluation ─────────────────────────────────────────────

export function hasEventType(event: AppEvent, type: AppEventType): boolean {
  try {
    return event.type === type;
  } catch {
    return false;
  }
}

/**
 * Returns whether the accumulated event count satisfies the goal.
 * currentCount is the number of matching events seen before this one.
 */
export function evaluateEventGoal(
  eventType: AppEventType,
  match: EventMatch | undefined,
  requiredCount: number,
  event: AppEvent,
  currentCount: number,
  project?: Project,
): { matches: boolean; newCount: number } {
  if (!hasEventType(event, eventType)) {
    return { matches: false, newCount: currentCount };
  }
  if (match && !matchesEventMatch(event, match, project)) {
    return { matches: false, newCount: currentCount };
  }
  const newCount = currentCount + 1;
  return { matches: newCount >= requiredCount, newCount };
}

// ─── Combined goal check (called by engine on each event) ────────────────────

export function checkGoalOnEvent(
  goal: StepGoal,
  event: AppEvent,
  project: Project,
  eventCount: number,
): { satisfied: boolean; newEventCount: number } {
  if (goal.kind === 'exercise') {
    return { satisfied: false, newEventCount: eventCount };
  }

  if (goal.kind === 'project') {
    const satisfied = evaluateProjectPredicate(goal.predicate, project);
    return { satisfied, newEventCount: eventCount };
  }

  // goal.kind === 'event'
  const required = goal.count ?? 1;
  const { matches, newCount } = evaluateEventGoal(
    goal.eventType,
    goal.match,
    required,
    event,
    eventCount,
    project,
  );
  return { satisfied: matches, newEventCount: newCount };
}
