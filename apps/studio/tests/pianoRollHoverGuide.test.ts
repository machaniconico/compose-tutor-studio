import { describe, expect, it } from 'vitest';
import type { ChordEvent } from '@cts/project-model';
import {
  describePianoRollHoverCell,
  isNoteSoundingAtBeat,
} from '../src/features/pianoRoll/hoverGuide';

const C_MAJOR_PCS = new Set([0, 2, 4, 5, 7, 9, 11]);
const C_CHORD: Pick<ChordEvent, 'notes'> = {
  notes: [60, 64, 67],
};

describe('pianoRoll hoverGuide helpers', () => {
  it('identifies chord tones, scale tones, and outside tones in plain Japanese', () => {
    const chordTone = describePianoRollHoverCell({
      pitch: 64, // E4
      localBeat: 0,
      clipStartBeat: 0,
      chordAtBeat: () => C_CHORD,
      scalePcs: C_MAJOR_PCS,
    });
    expect(chordTone).toEqual({
      noteName: 'E4',
      roleKind: 'chordTone',
      roleLabel: 'コードの音',
      summary: 'E4 ・ 1拍目 ・ コードの音',
    });

    const scaleTone = describePianoRollHoverCell({
      pitch: 62, // D4
      localBeat: 1.5,
      clipStartBeat: 0,
      chordAtBeat: () => C_CHORD,
      scalePcs: C_MAJOR_PCS,
    });
    expect(scaleTone.roleKind).toBe('scaleTone');
    expect(scaleTone.summary).toBe('D4 ・ 2.5拍目 ・ スケールの音');

    const outside = describePianoRollHoverCell({
      pitch: 61, // C#4
      localBeat: 2,
      clipStartBeat: 0,
      chordAtBeat: () => null,
      scalePcs: C_MAJOR_PCS,
    });
    expect(outside.roleKind).toBe('outside');
    expect(outside.summary).toBe('C#4 ・ 3拍目 ・ スケール外の音');
  });

  it('detects sounding notes accurately during playback with clip offset', () => {
    const note = { startBeat: 2, durationBeats: 1 };
    expect(isNoteSoundingAtBeat('stopped', 6.5, 4, note)).toBe(false);
    expect(isNoteSoundingAtBeat('starting', 6.5, 4, note)).toBe(false);
    expect(isNoteSoundingAtBeat('playing', 5.99, 4, note)).toBe(false);
    expect(isNoteSoundingAtBeat('playing', 6.0, 4, note)).toBe(true);
    expect(isNoteSoundingAtBeat('playing', 6.99, 4, note)).toBe(true);
    expect(isNoteSoundingAtBeat('playing', 7.0, 4, note)).toBe(false);
  });
});
