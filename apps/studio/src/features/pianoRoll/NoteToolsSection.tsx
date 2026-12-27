import { useState } from 'react';
import { useStore } from '../../state/store';
import {
  invertSelectedNotesPitch,
  joinSelectedNotes,
  legatoSelectedNotes,
  rampSelectedVelocity,
  reverseSelectedNotes,
  scaleSelectedNotesTime,
  setSelectedNotesFixedLength,
  splitSelectedNotesAtPlayhead,
  staccatoSelectedNotes,
  strumSelectedNotes,
} from '../../state/noteToolActions';
import type { NoteEditResult } from '../../state/noteEditActions';

type Props = {
  clipId: string;
  noteIds: readonly string[];
  onAnnounce: (message: string) => void;
};

const FIXED_LENGTHS = [
  { label: '1/16', beats: 0.25 },
  { label: '1/8', beats: 0.5 },
  { label: '1/4', beats: 1 },
  { label: '1/2', beats: 2 },
  { label: '4拍', beats: 4 },
];

/** 音の長さ・つなぎ・分割・強さの変化。「ゆらぎ…」のポップオーバー内に置く(ツールバーに幅がないため)。 */
export function NoteToolsSection({ clipId, noteIds, onAnnounce }: Props) {
  const [from, setFrom] = useState(40);
  const [to, setTo] = useState(110);
  const [lengthIndex, setLengthIndex] = useState(0);
  const [strumStep, setStrumStep] = useState(30);
  const [strumDirection, setStrumDirection] = useState<'up' | 'down'>('up');
  const recording = useStore((state) => state.audioRecordingOperationId !== null || state.midiRecordingActive);
  const idle = recording || noteIds.length === 0;
  const show = (result: NoteEditResult): void => onAnnounce(result.ok ? result.message : result.reason);

  return (
    <div role="group" aria-label="ノート操作" className="pr__note-tools">
      <div className="pr__note-tools-grid">
        <button type="button" disabled={idle} title="選んだ音を、次の音の始まりまでのばします" onClick={() => show(legatoSelectedNotes(clipId, noteIds))}>
          なめらかにつなぐ
        </button>
        <button type="button" disabled={idle} title="選んだ音の長さを半分にして、歯切れよくします" onClick={() => show(staccatoSelectedNotes(clipId, noteIds))}>
          短く切る
        </button>
        <button type="button" disabled={idle} title="同じ高さで隣り合う音を 1 つにします" onClick={() => show(joinSelectedNotes(clipId, noteIds))}>
          1 つにつなげる
        </button>
        <button type="button" disabled={idle} title="再生ヘッドの位置で、選んだ音を 2 つに分けます" onClick={() => show(splitSelectedNotesAtPlayhead(clipId, noteIds))}>
          再生位置で分ける
        </button>
      </div>
      <div className="pr__note-tools-ramp">
        <label className="pr__field">
          <span>強さ はじめ</span>
          <input
            type="number"
            min={1}
            max={127}
            step={1}
            value={from}
            aria-label="強さの変化のはじめ"
            onChange={(event) => setFrom(event.currentTarget.valueAsNumber)}
          />
        </label>
        <label className="pr__field">
          <span>おわり</span>
          <input
            type="number"
            min={1}
            max={127}
            step={1}
            value={to}
            aria-label="強さの変化のおわり"
            onChange={(event) => setTo(event.currentTarget.valueAsNumber)}
          />
        </label>
        <button type="button" disabled={idle} title="最初の音から最後の音へ、強さを少しずつ変えます" onClick={() => show(rampSelectedVelocity(clipId, noteIds, from, to))}>
          強さを少しずつ変える
        </button>
      </div>
      <div role="group" aria-label="高度変換" className="pr__note-tools pr__note-tools-advanced">
        <strong>高度変換</strong>
        <div className="pr__note-tools-ramp">
          <label className="pr__field">
            <span>音の長さ</span>
            <select
              aria-label="そろえる音の長さ"
              disabled={idle}
              value={lengthIndex}
              onChange={(event) => setLengthIndex(event.currentTarget.selectedIndex)}
            >
              {FIXED_LENGTHS.map(({ label }, index) => <option key={label} value={index}>{label}</option>)}
            </select>
          </label>
          <button type="button" disabled={idle} onClick={() => show(setSelectedNotesFixedLength(clipId, noteIds, FIXED_LENGTHS[lengthIndex]!.beats))}>
            長さをそろえる
          </button>
        </div>
        <div className="pr__note-tools-grid">
          <button type="button" disabled={idle} onClick={() => show(scaleSelectedNotesTime(clipId, noteIds, 0.5))}>
            倍速 (0.5x)
          </button>
          <button type="button" disabled={idle} onClick={() => show(scaleSelectedNotesTime(clipId, noteIds, 2))}>
            半速 (2x)
          </button>
          <button type="button" disabled={idle} onClick={() => show(reverseSelectedNotes(clipId, noteIds))}>
            並びを反転
          </button>
          <button type="button" disabled={idle} onClick={() => show(invertSelectedNotesPitch(clipId, noteIds))}>
            高さを反転
          </button>
        </div>
        <div className="pr__note-tools-ramp">
          <label className="pr__field">
            <span>ずれ幅</span>
            <select
              aria-label="ストラムのずれ幅"
              disabled={idle}
              value={strumStep}
              onChange={(event) => setStrumStep(Number(event.currentTarget.value))}
            >
              <option value={15}>15 ティック</option>
              <option value={30}>30 ティック</option>
              <option value={60}>60 ティック</option>
            </select>
          </label>
          <label className="pr__field">
            <span>方向</span>
            <select
              aria-label="ストラムの方向"
              disabled={idle}
              value={strumDirection}
              onChange={(event) => setStrumDirection(event.currentTarget.value === 'down' ? 'down' : 'up')}
            >
              <option value="up">下→上</option>
              <option value="down">上→下</option>
            </select>
          </label>
          <button type="button" disabled={idle} onClick={() => show(strumSelectedNotes(clipId, noteIds, strumStep, strumDirection))}>
            和音をずらす
          </button>
        </div>
      </div>
    </div>
  );
}
