import type { ReactNode } from 'react';
import { useStore, type EditorView } from '../../state/store';
import { setUiPreferences, useUiPreferences } from '../../state/uiPreferences';

export const SCALE_LABELS: Record<string, string> = {
  major: 'メジャー',
  minor: 'マイナー',
  naturalMinor: 'マイナー',
  harmonicMinor: 'ハーモニックマイナー',
  melodicMinor: 'メロディックマイナー',
  majorPentatonic: 'メジャーペンタトニック',
  minorPentatonic: 'マイナーペンタトニック',
  blues: 'ブルース',
};

function hintForEditorView(
  view: EditorView,
  opts: { scaleSnap: boolean; selectedNoteCount: number; keyName: string; scaleName: string },
): string {
  switch (view) {
    case 'pianoRoll':
      if (opts.selectedNoteCount > 0) {
        return `${opts.selectedNoteCount}個の音を選択中：ドラッグで移動 / Alt+ドラッグで複製 / Shiftで自由配置 / Deleteで削除`;
      }
      const scaleLabel = SCALE_LABELS[opts.scaleName] ?? opts.scaleName;
      return opts.scaleSnap
        ? `スケールスナップON（${opts.keyName}${scaleLabel}）：音階に合わせて、音の高さを自動調整します。Ctrl+ホイールで横ズーム / Alt+ホイールで縦ズーム`
        : 'ダブルクリック（または「鉛筆」ツールで単クリック）で音を追加。Ctrl+ホイールで横ズーム / 境界ドラッグで領域調整';
    case 'drums':
      return 'マスをクリックしてリズムを打ち込みます。テンプレートから定番ビートをすぐ試せます。';
    case 'arranger':
      return 'クリップをドラッグして曲の構成を並べ替えられます。ルーラーをドラッグするとループ範囲を設定できます。';
    case 'automation':
      return '音量やパンの時間変化を描けます。再生中にフェーダーを動かして記録（Touch / Latch）も可能です。';
    case 'tempoMap':
      return '曲の途中でテンポや拍子を切り替えられます。初心者向けには固定テンポのまま制作するのがおすすめです。';
    case 'comping':
      return '録音した複数のテイクから良い区間だけを選んで 1 本にまとめられます。';
    default:
      return 'Spaceで再生・停止 / Ctrl+Kで機能や用語を検索できます。';
  }
}

export function StatusHintBar({ workspaceControl }: { workspaceControl?: ReactNode } = {}) {
  const activeView = useStore((s) => s.editor.activeView);
  const scaleSnap = useStore((s) => s.editor.scaleSnap);
  const selectedNoteCount = useStore((s) => s.editor.selectedNoteIds.length);
  const keyName = useStore((s) => s.project.key);
  const scaleName = useStore((s) => s.project.scale);
  const { densityMode, toolGuidePopup = true } = useUiPreferences();
  const isSimple = densityMode === 'simple';

  const hint = hintForEditorView(activeView, {
    scaleSnap,
    selectedNoteCount,
    keyName,
    scaleName,
  });

  return (
    <div className="status-hint-bar" role="region" aria-label="操作ヒント">
      <span className="status-hint-bar__text">{hint}</span>
      <span className="status-hint-bar__keys" aria-hidden="true">
        Space: 再生 / Ctrl+S: 保存 / Ctrl+K: 検索 / ?: 一覧
      </span>
      {workspaceControl}
      <button
        type="button"
        className="status-hint-bar__guide"
        aria-label="操作ガイド"
        aria-pressed={toolGuidePopup}
        onClick={() => setUiPreferences({ toolGuidePopup: !toolGuidePopup })}
      >
        操作ガイド {toolGuidePopup ? 'ON' : 'OFF'}
      </button>
      <button
        type="button"
        className="status-hint-bar__density"
        aria-pressed={isSimple}
        title={isSimple
          ? 'クリックすると、すべての機能が見える標準表示に切り替わります'
          : 'クリックすると、よく使う機能だけのかんたん表示に切り替わります'}
        onClick={() => setUiPreferences({ densityMode: isSimple ? 'standard' : 'simple' })}
      >
        {isSimple ? 'かんたん表示' : '標準表示'}
      </button>
    </div>
  );
}
