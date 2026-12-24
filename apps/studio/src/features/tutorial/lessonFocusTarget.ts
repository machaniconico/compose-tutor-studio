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
    case 'pitchClassesPresent':
      return PIANO_ROLL;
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

function isVisible(element: HTMLElement): boolean {
  if (element.closest('[hidden], [inert]') || getComputedStyle(element).visibility === 'hidden') {
    return false;
  }
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    if (getComputedStyle(node).display === 'none') return false;
    if (node !== element && node.matches('details:not([open])') &&
        !node.querySelector(':scope > summary')?.contains(element)) return false;
  }
  return true;
}

function findVisible(selector: string, root: ParentNode = document): HTMLElement | undefined {
  return Array.from(root.querySelectorAll<HTMLElement>(selector)).find(isVisible);
}

export function findLessonTargetElement(
  targetIds: readonly LessonTargetId[],
): HTMLElement | null {
  for (const id of targetIds) {
    const element = findVisible(`[data-lesson-target="${id}"]`);
    if (element) return element;
  }
  return null;
}

const FOCUSABLE =
  'button:not(:disabled), [tabindex="0"]:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href]';

function focusControl(container: HTMLElement): boolean {
  let target = container.matches(FOCUSABLE)
    ? container
    : (findVisible('[data-lesson-focus]:not(:disabled)', container) ??
      findVisible('[tabindex="0"]:not(:disabled)', container) ??
      findVisible(FOCUSABLE, container));
  if (!target) {
    container.tabIndex = -1;
    target = container;
  }
  target.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  target.focus({ preventScroll: true });
  return document.activeElement === target;
}

/** Only an explicit jump may open controls. React may mount another opener first. */
export async function focusLessonTarget(targetIds: readonly LessonTargetId[]): Promise<boolean> {
  const first = targetIds[0];
  if (!first) return false;
  const primary = findLessonTargetElement([first]);
  if (primary) return focusControl(primary);

  const fallback = () => {
    const other = findLessonTargetElement(targetIds.slice(1));
    return other ? focusControl(other) : false;
  };
  const selector = `[data-lesson-opens~="${first}"]:not(:disabled)`;
  if (!findVisible(selector)) return fallback();

  return new Promise((resolve) => {
    const clicked = new Set<HTMLElement>();
    const finish = (result: boolean) => {
      observer.disconnect();
      clearTimeout(timer);
      resolve(result);
    };
    const check = () => {
      const target = findLessonTargetElement([first]);
      if (target) return finish(focusControl(target));
      const opener = Array.from(document.querySelectorAll<HTMLElement>(selector))
        .find((item) => !clicked.has(item) && isVisible(item));
      if (opener) {
        clicked.add(opener);
        opener.focus();
        opener.click();
      }
    };
    const observer = new MutationObserver(check);
    const timer = setTimeout(() => finish(fallback()), 1000);
    observer.observe(document.body, {
      subtree: true, childList: true, attributes: true,
      attributeFilter: ['class', 'style', 'open', 'inert', 'hidden', 'data-lesson-target', 'data-lesson-opens'],
    });
    check();
  });
}
