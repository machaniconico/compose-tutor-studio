// @vitest-environment jsdom
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ALL_LESSONS, explainGoal, getLessonById } from '@cts/tutorial-engine';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TutorialPanel } from '../src/features/tutorial/TutorialPanel';
import { resolveStepFocusTarget } from '../src/features/tutorial/lessonFocusTarget';
import { useStore } from '../src/state/store';
import * as bridge from '../src/state/tutorialBridge';
import {
  loadUiPreferences, parseUiPreferences, resetUiPreferencesForTests, setUiPreferences,
} from '../src/state/uiPreferences';
import { installLocalStorage } from './localStorageStub';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
Object.defineProperty(navigator, 'locks', {
  configurable: true,
  value: { request: (_name: string, _options: unknown, cb: () => unknown) => Promise.resolve(cb()) },
});

const snapshot = bridge.getBridgeSnapshot;
const lesson = getLessonById('basic-1')!;
const first = lesson.steps[0]!;

describe('tutorial presentation and review', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    await useStore.getState().flushPendingSave();
    installLocalStorage();
    resetUiPreferencesForTests();
    expect(await useStore.getState().createNewProject('練習')).toBe(true);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    act(() => root.render(<TutorialPanel />));
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    bridge.__resetBridgeForTest();
    resetUiPreferencesForTests();
    vi.useRealTimers();
  });

  function click(label: string) {
    const button = [...container.querySelectorAll('button')].find(b => b.textContent === label);
    expect(button, label).toBeDefined();
    act(() => button!.click());
  }

  it('#16 changes instructions and explanations without changing goals or prerequisites', () => {
    expect(parseUiPreferences('{"theoryLevel":"expert"}').theoryLevel).toBeUndefined();
    act(() => bridge.startLesson(lesson.id));
    const before = snapshot();
    const goal = () => {
      const state = snapshot().engineState!;
      return explainGoal(state.currentStep!, useStore.getState().project, state);
    };
    const initialGoal = goal();
    expect(before.engineState).toMatchObject({ stepIndex: 0, status: 'inProgress' });
    const why = () => container.querySelector('.lesson-runner__why p')!.textContent;
    expect(why()).toBe(first.explanationByLevel!.standard);
    for (const densityMode of ['simple', 'standard'] as const) {
      act(() => { setUiPreferences({ densityMode }); });
      const details = container.querySelector<HTMLDetailsElement>('details.lesson-runner__why-details');
      if (densityMode === 'simple') {
        expect(container.textContent).toContain(first.shortInstruction);
        expect(details?.open).toBe(false);
        expect(details!.querySelector('summary')!.textContent).toBe('なぜ？');
        act(() => details!.querySelector('summary')!.click());
        expect(details?.open).toBe(true);
      } else {
        expect(details).toBeNull();
        expect(container.textContent).toContain(first.instruction);
        expect(container.querySelector('.lesson-runner__why')!.textContent).toContain('なぜ？');
      }
      for (const [label, level] of [['入門', 'beginner'], ['標準', 'standard'], ['発展', 'advanced']] as const) {
        click(label);
        expect(loadUiPreferences().theoryLevel).toBe(level);
        const selected = container.querySelectorAll('[role="group"][aria-label="解説のくわしさ"] [aria-pressed="true"]');
        expect([...selected].map(el => el.textContent)).toEqual([label]);
        expect(why()).toBe(first.explanationByLevel![level]);
        expect(snapshot().engineState).toBe(before.engineState);
        expect(snapshot().prerequisiteCheck).toBe(before.prerequisiteCheck);
        expect(goal()).toEqual(initialGoal);
      }
    }
  });

  it('reschedules the existing idle period at 30s for beginner and 45s for standard', () => {
    vi.useFakeTimers();
    act(() => bridge.startLesson(lesson.id));
    act(() => { vi.advanceTimersByTime(20_000); });
    click('入門');
    act(() => { vi.advanceTimersByTime(9_999); });
    expect(snapshot().stuckAssessment?.stuck).toBe(false);
    act(() => { vi.advanceTimersByTime(1); });
    expect(snapshot().stuckAssessment?.reason).toBe('idle');
    click('標準');
    expect(snapshot().stuckAssessment?.stuck).toBe(false);
    act(() => { vi.advanceTimersByTime(15_000); });
    expect(snapshot().stuckAssessment?.reason).toBe('idle');
  });

  it.each(['skip', 'demo'])('queues a %s immediately and restarts from the browser', kind => {
    expect(container.textContent).not.toContain('あとで復習する');
    act(() => {
      bridge.startLesson(lesson.id);
      if (kind === 'skip') bridge.skipCurrentStep();
      else {
        addNoteEvent();
        expect(bridge.applyStepDemo()).toBe(true);
      }
      bridge.stopLesson();
    });
    const skippedCount = Number(kind === 'skip');
    const assistedCount = Number(kind === 'demo');
    expect(bridge.getReviewQueueRecords()).toMatchObject([{ lessonId: lesson.id, lastCorrect: false }]);
    expect(bridge.getReviewItems()).toMatchObject([{
      lessonId: lesson.id, lessonTitle: lesson.title, skippedCount, assistedCount, isDue: false,
    }]);
    const section = container.querySelector('.lesson-browser section')!;
    expect(section.textContent).toContain('あとで復習する');
    expect(section.textContent).toContain(lesson.title);
    expect(section.textContent).toContain(`スキップ ${skippedCount}・お手本 ${assistedCount}`);
    expect(section.querySelector('button')?.getAttribute('aria-label')).toBe(`${lesson.title}を復習する`);
    click('復習する');
    expect(snapshot().engineState).toMatchObject({ lessonId: lesson.id, stepIndex: 0, status: 'inProgress' });
    expect(bridge.loadProgress(lesson.id)?.stepOutcomes).toEqual({});
    expect(bridge.getReviewItems()).toHaveLength(1);
  });

  it('keeps legacy outcomes visible even without a queue record', () => {
    act(() => {
      bridge.startLesson(lesson.id);
      bridge.skipCurrentStep();
      bridge.applyStepDemo();
    });
    localStorage.removeItem('cts.tutorial.reviewQueue');
    expect(bridge.getReviewItems()).toMatchObject([{ skippedCount: 1, assistedCount: 1, nextReviewAt: null }]);
  });

  it('keeps a legacy assisted lesson queued after restarting and stopping', () => {
    act(() => {
      bridge.startLesson(lesson.id);
      addNoteEvent();
      expect(bridge.applyStepDemo()).toBe(true);
      bridge.stopLesson();
      localStorage.removeItem('cts.tutorial.reviewQueue');
      expect(bridge.getReviewQueueRecords()).toEqual([]);
      expect(bridge.getReviewItems()).toMatchObject([{ lessonId: lesson.id, assistedCount: 1 }]);
      bridge.startLesson(lesson.id, { restart: true });
      bridge.stopLesson();
    });
    expect(bridge.loadProgress(lesson.id)?.stepOutcomes).toEqual({});
    expect(bridge.getReviewQueueRecords()).toMatchObject([{ lessonId: lesson.id, lastCorrect: false }]);
    expect(bridge.getReviewItems()).toMatchObject([{ lessonId: lesson.id }]);
  });

  function completeWithDemo() {
    bridge.startLesson(lesson.id);
    addNoteEvent();
    expect(bridge.applyStepDemo()).toBe(true);
    answerQuiz();
  }

  function expectPendingReview(lessonId: string) {
    expect(bridge.getReviewQueueRecords()).toMatchObject([{ lessonId, lastCorrect: false }]);
    expect(bridge.getReviewItems()).toMatchObject([{ lessonId }]);
  }

  it('B1 keeps legacy assisted outcomes queued when reopening a completed lesson normally', () => {
    act(() => {
      completeWithDemo();
      localStorage.removeItem('cts.tutorial.reviewQueue');
      localStorage.removeItem('cts.tutorial.reviewMeta');
      bridge.startLesson(lesson.id);
      bridge.stopLesson();
    });
    expect(bridge.loadProgress(lesson.id)?.stepOutcomes).toEqual({});
    expectPendingReview(lesson.id);
  });

  it.each([
    { scenario: 'B2-a resume', restartAgain: false },
    { scenario: 'B2-b second restart', restartAgain: true },
  ])('$scenario retains previously assisted steps', ({ restartAgain }) => {
    act(() => {
      completeWithDemo();
      bridge.startLesson(lesson.id, { restart: true });
      if (!restartAgain) bridge.stopLesson();
      bridge.startLesson(lesson.id, { restart: restartAgain });
      expect(snapshot().engineState?.currentStep?.id).toBe('basic-1-s1');
      addNoteEvent();
      expect(snapshot().engineState?.currentStep?.id).toBe('basic-1-s3');
      answerQuiz();
    });
    expectPendingReview(lesson.id);
    expect(JSON.parse(localStorage.getItem('cts.tutorial.reviewMeta')!)).toEqual({
      [lesson.id]: { pendingStepIds: ['basic-1-s2'], autoReconciled: true },
    });
  });

  it('B2-c keeps a skipped scale snap step queued when already enabled on retry', () => {
    act(() => {
      if (useStore.getState().editor.scaleSnap) useStore.getState().toggleScaleSnap();
      bridge.startLesson('basic-2');
      const { project, addNote } = useStore.getState();
      const clipId = project.tracks.find(track => track.name === 'Melody')!.clips[0]!.id;
      for (const [startBeat, pitch] of [60, 62, 64, 65, 67, 69, 71].entries()) {
        addNote(clipId, { pitch, startBeat, durationBeats: 1, velocity: 100 });
      }
      expect(snapshot().engineState?.currentStep?.id).toBe('basic-2-s2');
      bridge.skipCurrentStep();
      useStore.getState().toggleScaleSnap();
      bridge.startLesson('basic-2', { restart: true });
      expect(snapshot().engineState?.currentStep?.id).toBe('basic-2-s3');
      expect(bridge.answerExercise({ kind: 'multipleChoice', selectedIndex: 0 }).advanced).toBe(true);
      expect(bridge.handleAppEvent({
        type: 'transport.played', payload: { positionBeats: 0 },
      }, useStore.getState().project).completedLesson).toBe(true);
    });
    expectPendingReview('basic-2');
  });

  it('keeps a retry queued when the same project auto-satisfies a previously assisted step', () => {
    const projectId = useStore.getState().project.id;
    act(() => {
      bridge.startLesson(lesson.id);
      addNoteEvent();
      expect(bridge.applyStepDemo()).toBe(true);
      answerQuiz();
      bridge.stopLesson();
      bridge.startLesson(lesson.id, { restart: true });
      expect(useStore.getState().project.id).toBe(projectId);
      expect(snapshot().engineState?.currentStep?.id).toBe('basic-1-s1');
      addNoteEvent();
      expect(snapshot().engineState?.currentStep?.id).toBe('basic-1-s3');
      answerQuiz();
      bridge.stopLesson();
    });
    expect(bridge.getReviewQueueRecords()).toMatchObject([{ lessonId: lesson.id, lastCorrect: false }]);
    expect(bridge.getReviewItems()).toMatchObject([{ lessonId: lesson.id }]);
  });

  it('does not schedule a clean completion without an existing record', () => {
    act(() => {
      bridge.startLesson(lesson.id);
      addPracticeNotes();
      answerQuiz();
    });
    expect(bridge.getReviewQueueRecords()).toEqual([]);
    expect(bridge.getReviewItems()).toEqual([]);
  });

  it('advances only an independent retry and shows it again when due', () => {
    act(() => {
      bridge.startLesson(lesson.id);
      addNoteEvent();
      expect(bridge.applyStepDemo()).toBe(true);
      answerQuiz();
      bridge.stopLesson();
      useStore.getState().undo();
    });
    expect(bridge.getReviewQueueRecords()).toMatchObject([{ lastCorrect: false, intervalLevel: 0 }]);
    click('復習する');
    act(() => {
      addPracticeNotes();
      answerQuiz();
      bridge.stopLesson();
    });
    const [record] = bridge.getReviewQueueRecords();
    expect(record).toMatchObject({ lastCorrect: true, intervalLevel: 1 });
    expect(JSON.parse(localStorage.getItem('cts.tutorial.reviewMeta') ?? '{}')).not.toHaveProperty(lesson.id);
    expect(container.textContent).not.toContain('あとで復習する');
    const due = new Date(record!.nextReviewAt);
    expect(bridge.getReviewItems(new Date(due.getTime() - 1))).toEqual([]);
    expect(bridge.getReviewItems(due)).toMatchObject([{ lessonId: lesson.id, isDue: true }]);
  });
});

