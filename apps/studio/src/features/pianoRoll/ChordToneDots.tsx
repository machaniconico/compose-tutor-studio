// 左端の鍵盤に、いまのコードの構成音を点で示す(●ルート / ○ほかの構成音)。

import { memo, useMemo } from 'react';
import { parseChord } from '@cts/theory-engine';
import { useStore } from '../../state/store';
import { findChordAtBeat } from './useScaleInfo';
import './chordToneDots.css';

/** 再生中はヘッド位置のコードだけ(無ければ null)。停止中は選択中のコード。 */
function selectActiveChordSymbol(state: ReturnType<typeof useStore.getState>): string | null {
  const chords = state.project.chordTrack;
  if (state.transport.phase === 'playing') {
    return findChordAtBeat(chords, state.transport.positionBeat)?.symbol ?? null;
  }
  return chords.find((c) => c.id === state.editor.selectedChordId)?.symbol ?? null;
}

type ChordToneDotsProps = Readonly<{
  /** 上から順の MIDI 番号。 */
  rows: readonly number[];
  rowHeight: number;
}>;

/**
 * 文字列だけを購読して memo 化するので、再生中に再描画されるのはコードが変わる瞬間だけ。
 */
export const ChordToneDots = memo(function ChordToneDots({ rows, rowHeight }: ChordToneDotsProps) {
  const symbol = useStore(selectActiveChordSymbol);
  const chord = useMemo(() => {
    if (!symbol) return null;
    try {
      const { rootPc, pitchClasses } = parseChord(symbol);
      return { rootPc, pcs: new Set(pitchClasses) };
    } catch {
      return null;
    }
  }, [symbol]);

  if (!chord) return null;
  return (
    <>
      {rows.map((midi, index) => {
        const pc = ((midi % 12) + 12) % 12;
        if (!chord.pcs.has(pc)) return null;
        return (
          <span
            key={midi}
            className={`piano-key__chord-dot${pc === chord.rootPc ? ' is-root' : ''}`}
            data-midi={midi}
            style={{ top: (index + 0.5) * rowHeight }}
            aria-hidden="true"
          />
        );
      })}
    </>
  );
});
