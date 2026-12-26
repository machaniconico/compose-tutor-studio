import { effectiveMasterTrackId, automationParameterGroup, type AutomationParameterGroup } from '@cts/project-model';
import type { InsertLanes } from './effects';
import { normalizeEffectConfig } from './effects';
import { clampVolume, scheduleAudioParam } from './mixState';
import { automationTargetKey, isPlaybackTarget, evaluateAutomationCurve, MAX_AUTOMATION_POINTS_PER_LANE } from '@cts/project-model';
import type {
  AutomationLane,
  AutomationPoint,
  AutomationReadState,
  AutomationTarget,
  Project,
  Track,
} from '@cts/project-model';
import { beatToTime, timeToBeat, type LoopRegion, type TempoSource } from './scheduler';

export type AutomationCommand = Readonly<{
  beat: number;
  value: number;
  interpolation: 'hold' | 'linear';
}>;

/** One shared precedence resolver for live and offline rendering. */
export function isAutomationReadEnabled(
  readState: AutomationReadState,
  lane: AutomationLane,
  suspended?: readonly AutomationParameterGroup[] | ReadonlySet<AutomationParameterGroup>,
): boolean {
  const group = automationParameterGroup(lane.target);
  if (suspended && group && ('has' in suspended ? suspended.has(group) : suspended.includes(group))) return false;
  return (isPlaybackTarget(lane.target) || isV14ReadTarget(lane.target))
    && readState.globalEnabled
    && !readState.disabledTrackIds.includes(lane.target.trackId)
    && !lane.bypassed;
}

function lastPointAtOrBefore(
  points: readonly AutomationPoint[],
  beat: number,
): number {
  let low = 0;
  let high = points.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if ((points[middle]?.beat ?? Number.POSITIVE_INFINITY) <= beat) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low - 1;
}

/** Evaluate a lane; before its first point the persisted Track scalar is used. */
export function automationValueAt(
  lane: AutomationLane,
  baseValue: number,
  beat: number,
  curveSteps?: number,
): number {
  const previousIndex = lastPointAtOrBefore(lane.points, beat);
  const previous = lane.points[previousIndex];
  if (!previous) return baseValue;
  const next = lane.points[previousIndex + 1];
  if (
    previous.interpolation !== 'linear' ||
    !next ||
    !(next.beat > previous.beat)
  ) {
    return previous.value;
  }
  const progress = Math.min(
    1,
    Math.max(0, (beat - previous.beat) / (next.beat - previous.beat)),
  );
  if (!isCurvedSegment(previous)) {
    return evaluateAutomationCurve(previous.value, next.value, progress);
  }
  const steps = curveSteps ?? automationCurveSteps(lane.points);
  if (steps === 1) return evaluateAutomationCurve(previous.value, next.value, progress);
  // Point editing evaluates the original shape. Scheduling supplies its
  // subdivision count so arbitrary window edges lie on the same WAV polyline.
  if (curveSteps === undefined) {
    return evaluateAutomationCurve(previous.value, next.value, progress, previous.curve);
  }
  const position = progress * steps;
  const step = Math.min(steps - 1, Math.floor(position));
  const from = evaluateAutomationCurve(previous.value, next.value, step / steps, previous.curve);
  const to = evaluateAutomationCurve(previous.value, next.value, (step + 1) / steps, previous.curve);
  return evaluateAutomationCurve(from, to, position - step);
}

function isCurvedSegment(point: AutomationPoint): boolean {
  return point.interpolation === 'linear' && Math.abs(point.curve ?? 0) >= 1e-6;
}

const curvedSegmentCounts = new WeakMap<readonly AutomationPoint[], number>();

// Anchor samples to the source interval, independent of lookahead windows.
// Reserve room for persisted points, tempo splits and both window endpoints.
export function automationCurveSteps(points: readonly AutomationPoint[], tempoCount = 0): number {
  let curvedSegmentCount = curvedSegmentCounts.get(points);
  if (curvedSegmentCount === undefined) {
    curvedSegmentCount = 0;
    for (let index = 0; index < points.length - 1; index += 1) {
      if (isCurvedSegment(points[index]!)) curvedSegmentCount += 1;
    }
    curvedSegmentCounts.set(points, curvedSegmentCount);
  }
  if (curvedSegmentCount === 0) return 1;
  const budget = MAX_AUTOMATION_POINTS_PER_LANE - points.length - tempoCount - 2;
  return Math.max(1, Math.min(16, 1 + Math.floor(budget / curvedSegmentCount)));
}

