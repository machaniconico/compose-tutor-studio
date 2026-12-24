// Tutorial bridge — owns the active TutorialEngine instance and connects it to
// app activity.
//
// Responsibilities:
//  - Instantiate a TutorialEngine for the active lesson, restoring saved
//    progress from localStorage ('cts.tutorial.<lessonId>').
//  - Subscribe to the app-event pub/sub (src/state/appEvents.ts) and forward
//    every AppEvent into engine.handleEvent(event, project), surfacing toast
//    feedback when a step advances or the lesson completes.
//  - Expose a tiny external store (subscribe + getSnapshot) so React components
//    re-render on engine/toast changes without the engine itself being reactive.
//  - Persist progress per lesson and expose per-lesson saved statuses for the
//    lesson browser.

import type { Project } from '@cts/project-model';
import {
  ALL_LESSONS,
  TutorialEngine,
  ReviewQueue,
  assessStuck,
  checkLessonRequires,
  type ReviewRecord,
  type StuckAssessment,
  type PrerequisiteCheckResult,
  getLessonById,
  normalizeSavedProgress,
  type AppEvent,
  type EngineState,
  type ExerciseAnswer,
  type FeedbackResult,
  type GradeResult,
  type LessonStatus,
  type SavedProgress,
} from '@cts/tutorial-engine';
import { startDemoPreview } from '../audio/stepDemoPreview';
import { getUiPreferences, subscribeUiPreferences } from './uiPreferences';
import { repairLessonProject, withStepDemo } from './tutorialEdits';
import { subscribeAppEvents } from './appEvents';
import { useStore } from './store';
import { areRendererStorageWritesFenced } from '../platform/rendererStorageFence';

const PROGRESS_PREFIX = 'cts.tutorial.';

// ─── Toast model ──────────────────────────────────────────────────────────────

export type ToastKind = 'info' | 'success' | 'error';

export type Toast = {
  id: string;
  kind: ToastKind;
  message: string;
};

const TOAST_TTL_MS = 4000;
let toastCounter = 0;

// ─── Bridge state (external store) ────────────────────────────────────────────

export type BridgeSnapshot = {
  stuckAssessment: StuckAssessment | null;
  prerequisiteCheck: PrerequisiteCheckResult | null;
  demoPreviewed: boolean;
  demoPreviewing: boolean;
  projectMismatch: { lessonId: string; savedProjectId: string; currentProjectId: string } | null;
  /** Engine state of the active lesson, or null when no lesson is running. */
  engineState: EngineState | null;
  /** Active toasts (newest last). */
  toasts: Toast[];
  /** The hint last requested for the current step, or null. */
  hint: string | null;
};

const initialSnapshot: BridgeSnapshot = {
  projectMismatch: null, engineState: null, toasts: [], hint: null,
  stuckAssessment: null, prerequisiteCheck: null, demoPreviewed: false, demoPreviewing: false,
};
let snapshot = initialSnapshot;

const subscribers = new Set<() => void>();

function emit(): void {
  for (const fn of subscribers) fn();
}

/** Subscribe to bridge state changes (used by React's useSyncExternalStore). */
export function subscribeBridge(listener: () => void): () => void {
  subscribers.add(listener);
  return () => {
    subscribers.delete(listener);
  };
}

/** Current immutable bridge snapshot. */
export function getBridgeSnapshot(): BridgeSnapshot {
  return snapshot;
}

function setSnapshot(patch: Partial<BridgeSnapshot>): void {
  snapshot = { ...snapshot, ...patch };
  emit();
}

// ─── Active engine ────────────────────────────────────────────────────────────

let engine: TutorialEngine | null = null;
let boundProjectId: string | null = null;
let activeLessonId: string | null = null;
let unsubscribeEvents: (() => void) | null = null;
let unsubscribeProject: (() => void) | null = null;
let reconciliationEpoch = 0;
let queuedReconciliationEpoch: number | null = null;

let switchingPractice: TutorialEngine | null = null;
let stepStartedAtMs = 0;
let lastActionAtMs = 0;
let mismatchCount = 0;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
let cancelPreview: (() => void) | null = null;
let unsubscribePreferences: (() => void) | null = null;

function prerequisites(state: EngineState) {
  const lesson = getLessonById(state.lessonId);
  return state.status === 'inProgress' && lesson
    ? checkLessonRequires(lesson, state.stepIndex, useStore.getState().project)
    : null;
}

