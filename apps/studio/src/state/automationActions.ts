import { automationLaneForTarget } from '../audio/automation';
import {
  addAutomationPoint,
  clearAutomationLane,
  fillAutomationLane, type FillAutomationLaneInput,
  removeAutomationPoint,
  setAutomationLaneBypassed,
  setGlobalAutomationReadEnabled,
  setTrackAutomationReadEnabled,
  trimAutomationLane,
  updateAutomationPoint,
  type AddAutomationPointInput,
  type AutomationMutationErrorCode,
  type AutomationMutationResult,
  type AutomationReadMutationResult,
  type AutomationTarget,
  type Project,
  type UpdateAutomationPointPatch,
} from '@cts/project-model';
import { stopRuntimePlaybackAudio } from '../audio/playback';
import { useStore } from './store';

export type StudioAutomationErrorCode =
  | AutomationMutationErrorCode
  | 'commit-rejected';

export type StudioAddAutomationPointInput = Readonly<
  Omit<AddAutomationPointInput, 'target'>
>;

export type StudioAutomationCommandResult =
  | Readonly<{
      ok: true;
      changed: boolean;
      trackId: string;
      laneId: string;
      pointId?: string;
      playbackStopped: boolean;
    }>
  | Readonly<{ ok: false; code: StudioAutomationErrorCode }>;

export type StudioAutomationReadCommandResult =
  | Readonly<{
      ok: true;
      changed: boolean;
      trackId?: string;
      playbackStopped: boolean;
    }>
  | Readonly<{ ok: false; code: StudioAutomationErrorCode }>;

export type StudioAutomationRuntimeDependencies = Readonly<{
  stopRuntimePlaybackAudio: () => void;
}>;

const DEFAULT_RUNTIME_DEPENDENCIES: StudioAutomationRuntimeDependencies = {
  stopRuntimePlaybackAudio,
};

function failed(
  code: StudioAutomationErrorCode,
): Readonly<{ ok: false; code: StudioAutomationErrorCode }> {
  return { ok: false, code };
}

function commitAutomationMutation(
  state: ReturnType<typeof useStore.getState>, result: AutomationMutationResult,
): StudioAutomationCommandResult;
function commitAutomationMutation(
  state: ReturnType<typeof useStore.getState>, result: AutomationReadMutationResult,
): StudioAutomationReadCommandResult;
function commitAutomationMutation(
  state: ReturnType<typeof useStore.getState>, result: AutomationReadMutationResult,
): StudioAutomationReadCommandResult {
  if (!result.ok) return failed(result.error.code);
  const { project, ...details } = result;
  const current = useStore.getState();
  let matched = false;
  if (current.project !== state.project || current.saveState.activationId !== state.saveState.activationId
    || current.projectOperationBusy || (result.changed && (
      !current.applyProjectChange(p => {
        matched = p === state.project && useStore.getState().saveState.activationId === state.saveState.activationId;
        return matched ? project : p;
      }) || !matched
      || useStore.getState().project === state.project
    ))) return failed('commit-rejected');
  return { ...details, playbackStopped: result.changed && state.transport.phase !== 'stopped'
    && useStore.getState().transport.phase === 'stopped' };
}

function runAutomationCommand(build: (snapshot: Project) => AutomationMutationResult): StudioAutomationCommandResult {
  if (!useStore.getState().finalizeAutomationRecording('bypass-change')) return failed('commit-rejected');
  const state = useStore.getState();
  return commitAutomationMutation(state, build(state.project));
}

function runAutomationReadCommand(build: (snapshot: Project) => AutomationReadMutationResult): StudioAutomationReadCommandResult {
  if (!useStore.getState().finalizeAutomationRecording('read-change')) return failed('commit-rejected');
  const state = useStore.getState();
  if (state.projectOperationBusy) return failed('commit-rejected');
  return commitAutomationMutation(state, build(state.project));
}

export function setStudioGlobalAutomationReadEnabled(
  enabled: boolean,
): StudioAutomationReadCommandResult {
  return runAutomationReadCommand(
    (project) => setGlobalAutomationReadEnabled(project, enabled),
  );
}

