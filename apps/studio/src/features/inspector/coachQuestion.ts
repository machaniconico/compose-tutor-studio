// インスペクターから AI コーチへ渡す質問の下書き。送信はしない。

import type { ChordEvent, Project } from '@cts/project-model';
import { midiToNoteName } from '@cts/theory-engine';
import { SCALE_LABELS } from '../common/StatusHintBar';

const MAX_CHORDS = 16;
const MAX_NOTES = 8;

export function buildCoachQuestion(
  project: Project,
  chord: ChordEvent,
  degree: string | undefined,
  selectedPitches: readonly number[],
): string {
  const sorted = [...project.chordTrack].sort((a, b) => a.startBeat - b.startBeat);
  // 長い曲は、選んだコードの前後だけを書く(全体は送信内容の chordProgression にある)。
  const index = sorted.findIndex((c) => c.id === chord.id);
  const from = Math.max(0, Math.min(index - MAX_CHORDS / 2, sorted.length - MAX_CHORDS));
  const shown = sorted.slice(from, from + MAX_CHORDS).map((c) => c.symbol);
  const progression = [
    ...(from > 0 ? ['…'] : []),
    ...shown,
    ...(from + MAX_CHORDS < sorted.length ? ['…'] : []),
  ].join(' → ');

  const scale = SCALE_LABELS[project.scale] ?? project.scale;
  const target = degree ? `${chord.symbol}（${degree}）` : chord.symbol;
  const names = selectedPitches.slice(0, MAX_NOTES).map((pitch) => midiToNoteName(pitch));
  const notes = names.length > 0
    ? `選択中のノート: ${names.join(' ')}${selectedPitches.length > MAX_NOTES ? ' …' : ''}。`
    : '';
  return `キー${project.key} ${scale}の進行「${progression}」で、${target}がなぜこの響きになるのか教えてください。${notes}次に続く展開もあわせて知りたいです。`;
}
