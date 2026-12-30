import { CURRENT_SCHEMA_VERSION } from './factories';
import { collectProjectEntityIds, makeId } from './ids';
import { encodeProjectJson, type ProjectCodecIssue } from './project-codec';
import { preflightScheduleEventBudget, MAX_PERSISTED_EFFECTIVE_SCHEDULE_EVENTS } from './schedule-budget';
import { validVersionText } from './validation';
import type { Project } from './types';

export type IdOptions = { idFactory?: (kind: string) => string };
export type V15ErrorCode =
  | 'scene-not-found' | 'cell-not-found' | 'slot-occupied' | 'grid-limit' | 'invalid-cell' | 'invalid-audio-range'
  | 'stale-performance' | 'invalid-performance' | 'empty-performance' | 'placement-conflict' | 'unrepresentable-performance'
  | 'midi-folder-not-found' | 'midi-take-not-found' | 'midi-boundary-not-found'
  | 'invalid-clip-selection' | 'clip-window-mismatch' | 'midi-folder-window-conflict' | 'midi-pack-onset-conflict'
  | 'invalid-comp-range' | 'midi-take-in-use' | 'midi-take-minimum'
  | 'midi-folder-limit' | 'midi-take-limit' | 'midi-segment-limit' | 'midi-flatten-unrepresentable'
  | 'expression-map-exists' | 'expression-map-not-found' | 'articulation-not-found' | 'note-not-found'
  | 'invalid-project' | 'project-limit' | 'project-not-adoptable' | 'schedule-budget'
  | 'duplicate-id' | 'invalid-id' | 'id-factory-failed'
  | 'track-not-found' | 'ineligible-track' | 'version-not-found' | 'invalid-name'
  | 'version-set-limit' | 'version-limit' | 'invalid-clip-layout'
  | 'clip-not-found' | 'ineligible-clip' | 'lane-not-found' | 'point-not-found'
  | 'invalid-target' | 'duplicate-target' | 'lane-limit' | 'point-limit'
  | 'invalid-beat' | 'invalid-value' | 'invalid-interpolation' | 'invalid-curve'
  | 'invalid-bypassed' | 'point-beat-conflict' | 'route-not-found' | 'route-limit' | 'invalid-source';

class EditError extends Error {
  constructor(readonly code: V15ErrorCode, message: string, readonly issues?: readonly ProjectCodecIssue[]) {
    super(message);
  }
}
export function reject(code: V15ErrorCode, message: string): never {
  throw new EditError(code, message);
}
export type V15Result<T> = ({ ok: true; changed: boolean; project: Project } & T)
  | { ok: false; error: { code: V15ErrorCode; message: string; issues?: readonly ProjectCodecIssue[] } };

function check(project: Project, input: boolean) {
  if (!input && !preflightScheduleEventBudget(project, {
    projection: 'resolved-stored', limit: MAX_PERSISTED_EFFECTIVE_SCHEDULE_EVENTS,
  }).ok) {
    const message = 'リンク先を含めて音の数が上限を超えています。';
    throw new EditError('schedule-budget', message, [{ path: 'tracks', code: 'out-of-range', message }]);
  }
  const result = encodeProjectJson(project);
  if (result.ok) return;
  const { issues, code } = result.error;
  const limit = code === 'too-large' || issues.some(i => i.message.includes('nested items'));
  const source = issues.some(i => /^modulationRoutes\[\d+\]\.source/.test(i.path));
  throw new EditError(input ? 'invalid-project' : limit ? 'project-limit' : source ? 'invalid-source' : 'project-not-adoptable',
    source ? '変調の設定を確認してください。' : '保存できる範囲を確認してください。', issues);
}

export function edit<T>(p: Project, ids: IdOptions | undefined,
  build: (next: (kind: string) => string) => [Project, T]): V15Result<T> {
  try {
    if (p.schemaVersion !== CURRENT_SCHEMA_VERSION) reject('invalid-project','このバージョンでは編集できません。');
    check(p, true);
    let used: Set<string> | undefined;
    const [project, details] = build(kind => {
      used ??= collectProjectEntityIds(p);
      let id: string;
      try { id = (ids?.idFactory ?? makeId)(kind); }
      catch { return reject('id-factory-failed', '識別子を作れませんでした。'); }
      if (typeof id !== 'string' || !validVersionText(id)) reject('invalid-id', '識別子が正しくありません。');
      if (used.has(id)) reject('duplicate-id', '識別子が重複しています。');
      used.add(id);
      return id;
    });
    if (project !== p) check(project, false);
    return { ...details, ok: true, project, changed: project !== p };
  } catch (e) {
    const { code, message, issues } = e instanceof EditError ? e : new EditError('invalid-project', 'データを確認してください。');
    return { ok: false, error: { code, message, issues } };
  }
}
