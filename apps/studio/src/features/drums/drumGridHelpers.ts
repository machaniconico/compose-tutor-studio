import type { DrumEvent } from '@cts/project-model';

/**
 * Compute the 0-based step index inside the currently viewed bar during playback,
 * or null when stopped or when the playhead is outside this bar.
 */
export function activeDrumStepInBar(args: Readonly<{
  transportPhase: 'stopped' | 'starting' | 'playing';
  positionBeat: number;
  clipStartBeat: number;
  barStartBeat: number;
  barLengthBeats: number;
  stepsPerBar: number;
}>): number | null {
  if (args.transportPhase !== 'playing') return null;
  if (args.barLengthBeats <= 0 || args.stepsPerBar <= 0) return null;
  const localBeat = args.positionBeat - args.clipStartBeat;
  if (localBeat < args.barStartBeat || localBeat >= args.barStartBeat + args.barLengthBeats) {
    return null;
  }
  const fraction = (localBeat - args.barStartBeat) / args.barLengthBeats;
  return Math.min(args.stepsPerBar - 1, Math.max(0, Math.floor(fraction * args.stepsPerBar)));
}

/**
 * Copy all drum events from `sourceBarIndex` into `targetBarIndex`, replacing any
 * existing events in `targetBarIndex` while preserving all other bars untouched.
 */
export function copyDrumBarEvents(
  events: readonly DrumEvent[],
  sourceBarIndex: number,
  targetBarIndex: number,
  stepsPerBar: number,
  createId: (index: number) => string = (i) => `drum-copy-${targetBarIndex}-${i}`,
): DrumEvent[] {
  if (sourceBarIndex === targetBarIndex || stepsPerBar <= 0) {
    return [...events];
  }
  const sourceStart = sourceBarIndex * stepsPerBar;
  const sourceEnd = sourceStart + stepsPerBar;
  const targetStart = targetBarIndex * stepsPerBar;
  const targetEnd = targetStart + stepsPerBar;
  const stepShift = targetStart - sourceStart;

  const kept = events.filter(
    (ev) => ev.stepIndex < targetStart || ev.stepIndex >= targetEnd,
  );
  const copied = events
    .filter((ev) => ev.stepIndex >= sourceStart && ev.stepIndex < sourceEnd)
    .map((ev, index) => ({
      ...ev,
      id: createId(index),
      stepIndex: ev.stepIndex + stepShift,
    }));

  return [...kept, ...copied].sort(
    (a, b) => a.stepIndex - b.stepIndex || a.lane.localeCompare(b.lane),
  );
}