export function setStudioTrackAutomationReadEnabled(
  trackId: string,
  enabled: boolean,
): StudioAutomationReadCommandResult {
  return runAutomationReadCommand(
    (project) => setTrackAutomationReadEnabled(project, trackId, enabled),
  );
}

export function addStudioAutomationPoint(
  target: AutomationTarget,
  input: StudioAddAutomationPointInput,
): StudioAutomationCommandResult {
  return runAutomationCommand((project) => addAutomationPoint(project, {
    ...input,
    target,
  }));
}

export function updateStudioAutomationPoint(
  laneId: string,
  pointId: string,
  patch: UpdateAutomationPointPatch,
): StudioAutomationCommandResult {
  return runAutomationCommand((project) => (
    updateAutomationPoint(project, laneId, pointId, patch)
  ));
}

export function removeStudioAutomationPoint(
  laneId: string,
  pointId: string,
): StudioAutomationCommandResult {
  return runAutomationCommand((project) => (
    removeAutomationPoint(project, laneId, pointId)
  ));
}

export function fillStudioAutomationLane(input: FillAutomationLaneInput): StudioAutomationCommandResult {
  const state = useStore.getState();
  const blocked = () => useStore.getState().isProjectTransactionOpen() || useStore.getState().automationRecording.passActive;
  if (state.projectOperationBusy || blocked()) return failed('commit-rejected');
  const result = fillAutomationLane(state.project, input);
  return blocked() ? failed('commit-rejected') : commitAutomationMutation(state, result);
}

export function trimStudioAutomationLane(
  target: AutomationTarget,
  delta: number,
): StudioAutomationCommandResult {
  return runAutomationCommand((project) => {
    const lane = automationLaneForTarget(project.automationLanes, target);
    if (!lane) {
      return { ok: false, error: { code: 'lane-not-found', message: 'Automation lane not found.' } };
    }
    if (!Number.isFinite(delta)) {
      return { ok: false, error: { code: 'invalid-value', message: 'Trim must be finite.' } };
    }
    const next = trimAutomationLane(project, target, delta);
    return {
      ok: true, project: next, changed: next !== project,
      trackId: target.trackId, laneId: lane.id,
    };
  });
}

export function clearStudioAutomationLane(
  laneId: string,
): StudioAutomationCommandResult {
  return runAutomationCommand((project) => clearAutomationLane(project, laneId));
}

export function setStudioAutomationLaneBypassed(
  laneId: string,
  bypassed: boolean,
  dependencies: StudioAutomationRuntimeDependencies = DEFAULT_RUNTIME_DEPENDENCIES,
): StudioAutomationCommandResult {
  const result = runAutomationCommand((project) => (
    setAutomationLaneBypassed(project, laneId, bypassed)
  ));
  if (result.ok && result.changed) {
    dependencies.stopRuntimePlaybackAudio();
  }
  return result;
}

export function studioAutomationErrorMessage(
  code: StudioAutomationErrorCode,
): string {
  switch (code) {
    case 'track-not-found':
    case 'lane-not-found':
    case 'point-not-found':
      return '対象が見つかりません。選び直してください。';
    case 'master-protected':
      return '先頭のMasterを選んでください。';
    case 'invalid-target':
      return 'この項目は変更できません。';
    case 'invalid-beat':
      return '曲の範囲内で開始拍から終了拍の順に指定してください。';
    case 'invalid-value':
      return '音量は0〜200%、パンは−100〜100で指定してください。';
    case 'invalid-curve':
      return 'カーブは−1〜1で指定してください。';
    case 'invalid-interpolation':
      return '変化方法を選び直してください。';
    case 'point-beat-conflict':
      return '同じ位置に点があります。位置をずらしてください。';
    case 'lane-limit':
    case 'point-limit':
      return '上限に達しました。不要な点かレーンを削除してください。';
    case 'commit-rejected':
      return '編集を終えてから最新の状態でやり直してください。';
    default:
      return '変更を保存できません。曲は変更されていません。';
  }
}
