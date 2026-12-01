import type { ChordEvent, NoteEvent } from '@cts/project-model';
import { midiToNoteName } from '@cts/theory-engine';

export type HoverRoleKind = 'chordTone' | 'scaleTone' | 'outside';

export type PianoRollHoverInfo = Readonly<{
  noteName: string;
  roleKind: HoverRoleKind;
  roleLabel: string;
  summary: string;
}>;

const ROLE_LABELS: Record<HoverRoleKind, string> = {
  chordTone: 'コードの音',
  scaleTone: 'スケールの音',
  outside: 'スケール外の音',
};

function formatBeatNumber(beat: number): string {
  const oneBased = Math.max(0, beat) + 1;
  return Number.isInteger(oneBased) ? String(oneBased) : oneBased.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
}

/** Describe a hovered piano-roll cell in beginner-friendly Japanese. */
export function describePianoRollHoverCell(args: Readonly<{
  pitch: number;
  localBeat: number;
  clipStartBeat: number;
  chordAtBeat: (absoluteBeat: number) => Pick<ChordEvent, 'notes'> | null | undefined;
  scalePcs: ReadonlySet<number>;
}>): PianoRollHoverInfo {
  const noteName = midiToNoteName(args.pitch);
  const pc = ((args.pitch % 12) + 12) % 12;
  const chord = args.chordAtBeat(args.clipStartBeat + args.localBeat) ?? null;
  const isChordTone =
    chord !== null &&
    chord.notes.some((note) => ((note % 12) + 12) % 12 === pc);
  const isScaleTone = args.scalePcs.has(pc);

  const roleKind: HoverRoleKind = isChordTone
    ? 'chordTone'
    : isScaleTone
      ? 'scaleTone'
      : 'outside';
  const roleLabel = ROLE_LABELS[roleKind];
  const beatLabel = formatBeatNumber(args.localBeat);

  return {
    noteName,
    roleKind,
    roleLabel,
    summary: `${noteName} ・ ${beatLabel}拍目 ・ ${roleLabel}`,
  };
}

/** True when playback is active and the playhead is currently inside this note. */
export function isNoteSoundingAtBeat(
  transportPhase: 'stopped' | 'starting' | 'playing',
  positionBeat: number,
  clipStartBeat: number,
  note: Pick<NoteEvent, 'startBeat' | 'durationBeats'>,
): boolean {
  if (transportPhase !== 'playing') return false;
  const absoluteStart = clipStartBeat + note.startBeat;
  const absoluteEnd = absoluteStart + note.durationBeats;
  return positionBeat >= absoluteStart && positionBeat < absoluteEnd;
}
