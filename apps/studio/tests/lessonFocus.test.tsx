// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ALL_LESSONS } from '@cts/tutorial-engine';
import { EditorArea } from '../src/features/editor/EditorArea';
import { useStore } from '../src/state/store';
import { LessonFocusSync } from '../src/features/tutorial/LessonFocusSync';
import { LessonRunner } from '../src/features/tutorial/LessonRunner';
import {
  focusLessonTarget,
  resolveStepFocusTarget,
} from '../src/features/tutorial/lessonFocusTarget';
import {
  __resetRendererStorageFenceForTest,
  fenceRendererStorageWrites,
} from '../src/platform/rendererStorageFence';
import {
  __resetBridgeForTest,
  startLesson,
  stopLesson,
} from '../src/state/tutorialBridge';
import {
  UI_PREFERENCES_STORAGE_KEY,
  parseUiPreferences,
  resetUiPreferencesForTests,
  setUiPreferences,
} from '../src/state/uiPreferences';
import { installLocalStorage } from './localStorageStub';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let app: HTMLDivElement;

beforeEach(() => {
  installLocalStorage();
  __resetRendererStorageFenceForTest();
  resetUiPreferencesForTests();
  app = document.createElement('div');
  app.innerHTML = `
    <section data-lesson-target="chord-lane">
      <button>進行テンプレート</button>
      <div data-lesson-focus tabindex="0">grid</div>
    </section>`;
  container = document.createElement('div');
  document.body.append(app, container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  app.remove();
  container.remove();
  __resetBridgeForTest();
});

const lane = () => app.querySelector<HTMLElement>('[data-lesson-target="chord-lane"]')!;
const htmlAttr = (name: string) => document.documentElement.getAttribute(name);

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('resolveStepFocusTarget', () => {
  it('gives every non-exercise lesson step a target', () => {
    const missing = ALL_LESSONS.flatMap((lesson) =>
      lesson.steps
        .filter((step) => step.goal.kind !== 'exercise')
        .filter((step) => resolveStepFocusTarget(step, 0) === null)
        .map((step) => step.id),
    );
    expect(missing).toEqual([]);
  });

  it('numbers steps from 1 and ignores exercises', () => {
    const steps = ALL_LESSONS.find((lesson) => lesson.id === 'compose-1')!.steps;
    expect(resolveStepFocusTarget(steps[0]!, 0)).toEqual({
      targetIds: ['chord-lane'],
      stepNumber: 1,
    });
    expect(resolveStepFocusTarget(steps[3]!, 3)?.targetIds).toEqual(['transport-play']);
    expect(resolveStepFocusTarget(steps[4]!, 4)).toBeNull();
  });
});

describe('song.lengthChanged focus', () => {
  const step = ALL_LESSONS.flatMap((lesson) => lesson.steps).find(
    (s) => s.goal.kind === 'event' && s.goal.eventType === 'song.lengthChanged',
  )!;

  it('guides to the tempo tab while the arranger tab is shown', async () => {
    app.innerHTML = `
      <div data-lesson-target="arranger"><button>アレンジ本体</button></div>
      <button role="tab" data-lesson-target="editor-tab-arranger">アレンジ</button>
      <button role="tab" data-lesson-target="editor-tab-tempoMap">テンポ / 拍子</button>`;
    const target = resolveStepFocusTarget(step, 0)!;
    expect(target.targetIds).toEqual(['song-length', 'editor-tab-tempoMap']);
    expect(await focusLessonTarget(target.targetIds)).toBe(true);
    expect(document.activeElement?.textContent).toBe('テンポ / 拍子');
  });

  it('prefers the song length panel when the tempo tab is open', async () => {
    app.innerHTML = `
      <section data-lesson-target="song-length"><button>1小節足す</button></section>
      <button role="tab" data-lesson-target="editor-tab-tempoMap">テンポ / 拍子</button>`;
    expect(await focusLessonTarget(resolveStepFocusTarget(step, 0)!.targetIds)).toBe(true);
    expect(document.activeElement?.textContent).toBe('1小節足す');
  });
});

describe('Focus Mode highlight', () => {
  it('marks the step target, toggles dimming and cleans up when the lesson stops', async () => {
    act(() => root.render(<LessonFocusSync />));
    expect(htmlAttr('data-lesson-focus-mode')).toBeNull();

    act(() => startLesson('compose-1', { restart: true }));
    expect(lane().getAttribute('data-lesson-active-target')).toBe('true');
    expect(lane().getAttribute('data-lesson-step-badge')).toBe('1');
    expect(htmlAttr('data-lesson-focus-dim')).toBe('on');

    act(() => void setUiPreferences({ lessonFocusDimming: false }));
    expect(htmlAttr('data-lesson-focus-dim')).toBe('off');
    expect(lane().getAttribute('data-lesson-active-target')).toBe('true');

    act(() => stopLesson());
    expect(lane().hasAttribute('data-lesson-active-target')).toBe(false);
    expect(lane().hasAttribute('data-lesson-step-badge')).toBe(false);
    expect(htmlAttr('data-lesson-focus-mode')).toBeNull();
    expect(htmlAttr('data-lesson-focus-dim')).toBeNull();
  });

  it('batches style changes per frame and cancels pending work on unmount', async () => {
    act(() => startLesson('compose-1', { restart: true }));
    act(() => root.render(<LessonFocusSync />));
    const request = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(42);
    const cancel = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
    try {
      lane().style.opacity = '0.8';
      await Promise.resolve();
      lane().style.display = 'none';
      await Promise.resolve();
      expect(request).toHaveBeenCalledTimes(1);
      expect(htmlAttr('data-lesson-focus-dim')).toBe('on');
      request.mock.calls[0]![0](0);
      expect(htmlAttr('data-lesson-focus-dim')).toBe('off');

      lane().style.display = '';
      await Promise.resolve();
      expect(request).toHaveBeenCalledTimes(2);
      act(() => root.render(null));
      expect(cancel).toHaveBeenCalledWith(42);
    } finally {
      request.mockRestore();
      cancel.mockRestore();
    }
  });

  it('follows a target that mounts later and never dims without one', async () => {
    lane().remove();
    act(() => root.render(<LessonFocusSync />));
    act(() => startLesson('compose-1', { restart: true }));
    expect(htmlAttr('data-lesson-focus-dim')).toBe('off');

    const late = document.createElement('section');
    late.setAttribute('data-lesson-target', 'chord-lane');
    app.appendChild(late);
    await flush();
    expect(late.getAttribute('data-lesson-active-target')).toBe('true');
    expect(htmlAttr('data-lesson-focus-dim')).toBe('on');
  });
});

describe('focusLessonTarget', () => {
  it('prefers the marked control inside a panel', async () => {
    expect(await focusLessonTarget(['chord-lane'])).toBe(true);
    expect(document.activeElement?.textContent).toBe('grid');
  });

  it('falls back to the tab that opens a view which is not on screen', async () => {
    app.innerHTML = `
      <div hidden><div data-lesson-target="drum-grid"></div></div>
      <button data-lesson-target="editor-tab-drums">ドラム</button>`;
    expect(await focusLessonTarget(['drum-grid', 'editor-tab-drums'])).toBe(true);
    expect(document.activeElement?.textContent).toBe('ドラム');
    expect(await focusLessonTarget(['mixer'])).toBe(false);
  });
});

describe('LessonRunner focus controls', () => {
  const find = (text: string) =>
    Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes(text))!;

  it('moves focus to the next target and persists the dimming toggle', () => {
    act(() => startLesson('compose-1', { restart: true }));
    act(() => root.render(<LessonRunner />));

    act(() => find('次の操作対象へフォーカスを移す').click());
    expect(document.activeElement?.textContent).toBe('grid');

    const toggle = find('集中ハイライト');
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    act(() => toggle.click());
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(toggle.textContent).toBe('集中ハイライト：オフ');
    expect(
      parseUiPreferences(localStorage.getItem(UI_PREFERENCES_STORAGE_KEY)).lessonFocusDimming,
    ).toBe(false);
  });

  it('does not write the preference once storage is fenced', () => {
    act(() => startLesson('compose-1', { restart: true }));
    act(() => root.render(<LessonRunner />));
    fenceRendererStorageWrites();
    act(() => find('集中ハイライト').click());
    expect(localStorage.getItem(UI_PREFERENCES_STORAGE_KEY)).toBeNull();
  });
});

