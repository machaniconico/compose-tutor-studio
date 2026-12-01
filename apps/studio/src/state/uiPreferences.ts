import { useSyncExternalStore } from 'react';
import { areRendererStorageWritesFenced } from '../platform/rendererStorageFence';

export type UiTheme = 'dark' | 'light' | 'high-contrast';
export type UiFontScale = 'standard' | 'large' | 'xlarge';
export type UiDensityMode = 'standard' | 'simple';

export type UiPreferences = Readonly<{
  theme: UiTheme;
  fontScale: UiFontScale;
  densityMode: UiDensityMode;
}>;

export const UI_PREFERENCES_STORAGE_KEY = 'cts.uiPrefs';

export const DEFAULT_UI_PREFERENCES: UiPreferences = {
  theme: 'dark',
  fontScale: 'standard',
  densityMode: 'standard',
};

const VALID_THEMES: readonly UiTheme[] = ['dark', 'light', 'high-contrast'];
const VALID_FONT_SCALES: readonly UiFontScale[] = ['standard', 'large', 'xlarge'];
const VALID_DENSITY_MODES: readonly UiDensityMode[] = ['standard', 'simple'];

function isValidTheme(value: unknown): value is UiTheme {
  return typeof value === 'string' && VALID_THEMES.includes(value as UiTheme);
}

function isValidFontScale(value: unknown): value is UiFontScale {
  return typeof value === 'string' && VALID_FONT_SCALES.includes(value as UiFontScale);
}

function isValidDensityMode(value: unknown): value is UiDensityMode {
  return typeof value === 'string' && VALID_DENSITY_MODES.includes(value as UiDensityMode);
}

function getStorage(): Storage | null {
  try {
    if (typeof localStorage !== 'undefined') return localStorage;
  } catch {
    // Sandboxed contexts may disallow localStorage access.
  }
  return null;
}

/** Parse untrusted storage JSON into validated UI preferences. */
export function parseUiPreferences(raw: string | null): UiPreferences {
  if (!raw) return DEFAULT_UI_PREFERENCES;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return DEFAULT_UI_PREFERENCES;
    const record = parsed as Record<string, unknown>;
    return {
      theme: isValidTheme(record.theme) ? record.theme : DEFAULT_UI_PREFERENCES.theme,
      fontScale: isValidFontScale(record.fontScale)
        ? record.fontScale
        : DEFAULT_UI_PREFERENCES.fontScale,
      densityMode: isValidDensityMode(record.densityMode)
        ? record.densityMode
        : DEFAULT_UI_PREFERENCES.densityMode,
    };
  } catch {
    return DEFAULT_UI_PREFERENCES;
  }
}

export function loadUiPreferences(): UiPreferences {
  const storage = getStorage();
  if (!storage) return DEFAULT_UI_PREFERENCES;
  try {
    return parseUiPreferences(storage.getItem(UI_PREFERENCES_STORAGE_KEY));
  } catch {
    return DEFAULT_UI_PREFERENCES;
  }
}

export function applyUiPreferencesToDocument(
  prefs: UiPreferences,
  root: HTMLElement | null = typeof document !== 'undefined' ? document.documentElement : null,
): void {
  if (!root) return;
  root.dataset.theme = prefs.theme;
  root.dataset.fontScale = prefs.fontScale;
  root.dataset.density = prefs.densityMode;
}

let currentPreferences: UiPreferences = loadUiPreferences();
const listeners = new Set<() => void>();

function emitChange(): void {
  for (const listener of listeners) listener();
}

export function getUiPreferences(): UiPreferences {
  return currentPreferences;
}

export function setUiPreferences(patch: Partial<UiPreferences>): UiPreferences {
  const next: UiPreferences = {
    theme: isValidTheme(patch.theme) ? patch.theme : currentPreferences.theme,
    fontScale: isValidFontScale(patch.fontScale)
      ? patch.fontScale
      : currentPreferences.fontScale,
    densityMode: isValidDensityMode(patch.densityMode)
      ? patch.densityMode
      : currentPreferences.densityMode,
  };
  currentPreferences = next;
  applyUiPreferencesToDocument(next);

  if (!areRendererStorageWritesFenced()) {
    const storage = getStorage();
    try {
      storage?.setItem(UI_PREFERENCES_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Best-effort persistence.
    }
  }

  emitChange();
  return next;
}

export function resetUiPreferencesForTests(): void {
  currentPreferences = DEFAULT_UI_PREFERENCES;
  applyUiPreferencesToDocument(DEFAULT_UI_PREFERENCES);
  emitChange();
}

export function subscribeUiPreferences(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useUiPreferences(): UiPreferences {
  return useSyncExternalStore(
    subscribeUiPreferences,
    getUiPreferences,
    () => DEFAULT_UI_PREFERENCES,
  );
}
