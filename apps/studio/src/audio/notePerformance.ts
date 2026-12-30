import type { NoteScheduleEvent } from './events';
import type { Envelope, SynthNoteOptions } from './synth';

export const clampBend = (cents: number) => Math.min(5000, Math.max(-5000, cents));
export const pressureGain = (pressure = 1) => 0.5 + 0.5 * pressure;

export function voiceCutoff(base: number, timbre: number | undefined, sampleRate: number, max = 18000) {
  if (timbre === undefined) return base;
  return Math.min(max, sampleRate / 2, Math.max(40, base * 2 ** (2 * timbre - 1)));
}

export function scaleEnvelope(env: Envelope, options?: SynthNoteOptions): Envelope {
  const scaled = (time: number, factor = 1) => Math.min(10, Math.max(0, time * factor));
  return {
    ...env,
    attack: scaled(env.attack, options?.attackScale),
    release: scaled(env.release, options?.releaseScale),
  };
}

/** Convert relative beats with the caller's tempo map and transport anchor. */
export function noteVoice(event: NoteScheduleEvent, seconds: (beats: number) => number) {
  const { performance: perf, midiExpression: cc } = event;
  const { pitchBendCurve, ...initial } = cc ?? {};
  const bend = perf?.expression?.pitchBendCents ?? 0;
  const options: SynthNoteOptions | undefined = cc || perf ? {
    ...(perf?.attackScale !== undefined && { attackScale: perf.attackScale }),
    ...(perf?.releaseScale !== undefined && { releaseScale: perf.releaseScale }),
    ...(cc || perf?.expression ? {
      midiExpression: {
        ...initial,
        ...perf?.expression,
        ...(initial.pitchBendCents !== undefined || perf?.expression?.pitchBendCents !== undefined
          ? { pitchBendCents: clampBend((initial.pitchBendCents ?? 0) + bend) } : {}),
        ...(pitchBendCurve && { pitchBendCurve: pitchBendCurve.map(pt => ({
          cents: clampBend(pt.cents + bend), offsetSeconds: seconds(pt.offsetBeats),
        })) }),
      },
    } : {}),
  } : undefined;
  return {
    durationSeconds: seconds(perf?.durationBeats ?? event.durationBeats),
    velocity: perf?.velocity ?? event.velocity,
    options,
  };
}
