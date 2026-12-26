import type { LoopRegion } from './scheduler';
import {
  beginAutomationPass,
  automationTargetTypesForTrack,
  advanceAutomationCrossover, automationLoopPosition, automationParameterGroup, automationValueRange,
  AUTOMATION_RECORDING_EPSILON, continueAutomationPass, makeId, suspendAutomationPassGroup,
  type AutomationParameterGroup,
  punchOutAutomationPass,
  rebaseAutomationPass,
  releaseAutomationPass,
  sampleAutomationPass,
  touchAutomationPass,
  type AutomationPass,
  type AutomationRecordingErrorCode,
  type AutomationTarget,
  type AutomationWriteMode,
  type Project,
} from '@cts/project-model';

export type AutomationRecordingOwnership = Readonly<{
  projectId: string;
  activationId: string;
  playbackRequestId: number;
}>;

export type AutomationRecordingBoundary =
  | 'stop'
  | 'natural-end'
  | 'seek'
  | 'cycle-right-locator'
  | 'mode-change'
  | 'read-change'
  | 'bypass-change'
  | 'undo'
  | 'redo'
  | 'project-activation'
  | 'native-close'
  | 'pagehide';

export type AutomationRecordingStatusCode =
  | AutomationRecordingErrorCode
  | 'audio-recording-conflict'
  | 'stale-activation'
  | 'stale-playback'
  | 'commit-rejected'
  | 'clock-unavailable'
  | 'no-active-pass';

export type AutomationRecordingStatus = Readonly<{
  code: AutomationRecordingStatusCode;
  message: string;
}> | null;

export type AutomationRecordingRuntimeState = Readonly<{
  suspendedGroups: readonly AutomationParameterGroup[];
  crossoverEnabled: boolean;
  passIndex: number;
  trackModes: Readonly<Record<string, AutomationWriteMode>>;
  armedTrackIds: readonly string[];
  writingTrackIds: readonly string[];
  touchingTargetKeys: readonly string[];
  overrideValues: Readonly<Record<string, number>>;
  passActive: boolean;
  ownership: AutomationRecordingOwnership | null;
  status: AutomationRecordingStatus;
}>;

export type AutomationRecordingGraphBridge = Readonly<{
  readReference?: (target: AutomationTarget, beat: number) => number | null;
  beginOverride: (target: AutomationTarget, value: number) => void;
  updateOverride: (target: AutomationTarget, value: number) => void;
  releaseTouchOverride: (target: AutomationTarget, resumeBeat: number) => void;
  resumeOverride: (target: AutomationTarget, resumeBeat: number) => void;
}>;

export type AttachAutomationPlaybackInput = Readonly<{
  project: Project;
  activationId: string;
  playbackRequestId: number;
  loop?: LoopRegion | null;
  currentBeat: () => number;
  graph: AutomationRecordingGraphBridge;
  audioRecordingActive: boolean;
}>;

export type AutomationRecordingCommit = (
  expectedProject: Project,
  nextProject: Project,
  prepare?: (stamped: Project) => (() => void) | null,
) => boolean;

export type AutomationRecordingResult =
  | Readonly<{ ok: true; changed: boolean }>
  | Readonly<{
      ok: false;
      code: AutomationRecordingStatusCode;
      message: string;
    }>;

export type AutomationReadScalarRebasePreparation = Readonly<{
  expectedPass: AutomationPass;
  nextPass: AutomationPass;
}>;

export type AutomationReadScalarRebasePreparationResult =
  | Readonly<{
      ok: true;
      preparation: AutomationReadScalarRebasePreparation | null;
      changedTargets: readonly AutomationTarget[];
    }>
  | Readonly<{
      ok: false;
      code: AutomationRecordingStatusCode;
      message: string;
    }>;

const NO_STATUS: AutomationRecordingStatus = null;

function targetKey(target: AutomationTarget): string {
  return `${target.trackId}:${target.type}`;
}

function sameOwnership(
  left: AutomationRecordingOwnership,
  right: AutomationRecordingOwnership,
): boolean {
  return left.projectId === right.projectId
    && left.activationId === right.activationId
    && left.playbackRequestId === right.playbackRequestId;
}

function failure(
  code: AutomationRecordingStatusCode,
  message: string,
): Extract<AutomationRecordingResult, { ok: false }> {
  return { ok: false, code, message };
}

