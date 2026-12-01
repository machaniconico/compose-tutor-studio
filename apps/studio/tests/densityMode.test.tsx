// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DisplayPreferencesSection } from '../src/features/projectMenu/ProjectMenuContent';
import {
  getUiPreferences,
  resetUiPreferencesForTests,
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
