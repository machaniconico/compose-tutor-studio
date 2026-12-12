// @vitest-environment jsdom
import { act, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { App } from '../src/App';
import { matchShortcut } from '../src/features/common/keymap';
import {
  MIXER_PANEL_BOUNDS,
  PANEL_LAYOUT_STORAGE_KEY,
  detectActivePreset,
  usePanelLayout,
} from '../src/features/common/usePanelLayout';
import { registerDialog } from '../src/features/common/dialogState';
import { resetPcKeyboardMode, setPcKeyboardPlaying } from '../src/features/input/pcKeyboardMode';
import {
  __resetRendererStorageFenceForTest,
  fenceRendererStorageWrites,
} from '../src/platform/rendererStorageFence';
import { useStore } from '../src/state/store';
import { installLocalStorage } from './localStorageStub';

beforeEach(() => {
  installLocalStorage();
  localStorage.setItem('cts.onboarded', '1');
  __resetRendererStorageFenceForTest();
  resetPcKeyboardMode();
});

afterEach(() => {
  __resetRendererStorageFenceForTest();
  resetPcKeyboardMode();
});

const stored = () => JSON.parse(localStorage.getItem(PANEL_LAYOUT_STORAGE_KEY) ?? 'null');

describe('usePanelLayout presets', () => {
  it('moves panels and mixer for each preset and keeps hand-set widths', () => {
    const { result } = renderHook(() => usePanelLayout());
    expect(result.current.activePreset).toBe('learn');
    act(() => {
      result.current.setLeftWidth(300);
      result.current.setRightWidth(280);
    });

    act(() => result.current.applyPreset('focus'));
    expect(result.current.layout).toMatchObject({
      leftCollapsed: true,
      rightCollapsed: true,
      mixerHeight: MIXER_PANEL_BOUNDS.min,
      leftWidth: 300,
      rightWidth: 280,
    });
    expect(result.current.activePreset).toBe('focus');

    act(() => result.current.applyPreset('mix'));
    expect(result.current.layout).toMatchObject({
      leftCollapsed: false,
      rightCollapsed: true,
      mixerHeight: 340,
    });
    expect(result.current.activePreset).toBe('mix');

    act(() => result.current.applyPreset('learn'));
    expect(result.current.layout).toMatchObject({
      leftCollapsed: false,
      rightCollapsed: false,
      mixerHeight: null,
      leftWidth: 300,
      rightWidth: 280,
    });
    expect(stored()).toEqual(result.current.layout);
  });

  it('reports no preset after a manual change and derives it from stored values', () => {
    const { result } = renderHook(() => usePanelLayout());
    act(() => result.current.applyPreset('focus'));
    act(() => result.current.toggleRight());
    expect(result.current.activePreset).toBeNull();
    expect(detectActivePreset(stored())).toBeNull();
  });

  it('does not write while renderer storage writes are fenced', () => {
    const { result } = renderHook(() => usePanelLayout());
    fenceRendererStorageWrites();
    act(() => result.current.applyPreset('focus'));
    expect(localStorage.getItem(PANEL_LAYOUT_STORAGE_KEY)).toBeNull();
  });
});

describe('preset shortcuts', () => {
  const chord = (digit: number, key: string) => ({
    key,
    code: `Digit${digit}`,
    ctrlKey: true,
    shiftKey: true,
    metaKey: false,
    altKey: false,
  });

  it('matches by physical digit on JIS and US layouts', () => {
    for (const [digit, keys, action] of [
      [1, ['!', '1'], 'applyPresetFocus'],
      [2, ['"', '@'], 'applyPresetLearn'],
      [3, ['#'], 'applyPresetMix'],
    ] as const) {
      for (const key of keys) {
        expect(matchShortcut(chord(digit, key), 'global', false)).toBe(action);
      }
    }
  });

  it('ignores the numpad, AltGr, IME composition and text fields', () => {
    const base = chord(1, '!');
    expect(matchShortcut({ ...base, key: '1', code: 'Numpad1' }, 'global', false)).toBeNull();
    expect(matchShortcut({ ...base, altKey: true }, 'global', false)).toBeNull();
    expect(matchShortcut({ ...base, isComposing: true }, 'global', false)).toBeNull();
    expect(matchShortcut({ ...base, keyCode: 229 }, 'global', false)).toBeNull();
    const input = document.createElement('input');
    const editable = document.createElement('div');
    editable.setAttribute('contenteditable', 'true');
    for (const target of [input, editable]) {
      expect(matchShortcut({ ...base, target }, 'global', false)).toBeNull();
    }
  });

  const press = (digit: number) => fireEvent.keyDown(window, chord(digit, '!'));
  const pressed = (name: string) =>
    within(screen.getByRole('group', { name: '画面レイアウト切替' }))
      .getByRole('button', { name })
      .getAttribute('aria-pressed');

  it('switches layouts in the app and stays off behind modals and PC-keyboard play', () => {
    // jsdom の platform は mac ではないので Ctrl を使う。
    render(<App />);
    expect(pressed('学習')).toBe('true');
    press(1);
    expect(pressed('集中')).toBe('true');
    expect(document.querySelector('.app-shell')!.classList.contains('is-left-collapsed')).toBe(true);
    const expandRequests = useStore.getState().editor.mixerExpandedRequest ?? 0;
    press(3);
    expect(pressed('ミックス')).toBe('true');
    expect(useStore.getState().editor.mixerExpandedRequest).toBeGreaterThan(expandRequests);

    const registration = registerDialog();
    press(1);
    expect(pressed('ミックス')).toBe('true');
    registration.unregister();

    const modal = document.createElement('div');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    document.body.append(modal);
    press(1);
    expect(pressed('ミックス')).toBe('true');
    modal.remove();

    act(() => setPcKeyboardPlaying(true));
    press(1);
    expect(pressed('ミックス')).toBe('true');
    act(() => setPcKeyboardPlaying(false));

    fireEvent.click(screen.getByRole('button', { name: '集中' }));
    expect(pressed('集中')).toBe('true');
  });

  it('shows the selected track and its M / S state on the collapsed left rail', () => {
    render(<App />);
    const track = useStore.getState().project.tracks.find((t) => t.type === 'instrument')!;
    act(() => useStore.getState().selectTrack(track.id));
    fireEvent.click(screen.getByRole('button', { name: '集中' }));
    const rail = () => document.querySelector<HTMLElement>('.panel-rail__track-summary')!;

    expect(rail().querySelector('.panel-rail__track-name')!.textContent).toBe(track.name);
    expect(rail().querySelector('.panel-rail__badge')).toBeNull();

    act(() => {
      useStore.getState().toggleMute(track.id);
      useStore.getState().toggleSolo(track.id);
    });
    expect(rail().querySelector('.panel-rail__badge--mute')!.textContent).toBe('M');
    expect(rail().querySelector('.panel-rail__badge--solo')!.textContent).toBe('S');
    expect(rail().getAttribute('aria-label')).toBe(
      `選択中トラック: ${track.name}（ミュート中・ソロ中）`,
    );

    act(() => useStore.getState().selectTrack(null));
    expect(rail().querySelector('.panel-rail__track-name')!.textContent).toBe('—');

    const project = useStore.getState().project;
    act(() => useStore.setState({ project: { ...project, tracks: [] } }));
    expect(rail().getAttribute('aria-label')).toBe('選択中トラック: なし');
    act(() => useStore.setState({ project }));
  });
});
