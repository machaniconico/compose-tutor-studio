// Pure runtime automation-pass capture and atomic Project finalization.
// UI gesture ownership, transport clocks, CAS/history, and persistence stay outside.

import { collectProjectEntityIds } from './ids';
import { evaluateAutomationCurve } from './automation-mutations';
import {
  encodeProjectJson,
  MAX_PROJECT_STRING_LENGTH,
  type ProjectCodecIssue,
} from './project-codec';
import {
  beatToSecondsAt,
  compileMusicalTime,
  secondsToBeatAt,
} from './time';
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
  automationTargetTypesForTrack, automationParameterGroup, automationValueRange, type AutomationParameterGroup,
  isSupportedAutomationTarget,
} from './automation-targets';

export type AutomationWriteMode = 'read' | 'touch' | 'latch' | 'write';
export type AutomationRecordingTargetType = 'track-volume' | 'track-pan';
export type AutomationRecordingIdFactory = (kind: 'lane' | 'point') => string;

/** Stable ordering for the two target kinds; per-Track support can be narrower. */
export const AUTOMATION_WRITE_TARGET_TYPES = Object.freeze([
  'track-volume',
  'track-pan',
] as const);

/** Maximum reconstruction error in each target's persisted scalar units. */
export const AUTOMATION_RECORDING_EPSILON = Object.freeze({
  'track-volume': 0.001,
  'track-pan': 0.0005,
} satisfies Readonly<Record<AutomationRecordingTargetType, number>>);

export function automationWriteTargetTypesForTrack(
  project: Pick<Project, 'tracks'>,
  trackId: string,
): readonly AutomationRecordingTargetType[] {
  const supported = automationTargetTypesForTrack(project, trackId);
  return AUTOMATION_WRITE_TARGET_TYPES.filter((type) => supported.includes(type));
}

export const AUTOMATION_TOUCH_RETURN_SECONDS = 0.100;

export type AutomationRecordingSample = Readonly<{
  beat: number;
  value: number;
}>;

export type AutomationRecordingErrorCode =
  | 'project-not-adoptable'
  | 'stale-project'
  | 'invalid-pass'
  | 'invalid-mode'
  | 'invalid-track'
  | 'master-protected'
  | 'duplicate-track'
  | 'invalid-target'
  | 'invalid-beat'
  | 'invalid-value'
  | 'not-touching'
  | 'already-touching'
  | 'lane-limit'
  | 'point-limit'
  | 'invalid-id'
  | 'duplicate-id'
  | 'id-factory-failed'
  | 'invalid-automation'
  | 'unexpected';

export type AutomationRecordingError = Readonly<{
  code: AutomationRecordingErrorCode;
  message: string;
  issues?: readonly ProjectCodecIssue[];
}>;

export type AutomationRecordingFailure = Readonly<{
  ok: false;
  error: AutomationRecordingError;
}>;

export type AutomationTrackWriteMode = Readonly<{
  trackId: string;
  mode: AutomationWriteMode;
}>;

export type BeginAutomationPassInput = Readonly<{
  startBeat: number;
  suspendedGroups?: Iterable<AutomationParameterGroup>;
  trackId?: string;
  mode?: AutomationWriteMode;
  tracks?: readonly AutomationTrackWriteMode[];
}>;

export type AutomationPassTargetInput = Readonly<{
  target: AutomationTarget;
  beat: number;
  value: number;
}>;

export type AutomationPassReleaseInput = Readonly<{
  rightBeat?: number;
  target: AutomationTarget;
  beat: number;
}>;

type CapturedRegion = Readonly<{
  startBeat: number;
  endBeat: number | null;
  sampleStartIndex: number;
  sampleEndIndex: number | null;
  returnKind: 'linear' | 'hold';
}>;

type AutomationRecordingTarget = AutomationTarget & { type: AutomationRecordingTargetType };

type TargetCapture = Readonly<{
  target: AutomationRecordingTarget;
  mode: Exclude<AutomationWriteMode, 'read'>;
  touching: boolean;
  samples: readonly AutomationRecordingSample[];
  /** Release beats that must persist as hold boundaries before a later retouch. */
  holdBeats: readonly number[];
  regions: readonly CapturedRegion[];
  lastEventBeat: number;
}>;

const AUTOMATION_PASS_BRAND: unique symbol = Symbol('automation-recording-pass');

/**
 * An immutable runtime value that owns the exact Project reference and its
 * canonical begin-time fingerprint. The Project itself is never mutated.
 */
export type AutomationPass = Readonly<{
  [AUTOMATION_PASS_BRAND]: true;
  /** Exact reference the application must still own when adopting the pass. */
  sourceProject: Project;
  /** Deep-frozen canonical begin-time value used for all curve/scalar decisions. */
  frozenProject: Readonly<Project>;
  sourceFingerprint: string;
  startBeat: number;
  tracks: readonly AutomationTrackWriteMode[];
  suspendedGroups: readonly AutomationParameterGroup[];
  captures: readonly TargetCapture[];
}>;

export type AutomationPassTransitionSuccess = Readonly<{
  ok: true;
  pass: AutomationPass;
}>;

export type AutomationPassTransitionResult =
  | AutomationPassTransitionSuccess
  | AutomationRecordingFailure;

export type RebaseAutomationPassInput = Readonly<{
  /** Exact Project reference currently owned by the application. */
  expectedProject: Project;
  /** Already-committed Read scalar edit that the active pass should adopt. */
  nextProject: Project;
}>;

export type AutomationPassRebaseSuccess = Readonly<{
  ok: true;
  pass: AutomationPass;
  changedTargets: readonly AutomationTarget[];
}>;

export type AutomationPassRebaseResult =
  | AutomationPassRebaseSuccess
  | AutomationRecordingFailure;

export type AutomationRecordedRange = Readonly<{
  target: AutomationTarget;
  startBeat: number;
  endBeat: number;
}>;

export type AutomationPassFinalizationSuccess = Readonly<{
  ok: true;
  project: Project;
  changed: boolean;
  recordedRanges: readonly AutomationRecordedRange[];
}>;

