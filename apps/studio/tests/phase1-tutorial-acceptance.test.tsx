// @vitest-environment jsdom
// Phase 1 受け入れテスト(実装前にロックする)。
// SPEC の「型・契約」5〜7 と「受け入れテスト」の studio 分を検証する。
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { TutorialEngine, getLessonById, type AppEvent } from '@cts/tutorial-engine';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LessonFocusSync } from '../src/features/tutorial/LessonFocusSync';
import { LessonRunner } from '../src/features/tutorial/LessonRunner';
import { focusLessonTarget } from '../src/features/tutorial/lessonFocusTarget';
import { __resetRendererStorageFenceForTest } from '../src/platform/rendererStorageFence';
import { publishAppEvent } from '../src/state/appEvents';
import { useStore } from '../src/state/store';
import {
  __resetBridgeForTest,
  answerExercise,
  continueOnCurrentProject,
  getBridgeSnapshot,
  handleAppEvent,
  lessonSavedStep,
  loadProgress,
  startLesson,
  stopLesson,
} from '../src/state/tutorialBridge';
import { resetUiPreferencesForTests } from '../src/state/uiPreferences';
import { installLocalStorage } from './localStorageStub';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

// jsdom には Web Locks がない。ないと保存が必ず失敗するので、素通しの代わりを置く。
Object.defineProperty(navigator, 'locks', {
  configurable: true,
  value: {
    request: (_name: string, _options: unknown, callback: () => unknown) =>
      Promise.resolve(callback()),
  },
});

let app: HTMLDivElement;
let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  __resetRendererStorageFenceForTest();
  await useStore.getState().flushPendingSave();
  installLocalStorage();
  __resetBridgeForTest();
  resetUiPreferencesForTests();
  expect(await useStore.getState().createNewProject('曲A')).toBe(true);
  app = document.createElement('div');
  container = document.createElement('div');
  document.body.append(app, container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  __resetBridgeForTest();
  app.remove();
  container.remove();
  vi.restoreAllMocks();
});

// ─── helpers ─────────────────────────────────────────────────────────────────

const noteAdded: AppEvent = {
  type: 'note.added',
  payload: {
    pitch: 60,
    startBeat: 0,
    durationBeats: 1,
    trackId: 't',
    trackName: 'Melody',
    inScale: true,
  },
};

const key = (lessonId: string) => `cts.tutorial.${lessonId}`;
const rawSaved = (lessonId: string) => localStorage.getItem(key(lessonId));
const saved = (lessonId: string) =>
  JSON.parse(rawSaved(lessonId)!) as Record<string, unknown>;
const writeSaved = (lessonId: string, patch: Record<string, unknown> = {}) =>
  localStorage.setItem(
    key(lessonId),
    JSON.stringify({
      lessonId,
      status: 'inProgress',
      currentStep: 0,
      updatedAt: '2025-01-01T00:00:00.000Z',
      eventCounts: {},
      ...patch,
    }),
  );

const projectId = () => useStore.getState().project.id;
const stepIndex = () => getBridgeSnapshot().engineState?.stepIndex;
const mismatch = () => getBridgeSnapshot().projectMismatch;

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function newProject(title: string): Promise<string> {
  await act(async () => {
    expect(await useStore.getState().createNewProject(title)).toBe(true);
  });
  await flush();
  return projectId();
}

async function openProject(id: string): Promise<void> {
  await act(async () => {
    expect(await useStore.getState().loadProjectById(id)).toBe(true);
  });
  await flush();
}

function addTwoMelodyNotes(): void {
  const melody = useStore.getState().project.tracks.find((t) => t.name === 'Melody')!;
  let clipId = melody.clips[0]?.id;
  if (!clipId) {
    expect(
      useStore.getState().applyProjectChange((project) => ({
        ...project,
        tracks: project.tracks.map((track) =>
          track.id === melody.id
            ? {
                ...track,
                clips: [
                  {
                    id: 'phase1-clip',
                    trackId: track.id,
                    type: 'midi' as const,
                    startBeat: 0,
                    lengthBeats: 4,
                    loop: false,
                    notes: [],
                  },
                ],
              }
            : track,
        ),
      })),
    ).toBe(true);
    clipId = 'phase1-clip';
  }
  for (const [i, pitch] of [60, 62].entries()) {
    useStore.getState().addNote(clipId, { pitch, startBeat: i, durationBeats: 1, velocity: 100 });
  }
}

