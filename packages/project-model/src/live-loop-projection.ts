import { barToBeatAt, beatToBarPosition, beatToSecondsAt, secondsToBeatAt, type MusicalTimeIndex } from './time';
import { projectLiveLoopMidiPrefix, type MidiCompInput } from './midi-comp-projection';
import { sortMidiControlPoints } from './midi-control';
import { MIN_EVENT_DURATION_BEATS as MIN } from './limits';
import type { AudioClip, Clip, LaunchQuantize, LiveLoopCell, MidiControlPoint } from './types';

const EPS = 1e-9;
export function liveLoopBoundary(time: MusicalTimeIndex, frontier: number, q: LaunchQuantize): number | null {
  if (!(frontier >= 0 && frontier < time.lengthBeats)) return null;
  if (q === 'none') return frontier;
  const { bar, timeSignature } = beatToBarPosition(time, frontier + EPS);
  const start = barToBeatAt(time, bar);
  const end = barToBeatAt(time, bar + 1);
  const unit = q === 'beat' ? 4 / timeSignature[1] : (end - start) / (q === 'half-bar' ? 2 : 1);
  const n = Math.max(0, Math.ceil((frontier - start - EPS) / unit));
  const beat =
    q === 'two-bars' ? barToBeatAt(time, bar + (bar % 2 ? 1 : n ? 2 : 0)) : Math.min(end, start + n * unit);
  return beat < time.lengthBeats ? beat : null;
}

export function liveLoopClock(time: MusicalTimeIndex, anchorBeat: number, anchorTime: number) {
  const origin = anchorTime - beatToSecondsAt(time, anchorBeat);
  return {
    at: (beat: number) => origin + beatToSecondsAt(time, beat),
    beat: (seconds: number) => Math.min(time.lengthBeats, secondsToBeatAt(time, Math.max(0, seconds - origin))),
  };
}
export type LiveLoopSpan = Readonly<{ cellId: string; trackId: string; startBeat: number; endBeat: number }>;
export type LiveLoopCycle = Readonly<{ index: number; startBeat: number; endBeat: number; lengthBeats: number }>;

export function liveLoopBeatDuration(startBeat: number, endBeat: number): number {
  // Subtracting absolute beats can lose precision even at the exact minimum boundary.
  return endBeat === startBeat + MIN ? MIN : endBeat - startBeat;
}

export function liveLoopCycleAt(c: LiveLoopCell, launch: number, cut: number, index: number): LiveLoopCycle {
  const startBeat = launch + index * c.lengthBeats;
  const naturalEnd = launch + (index + 1) * c.lengthBeats;
  const endBeat = Math.min(cut, naturalEnd);
  const available = liveLoopBeatDuration(startBeat, endBeat);
  // Clamp roundoff at the cycle end when the shortened clip is still representable.
  // Full minimum-length cycles need their authored duration to remain valid.
  const lengthBeats = endBeat === naturalEnd && (startBeat + c.lengthBeats <= endBeat || available < MIN)
    ? c.lengthBeats
    : available;
  return { index, startBeat, endBeat, lengthBeats };
}

/** Seek directly to the intersecting cycle, even after a suspended timer. */
export function* liveLoopCycles(
  c: LiveLoopCell,
  launch: number,
  cut: number,
  from = launch,
  until = cut,
): Generator<LiveLoopCycle> {
  const length = c.lengthBeats;
  const end = c.loop ? cut : Math.min(cut, launch + length);
  if (!(length > 0 && from < until && Number.isFinite(end))) return;
  for (let i = Math.max(0, Math.floor((from - launch) / length)); ; i++) {
    const cycle = liveLoopCycleAt(c, launch, end, i);
    if (cycle.startBeat >= until || cycle.startBeat >= end) return;
    if (cycle.endBeat > from) yield cycle;
  }
}