function resetActivity() {
  clearTimeout(idleTimer);
  stopStepDemoPreview();
  stepStartedAtMs = lastActionAtMs = Date.now();
  mismatchCount = 0;
}

function syncEngineState(action = false, restart = false): void {
  if (!engine || switchingPractice === engine) return;
  const state = engine.getState();
  const projectMismatch = getProjectMismatch();
  const prerequisiteCheck = prerequisites(state);
  const reset = restart || state.currentStep !== snapshot.engineState?.currentStep ||
    state.status !== snapshot.engineState?.status || !!projectMismatch !== !!snapshot.projectMismatch ||
    prerequisiteCheck?.ok !== snapshot.prerequisiteCheck?.ok;
  if (reset) resetActivity();
  if (action) lastActionAtMs = Date.now();
  const demoPreviewed = !reset && snapshot.demoPreviewed;
  const stuckAssessment = !projectMismatch && prerequisiteCheck?.ok
    ? scheduleAssessment(state, demoPreviewed)
    : null;
  setSnapshot({
    engineState: state, prerequisiteCheck, projectMismatch, stuckAssessment, demoPreviewed,
    hint: reset ? null : snapshot.hint,
  });
}

function refreshAssessment(): void {
  const { engineState, demoPreviewed, projectMismatch, prerequisiteCheck } = snapshot;
  if (!engineState || projectMismatch || !prerequisiteCheck?.ok) return;
  setSnapshot({ stuckAssessment: scheduleAssessment(engineState, demoPreviewed) });
}

function scheduleAssessment(state: EngineState, demoPreviewed: boolean): StuckAssessment {
  clearTimeout(idleTimer);
  const now = Date.now();
  const prefs = getUiPreferences();
  const mode = prefs.densityMode === 'simple' || prefs.theoryLevel === 'beginner' ? 'beginner' : 'standard';
  const idleThresholdMs = mode === 'beginner' ? 30_000 : 45_000;
  const stuckAssessment = assessStuck({
    stepStartedAtMs, lastActionAtMs, mismatchCount, wrongAnswerCount: state.exerciseAttempts,
    hintsExhausted: state.hintsExhausted, hasDemo: !!state.currentStep?.demo, demoPreviewed,
  }, now, { mode, idleThresholdMs });
  const epoch = reconciliationEpoch;
  if (!stuckAssessment.stuck) {
    idleTimer = setTimeout(() => {
      if (epoch === reconciliationEpoch && state.currentStep === engine?.getState().currentStep) {
        refreshAssessment();
      }
    }, Math.min(idleThresholdMs, lastActionAtMs + idleThresholdMs - now));
  }
  return stuckAssessment;
}

function activeStep() {
  return !snapshot.projectMismatch && snapshot.prerequisiteCheck?.ok
    ? snapshot.engineState?.currentStep : null;
}

// ─── Progress persistence ─────────────────────────────────────────────────────

function progressKey(lessonId: string): string {
  return `${PROGRESS_PREFIX}${lessonId}`;
}

function getStorage(): Storage | null {
  try {
    if (typeof localStorage !== 'undefined') return localStorage;
  } catch {
    // sandboxed contexts can throw
  }
  return null;
}

/** Read saved progress for a lesson, or null if absent/corrupt. */
export function loadProgress(lessonId: string): SavedProgress | null {
  const storage = getStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(progressKey(lessonId));
    if (!raw) return null;
    const saved = normalizeSavedProgress(JSON.parse(raw), getLessonById(lessonId));
    return saved?.lessonId === lessonId ? saved : null;
  } catch {
    // corrupt entry — ignore
  }
  return null;
}

/** Persist the current engine progress for the active lesson. */
export function saveProgress(): void {
  if (areRendererStorageWritesFenced()) return;
  if (!engine || snapshot.projectMismatch || boundProjectId === null) return;
  const progress = engine.toProgress();
  if (!progress) return;
  progress.projectId = boundProjectId;
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.setItem(progressKey(progress.lessonId), JSON.stringify(progress));
  } catch {
    // best-effort
  }
}

/** Lesson status for the browser: completed / inProgress / idle (未開始). */
export function lessonStatus(lessonId: string): LessonStatus {
  const progress = loadProgress(lessonId);
  return progress ? progress.status : 'idle';
}

