// レッスンのステップから「次に触る場所」を決める純粋関数と、その DOM 検索・フォーカス移動。

import type { AppEventType, TutorialLessonStep } from '@cts/tutorial-engine';

export type LessonTargetId =
  | 'chord-lane'
  | 'transport-play'
  | 'piano-roll'
  | 'piano-roll-mode-roll'
  | 'drum-grid'
  | 'track-list'
  | 'right-tab-assistant'
  | 'mixer'
  | 'arranger'
  | 'tempo'
  | 'export-menu'
  | 'editor-tab-pianoRoll'
  | 'editor-tab-drums'
  | 'editor-tab-arranger'
  | 'song-length'
  | 'editor-tab-tempoMap';

export type StepFocusTarget = Readonly<{
  /** 優先順。画面に出ていない場所は、そこを開くタブへ順に代える。 */
  targetIds: readonly LessonTargetId[];
  stepNumber: number;
}>;

const PIANO_ROLL: readonly LessonTargetId[] = [
  'piano-roll',
  'piano-roll-mode-roll',
  'editor-tab-pianoRoll',
];
const DRUM_GRID: readonly LessonTargetId[] = ['drum-grid', 'editor-tab-drums'];
const SONG_LENGTH: readonly LessonTargetId[] = ['song-length', 'editor-tab-tempoMap'];
const ARRANGER: readonly LessonTargetId[] = ['arranger', 'editor-tab-arranger'];

const EVENT_TARGETS: Partial<Record<AppEventType, readonly LessonTargetId[]>> = {
  'chord.added': ['chord-lane'],
  'chord.changed': ['chord-lane'],
  'note.added': PIANO_ROLL,
  'note.moved': PIANO_ROLL,
  'notes.quantized': PIANO_ROLL,
  'scale_snap.enabled': PIANO_ROLL,
  'drum.stepToggled': DRUM_GRID,
  'drum.grooveChanged': DRUM_GRID,
  'transport.played': ['transport-play'],
  'track.volumeChanged': ['mixer'],
  'effect.added': ['mixer'],
  'track.added': ['track-list'],
  'clip.created': ARRANGER,
  'clip.split': ARRANGER,
  'section.added': ARRANGER,
  'song.lengthChanged': SONG_LENGTH,
  'bpm.changed': ['tempo'],
  'export.midi': ['export-menu'],
  'export.wav': ['export-menu'],
  'accompaniment.created': ['right-tab-assistant'],
};

const ASSISTANT_WORDS = /アシスタント|おまかせ|自動生成/;

function targetsFor(step: TutorialLessonStep): readonly LessonTargetId[] | null {
  const goal = step.goal;
  if (goal.kind === 'event') return EVENT_TARGETS[goal.eventType] ?? null;
  if (goal.kind !== 'project') return null;
  switch (goal.predicate.type) {
    case 'chordCountAtLeast':
    case 'progressionEquals':
      return ['chord-lane'];
    case 'drumLaneActive':
      return DRUM_GRID;
    case 'noteCountAtLeast':
      return ASSISTANT_WORDS.test(step.instruction) ? ['right-tab-assistant'] : PIANO_ROLL;
    case 'hasSection':
      return ARRANGER;
    case 'bpmInRange':
      return ['tempo'];
    case 'trackVolumeInRange':
      return ['mixer'];
    default:
      return null;
  }
}

/** 演習ステップなど、画面上の操作対象がないときは null。 */
export function resolveStepFocusTarget(
  step: TutorialLessonStep,
  stepIndex: number,
): StepFocusTarget | null {
  const targetIds = targetsFor(step);
  return targetIds ? { targetIds, stepNumber: stepIndex + 1 } : null;
}

/** ステップの対象を開くエディタタブの目印(例: 'editor-tab-tempoMap')。なければ null。 */
export function requiredEditorTabTarget(step: TutorialLessonStep): string | null {
  return targetsFor(step)?.find((id) => id.startsWith('editor-tab-')) ?? null;
}

export function findLessonTargetElement(
  targetIds: readonly LessonTargetId[],
): HTMLElement | null {
  for (const id of targetIds) {
    const element = document.querySelector<HTMLElement>(`[data-lesson-target="${id}"]`);
    if (element && !element.closest('[hidden]')) return element;
  }
  return null;
}

const FOCUSABLE =
  'button:not(:disabled), [tabindex="0"], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href]';

/** 対象(またはその中の最初の操作部品)へスクロールしてフォーカスする。 */
export function focusLessonTarget(targetIds: readonly LessonTargetId[]): boolean {
  const container = findLessonTargetElement(targetIds);
  if (!container) return false;
  let target = container.matches(FOCUSABLE)
    ? container
    : (container.querySelector<HTMLElement>('[data-lesson-focus]') ??
      container.querySelector<HTMLElement>('[tabindex="0"]') ??
      container.querySelector<HTMLElement>(FOCUSABLE));
  if (!target) {
    container.tabIndex = -1;
    target = container;
  }
  target.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  target.focus({ preventScroll: true });
  return true;
}