describe('Focus Mode with EditorArea', () => {
  beforeEach(() => {
    useStore.getState().setActiveView('pianoRoll');
    useStore.getState().setPianoRollMode('roll');
  });

  afterEach(() => {
    act(() => root.unmount());
    root = createRoot(container);
    useStore.getState().setActiveView('pianoRoll');
    useStore.getState().setPianoRollMode('roll');
    resetUiPreferencesForTests();
  });

  it('shows and focuses the tempo tab in simple density while the arranger tab is open', async () => {
    act(() => void setUiPreferences({ densityMode: 'simple' }));
    act(() => useStore.getState().setActiveView('arranger'));
    act(() =>
      root.render(
        <>
          <LessonFocusSync />
          <EditorArea />
        </>,
      ),
    );
    await flush();
    expect(document.getElementById('editor-tab-tempoMap')).toBeNull();

    // daw-tracks-clips を s3 から始める(進捗を保存してから再開する)。
    act(() => startLesson('daw-tracks-clips', { restart: true }));
    const lesson = ALL_LESSONS.find((l) => l.id === 'daw-tracks-clips')!;
    localStorage.setItem(
      'cts.tutorial.daw-tracks-clips',
      JSON.stringify({
        lessonId: lesson.id,
        status: 'inProgress',
        currentStep: 2,
        updatedAt: new Date().toISOString(),
        eventCounts: {},
      }),
    );
    act(() => startLesson('daw-tracks-clips'));
    await flush();

    const tab = document.getElementById('editor-tab-tempoMap');
    expect(tab).not.toBeNull();
    expect(tab!.getAttribute('data-lesson-active-target')).toBe('true');
    const ids = resolveStepFocusTarget(lesson.steps[2]!, 2)!.targetIds;
    let jump!: Promise<boolean>;
    act(() => { jump = focusLessonTarget(ids); });
    expect(document.activeElement).toBe(tab);
    await act(async () => {
      await Promise.all([
        import('../src/features/tempoMap/SongLengthPanel'),
        import('../src/features/tempoMap/TempoMapEditor'),
      ]);
    });
    expect(await jump).toBe(true);
    expect(document.activeElement?.closest('[data-lesson-target="song-length"]')).toBeTruthy();
    await act(async () => useStore.getState().setActiveView('arranger'));

    // レッスンを止めたら、通常どおり出さない。
    act(() => stopLesson());
    expect(document.getElementById('editor-tab-tempoMap')).toBeNull();
  });

  it('guides back to the roll button while the score view is shown', async () => {
    act(() => useStore.getState().setPianoRollMode('score'));
    act(() =>
      root.render(
        <>
          <LessonFocusSync />
          <EditorArea />
        </>,
      ),
    );
    act(() => startLesson('basic-1', { restart: true }));
    await flush();

    const rollButton = container.querySelector<HTMLElement>(
      '[data-lesson-target="piano-roll-mode-roll"]',
    )!;
    expect(rollButton.textContent).toBe('ロール');
    expect(rollButton.getAttribute('data-lesson-active-target')).toBe('true');
    const step = ALL_LESSONS.find((l) => l.id === 'basic-1')!.steps[0]!;
    let jump!: Promise<boolean>;
    act(() => { jump = focusLessonTarget(resolveStepFocusTarget(step, 0)!.targetIds); });
    await flush();
    expect(await jump).toBe(true);
    expect(document.activeElement?.closest('[data-lesson-target="piano-roll"]')).toBeTruthy();
    expect(useStore.getState().editor.pianoRollMode).toBe('roll');
  });
});