export type AutomationPassFinalizationResult =
  | AutomationPassFinalizationSuccess
  | AutomationRecordingFailure;

export type PunchOutAutomationPassInput = Readonly<{
  project: Project;
  punchOutBeat: number;
  idFactory?: AutomationRecordingIdFactory;
}>;

export type AutomationSampleReductionSuccess = Readonly<{
  ok: true;
  samples: readonly AutomationRecordingSample[];
}>;

export type AutomationSampleReductionResult =
  | AutomationSampleReductionSuccess
  | AutomationRecordingFailure;

type ClosedRegion = Readonly<{
  startBeat: number;
  endBeat: number;
  returnKind: 'linear' | 'hold';
  samples: readonly AutomationRecordingSample[];
}>;

type ReplacementGroup = Readonly<{
  startBeat: number;
  endBeat: number;
  returnKind: 'linear' | 'hold';
  samples: readonly AutomationRecordingSample[];
}>;

type PlannedLane = Readonly<{
  capture: TargetCapture;
  currentLane: AutomationLane | null;
  groups: readonly ReplacementGroup[];
  retainedPoints: readonly AutomationPoint[];
  pointPlans: readonly PointPlan[];
}>;

type PointPlan =
  | Readonly<{ kind: 'retained'; point: AutomationPoint }>
  | Readonly<{
      kind: 'new';
      beat: number;
      value: number;
      interpolation: AutomationInterpolation;
    }>;

function failure(
  code: AutomationRecordingErrorCode,
  message: string,
  issues?: readonly ProjectCodecIssue[],
): AutomationRecordingFailure {
  return Object.freeze({
    ok: false,
    error: Object.freeze({
      code,
      message,
      ...(issues === undefined ? {} : { issues: Object.freeze([...issues]) }),
    }),
  });
}

function freezeTarget<T extends AutomationTarget['type']>(
  target: Readonly<{ type: T; trackId: string }>,
): Readonly<{ type: T; trackId: string }> {
  return Object.freeze({ type: target.type, trackId: target.trackId });
}

function freezeSample(sample: AutomationRecordingSample): AutomationRecordingSample {
  return Object.freeze({ beat: sample.beat, value: sample.value });
}

function freezeCapture(capture: TargetCapture): TargetCapture {
  return Object.freeze({
    ...capture,
    target: freezeTarget(capture.target),
    samples: Object.freeze([...capture.samples]),
    holdBeats: Object.freeze([...capture.holdBeats]),
    regions: Object.freeze(capture.regions.map((region) => Object.freeze({ ...region }))),
  });
}

function createPass(
  sourceProject: Project,
  frozenProject: Readonly<Project>,
  sourceFingerprint: string,
  startBeat: number,
  tracks: readonly AutomationTrackWriteMode[],
  captures: readonly TargetCapture[],
  suspendedGroups: readonly AutomationParameterGroup[],
): AutomationPass {
  return Object.freeze({
    [AUTOMATION_PASS_BRAND]: true as const,
    sourceProject,
    frozenProject,
    sourceFingerprint,
    startBeat,
    tracks: Object.freeze(tracks.map((track) => Object.freeze({ ...track }))),
    suspendedGroups,
    captures: Object.freeze(captures.map(freezeCapture)),
  });
}

function transition(pass: AutomationPass): AutomationPassTransitionSuccess {
  return Object.freeze({ ok: true, pass });
}

function isRecord(value: unknown): value is Readonly<Record<PropertyKey, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function inspectPass(value: unknown): AutomationRecordingFailure | null {
  if (!isRecord(value) || value[AUTOMATION_PASS_BRAND] !== true) {
    return failure('invalid-pass', 'Automation recording requires an active pass.');
  }
  return null;
}

function projectFingerprint(project: Project): string | AutomationRecordingFailure {
  try {
    const encoded = encodeProjectJson(project);
    if (encoded.ok) return encoded.json;
    const first = encoded.error.issues[0];
    return failure(
      'project-not-adoptable',
      `Project codec rejected the automation recording source.${first ? ` ${first.path}: ${first.message}` : ''}`,
      encoded.error.issues,
    );
  } catch {
    return failure(
      'project-not-adoptable',
      'Project codec could not safely inspect the automation recording source.',
    );
  }
}

