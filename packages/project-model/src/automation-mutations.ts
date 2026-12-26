// Pure, no-throw automation commands. The application store owns timestamps
// and turns each successful Project replacement into one Undo history entry.

import { collectProjectEntityIds, makeId } from './ids';
import {
  encodeProjectJson,
  MAX_PROJECT_STRING_LENGTH,
  type ProjectCodecIssue,
} from './project-codec';
import type {
  AutomationInterpolation,
  AutomationLane,
  AutomationPoint,
  AutomationTarget,
  Project,
  Track,
} from './types';
import {
  MAX_AUTOMATION_LANES,
  MAX_AUTOMATION_POINTS_PER_LANE,
} from './validation';
import {
  automationTargetTypesForTrack,
  automationValueRange,
  automationTargetKey,
  isAutomationTargetType,
  isSupportedAutomationTarget,
} from './automation-targets';

export type AutomationIdFactory = (kind: 'lane' | 'point') => string;

export type AutomationMutationErrorCode =
  | 'track-not-found'
  | 'master-protected'
  | 'lane-not-found'
  | 'point-not-found'
  | 'invalid-target'
  | 'invalid-beat'
  | 'invalid-value'
  | 'invalid-curve'
  | 'invalid-interpolation'
  | 'invalid-bypassed'
  | 'invalid-read-enabled'
  | 'point-beat-conflict'
  | 'lane-limit'
  | 'point-limit'
  | 'duplicate-id'
  | 'id-factory-failed'
  | 'project-not-adoptable'
  | 'invalid-automation'
  | 'unexpected';

export type AutomationMutationError = Readonly<{
  code: AutomationMutationErrorCode;
  message: string;
  issues?: readonly ProjectCodecIssue[];
}>;

export type AutomationMutationResult =
  | Readonly<{
      ok: true;
      project: Project;
      changed: boolean;
      trackId: string;
      laneId: string;
      pointId?: string;
    }>
  | Readonly<{ ok: false; error: AutomationMutationError }>;

export type AutomationReadMutationResult =
  | Readonly<{
      ok: true;
      project: Project;
      changed: boolean;
      trackId?: string;
    }>
  | Readonly<{ ok: false; error: AutomationMutationError }>;

export type AddAutomationPointInput = Readonly<{
  target: AutomationTarget;
  beat: number;
  value: number;
  interpolation: AutomationInterpolation;
  curve?: number;
}>;

export type AddAutomationPointOptions = Readonly<{
  laneId?: string;
  pointId?: string;
  idFactory?: AutomationIdFactory;
}>;

export type UpdateAutomationPointPatch = Readonly<Partial<Pick<
  AutomationPoint,
  'beat' | 'value' | 'interpolation' | 'curve'
>>>;

type AutomationMutationFailure = Readonly<{
  ok: false;
  error: AutomationMutationError;
}>;

type ValidTarget = Readonly<{
  target: AutomationTarget;
  track: Track;
}>;

type TargetValidationResult =
  | Readonly<{ ok: true; value: ValidTarget }>
  | Readonly<{ ok: false; result: AutomationMutationFailure }>;

type IdAllocationResult =
  | Readonly<{ ok: true; id: string }>
  | Readonly<{ ok: false; result: AutomationMutationFailure }>;

const defaultIdFactory: AutomationIdFactory = (kind) =>
  makeId(kind === 'lane' ? 'automation-lane' : 'automation-point');

function failure(
  code: AutomationMutationErrorCode,
  message: string,
  issues?: readonly ProjectCodecIssue[],
): AutomationMutationFailure {
  return {
    ok: false,
    error: { code, message, ...(issues === undefined ? {} : { issues }) },
  };
}

function success(
  project: Project,
  trackId: string,
  laneId: string,
  changed: boolean,
  pointId?: string,
): AutomationMutationResult {
  return {
    ok: true,
    project,
    changed,
    trackId,
    laneId,
    ...(pointId === undefined ? {} : { pointId }),
  };
}

