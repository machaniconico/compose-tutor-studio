// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CONTROLLER_LANE_BOUNDS,
  DEFAULT_PANEL_LAYOUT,
  LEFT_PANEL_BOUNDS,
  MIXER_PANEL_BOUNDS,
  PANEL_LAYOUT_STORAGE_KEY,
  RIGHT_PANEL_BOUNDS,
  clampControllerLaneHeight,
  clampMixerHeight,
  clampPanelWidth,
  loadPanelLayout,
  parsePanelLayout,
} from '../src/features/common/usePanelLayout';
import {
  __resetRendererStorageFenceForTest,
  fenceRendererStorageWrites,
} from '../src/platform/rendererStorageFence';

describe('usePanelLayout helpers', () => {
  beforeEach(() => {
    localStorage.clear();
    __resetRendererStorageFenceForTest();
  });

  afterEach(() => {
    __resetRendererStorageFenceForTest();
  });

  it('clamps panel widths and mixer height within safe bounds', () => {
    expect(clampPanelWidth('left', 50)).toBe(LEFT_PANEL_BOUNDS.min);
    expect(clampPanelWidth('left', 999)).toBe(LEFT_PANEL_BOUNDS.max);
    expect(clampPanelWidth('left', Number.NaN)).toBe(LEFT_PANEL_BOUNDS.default);
    expect(clampPanelWidth('right', 100)).toBe(RIGHT_PANEL_BOUNDS.min);
    expect(clampPanelWidth('right', 800)).toBe(RIGHT_PANEL_BOUNDS.max);
    expect(clampMixerHeight(20)).toBe(MIXER_PANEL_BOUNDS.min);
    expect(clampMixerHeight(999)).toBe(MIXER_PANEL_BOUNDS.max);
    expect(clampMixerHeight(Number.NaN)).toBe(MIXER_PANEL_BOUNDS.default);
    expect(clampControllerLaneHeight(10)).toBe(CONTROLLER_LANE_BOUNDS.min);
    expect(clampControllerLaneHeight(999)).toBe(CONTROLLER_LANE_BOUNDS.max);
    expect(clampControllerLaneHeight(Number.NaN)).toBe(CONTROLLER_LANE_BOUNDS.default);
  });

  it('parses malformed storage safely and clamps out-of-range dimensions', () => {
    expect(parsePanelLayout(null)).toEqual(DEFAULT_PANEL_LAYOUT);
    expect(parsePanelLayout('invalid')).toEqual(DEFAULT_PANEL_LAYOUT);
    expect(
      parsePanelLayout(
        JSON.stringify({
          leftCollapsed: true,
          rightCollapsed: false,
          leftWidth: 10,
          rightWidth: 900,
          mixerHeight: 900,
          controllerLaneHeight: 900,
        }),
      ),
    ).toEqual({
      leftCollapsed: true,
      rightCollapsed: false,
      leftWidth: LEFT_PANEL_BOUNDS.min,
      rightWidth: RIGHT_PANEL_BOUNDS.max,
      mixerHeight: MIXER_PANEL_BOUNDS.max,
      controllerLaneHeight: CONTROLLER_LANE_BOUNDS.max,
    });
  });

  it('loads persisted panel layout from localStorage', () => {
    localStorage.setItem(
      PANEL_LAYOUT_STORAGE_KEY,
      JSON.stringify({
        leftCollapsed: false,
        rightCollapsed: true,
        leftWidth: 260,
        rightWidth: 320,
        mixerHeight: 280,
        controllerLaneHeight: 120,
      }),
    );
    expect(loadPanelLayout()).toEqual({
      leftCollapsed: false,
      rightCollapsed: true,
      leftWidth: 260,
      rightWidth: 320,
      mixerHeight: 280,
      controllerLaneHeight: 120,
    });
  });

  it('does not throw when storage writes are fenced', () => {
    fenceRendererStorageWrites();
    expect(loadPanelLayout()).toEqual(DEFAULT_PANEL_LAYOUT);
  });

  it('keeps .app-shell desktop grid-template-columns bound to CSS panel width variables', () => {
    const stylesCss = readFileSync(resolve(__dirname, '../src/styles.css'), 'utf8');
    const matches = [...stylesCss.matchAll(/\.app-shell\s*\{[^}]*grid-template-columns:\s*([^;]+);/g)].map(
      (match) => (match[1] ?? '').trim(),
    );
    const desktopColumns = matches.filter((value) => value !== 'minmax(0, 1fr)');
    expect(desktopColumns.length).toBeGreaterThanOrEqual(2);
    for (const columns of desktopColumns) {
      expect(columns).toContain('--left-panel-col');
      expect(columns).toContain('--right-panel-col');
    }
  });
});