function commandsOnce(
  lane: AutomationLane,
  baseValue: number,
  startBeat: number,
  endBeat: number,
  includeEnd: boolean,
  tempoChangeBeats: readonly number[],
  steps: number,
  resetAtEnd = false,
  tempo?: TempoSource,
): AutomationCommand[] {
  if (!(endBeat > startBeat)) return [];
  const at = (beat: number) => automationValueAt(lane, baseValue, beat, steps);
  // Window cuts must land on the time-linear ramp between canonical commands.
  function edge(beat: number) {
    const index = lastPointAtOrBefore(lane.points, beat);
    const a = lane.points[index], b = lane.points[index + 1];
    if (!tempo || a?.interpolation !== 'linear' || !b || a.beat === beat) return at(beat);
    const width = (b.beat - a.beat) / (isCurvedSegment(a) ? steps : 1);
    let left = a.beat + Math.floor((beat - a.beat) / width) * width;
    let right = left + width;
    for (const knot of tempoChangeBeats) {
      if (knot > beat) { right = Math.min(right, knot); break; }
      left = Math.max(left, knot);
    }
    if (beat <= left || beat >= right) return at(beat);
    return evaluateAutomationCurve(at(left), at(right),
      beatToTime(beat, tempo, left, 0) / beatToTime(right, tempo, left, 0));
  }
  const commands: AutomationCommand[] = [{
    beat: startBeat,
    value: edge(startBeat),
    interpolation: 'hold',
  }];
  const commandBeats = new Set([startBeat]);

  const firstIndex = lastPointAtOrBefore(lane.points, startBeat) + 1;
  for (let index = firstIndex; index < lane.points.length; index += 1) {
    const point = lane.points[index]!;
    const previous = lane.points[index - 1];
    if (previous && isCurvedSegment(previous)) {
      for (let step = 1; step < steps; step += 1) {
        const beat = previous.beat + (point.beat - previous.beat) * (step / steps);
        if (beat >= endBeat || beat >= point.beat) break;
        if (beat <= startBeat || commandBeats.has(beat)) continue;
        commands.push({
          beat,
          value: evaluateAutomationCurve(previous.value, point.value, step / steps, previous.curve),
          interpolation: 'linear',
        });
        commandBeats.add(beat);
      }
    }
    if (point.beat > endBeat || (!includeEnd && point.beat === endBeat)) break;
    commands.push({
      beat: point.beat,
      value: point.value,
      interpolation: previous?.interpolation === 'linear' ? 'linear' : 'hold',
    });
    commandBeats.add(point.beat);
  }

  // AudioParam linear ramps are linear in seconds, while persisted automation
  // is linear in beats. Splitting every linear segment at a tempo change makes
  // those two curves equivalent inside each constant-tempo interval.
  for (const beat of tempoChangeBeats) {
    if (beat <= startBeat || beat > endBeat || commandBeats.has(beat)) continue;
    const previousIndex = lastPointAtOrBefore(lane.points, beat);
    const exactPoint = previousIndex >= 0 && lane.points[previousIndex]?.beat === beat;
    const intervalPoint = exactPoint
      ? lane.points[previousIndex - 1]
      : lane.points[previousIndex];
    if (intervalPoint?.interpolation !== 'linear') continue;
    commands.push({
      beat,
      value: at(beat),
      interpolation: 'linear',
    });
    commandBeats.add(beat);
  }

  const previousIndex = lastPointAtOrBefore(lane.points, endBeat);
  const exactEndPoint = previousIndex >= 0 && lane.points[previousIndex]?.beat === endBeat;
  const intervalPoint = exactEndPoint
    ? lane.points[previousIndex - 1]
    : lane.points[previousIndex];
  if (
    (!exactEndPoint || !includeEnd)
    && intervalPoint?.interpolation === 'linear'
    && !commandBeats.has(endBeat)
  ) {
    commands.push({
      beat: endBeat,
      value: edge(endBeat),
      interpolation: 'linear',
    });
  }
  commands.sort((left, right) => left.beat - right.beat);
  // Finish a shaped ramp just before the loop reset. Preserve the legacy
  // ramp/hold pair at the same beat for straight lanes.
  if (resetAtEnd && intervalPoint?.interpolation === 'linear' && (tempo || isCurvedSegment(intervalPoint)) && commands.length > 1) {
    const last = commands.length - 1;
    const priorBeat = commands[last - 1]!.beat;
    const beat = endBeat - Math.min(1e-7, (endBeat - priorBeat) / 2);
    if (beat > priorBeat && beat < endBeat) {
      commands[last] = { ...commands[last]!, beat };
    } else {
      commands.pop();
    }
  }
  return commands;
}

