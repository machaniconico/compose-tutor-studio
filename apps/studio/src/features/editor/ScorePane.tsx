import { beginAudioAssetActivity } from '../../platform/audioAssetActivity';
import { useStore } from '../../state/store';
import { pushToast } from '../../state/tutorialBridgeStore';
import { studioRuntime } from '../../platform/runtime';
import { DeferredFeature, type DeferredFeatureLoader } from '../common/DeferredFeature';
import type { ScoreViewProps } from '../score/ScoreView';

const loadScoreView: DeferredFeatureLoader<ScoreViewProps> = () =>
  import('../score/ScoreView').then((module) => ({ default: module.ScoreView }));

async function exportMusicXml(trackId: string | undefined): Promise<void> {
  const { project } = useStore.getState();
  const release = beginAudioAssetActivity('export');
  try {
    const [{ exportProjectToMusicXml }, { downloadBlobAndWaitForHandoff, safeFileStem }] =
      await Promise.all([import('../export/exportMusicXml'), import('../export/download')]);
    await downloadBlobAndWaitForHandoff(
      new Blob([exportProjectToMusicXml(project, trackId)], {
        type: 'application/vnd.recordare.musicxml+xml',
      }),
      `${safeFileStem(project.title)}.musicxml`,
    );
    pushToast('MusicXML（楽譜ファイル）を書き出しました。', 'success');
  } catch {
    pushToast('MusicXMLを書き出せませんでした。もう一度お試しください。', 'error');
  } finally {
    release();
  }
}

function printScore(): void {
  try {
    if (typeof window === 'undefined' || typeof window.print !== 'function') {
      pushToast('この環境では楽譜を印刷できません。ブラウザ版でお試しください。', 'error');
      return;
    }
    window.print();
  } catch {
    pushToast('楽譜を印刷できませんでした。もう一度お試しください。', 'error');
  }
}

/** ピアノロールタブの「楽譜」表示。選択中が楽器でなければ最初の楽器トラックを使う。 */
export function ScorePane() {
  const project = useStore((s) => s.project);
  const selectedTrackId = useStore((s) => s.editor.selectedTrackId);
  const instruments = project.tracks.filter((track) => track.type === 'instrument');
  const trackId =
    instruments.find((track) => track.id === selectedTrackId)?.id ?? instruments[0]?.id;
  // デスクトップ版には MusicXML 用の保存コマンドがないので、ボタンを出さない。
  const canExport = studioRuntime.kind !== 'native';

  return (
    <>
      <DeferredFeature
        load={loadScoreView}
        componentProps={{
          project,
          ...(trackId ? { trackId } : {}),
          ...(trackId ? { onPrintScore: printScore } : {}),
          ...(canExport ? { onExportMusicXml: () => void exportMusicXml(trackId) } : {}),
        }}
        loadingLabel="五線譜ビューを読み込み中…"
        errorLabel="五線譜ビューを読み込めませんでした。アプリを再読み込みしてください。"
      />
      {canExport ? null : (
        <p className="empty-hint">MusicXMLの書き出しは、いまはブラウザ版で使えます。</p>
      )}
    </>
  );
}
