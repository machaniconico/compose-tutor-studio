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
//
// Pure-ish: the only side effects are localStorage and the in-memory engine. No
// React imports here so the bridge stays unit-testable.

import type { Project } from '@cts/project-model';
import {
  TutorialEngine,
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
  projectMismatch: { lessonId: string; savedProjectId: string; currentProjectId: string } | null;
  /** Engine state of the active lesson, or null when no lesson is running. */
  engineState: EngineState | null;
  /** Active toasts (newest last). */
  toasts: Toast[];
  /** The hint last requested for the current step, or null. */
  hint: string | null;
};

let snapshot: BridgeSnapshot = { projectMismatch: null, engineState: null, toasts: [], hint: null };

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

/** Refresh the snapshot's engineState from the live engine. */
function syncEngineState(): void {
  setSnapshot({ engineState: engine ? engine.getState() : null });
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
  if (result.completedLesson) {
    setSnapshot({ hint: null });
    if (message) pushToast(`🎉 ${message}`, 'success');
    saveProgress();
    syncEngineState();
    return;
  }
  if (result.advanced) {
    setSnapshot({ hint: null });
    if (message) pushToast(message, 'info');
    saveProgress();
    syncEngineState();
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
function reconcileStateBackedGoals(): boolean {
  if (!engine || snapshot.projectMismatch) return false;
  let finalResult: FeedbackResult | null = null;
  let announcement: string | null | undefined;

  while (engine.getState().status === 'inProgress') {
    const projectResult = engine.reconcileProject(useStore.getState().project);
    if (projectResult.advanced) {
      finalResult = projectResult;
      announcement = undefined;
      if (projectResult.completedLesson) break;
      continue;
    }

    const scaleSnapResult = reconcileScaleSnapGoal();
    if (!scaleSnapResult) break;
    finalResult = scaleSnapResult;
    announcement =
      'スケールスナップは現在の設定ですでにオンのため、この手順は完了しました。';
    if (scaleSnapResult.completedLesson) break;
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
    reconcileStateBackedGoals();
  });
}

/** Forward an app event into the active engine (exported for tests). */
export function handleAppEvent(event: AppEvent, project: Project): FeedbackResult {
  if (!engine || snapshot.projectMismatch) return { advanced: false, completedLesson: false };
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
    if (after.eventCount !== before.eventCount || after.lastMismatch !== before.lastMismatch) {
      setSnapshot({ engineState: after });
    }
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

  engine = new TutorialEngine();
  const saved = options.restart ? null : loadProgress(lessonId);
  const resume = saved?.status === 'inProgress' ? saved : undefined;
  engine.loadLesson(lesson, resume);
  boundProjectId = resume?.projectId ?? useStore.getState().project.id;
  activeLessonId = lessonId;
  reconciliationEpoch += 1;

  // (Re)subscribe to app events and adopted Project changes.
  if (unsubscribeEvents) unsubscribeEvents();
  if (unsubscribeProject) unsubscribeProject();
  unsubscribeEvents = subscribeAppEvents((event) => {
    handleAppEvent(event, useStore.getState().project);
  });
  unsubscribeProject = useStore.subscribe((next, previous) => {
    if (next.project === previous.project) return;
    if (next.project.id !== previous.project.id) {
      reconciliationEpoch += 1;
      setSnapshot({ projectMismatch: getProjectMismatch(), hint: null });
    }
    if (!snapshot.projectMismatch) queueProjectReconciliation();
  });

  setSnapshot({ engineState: engine.getState(), hint: null, projectMismatch: getProjectMismatch() });
  saveProgress();
  reconcileStateBackedGoals();
}

function getProjectMismatch(): BridgeSnapshot['projectMismatch'] {
  const currentProjectId = useStore.getState().project.id;
  if (!activeLessonId || boundProjectId === null || currentProjectId === boundProjectId) return null;
  return { lessonId: activeLessonId, savedProjectId: boundProjectId, currentProjectId };
}

export function continueOnCurrentProject(): void {
  if (!engine || !snapshot.projectMismatch) return;
  boundProjectId = useStore.getState().project.id;
  setSnapshot({ projectMismatch: null });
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
  engine = null;
  activeLessonId = null;
  boundProjectId = null;
  setSnapshot({ projectMismatch: null, engineState: null, hint: null });
}

/** The lesson id currently running, or null. */
export function getActiveLessonId(): string | null {
  return activeLessonId;
}

/** Cycle to the next hint for the current step, surfacing it in the snapshot. */
export function requestHint(): void {
  if (!engine || snapshot.projectMismatch) return;
  const hint = engine.requestHint();
  setSnapshot({ hint });
}

/** Answer the current exercise step. Returns the grade for inline UI feedback. */
export function answerExercise(answer: ExerciseAnswer): GradeResult & FeedbackResult {
  if (!engine || snapshot.projectMismatch) {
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
    syncEngineState();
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
  engine = null;
  activeLessonId = null;
  boundProjectId = null;
  for (const entry of toastTimers.values()) {
    if (entry.timer !== null) clearTimeout(entry.timer);
  }
  toastTimers.clear();
  snapshot = { projectMismatch: null, engineState: null, toasts: [], hint: null };
}