/** Build sample-accurate commands for a lookahead window, repeating inside a loop. */
export function automationCommandsInWindow(
  lane: AutomationLane,
  baseValue: number,
  startBeat: number,
  endBeat: number,
  loop: LoopRegion | null = null,
  includeEnd = false,
  tempoChangeBeats: readonly number[] = [],
  sourceTempo?: TempoSource,
): AutomationCommand[] {
  if (lane.bypassed) return [];
  if (!(endBeat > startBeat)) return [];
  const steps = automationCurveSteps(lane.points, tempoChangeBeats.length);
  const tempo = isV14ReadTarget(lane.target) ? sourceTempo ?? 120 : undefined;
  if (!loop || !(loop.endBeat > loop.startBeat)) {
    return commandsOnce(
      lane,
      baseValue,
      startBeat,
      endBeat,
      includeEnd,
      tempoChangeBeats,
      steps, false, tempo,
    );
  }

  const commands: AutomationCommand[] = [];
  if (startBeat < loop.startBeat) {
    commands.push(...commandsOnce(
      lane,
      baseValue,
      startBeat,
      Math.min(endBeat, loop.startBeat),
      false,
      tempoChangeBeats,
      steps,
      !tempo && endBeat > loop.startBeat, tempo,
    ));
  }
  if (endBeat <= loop.startBeat) return commands;

  const loopLength = loop.endBeat - loop.startBeat;
  const firstCycle = Math.floor(
    (Math.max(startBeat, loop.startBeat) - loop.startBeat) / loopLength,
  );
  const endCycle = Math.ceil((endBeat - loop.startBeat) / loopLength);
  for (let cycle = firstCycle; cycle < endCycle; cycle += 1) {
    const offset = cycle * loopLength;
    const sourceStart = Math.max(loop.startBeat, startBeat - offset);
    const sourceEnd = Math.min(loop.endBeat, endBeat - offset);
    for (const command of commandsOnce(
      lane,
      baseValue,
      sourceStart,
      sourceEnd,
      false,
      tempoChangeBeats,
      steps,
      cycle + 1 < endCycle || (!!tempo && sourceEnd === loop.endBeat), tempo,
    )) {
      commands.push({ ...command, beat: command.beat + offset });
    }
  }
  return commands;
}

export function automationBaseValue(track: Track, target: AutomationTarget, routing?: Project['audioRouting']): number {
  switch (target.type) {
    case 'track-volume': return track.volume;
    case 'track-pan': return track.pan;
    case 'track-send-level': return clampVolume(routing?.sends.find(s => s.id === target.sendId)?.gain);
    case 'track-insert-param': {
      const effect = track.effects.find(e => e.id === target.effectId);
      return effect ? normalizeEffectConfig(effect).params[target.param] ?? 0 : 0;
    }
    default: return 0;
  }
}

/** At most one lane per target is accepted by schema validation. */
export function automationLaneForTrack(
  lanes: readonly AutomationLane[],
  trackId: string,
  type: AutomationTarget['type'],
): AutomationLane | null {
  return lanes.find((lane) => isPlaybackTarget(lane.target) && lane.target.trackId === trackId && lane.target.type === type)
    ?? null;
}

/** Only tracks with an audible cutoff change need to schedule filter detune. */
export function activeFilterCutoffLanes(
  project: Project,
): ReadonlyMap<string, AutomationLane> {
  return new Map(project.automationLanes
    .filter((lane) =>
      lane.target.type === 'track-filter-cutoff'
      && isAutomationReadEnabled(project.automationReadState, lane)
      && lane.points.some((point) => point.value !== 0),
    )
    .map((lane) => [lane.target.trackId, lane]));
}

