import { useCallback, useState } from 'react';
import { areRendererStorageWritesFenced } from '../../platform/rendererStorageFence';

export type PanelLayoutState = Readonly<{
  leftCollapsed: boolean;
  rightCollapsed: boolean;
  leftWidth: number;
  rightWidth: number;
}>;

export const PANEL_LAYOUT_STORAGE_KEY = 'cts.panelLayout';

export const LEFT_PANEL_BOUNDS = { min: 196, max: 340, default: 236 } as const;
export const RIGHT_PANEL_BOUNDS = { min: 256, max: 420, default: 296 } as const;
export const PANEL_RESIZE_STEP = 16;

export const DEFAULT_PANEL_LAYOUT: PanelLayoutState = {
  leftCollapsed: false,
  rightCollapsed: false,
  leftWidth: LEFT_PANEL_BOUNDS.default,
  rightWidth: RIGHT_PANEL_BOUNDS.default,
};

export function clampPanelWidth(side: 'left' | 'right', value: number): number {
  const bounds = side === 'left' ? LEFT_PANEL_BOUNDS : RIGHT_PANEL_BOUNDS;
  if (!Number.isFinite(value)) return bounds.default;
  return Math.round(Math.min(bounds.max, Math.max(bounds.min, value)));
}

export function parsePanelLayout(raw: string | null): PanelLayoutState {
  if (!raw) return DEFAULT_PANEL_LAYOUT;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return DEFAULT_PANEL_LAYOUT;
    const record = parsed as Record<string, unknown>;
    return {
      leftCollapsed: record.leftCollapsed === true,
      rightCollapsed: record.rightCollapsed === true,
      leftWidth:
        typeof record.leftWidth === 'number'
          ? clampPanelWidth('left', record.leftWidth)
          : DEFAULT_PANEL_LAYOUT.leftWidth,
      rightWidth:
        typeof record.rightWidth === 'number'
          ? clampPanelWidth('right', record.rightWidth)
          : DEFAULT_PANEL_LAYOUT.rightWidth,
    };
  } catch {
    return DEFAULT_PANEL_LAYOUT;
  }
}

function getStorage(): Storage | null {
  try {
    if (typeof localStorage !== 'undefined') return localStorage;
  } catch {
    // Sandboxed contexts may disallow localStorage access.
  }
  return null;
}

export function loadPanelLayout(): PanelLayoutState {
  const storage = getStorage();
  if (!storage) return DEFAULT_PANEL_LAYOUT;
  try {
    return parsePanelLayout(storage.getItem(PANEL_LAYOUT_STORAGE_KEY));
  } catch {
    return DEFAULT_PANEL_LAYOUT;
  }
}

function persistPanelLayout(layout: PanelLayoutState): void {
  if (areRendererStorageWritesFenced()) return;
  const storage = getStorage();
  try {
    storage?.setItem(PANEL_LAYOUT_STORAGE_KEY, JSON.stringify(layout));
  } catch {
    // Best-effort persistence.
  }
}

export function usePanelLayout() {
  const [layout, setLayout] = useState<PanelLayoutState>(() => loadPanelLayout());

  const update = useCallback((updater: (prev: PanelLayoutState) => PanelLayoutState) => {
    setLayout((prev) => {
      const next = updater(prev);
      persistPanelLayout(next);
      return next;
    });
  }, []);

  const toggleLeft = useCallback(() => {
    update((prev) => ({ ...prev, leftCollapsed: !prev.leftCollapsed }));
  }, [update]);

  const toggleRight = useCallback(() => {
    update((prev) => ({ ...prev, rightCollapsed: !prev.rightCollapsed }));
  }, [update]);

  const expandRight = useCallback(() => {
    update((prev) => (prev.rightCollapsed ? { ...prev, rightCollapsed: false } : prev));
  }, [update]);

  const setLeftWidth = useCallback(
    (width: number) => {
      update((prev) => ({ ...prev, leftWidth: clampPanelWidth('left', width) }));
    },
    [update],
  );

  const setRightWidth = useCallback(
    (width: number) => {
      update((prev) => ({ ...prev, rightWidth: clampPanelWidth('right', width) }));
    },
    [update],
  );

  const stepLeftWidth = useCallback(
    (delta: number) => {
      update((prev) => ({
        ...prev,
        leftWidth: clampPanelWidth('left', prev.leftWidth + delta),
      }));
    },
    [update],
  );

  const stepRightWidth = useCallback(
    (delta: number) => {
      update((prev) => ({
        ...prev,
        rightWidth: clampPanelWidth('right', prev.rightWidth + delta),
      }));
    },
    [update],
  );

  return {
    layout,
    toggleLeft,
    toggleRight,
    expandRight,
    setLeftWidth,
    setRightWidth,
    stepLeftWidth,
    stepRightWidth,
  };
}