function checkSource(pass: AutomationPass, project: Project) {
  const current = project === pass.sourceProject ? projectFingerprint(project) : '';
  if (typeof current !== 'string') return current;
  return current === pass.sourceFingerprint ? null : failure('stale-project', 'Automation source changed.');
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

function validBeat(
  project: Readonly<Pick<Project, 'lengthBeats'>>,
  beat: unknown,
): beat is number {
  return typeof beat === 'number'
    && Number.isFinite(beat)
    && beat >= 0
    && beat <= project.lengthBeats;
}

function validValue(type: AutomationRecordingTargetType, value: unknown): value is number {
  const [minimum, maximum] = automationValueRange(type);
  return typeof value === 'number'
    && Number.isFinite(value)
    && value >= minimum
    && value <= maximum;
}

function locateTrack(project: Project, trackId: unknown): Track | AutomationRecordingFailure {
  if (typeof trackId !== 'string' || trackId.length === 0) {
    return failure('invalid-track', 'Expected a valid track and mode.');
  }
  const track = project.tracks.find((candidate) => candidate.id === trackId);
  if (track === undefined) {
    return failure('invalid-track', `Track not found: ${trackId}`);
  }
  if (automationTargetTypesForTrack(project, track.id).length === 0) {
    return failure(
      'master-protected',
      'Automation recording cannot target this Master.',
    );
  }
  return track;
}

function normalizeTrackModes(
  project: Project,
  input: BeginAutomationPassInput,
): readonly AutomationTrackWriteMode[] | AutomationRecordingFailure {
  const requested = input.tracks
    ?? (input.trackId === undefined && input.mode === undefined
      ? []
      : [{ trackId: input.trackId as string, mode: input.mode as AutomationWriteMode }]);
  if (!Array.isArray(requested) || requested.length === 0) {
    return failure('invalid-track', 'Expected a valid track and mode.');
  }
  const seen = new Set<string>();
  const normalized: AutomationTrackWriteMode[] = [];
  for (const item of requested) {
    if (!isRecord(item)) {
      return failure('invalid-track', 'Expected a valid track and mode.');
    }
    const track = locateTrack(project, item.trackId);
    if ('ok' in track) return track;
    if (
      item.mode !== 'read'
      && item.mode !== 'touch'
      && item.mode !== 'latch'
      && item.mode !== 'write'
    ) {
      return failure('invalid-mode', `Unsupported automation mode: ${String(item.mode)}`);
    }
    if (seen.has(track.id)) {
      return failure('duplicate-track', `Automation Track mode is duplicated: ${track.id}`);
    }
    seen.add(track.id);
    normalized.push({ trackId: track.id, mode: item.mode });
  }
  return project.tracks
    .filter((track) => seen.has(track.id))
    .map((track) => normalized.find((item) => item.trackId === track.id)!);
}

function scalarValue(track: Track, type: AutomationRecordingTargetType): number {
  return type === 'track-volume' ? track.volume : track.pan;
}

function initialWriteCaptures(
  project: Project,
  tracks: readonly AutomationTrackWriteMode[],
  startBeat: number,
): readonly TargetCapture[] {
  const captures: TargetCapture[] = [];
  for (const trackMode of tracks) {
    if (trackMode.mode !== 'write') continue;
    const track = project.tracks.find((candidate) => candidate.id === trackMode.trackId)!;
    for (const type of automationWriteTargetTypesForTrack(project, track.id)) {
      captures.push({
        target: { type, trackId: track.id },
        mode: 'write',
        touching: false,
        samples: [freezeSample({ beat: startBeat, value: scalarValue(track, type) })],
        // Write owns the range from pass start. Hold the frozen scalar until
        // the first contact instead of interpolating that future value backward.
        holdBeats: Object.freeze([startBeat]),
        regions: [{
          startBeat,
          endBeat: null,
          sampleStartIndex: 0,
          sampleEndIndex: null,
          returnKind: 'hold',
        }],
        lastEventBeat: startBeat,
      });
    }
  }
  return captures;
}

/** Begin one immutable pass from an exact, codec-valid Project snapshot. */
export function beginAutomationPass(
  project: Project,
  input: BeginAutomationPassInput,
): AutomationPassTransitionResult {
  try {
    if (!isRecord(input)) {
      return failure('invalid-pass', 'Automation pass input must be an object.');
    }
    const fingerprint = projectFingerprint(project);
    if (typeof fingerprint !== 'string') return fingerprint;
    if (!validBeat(project, input.startBeat)) {
      return failure(
        'invalid-beat',
        `Automation pass start must be between 0 and ${project.lengthBeats}.`,
      );
    }
    const tracks = normalizeTrackModes(project, input);
    if ('ok' in tracks) return tracks;
    const frozenProject = deepFreeze(JSON.parse(fingerprint) as Project);
    const groups = Object.freeze([...(input.suspendedGroups ?? [])]);
    return transition(createPass(
      project,
      frozenProject,
      fingerprint,
      input.startBeat,
      tracks,
      initialWriteCaptures(frozenProject, tracks, input.startBeat).filter(c => !groups.includes(automationParameterGroup(c.target)!)),
      groups,
    ));
  } catch {
    return failure('unexpected', 'Automation operation failed.');
  }
}

/**
 * Advance an active pass after a compare-and-swap commit that changed only
 * supported scalars on Tracks whose begin-time mode is Read.
 *
 * The frozen recording baseline deliberately remains the begin-time snapshot:
 * Write captures and curve restoration must never observe an intervening Read
 * edit. The source reference and fingerprint advance together so every older
 * Project generation is immediately stale.
 */
export function rebaseAutomationPass(
  pass: AutomationPass,
  input: RebaseAutomationPassInput,
): AutomationPassRebaseResult {
  try {
    const passFailure = inspectPass(pass);
    if (passFailure) return passFailure;
    if (!isRecord(input)) {
      return failure('invalid-pass', 'Automation pass rebase input must be an object.');
    }
    const stale = checkSource(pass, input.expectedProject);
    if (stale) return stale;
    const nextFingerprint = projectFingerprint(input.nextProject);
    if (typeof nextFingerprint !== 'string') return nextFingerprint;

    const expectedCanonical = JSON.parse(pass.sourceFingerprint) as Project;
    const nextCanonical = JSON.parse(nextFingerprint) as Project;
    // Construct the only candidate shape that is legal: the exact old
    // canonical Project with root updatedAt and begin-time Read scalars copied
    // from the next generation. Full fingerprint equality below rejects every
    // other mutation, including Track reorder/removal and unsupported Master changes.
    expectedCanonical.updatedAt = nextCanonical.updatedAt;
    const changedTargets: AutomationTarget[] = [];
    for (const trackMode of pass.tracks) {
      if (trackMode.mode !== 'read') continue;
      const expectedTrack = expectedCanonical.tracks.find(
        (track) => track.id === trackMode.trackId,
      );
      const nextTrack = nextCanonical.tracks.find(
        (track) => track.id === trackMode.trackId,
      );
      if (expectedTrack === undefined || nextTrack === undefined) {
        return failure(
          'invalid-pass',
          'Automation pass rebase requires every Read Track to remain unchanged.',
        );
      }
      const targetTypes = automationWriteTargetTypesForTrack(
        expectedCanonical,
        trackMode.trackId,
      );
      for (const type of targetTypes) {
        if (scalarValue(expectedTrack, type) !== scalarValue(nextTrack, type)) {
          changedTargets.push(freezeTarget({
            type,
            trackId: trackMode.trackId,
          }));
        }
        if (type === 'track-volume') expectedTrack.volume = nextTrack.volume;
        else expectedTrack.pan = nextTrack.pan;
      }
    }
    if (!changedTargets.length || JSON.stringify(expectedCanonical) !== nextFingerprint) {
      return failure('invalid-pass', 'Only Read scalar edits can rebase a pass.');
    }
    const rebasedPass: AutomationPass = Object.freeze({
      ...pass, sourceProject: input.nextProject, sourceFingerprint: nextFingerprint,
    });
    return Object.freeze({
      ok: true,
      pass: rebasedPass,
      changedTargets: Object.freeze(changedTargets),
    });
  } catch {
    return failure('unexpected', 'Automation operation failed.');
  }
}

function inspectTargetInput(
  pass: AutomationPass,
  input: AutomationPassTargetInput,
): Readonly<{
  target: AutomationRecordingTarget;
  mode: Exclude<AutomationWriteMode, 'read'>;
}> | AutomationRecordingFailure {
  const { type, trackId } = input?.target ?? {};
  if ((type !== 'track-volume' && type !== 'track-pan') ||
      !isSupportedAutomationTarget(pass.frozenProject, input.target)) {
    return failure('invalid-target', 'Expected an owned volume or pan target.');
  }
  const trackMode = pass.tracks.find((track) => track.trackId === trackId);
  if (trackMode === undefined) {
    return failure('invalid-target', `Track is not owned by this automation pass: ${trackId}`);
  }
  if (trackMode.mode === 'read' || pass.suspendedGroups.includes(automationParameterGroup({ type, trackId })!)) {
    return failure('invalid-mode', 'Target is suspended or in Read mode.');
  }
  if (!validBeat(pass.frozenProject, input.beat) || input.beat < pass.startBeat) {
    return failure('invalid-beat', 'Beat outside pass or out of order.');
  }
  if (!validValue(type, input.value)) {
    const [minimum, maximum] = automationValueRange(type);
    return failure(
      'invalid-value',
      `${type} samples must be between ${minimum} and ${maximum}.`,
    );
  }
  return {
    target: { type, trackId },
    mode: trackMode.mode,
  };
}

function sameTarget(left: AutomationTarget, right: AutomationTarget): boolean {
  return left.type === right.type && left.trackId === right.trackId;
}

function replaceCapture(
  pass: AutomationPass,
  nextCapture: TargetCapture,
): AutomationPass {
  const captures = [...pass.captures];
  const index = captures.findIndex(c => sameTarget(c.target, nextCapture.target));
  captures[index < 0 ? captures.length : index] = freezeCapture(nextCapture);
  return Object.freeze({ ...pass, captures: Object.freeze(captures) });
}

function appendSample(
  samples: readonly AutomationRecordingSample[],
  sample: AutomationRecordingSample,
): readonly AutomationRecordingSample[] {
  return Object.freeze([...samples, freezeSample(sample)]);
}

/** Begin contact and capture its first value for Touch/Latch/Write. */
export function touchAutomationPass(
  pass: AutomationPass,
  input: AutomationPassTargetInput,
): AutomationPassTransitionResult {
  try {
    const passFailure = inspectPass(pass);
    if (passFailure) return passFailure;
    const inspected = inspectTargetInput(pass, input);
    if ('ok' in inspected) return inspected;
    const existing = pass.captures.find((capture) => sameTarget(capture.target, inspected.target));
    if (existing?.touching) {
      return failure('already-touching', 'The automation target is already being touched.');
    }
    if (existing !== undefined && input.beat < existing.lastEventBeat) {
      return failure('invalid-beat', 'Beat outside pass or out of order.');
    }

    const samples = appendSample(existing?.samples ?? [], {
      beat: input.beat,
      value: input.value,
    });
    let regions = existing?.regions ?? [];
    if (!regions.some(region => region.endBeat === null)) {
      regions = [...regions, {
        startBeat: input.beat, endBeat: null, sampleStartIndex: samples.length - 1,
        sampleEndIndex: null, returnKind: inspected.mode === 'touch' ? 'linear' : 'hold',
      }];
    }
    const next: TargetCapture = {
      target: inspected.target,
      mode: inspected.mode,
      touching: true,
      samples,
      // A new touch at the exact release beat wins over the older release
      // marker. Later touches retain the marker so the gap stays held.
      holdBeats: Object.freeze(
        (existing?.holdBeats ?? []).filter((beat) => beat !== input.beat),
      ),
      regions,
      lastEventBeat: input.beat,
    };
    return transition(replaceCapture(pass, next));
  } catch {
    return failure('unexpected', 'Automation operation failed.');
  }
}

/** Append one raw, clock-independent sample while a target is touched. */
export function sampleAutomationPass(
  pass: AutomationPass,
  input: AutomationPassTargetInput,
): AutomationPassTransitionResult {
  try {
    const passFailure = inspectPass(pass);
    if (passFailure) return passFailure;
    const inspected = inspectTargetInput(pass, input);
    if ('ok' in inspected) return inspected;
    const existing = pass.captures.find((capture) => sameTarget(capture.target, inspected.target));
    if (existing === undefined || !existing.touching) {
      return failure('not-touching', 'No active touch.');
    }
    if (input.beat < existing.lastEventBeat) {
      return failure('invalid-beat', 'Beat outside pass or out of order.');
    }
    return transition(replaceCapture(pass, {
      ...existing,
      samples: appendSample(existing.samples, {
        beat: input.beat,
        value: input.value,
      }),
      lastEventBeat: input.beat,
    }));
  } catch {
    return failure('unexpected', 'Automation operation failed.');
  }
}

function curveValueAt(
  project: Project,
  target: AutomationRecordingTarget,
  beat: number,
): number {
  const track = project.tracks.find((candidate) => candidate.id === target.trackId)!;
  const baseValue = scalarValue(track, target.type);
  const lane = project.automationLanes.find((candidate) => sameTarget(candidate.target, target));
  if (lane === undefined || lane.points.length === 0) return baseValue;
  let previousIndex = -1;
  for (let index = 0; index < lane.points.length; index += 1) {
    if (lane.points[index]!.beat > beat) break;
    previousIndex = index;
  }
  if (previousIndex < 0) return baseValue;
  const previous = lane.points[previousIndex]!;
  const next = lane.points[previousIndex + 1];
  if (
    previous.interpolation !== 'linear'
    || next === undefined
    || !(next.beat > previous.beat)
  ) {
    return previous.value;
  }
  const progress = Math.max(0, Math.min(1, (beat - previous.beat) / (next.beat - previous.beat)));
  return evaluateAutomationCurve(previous.value, next.value, progress, previous.curve);
}

export function automationTouchReturnBeat(project: Project, releaseBeat: number, rightBeat = project.lengthBeats): number {
  const index = compileMusicalTime(project);
  return Math.min(project.lengthBeats, rightBeat, secondsToBeatAt(
    index,
    beatToSecondsAt(index, releaseBeat) + AUTOMATION_TOUCH_RETURN_SECONDS,
  ));
}

/** End contact. Touch closes after a map-aware 100 ms return; Latch/Write keep writing. */
export function releaseAutomationPass(
  pass: AutomationPass,
  input: AutomationPassReleaseInput,
): AutomationPassTransitionResult {
  try {
    const passFailure = inspectPass(pass);
    if (passFailure) return passFailure;
    if (
      !isRecord(input)
      || !isRecord(input.target)
      || (input.target.type !== 'track-volume' && input.target.type !== 'track-pan')
      || typeof input.target.trackId !== 'string'
    ) {
      return failure('invalid-target', 'Expected an owned volume or pan target.');
    }
    if (!validBeat(pass.frozenProject, input.beat) || input.beat < pass.startBeat) {
      return failure('invalid-beat', 'Beat outside pass or out of order.');
    }
    const existing = pass.captures.find((capture) => sameTarget(capture.target, input.target));
    if (existing === undefined || !existing.touching) {
      return failure('not-touching', 'No active touch.');
    }
    if (input.beat < existing.lastEventBeat) {
      return failure('invalid-beat', 'Beat outside pass or out of order.');
    }
    let samples = existing.samples;
    const latest = samples[samples.length - 1]!;
    if (latest.beat < input.beat) {
      samples = appendSample(samples, { beat: input.beat, value: latest.value });
    }
    let regions = existing.regions;
    if (existing.mode === 'touch') {
      const returnBeat = automationTouchReturnBeat(pass.frozenProject as Project, input.beat, input.rightBeat);
      if (!validBeat(pass.frozenProject, returnBeat)) {
        return failure('invalid-beat', 'Beat outside pass or out of order.');
      }
      const openIndex = regions.findIndex((region) => region.endBeat === null);
      if (openIndex < 0) {
        return failure('invalid-pass', 'The Touch pass has no open recorded region.');
      }
      regions = Object.freeze(regions.map((region, index) => Object.freeze(
        index === openIndex
          ? {
            ...region,
            endBeat: returnBeat,
            sampleEndIndex: samples.length,
            returnKind: 'linear' as const,
          }
          : region,
      )));
    }
    return transition(replaceCapture(pass, {
      ...existing,
      touching: false,
      samples,
      holdBeats: existing.mode === 'touch'
        ? existing.holdBeats
        : Object.freeze([...existing.holdBeats, input.beat]),
      regions,
      lastEventBeat: input.beat,
    }));
  } catch {
    return failure('unexpected', 'Automation operation failed.');
  }
}

/** Same-beat samples collapse deterministically with latest call order winning. */
export function normalizeAutomationSamples(
  type: AutomationRecordingTargetType,
  samples: readonly AutomationRecordingSample[],
): AutomationSampleReductionResult {
  try {
    if (type !== 'track-volume' && type !== 'track-pan') {
      return failure('invalid-target', 'Expected an owned volume or pan target.');
    }
    if (!Array.isArray(samples) || samples.length === 0) {
      return failure('invalid-pass', 'At least one automation sample is required.');
    }
    const indexed = samples.map((sample, index) => ({ sample, index }));
    for (const { sample } of indexed) {
      if (!isRecord(sample) || !Number.isFinite(sample.beat)) {
        return failure('invalid-beat', 'Beat outside pass or out of order.');
      }
      if (!validValue(type, sample.value)) {
        return failure('invalid-value', `Automation sample value is invalid for ${type}.`);
      }
    }
    indexed.sort((left, right) =>
      left.sample.beat - right.sample.beat || left.index - right.index);
    const normalized: AutomationRecordingSample[] = [];
    for (const { sample } of indexed) {
      const latest = normalized[normalized.length - 1];
      const frozen = freezeSample(sample);
      if (latest?.beat === frozen.beat) normalized[normalized.length - 1] = frozen;
      else normalized.push(frozen);
    }
    return Object.freeze({ ok: true, samples: Object.freeze(normalized) });
  } catch {
    return failure('unexpected', 'Automation operation failed.');
  }
}

function lineValue(
  start: AutomationRecordingSample,
  end: AutomationRecordingSample,
  beat: number,
): number {
  if (end.beat === start.beat) return end.value;
  const progress = (beat - start.beat) / (end.beat - start.beat);
  return start.value + (end.value - start.value) * progress;
}

/**
 * Deterministic Ramer-Douglas-Peucker reduction using target scalar error.
 * Endpoints are fixed; earliest equal-error candidates win.
 */
export function reduceAutomationSamples(
  type: AutomationRecordingTargetType,
  samples: readonly AutomationRecordingSample[],
): AutomationSampleReductionResult {
  const normalized = normalizeAutomationSamples(type, samples);
  if (!normalized.ok || normalized.samples.length <= 2) return normalized;
  const points = normalized.samples;
  const keep = new Set<number>([0, points.length - 1]);
  const pending: Array<readonly [number, number]> = [[0, points.length - 1]];
  const epsilon = AUTOMATION_RECORDING_EPSILON[type];
  while (pending.length > 0) {
    const [startIndex, endIndex] = pending.pop()!;
    const start = points[startIndex]!;
    const end = points[endIndex]!;
    let selected = -1;
    let maximumError = epsilon;
    for (let index = startIndex + 1; index < endIndex; index += 1) {
      const sample = points[index]!;
      const error = Math.abs(sample.value - lineValue(start, end, sample.beat));
      if (error > maximumError) {
        maximumError = error;
        selected = index;
      }
    }
    if (selected < 0) continue;
    keep.add(selected);
    pending.push([selected, endIndex], [startIndex, selected]);
  }
  return Object.freeze({
    ok: true,
    samples: Object.freeze(
      points.filter((_sample, index) => keep.has(index)),
    ),
  });
}

function reduceWithRequiredBeats(
  type: AutomationRecordingTargetType,
  samples: readonly AutomationRecordingSample[],
  requiredBeats: ReadonlySet<number>,
): AutomationSampleReductionResult {
  const normalized = normalizeAutomationSamples(type, samples);
  if (!normalized.ok || normalized.samples.length <= 2 || requiredBeats.size === 0) {
    return normalized.ok ? reduceAutomationSamples(type, normalized.samples) : normalized;
  }
  const splitIndexes = normalized.samples
    .map((sample, index) => requiredBeats.has(sample.beat) ? index : -1)
    .filter((index) => index > 0 && index < normalized.samples.length - 1);
  if (splitIndexes.length === 0) {
    return reduceAutomationSamples(type, normalized.samples);
  }
  const reduced: AutomationRecordingSample[] = [];
  let startIndex = 0;
  for (const endIndex of [...splitIndexes, normalized.samples.length - 1]) {
    const segment = reduceAutomationSamples(
      type,
      normalized.samples.slice(startIndex, endIndex + 1),
    );
    if (!segment.ok) return segment;
    reduced.push(...segment.samples.slice(reduced.length === 0 ? 0 : 1));
    startIndex = endIndex;
  }
  return Object.freeze({ ok: true, samples: Object.freeze(reduced) });
}

function closeCaptureRegions(
  capture: TargetCapture,
  punchOutBeat: number,
): readonly ClosedRegion[] {
  const closed: ClosedRegion[] = [];
  for (const region of capture.regions) {
    if (region.startBeat >= punchOutBeat) continue;
    const endBeat = Math.min(region.endBeat ?? punchOutBeat, punchOutBeat);
    if (!(endBeat > region.startBeat)) continue;
    const endIndex = region.sampleEndIndex ?? capture.samples.length;
    closed.push({
      startBeat: region.startBeat,
      endBeat,
      returnKind: region.endBeat !== null && region.endBeat <= punchOutBeat
        ? region.returnKind
        : 'hold',
      samples: capture.samples.slice(region.sampleStartIndex, endIndex)
        .filter((sample) => sample.beat >= region.startBeat && sample.beat < endBeat),
    });
  }
  return closed;
}

function mergeRegions(regions: readonly ClosedRegion[]): readonly ReplacementGroup[] {
  const groups: Array<{
    startBeat: number;
    endBeat: number;
    returnKind: 'linear' | 'hold';
    samples: AutomationRecordingSample[];
  }> = [];
  for (const region of [...regions].sort((left, right) =>
    left.startBeat - right.startBeat || left.endBeat - right.endBeat)) {
    const previous = groups[groups.length - 1];
    if (previous === undefined || region.startBeat > previous.endBeat) {
      groups.push({ ...region, samples: [...region.samples] });
      continue;
    }
    previous.samples.push(...region.samples);
    if (region.endBeat >= previous.endBeat) {
      previous.endBeat = region.endBeat;
      previous.returnKind = region.returnKind;
    }
  }
  return groups.map((group) => Object.freeze({
    ...group,
    samples: Object.freeze(group.samples),
  }));
}

function oldInterpolationAt(
  lane: AutomationLane | null,
  beat: number,
): AutomationInterpolation {
  if (lane === null) return 'hold';
  let previous: AutomationPoint | undefined;
  for (const point of lane.points) {
    if (point.beat > beat) break;
    previous = point;
  }
  return previous?.interpolation ?? 'hold';
}

function pointInsideGroups(
  point: AutomationPoint,
  groups: readonly ReplacementGroup[],
): boolean {
  return groups.some((group) => point.beat >= group.startBeat && point.beat < group.endBeat);
}

function exactPoint(
  points: readonly AutomationPoint[],
  beat: number,
): AutomationPoint | undefined {
  return points.find((point) => point.beat === beat);
}

function pointPlanBeat(plan: PointPlan): number {
  return plan.kind === 'retained' ? plan.point.beat : plan.beat;
}

/** Return the immediately preceding non-negative IEEE-754 beat. */
function previousRepresentableBeat(beat: number): number | null {
  if (!Number.isFinite(beat) || beat <= 0) return null;
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, beat, false);
  view.setBigUint64(0, view.getBigUint64(0, false) - 1n, false);
  const previous = view.getFloat64(0, false);
  return previous >= 0 && previous < beat ? previous : null;
}

