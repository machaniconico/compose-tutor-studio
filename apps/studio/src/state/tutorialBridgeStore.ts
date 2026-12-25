import type { EngineState, PrerequisiteCheckResult, StuckAssessment } from '@cts/tutorial-engine';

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

export const initialBridgeSnapshot: BridgeSnapshot = {
  projectMismatch: null, engineState: null, toasts: [], hint: null,
  stuckAssessment: null, prerequisiteCheck: null, demoPreviewed: false, demoPreviewing: false,
};
let snapshot = initialBridgeSnapshot;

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

export function setBridgeSnapshot(patch: Partial<BridgeSnapshot>): void {
  snapshot = { ...snapshot, ...patch };
  emit();
}

// ─── Toasts ───────────────────────────────────────────────────────────────────

/** Push a toast; it auto-dismisses after TOAST_TTL_MS. */
export function pushToast(message: string, kind: ToastKind = 'info'): void {
  toastCounter += 1;
  const id = `toast-${toastCounter}`;
  const toast: Toast = { id, kind, message };
  setBridgeSnapshot({ toasts: [...snapshot.toasts, toast] });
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
  setBridgeSnapshot({ toasts: snapshot.toasts.filter((t) => t.id !== id) });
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

export function clearToastsForTest(): void {
  for (const entry of toastTimers.values()) {
    if (entry.timer !== null) clearTimeout(entry.timer);
  }
  toastTimers.clear();
  snapshot = { ...snapshot, toasts: [] };
}

export function resetBridgeSnapshot(): void {
  clearToastsForTest();
  snapshot = initialBridgeSnapshot;
}