/** Saved current step index for a lesson (0 when none). */
export function lessonSavedStep(lessonId: string): number {
  const progress = loadProgress(lessonId);
  return progress ? progress.currentStep : 0;
}

// ─── Toasts ───────────────────────────────────────────────────────────────────

/** Push a toast; it auto-dismisses after TOAST_TTL_MS. */
export function pushToast(message: string, kind: ToastKind = 'info'): void {
  toastCounter += 1;
  const id = `toast-${toastCounter}`;
  const toast: Toast = { id, kind, message };
  setSnapshot({ toasts: [...snapshot.toasts, toast] });
  startToastTimer(id, TOAST_TTL_MS);
}

/** Remove a toast by id. */
export function dismissToast(id: string): void {
  if (!snapshot.toasts.some((t) => t.id === id)) {
    toastTimers.delete(id);
    return;
  }
  // 手動で消した時は、残っている自動消去タイマーを止めて余計な再通知を防ぐ。
  const entry = toastTimers.get(id);
  if (entry?.timer != null) clearTimeout(entry.timer);
  toastTimers.delete(id);
  setSnapshot({ toasts: snapshot.toasts.filter((t) => t.id !== id) });
}

// 自動消去タイマー。pause 中は timer=null で残り時間(remaining)だけ保持する。
type ToastTimer = { timer: ReturnType<typeof setTimeout> | null; remaining: number; startedAt: number };
const toastTimers = new Map<string, ToastTimer>();

function startToastTimer(id: string, ms: number): void {
  if (typeof setTimeout === 'undefined') return;
  toastTimers.set(id, { timer: setTimeout(() => dismissToast(id), ms), remaining: ms, startedAt: Date.now() });
}

/** ホバー/フォーカス中の自動消去を止める(残り時間を保持)。二重呼び出しは無害。 */
export function pauseToast(id: string): void {
  const entry = toastTimers.get(id);
  if (!entry || entry.timer === null) return;
  clearTimeout(entry.timer);
  // システム時計の巻き戻しで経過が負になっても残り時間が延びないようクランプ
  const elapsed = Math.max(0, Date.now() - entry.startedAt);
  entry.remaining = Math.max(0, entry.remaining - elapsed);
  entry.timer = null;
}

/** pauseToast で止めた自動消去を、残り時間ぶんだけ再開する。 */
export function resumeToast(id: string): void {
  const entry = toastTimers.get(id);
  if (!entry || entry.timer !== null) return;
  startToastTimer(id, entry.remaining);
}

// ─── Event handling ───────────────────────────────────────────────────────────

function applyFeedback(result: FeedbackResult, announcement?: string | null): void {
  const message = announcement === undefined ? result.message : announcement;
  if (!result.advanced) return;
  if (result.completedLesson && engine) {
    const { skippedCount, assistedCount } = reviewCounts(engine.toProgress());
    const { lessonId } = engine.getState();
    const meta = getReviewMeta(lessonId);
    if (!skippedCount && !assistedCount && !meta?.autoReconciled) {
      recordReviewResult(true, lessonId);
      if (meta) deleteReviewMeta(lessonId);
    }
  }
  saveProgress();
  syncEngineState();
  if (message) {
    if (result.completedLesson) pushToast(`🎉 ${message}`, 'success');
    else pushToast(message, 'info');
  }
}

/**
 * Satisfy the one editor-state-backed goal from the current committed state.
 * This does not publish an AppEvent: it reconciles a state that may have become
 * true before the lesson started or while the preceding step was active.
 */
function reconcileScaleSnapGoal(): FeedbackResult | null {
  if (!engine) return null;
  const engineState = engine.getState();
  const goal = engineState.currentStep?.goal;
  if (
    engineState.status !== 'inProgress' ||
    goal?.kind !== 'event' ||
    goal.eventType !== 'scale_snap.enabled'
  ) {
    return null;
  }

  const state = useStore.getState();
  if (!state.editor.scaleSnap) return null;
  const result = engine.handleEvent(
    {
      type: 'scale_snap.enabled',
      payload: { key: state.project.key, scale: state.project.scale },
    },
    state.project,
  );
  return result.advanced ? result : null;
}