function previousSourcePoint(
  lane: AutomationLane | null,
  beat: number,
): AutomationPoint | undefined {
  if (lane === null) return undefined;
  let previous: AutomationPoint | undefined;
  for (const point of lane.points) {
    if (point.beat >= beat) break;
    previous = point;
  }
  return previous;
}

function planLane(
  project: Project,
  frozenProject: Project,
  capture: TargetCapture,
  punchOutBeat: number,
): PlannedLane | AutomationRecordingFailure | null {
  const groups = mergeRegions(closeCaptureRegions(capture, punchOutBeat));
  if (groups.length === 0) return null;
  const currentLane = project.automationLanes.find((lane) =>
    sameTarget(lane.target, capture.target)) ?? null;
  const frozenLane = frozenProject.automationLanes.find((lane) =>
    sameTarget(lane.target, capture.target)) ?? null;
  const currentPoints = currentLane?.points ?? [];
  const retainedPoints = currentPoints.filter((point) => !pointInsideGroups(point, groups));
  const plans: PointPlan[] = retainedPoints.map((point) => ({ kind: 'retained', point }));

  for (const group of groups) {
    // A new value at group.startBeat must not pull an earlier retained linear
    // point toward it. Insert an exact left-limit guard at the immediately
    // preceding representable beat. This preserves every representable beat
    // outside the half-open replacement while allowing a discontinuity at the
    // recorded start without duplicate-beat points.
    const sourcePrevious = previousSourcePoint(frozenLane, group.startBeat);
    const guardBeat = sourcePrevious?.interpolation === 'linear'
      ? previousRepresentableBeat(group.startBeat)
      : null;
    if (
      guardBeat !== null
      && guardBeat > sourcePrevious!.beat
      && !plans.some((plan) => pointPlanBeat(plan) === guardBeat)
    ) {
      plans.push({
        kind: 'new',
        beat: guardBeat,
        value: curveValueAt(frozenProject, capture.target, guardBeat),
        interpolation: 'hold',
      });
    }

    const normalized = normalizeAutomationSamples(capture.target.type, group.samples);
    if (!normalized.ok) return normalized;
    const startValue = normalized.samples[0]?.value;
    if (startValue === undefined) {
      return failure('invalid-pass', 'A recorded region has no captured samples.');
    }
    const samples = normalized.samples[0]!.beat === group.startBeat
      ? normalized.samples
      : Object.freeze([
        freezeSample({ beat: group.startBeat, value: startValue }),
        ...normalized.samples,
      ]);
    const holdBeats = new Set(capture.holdBeats.filter((beat) =>
      beat >= group.startBeat && beat < group.endBeat));
    const reduced = reduceWithRequiredBeats(capture.target.type, samples, holdBeats);
    if (!reduced.ok) return reduced;
    const lastReducedIndex = reduced.samples.length - 1;
    for (let index = 0; index < reduced.samples.length; index += 1) {
      const sample = reduced.samples[index]!;
      plans.push({
        kind: 'new',
        beat: sample.beat,
        value: sample.value,
        interpolation: holdBeats.has(sample.beat)
          ? 'hold'
          : index === lastReducedIndex ? group.returnKind : 'linear',
      });
    }
    if (exactPoint(retainedPoints, group.endBeat) === undefined) {
      plans.push({
        kind: 'new',
        beat: group.endBeat,
        value: curveValueAt(frozenProject, capture.target, group.endBeat),
        interpolation: oldInterpolationAt(frozenLane, group.endBeat),
      });
    }
  }

  plans.sort((a, b) => pointPlanBeat(a) - pointPlanBeat(b));
  for (let index = 1; index < plans.length; index += 1) {
    const currentBeat = pointPlanBeat(plans[index]!);
    if (pointPlanBeat(plans[index - 1]!) === currentBeat) {
      return failure('invalid-pass', `Automation replacement collided at beat ${currentBeat}.`);
    }
  }
  if (plans.length > MAX_AUTOMATION_POINTS_PER_LANE) {
    return failure(
      'point-limit',
      `An automation lane can contain at most ${MAX_AUTOMATION_POINTS_PER_LANE} points.`,
    );
  }
  return {
    capture,
    currentLane,
    groups,
    retainedPoints,
    pointPlans: plans,
  };
}