/** Schedule the stored octave curve over one synth voice, including its release. */
export function scheduleFilterCutoff(
  detune: AudioParam,
  lane: AutomationLane,
  startBeat: number,
  startTime: number,
  stopTime: number,
  tempo: TempoSource,
  lengthBeats: number,
  loop: LoopRegion | null,
  tempoChangeBeats: readonly number[],
): void {
  const endBeat = Math.min(
    timeToBeat(stopTime, tempo, startBeat, startTime),
    loop ? Infinity : lengthBeats,
  );
  for (const command of automationCommandsInWindow(
    lane, 0, startBeat, endBeat, loop, loop === null, tempoChangeBeats,
  )) {
    const time = beatToTime(command.beat, tempo, startBeat, startTime);
    const cents = command.value * 1200;
    scheduleAudioParam(detune, cents, time, command.interpolation);
  }
}

export type V14ReadTarget = Extract<AutomationTarget, { type: 'track-send-level' | 'track-insert-param' | 'master-pan' }>;
export function isV14ReadTarget(target: AutomationTarget): target is V14ReadTarget {
  return target.type === 'track-send-level' || target.type === 'track-insert-param' || target.type === 'master-pan';
}

export function automationLaneForTarget(lanes: readonly AutomationLane[], target: AutomationTarget) {
  const key = automationTargetKey(target);
  return lanes.find(l => automationTargetKey(l.target) === key) ?? null;
}

export type AutomationParamWriter<T = 'hold' | 'linear' | number> = (value: number, when: number, interpolation: T) => void;
export type AutomationScheduleWindow = {
  startBeat: number; endBeat: number; includeEnd: boolean; loop: LoopRegion | null;
  tempoChangeBeats: readonly number[]; sourceTempo: TempoSource; transportTempo: TempoSource;
  anchorBeat: number; anchorTime: number;
};

export function scheduleAutomationWindow(lane: AutomationLane, baseValue: number, w: AutomationScheduleWindow, write: AutomationParamWriter<AutomationCommand['interpolation']>) {
  for (const c of automationCommandsInWindow(lane, baseValue, w.startBeat, w.endBeat, w.loop,
    w.includeEnd, w.tempoChangeBeats, w.sourceTempo)) {
    write(c.value, beatToTime(c.beat, w.transportTempo, w.anchorBeat, w.anchorTime), c.interpolation);
  }
}

export function activeRead(project: Project, lane: AutomationLane) {
  return lane.points.length > 0 && isAutomationReadEnabled(project.automationReadState, lane);
}

// One eligibility rule for preflight, graph construction and tail planning.
export function insertLanes(project: Project, track: Track): InsertLanes {
  const result: InsertLanes = new Map();
  for (const lane of project.automationLanes) {
    const t = lane.target;
    if (t.type !== 'track-insert-param' || t.trackId !== track.id || !activeRead(project, lane)) continue;
    const fx = track.effects.find(e => e.id === t.effectId);
    if (!fx?.enabled || (t.param === 'delayTime' && normalizeEffectConfig(fx).params.tempoSync)) continue;
    const params = result.get(fx.id) ?? new Map();
    params.set(t.param, lane);
    result.set(fx.id, params);
  }
  return result;
}

export function masterControls(project: Project) {
  const track = project.tracks.find(t => t.type === 'master');
  const lanes = track && insertLanes(project, track);
  const effects = track?.effects.filter(e => lanes?.has(e.id)) ?? [];
  const pan = project.automationLanes.some(l => l.target.type === 'master-pan' && l.target.trackId === track?.id
    && activeRead(project, l) && l.points.some(p => p.value !== 0));
  return { pan, effects, lanes };
}

export function hasInsertAutomation(project: Project, type: 'reverb' | 'compressor', scope?: ReadonlySet<string>) {
  return project.tracks.some(track => {
    if (track.type === 'master' ? track.id !== effectiveMasterTrackId(project) : scope && !scope.has(track.id)) return false;
    const lanes = insertLanes(project, track);
    return track.effects.some(e => e.type === type && (type === 'reverb' ? lanes.get(e.id)?.has('decay') : lanes.has(e.id)));
  });
}