/** Reconcile consecutive project/editor-state goals from adopted store state. */
function reconcileStateBackedGoals(projectOnly = false): boolean {
  if (!engine || snapshot.projectMismatch || switchingPractice === engine) return false;
  let finalResult: FeedbackResult | null = null;
  let announcement: string | null | undefined;

  while (engine.getState().status === 'inProgress') {
    const state = engine.getState();
    if (!prerequisites(state)?.ok) break;
    const stepId = state.currentStep?.id;
    const projectResult = engine.reconcileProject(useStore.getState().project);
    const result = projectResult.advanced ? projectResult : projectOnly ? null : reconcileScaleSnapGoal();
    if (!result?.advanced) break;

    const meta = getReviewMeta(state.lessonId);
    if (stepId && meta && !meta.autoReconciled && meta.pendingStepIds.includes(stepId)) {
      setReviewMeta(state.lessonId, { ...meta, autoReconciled: true });
    }
    finalResult = result;
    announcement = projectResult.advanced ? undefined :
      'スケールスナップは現在の設定ですでにオンのため、この手順は完了しました。';
    if (result.completedLesson) break;
  }

  if (!finalResult) return false;
  applyFeedback(finalResult, announcement);
  return true;
}

/**
 * Store mutation listeners run before the action's post-commit AppEvent.
 * Reconcile in a microtask so that event is consumed by the step that was
 * active when the action occurred, never by the following step.
 */
function queueProjectReconciliation(): void {
  const epoch = reconciliationEpoch;
  if (queuedReconciliationEpoch === epoch) return;
  queuedReconciliationEpoch = epoch;
  queueMicrotask(() => {
    if (queuedReconciliationEpoch === epoch) queuedReconciliationEpoch = null;
    if (epoch !== reconciliationEpoch || !engine) return;
    if (!reconcileStateBackedGoals() && snapshot.prerequisiteCheck?.ok !== prerequisites(engine.getState())?.ok) {
      syncEngineState(true);
    }
  });
}

/** Forward an app event into the active engine (exported for tests). */
export function handleAppEvent(event: AppEvent, project: Project): FeedbackResult {
  if (!engine || !activeStep()) return { advanced: false, completedLesson: false };
  const before = engine.getState();
  const result = engine.handleEvent(event, project);
  const reconciled =
    result.advanced && !result.completedLesson ? reconcileStateBackedGoals() : false;
  if (!reconciled) applyFeedback(result);
  // Persist event-count progress even when a step did not advance, so the
  // progress bar / counts survive a reload mid-step.
  if (!result.advanced && before.status === 'inProgress') {
    const after = engine.getState();
    if (after.eventCount !== before.eventCount) saveProgress();
    if (after.lastMismatch !== before.lastMismatch) {
      mismatchCount = after.lastMismatch ? mismatchCount + 1 : 0;
    }
    syncEngineState(true);
  }
  return result;
}

// ─── Lesson lifecycle ─────────────────────────────────────────────────────────

export type StartLessonOptions = Readonly<{
  /** Ignore saved progress and start again at step 1. */
  restart?: boolean;
}>;