function allocateId(
  kind: 'lane' | 'point',
  factory: AutomationRecordingIdFactory,
  reserved: Set<string>,
): string | AutomationRecordingFailure {
  let id: unknown;
  try {
    id = factory(kind);
  } catch {
    return failure('id-factory-failed', `The automation ${kind} id factory threw.`);
  }
  if (
    typeof id !== 'string'
    || id.length === 0
    || id.length > MAX_PROJECT_STRING_LENGTH
  ) {
    return failure(
      'invalid-id',
      `An automation ${kind} id must contain 1..${MAX_PROJECT_STRING_LENGTH} characters.`,
    );
  }
  if (reserved.has(id)) {
    return failure('duplicate-id', `The automation id already exists: ${id}`);
  }
  reserved.add(id);
  return id;
}

function adoptPlans(
  project: Project,
  plans: readonly PlannedLane[],
  idFactory: AutomationRecordingIdFactory,
): Project | AutomationRecordingFailure {
  const newLaneCount = plans.filter((plan) => plan.currentLane === null).length;
  if (project.automationLanes.length + newLaneCount > MAX_AUTOMATION_LANES) {
    return failure(
      'lane-limit',
      `A project can contain at most ${MAX_AUTOMATION_LANES} automation lanes.`,
    );
  }
  const reserved = collectProjectEntityIds(project);
  const replacements = new Map<string, AutomationLane>();
  const additions: AutomationLane[] = [];
  for (const plan of plans) {
    let laneId = plan.currentLane?.id;
    if (laneId === undefined) {
      const allocated = allocateId('lane', idFactory, reserved);
      if (typeof allocated !== 'string') return allocated;
      laneId = allocated;
    }
    const points: AutomationPoint[] = [];
    for (const pointPlan of plan.pointPlans) {
      if (pointPlan.kind === 'retained') {
        points.push(pointPlan.point);
        continue;
      }
      const pointId = allocateId('point', idFactory, reserved);
      if (typeof pointId !== 'string') return pointId;
      points.push({
        id: pointId,
        beat: pointPlan.beat,
        value: pointPlan.value,
        interpolation: pointPlan.interpolation,
      });
    }
    const lane: AutomationLane = {
      id: laneId,
      bypassed: plan.currentLane?.bypassed ?? false,
      target: plan.currentLane?.target ?? freezeTarget(plan.capture.target),
      points,
    };
    if (plan.currentLane === null) additions.push(lane);
    else replacements.set(plan.currentLane.id, lane);
  }
  return {
    ...project,
    automationLanes: [
      ...project.automationLanes.map((lane) => replacements.get(lane.id) ?? lane),
      ...additions,
    ],
  };
}

