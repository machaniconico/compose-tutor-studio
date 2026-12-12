import { describe, expect, it } from 'vitest';
import { beatToSecondsAt, compileMusicalTime, secondsToBeatAt } from '@cts/project-model';
import { DELAY_SYNC_DIVISIONS, resolveDelaySeconds } from '../src/audio/effects';

describe('Phase 1C: Tempo Map linear ramps & Tempo-Synced Delay', () => {
  it('computes exact analytical beat<->seconds roundtrip across linear tempo ramps (rit. and accel.)', () => {
    const index = compileMusicalTime({
      lengthBeats: 16,
      tempoMap: [
        { id: 't0', beat: 0, bpm: 120, curve: 'linear' },
        { id: 't1', beat: 8, bpm: 60, curve: 'linear' },
        { id: 't2', beat: 16, bpm: 180 },
      ],
      timeSignatureMap: [{ id: 'ts0', beat: 0, numerator: 4, denominator: 4 }],
    });

    // Analytical integral for 0..8 beats ramping linearly 120 -> 60 BPM:
    // k = (60 - 120) / 8 = -7.5; dt = (60 / -7.5) * ln(60 / 120) = 8 * ln(2) ≈ 5.545177444s
    const tAt8 = beatToSecondsAt(index, 8);
    expect(tAt8).toBeCloseTo(8 * Math.LN2, 9);

    for (const beat of [0, 1.5, 4, 7.25, 8, 10, 12.5, 15.9, 16]) {
      const sec = beatToSecondsAt(index, beat);
      expect(secondsToBeatAt(index, sec)).toBeCloseTo(beat, 9);
    }
  });

  it('resolves tempo-synced delay divisions accurately and falls back to seconds when tempoSync=0', () => {
    // At 120 BPM: 1 beat = 0.5s
    expect(resolveDelaySeconds({ delayTime: 0.25, tempoSync: 0 }, 120)).toBeCloseTo(0.2025, 4);
    // index 3 = 1/8 note (0.5 beat) -> 0.25s at 120 BPM
    expect(DELAY_SYNC_DIVISIONS[3].label).toBe('1/8');
    expect(resolveDelaySeconds({ delayTime: 0.25, tempoSync: 3 }, 120)).toBeCloseTo(0.25, 6);
    // index 4 = dotted 1/8 (0.75 beat) -> 0.375s at 120 BPM
    expect(resolveDelaySeconds({ delayTime: 0.25, tempoSync: 4 }, 120)).toBeCloseTo(0.375, 6);
    // index 6 = 1/4 note (1 beat) -> 0.6s at 100 BPM
    expect(resolveDelaySeconds({ delayTime: 0.25, tempoSync: 6 }, 100)).toBeCloseTo(0.6, 6);
  });
});
