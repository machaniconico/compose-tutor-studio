// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TransportDensityToggle } from '../src/features/transport/TransportBar';
import { useStore } from '../src/state/store';
import { StatusHintBar } from '../src/features/common/StatusHintBar';
import {
  getUiPreferences,
  resetUiPreferencesForTests,
  setUiPreferences,
  UI_PREFERENCES_STORAGE_KEY,
} from '../src/state/uiPreferences';

describe('StatusHintBar density toggle', () => {
  beforeEach(() => {
    localStorage.clear();
    resetUiPreferencesForTests();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    resetUiPreferencesForTests();
  });

  it('shows the current mode and switches it with one click', async () => {
    const user = userEvent.setup();
    render(<StatusHintBar />);

    const toggle = screen.getByRole('button', { name: '標準表示' });
    expect(toggle.getAttribute('aria-pressed')).toBe('false');

    await user.click(toggle);
    expect(toggle.textContent).toBe('かんたん表示');
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(getUiPreferences().densityMode).toBe('simple');
    expect(document.documentElement.dataset.density).toBe('simple');
    expect(localStorage.getItem(UI_PREFERENCES_STORAGE_KEY)).toContain('"densityMode":"simple"');

    await user.click(toggle);
    expect(toggle.textContent).toBe('標準表示');
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(getUiPreferences().densityMode).toBe('standard');
    expect(document.documentElement.dataset.density).toBe('standard');
  });

  it('follows a mode change made from another screen', () => {
    render(<StatusHintBar />);

    act(() => {
      setUiPreferences({ densityMode: 'simple' });
    });

    expect(
      screen.getByRole('button', { name: 'かんたん表示' }).getAttribute('aria-pressed'),
    ).toBe('true');
  });

  it('writes the hint without em-dashes', () => {
    render(<StatusHintBar />);

    const emDash = '—';
    expect(screen.getByRole('region', { name: '操作ヒント' }).textContent).not.toContain(emDash);
    expect(screen.queryByRole('contentinfo')).toBeNull();
  });
});

describe('TransportBar narrow-width density toggle', () => {
  beforeEach(() => {
    localStorage.clear();
    resetUiPreferencesForTests();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    resetUiPreferencesForTests();
  });

  it('switches densityMode and keeps aria-pressed in sync', async () => {
    const user = userEvent.setup();
    render(<TransportDensityToggle />);

    const toggle = screen.getByRole('button', { name: /表示モード切り替え/ });
    expect(toggle.classList.contains('transport-bar__density-btn')).toBe(true);
    expect(toggle.getAttribute('aria-pressed')).toBe('false');

    await user.click(toggle);
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(getUiPreferences().densityMode).toBe('simple');

    await user.click(toggle);
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(getUiPreferences().densityMode).toBe('standard');
  });
});

describe('StatusHintBar scale snap hint', () => {
  afterEach(() => {
    cleanup();
    useStore.getState().setScale('major');
    useStore.getState().setKey('C');
    useStore.getState().setActiveView('pianoRoll');
  });

  it('shows the key with a beginner-friendly scale label', () => {
    useStore.getState().setKey('C');
    useStore.getState().setScale('naturalMinor');
    useStore.getState().setActiveView('pianoRoll');
    if (!useStore.getState().editor.scaleSnap) useStore.getState().toggleScaleSnap();
    render(<StatusHintBar />);

    const text = screen.getByRole('region', { name: '操作ヒント' }).textContent ?? '';
    expect(text).toContain(
      'スケールスナップON（Cマイナー）：音階に合わせて、音の高さを自動調整します。',
    );
    if (useStore.getState().editor.scaleSnap) useStore.getState().toggleScaleSnap();
  });
});
