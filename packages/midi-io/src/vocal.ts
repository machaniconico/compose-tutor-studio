import type { MusicalTimeIndex, Project } from '@cts/project-model';
import { MidiExportError, serializeMidi, textMeta, type VocalOnset } from './export.js';
import { midiEventOrder, type MidiMessage } from './smf.js';

type VocalOptions = { lyrics?: readonly string[]; defaultLyric?: string };

export function parseVocalLyrics(rawText: string): string[] {
  const encoder = new TextEncoder();
  const buffer = new Uint8Array(256);
  const lyrics: string[] = [];
  for (const [word] of rawText.matchAll(/\S+/gu)) {
    // encodeInto consumes only whole code points that fit the byte budget.
    const { read } = encoder.encodeInto(word, buffer);
    lyrics.push(word.slice(0, read));
    if (lyrics.length === 4_096) break;
  }
  return lyrics;
}

const DIVISIONS_PER_QUARTER = 4;

// Match MusicXML buildMeasureLayout, including its full final measure.
function scoreDivisions(time: MusicalTimeIndex): number {
  const end = Math.max(1, Math.round(time.lengthBeats * DIVISIONS_PER_QUARTER));
  let cursor = 0;
  for (const segment of time.timeSignatureSegments) {
    // Advance whole bars up to the next meter change or the score end.
    const limit = Math.min(end, (segment.endBeat - 1e-9) * DIVISIONS_PER_QUARTER);
    if (limit <= cursor) continue;
    const bar = Math.max(1, Math.round(segment.beatsPerBar * DIVISIONS_PER_QUARTER));
    cursor += Math.ceil((limit - cursor) / bar) * bar;
    if (cursor >= end) break;
  }
  return cursor;
}

function appendLyrics(
  messages: MidiMessage[],
  vocal: VocalOptions,
  budget: { reserve(count: number): void },
  onsets: readonly VocalOnset[],
  time: MusicalTimeIndex,
): void {
  // Stable sorting keeps simultaneous Note Ons in pitch order in buildTrackChunk,
  // which places meta events before Note Ons and preserves setup message order.
  const pitch = (m: MidiMessage) =>
    midiEventOrder(m) === 2 ? m.bytes[1]! : -1;
  messages.sort((a, b) => a.tick - b.tick || pitch(a) - pitch(b));
  if (!vocal.lyrics?.length && !vocal.defaultLyric) return;

  // Assign lyrics in written grid order and emit each at its group's first sounding tick.
  const total = scoreDivisions(time);
  const firstTicks = new Map<number, number>();
  for (const { rawStartBeat, tick } of onsets) {
    const div = rawStartBeat * DIVISIONS_PER_QUARTER;
    if (rawStartBeat < -1e-6 || div >= total - 1e-6) continue;
    const startDiv = Math.max(0, Math.min(total - 1, Math.round(div)));
    firstTicks.set(startDiv, Math.min(firstTicks.get(startDiv) ?? tick, tick));
  }
  let index = 0;
  for (const [, tick] of [...firstTicks.entries()].sort((a, b) => a[0] - b[0])) {
    const text = vocal.lyrics?.[index++] ?? vocal.defaultLyric;
    if (!text) continue;
    budget.reserve(1);
    messages.push({ tick, bytes: textMeta(0x05, text) });
  }
}

export function projectToVocalMidi(
  project: Project,
  trackId: string,
  options?: VocalOptions,
): Uint8Array {
  if (!project.tracks.some((t) => t.id === trackId && t.type === 'instrument')) {
    throw new MidiExportError({ code: 'invalid-project', message: 'Vocal MIDI requires an instrument track' });
  }
  const result = serializeMidi(project, undefined, {
    trackId,
    addLyrics: (messages, budget, onsets, time) => appendLyrics(messages, options ?? {}, budget, onsets, time),
  });
  if (!result.ok) throw new MidiExportError(result.error);
  return result.bytes;
}
