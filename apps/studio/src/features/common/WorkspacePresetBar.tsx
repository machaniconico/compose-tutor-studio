import { WORKSPACE_PRESETS, type WorkspacePresetId } from './usePanelLayout';
import './workspacePresetBar.css';

type WorkspacePresetBarProps = {
  /** null = 手で調整した状態。どのボタンも押されていない。 */
  activePreset: WorkspacePresetId | null;
  onApply: (id: WorkspacePresetId) => void;
};

/** デスクトップ幅だけで出す「集中 / 学習 / ミックス」の切替(900px 以下は CSS で隠す)。 */
export function WorkspacePresetBar({ activePreset, onApply }: WorkspacePresetBarProps) {
  return (
    <div className="workspace-preset" role="group" aria-label="画面レイアウト切替">
      {WORKSPACE_PRESETS.map((preset, index) => (
        <button
          key={preset.id}
          type="button"
          className="workspace-preset__button"
          aria-pressed={activePreset === preset.id}
          aria-keyshortcuts={`Control+Shift+${index + 1} Meta+Shift+${index + 1}`}
          title={`${preset.labelJa}（${preset.subLabelJa}）レイアウト — Ctrl/⌘+Shift+${index + 1}`}
          onClick={() => onApply(preset.id)}
        >
          {preset.labelJa}
        </button>
      ))}
    </div>
  );
}
