import { useCallback, useState } from 'react';
import { areRendererStorageWritesFenced } from '../../platform/rendererStorageFence';

export type PanelLayoutState = Readonly<{
  leftCollapsed: boolean;
  rightCollapsed: boolean;
  leftWidth: number;
  rightWidth: number;
  mixerHeight: number | null;
  controllerLaneHeight: number | null;
}>;

export const PANEL_LAYOUT_STORAGE_KEY = 'cts.panelLayout';

export const LEFT_PANEL_BOUNDS = { min: 196, max: 340, default: 236 } as const;
export const RIGHT_PANEL_BOUNDS = { min: 256, max: 420, default: 296 } as const;
export const MIXER_PANEL_BOUNDS = { min: 96, max: 520, default: 216 } as const;
export const CONTROLLER_LANE_BOUNDS = { min: 64, max: 260, default: 64 } as const;
export const PANEL_RESIZE_STEP = 16;

export const DEFAULT_PANEL_LAYOUT: PanelLayoutState = {
  leftCollapsed: false,
  rightCollapsed: false,
  leftWidth: LEFT_PANEL_BOUNDS.default,
  rightWidth: RIGHT_PANEL_BOUNDS.default,
  mixerHeight: null,
  controllerLaneHeight: null,
};

export function clampPanelWidth(side: 'left' | 'right', value: number): number {
  const bounds = side === 'left' ? LEFT_PANEL_BOUNDS : RIGHT_PANEL_BOUNDS;
  if (!Number.isFinite(value)) return bounds.default;
  return Math.round(Math.min(bounds.max, Math.max(bounds.min, value)));
}

export function clampMixerHeight(value: number): number {
  if (!Number.isFinite(value)) return MIXER_PANEL_BOUNDS.default;
  return Math.round(Math.min(MIXER_PANEL_BOUNDS.max, Math.max(MIXER_PANEL_BOUNDS.min, value)));
}

export function clampControllerLaneHeight(value: number): number {
  if (!Number.isFinite(value)) return CONTROLLER_LANE_BOUNDS.default;
  return Math.round(
    Math.min(CONTROLLER_LANE_BOUNDS.max, Math.max(CONTROLLER_LANE_BOUNDS.min, value)),
  );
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
      mixerHeight:
        typeof record.mixerHeight === 'number' && Number.isFinite(record.mixerHeight)
          ? clampMixerHeight(record.mixerHeight)
          : null,
      controllerLaneHeight:
        typeof record.controllerLaneHeight === 'number' &&
        Number.isFinite(record.controllerLaneHeight)
          ? clampControllerLaneHeight(record.controllerLaneHeight)
          : null,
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

export type WorkspacePresetId = 'focus' | 'learn' | 'mix';

export type WorkspacePresetSpec = Readonly<{
  id: WorkspacePresetId;
  labelJa: string;
  subLabelJa: string;
  apply: (prev: PanelLayoutState) => PanelLayoutState;
}>;

export const MIX_PRESET_MIXER_HEIGHT = 340;
/** ミキサーがこの高さ以上なら「ミックス」とみなす(ドラッグの小さなずれは許す)。 */
const MIX_PRESET_MIN_DETECT_HEIGHT = 300;

// プリセットは開閉とミキサー高さだけを変える。手で調整した左右の幅は触らない。
export const WORKSPACE_PRESETS: readonly WorkspacePresetSpec[] = [
  {
    id: 'focus',
    labelJa: '集中',
    subLabelJa: '書く',
    apply: (prev) => ({
      ...prev,
      leftCollapsed: true,
      rightCollapsed: true,
      mixerHeight: MIXER_PANEL_BOUNDS.min,
    }),
  },
  {
    id: 'learn',
    labelJa: '学習',
    subLabelJa: '学ぶ',
    apply: (prev) => ({ ...prev, leftCollapsed: false, rightCollapsed: false, mixerHeight: null }),
  },
  {
    id: 'mix',
    labelJa: 'ミックス',
    subLabelJa: '整える',
    apply: (prev) => ({
      ...prev,
      leftCollapsed: false,
      rightCollapsed: true,
      mixerHeight: clampMixerHeight(MIX_PRESET_MIXER_HEIGHT),
    }),
  },
];

/** 保存するのはレイアウトの値だけで、どのプリセットかは毎回ここで導く。手で調整した状態は null。 */
export function detectActivePreset(layout: PanelLayoutState): WorkspacePresetId | null {
  const { leftCollapsed, rightCollapsed, mixerHeight } = layout;
  if (leftCollapsed && rightCollapsed && mixerHeight === MIXER_PANEL_BOUNDS.min) return 'focus';
  if (!leftCollapsed && rightCollapsed && (mixerHeight ?? 0) >= MIX_PRESET_MIN_DETECT_HEIGHT) {
    return 'mix';
  }
  if (!leftCollapsed && !rightCollapsed && mixerHeight === null) return 'learn';
  return null;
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

  const setMixerHeight = useCallback(
    (height: number) => {
      update((prev) => ({ ...prev, mixerHeight: clampMixerHeight(height) }));
    },
    [update],
  );

  const stepMixerHeight = useCallback(
    (delta: number, fallbackCurrent?: number) => {
      update((prev) => {
        const base = prev.mixerHeight ?? fallbackCurrent ?? MIXER_PANEL_BOUNDS.default;
        return { ...prev, mixerHeight: clampMixerHeight(base + delta) };
      });
    },
    [update],
  );

  const resetMixerHeight = useCallback(() => {
    update((prev) => (prev.mixerHeight === null ? prev : { ...prev, mixerHeight: null }));
  }, [update]);

  const setControllerLaneHeight = useCallback(
    (height: number) => {
      update((prev) => ({ ...prev, controllerLaneHeight: clampControllerLaneHeight(height) }));
    },
    [update],
  );

  const stepControllerLaneHeight = useCallback(
    (delta: number) => {
      update((prev) => ({
        ...prev,
        controllerLaneHeight: clampControllerLaneHeight(
          (prev.controllerLaneHeight ?? CONTROLLER_LANE_BOUNDS.default) + delta,
        ),
      }));
    },
    [update],
  );

  const resetControllerLaneHeight = useCallback(() => {
    update((prev) =>
      prev.controllerLaneHeight === null ? prev : { ...prev, controllerLaneHeight: null },
    );
  }, [update]);

  const applyPreset = useCallback(
    (id: WorkspacePresetId) => {
      const preset = WORKSPACE_PRESETS.find((candidate) => candidate.id === id);
      if (preset) update(preset.apply);
    },
    [update],
  );

  return {
    layout,
    activePreset: detectActivePreset(layout),
    applyPreset,
    toggleLeft,
    toggleRight,
    expandRight,
    setLeftWidth,
    setRightWidth,
    stepLeftWidth,
    stepRightWidth,
    setMixerHeight,
    stepMixerHeight,
    resetMixerHeight,
    setControllerLaneHeight,
    stepControllerLaneHeight,
    resetControllerLaneHeight,
  };
}
