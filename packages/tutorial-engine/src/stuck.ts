export type StuckReason = 'mismatch' | 'idle' | 'wrongAnswer' | null;

export interface StuckConfig {
  idleThresholdMs?: number;
  mismatchThreshold?: number;
  wrongAnswerThreshold?: number;
  mode?: 'standard' | 'beginner';
}

export interface StuckActivityLog {
  stepStartedAtMs: number;
  lastActionAtMs: number;
  mismatchCount: number;
  wrongAnswerCount: number;
  hintsExhausted?: boolean;
  hasDemo?: boolean;
  demoPreviewed?: boolean;
}

export interface StuckAssessment {
  stuck: boolean;
  reason: StuckReason;
  suggestedLevel: 1 | 2 | 3 | 4;
}

export function assessStuck(
  log: StuckActivityLog,
  nowMs: number,
  config: StuckConfig = {},
): StuckAssessment {
  const elapsed = nowMs - Math.max(log.stepStartedAtMs, log.lastActionAtMs);
  const idleThreshold = config.idleThresholdMs ?? (config.mode === 'beginner' ? 30_000 : 45_000);

  // Specific mistakes take priority over a subsequent pause.
  let reason: StuckReason = null;
  if (log.wrongAnswerCount >= (config.wrongAnswerThreshold ?? 2)) reason = 'wrongAnswer';
  else if (log.mismatchCount >= (config.mismatchThreshold ?? 3)) reason = 'mismatch';
  else if (Number.isFinite(elapsed) && elapsed >= 0 && elapsed >= idleThreshold) reason = 'idle';

  let suggestedLevel: StuckAssessment['suggestedLevel'] = 1;
  if (log.hintsExhausted) {
    suggestedLevel = log.hasDemo ? (log.demoPreviewed ? 3 : 2) : 4;
  }
  return { stuck: reason !== null, reason, suggestedLevel };
}
