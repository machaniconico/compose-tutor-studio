// Tutorial Engine — core DSL types
// All user-facing text (instruction, explanation, hints, feedback) is in Japanese.
//
// NOTE: "TutorialLesson", "TutorialLessonStep", "TutorialLessonLevel" are used
// here to avoid name collisions with the existing dsl.ts Lesson/LessonStep/LessonLevel
// in the package barrel (index.ts). Engine internals use these names; the public
// barrel re-exports them with the Tutorial prefix.

import type { StepRequirement } from './requires.js';
import type {
  DrumLane,
  LearningTrackRole,
  MusicalKey,
  Project,
  ScaleName,
  SectionType,
} from '@cts/project-model';

// Re-export Project so consumers don't need to import it separately
export type { Project };

// ─── Course / Lesson ──────────────────────────────────────────────────────────

export type TutorialLessonLevel = 'basic' | 'compose' | 'advanced';
export type TheoryLevel = 'beginner' | 'standard' | 'advanced';

export interface Course {
  id: string;
  title: string;
  description: string;
  lessonIds: string[];
}

export interface TutorialLesson {
  id: string;
  courseId: string;
  level: TutorialLessonLevel;
  title: string;
  description: string;
  schemaVersion: number;
  steps: TutorialLessonStep[];
}

/** One previewable edit from the song start. Chords occupy one bar per symbol. */
export type StepDemo =
  | {
      kind: 'notes';
      summary: string;
      trackRole: LearningTrackRole;
      notes: { pitch: number; startBeat: number; durationBeats: number }[];
    }
  | { kind: 'chords'; summary: string; symbols: string[] }
  | { kind: 'drumPattern'; summary: string; steps: { lane: DrumLane; stepIndex: number }[] };

export interface TutorialLessonStep {
  id: string;
  title: string;
  /** Japanese: tells the user what to do in the app */
  instruction: string;
  /** Japanese: a one-sentence action for simple display mode */
  shortInstruction?: string;
  /** Japanese: explains the musical "why" */
  explanation: string;
  /** Japanese: optional explanations tailored to each theory level */
  explanationByLevel?: Partial<Record<TheoryLevel, string>>;
  goal: StepGoal;
  hints: string[];
  exercise?: Exercise;
  requires?: StepRequirement[];
  demo?: StepDemo;
}

// ─── Project Predicates ───────────────────────────────────────────────────────

export type TrackRef = { trackName: string; trackRole?: LearningTrackRole };

export type ProjectPredicate =
  | { type: 'chordCountAtLeast'; value: number }
  | { type: 'progressionEquals'; symbols: string[] }
  | { type: 'drumLaneActive'; lane: DrumLane; minSteps: number }
  | (TrackRef & { type: 'noteCountAtLeast'; value: number })
  | (TrackRef & { type: 'pitchClassesPresent'; pitchClasses: number[]; minNotes?: number })
  | { type: 'hasSection'; sectionType: SectionType }
  | { type: 'bpmInRange'; min: number; max: number }
  | (TrackRef & { type: 'trackVolumeInRange'; min: number; max: number });

// ─── Step Goals ───────────────────────────────────────────────────────────────

export type EventMatch = Partial<{
  chordSymbol: string;
  pitch: number;
  inScale: boolean;
  key: MusicalKey;
  scale: ScaleName;
  lane: DrumLane;
  trackName: string;
  trackRole: LearningTrackRole;
  format: 'midi' | 'wav';
  effectType: string;
  /** Track kind of a `track.added` event, e.g. 'instrument' or 'drum'. */
  trackType: string;
  /** WAV export options: satisfied when payload.sampleRate equals this value. */
  sampleRate: number;
  /** WAV export options: satisfied when payload.bitDepth equals this value. */
  bitDepth: number;
  /** Numeric threshold: satisfied when payload.swing >= this value. */
  swingAtLeast: number;
}>;

export type AppEventType =
  | 'chord.added'
  | 'chord.changed'
  | 'note.added'
  | 'note.moved'
  | 'drum.stepToggled'
  | 'transport.played'
  | 'project.created'
  | 'track.volumeChanged'
  | 'export.midi'
  | 'export.wav'
  | 'scale_snap.enabled'
  | 'clip.created'
  | 'section.added'
  | 'bpm.changed'
  | 'effect.added'
  | 'drum.grooveChanged'
  | 'track.added'
  | 'clip.split'
  | 'song.lengthChanged'
  | 'notes.quantized'
  | 'accompaniment.created';

export type StepGoal =
  | { kind: 'event'; eventType: AppEventType; count?: number; match?: EventMatch }
  | { kind: 'project'; predicate: ProjectPredicate }
  | { kind: 'exercise' };

// ─── App Events ───────────────────────────────────────────────────────────────

export interface ChordAddedPayload {
  bar: number;
  chordSymbol: string;
  degree?: string;
}

export interface ChordChangedPayload {
  bar: number;
  chordSymbol: string;
  previousSymbol?: string;
}

export interface NoteAddedPayload {
  pitch: number;
  startBeat: number;
  durationBeats: number;
  trackId: string;
  trackName: string;
  inScale: boolean;
}

export interface NoteMovedPayload {
  pitch: number;
  startBeat: number;
  trackId: string;
  trackName: string;
}

export interface DrumStepToggledPayload {
  lane: DrumLane;
  stepIndex: number;
  active: boolean;
  trackId: string;
}

export interface TransportPlayedPayload {
  positionBeats: number;
}

export interface ProjectCreatedPayload {
  templateId?: string;
  key: string;
  bpm: number;
}