/** Start (or resume) a lesson by id. Restores saved progress unless restarted. */
export function startLesson(lessonId: string, options: StartLessonOptions = {}): void {
  const lesson = getLessonById(lessonId);
  if (!lesson) return;

  const previousSaved = loadProgress(lessonId);
  const resume = !options.restart && previousSaved?.status === 'inProgress' ? previousSaved : undefined;
  if (!resume) {
    // A fresh pass replaces saved outcomes, including when reopening a completed lesson.
    const pending = new Set(getReviewMeta(lessonId)?.pendingStepIds);
    for (const [stepId, { outcome }] of Object.entries(previousSaved?.stepOutcomes ?? {})) {
      if (outcome === 'assisted' || outcome === 'skipped') pending.add(stepId);
    }
    if (pending.size) {
      if (!getReviewQueueRecords().some(record => record.lessonId === lessonId && !record.lastCorrect)) {
        recordReviewResult(false, lessonId);
      }
      setReviewMeta(lessonId, { pendingStepIds: [...pending], autoReconciled: false });
    }
  }

  engine = new TutorialEngine();
  // Before saved progress v2, reaching the final tempo check only required
  // a BPM in range. Honor that contract when migrating a pending old check.
  const project = useStore.getState().project;
  const sameProject = !resume?.projectId || resume.projectId === project.id;
  if (sameProject && resume?.stepId === 'basic-4-s5' && (resume.schemaVersion ?? 1) < 2) {
    engine.loadLesson({ ...lesson, steps: lesson.steps.map(step => step.id !== resume.stepId ? step : {
      ...step, goal: { kind: 'project', predicate: { type: 'bpmInRange', min: 60, max: 180 } },
    }) }, resume);
    engine.reconcileProject(project);
    if (engine.getState().status !== 'completed') engine.loadLesson(lesson, resume);
  } else engine.loadLesson(lesson, resume);
  boundProjectId = resume?.projectId ?? project.id;
  activeLessonId = lessonId;
  reconciliationEpoch += 1;

  // (Re)subscribe to app events and adopted Project changes.
  if (unsubscribeEvents) unsubscribeEvents();
  if (unsubscribeProject) unsubscribeProject();
  unsubscribePreferences?.();
  unsubscribePreferences = subscribeUiPreferences(refreshAssessment);
  unsubscribeEvents = subscribeAppEvents((event) => {
    handleAppEvent(event, useStore.getState().project);
  });
  unsubscribeProject = useStore.subscribe((next, previous) => {
    if (next.project === previous.project) return;
    if (next.project.id !== previous.project.id) {
      reconciliationEpoch += 1;
      if (switchingPractice === engine) return;
      syncEngineState(false, true);
    } else if (!snapshot.projectMismatch) {
      // Adding the first chord can itself exceed an entry limit of zero.
      // Let the synchronous post-commit event reach the previously valid step.
      const goal = activeStep()?.goal;
      if (goal?.kind !== 'event' || goal.eventType !== 'chord.added' ||
          next.project.chordTrack === previous.project.chordTrack) {
        syncEngineState(true);
      }
    }
    if (!snapshot.projectMismatch) queueProjectReconciliation();
  });

  syncEngineState(false, true);
  saveProgress();
  reconcileStateBackedGoals();
}

function getProjectMismatch(): BridgeSnapshot['projectMismatch'] {
  const currentProjectId = useStore.getState().project.id;
  if (engine?.getState().status !== 'inProgress' || !activeLessonId) return null;
  if (boundProjectId === null || currentProjectId === boundProjectId) return null;
  return { lessonId: activeLessonId, savedProjectId: boundProjectId, currentProjectId };
}

export function continueOnCurrentProject(): void {
  if (!engine || !snapshot.projectMismatch) return;
  boundProjectId = useStore.getState().project.id;
  syncEngineState(false, true);
  saveProgress();
  reconcileStateBackedGoals();
}

/** Stop the active lesson and return to the browser (中断). Progress is kept. */
export function stopLesson(): void {
  if (engine) saveProgress();
  if (unsubscribeEvents) {
    unsubscribeEvents();
    unsubscribeEvents = null;
  }
  if (unsubscribeProject) {
    unsubscribeProject();
    unsubscribeProject = null;
  }
  reconciliationEpoch += 1;
  queuedReconciliationEpoch = null;
  unsubscribePreferences?.();
  unsubscribePreferences = null;
  resetActivity();
  switchingPractice = null;
  engine = null;
  activeLessonId = null;
  boundProjectId = null;
  setSnapshot({ ...initialSnapshot, toasts: snapshot.toasts });
}

/** The lesson id currently running, or null. */
export function getActiveLessonId(): string | null {
  return activeLessonId;
}

/** Show the next hint for the current step, surfacing it in the snapshot. */
export function requestHint(): void {
  if (!engine || !activeStep()) return;
  setSnapshot({ hint: engine.requestHint() });
  syncEngineState(true);
}

/** Answer the current exercise step. Returns the grade for inline UI feedback. */
export function answerExercise(answer: ExerciseAnswer): GradeResult & FeedbackResult {
  if (!engine || !activeStep()) {
    return {
      correct: false,
      feedback: snapshot.projectMismatch ? '続ける曲を選んでください。' : 'レッスンが読み込まれていません。',
      advanced: false,
      completedLesson: false,
    };
  }
  const before = engine.getState();
  const result = engine.answerExercise(answer);
  if (!result.advanced && before.exerciseAttempts !== engine.getState().exerciseAttempts) {
    saveProgress();
    syncEngineState(true);
  }
  const reconciled =
    result.advanced && !result.completedLesson ? reconcileStateBackedGoals() : false;
  if (!reconciled) applyFeedback(result);
  return result;
}

