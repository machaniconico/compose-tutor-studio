// TutorialEngine — main engine class

import type { Project } from '@cts/project-model';
import { normalizeSavedProgress } from './progress.js';
import { gradeExercise } from './exercises.js';
import { checkGoalOnEvent, evaluateProjectPredicate, hasEventType } from './goals.js';
import type {
  AppEvent,
  EngineState,
  Exercise,
  ExerciseAnswer,
  FeedbackResult,
  GradeResult,
  LastMismatch,
  SavedProgress,
  StepOutcomeKind,
  TutorialLesson,
  TutorialLessonStep,
} from './types.js';

export class TutorialEngine {
  private lesson: TutorialLesson | null = null;
  private stepIndex = 0;
  private status: EngineState['status'] = 'idle';
  /** Per-step event counts, keyed by stepId */
  private eventCounts: Map<string, number> = new Map();
  private hintIndex = -1;

  private attempts = new Map<string, number>();
  private outcomes = new Map<string, { attempts: number; outcome?: StepOutcomeKind }>();
  private lastMismatch: LastMismatch | null = null;

  loadLesson(lesson: TutorialLesson, savedProgress?: unknown): void {
    const saved = normalizeSavedProgress(savedProgress, lesson);
    this.lesson = lesson;
    this.stepIndex = saved?.currentStep ?? 0;
    this.status = saved?.status ?? 'inProgress';
    this.eventCounts = new Map(Object.entries(saved?.eventCounts ?? {}));
    this.attempts = new Map(Object.entries(saved?.attempts ?? {}));
    this.outcomes = new Map(Object.entries(saved?.stepOutcomes ?? {}));
    this.hintIndex = -1;
    this.lastMismatch = null;
  }

  resetLesson(): void {
    if (this.lesson) this.loadLesson(this.lesson);
  }

  getState(): EngineState {
    const step = this.lesson?.steps[this.stepIndex] ?? null;
    const totalHints = step?.hints.length ?? 0;
    return {
      hintIndex: this.hintIndex,
      totalHints,
      hintsExhausted: this.hintIndex + 1 >= totalHints,
      lessonId: this.lesson?.id ?? '',
      stepIndex: this.stepIndex,
      status: this.status,
      currentStep: step,
      eventCount: step ? this.eventCounts.get(step.id) ?? 0 : 0,
      exerciseAttempts: step ? this.attempts.get(step.id) ?? 0 : 0,
      lastMismatch: this.lastMismatch,
    };
  }

  // ─── Handle Event ──────────────────────────────────────────────────────────

  handleEvent(event: AppEvent, project: Project): FeedbackResult {
    if (!this.lesson || this.status !== 'inProgress') {
      return { advanced: false, completedLesson: false };
    }

    const step = this.lesson.steps[this.stepIndex];
    if (!step) {
      return { advanced: false, completedLesson: false };
    }

    const currentCount = this.eventCounts.get(step.id) ?? 0;
    const { satisfied, newEventCount } = checkGoalOnEvent(
      step.goal,
      event,
      project,
      currentCount,
    );

    if (step.goal.kind === 'event' && hasEventType(event, step.goal.eventType)) {
      this.lastMismatch = newEventCount === currentCount ? { stepId: step.id, source: 'event' } : null;
      this.eventCounts.set(step.id, newEventCount);
    }

    if (!satisfied) {
      return { advanced: false, completedLesson: false };
    }

    return this.advanceStep();
  }

  /** Re-evaluate the current state-backed goal without inventing an AppEvent. */
  reconcileProject(project: Project): FeedbackResult {
    if (!this.lesson || this.status !== 'inProgress') {
      return { advanced: false, completedLesson: false };
    }
    const step = this.lesson.steps[this.stepIndex];
    if (
      !step ||
      step.goal.kind !== 'project' ||
      !evaluateProjectPredicate(step.goal.predicate, project)
    ) {
      return { advanced: false, completedLesson: false };
    }
    return this.advanceStep();
  }