function stablePlanOrder(project: Project, captures: readonly TargetCapture[]): TargetCapture[] {
  const trackOrder = new Map(project.tracks.map((track, index) => [track.id, index]));
  return [...captures].sort((left, right) =>
    (trackOrder.get(left.target.trackId) ?? Number.MAX_SAFE_INTEGER)
      - (trackOrder.get(right.target.trackId) ?? Number.MAX_SAFE_INTEGER)
    || AUTOMATION_WRITE_TARGET_TYPES.indexOf(left.target.type)
      - AUTOMATION_WRITE_TARGET_TYPES.indexOf(right.target.type));
}

/** Atomically replace every captured half-open region and restore the frozen curve. */
export function punchOutAutomationPass(
  pass: AutomationPass,
  input: PunchOutAutomationPassInput,
): AutomationPassFinalizationResult {
  try {
    const passFailure = inspectPass(pass);
    if (passFailure) return passFailure;
    if (!isRecord(input) || !validBeat(pass.frozenProject, input.punchOutBeat)) {
      return failure('invalid-beat', 'Beat outside pass or out of order.');
    }
    if (input.punchOutBeat < pass.startBeat) {
      return failure('invalid-beat', 'Beat outside pass or out of order.');
    }
    if (pass.captures.some((capture) => capture.lastEventBeat > input.punchOutBeat)) {
      return failure('invalid-beat', 'Beat outside pass or out of order.');
    }
    const stale = checkSource(pass, input.project);
    if (stale) return stale;
    if (
      input.idFactory !== undefined
      && typeof input.idFactory !== 'function'
    ) {
      return failure('id-factory-failed', 'Automation id factory must be a function.');
    }

    const plans: PlannedLane[] = [];
    for (const capture of stablePlanOrder(input.project, pass.captures)) {
      const planned = planLane(
        input.project,
        pass.frozenProject as Project,
        capture,
        input.punchOutBeat,
      );
      if (planned === null) continue;
      if ('ok' in planned) return planned;
      plans.push(planned);
    }
    if (plans.length === 0) {
      return Object.freeze({
        ok: true,
        project: input.project,
        changed: false,
        recordedRanges: Object.freeze([]),
      });
    }
    if (typeof input.idFactory !== 'function') {
      return failure(
        'id-factory-failed',
        'A deterministic automation id factory is required for a changed pass.',
      );
    }
    const candidate = adoptPlans(
      input.project,
      plans,
      input.idFactory,
    );
    if ('ok' in candidate) return candidate;
    const encoded = encodeProjectJson(candidate);
    if (!encoded.ok) {
      const first = encoded.error.issues[0];
      return failure(
        'invalid-automation',
        `Automation pass was rejected.${first ? ` ${first.path}: ${first.message}` : ''}`,
        encoded.error.issues,
      );
    }
    return Object.freeze({
      ok: true,
      project: candidate,
      changed: true,
      recordedRanges: Object.freeze(plans.flatMap((plan) =>
        plan.groups.map((group) => Object.freeze({
          target: freezeTarget(plan.capture.target),
          startBeat: group.startBeat,
          endBeat: group.endBeat,
        })))),
    });
  } catch {
    return failure('unexpected', 'Automation operation failed.');
  }
}