/** Reset bridge state — used by tests to isolate cases. */
export function __resetBridgeForTest(): void {
  if (unsubscribeEvents) unsubscribeEvents();
  if (unsubscribeProject) unsubscribeProject();
  unsubscribeEvents = null;
  unsubscribeProject = null;
  reconciliationEpoch += 1;
  queuedReconciliationEpoch = null;
  unsubscribePreferences?.();
  unsubscribePreferences = null;
  resetActivity();
  switchingPractice = null;
  engine = null;
  activeLessonId = null;
  boundProjectId = null;
  for (const entry of toastTimers.values()) {
    if (entry.timer !== null) clearTimeout(entry.timer);
  }
  toastTimers.clear();
  snapshot = initialSnapshot;
}

export function stopStepDemoPreview(): void {
  cancelPreview?.();
  cancelPreview = null;
  if (snapshot.demoPreviewing) setSnapshot({ demoPreviewing: false });
}

export function previewStepDemo(): void {
  const demo = activeStep()?.demo;
  if (!demo) return;
  stopStepDemoPreview();
  const { project, transport } = useStore.getState();
  if (transport.phase !== 'stopped') {
    pushToast('再生中は試聴できません。再生を止めてからお試しください。');
    return;
  }
  const epoch = reconciliationEpoch;
  const cancel = startDemoPreview(project, demo, () => {
    if (epoch !== reconciliationEpoch || cancelPreview !== cancel) return;
    cancelPreview = null;
    setSnapshot({ demoPreviewing: false });
  });
  if (cancel === 'audioUnavailable') {
    pushToast('この環境では音声を再生できないため、ドラムのお手本を試聴できません。');
    return;
  }
  if (!cancel) {
    pushToast('今は試聴できません。録音や保存が終わってからお試しください。');
    return;
  }
  cancelPreview = cancel;
  setSnapshot({ demoPreviewed: true, demoPreviewing: true });
  syncEngineState(true);
}

function commitLessonEdit(edit: (project: Project) => Project | null): boolean {
  const store = useStore.getState();
  if (store.isProjectTransactionOpen()) return false;
  const next = edit(store.project);
  return !!next && next !== store.project && store.applyProjectChange(() => next);
}

export function applyStepDemo(): boolean {
  const step = activeStep();
  const demo = step?.demo;
  if (!engine || !demo || step.goal.kind !== 'project') return false;
  if (!commitLessonEdit(project => withStepDemo(project, demo))) {
    pushToast('お手本を適用できませんでした。曲は変更していません。', 'error');
    return false;
  }
  // Discard the normal post-commit reconciliation, including scale-snap events.
  reconciliationEpoch++;
  const result = engine.markAssisted(step.id);
  if (result.advanced) queueReviewStep(engine.getState().lessonId, step.id);
  if (!reconcileStateBackedGoals(true)) applyFeedback(result);
  return result.advanced;
}

const REVIEW_KEY = 'cts.tutorial.reviewQueue';

const REVIEW_META_KEY = 'cts.tutorial.reviewMeta';

type ReviewRetryMeta = { pendingStepIds: string[]; autoReconciled: boolean };
type ReviewMetaMap = Record<string, ReviewRetryMeta>;

function loadReviewMetaMap(): ReviewMetaMap {
  try {
    const parsed: unknown = JSON.parse(getStorage()?.getItem(REVIEW_META_KEY) ?? '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter(([, meta]) =>
      typeof meta?.autoReconciled === 'boolean' && Array.isArray(meta.pendingStepIds) &&
      meta.pendingStepIds.every((id: unknown) => typeof id === 'string'),
    ));
  } catch {
    return {};
  }
}

function saveReviewMetaMap(map: ReviewMetaMap): void {
  if (areRendererStorageWritesFenced()) return;
  try {
    getStorage()?.setItem(REVIEW_META_KEY, JSON.stringify(map));
  } catch {
    pushToast('復習する手順を保存できませんでした。', 'error');
  }
}

function getReviewMeta(lessonId: string): ReviewRetryMeta | undefined {
  return loadReviewMetaMap()[lessonId];
}

function setReviewMeta(lessonId: string, meta: ReviewRetryMeta): void {
  saveReviewMetaMap({ ...loadReviewMetaMap(), [lessonId]: meta });
}

function deleteReviewMeta(lessonId: string): void {
  const map = loadReviewMetaMap();
  delete map[lessonId];
  saveReviewMetaMap(map);
}