export function automationRecordingStatusMessage(
  code: AutomationRecordingStatusCode,
): string {
  switch (code) {
    case 'audio-recording-conflict':
      return '音声録音を終了してから記録してください。';
    case 'stale-project':
    case 'stale-activation':
    case 'stale-playback':
      return '曲か再生が切り替わったため、記録を反映していません。';
    case 'commit-rejected':
      return '記録を保持しています。停止して再試行してください。';
    case 'clock-unavailable':
    case 'invalid-beat':
      return '再生位置を確認できません。停止して再試行してください。';
    case 'point-limit':
      return 'オートメーションのポイント数上限に達したため、記録は反映していません。「記録を破棄して停止」で終了した後、不要なポイントを減らしてからもう一度お試しください。';
    case 'lane-limit':
      return 'オートメーションのレーン数上限に達したため、記録は反映していません。「記録を破棄して停止」で終了した後、不要なレーンを削除してからもう一度お試しください。';
    case 'invalid-track':
    case 'invalid-target':
    case 'master-protected':
      return 'トラックの音量かパン、またはMasterの音量を選んでください。';
    case 'invalid-mode':
      return 'Touch、Latch、Writeのどれかを選んでください。';
    case 'not-touching':
    case 'already-touching':
      return '一度離してから操作してください。';
    case 'invalid-value':
      return '音量かパンが範囲外です。';
    case 'no-active-pass':
      return '確定する記録はありません。';
    default:
      return '記録を確定できませんでした。プロジェクトは変更されていません。';
  }
}

export class AutomationRecordingCoordinator {
  #projectId = '';
  #activationId = '';
  #modes = new Map<string, AutomationWriteMode>();
  #pass: AutomationPass | null = null;
  #ownership: AutomationRecordingOwnership | null = null;
  #currentBeat: (() => number) | null = null;
  #graph: AutomationRecordingGraphBridge | null = null;
  #lastBeat = 0;
  readonly #waiting = new Map<string, number>();
  readonly #joins = new Map<string, number>();
  #groups: readonly AutomationParameterGroup[] = Object.freeze([]);
  crossoverEnabled = false;
  #loop: LoopRegion | null = null;
  #passIndex = 0;
  #boundaries = 0;
  #blocked = false;

