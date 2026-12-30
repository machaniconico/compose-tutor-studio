import { compileMidiControlLane, sortMidiControlPoints } from './midi-control';
import type { MidiControlPoint } from './types';

/** Default pitch bend range (±2 semitones = ±200 cents). */
export const PITCH_BEND_RANGE_CENTS = 200;

export type NoteMidiExpression = Readonly<{
  pitchBendCents?: number;
  pitchBendCurve?: readonly Readonly<{ offsetBeats: number; cents: number }>[];
  expression?: number;
  modulation?: number;
}>;

export function compileExpression(points: readonly MidiControlPoint[] | undefined) {
  if (!points?.length) return undefined;
  return {
    bends: sortMidiControlPoints(points.filter(point => point.control === 'pitchBend')),
    bend: compileMidiControlLane(points, 'pitchBend'),
    expression: compileMidiControlLane(points, 'expression'),
    modulation: compileMidiControlLane(points, 'modulation'),
  };
}

export function buildNoteMidiExpression(
  controls: ReturnType<typeof compileExpression>,
  startBeat: number,
  durationBeats: number,
  endBeat: number,
  originalEndBeat: number,
  boundary?: { beat: number; offsetBeats: number },
): NoteMidiExpression | undefined {
  if (!controls) return undefined;
  const bendStart = controls.bend(startBeat);
  const expr = controls.expression(startBeat);
  const mod = controls.modulation(startBeat);

  let next: MidiControlPoint | undefined;
  const bendCurve: Array<{ offsetBeats: number; cents: number }> = [];
  for (const pt of controls.bends) {
    if (pt.beat <= startBeat) continue;
    if (pt.beat <= endBeat) {
      bendCurve.push({
        offsetBeats: Math.min(durationBeats, pt.beat === boundary?.beat ? boundary.offsetBeats : pt.beat - startBeat),
        cents: pt.value * PITCH_BEND_RANGE_CENTS,
      });
    } else {
      if (pt.beat > originalEndBeat || (next && pt.beat > next.beat)) break;
      // At the next beat, the last point in evaluation order wins.
      next = pt;
    }
  }

  // Clip only a ramp that was present in the original note.
  if (next) {
    const last = bendCurve.at(-1);
    const from = last?.offsetBeats ?? 0;
    if (durationBeats > from) {
      const ratio = (durationBeats - from) / (next.beat - startBeat - from);
      const cents = last?.cents ?? bendStart * PITCH_BEND_RANGE_CENTS;
      bendCurve.push({ offsetBeats: durationBeats, cents: cents + ratio * (next.value * PITCH_BEND_RANGE_CENTS - cents) });
    }
  }

  const pitchBendCents = bendStart * PITCH_BEND_RANGE_CENTS;
  const hasBend = Math.abs(pitchBendCents) > 1e-6 || bendCurve.length > 0;
  const hasExpr = Math.abs(expr - 1) > 1e-6;
  const hasMod = mod > 1e-6;
  if (!hasBend && !hasExpr && !hasMod) return undefined;

  return {
    ...(hasBend ? { pitchBendCents } : {}),
    ...(bendCurve.length > 0 ? { pitchBendCurve: bendCurve } : {}),
    ...(hasExpr ? { expression: expr } : {}),
    ...(hasMod ? { modulation: mod } : {}),
  };
}