/** 曲Aで basic-1 をステップ2(index 1)まで進め、中断して曲Bへ移る。 */
async function leaveLessonOnProjectA(): Promise<{ a: string; b: string }> {
  const a = projectId();
  startLesson('basic-1', { restart: true });
  publishAppEvent(noteAdded);
  expect(stepIndex()).toBe(1);
  stopLesson();
  const b = await newProject('曲B');
  expect(b).not.toBe(a);
  return { a, b };
}

const render = (node: ReactNode) => act(() => root.render(node));
const buttonIn = (scope: Element, text: string) =>
  Array.from(scope.querySelectorAll('button')).find((b) => b.textContent?.includes(text));
const hasStatus = () =>
  Array.from(container.querySelectorAll('[role="status"]')).some((el) =>
    el.textContent?.includes('いまの状態'),
  );
const mismatchAlert = () =>
  Array.from(container.querySelectorAll('[role="alert"]')).find((el) =>
    el.textContent?.includes('いまの曲で続ける'),
  );

// ─── bridge ──────────────────────────────────────────────────────────────────

describe('bridge:', () => {
  it('保存データに projectId と schemaVersion 2 が入る', () => {
    startLesson('basic-1', { restart: true });
    expect(saved('basic-1')).toMatchObject({ projectId: projectId(), schemaVersion: 2 });
    publishAppEvent(noteAdded);
    expect(saved('basic-1')).toMatchObject({ projectId: projectId(), currentStep: 1 });
    expect(mismatch()).toBeNull();
  });

  it('projectId のない旧データは警告なしで再開し、現在の曲に紐付ける', () => {
    writeSaved('basic-1', { currentStep: 1 });
    startLesson('basic-1');
    expect(stepIndex()).toBe(1);
    expect(mismatch()).toBeNull();
    expect(getBridgeSnapshot().toasts).toEqual([]);
    expect(saved('basic-1').projectId).toBe(projectId());
  });

  it('別プロジェクトで再開すると mismatch になり、達成済みでも進めず保存しない', async () => {
    const { a, b } = await leaveLessonOnProjectA();
    addTwoMelodyNotes(); // 曲B はステップ2の条件を満たしている
    await flush();
    const before = rawSaved('basic-1');

    startLesson('basic-1');
    await flush();

    expect(mismatch()).toEqual({ lessonId: 'basic-1', savedProjectId: a, currentProjectId: b });
    expect(stepIndex()).toBe(1);
    expect(rawSaved('basic-1')).toBe(before);
  });

  it('レッスン中の曲の切替で検知し、戻すと解消して再び進められる', async () => {
    const a = projectId();
    startLesson('basic-1', { restart: true });
    publishAppEvent(noteAdded);

    const b = await newProject('曲B');
    expect(mismatch()).toEqual({ lessonId: 'basic-1', savedProjectId: a, currentProjectId: b });

    await openProject(a);
    expect(mismatch()).toBeNull();
    expect(stepIndex()).toBe(1);

    addTwoMelodyNotes();
    await flush();
    expect(stepIndex()).toBe(2);
    expect(saved('basic-1').projectId).toBe(a);
  });

  it('mismatch 中はエンジンを呼ばず、storage も変わらない', async () => {
    startLesson('basic-1', { restart: true });
    publishAppEvent(noteAdded);
    await newProject('曲B');
    expect(mismatch()).not.toBeNull();
    const before = rawSaved('basic-1');
    const spies = [
      vi.spyOn(TutorialEngine.prototype, 'handleEvent'),
      vi.spyOn(TutorialEngine.prototype, 'reconcileProject'),
      vi.spyOn(TutorialEngine.prototype, 'answerExercise'),
    ];

    publishAppEvent(noteAdded);
    expect(handleAppEvent(noteAdded, useStore.getState().project).advanced).toBe(false);
    expect(answerExercise({ kind: 'multipleChoice', selectedIndex: 1 }).advanced).toBe(false);
    addTwoMelodyNotes();
    await flush();

    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    expect(stepIndex()).toBe(1);
    expect(rawSaved('basic-1')).toBe(before);

    stopLesson();
    expect(rawSaved('basic-1')).toBe(before);
    expect(mismatch()).toBeNull();
  });

  it('continueOnCurrentProject() は進捗を保ったまま現在の曲に紐付け直す', async () => {
    const { b } = await leaveLessonOnProjectA();
    startLesson('basic-1');
    expect(mismatch()).not.toBeNull();

    continueOnCurrentProject();
    await flush();

    expect(mismatch()).toBeNull();
    expect(stepIndex()).toBe(1);
    expect(saved('basic-1')).toMatchObject({ projectId: b, currentStep: 1 });
    addTwoMelodyNotes();
    await flush();
    expect(stepIndex()).toBe(2);
  });

  it('restart は step 0 で上書きし、現在の曲に紐付ける', async () => {
    const { b } = await leaveLessonOnProjectA();
    startLesson('basic-1');
    expect(mismatch()).not.toBeNull();

    startLesson('basic-1', { restart: true });

    expect(mismatch()).toBeNull();
    expect(stepIndex()).toBe(0);
    expect(saved('basic-1')).toMatchObject({ projectId: b, currentStep: 0 });
  });

  it.each<[string, unknown, number]>([
    ['999', 999, 2],
    ['-1', -1, 0],
    ['1.7', 1.7, 1],
    ["文字列 '2'", '2', 0],
  ])('破損した currentStep=%s をクランプして再開する', (_label, currentStep, expected) => {
    writeSaved('basic-1', { currentStep });
    expect(loadProgress('basic-1')?.currentStep).toBe(expected);
    expect(lessonSavedStep('basic-1')).toBe(expected);
    startLesson('basic-1');
    expect(stepIndex()).toBe(expected);
    expect(getBridgeSnapshot().engineState?.currentStep?.id).toBe(
      getLessonById('basic-1')!.steps[expected]!.id,
    );
  });

  it('読めない保存データや別レッスンの中身は捨てて最初から始める', () => {
    writeSaved('basic-1', { lessonId: 'basic-2', currentStep: 2 });
    expect(loadProgress('basic-1')).toBeNull();
    startLesson('basic-1');
    expect(stepIndex()).toBe(0);
    stopLesson();

    localStorage.setItem(key('basic-1'), '{broken');
    expect(loadProgress('basic-1')).toBeNull();
    startLesson('basic-1');
    expect(stepIndex()).toBe(0);
  });
});