function queueReviewStep(lessonId: string, stepId: string): void {
  const meta = getReviewMeta(lessonId);
  const pending = new Set(meta?.pendingStepIds);
  pending.add(stepId);
  setReviewMeta(lessonId, { pendingStepIds: [...pending], autoReconciled: meta?.autoReconciled ?? false });
  recordReviewResult(false, lessonId);
}

export function getReviewQueueRecords(): ReviewRecord[] {
  try {
    const records: unknown = JSON.parse(getStorage()?.getItem(REVIEW_KEY) ?? '[]');
    return Array.isArray(records) ? records.filter(r =>
      typeof r?.lessonId === 'string' && typeof r.nextReviewAt === 'string' &&
      typeof r.lastCorrect === 'boolean' && Number.isInteger(r.intervalLevel),
    ) : [];
  } catch {
    return [];
  }
}

export type ReviewQueueItem = {
  lessonId: string;
  lessonTitle: string;
  skippedCount: number;
  assistedCount: number;
  nextReviewAt: string | null;
  isDue: boolean;
};

function reviewCounts(progress: SavedProgress | null) {
  const steps = Object.values(progress?.stepOutcomes ?? {});
  return {
    skippedCount: steps.filter(step => step.outcome === 'skipped').length,
    assistedCount: steps.filter(step => step.outcome === 'assisted').length,
  };
}

export function getReviewItems(now = new Date()): ReviewQueueItem[] {
  const records = new Map(getReviewQueueRecords().map(record => [record.lessonId, record]));
  const items: ReviewQueueItem[] = [];
  for (const { id, title } of ALL_LESSONS) {
    const record = records.get(id);
    const counts = reviewCounts(loadProgress(id));
    const nextReviewAt = record?.nextReviewAt ?? null;
    const isDue = nextReviewAt !== null && Date.parse(nextReviewAt) <= now.getTime();
    if (counts.skippedCount || counts.assistedCount || record?.lastCorrect === false || isDue) {
      items.push({ lessonId: id, lessonTitle: title, ...counts, nextReviewAt, isDue });
    }
  }
  return items;
}

function recordReviewResult(correct: boolean, lessonId = activeLessonId): void {
  if (!lessonId || areRendererStorageWritesFenced()) return;
  const records = getReviewQueueRecords();
  if (correct && !records.some(record => record.lessonId === lessonId)) return;
  const queue = new ReviewQueue();
  queue.fromSnapshot(records);
  queue.recordResult(lessonId, correct);
  try {
    getStorage()?.setItem(REVIEW_KEY, JSON.stringify(queue.toSnapshot()));
  } catch {
    pushToast('復習リストを保存できませんでした。', 'error');
  }
}

export function skipCurrentStep(): void {
  const step = activeStep();
  if (!engine || !step || !activeLessonId) return;
  const result = engine.skipStep();
  if (!result.advanced) return;
  queueReviewStep(activeLessonId, step.id);
  reconciliationEpoch++;
  if (!reconcileStateBackedGoals(true)) applyFeedback(result);
}

export function fixPrerequisitesInCurrentProject(): boolean {
  const check = snapshot.prerequisiteCheck;
  if (!check || check.ok || !check.canAutoFixInCurrentProject ||
      snapshot.projectMismatch || switchingPractice) return false;
  if (!commitLessonEdit(project => repairLessonProject(project, check.issues))) return false;
  if (!reconcileStateBackedGoals()) syncEngineState();
  return true;
}

export async function switchToPracticeProject(): Promise<boolean> {
  if (!engine || snapshot.projectMismatch || snapshot.prerequisiteCheck?.ok !== false) return false;
  if (switchingPractice || useStore.getState().projectOperationBusy) return false;
  const lessonEngine = engine;
  const previous = useStore.getState().project.id;
  const epoch = reconciliationEpoch;
  switchingPractice = lessonEngine;
  let created = false;
  try {
    created = await useStore.getState().createNewProject('練習用プロジェクト');
  } catch {
    // Keep the original lesson binding even if activation failed after saving.
  } finally {
    if (switchingPractice === lessonEngine) switchingPractice = null;
  }
  if (engine !== lessonEngine) return false;
  const current = useStore.getState().project.id;
  if (!created || current === previous || reconciliationEpoch !== epoch + 1) {
    if (current !== previous) setSnapshot({ projectMismatch: getProjectMismatch() });
    return false;
  }
  boundProjectId = current;
  syncEngineState(false, true);
  saveProgress();
  reconcileStateBackedGoals();
  return true;
}