  #owned() {
    return this.#pass?.captures.filter(c => c.regions.some(r => r.endBeat === null)) ?? [];
  }

  #status: AutomationRecordingStatus = NO_STATUS;

  activate(project: Project, activationId: string): void {
    if (this.#pass !== null) {
      this.#resumeAllOverrides(this.#lastBeat);
    }
    this.#groups = Object.freeze([]);
    this.crossoverEnabled = false;
    this.#projectId = project.id;
    this.#activationId = activationId;
    this.#modes = new Map(
      project.tracks
        .filter(
          (track) => automationTargetTypesForTrack(project, track.id).length > 0,
        )
        .map((track) => [track.id, 'read' as const]),
    );
    this.#clearPass();
    this.#status = NO_STATUS;
  }

  snapshot(): AutomationRecordingRuntimeState {
    const trackModes = Object.fromEntries(this.#modes);
    const owned = this.#owned();
    return Object.freeze({
      trackModes: Object.freeze(trackModes),
      armedTrackIds: Object.freeze(
        [...this.#modes]
          .filter(([, mode]) => mode !== 'read')
          .map(([trackId]) => trackId),
      ),
      crossoverEnabled: this.crossoverEnabled,
      suspendedGroups: this.#groups,
      passIndex: this.#passIndex,
      writingTrackIds: Object.freeze([...new Set(owned.map(c => c.target.trackId))]),
      touchingTargetKeys: Object.freeze([...this.#waiting.keys(), ...owned.filter(c => c.touching).map(c => targetKey(c.target))]),
      overrideValues: Object.freeze(Object.fromEntries(owned.map(c => [targetKey(c.target), c.samples.at(-1)!.value]))),
      passActive: this.#pass !== null,
      ownership: this.#ownership ? Object.freeze({ ...this.#ownership }) : null,
      status: this.#status,
    });
  }

  modeForTrack(trackId: string): AutomationWriteMode {
    return this.#modes.get(trackId) ?? 'read';
  }

  hasActivePass(): boolean {
    return this.#pass !== null;
  }

  /**
   * Prepare, without mutating runtime ownership, an exact Read-scalar rebase.
   * The returned token can be adopted after persistence accepts the Project.
   */
  prepareReadScalarRebase(
    expectedProject: Project,
    nextProject: Project,
  ): AutomationReadScalarRebasePreparationResult {
    if (this.#pass === null) {
      return Object.freeze({
        ok: true,
        preparation: null,
        changedTargets: Object.freeze([]),
      });
    }
    const rebased = rebaseAutomationPass(this.#pass, {
      expectedProject,
      nextProject,
    });
    if (!rebased.ok) {
      return failure(
        rebased.error.code,
        automationRecordingStatusMessage(rebased.error.code),
      );
    }
    return Object.freeze({
      ok: true,
      preparation: Object.freeze({
        expectedPass: this.#pass,
        nextPass: rebased.pass,
      }),
      changedTargets: rebased.changedTargets,
    });
  }

  /**
   * Adopt a synchronously prepared token. No code may yield between prepare
   * and adopt; a mismatch is therefore an invariant violation.
   */
  adoptPreparedReadScalarRebase(
    preparation: AutomationReadScalarRebasePreparation | null,
  ): void {
    if (preparation === null) return;
    if (this.#pass !== preparation.expectedPass) {
      throw new Error('Automation Read scalar rebase lost pass ownership.');
    }
    this.#pass = preparation.nextPass;
    this.#status = NO_STATUS;
  }

  setTrackMode(
    project: Project,
    activationId: string,
    trackId: string,
    mode: AutomationWriteMode,
  ): AutomationRecordingResult {
    if (!this.#matchesActivation(project, activationId) && this.#pass === null) {
      this.activate(project, activationId);
    }
    if (!this.#matchesActivation(project, activationId)) {
      return this.#fail('stale-activation');
    }
    if (this.#pass !== null) {
      return this.#fail('commit-rejected');
    }
    const track = project.tracks.find((candidate) => candidate.id === trackId);
    if (!track) {
      return this.#fail('invalid-track');
    }
    if (automationTargetTypesForTrack(project, trackId).length === 0) {
      return this.#fail(track.type === 'master' ? 'master-protected' : 'invalid-track');
    }
    if (mode !== 'read' && mode !== 'touch' && mode !== 'latch' && mode !== 'write') {
      return this.#fail('invalid-mode');
    }
    const changed = this.modeForTrack(trackId) !== mode;
    if (changed) this.#modes.set(trackId, mode);
    this.#status = NO_STATUS;
    return { ok: true, changed };
  }

  attachPlayback(input: AttachAutomationPlaybackInput): AutomationRecordingResult {
    // Test/dev harnesses may replace a whole Project through Zustand's raw
    // setState. With no owned pass this is equivalent to activation and is safe
    // to reconcile; an active pass still fails closed.
    if (!this.#matchesActivation(input.project, input.activationId) && this.#pass === null) {
      this.activate(input.project, input.activationId);
    }
    if (!this.#matchesActivation(input.project, input.activationId)) {
      return this.#fail('stale-activation');
    }
    if (this.#pass !== null) {
      return this.#fail('commit-rejected');
    }
    const tracks = input.project.tracks
      .filter(
        (track) =>
          automationTargetTypesForTrack(input.project, track.id).length > 0,
      )
      .map((track) => ({
        trackId: track.id,
        mode: this.modeForTrack(track.id),
      }));
    if (!tracks.some((track) => track.mode !== 'read')) {
      this.#status = NO_STATUS;
      return { ok: true, changed: false };
    }
    if (input.audioRecordingActive) {
      return this.#fail('audio-recording-conflict');
    }
    this.#loop = input.loop ?? null;
    const position = this.#position(input.currentBeat, input.project);
    this.#passIndex = position?.passIndex ?? 0;
    const beat = position?.beat ?? null;
    if (beat === null) return this.#fail('clock-unavailable');
    let started: ReturnType<typeof beginAutomationPass>;
    try {
      started = beginAutomationPass(input.project, { startBeat: beat, tracks, suspendedGroups: this.#groups });
    } catch {
      return this.#fail('unexpected');
    }
    if (!started.ok) return this.#fail(started.error.code);

    const writeTargets: AutomationTarget[] = [];
    try {
      for (const c of started.pass.captures) {
        writeTargets.push(c.target);
        input.graph.beginOverride(c.target, c.samples[0]!.value);
      }
    } catch {
      this.#resumeTargets(input.graph, writeTargets, beat);
      return this.#fail('unexpected');
    }

    this.#pass = started.pass;
    this.#ownership = Object.freeze({
      projectId: input.project.id,
      activationId: input.activationId,
      playbackRequestId: input.playbackRequestId,
    });
    this.#currentBeat = input.currentBeat;
    this.#graph = input.graph;
    this.#lastBeat = beat;
    this.#status = NO_STATUS;
    return { ok: true, changed: true };
  }

  gestureBegin(
    ownership: AutomationRecordingOwnership,
    target: AutomationTarget,
    value: number,
  ): AutomationRecordingResult {
    if (target.type !== 'track-volume' && target.type !== 'track-pan') return this.#fail('invalid-target');
    const ready = this.#requireOwnedPass(ownership);
    if (!ready.ok) return ready;
    const beat = this.#readCurrentPassBeat();
    if (beat === null) return this.#fail('clock-unavailable');
    const key = targetKey(target);
    if (this.#waiting.has(key)) return this.#fail('already-touching');
    if (this.#groups.includes(automationParameterGroup(target)!)) {
      return failure('invalid-mode', automationRecordingStatusMessage('invalid-mode'));
    }
    if (this.crossoverEnabled && this.modeForTrack(target.trackId) !== 'write'
      && !this.#owned().some(c => targetKey(c.target) === key)
      && this.#graph?.readReference?.(target, beat) != null) {
      // Validate contact with the pure transition, but leave Read in control.
      const check = touchAutomationPass(this.#pass!, { target, beat, value });
      if (!check.ok) return this.#fail(check.error.code);
      this.#waiting.set(key, value);
      this.#status = NO_STATUS;
      return { ok: true, changed: false };
    }
    return this.#capture(target, beat, value);
  }

  #capture(target: AutomationTarget, beat: number, value: number): AutomationRecordingResult {
    const touched = touchAutomationPass(this.#pass!, { target, beat, value });
    if (!touched.ok) return this.#fail(touched.error.code);
    try {
      this.#graph?.beginOverride(target, value);
    } catch {
      if (this.#graph) this.#resumeTargets(this.#graph, [target], beat);
      return this.#fail('unexpected');
    }
    this.#pass = touched.pass;
    this.#lastBeat = beat;
    this.#status = NO_STATUS;
    return { ok: true, changed: true };
  }

  gestureUpdate(
    ownership: AutomationRecordingOwnership,
    target: AutomationTarget,
    value: number,
  ): AutomationRecordingResult {
    if (target.type !== 'track-volume' && target.type !== 'track-pan') return this.#fail('invalid-target');
    const ready = this.#requireOwnedPass(ownership);
    if (!ready.ok) return ready;
    const beat = this.#readCurrentPassBeat();
    if (beat === null) return this.#fail('clock-unavailable');
    const key = targetKey(target);
    const previous = this.#waiting.get(key);
    if (previous !== undefined) {
      const [min, max] = automationValueRange(target.type);
      if (!(value >= min && value <= max)) return this.#fail('invalid-value');
      if (value === previous) return { ok: true, changed: false };
      const curve = this.#graph?.readReference?.(target, beat);
      if (curve != null && !advanceAutomationCrossover(previous, value, curve, AUTOMATION_RECORDING_EPSILON[target.type])) {
        this.#waiting.set(key, value);
        return { ok: true, changed: false };
      }
      const result = this.#capture(target, beat, curve ?? value);
      if (result.ok) {
        this.#waiting.delete(key);
        this.#joins.set(key, beat);
      }
      return result;
    }
    if (this.#joins.get(key) === beat) return { ok: true, changed: false };
    const sampled = sampleAutomationPass(this.#pass!, { target, beat, value });
    if (!sampled.ok) return this.#fail(sampled.error.code);
    try {
      this.#graph?.updateOverride(target, value);
    } catch {
      return this.#fail('unexpected');
    }
    this.#pass = sampled.pass;
    this.#lastBeat = beat;
    this.#status = NO_STATUS;
    return { ok: true, changed: true };
  }

  gestureEnd(
    ownership: AutomationRecordingOwnership,
    target: AutomationTarget,
  ): AutomationRecordingResult {
    if (target.type !== 'track-volume' && target.type !== 'track-pan') return this.#fail('invalid-target');
    const ready = this.#requireOwnedPass(ownership);
    if (!ready.ok) return ready;
    const beat = this.#readCurrentPassBeat();
    if (beat === null) return this.#fail('clock-unavailable');
    this.#joins.delete(targetKey(target));
    if (this.#waiting.delete(targetKey(target))) return { ok: true, changed: false };
    const released = releaseAutomationPass(this.#pass!, { target, beat, rightBeat: this.#loop?.endBeat });
    if (!released.ok) return this.#fail(released.error.code);
    const mode = this.modeForTrack(target.trackId);
    if (mode === 'touch') {
      try {
        this.#graph?.releaseTouchOverride(target, beat);
      } catch {
        return this.#fail('unexpected');
      }
    }
    this.#pass = released.pass;
    this.#lastBeat = beat;
    this.#status = NO_STATUS;
    return { ok: true, changed: true };
  }

  setSuspended(group: AutomationParameterGroup, suspended: boolean): boolean {
    if (this.#groups.includes(group) === suspended) return true;
    if (this.#pass) {
      const beat = this.#readCurrentPassBeat();
      if (beat === null || this.#blocked) return false;
      const result = suspendAutomationPassGroup(this.#pass, group, beat, suspended);
      if (!result.ok) return false;
      if (suspended && this.#graph) {
        for (const { target } of this.#owned()) {
          if (automationParameterGroup(target) === group && this.#graph.readReference?.(target, beat) == null) {
            this.#resumeTargets(this.#graph, [target], beat);
          }
        }
      }
      this.#pass = result.pass;
      this.#lastBeat = beat;
      for (const key of [...this.#waiting.keys(), ...this.#joins.keys()]) {
        if (key.endsWith(':track-' + group)) {
          this.#waiting.delete(key);
          this.#joins.delete(key);
        }
      }
    }
    this.#groups = Object.freeze(suspended ? [...this.#groups, group] : this.#groups.filter(g => g !== group));
    return true;
  }

  // Sample once before dispatch. A terminal action uses the same clock but
  // closes at R instead of creating a successor for a wrapped position.
  advanceCycle(project: Project, commit: AutomationRecordingCommit): boolean {
    if (this.#blocked) return false;
    if (!this.#pass || !this.#loop || !this.#currentBeat) return true;
    const pos = this.#position(this.#currentBeat, project);
    if (!pos || pos.passIndex < this.#passIndex) return false;
    if (pos.passIndex === this.#passIndex) {
      this.#lastBeat = pos.beat;
      return true;
    }
    this.#blocked = true;
    const next = pos.passIndex === this.#passIndex + 1 && this.#boundaries + 1 < 32;
    const result = this.punchOut(this.#ownership!, project, commit, this.#loop.endBeat, next ? pos.beat : undefined);
    return result.ok;
  }

  punchOut(
    ownership: AutomationRecordingOwnership,
    project: Project,
    commit: AutomationRecordingCommit,
    explicitBeat?: number,
    successorBeat?: number,
  ): AutomationRecordingResult {
    const ready = this.#requireOwnedPass(ownership);
    if (!ready.ok) return ready;
    if (project !== this.#pass!.sourceProject || project.id !== ownership.projectId) {
      return this.#fail('stale-project');
    }
    const pos = this.#loop && this.#currentBeat && !this.#blocked ? this.#position(this.#currentBeat, project) : null;
    if (this.#loop && this.#currentBeat && !this.#blocked && !pos) return this.#fail('clock-unavailable');
    if (pos && pos.passIndex > this.#passIndex) this.#blocked = true;
    const punchOutBeat = this.#blocked ? this.#loop!.endBeat : explicitBeat ?? pos?.beat ?? this.#readCurrentPassBeat();
    if (punchOutBeat === null) return this.#fail('clock-unavailable');
    const boundedBeat = Math.min(project.lengthBeats, Math.max(this.#lastBeat, punchOutBeat));
    let finalized: ReturnType<typeof punchOutAutomationPass>;
    try {
      finalized = punchOutAutomationPass(this.#pass!, {
        project,
        punchOutBeat: boundedBeat,
        idFactory: kind => makeId('automation-' + kind),
      });
    } catch {
      return this.#fail('unexpected');
    }
    if (!finalized.ok) return this.#fail(finalized.error.code);
    if (successorBeat !== undefined) {
      const start = this.#loop!.startBeat;
      const released = this.#owned().filter(c => !c.touching).map(c => c.target);
      const prepare = (stamped: Project) => {
        const result = continueAutomationPass(this.#pass!, stamped, start);
        if (!result.ok) return null;
        return () => {
          this.#pass = result.pass;
          this.#passIndex++;
          this.#boundaries++;
          this.#lastBeat = successorBeat;
          this.#blocked = false;
          this.#joins.clear();
          this.#fallBackWriteModesToTouch();
          this.#status = NO_STATUS;
        };
      };
      try {
        if (!commit(project, finalized.project, prepare)) return this.#fail('commit-rejected');
      } catch {
        return this.#fail('commit-rejected');
      }
      if (this.#graph) this.#resumeTargets(this.#graph, released, successorBeat);
      return { ok: true, changed: finalized.changed };
    }
    if (finalized.changed) {
      try {
        if (!commit(project, finalized.project)) {
          return this.#fail('commit-rejected');
        }
      } catch {
        return this.#fail('commit-rejected');
      }
    }
    this.#resumeAllOverrides(boundedBeat);
    this.#fallBackWriteModesToTouch();
    this.#clearPass();
    this.#status = NO_STATUS;
    return { ok: true, changed: finalized.changed };
  }

  punchOutCurrent(
    project: Project,
    activationId: string,
    commit: AutomationRecordingCommit,
    explicitBeat?: number,
  ): AutomationRecordingResult {
    if (this.#pass === null || this.#ownership === null) {
      return { ok: true, changed: false };
    }
    if (!this.#matchesActivation(project, activationId)) {
      return this.#fail('stale-activation');
    }
    return this.punchOut(this.#ownership, project, commit, explicitBeat);
  }

  cancelCurrent(project: Project, activationId: string): AutomationRecordingResult {
    if (this.#pass === null) return { ok: true, changed: false };
    if (!this.#matchesActivation(project, activationId)) {
      return this.#fail('stale-activation');
    }
    // Discard never adopts data, even when the source fingerprint is stale.
    this.#resumeAllOverrides(this.#lastBeat);
    this.#fallBackWriteModesToTouch();
    this.#clearPass();
    this.#status = NO_STATUS;
    return { ok: true, changed: false };
  }

  detachPlayback(ownership: AutomationRecordingOwnership): void {
    if (!this.#ownership || !sameOwnership(this.#ownership, ownership)) return;
    this.#currentBeat = null;
    this.#graph = null;
  }

  #matchesActivation(project: Project, activationId: string): boolean {
    return project.id === this.#projectId && activationId === this.#activationId;
  }

  #requireOwnedPass(
    ownership: AutomationRecordingOwnership,
  ): AutomationRecordingResult {
    if (this.#pass === null || this.#ownership === null) {
      return this.#fail('no-active-pass');
    }
    if (
      ownership.projectId !== this.#projectId
      || ownership.activationId !== this.#activationId
    ) {
      return this.#fail('stale-activation');
    }
    if (!sameOwnership(this.#ownership, ownership)) {
      return this.#fail('stale-playback');
    }
    return { ok: true, changed: false };
  }

  #readCurrentPassBeat(): number | null {
    if (this.#currentBeat === null || this.#pass === null) return this.#lastBeat;
    return this.#loop ? this.#lastBeat : this.#position(this.#currentBeat, this.#pass.sourceProject)?.beat ?? null;
  }

  #position(clock: () => number, project: Project) {
    try {
      const beat = clock();
      if (!Number.isFinite(beat) || beat < 0) return null;
      return this.#loop ? automationLoopPosition(beat, this.#loop) : { passIndex: 0, beat: Math.min(project.lengthBeats, beat) };
    } catch {
      return null;
    }
  }

  #resumeAllOverrides(beat: number): void {
    if (!this.#graph) return;
    this.#resumeTargets(this.#graph, this.#owned().map(c => c.target), beat);
  }

  #resumeTargets(
    graph: AutomationRecordingGraphBridge,
    targets: Iterable<AutomationTarget>,
    beat: number,
  ): void {
    for (const target of targets) {
      try {
        graph.resumeOverride(target, beat);
      } catch {
        // Runtime graph disposal is best-effort. Project/pass ownership must
        // still settle deterministically at activation and punch-out.
      }
    }
  }

  #fallBackWriteModesToTouch(): void {
    for (const [trackId, mode] of this.#modes) {
      if (mode === 'write') this.#modes.set(trackId, 'touch');
    }
  }

  #clearPass(): void {
    this.#pass = null;
    this.#ownership = null;
    this.#currentBeat = null;
    this.#graph = null;
    this.#lastBeat = 0;
    this.#waiting.clear();
    this.#joins.clear();
    this.#loop = null;
    this.#blocked = false;
    this.#passIndex = this.#boundaries = 0;
  }

  #fail(
    code: AutomationRecordingStatusCode,
  ): Extract<AutomationRecordingResult, { ok: false }> {
    const message = automationRecordingStatusMessage(code);
    this.#status = Object.freeze({ code, message });
    return failure(code, message);
  }
}