// ─── focus ───────────────────────────────────────────────────────────────────

describe('focus:', () => {
  const FALLBACK = '<button data-lesson-target="editor-tab-drums">ドラムタブ</button>';
  const IDS = ['drum-grid', 'editor-tab-drums'] as const;
  const target = (attrs = '') =>
    `<button data-lesson-target="drum-grid" ${attrs}>ドラム本体</button>`;
  const focused = () => document.activeElement?.textContent;

  it.each<[string, string]>([
    ['自身が hidden', target('hidden')],
    ['祖先が hidden', `<div hidden>${target()}</div>`],
    ['自身が inert', target('inert')],
    ['祖先が inert', `<div inert>${target()}</div>`],
    ['自身が display:none', target('style="display:none"')],
    ['祖先が display:none', `<div style="display:none">${target()}</div>`],
    ['自身が visibility:hidden', target('style="visibility:hidden"')],
    ['閉じた details の中', `<details><summary>開閉</summary>${target()}</details>`],
  ])('%s の対象は飛ばして次へ', async (_label, html) => {
    app.innerHTML = html + FALLBACK;
    expect(await focusLessonTarget(IDS)).toBe(true);
    expect(focused()).toBe('ドラムタブ');
  });

  it('開いた details の中は可視(寸法 0 でも可視)', async () => {
    app.innerHTML = `<details open><summary>開閉</summary>${target()}</details>${FALLBACK}`;
    expect(await focusLessonTarget(IDS)).toBe(true);
    expect(focused()).toBe('ドラム本体');
  });

  it('全部不可視なら false', async () => {
    app.innerHTML = `<div style="display:none">${target()}${FALLBACK}</div>`;
    expect(await focusLessonTarget(IDS)).toBe(false);
  });

  function mountWithOpener(panelAttr: string): { panel: HTMLElement; clicks: () => number; onOpen: (fn: () => void) => void } {
    app.innerHTML = `
      <button data-lesson-opens="mixer drum-grid">パネルを開く</button>
      <div id="panel" ${panelAttr}>${target()}</div>
      ${FALLBACK}`;
    let count = 0;
    let open = () => {};
    app.querySelector('[data-lesson-opens]')!.addEventListener('click', () => {
      count += 1;
      open();
    });
    return {
      panel: app.querySelector<HTMLElement>('#panel')!,
      clicks: () => count,
      onOpen: (fn) => {
        open = fn;
      },
    };
  }

  it('対象が可視なら opener を click しない', async () => {
    const view = mountWithOpener('');
    expect(await focusLessonTarget(IDS)).toBe(true);
    expect(view.clicks()).toBe(0);
    expect(focused()).toBe('ドラム本体');
  });

  it('対象が不可視なら opener を click してからフォーカスする', async () => {
    const view = mountWithOpener('hidden');
    view.onOpen(() => {
      view.panel.hidden = false;
    });
    expect(await focusLessonTarget(IDS)).toBe(true);
    expect(view.clicks()).toBe(1);
    expect(focused()).toBe('ドラム本体');
  });

  it('click 後に遅れて現れる対象を待つ', async () => {
    const view = mountWithOpener('hidden');
    view.onOpen(() => {
      setTimeout(() => {
        view.panel.hidden = false;
      }, 50);
    });
    expect(await focusLessonTarget(IDS)).toBe(true);
    expect(focused()).toBe('ドラム本体');
  });

  it('opener を押しても現れず代わりもなければ false', async () => {
    const view = mountWithOpener('hidden');
    expect(await focusLessonTarget(['drum-grid'])).toBe(false);
    expect(view.clicks()).toBe(1);
  });

  it('LessonFocusSync は opener を click せず、不可視の対象に目印を付けない', async () => {
    app.innerHTML = `
      <button data-lesson-opens="chord-lane">開く</button>
      <div style="display:none"><section data-lesson-target="chord-lane"></section></div>`;
    const click = vi.fn();
    app.querySelector('button')!.addEventListener('click', click);
    render(<LessonFocusSync />);
    act(() => startLesson('compose-1', { restart: true }));
    await flush();
    expect(click).not.toHaveBeenCalled();
    expect(app.querySelector('[data-lesson-active-target]')).toBeNull();
    expect(document.documentElement.getAttribute('data-lesson-focus-dim')).toBe('off');
  });
});

