// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { instantiateTemplate, type Project } from '@cts/project-model';
import { getLessonById } from '@cts/tutorial-engine';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as audio from '../src/audio/livePreview';
import { LessonRunner } from '../src/features/tutorial/LessonRunner';
import { resolveStepFocusTarget } from '../src/features/tutorial/lessonFocusTarget';
import { __resetRendererStorageFenceForTest, fenceRendererStorageWrites } from '../src/platform/rendererStorageFence';
import { publishAppEvent, subscribeAppEvents } from '../src/state/appEvents';
import { addChordWithAnalysis } from '../src/state/editorActions';
import { useStore } from '../src/state/store';
import * as bridge from '../src/state/tutorialBridge';
import { resetUiPreferencesForTests, setUiPreferences } from '../src/state/uiPreferences';
import { installLocalStorage } from './localStorageStub';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
Object.defineProperty(navigator, 'locks', {
  configurable: true,
  value: { request: (_name: string, _options: unknown, cb: () => unknown) => Promise.resolve(cb()) },
});

const store = useStore.getState;
const snapshot = bridge.getBridgeSnapshot;
let container: HTMLDivElement;
let root: Root;
let unsubscribe: () => void;
const event = vi.fn();

beforeEach(async () => {
  __resetRendererStorageFenceForTest();
  await store().flushPendingSave();
  installLocalStorage();
  resetUiPreferencesForTests();
  expect(await store().createNewProject('元の曲')).toBe(true);
  event.mockClear();
  unsubscribe = subscribeAppEvents(event);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  vi.spyOn(audio, 'previewNote').mockImplementation(() => {});
  vi.spyOn(audio, 'previewChord').mockReturnValue(true);
  vi.spyOn(audio, 'stopPreview').mockImplementation(() => {});
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  unsubscribe();
  bridge.__resetBridgeForTest();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function render(lesson = 'basic-2') {
  act(() => {
    bridge.startLesson(lesson, { restart: true });
    root.render(<LessonRunner />);
  });
}

function button(text: string) {
  const match = [...container.querySelectorAll('button')].find(b => b.textContent?.includes(text));
  if (!match) throw new Error('Missing button ' + text);
  return match;
}

function click(text: string) {
  act(() => button(text).click());
}

function expectOneUndo(before: Project, count: number) {
  expect(store().past).toHaveLength(count + 1);
  expect(store().past.at(-1)).toBe(before);
  act(() => store().undo());
  // Undo refreshes only the save timestamp.
  expect(store().project).toEqual({ ...before, updatedAt: store().project.updatedAt });
  expect(store().past).toHaveLength(count);
}

describe('lesson rescue controls', () => {
  it('stops at the final hint and offers audition', () => {
    render();
    expect(resolveStepFocusTarget(snapshot().engineState!.currentStep!, 0)?.targetIds[0]).toBe('piano-roll');
    click('ヒントを見る (残り 2)');
    const first = snapshot().hint;
    click('ヒントを見る (残り 1)');
    const last = snapshot().hint;
    expect(last).not.toBe(first);
    expect(button('ヒントはすべて表示しました').disabled).toBe(true);
    act(bridge.requestHint);
    expect(snapshot().hint).toBe(last);
    expect(container.textContent).toContain('次は「お手本を聴く」');
    expect(snapshot().stuckAssessment?.suggestedLevel).toBe(2);
  });

  it.each(['basic-2', 'basic-4'])('auditions %s without edits, history or events', lesson => {
    vi.useFakeTimers();
    render(lesson);
    const { project, past, future } = store();
    click('お手本を聴く');
    expect(snapshot()).toMatchObject({ demoPreviewing: true, demoPreviewed: true });
    act(() => { vi.advanceTimersByTime(1200); });
    expect(lesson === 'basic-2' ? audio.previewNote : audio.previewChord).toHaveBeenCalledTimes(
      lesson === 'basic-2' ? 3 : 2,
    );
    click('試聴を止める');
    expect(snapshot().demoPreviewing).toBe(false);
    expect(audio.stopPreview).toHaveBeenCalled();
    click('お手本を聴く');
    act(() => { vi.advanceTimersByTime(10_000); });
    expect(snapshot()).toMatchObject({ demoPreviewing: false, demoPreviewed: true });
    expect(store().project).toBe(project);
    expect(store().past).toBe(past);
    expect(store().future).toBe(future);
    expect(event).not.toHaveBeenCalled();
  });

  it('cancels scheduled notes and clears preview flags on step change', () => {
    vi.useFakeTimers();
    render();
    click('お手本を聴く');
    click('このステップをスキップ');
    act(() => { vi.advanceTimersByTime(6000); });
    expect(audio.previewNote).toHaveBeenCalledTimes(1);
    expect(snapshot()).toMatchObject({ demoPreviewing: false, demoPreviewed: false });
  });

  describe.each(['basic-2', 'basic-4'])('%s demo interruptions', lesson => {
    it.each([
      ['window blur', () => { window.dispatchEvent(new Event('blur')); }],
      ['document hide', () => {
        vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
        document.dispatchEvent(new Event('visibilitychange'));
      }],
      ['transport start', () => {
        store().play();
        expect(store().transport.phase).toBe('starting');
        return () => store().stop();
      }],
      ['audio recording start', () => {
        const operationId = store().tryBeginAudioRecordingOperation();
        if (operationId === null) throw new Error('Recording operation was refused');
        expect(audio.canPreview()).toBe(false);
        return () => store().finishAudioRecordingOperation(operationId);
      }],
    ] as const)('cancels scheduled audition on %s', (_reason, interrupt) => {
      vi.useFakeTimers();
      render(lesson);
      const preview = lesson === 'basic-2' ? audio.previewNote : audio.previewChord;
      click('お手本を聴く');
      expect(preview).toHaveBeenCalledTimes(1);
      expect(snapshot().demoPreviewing).toBe(true);

      act(() => {
        const restore = interrupt();
        try {
          expect(snapshot()).toMatchObject({ demoPreviewing: false, demoPreviewed: true });
        } finally {
          restore?.();
        }
        window.dispatchEvent(new Event('blur'));
        vi.advanceTimersByTime(10_000);
      });
      expect(preview).toHaveBeenCalledTimes(1);
      expect(audio.stopPreview).toHaveBeenCalledTimes(1);
    });
  });

  it('completes the tempo step only when setBpm commits a different tempo', () => {
    render('basic-4');
    act(() => { for (let i = 0; i < 4; i++) bridge.skipCurrentStep(); });
    expect(snapshot().engineState?.currentStep?.id).toBe('basic-4-s5');
    const { bpm } = store().project;
    act(() => store().setBpm(bpm));
    expect(event).not.toHaveBeenCalled();
    expect(snapshot().engineState?.currentStep?.id).toBe('basic-4-s5');

    act(() => {
      const operationId = store().tryBeginAudioRecordingOperation();
      if (operationId === null) throw new Error('Recording operation was refused');
      try {
        store().setBpm(301);
        expect(store().project.bpm).toBe(bpm);
      } finally {
        store().finishAudioRecordingOperation(operationId);
      }
    });
    expect(event).not.toHaveBeenCalled();
    expect(snapshot().engineState?.currentStep?.id).toBe('basic-4-s5');

    act(() => store().setBpm(301));
    expect(store().project.bpm).toBe(300);
    expect(event).toHaveBeenCalledExactlyOnceWith({ type: 'bpm.changed', payload: { bpm: 300 } });
    expect(snapshot().engineState?.status).toBe('completed');
  });

  it('requires confirmation, records assistance and leaves even an enabled snap event pending', async () => {
    store().toggleScaleSnap();
    event.mockClear();
    render();
    const { project, past } = store();
    click('お手本を適用する');
    expect(container.textContent).toContain(snapshot().engineState!.currentStep!.demo!.summary);
    expect(container.textContent).toContain('Ctrl+Z');
    click('キャンセル');
    expect(store().project).toBe(project);
    click('お手本を適用する');
    await act(async () => button('今の曲に適用する').click());
    expect(store().project.tracks.find(t => t.role === 'learning.melody')?.clips[0]?.notes).toHaveLength(7);
    expect(snapshot().engineState?.currentStep?.id).toBe('basic-2-s2');
    expect(bridge.loadProgress('basic-2')?.stepOutcomes?.['basic-2-s1']?.outcome).toBe('assisted');
    expect(event).not.toHaveBeenCalled();
    await act(async () => expectOneUndo(project, past.length));
  });

  it('applies a chord demo in one undo and refuses event demos', () => {
    render('basic-3');
    expect(container.textContent).not.toContain('お手本を適用する');
    expect(bridge.applyStepDemo()).toBe(false);
    act(() => addChordWithAnalysis('C', 0, 4));
    expect(snapshot().engineState?.stepIndex).toBe(1);
    const { project, past } = store();
    event.mockClear();
    act(() => { expect(bridge.applyStepDemo()).toBe(true); });
    expect(store().project.chordTrack).toHaveLength(4);
    expect(event).not.toHaveBeenCalled();
    expectOneUndo(project, past.length);
  });

  it('skips immediately and persists both the exact step and lesson review', () => {
    render();
    click('このステップをスキップ');
    expect(snapshot().engineState?.stepIndex).toBe(1);
    expect(bridge.loadProgress('basic-2')?.stepOutcomes?.['basic-2-s1']?.outcome).toBe('skipped');
    expect(bridge.getReviewQueueRecords()).toMatchObject([{ lessonId: 'basic-2', lastCorrect: false }]);
    expect(localStorage.getItem('cts.tutorial.reviewQueue')).toBeTruthy();
    render('basic-1');
    fenceRendererStorageWrites();
    click('このステップをスキップ');
    expect(bridge.getReviewQueueRecords()).toHaveLength(1);
  });

  it('does not mark a rejected edit as assisted', () => {
    render();
    vi.spyOn(store(), 'applyProjectChange').mockReturnValue(false);
    click('お手本を適用する');
    click('今の曲に適用する');
    expect(snapshot().engineState?.stepIndex).toBe(0);
    expect(bridge.loadProgress('basic-2')?.stepOutcomes).toEqual({});
    expect(store().past).toHaveLength(0);
  });

  it('offers a drum fallback and applies only after confirmation', () => {
    const step = getLessonById('compose-2')!.steps[0]!;
    const original = step.demo;
    step.demo = {
      kind: 'drumPattern', summary: step.instruction,
      steps: [{ lane: 'kick', stepIndex: 0 }, { lane: 'kick', stepIndex: 8 }],
    };
    try {
      render('compose-2');
      const { project, past } = store();
      click('お手本を聴く');
      expect(snapshot().toasts.at(-1)?.message).toContain('ドラム');
      expect(snapshot().demoPreviewing).toBe(false);
      click('お手本を適用する');
      expect(store().project).toBe(project);
      click('今の曲に適用する');
      expect(store().project.tracks.find(t => t.type === 'drum')?.clips[0]?.drumEvents).toHaveLength(2);
      expect(event).not.toHaveBeenCalled();
      expectOneUndo(project, past.length);
    } finally {
      if (original) step.demo = original;
      else delete step.demo;
    }
  });

  it('never blocks a completed lesson on project change', async () => {
    render('basic-1');
    act(() => { for (let i = 0; i < 3; i++) bridge.skipCurrentStep(); });
    await act(async () => { expect(await store().createNewProject()).toBe(true); });
    expect(snapshot().engineState?.status).toBe('completed');
    expect(snapshot()).toMatchObject({ projectMismatch: null, prerequisiteCheck: null, stuckAssessment: null });
  });
});

describe('suggestions', () => {
  const banner = () => container.querySelector('.lesson-help [role="status"]');
  it.each([['simple', 30_000], ['standard', 45_000]] as const)('waits for idle in %s mode', (densityMode, ms) => {
    vi.useFakeTimers();
    setUiPreferences({ densityMode });
    render();
    const project = store().project;
    act(() => { vi.advanceTimersByTime(ms - 1); });
    expect(banner()).toBeNull();
    act(() => { vi.advanceTimersByTime(1); });
    expect(banner()).toBeTruthy();
    expect(snapshot().stuckAssessment?.reason).toBe('idle');
    expect(store().project).toBe(project);
    click('ヒントを見る');
    expect(banner()).toBeNull();
    act(bridge.stopLesson);
    act(() => { vi.advanceTimersByTime(ms); });
    expect(snapshot().stuckAssessment).toBeNull();
  });

  it('suggests help on the third matching-type mismatch', () => {
    render('compose-1');
    const mismatch = () => publishAppEvent({ type: 'chord.added', payload: { bar: 1, chordSymbol: 'F' } });
    act(() => { mismatch(); mismatch(); });
    expect(banner()).toBeNull();
    act(mismatch);
    expect(banner()).toBeTruthy();
    expect(snapshot().stuckAssessment?.reason).toBe('mismatch');
    expect(store().past).toHaveLength(0);
  });

  it('suggests help on the second wrong answer', () => {
    render('basic-1');
    act(() => { bridge.skipCurrentStep(); bridge.skipCurrentStep(); });
    const wrong = () => { bridge.answerExercise({ kind: 'multipleChoice', selectedIndex: 0 }); };
    act(wrong);
    expect(banner()).toBeNull();
    act(wrong);
    expect(banner()).toBeTruthy();
    expect(snapshot().stuckAssessment?.reason).toBe('wrongAnswer');
    expect(store().past).toHaveLength(0);
  });
});

describe('prerequisite guard', () => {
  function filledSong() {
    const { chordTrack } = instantiateTemplate('8bar-pop');
    expect(store().applyProjectChange(p => ({ ...p, chordTrack }))).toBe(true);
    render('basic-3');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('すでにコード');
    expect(container.textContent).not.toContain('足りない分を足す');
    expect(snapshot().stuckAssessment).toBeNull();
  }

  it.each([false, true])('keeps the guard when creation returns %s without activation', async result => {
    filledSong();
    const saved = bridge.loadProgress('basic-3');
    const check = snapshot().prerequisiteCheck;
    vi.spyOn(store(), 'createNewProject').mockResolvedValue(result);
    await act(async () => button('練習用の曲で始める').click());
    expect(container.textContent).toContain('切り替えられません');
    expect(snapshot().prerequisiteCheck).toEqual(check);
    expect(bridge.loadProgress('basic-3')).toEqual(saved);
  });

  it('ignores a late practice result after the lesson was stopped', async () => {
    filledSong();
    let finish!: (value: boolean) => void;
    vi.spyOn(store(), 'createNewProject').mockImplementation(() =>
      new Promise(resolve => { finish = resolve; }));
    const pending = bridge.switchToPracticeProject();
    act(bridge.stopLesson);
    finish(true);
    expect(await pending).toBe(false);
    expect(snapshot().engineState).toBeNull();
  });

  it('saves the old song and binds to a fresh project without consuming its creation event', async () => {
    filledSong();
    const before = store().project;
    await act(async () => button('練習用の曲で始める').click());
    expect(store().project.id).not.toBe(before.id);
    expect(store().project.title).toBe('練習用プロジェクト');
    expect(bridge.loadProgress('basic-3')).toMatchObject({ projectId: store().project.id, currentStep: 0 });
    expect(snapshot().prerequisiteCheck?.ok).toBe(true);
    expect(snapshot().projectMismatch).toBeNull();
    await act(async () => { expect(await store().loadProjectById(before.id)).toBe(true); });
    expect(store().project.chordTrack).toEqual(before.chordTrack);
    expect(snapshot().projectMismatch).toBeTruthy();
  });

  it('repairs a missing role, drum clip and length together, then blocks again after undo', () => {
    const step = getLessonById('basic-2')!.steps[0]!;
    const original = step.requires;
    step.requires = [...original!, { type: 'hasDrumClip' }, { type: 'minBars', bars: 12 }];
    try {
      expect(store().applyProjectChange(p => ({
        ...p,
        tracks: p.tracks.map(t => t.role === 'learning.melody' ? { ...t, role: 'general', name: '別の楽器' }
          : t.type === 'drum' ? { ...t, clips: [] } : t),
      }))).toBe(true);
      const { project, past } = store();
      render();
      expect(container.querySelectorAll('[role="alert"] li')).toHaveLength(3);
      click('今の曲に足りない分を足す');
      expect(snapshot().prerequisiteCheck?.ok).toBe(true);
      expect(store().project.lengthBars).toBe(12);
      expect(store().project.tracks.some(t => t.role === 'learning.melody')).toBe(true);
      expect(store().project.tracks.find(t => t.type === 'drum')?.clips[0]?.type).toBe('drum');
      expectOneUndo(project, past.length);
      expect(snapshot().prerequisiteCheck?.ok).toBe(false);
      click('レッスンをやめる');
      expect(snapshot().engineState).toBeNull();
    } finally {
      step.requires = original!;
    }
  });
});