/** Re-key in playback order so IDs that collate equally keep their precedence. */
export function copyLoopControls(points: readonly MidiControlPoint[], next: (kind: string) => string) {
  const ids = points.map(() => next('control')).sort((a, b) => a.localeCompare(b) || (a < b ? -1 : a > b ? 1 : 0));
  return sortMidiControlPoints(points).map((point, i) => ({ ...point, id: ids[i]! }));
}

export function indexLiveLoopCell(cell: LiveLoopCell) {
  // Preserve authored order, including disjoint runs of the same onset. The
  // groove resolver chooses the last same-lane hit *after* rounding to ticks.
  const runs: { beat: number; events: NonNullable<Clip['drumEvents']> }[] = [];
  if ('drumEvents' in cell)
    for (const { beat, ...hit } of cell.drumEvents) {
      if (runs.at(-1)?.beat !== beat) runs.push({ beat, events: [] });
      runs.at(-1)!.events.push({ ...hit, stepIndex: 0 });
    }
  return { cell, runs };
}

/** A prefix can preserve a complete fade-in and omit a fade-out that never started. */
export function projectLiveLoopAudioPrefix(clip: AudioClip, seconds: number, sampleRate: number): AudioClip | null {
  const { sourceFrameCount, fadeInFrames, fadeOutFrames } = clip;
  const frames = seconds * sampleRate;
  const frameTolerance = EPS * sampleRate;
  if (frames >= sourceFrameCount - frameTolerance) return clip;
  if (frames < fadeInFrames - frameTolerance || frames > sourceFrameCount - fadeOutFrames + frameTolerance)
    return null;
  // Keep the frame intersected by a fractional cut. The clip's beat end sets the exact playback stop.
  return { ...clip, sourceFrameCount: Math.max(1, Math.ceil(frames - frameTolerance)), fadeOutFrames: 0 };
}

/** Temporary ordinary clips feed the same expression, sustain and groove resolvers as Arrangement.
 * Drum onsets initially retain the whole cycle end; Commit checks each shortened end separately. */
export function projectLiveLoopCycle(
  source: ReturnType<typeof indexLiveLoopCell>,
  cycle: LiveLoopCycle,
  checkCut?: (input: MidiCompInput) => void,
): Clip[] {
  const { cell: c, runs } = source;
  const { startBeat, endBeat, lengthBeats } = cycle;
  const base = { id: c.id, trackId: c.trackId, startBeat, lengthBeats, loop: false };
  if ('audioAssetId' in c) {
    const { audioAssetId, sourceStartFrame, sourceFrameCount, fadeInFrames, fadeOutFrames, gainDb } = c;
    return sourceFrameCount
      ? [
          {
            ...base,
            type: 'audio',
            audioAssetId,
            sourceStartFrame,
            sourceFrameCount,
            fadeInFrames,
            fadeOutFrames,
            gainDb,
          },
        ]
      : [];
  }
  if ('notes' in c) {
    if (lengthBeats === c.lengthBeats) {
      return c.notes.length
        ? [{ ...base, type: 'midi', notes: c.notes, ...(c.controlEvents && { controlPoints: c.controlEvents }) }]
        : [];
    }
    // A prefix is a single selected take segment. This also reconstructs
    // pitch ramps whose first sample occurs after the cut.
    const input = projectLiveLoopMidiPrefix(
      { ...base, lengthBeats: c.lengthBeats },
      { ...c, name: c.id },
      lengthBeats,
      endBeat,
    );
    checkCut?.(input);
    return input.clip.notes?.length ? [input.clip] : [];
  }
  const clips: Clip[] = [];
  for (const { beat, events } of runs) {
    const onset = startBeat + beat;
    if (onset >= endBeat) continue;
    clips.push({
      ...base,
      type: 'drum',
      id: events[0]!.id,
      startBeat: onset,
      lengthBeats: onset === startBeat ? lengthBeats : liveLoopBeatDuration(onset, endBeat),
      drumEvents: events,
    });
  }
  return clips;
}
