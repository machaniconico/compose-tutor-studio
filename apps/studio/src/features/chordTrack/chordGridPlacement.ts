// コードトラックの「小節番号 ⇔ 拍」変換(拍子変更対応)。
// ChordLane(表示)と editorActions(追加先の計算)の両方から使う純粋関数。

import { barToBeatAt, type MusicalTimeIndex } from '@cts/project-model';

export type ChordBarPlacement = Readonly<{
  startBeat: number;
  durationBeats: number;
}>;

/** 小数の小節番号(1.5 = 2小節目の中央)を拍へ変換する。 */
export function beatAtBarNumber(musicalTime: MusicalTimeIndex, barNumber: number): number {
  const bar = Math.floor(barNumber);
  const fraction = barNumber - bar;
  const barStart = barToBeatAt(musicalTime, bar);
  if (fraction === 0) return barStart;
  const barEnd = barToBeatAt(musicalTime, bar + 1);
  return barStart + (barEnd - barStart) * fraction;
}

/** `bar`(0始まり)から `durationBars` 小節ぶんを占める拍の範囲。 */
export function chordGridBarPlacement(
  musicalTime: MusicalTimeIndex,
  bar: number,
  durationBars = 1,
): ChordBarPlacement {
  const startBeat = beatAtBarNumber(musicalTime, bar);
  const endBeat = beatAtBarNumber(musicalTime, bar + durationBars);
  return { startBeat, durationBeats: endBeat - startBeat };
}