function codecFailure(
  project: Project,
  code: 'project-not-adoptable' | 'invalid-automation',
): AutomationMutationFailure | null {
  try {
    const encoded = encodeProjectJson(project);
    if (encoded.ok) return null;
    const first = encoded.error.issues[0];
    return failure(
      code,
      code === 'project-not-adoptable'
        ? `Project codec rejected the automation source.${first ? ` ${first.path}: ${first.message}` : ''}`
        : `Automation change was rejected.${first ? ` ${first.path}: ${first.message}` : ''}`,
      encoded.error.issues,
    );
  } catch {
    return failure(
      code,
      code === 'project-not-adoptable'
        ? 'Project codec could not safely inspect the automation source.'
        : 'Project codec could not safely inspect the automation change.',
    );
  }
}

function runMutation<T extends AutomationReadMutationResult = AutomationMutationResult>(
  project: Project,
  build: () => T,
): T | AutomationMutationFailure {
  try {
    const inputFailure = codecFailure(project, 'project-not-adoptable');
    if (inputFailure) return inputFailure;
    const built = build();
    if (!built.ok || !built.changed) return built;
    return codecFailure(built.project, 'invalid-automation') ?? built;
  } catch {
    return failure('unexpected', 'The automation change could not be completed safely.');
  }
}

/** Set the project-wide automation Read gate without touching any curve. */
export function setGlobalAutomationReadEnabled(
  project: Project,
  enabled: boolean,
): AutomationReadMutationResult {
  return runMutation<AutomationReadMutationResult>(project, () => {
    if (typeof enabled !== 'boolean') {
      return failure('invalid-read-enabled', 'Global automation Read state must be a boolean.');
    }
    if (project.automationReadState.globalEnabled === enabled) {
      return { ok: true, project, changed: false };
    }
    return {
      ok: true,
      changed: true,
      project: {
        ...project,
        automationReadState: {
          ...project.automationReadState,
          globalEnabled: enabled,
        },
      },
    };
  });
}