/** Cancel is always a Project no-op, but still rejects stale ownership explicitly. */
export function cancelAutomationPass(
  pass: AutomationPass,
  project?: Project,
): AutomationPassFinalizationResult {
  try {
    const passFailure = inspectPass(pass);
    if (passFailure) return passFailure;
    const ownedProject = project ?? pass.sourceProject;
    const stale = checkSource(pass, ownedProject);
    if (stale) return stale;
    return Object.freeze({
      ok: true,
      project: ownedProject,
      changed: false,
      recordedRanges: Object.freeze([]),
    });
  } catch {
    return failure('unexpected', 'Automation operation failed.');
  }
}

// Explicit recording-named aliases keep call sites readable without duplicating behavior.
export const beginAutomationRecordingPass = beginAutomationPass;
export const rebaseAutomationRecordingPass = rebaseAutomationPass;
export const touchAutomationRecordingPass = touchAutomationPass;
export const sampleAutomationRecordingPass = sampleAutomationPass;
export const releaseAutomationRecordingPass = releaseAutomationPass;
export const punchOutAutomationRecordingPass = punchOutAutomationPass;
export const cancelAutomationRecordingPass = cancelAutomationPass;

export function advanceAutomationCrossover(previousValue: number, value: number, curveValue: number, epsilon: number) {
  const a = previousValue - curveValue;
  const b = value - curveValue;
  return previousValue !== value && (a * b < 0 || Math.min(Math.abs(a), Math.abs(b)) <= epsilon);
}