function addNoteEvent() {
  bridge.handleAppEvent({
    type: 'note.added',
    payload: { pitch: 60, startBeat: 0, durationBeats: 1, trackId: 't', trackName: 'Melody', inScale: true },
  }, useStore.getState().project);
}

function addPracticeNotes() {
  const { project, addNote } = useStore.getState();
  const clipId = project.tracks.find(track => track.name === 'Melody')!.clips[0]!.id;
  addNote(clipId, { pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100 });
  addNote(clipId, { pitch: 62, startBeat: 1, durationBeats: 1, velocity: 100 });
}

function answerQuiz() {
  expect(bridge.answerExercise({ kind: 'multipleChoice', selectedIndex: 1 }).completedLesson).toBe(true);
}

it('resolves every non-exercise step to declared DOM targets, including fallback tabs', () => {
  const src = join(dirname(fileURLToPath(import.meta.url)), '../src');
  const targets = new Set<string>();
  for (const file of readdirSync(src, { recursive: true, encoding: 'utf8' })) {
    if (!file.endsWith('.tsx')) continue;
    const source = readFileSync(join(src, file), 'utf8');
    // Literal and conditionally rendered attributes (mixer and piano roll mode).
    for (const [, id] of source.matchAll(/data-lesson-target=(?:\{[^}]*?\?\s*)?["']([^"']+)["']/g)) {
      targets.add(id!);
    }
    // Both tab hosts generate their attributes from local TABS entries.
    const tabs = source.match(/const TABS[^=]*=\s*\[([\s\S]*?)\];/)?.[1] ?? '';
    if (source.includes('data-lesson-target={`editor-tab-${view}`}')) {
      for (const [, view] of tabs.matchAll(/view: '([^']+)'/g)) targets.add(`editor-tab-${view}`);
    }
    if (source.includes('data-lesson-target={`right-tab-${t.id}`}')) {
      for (const [, id] of tabs.matchAll(/id: '([^']+)'/g)) targets.add(`right-tab-${id}`);
    }
  }
  for (const { steps } of ALL_LESSONS) {
    for (const [index, step] of steps.entries()) {
      if (step.goal.kind === 'exercise') continue;
      const ids = resolveStepFocusTarget(step, index)?.targetIds ?? [];
      expect(ids.length, step.id).toBeGreaterThan(0);
      for (const id of ids) expect(targets, step.id).toContain(id);
    }
  }
});
