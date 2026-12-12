// 録音中はコード進行テンプレートの試聴を止める(録音に試聴音や曲の停止が混ざらないように)。
import type { StoreState } from '../../state/store';

export const AUDITION_BLOCKED_REASON = '録音中は試聴できません。録音を終えてからお試しください。';

export function isTemplateAuditionBlocked(
  state: Pick<StoreState, 'audioRecordingOperationId' | 'midiRecordingActive' | 'automationRecording'>,
): boolean {
  return (
    state.audioRecordingOperationId !== null ||
    state.midiRecordingActive ||
    state.automationRecording.ownership !== null ||
    state.automationRecording.passActive
  );
}
