// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_UI_PREFERENCES,
  UI_PREFERENCES_STORAGE_KEY,
  applyUiPreferencesToDocument,
  getUiPreferences,
  loadUiPreferences,
  parseUiPreferences,
  resetUiPreferencesForTests,
  resolveEffectiveTheme,
  setUiPreferences,
} from '../src/state/uiPreferences';
import {
  __resetRendererStorageFenceForTest,
  fenceRendererStorageWrites,
} from '../src/platform/rendererStorageFence';

describe('uiPreferences', () => {
  beforeEach(() => {
    localStorage.clear();
    __resetRendererStorageFenceForTest();
    resetUiPreferencesForTests();
  });

  afterEach(() => {
    __resetRendererStorageFenceForTest();
    resetUiPreferencesForTests();
  });

  it('falls back to defaults for missing or malformed storage values', () => {
    expect(parseUiPreferences(null)).toEqual(DEFAULT_UI_PREFERENCES);
    expect(parseUiPreferences('not-json')).toEqual(DEFAULT_UI_PREFERENCES);
    expect(
      parseUiPreferences(JSON.stringify({ theme: 'neon', fontScale: 'giant', densityMode: 'x' })),
    ).toEqual(DEFAULT_UI_PREFERENCES);
  });

  it('persists valid preferences and updates document dataset attributes', () => {
    const updated = setUiPreferences({
      theme: 'light',
      fontScale: 'large',
      densityMode: 'simple',
    });

    expect(updated).toEqual({
      theme: 'light',
      fontScale: 'large',
      densityMode: 'simple',
    });
    expect(getUiPreferences()).toEqual(updated);
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(document.documentElement.dataset.fontScale).toBe('large');
    expect(document.documentElement.dataset.density).toBe('simple');
    expect(loadUiPreferences()).toEqual(updated);
  });

  it('respects renderer storage write fence when saving preferences', () => {
    fenceRendererStorageWrites();
    setUiPreferences({ theme: 'high-contrast' });

    expect(getUiPreferences().theme).toBe('high-contrast');
    expect(localStorage.getItem(UI_PREFERENCES_STORAGE_KEY)).toBeNull();
  });

  it('applies dataset attributes to a provided root element', () => {
    const root = document.createElement('div');
    applyUiPreferencesToDocument(
      { theme: 'high-contrast', fontScale: 'xlarge', densityMode: 'standard' },
      root,
    );
    expect(root.dataset.theme).toBe('high-contrast');
    expect(root.dataset.fontScale).toBe('xlarge');
    expect(root.dataset.density).toBe('standard');
  });

  it('resolves system theme against prefers-contrast and prefers-color-scheme', () => {
    expect(
      resolveEffectiveTheme('system', (q) => ({
        matches: q === '(prefers-contrast: more)',
      })),
    ).toBe('high-contrast');
    expect(
      resolveEffectiveTheme('system', (q) => ({
        matches: q === '(prefers-color-scheme: light)',
      })),
    ).toBe('light');
    expect(resolveEffectiveTheme('system', () => ({ matches: false }))).toBe('dark');
    expect(resolveEffectiveTheme('light', () => ({ matches: false }))).toBe('light');
  });
});
