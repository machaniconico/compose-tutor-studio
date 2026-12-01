import { describe, expect, it } from 'vitest';
import type { DrumEvent } from '@cts/project-model';
import {
  activeDrumStepInBar,
  copyDrumBarEvents,
} from '../src/features/drums/drumGridHelpers';

describe('drumGridHelpers', () => {
  it('computes the active step index only while playing inside the viewed bar', () => {
    expect(
      activeDrumStepInBar({
        transportPhase: 'stopped',
        positionBeat: 1,
        clipStartBeat: 0,
        barStartBeat: 0,
        barLengthBeats: 4,
        stepsPerBar: 16,
      }),
    ).toBeNull();

    expect(
      activeDrumStepInBar({
        transportPhase: 'playing',
        positionBeat: 0,
        clipStartBeat: 0,
        barStartBeat: 0,
        barLengthBeats: 4,
        stepsPerBar: 16,
      }),
    ).toBe(0);

    expect(
      activeDrumStepInBar({
        transportPhase: 'playing',
        positionBeat: 5.0,
        clipStartBeat: 4,
        barStartBeat: 0,
        barLengthBeats: 4,
        stepsPerBar: 16,
      }),
    ).toBe(4);

    expect(
      activeDrumStepInBar({
        transportPhase: 'playing',
        positionBeat: 4.0,
        clipStartBeat: 0,
        barStartBeat: 0,
        barLengthBeats: 4,
        stepsPerBar: 16,
      }),
    ).toBeNull();
  });

  it('copies one bar of drum events into the target bar and replaces prior target hits', () => {
    const initial: DrumEvent[] = [
      { id: 'd1', lane: 'kick', stepIndex: 0, velocity: 100 },
      { id: 'd2', lane: 'snare', stepIndex: 4, velocity: 90 },
      { id: 'd3', lane: 'clap', stepIndex: 18, velocity: 80 }, // bar 1 (will be replaced)
      { id: 'd4', lane: 'kick', stepIndex: 32, velocity: 100 }, // bar 2 (untouched)
    ];

    const result = copyDrumBarEvents(initial, 0, 1, 16, (i) => `copy-${i}`);
    expect(result).toEqual([
      { id: 'd1', lane: 'kick', stepIndex: 0, velocity: 100 },
      { id: 'd2', lane: 'snare', stepIndex: 4, velocity: 90 },
      { id: 'copy-0', lane: 'kick', stepIndex: 16, velocity: 100 },
      { id: 'copy-1', lane: 'snare', stepIndex: 20, velocity: 90 },
      { id: 'd4', lane: 'kick', stepIndex: 32, velocity: 100 },
    ]);
  });
});
