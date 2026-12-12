// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProject, decodeProject } from '@cts/project-model';
import { getScalePitchClasses } from '@cts/theory-engine';

const preview = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const state = { active: null as string | null };
  const set = (id: string | null) => {
    state.active = id;
    listeners.forEach((listener) => listener());
  };
  return {
    state,
    start: vi.fn((id: string, _project: unknown, _symbols: unknown) => {
      set(id);
      return true;
    }),
    stop: vi.fn(() => set(null)),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
});

vi.mock('../src/audio/progressionPreview', () => ({
  previewChordProgression: preview.start,
  stopProgressionPreview: preview.stop,
  subscribeProgressionPreview: preview.subscribe,
  getActiveProgressionPreviewId: () => preview.state.active,
}));

import { resumeSavedProject, startTemplateProject } from '../src/App';
import { ChordLane } from '../src/features/chordTrack/ChordLane';
import { OnboardingOverlay } from '../src/features/onboarding/OnboardingOverlay';
import {
  STARTER_TEMPLATES,
  buildStarterProject,
  getStarterTemplate,
} from '../src/features/onboarding/starterTemplates';
import {
  __resetRendererStorageFenceForTest,
  fenceRendererStorageWrites,
} from '../src/platform/rendererStorageFence';
import { useStore } from '../src/state/store';
import { installLocalStorage } from './localStorageStub';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const original = useStore.getState();
let container: HTMLDivElement;
let root: Root;

// jsdom には Web Locks がない。ないと保存が必ず失敗するので、素通しの代わりを置く。
Object.defineProperty(navigator, 'locks', {
  configurable: true,
  value: {
    request: (_name: string, _options: unknown, callback: () => unknown) =>
      Promise.resolve(callback()),
  },
});

beforeEach(() => {
  installLocalStorage();
  __resetRendererStorageFenceForTest();
  preview.state.active = null;
  preview.start.mockClear();
  preview.stop.mockClear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useStore.setState({
    savedProjects: original.savedProjects,
    transport: original.transport,
    replaceProject: original.replaceProject,
    loadProjectById: original.loadProjectById,
    saveToLocalStorage: original.saveToLocalStorage,
  });
});

type OverlayProps = Parameters<typeof OnboardingOverlay>[0];

function render(overrides: Partial<OverlayProps> = {}) {
  const props: OverlayProps = {
    open: true,
    onClose: vi.fn(),
    onLessonStarted: vi.fn(async () => true),
    lessonStartPending: false,
    lessonStartError: null,
    onResumeLatestProject: vi.fn(async () => true),
    onCreateFromTemplate: vi.fn(async () => true),
    ...overrides,
  };
  act(() => root.render(<OnboardingOverlay {...props} />));
  return props;
}

function button(name: string): HTMLButtonElement {
  const found = Array.from(container.querySelectorAll('button')).find(
    (el) => (el.getAttribute('aria-label') ?? el.textContent ?? '').trim() === name,
  );
  if (!found) throw new Error(`button not found: ${name}`);
  return found;
}

async function click(name: string): Promise<void> {
  await act(async () => button(name).click());
}

function summary(id: string, title: string, updatedAt: string) {
  return { status: 'ready' as const, id, title, updatedAt, recovered: false, branches: [] };
}

describe('starter templates', () => {
  it.each(STARTER_TEMPLATES)('$id builds a valid project in its own key and tempo', (spec) => {
    const project = buildStarterProject(spec);
    expect(decodeProject(project).ok).toBe(true);
    expect(project).toMatchObject({
      key: spec.key,
      scale: spec.scale,
      bpm: spec.bpm,
      lengthBars: spec.lengthBars,
    });
    expect(project.tempoMap[0]?.bpm).toBe(spec.bpm);
    expect(project.chordTrack).toHaveLength(spec.symbols.length > 0 ? spec.lengthBars : 0);

    const scale = new Set(getScalePitchClasses(spec.key, spec.scale));
    for (const chord of project.chordTrack) {
      expect(chord.notes.length).toBeGreaterThan(0);
      expect(chord.notes.every((pc) => scale.has(pc as number))).toBe(true);
    }
    const bass = project.tracks.find((t) => t.role === 'learning.bass')?.clips[0]?.notes ?? [];
    expect(bass.length > 0).toBe(spec.symbols.length > 0);
  });

  it('creates independent projects on every call', () => {
    const spec = getStarterTemplate('bgm-8bar');
    expect(buildStarterProject(spec).id).not.toBe(buildStarterProject(spec).id);
  });
});