// ─── runner ──────────────────────────────────────────────────────────────────

describe('runner:', () => {
  it('event / project / exercise の全種別で role="status" に「いまの状態」を出す', () => {
    startLesson('basic-1', { restart: true });
    render(<LessonRunner />);
    expect(getBridgeSnapshot().engineState?.currentStep?.goal.kind).toBe('event');
    expect(hasStatus()).toBe(true);

    act(() => publishAppEvent(noteAdded));
    expect(getBridgeSnapshot().engineState?.currentStep?.goal.kind).toBe('project');
    expect(hasStatus()).toBe(true);

    act(() => addTwoMelodyNotes());
    expect(getBridgeSnapshot().engineState?.currentStep?.goal.kind).toBe('exercise');
    expect(hasStatus()).toBe(true);
  });

  /** 基礎コース最後の basic-4 を完了させる(最終ステップは初期テンポで達成済み)。 */
  function finishLastBasicLesson(): void {
    const last = getLessonById('basic-4')!.steps.length - 1;
    writeSaved('basic-4', { currentStep: last });
    act(() => startLesson('basic-4'));
    expect(getBridgeSnapshot().engineState?.status).toBe('completed');
    render(<LessonRunner />);
  }

  const markCompleted = (...lessonIds: string[]) => {
    for (const id of lessonIds) {
      writeSaved(id, {
        status: 'completed',
        currentStep: getLessonById(id)!.steps.length - 1,
      });
    }
  };

  it.each<[string, string[]]>([
    ['すべて未開始', []],
    ['1つ未完了', ['basic-1', 'basic-2']],
  ])('ほかのレッスンが%sなら「すべて完了」を出さない', (_label, done) => {
    markCompleted(...done);
    finishLastBasicLesson();
    expect(container.textContent).not.toContain('すべて完了');
  });

  it('コースの全レッスンが完了していれば「すべて完了」を出す', () => {
    markCompleted('basic-1', 'basic-2', 'basic-3');
    finishLastBasicLesson();
    expect(container.textContent).toContain('すべて完了');
  });

  it('次のレッスンがあるうちは「すべて完了」を出さない', () => {
    markCompleted('basic-1', 'basic-2', 'basic-4');
    // basic-3 は最終ステップ(並べ替え演習)に正解して完了させる。
    const steps = getLessonById('basic-3')!.steps;
    writeSaved('basic-3', { currentStep: steps.length - 1 });
    act(() => startLesson('basic-3'));
    const exercise = steps.at(-1)!.exercise!;
    act(() => {
      answerExercise(
        exercise.kind === 'multipleChoice'
          ? { kind: 'multipleChoice', selectedIndex: exercise.correctIndex }
          : { kind: 'orderChoices', orderedIndices: exercise.correctOrder },
      );
    });
    expect(getBridgeSnapshot().engineState?.status).toBe('completed');
    render(<LessonRunner />);
    expect(container.textContent).not.toContain('すべて完了');
  });

  function startAtStepTwo(): void {
    act(() => startLesson('basic-1', { restart: true }));
    act(() => publishAppEvent(noteAdded));
    render(<LessonRunner />);
    expect(stepIndex()).toBe(1);
  }

  const clickRestart = () => {
    const button = buttonIn(container, '最初からやり直す');
    expect(button).toBeDefined();
    act(() => button!.click());
  };

  it('やり直しは確認を挟み、取り消すと何も変わらない', () => {
    startAtStepTwo();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const before = rawSaved('basic-1');
    clickRestart();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(stepIndex()).toBe(1);
    expect(rawSaved('basic-1')).toBe(before);
  });

  it('やり直しを確認すると step 1 に戻る', () => {
    startAtStepTwo();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    clickRestart();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(stepIndex()).toBe(0);
    expect(container.textContent).toContain('ステップ 1 / 3');
    expect(saved('basic-1')).toMatchObject({ currentStep: 0, status: 'inProgress' });
  });

  it('完了後のやり直し操作には確認を挟まない', () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    finishLastBasicLesson();
    const button = buttonIn(container, '最初からやり直す');
    if (button) act(() => button.click());
    expect(confirm).not.toHaveBeenCalled();
  });

  it('mismatch 時は role="alert" に「いまの曲で続ける」とやり直しボタンを出す', async () => {
    const { b } = await leaveLessonOnProjectA();
    act(() => startLesson('basic-1'));
    render(<LessonRunner />);

    const alert = mismatchAlert();
    expect(alert).toBeDefined();
    expect(buttonIn(alert!, 'いまの曲で続ける')).toBeDefined();
    expect(buttonIn(alert!, 'やり直')).toBeDefined();

    act(() => buttonIn(alert!, 'いまの曲で続ける')!.click());
    await flush();
    expect(mismatchAlert()).toBeUndefined();
    expect(mismatch()).toBeNull();
    expect(stepIndex()).toBe(1);
    expect(saved('basic-1').projectId).toBe(b);
  });

  it('mismatch バーのやり直しで step 1 から現在の曲でやり直す', async () => {
    const { b } = await leaveLessonOnProjectA();
    act(() => startLesson('basic-1'));
    render(<LessonRunner />);
    vi.spyOn(window, 'confirm').mockReturnValue(true);

    const button = buttonIn(mismatchAlert()!, 'やり直');
    act(() => button!.click());
    await flush();

    expect(mismatch()).toBeNull();
    expect(stepIndex()).toBe(0);
    expect(saved('basic-1')).toMatchObject({ projectId: b, currentStep: 0 });
  });
});
