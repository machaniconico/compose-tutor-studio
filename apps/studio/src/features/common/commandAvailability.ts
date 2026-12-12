// commandSearch(用語辞書を含む遅延チャンク)に依存させない。App からも静的に読むため。
import type { QuickCommandId } from './commandSearch';

export type CommandAvailabilityContext = Readonly<{
  canUndo: boolean;
  canRedo: boolean;
  hasChords: boolean;
  hasBassTarget: boolean;
  hasInstrumentTrack: boolean;
  /** 表現レーンを出せる MIDI クリップ(選択中か楽器トラック上)があるか。 */
  hasMidiClip: boolean;
  projectOperationBusy: boolean;
  /** オーディオ録音または MIDI 録音の実行中(store の audioRecordingOperationId / midiRecordingActive と一致)。 */
  isRecording: boolean;
  /** オーディオ録音中のみ true。toggleMetronome は MIDI 録音中は拒否されない。 */
  isAudioRecording: boolean;
}>;

/** 実行不可の理由を返す。実行可能な場合は null を返す。 */
export function getCommandDisabledReason(
  id: QuickCommandId,
  ctx: CommandAvailabilityContext,
): string | null {
  if (ctx.projectOperationBusy && id.startsWith('action:')) {
    return 'プロジェクト処理中のため現在実行できません';
  }
  switch (id) {
    case 'action:undo':
      if (ctx.isRecording) return '録音中は元に戻せません';
      return ctx.canUndo ? null : '元に戻せる操作がまだありません';
    case 'action:redo':
      if (ctx.isRecording) return '録音中はやり直せません';
      return ctx.canRedo ? null : 'やり直せる操作がありません';
    case 'action:toggleLoop':
      return ctx.isRecording ? '録音中はループを切り替えられません' : null;
    case 'action:toggleMetronome':
      return ctx.isAudioRecording ? '録音中はメトロノームを切り替えられません' : null;
    case 'action:generateBass':
      if (ctx.isRecording) return '録音中はベースを自動生成できません';
      if (!ctx.hasChords) return '先にコードレーンへコードを配置してください';
      return ctx.hasBassTarget ? null : 'ベーストラック（MIDIクリップ）が見つかりません';
    case 'action:applyProgression':
      return ctx.isRecording ? '録音中はコード進行を配置できません' : null;
    case 'action:humToMelody':
      return ctx.isRecording ? '録音中は鼻歌変換を開始できません' : null;
    case 'view:score':
      return ctx.hasInstrumentTrack ? null : '五線譜を表示できる楽器（MIDI）トラックがありません';
    case 'view:controllerLane':
      return ctx.hasMidiClip ? null : '先に楽器トラックへMIDIクリップを用意してください';
    default:
      return null;
  }
}
