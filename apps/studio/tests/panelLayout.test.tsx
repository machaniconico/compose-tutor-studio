// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_PANEL_LAYOUT,
  LEFT_PANEL_BOUNDS,
  PANEL_LAYOUT_STORAGE_KEY,
  RIGHT_PANEL_BOUNDS,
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

  it('clamps panel widths within safe bounds', () => {
    expect(clampPanelWidth('left', 50)).toBe(LEFT_PANEL_BOUNDS.min);
    expect(clampPanelWidth('left', 999)).toBe(LEFT_PANEL_BOUNDS.max);
    expect(clampPanelWidth('left', Number.NaN)).toBe(LEFT_PANEL_BOUNDS.default);
    expect(clampPanelWidth('right', 100)).toBe(RIGHT_PANEL_BOUNDS.min);
    expect(clampPanelWidth('right', 800)).toBe(RIGHT_PANEL_BOUNDS.max);
  });

  it('parses malformed storage safely and clamps out-of-range widths', () => {
    expect(parsePanelLayout(null)).toEqual(DEFAULT_PANEL_LAYOUT);
    expect(parsePanelLayout('invalid')).toEqual(DEFAULT_PANEL_LAYOUT);
    expect(
      parsePanelLayout(
        JSON.stringify({
          leftCollapsed: true,
          rightCollapsed: false,
          leftWidth: 10,
          rightWidth: 900,
        }),
      ),
    ).toEqual({
      leftCollapsed: true,
      rightCollapsed: false,
      leftWidth: LEFT_PANEL_BOUNDS.min,
      rightWidth: RIGHT_PANEL_BOUNDS.max,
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
      }),
    );
    expect(loadPanelLayout()).toEqual({
      leftCollapsed: false,
      rightCollapsed: true,
      leftWidth: 260,
      rightWidth: 320,
    });
  });

  it('does not throw when storage writes are fenced', () => {
    fenceRendererStorageWrites();
    expect(loadPanelLayout()).toEqual(DEFAULT_PANEL_LAYOUT);
  });
});
