import { useEffect, useSyncExternalStore } from 'react';
import { useStore } from '../../state/store';
import type { MidiLearnTarget } from '../input/midiLearn';
import {
  armMidiLearn, cancelMidiLearnArm, getMidiLearnSnapshot, subscribeMidiLearn, unbindMidiLearnTarget,
} from '../input/midiLearnStore';

export function MidiLearnPanel() {
  const tracks = useStore(s => s.project.tracks);
  const selectedId = useStore(s => s.editor.selectedTrackId);
  const busy = useStore(s => s.midiRecordingActive || s.audioRecordingOperationId !== null
    || s.automationRecording.ownership !== null || s.projectOperationBusy);
  const { armedTarget, bindings } = useSyncExternalStore(
    subscribeMidiLearn, getMidiLearnSnapshot, getMidiLearnSnapshot,
  );
  useEffect(() => cancelMidiLearnArm, [selectedId, busy]);
  const selected = tracks.find(t => t.id === selectedId && t.type !== 'master');
  const master = tracks.find(t => t.type === 'master');
  const targets: MidiLearnTarget[] = [];
  if (selected) targets.push(
    { kind: 'track-volume', trackId: selected.id },
    { kind: 'track-pan', trackId: selected.id },
  );
  if (master) targets.push({ kind: 'master-volume', trackId: master.id });

  function label(target: MidiLearnTarget) {
    if (target.kind === 'master-volume') return 'マスター音量';
    const name = tracks.find(t => t.id === target.trackId)?.name ?? '削除済み';
    return name + (target.kind === 'track-pan' ? ' パン' : ' 音量');
  }

  return (
    <section className="midi-learn">
      <strong>MIDI Learn（ツマミ割り当て）</strong>
      <p aria-live="polite">{busy ? '録音や操作が終わるまでお待ちください。'
        : armedTarget ? `${label(armedTarget)}に使うツマミを動かしてください。`
        : '割り当てたい項目を選び、機器のツマミを動かします。設定は今回だけ有効です。'}</p>
      {targets.map(target => (
        <div key={target.kind}>
          <span>{label(target)}</span>
          {armedTarget?.kind === target.kind && armedTarget.trackId === target.trackId
            ? <button type="button" onClick={cancelMidiLearnArm}>キャンセル</button>
            : <button type="button" disabled={busy} aria-label={`${label(target)} 割り当て待機`}
                onClick={() => armMidiLearn(target)}>割り当て待機</button>}
        </div>
      ))}
      <div aria-live="polite">
        {!bindings.length && <span>割り当てなし</span>}
        {bindings.map(({ channel, ccNumber, target }) => (
          <div key={`${channel}:${ccNumber}`}>
            <span>Ch {channel + 1} CC {ccNumber} → {label(target)}</span>
            <button type="button" aria-label={`${label(target)} 解除`}
              onClick={() => unbindMidiLearnTarget(target)}>解除</button>
          </div>
        ))}
      </div>
    </section>
  );
}
