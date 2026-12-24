import type { SavedProgress, TutorialLesson } from './types.js';

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function clamp(value: number, max: number): number {
  return Math.max(0, Math.min(Math.floor(value), max));
}

/** Accept v1 indices and prefer stable step IDs when a lesson has been reordered. */
export function normalizeSavedProgress(value: unknown, lesson?: TutorialLesson): SavedProgress | null {
  try {
    if (!record(value) || !Object.hasOwn(value, 'lessonId')) return null;
    const { lessonId, currentStep, stepId, projectId, schemaVersion, updatedAt } = value;
    if (typeof lessonId !== 'string' || (lesson && lessonId !== lesson.id)) return null;

    const steps = lesson?.steps;
    const byId = steps?.findIndex((step) => step.id === stepId) ?? -1;
    const index = byId >= 0 ? byId : clamp(
      finite(currentStep) ? currentStep : 0,
      steps ? steps.length - 1 : Number.MAX_SAFE_INTEGER,
    );
    const progress: SavedProgress = {
      lessonId,
      currentStep: index,
      status: value.status === 'completed' ? 'completed' : 'inProgress',
      updatedAt: typeof updatedAt === 'string' ? updatedAt : '',
    };
    if (typeof projectId === 'string') progress.projectId = projectId;
    if (finite(schemaVersion)) progress.schemaVersion = schemaVersion;
    const id = steps ? steps[index]?.id : stepId;
    if (typeof id === 'string') progress.stepId = id;

    const events = record(value.eventCounts) ? value.eventCounts : {};
    const attempts = record(value.attempts) ? value.attempts : {};
    const outcomes = record(value.stepOutcomes) ? value.stepOutcomes : {};
    progress.eventCounts = {};
    progress.attempts = {};
    progress.stepOutcomes = {};
    const entries = steps ?? Object.keys(outcomes).map(id => ({ id, goal: undefined }));
    for (const step of entries) {
      const key = step.id;
      if (Object.hasOwn(Object.prototype, key) || key === 'prototype') continue;
      if (step.goal) {
        const count = events[key];
        const tries = attempts[key];
        if (Object.hasOwn(events, key) && finite(count)) {
          progress.eventCounts[key] = clamp(count, step.goal.kind === 'event' ? step.goal.count ?? 1 : 0);
        }
        if (Object.hasOwn(attempts, key) && finite(tries)) progress.attempts[key] = clamp(tries, 9999);
      }
      const outcome = outcomes[key];
      if (Object.hasOwn(outcomes, key) && record(outcome) && finite(outcome.attempts)) {
        const kind = outcome.outcome;
        const attempts = clamp(outcome.attempts, 9999);
        progress.stepOutcomes[key] = kind === 'completed' || kind === 'assisted' || kind === 'skipped'
          ? { attempts, outcome: kind }
          : { attempts };
      }
    }
    return progress;
  } catch {
    return null;
  }
}