describe('start screen', () => {
  it('offers tutorial and templates without nesting buttons', () => {
    render();
    expect(button('最初の1曲を作る')).toBeTruthy();
    expect(button('あとで')).toBeTruthy();
    expect(container.querySelector('button button')).toBeNull();
    for (const spec of STARTER_TEMPLATES) expect(button(`${spec.title}で始める`)).toBeTruthy();
    expect(() => button('白紙から作るを試聴')).toThrow();
  });

  it('resumes another saved song, and only closes when the latest is already open', async () => {
    useStore.setState({
      savedProjects: [
        summary('older', '古い曲', '2026-01-01T00:00:00.000Z'),
        summary('newer', '新しい曲A', '2026-02-01T00:00:00.000Z'),
      ],
    });
    const props = render();
    // jsdom はレイアウトがないので、初期フォーカス先は属性の付いた最初の要素で確かめる。
    expect(container.querySelector('[data-modal-initial-focus]')?.textContent).toBe(
      '前回の続きを開く：新しい曲A',
    );
    await click('前回の続きを開く：新しい曲A');
    expect(props.onResumeLatestProject).toHaveBeenCalledWith('newer');
    expect(localStorage.getItem('cts.onboarded')).toBe('1');

    act(() =>
      useStore.setState({
        savedProjects: [
          summary(useStore.getState().project.id, 'いまの曲', '2026-03-01T00:00:00.000Z'),
        ],
      }),
    );
    await click(`いまの曲の編集を続ける（${useStore.getState().project.title}）`);
    expect(props.onClose).toHaveBeenCalledOnce();
    expect(props.onResumeLatestProject).toHaveBeenCalledOnce();
  });

  it('auditions with the template key and tempo, and toggles off', async () => {
    render();
    await click('Lo-fi Loopを試聴');
    expect(preview.start).toHaveBeenCalledWith(
      'starter:lofi-loop',
      expect.objectContaining({ key: 'A', bpm: 82 }),
      ['Am7', 'Dm7', 'G7', 'Cmaj7'],
    );
    expect(button('Lo-fi Loopを試聴').getAttribute('aria-pressed')).toBe('true');
    await click('Lo-fi Loopを試聴');
    expect(preview.state.active).toBeNull();
    expect(preview.start).toHaveBeenCalledOnce();
  });

  const stoppers: [string, () => void | Promise<void>][] = [
    ['window blur', () => act(() => void window.dispatchEvent(new Event('blur')))],
    [
      'Escape',
      () =>
        act(() => {
          container
            .querySelector('[role="dialog"]')!
            .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        }),
    ],
    ['あとで', () => click('あとで')],
    ['tutorial', () => click('最初の1曲を作る')],
    ['template', () => click('白紙から作るで始める')],
    ['closing the dialog', () => void render({ open: false })],
    ['unmount', () => act(() => root.render(null))],
    [
      'transport start',
      () =>
        act(() =>
          useStore.setState((s) => ({ transport: { ...s.transport, phase: 'playing' } })),
        ),
    ],
  ];

  it.each(stoppers)('stops the audition on %s', async (_label, trigger) => {
    render();
    await click('Game Jingleを試聴');
    expect(preview.state.active).toBe('starter:game-jingle');
    await trigger();
    expect(preview.state.active).toBeNull();
  });

  it('blocks every action while a handoff is running and shows its error', async () => {
    const props = render({ busyAction: 'template:blank', actionError: '失敗しました' });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('失敗しました');
    expect(button('白紙から作るで始める').disabled).toBe(true);
    expect(button('あとで').disabled).toBe(true);
    await click('最初の1曲を作る');
    expect(props.onLessonStarted).not.toHaveBeenCalled();
  });
});

