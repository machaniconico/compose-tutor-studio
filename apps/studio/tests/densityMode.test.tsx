// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { EditorArea } from '../src/features/editor/EditorArea';
import { useStore } from '../src/state/store';
import { DisplayPreferencesSection } from '../src/features/projectMenu/ProjectMenuContent';
import {
  getUiPreferences,
  resetUiPreferencesForTests,
  setUiPreferences,
} from '../src/state/uiPreferences';

describe('DisplayPreferencesSection density mode', () => {
  beforeEach(() => {
    localStorage.clear();
    resetUiPreferencesForTests();
  });

  afterEach(() => {
    resetUiPreferencesForTests();
  });

  it('toggles between standard and simple density modes and updates document dataset', async () => {
    const user = userEvent.setup();
    render(<DisplayPreferencesSection />);

    const standardBtn = screen.getByRole('button', { name: '標準表示' });
    const simpleBtn = screen.getByRole('button', { name: 'かんたん表示' });
    expect(standardBtn.getAttribute('aria-pressed')).toBe('true');
    expect(simpleBtn.getAttribute('aria-pressed')).toBe('false');

    await user.click(simpleBtn);
    expect(getUiPreferences().densityMode).toBe('simple');
    expect(document.documentElement.dataset.density).toBe('simple');
    expect(simpleBtn.getAttribute('aria-pressed')).toBe('true');

    await user.click(standardBtn);
    expect(getUiPreferences().densityMode).toBe('standard');
    expect(document.documentElement.dataset.density).toBe('standard');
  });
});

describe('EditorArea simple density tabs', () => {
  beforeEach(() => {
    localStorage.clear();
    resetUiPreferencesForTests();
    useStore.getState().setActiveView('pianoRoll');
  });

  afterEach(() => {
    cleanup();
    resetUiPreferencesForTests();
    useStore.getState().setActiveView('pianoRoll');
  });

  it('keeps arrow-key navigation inside the three simple tabs', () => {
    setUiPreferences({ densityMode: 'simple' });
    render(<EditorArea />);

    const tabs = screen.getAllByRole('tab').map((tab) => tab.id);
    expect(tabs).toEqual(['editor-tab-pianoRoll', 'editor-tab-drums', 'editor-tab-arranger']);

    const arranger = screen.getByRole('tab', { name: 'アレンジ' });
    fireEvent.click(arranger);
    fireEvent.keyDown(arranger, { key: 'ArrowRight' });
    expect(useStore.getState().editor.activeView).toBe('pianoRoll');
    expect(document.activeElement?.id).toBe('editor-tab-pianoRoll');
  });

  it('moves away from a hidden tab when switching to simple density', () => {
    useStore.getState().setActiveView('automation');
    render(<EditorArea />);
    expect(useStore.getState().editor.activeView).toBe('automation');

    act(() => {
      setUiPreferences({ densityMode: 'simple' });
    });
    expect(useStore.getState().editor.activeView).toBe('pianoRoll');
  });

  it('keeps an advanced tab the user explicitly opens while in simple density', () => {
    setUiPreferences({ densityMode: 'simple' });
    render(<EditorArea />);

    act(() => {
      useStore.getState().setActiveView('automation');
    });

    expect(useStore.getState().editor.activeView).toBe('automation');
    const tab = screen.getByRole('tab', { name: 'オートメーション' });
    expect(tab.id).toBe('editor-tab-automation');
    expect(tab.getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByRole('tab', { name: 'テンポ / 拍子' })).toBeNull();
    expect(screen.queryByRole('tab', { name: 'テイク編集' })).toBeNull();
  });
});
