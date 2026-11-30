import { DeferredFeature, type DeferredFeatureLoader } from '../common/DeferredFeature';
import type { AudioTrackRecordingDialogProps } from './AudioTrackRecordingDialog';

const loadAudioTrackRecordingDialog: DeferredFeatureLoader<AudioTrackRecordingDialogProps> = () =>
  import('./AudioTrackRecordingDialog').then((mod) => ({
    default: mod.AudioTrackRecordingDialog,
  }));

export function LazyAudioTrackRecordingDialog(props: AudioTrackRecordingDialogProps) {
  return (
    <DeferredFeature
      load={loadAudioTrackRecordingDialog}
      componentProps={props}
      loadingLabel="録音画面を読み込み中…"
      errorLabel="録音画面を読み込めませんでした。"
    />
  );
}