export interface TrackVolumeChangedPayload {
  trackId: string;
  trackName: string;
  volume: number;
}

export interface ExportPayload {
  format: 'midi' | 'wav';
  /** WAV only: the sample rate (Hz) the file was rendered at. */
  sampleRate?: number;
  /** WAV only: the bit depth the file was rendered at. */
  bitDepth?: number;
}

export interface TrackAddedPayload {
  trackId: string;
  trackName: string;
  trackType: string;
}

export interface ClipSplitPayload {
  trackId: string;
  clipId: string;
  rightClipId: string;
}

export interface SongLengthChangedPayload {
  lengthBars: number;
}

export interface NotesQuantizedPayload {
  clipId: string;
  noteCount: number;
}

export interface AccompanimentCreatedPayload {
  trackId: string;
  noteCount: number;
}

export interface ScaleSnapPayload {
  key: MusicalKey;
  scale: ScaleName;
}

export interface ClipCreatedPayload {
  type: string;
  bars: number;
  trackId: string;
}

export interface SectionAddedPayload {
  sectionType: SectionType;
  startBar: number;
  lengthBars: number;
}

export interface BpmChangedPayload {
  bpm: number;
}

export interface EffectAddedPayload {
  trackId: string;
  trackName: string;
  effectType: string;
}

export interface DrumGrooveChangedPayload {
  trackId: string;
  swing: number;
  probability: number;
  humanizeVelocity: number;
}

export type AppEventPayloadMap = {
  'chord.added': ChordAddedPayload;
  'chord.changed': ChordChangedPayload;
  'note.added': NoteAddedPayload;
  'note.moved': NoteMovedPayload;
  'drum.stepToggled': DrumStepToggledPayload;
  'transport.played': TransportPlayedPayload;
  'project.created': ProjectCreatedPayload;
  'track.volumeChanged': TrackVolumeChangedPayload;
  'export.midi': ExportPayload;
  'export.wav': ExportPayload;
  'scale_snap.enabled': ScaleSnapPayload;
  'clip.created': ClipCreatedPayload;
  'section.added': SectionAddedPayload;
  'bpm.changed': BpmChangedPayload;
  'effect.added': EffectAddedPayload;
  'drum.grooveChanged': DrumGrooveChangedPayload;
  'track.added': TrackAddedPayload;
  'clip.split': ClipSplitPayload;
  'song.lengthChanged': SongLengthChangedPayload;
  'notes.quantized': NotesQuantizedPayload;
  'accompaniment.created': AccompanimentCreatedPayload;
};

export type AppEvent = {
  [K in AppEventType]: { type: K; payload: AppEventPayloadMap[K] };
}[AppEventType];

// ─── Exercises ────────────────────────────────────────────────────────────────

export interface MultipleChoiceExercise {
  kind: 'multipleChoice';
  /** Japanese question */
  question: string;
  choices: string[];
  correctIndex: number;
  /** Japanese explanation shown after answer */
  explanation: string;
}

export interface OrderChoicesExercise {
  kind: 'orderChoices';
  /** Japanese question */
  question: string;
  choices: string[];
  /** Correct order as array of original indices */
  correctOrder: number[];
  /** Japanese explanation shown after answer */
  explanation: string;
}

export type Exercise = MultipleChoiceExercise | OrderChoicesExercise;

export interface MultipleChoiceAnswer {
  kind: 'multipleChoice';
  selectedIndex: number;
}

export interface OrderChoicesAnswer {
  kind: 'orderChoices';
  orderedIndices: number[];
}

export type ExerciseAnswer = MultipleChoiceAnswer | OrderChoicesAnswer;

export interface GradeResult {
  correct: boolean;
  /** Japanese feedback message */
  feedback: string;
}

// ─── Engine State & Results ───────────────────────────────────────────────────

export type LessonStatus = 'idle' | 'inProgress' | 'completed';

export type LastMismatch = { stepId: string; source: 'event' | 'exercise' };

export interface GoalContext {
  eventCount: number;
  lastMismatch: LastMismatch | null;
  exerciseAttempts: number;
}

export interface EngineState extends GoalContext {
  /** Zero-based index of the last hint shown, or -1 before the first request. */
  hintIndex: number;
  totalHints: number;
  hintsExhausted: boolean;
  lessonId: string;
  stepIndex: number;
  status: LessonStatus;
  currentStep: TutorialLessonStep | null;
}

export interface FeedbackResult {
  advanced: boolean;
  completedLesson: boolean;
  /** Optional Japanese celebration/explanation message */
  message?: string;
}

// ─── Progress ─────────────────────────────────────────────────────────────────

export type StepOutcomeKind = 'completed' | 'assisted' | 'skipped';

export interface SavedProgress {
  projectId?: string;
  stepId?: string;
  schemaVersion?: number;
  attempts?: Record<string, number>;
  stepOutcomes?: Record<string, { attempts: number; outcome?: StepOutcomeKind }>;
  lessonId: string;
  status: LessonStatus;
  currentStep: number;
  /** ISO 8601 string */
  updatedAt: string;
  /** Event counts per step (keyed by stepId) */
  eventCounts?: Record<string, number>;
}

// ─── Review Queue ─────────────────────────────────────────────────────────────

export interface ReviewRecord {
  lessonId: string;
  /** ISO 8601 */
  nextReviewAt: string;
  /** 0-indexed interval level (0→+1d, 1→+3d, 2→+7d) */
  intervalLevel: number;
  lastCorrect: boolean;
}

export type ClockFn = () => Date;