describe('template audition while recording', () => {
  type State = ReturnType<typeof useStore.getState>;
  const recordings: [string, (s: State) => Partial<State>][] = [
    ['audio', () => ({ audioRecordingOperationId: 1 })],
    ['MIDI', () => ({ midiRecordingActive: true })],
    [
      'automation',
      (s) => ({
        automationRecording: {
          ...s.automationRecording,
          passActive: true,
          ownership: {
            projectId: s.project.id,
          } as NonNullable<State['automationRecording']['ownership']>,
        },
      }),
    ],
  ];
  const idle = () => ({
    audioRecordingOperationId: original.audioRecordingOperationId,
    midiRecordingActive: original.midiRecordingActive,
    automationRecording: original.automationRecording,
    stop: original.stop,
  });
  afterEach(() => act(() => useStore.setState(idle())));

  const surfaces: [string, () => Promise<HTMLButtonElement>][] = [
    [
      'start screen',
      async () => {
        render();
        return container.querySelector<HTMLButtonElement>('.onboarding__template-audition')!;
      },
    ],
    [
      'chord lane',
      async () => {
        act(() => root.render(<ChordLane />));
        await click('進行テンプレート');
        return container.querySelector<HTMLButtonElement>('.template-menu__preview')!;
      },
    ],
  ];

  describe.each(surfaces)('%s', (_surface, mount) => {
    it.each(recordings)('disables the button with a reason during %s recording', async (_kind, patch) => {
      const audition = await mount();
      act(() => useStore.setState(patch));
      expect(audition.disabled).toBe(true);
      expect(audition.title).toContain('録音中は試聴できません');
      expect(audition.getAttribute('aria-label')).toContain('録音中は試聴できません');
    });

    it.each(recordings)(
      'neither stops the song nor starts a preview if %s recording began before re-render',
      async (_kind, patch) => {
        const stop = vi.fn();
        useStore.setState((s) => ({ stop, transport: { ...s.transport, phase: 'playing' } }));
        const audition = await mount();
        act(() => {
          useStore.setState(patch);
          preview.stop.mockClear();
          // まだ再描画されていないので、ハンドラ側のガードだけが頼り。
          expect(audition.disabled).toBe(false);
          audition.click();
          expect(preview.stop).not.toHaveBeenCalled();
        });
        expect(stop).not.toHaveBeenCalled();
        expect(preview.start).not.toHaveBeenCalled();
      },
    );

    it.each(recordings)('ends a running audition when %s recording starts', async (_kind, patch) => {
      const audition = await mount();
      await act(async () => audition.click());
      expect(preview.state.active).not.toBeNull();
      act(() => useStore.setState(patch));
      expect(preview.state.active).toBeNull();
    });
  });
});

describe('project switch guards', () => {
  it('keeps the current song when its unsaved edits cannot be saved', async () => {
    await act(async () => {
      expect(await useStore.getState().createNewProject('守る曲')).toBe(true);
    });
    const protectedId = useStore.getState().project.id;
    act(() => {
      useStore.getState().applyProjectChange((p) => ({ ...p, title: '未保存の変更' }));
    });
    const storage = localStorage;
    const setItem = storage.setItem;
    storage.setItem = () => {
      throw new DOMException('full', 'QuotaExceededError');
    };

    const result = await startTemplateProject('rock-sketch');

    expect(result).toEqual({ ok: false, retryProjectId: null });
    expect(useStore.getState().project.id).toBe(protectedId);
    expect(useStore.getState().project.title).toBe('未保存の変更');
    expect(useStore.getState().saveState.failure).toBe('quota-exceeded');

    // 保存できる状態に戻し、後続のテストへ未保存分を残さない。
    storage.setItem = setItem;
    await act(async () => {
      expect(await useStore.getState().saveToLocalStorage()).toBe(true);
    });
  });

  it('activates and saves a template project', async () => {
    const result = await startTemplateProject('game-jingle');
    expect(result).toEqual({ ok: true, retryProjectId: null });
    expect(useStore.getState().project.title).toBe('Game Jingle');
    expect(useStore.getState().saveState.phase).toBe('saved');
  });

  it('re-saves the same project on retry instead of creating another', async () => {
    const project = createEmptyProject({ title: 'retry' });
    const replaceProject = vi.fn(async () => true);
    const saveToLocalStorage = vi.fn(async () => false);
    useStore.setState((s) => ({
      project,
      replaceProject,
      saveToLocalStorage,
      saveState: { ...s.saveState, phase: 'error', projectId: project.id },
    }));

    await expect(startTemplateProject('blank', project.id)).resolves.toEqual({
      ok: false,
      retryProjectId: project.id,
    });
    expect(saveToLocalStorage).toHaveBeenCalledOnce();
    expect(replaceProject).not.toHaveBeenCalled();
  });

  it('refuses to switch after storage writes are fenced', async () => {
    const replaceProject = vi.fn(async () => true);
    const loadProjectById = vi.fn(async () => true);
    useStore.setState({ replaceProject, loadProjectById });
    fenceRendererStorageWrites();

    expect((await startTemplateProject('blank')).ok).toBe(false);
    expect(await resumeSavedProject('other')).toBe(false);
    expect(replaceProject).not.toHaveBeenCalled();
    expect(loadProjectById).not.toHaveBeenCalled();
  });

  it('reports a failed resume', async () => {
    useStore.setState({ loadProjectById: vi.fn(async () => false) });
    await expect(resumeSavedProject('missing')).resolves.toBe(false);
  });
});
