/**
 * @cts/tutorial-engine — public API barrel
 *
 * DSL types, checker functions, and built-in course data.
 * The class-based engine (TutorialEngine) plus review queue are also exported.
 */

// ─── DSL types (event-driven checker system) ─────────────────────────────────
export type {
  CheckCondition,
  EditEvent,
  Lesson,
  LessonLevel,
  LessonStep,
} from './dsl.js';

// ─── Checker (pure functions) ─────────────────────────────────────────────────
export type { LessonRuntimeState } from './checker.js';
export { applyEvent, checkCondition, evaluateLesson } from './checker.js';

// ─── Built-in courses ─────────────────────────────────────────────────────────
export { course0 } from './courses.js';

// ─── Class-based engine ───────────────────────────────────────────────────────
export { assessStuck, type StuckActivityLog, type StuckAssessment, type StuckConfig, type StuckReason } from './stuck.js';
export {
  checkLessonRequires,
  checkRequires,
  requiredBarsForBeats,
  type PrerequisiteCheckResult,
  type PrerequisiteIssue,
  type StepRequirement,
} from './requires.js';
export { normalizeSavedProgress } from './progress.js';
export { TutorialEngine } from './engine.js';
export type {
  AccompanimentCreatedPayload,
  AppEvent,
  AppEventPayloadMap,
  AppEventType,
  BpmChangedPayload,
  ChordAddedPayload,
  ChordChangedPayload,
  ClipCreatedPayload,
  ClipSplitPayload,
  ClockFn,
  Course,
  DrumStepToggledPayload,
  EngineState,
  GoalContext,
  LastMismatch,
  TrackRef,
  EventMatch,
  Exercise,
  ExerciseAnswer,
  ExportPayload,
  FeedbackResult,
  GradeResult,
  LessonStatus,
  MultipleChoiceAnswer,
  MultipleChoiceExercise,
  NoteAddedPayload,
  NoteMovedPayload,
  NotesQuantizedPayload,
  OrderChoicesAnswer,
  OrderChoicesExercise,
  ProjectCreatedPayload,
  ProjectPredicate,
  ReviewRecord,
  SavedProgress,
  ScaleSnapPayload,
  SectionAddedPayload,
  SongLengthChangedPayload,
  StepDemo,
  StepGoal,
  StepOutcomeKind,
  TheoryLevel,
  TrackAddedPayload,
  TrackVolumeChangedPayload,
  TransportPlayedPayload,
  TutorialLesson,
  TutorialLessonLevel,
  TutorialLessonStep,
} from './types.js';

// ─── Goal evaluator ──────────────────────────────────────────────────────────
export {
  checkGoalOnEvent,
  evaluateEventGoal,
  evaluateProjectPredicate,
  resolvePredicateTracks,
} from './goals.js';

// ─── Predicate feedback generator ────────────────────────────────────────────
export {
  explainPredicate,
  explainGoal,
  resolveStepExplanation,
  resolveStepInstruction,
  type StepStatus,
  type PredicateFeedback,
  type PredicateGrade,
} from './feedback.js';

// ─── Exercise grader ─────────────────────────────────────────────────────────
export { gradeExercise } from './exercises.js';

// ─── Spaced repetition review queue ──────────────────────────────────────────
export { ReviewQueue } from './review.js';

// ─── Content (ALL_COURSES, ALL_LESSONS, getLessonById) ───────────────────────
export {
  ALL_COURSES,
  ALL_LESSONS,
  BASIC_COURSE,
  BASIC_LESSONS,
  COMPOSE_COURSE,
  COMPOSE_LESSONS,
  DAW_COURSE,
  DAW_LESSONS,
  getLessonById,
} from './content/index.js';