export function automationLoopPosition(unwrappedBeat: number, loop: { startBeat: number; endBeat: number }) {
  const { startBeat, endBeat } = loop;
  const width = endBeat - startBeat;
  if (unwrappedBeat < endBeat || !(width > 0)) return { passIndex: 0, beat: unwrappedBeat };
  // Compare actual locators as division may round to either adjacent pass.
  let n = Math.floor((unwrappedBeat - endBeat) / width);
  const locator = (i: number) => endBeat + i * width;
  if (unwrappedBeat < locator(n)) n--;
  else if (unwrappedBeat >= locator(n + 1)) n++;
  return { passIndex: n + 1, beat: startBeat + (unwrappedBeat - locator(n)) };
}

export function continueAutomationPass(pass: AutomationPass, project: Project, startBeat: number): AutomationPassTransitionResult {
  let next = beginAutomationPass(project, {
    startBeat, suspendedGroups: pass.suspendedGroups,
    tracks: pass.tracks.map(t => t.mode === 'write' ? { ...t, mode: 'touch' } : t),
  });
  for (const c of pass.captures) {
    if (!next.ok) return next;
    if (c.touching) next = touchAutomationPass(next.pass, { target: c.target, beat: startBeat, value: c.samples.at(-1)!.value });
  }
  return next;
}

export function suspendAutomationPassGroup(
  pass: AutomationPass, group: AutomationParameterGroup, beat: number, suspended = true,
): AutomationPassTransitionResult {
  if (!validBeat(pass.frozenProject, beat) || beat < pass.startBeat || pass.captures.some(c => c.lastEventBeat > beat)) {
    return failure('invalid-beat', 'Beat outside pass or out of order.');
  }
  const groups = pass.suspendedGroups.filter(g => g !== group);
  if (suspended) groups.push(group);
  const captures = pass.captures.map(c => {
    if (!suspended || automationParameterGroup(c.target) !== group) return c;
    return freezeCapture({ ...c, touching: false, lastEventBeat: beat,
      regions: c.regions.map(r => r.endBeat !== null && r.endBeat <= beat ? r : {
        ...r, endBeat: beat, sampleEndIndex: r.sampleEndIndex ?? c.samples.length, returnKind: 'hold',
      }),
    });
  });
  return transition(Object.freeze({ ...pass, suspendedGroups: Object.freeze(groups), captures: Object.freeze(captures) }));
}