/** Set one supported Track Read gate, stored in canonical project order. */
export function setTrackAutomationReadEnabled(
  project: Project,
  trackId: string,
  enabled: boolean,
): AutomationReadMutationResult {
  return runMutation<AutomationReadMutationResult>(project, () => {
    const track = project.tracks.find((candidate) => candidate.id === trackId);
    if (!track) return failure('track-not-found', `Track not found: ${String(trackId)}`);
    if (automationTargetTypesForTrack(project, track.id).length === 0) {
      return failure('master-protected', 'Automation Read is not supported for this Master.');
    }
    if (typeof enabled !== 'boolean') {
      return failure('invalid-read-enabled', 'Track automation Read state must be a boolean.');
    }
    const currentlyEnabled = !project.automationReadState.disabledTrackIds.includes(trackId);
    if (currentlyEnabled === enabled) {
      return { ok: true, project, changed: false, trackId };
    }
    const disabled = new Set(project.automationReadState.disabledTrackIds);
    if (enabled) disabled.delete(trackId);
    else disabled.add(trackId);
    return {
      ok: true,
      project: {
        ...project,
        automationReadState: {
          ...project.automationReadState,
          disabledTrackIds: project.tracks
            .filter((candidate) =>
              automationTargetTypesForTrack(project, candidate.id).length > 0
              && disabled.has(candidate.id))
            .map((candidate) => candidate.id),
        },
      },
      changed: true,
      trackId,
    };
  });
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateTarget(project: Project, value: unknown): TargetValidationResult {
  if (!isRecord(value) || !Object.hasOwn(value, 'type') || !Object.hasOwn(value, 'trackId')) {
    return {
      ok: false,
      result: failure('invalid-target', 'Automation target must be an object.'),
    };
  }
  const type = value.type;
  const trackId = value.trackId;
  if (
    !isAutomationTargetType(type)
    || typeof trackId !== 'string'
    || trackId.length === 0
    || trackId.length > MAX_PROJECT_STRING_LENGTH
  ) {
    return {
      ok: false,
      result: failure(
        'invalid-target',
        'Automation target must identify a supported control on a bounded track id.',
      ),
    };
  }
  const track = project.tracks.find((candidate) => candidate.id === trackId);
  if (track === undefined) {
    return {
      ok: false,
      result: failure('track-not-found', `Track not found: ${trackId}`),
    };
  }
  if (type === 'tempo') return { ok: false, result: failure('invalid-target', 'Edit tempo in the tempo map.') };
  const target = value as AutomationTarget;
  if (!isSupportedAutomationTarget(project, target)) {
    return {
      ok: false,
      result: failure(
        track.type === 'master' && type !== 'track-filter-cutoff' ? 'master-protected' : 'invalid-target',
        track.type === 'master'
          ? 'Choose a supported control on the first Master track.'
          : 'Automation target is not supported for this Track.',
      ),
    };
  }
  return {
    ok: true,
    value: {
      target,
      track,
    },
  };
}

function validateBeat(project: Project, beat: unknown): AutomationMutationFailure | null {
  if (
    typeof beat !== 'number'
    || !Number.isFinite(beat)
    || beat < 0
    || beat > project.lengthBeats
  ) {
    return failure(
      'invalid-beat',
      `Automation point beat must be finite and between 0 and ${project.lengthBeats}.`,
    );
  }
  return null;
}

function validateValue(
  target: AutomationTarget,
  value: unknown,
): AutomationMutationFailure | null {
  const [minimum, maximum] = automationValueRange(target.type);
  if (
    typeof value !== 'number'
    || !Number.isFinite(value)
    || value < minimum
    || value > maximum
  ) {
    return failure(
      'invalid-value',
      `${target.type} automation value must be finite and between ${minimum} and ${maximum}.`,
    );
  }
  return null;
}

function validateCurve(curve: number | undefined): AutomationMutationFailure | null {
  return curve === undefined || (Number.isFinite(curve) && Math.abs(curve) <= 1)
    ? null
    : failure('invalid-curve', 'Automation curve must be between -1 and 1.');
}

function validateInterpolation(value: unknown): AutomationMutationFailure | null {
  if (value !== 'hold' && value !== 'linear') {
    return failure(
      'invalid-interpolation',
      'Automation interpolation must be hold or linear.',
    );
  }
  return null;
}

function sameTarget(left: AutomationTarget, right: AutomationTarget): boolean {
  return automationTargetKey(left) === automationTargetKey(right);
}

function allocateId(
  kind: 'lane' | 'point',
  requestedId: unknown,
  idFactory: AutomationIdFactory,
  reserved: Set<string>,
): IdAllocationResult {
  let id = requestedId;
  if (id === undefined) {
    try {
      id = idFactory(kind);
    } catch {
      return {
        ok: false,
        result: failure(
          'id-factory-failed',
          `The id factory failed while creating an automation ${kind} id.`,
        ),
      };
    }
  }
  if (typeof id !== 'string' || id.length === 0 || id.length > MAX_PROJECT_STRING_LENGTH) {
    return {
      ok: false,
      result: failure(
        'id-factory-failed',
        `An automation ${kind} id must contain 1..${MAX_PROJECT_STRING_LENGTH} characters.`,
      ),
    };
  }
  if (reserved.has(id)) {
    return {
      ok: false,
      result: failure('duplicate-id', `The automation ${kind} id already exists: ${id}`),
    };
  }
  reserved.add(id);
  return { ok: true, id };
}

function laneById(
  project: Project,
  laneId: string,
): Readonly<{ lane: AutomationLane; index: number }> | null {
  const index = project.automationLanes.findIndex((lane) => lane.id === laneId);
  const lane = project.automationLanes[index];
  return lane === undefined ? null : { lane, index };
}

/** Add one point, lazily creating the target lane when needed. */
export function addAutomationPoint(
  project: Project,
  input: AddAutomationPointInput,
  options: AddAutomationPointOptions = {},
): AutomationMutationResult {
  return runMutation(project, () => {
    if (!isRecord(input)) {
      return failure('invalid-target', 'Automation point input must be an object.');
    }
    const targetResult = validateTarget(project, input.target);
    if (!targetResult.ok) return targetResult.result;
    const { target } = targetResult.value;
    const beatFailure = validateBeat(project, input.beat);
    if (beatFailure) return beatFailure;
    const valueFailure = validateValue(target, input.value);
    if (valueFailure) return valueFailure;
    const interpolationFailure = validateInterpolation(input.interpolation);
    if (interpolationFailure) return interpolationFailure;

    const curveFailure = validateCurve(input.curve);
    if (curveFailure) return curveFailure;
    const currentLane = project.automationLanes.find((lane) => sameTarget(lane.target, target));
    if (
      currentLane?.points.some((point) => point.beat === input.beat)
    ) {
      return failure(
        'point-beat-conflict',
        `An automation point already exists at beat ${input.beat}.`,
      );
    }
    if (currentLane === undefined && project.automationLanes.length >= MAX_AUTOMATION_LANES) {
      return failure(
        'lane-limit',
        `A project can contain at most ${MAX_AUTOMATION_LANES} automation lanes.`,
      );
    }
    if (
      currentLane !== undefined
      && currentLane.points.length >= MAX_AUTOMATION_POINTS_PER_LANE
    ) {
      return failure(
        'point-limit',
        `An automation lane can contain at most ${MAX_AUTOMATION_POINTS_PER_LANE} points.`,
      );
    }
    if (!isRecord(options)) {
      return failure('id-factory-failed', 'Automation id options must be an object.');
    }

    const reserved = collectProjectEntityIds(project);
    let laneId = currentLane?.id;
    if (laneId === undefined) {
      const allocatedLane = allocateId(
        'lane',
        Object.hasOwn(options, 'laneId') ? options.laneId : undefined,
        (options.idFactory as AutomationIdFactory | undefined) ?? defaultIdFactory,
        reserved,
      );
      if (!allocatedLane.ok) return allocatedLane.result;
      laneId = allocatedLane.id;
    }
    const allocatedPoint = allocateId(
      'point',
      Object.hasOwn(options, 'pointId') ? options.pointId : undefined,
      (options.idFactory as AutomationIdFactory | undefined) ?? defaultIdFactory,
      reserved,
    );
    if (!allocatedPoint.ok) return allocatedPoint.result;

    const point: AutomationPoint = {
      id: allocatedPoint.id,
      beat: input.beat as number,
      value: input.value as number,
      interpolation: input.interpolation as AutomationInterpolation,
      ...(input.curve === undefined ? {} : { curve: input.curve }),
    };
    if (currentLane === undefined) {
      const lane: AutomationLane = {
        id: laneId,
        bypassed: false,
        target: { ...target },
        points: [point],
      };
      return success({
        ...project,
        automationLanes: [...project.automationLanes, lane],
      }, target.trackId, lane.id, true, point.id);
    }

    const nextLane: AutomationLane = {
      ...currentLane,
      points: [...currentLane.points, point].sort((left, right) => left.beat - right.beat),
    };
    return success({
      ...project,
      automationLanes: project.automationLanes.map((lane) =>
        lane.id === currentLane.id ? nextLane : lane),
    }, target.trackId, currentLane.id, true, point.id);
  });
}

export type FillAutomationLaneInput = Readonly<{
  target: AutomationTarget;
  startBeat: number;
  endBeat: number;
  value: number;
}>;

export function fillAutomationLane(
  project: Project, input: FillAutomationLaneInput, options: Pick<AddAutomationPointOptions, 'idFactory'> = {},
): AutomationMutationResult {
  return runMutation(project, () => {
    const checked = validateTarget(project, input?.target);
    if (!checked.ok) return checked.result;
    const { target, startBeat, endBeat, value } = input;
    const invalid = validateBeat(project, startBeat) ?? validateBeat(project, endBeat) ?? validateValue(target, value);
    if (invalid) return invalid;
    if (startBeat > endBeat) return failure('invalid-beat', 'Fill starts after its end.');
    const lanes = project.automationLanes;
    const lane = lanes.find(l => sameTarget(l.target, target));
    if (!lane && lanes.length >= MAX_AUTOMATION_LANES) return failure('lane-limit', 'Too many lanes.');
    const old = lane?.points ?? [];
    const points = old.filter(p => p.beat < startBeat || p.beat > endBeat);
    const beats = startBeat === endBeat ? [endBeat] : [startBeat, endBeat];
    if (points.length + beats.length > MAX_AUTOMATION_POINTS_PER_LANE) {
      return failure('point-limit', 'Too many points.');
    }
    const ids = collectProjectEntityIds(project);
    const allocate = (kind: 'lane' | 'point') => allocateId(kind, undefined, options.idFactory ?? defaultIdFactory, ids);
    const id = lane ?? allocate('lane');
    if ('ok' in id && !id.ok) return id.result;
    for (const beat of beats) {
      const existing = old.find(p => p.beat === beat);
      const point = existing ?? allocate('point');
      if ('ok' in point && !point.ok) return point.result;
      points.push(existing && beat === endBeat ? { ...existing, value }
        : { id: point.id, beat, value, interpolation: 'hold' });
    }
    points.sort((a, b) => a.beat - b.beat);
    if (lane && points.length === old.length && points.every((p, i) => {
      const prior = old[i]!;
      return p.id === prior.id && p.value === prior.value && p.interpolation === prior.interpolation && p.curve === prior.curve;
    })) return success(project, target.trackId, lane.id, false);
    const next = { id: id.id, bypassed: lane?.bypassed ?? false, target: { ...target }, points };
    return success({ ...project, automationLanes: lane ? lanes.map(l => l === lane ? next : l) : [...lanes, next] },
      target.trackId, next.id, true);
  });
}

/** Toggle whether playback and export read a lane without changing its curve. */
export function setAutomationLaneBypassed(
  project: Project,
  laneId: string,
  bypassed: boolean,
): AutomationMutationResult {
  return runMutation(project, () => {
    const locatedLane = laneById(project, laneId);
    if (locatedLane === null) {
      return failure('lane-not-found', `Automation lane not found: ${String(laneId)}`);
    }
    if (typeof bypassed !== 'boolean') {
      return failure(
        'invalid-bypassed',
        'Automation lane bypassed state must be a boolean.',
      );
    }
    const { lane, index: laneIndex } = locatedLane;
    if (lane.bypassed === bypassed) {
      return success(project, lane.target.trackId, lane.id, false);
    }

    const automationLanes = [...project.automationLanes];
    automationLanes[laneIndex] = { ...lane, bypassed };
    return success({
      ...project,
      automationLanes,
    }, lane.target.trackId, lane.id, true);
  });
}

/** Update one point while preserving its stable id and the lane's beat order. */
export function updateAutomationPoint(
  project: Project,
  laneId: string,
  pointId: string,
  patch: UpdateAutomationPointPatch,
): AutomationMutationResult {
  return runMutation(project, () => {
    const locatedLane = laneById(project, laneId);
    if (locatedLane === null) {
      return failure('lane-not-found', `Automation lane not found: ${String(laneId)}`);
    }
    const { lane, index: laneIndex } = locatedLane;
    const pointIndex = lane.points.findIndex((point) => point.id === pointId);
    const current = lane.points[pointIndex];
    if (current === undefined) {
      return failure('point-not-found', `Automation point not found: ${String(pointId)}`);
    }
    if (!isRecord(patch)) {
      return failure('unexpected', 'Automation point patch must be an object.');
    }

    const curve = Object.hasOwn(patch, 'curve') ? patch.curve : current.curve;
    const curveFailure = validateCurve(curve);
    if (curveFailure) return curveFailure;
    const beat = Object.hasOwn(patch, 'beat') ? patch.beat : current.beat;
    const value = Object.hasOwn(patch, 'value') ? patch.value : current.value;
    const interpolation = Object.hasOwn(patch, 'interpolation')
      ? patch.interpolation
      : current.interpolation;
    const beatFailure = validateBeat(project, beat);
    if (beatFailure) return beatFailure;
    const valueFailure = validateValue(lane.target, value);
    if (valueFailure) return valueFailure;
    const interpolationFailure = validateInterpolation(interpolation);
    if (interpolationFailure) return interpolationFailure;
    if (
      beat !== current.beat
      && lane.points.some((point) => point.id !== current.id && point.beat === beat)
    ) {
      return failure(
        'point-beat-conflict',
        `An automation point already exists at beat ${String(beat)}.`,
      );
    }
    if (
      beat === current.beat
      && value === current.value
      && interpolation === current.interpolation
      && curve === current.curve
    ) {
      return success(project, lane.target.trackId, lane.id, false, current.id);
    }

    const nextPoint: AutomationPoint = {
      id: current.id,
      beat: beat as number,
      value: value as number,
      interpolation: interpolation as AutomationInterpolation,
      ...(curve === undefined ? {} : { curve }),
    };
    const nextLane: AutomationLane = {
      ...lane,
      points: lane.points
        .map((point) => point.id === current.id ? nextPoint : point)
        .sort((left, right) => left.beat - right.beat),
    };
    const automationLanes = [...project.automationLanes];
    automationLanes[laneIndex] = nextLane;
    return success({
      ...project,
      automationLanes,
    }, lane.target.trackId, lane.id, true, current.id);
  });
}

/** Remove one point and prune the lane when it becomes empty. */
export function removeAutomationPoint(
  project: Project,
  laneId: string,
  pointId: string,
): AutomationMutationResult {
  return runMutation(project, () => {
    const locatedLane = laneById(project, laneId);
    if (locatedLane === null) {
      return failure('lane-not-found', `Automation lane not found: ${String(laneId)}`);
    }
    const { lane, index: laneIndex } = locatedLane;
    const point = lane.points.find((candidate) => candidate.id === pointId);
    if (point === undefined) {
      return failure('point-not-found', `Automation point not found: ${String(pointId)}`);
    }
    const points = lane.points.filter((candidate) => candidate.id !== point.id);
    if (points.length === 0) {
      return success({
        ...project,
        automationLanes: project.automationLanes.filter(
          (candidate) => candidate.id !== lane.id,
        ),
      }, lane.target.trackId, lane.id, true, point.id);
    }
    const automationLanes = [...project.automationLanes];
    automationLanes[laneIndex] = { ...lane, points };
    return success({
      ...project,
      automationLanes,
    }, lane.target.trackId, lane.id, true, point.id);
  });
}

/** Remove a whole lane and all of its points in one immutable change. */
/**
 * Evaluate a curved automation segment between `fromValue` and `toValue` at `ratio` in [0, 1].
 * `curve = 0` is linear; `curve > 0` bows upward (fast initial rise); `curve < 0` bows downward (exponential).
 */
export function evaluateAutomationCurve(
  fromValue: number,
  toValue: number,
  ratio: number,
  curve: number = 0,
): number {
  const t = Math.min(1, Math.max(0, ratio));
  const c = Number.isFinite(curve) ? Math.min(1, Math.max(-1, curve)) : 0;
  if (Math.abs(c) < 1e-6) {
    return fromValue + (toValue - fromValue) * t;
  }
  const shaped = c > 0
    ? 1 - Math.pow(1 - t, 1 + c * 3)
    : Math.pow(t, 1 + Math.abs(c) * 3);
  return fromValue + (toValue - fromValue) * shaped;
}

/**
 * Relative Trim: shift every point in an existing automation lane by `delta`,
 * clamped to the target's valid domain range. Pure & immutable (1 Undo).
 */
export function trimAutomationLane(
  project: Project,
  target: AutomationTarget,
  delta: number,
): Project {
  if (!Number.isFinite(delta) || Math.abs(delta) < 1e-9) return project;
  const [minValue, maxValue] = automationValueRange(target.type);
  let changed = false;
  const automationLanes = project.automationLanes.map((lane) => {
    if (!sameTarget(lane.target, target)) {
      return lane;
    }
    const nextPoints = lane.points.map((pt) => {
      const nextValue = Math.min(maxValue, Math.max(minValue, pt.value + delta));
      if (Math.abs(nextValue - pt.value) < 1e-9) return pt;
      changed = true;
      return { ...pt, value: nextValue };
    });
    return changed ? { ...lane, points: nextPoints } : lane;
  });
  return changed ? { ...project, automationLanes } : project;
}

export function clearAutomationLane(
  project: Project,
  laneId: string,
): AutomationMutationResult {
  return runMutation(project, () => {
    const locatedLane = laneById(project, laneId);
    if (locatedLane === null) {
      return failure('lane-not-found', `Automation lane not found: ${String(laneId)}`);
    }
    const { lane } = locatedLane;
    return success({
      ...project,
      automationLanes: project.automationLanes.filter(
        (candidate) => candidate.id !== lane.id,
      ),
    }, lane.target.trackId, lane.id, true);
  });
}