  // ─── Answer Exercise ───────────────────────────────────────────────────────

  answerExercise(answer: ExerciseAnswer): GradeResult & FeedbackResult {
    const noOp: GradeResult & FeedbackResult = {
      correct: false,
      feedback: 'レッスンが読み込まれていないか、演習ステップではありません。',
      advanced: false,
      completedLesson: false,
    };

    if (!this.lesson || this.status !== 'inProgress') return noOp;

    const step = this.lesson.steps[this.stepIndex];
    if (!step) return noOp;
    if (step.goal.kind !== 'exercise') {
      return {
        correct: false,
        feedback: 'このステップは演習ではありません。',
        advanced: false,
        completedLesson: false,
      };
    }
    const exercise = step.exercise;
    if (!exercise) {
      return {
        correct: false,
        feedback: '演習データが見つかりません。',
        advanced: false,
        completedLesson: false,
      };
    }

    const grade = gradeExercise(exercise, answer);
    this.attempts.set(step.id, Math.min(9999, (this.attempts.get(step.id) ?? 0) + 1));
    if (!grade.correct) {
      this.lastMismatch = { stepId: step.id, source: 'exercise' };
      return { ...grade, advanced: false, completedLesson: false };
    }

    const progression = this.advanceStep();
    return { ...grade, ...progression };
  }

  // ─── Hints ─────────────────────────────────────────────────────────────────

  requestHint(): string | null {
    if (!this.lesson || this.status !== 'inProgress') return null;
    const step = this.lesson.steps[this.stepIndex];
    if (!step || step.hints.length === 0) return null;

    this.hintIndex = Math.min(this.hintIndex + 1, step.hints.length - 1);
    return step.hints[this.hintIndex] ?? null;
  }

  markAssisted(stepId?: string): FeedbackResult {
    return this.advanceStep('assisted', stepId);
  }

  skipStep(): FeedbackResult {
    return this.advanceStep('skipped');
  }

  // ─── Progress Serialization ────────────────────────────────────────────────

  toProgress(): SavedProgress | null {
    if (!this.lesson) return null;
    return {
      schemaVersion: 2,
      stepId: this.lesson.steps[this.stepIndex]?.id,
      attempts: Object.fromEntries(this.attempts),
      stepOutcomes: Object.fromEntries(this.outcomes),
      lessonId: this.lesson.id,
      status: this.status,
      currentStep: this.stepIndex,
      updatedAt: new Date().toISOString(),
      eventCounts: Object.fromEntries(this.eventCounts),
    };
  }

  fromProgress(lesson: TutorialLesson, progress: SavedProgress): void {
    this.loadLesson(lesson, progress);
  }

  // ─── Private ──────────────────────────────────────────────────────────────

  private advanceStep(outcome: StepOutcomeKind = 'completed', stepId?: string): FeedbackResult {
    const step = this.lesson?.steps[this.stepIndex];
    if (!this.lesson || this.status !== 'inProgress' || !step ||
        (stepId !== undefined && stepId !== step.id)) {
      return { advanced: false, completedLesson: false };
    }
    this.lastMismatch = null;
    this.outcomes.set(step.id, { attempts: this.attempts.get(step.id) ?? 0, outcome });
    const isLastStep = this.stepIndex >= this.lesson.steps.length - 1;

    if (isLastStep) {
      this.status = 'completed';
      return {
        advanced: true,
        completedLesson: true,
        message: `「${this.lesson.title}」のレッスンが完了しました！よくできました！`,
      };
    }

    this.hintIndex = -1;
    this.stepIndex += 1;
    const nextStep = this.lesson.steps[this.stepIndex];
    return {
      advanced: true,
      completedLesson: false,
      message: nextStep ? `次のステップ：「${nextStep.title}」` : undefined,
    };
  }

  /** Expose current step's exercise for the UI (read-only) */
  getCurrentExercise(): Exercise | null {
    if (!this.lesson) return null;
    const step = this.lesson.steps[this.stepIndex];
    return step?.exercise ?? null;
  }
}
