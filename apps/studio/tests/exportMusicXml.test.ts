// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { createEmptyProject, createMidiClip, createNoteEvent, findChordTrack, type Project } from '@cts/project-model';
import { parseMidiFile, parseVocalLyrics, projectToVocalMidi } from '@cts/midi-io';
import {
  buildMeasureLayout,
  escapeXml,
  exportProjectToMusicXml,
  splitDurationIntoNoteValues,
} from '../src/features/export/exportMusicXml';

const DIVISIONS = 4;
const TYPE_DIVISIONS: Readonly<Record<string, number>> = {
  whole: 16, half: 8, quarter: 4, eighth: 2, '16th': 1,
};
// XML 1.0 の禁止文字(u フラグなしでコード単位を照合し、孤立サロゲートを検出する)。
const FORBIDDEN =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

type Signature = readonly [beat: number, numerator: number, denominator: number];

type PitchLyric = [pitch: number, lyric: string];

/** Pair each lyric with the first Note On at its tick in the exported vocal track. */
function midiPitchLyrics(bytes: Uint8Array): PitchLyric[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const vocalTrack = 22 + view.getUint32(18); // Skip the header and conductor track.
  const end = vocalTrack + 8 + view.getUint32(vocalTrack + 4);
  let offset = vocalTrack + 8;
  const pairs: PitchLyric[] = [];
  const decoder = new TextDecoder();
  const readVarLen = () => {
    let byte: number;
    let value = 0;
    do {
      byte = bytes[offset++]!;
      value = value * 128 + (byte & 0x7f);
    } while (byte & 0x80);
    return value;
  };
  let lyric: string | undefined;
  while (offset < end) {
    const delta = readVarLen();
    if (delta > 0) expect(lyric).toBeUndefined();
    const status = bytes[offset++]!;
    if (status === 0xff) {
      const type = bytes[offset++]!;
      const length = readVarLen();
      if (type === 0x05) {
        expect(lyric).toBeUndefined();
        lyric = decoder.decode(bytes.subarray(offset, offset + length));
      }
      offset += length;
      continue;
    }
    const kind = status & 0xf0;
    if (kind === 0x90 && bytes[offset + 1]! > 0 && lyric !== undefined) {
      pairs.push([bytes[offset]!, lyric]);
      lyric = undefined;
    }
    offset += kind === 0xc0 || kind === 0xd0 ? 1 : 2;
  }
  expect(lyric).toBeUndefined();
  return pairs;
}

function midiLyrics(bytes: Uint8Array): string[] {
  return midiPitchLyrics(bytes).map(([, lyric]) => lyric);
}

function scorePitchLyrics(doc: Document): PitchLyric[] {
  const semitones: Readonly<Record<string, number>> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
  return Array.from(doc.querySelectorAll('note > lyric > text'), (text) => {
    const pitch = text.closest('note')!.querySelector('pitch')!;
    const step = pitch.querySelector('step')!.textContent!;
    const octave = Number(pitch.querySelector('octave')!.textContent);
    const alter = Number(pitch.querySelector('alter')?.textContent ?? 0);
    return [(octave + 1) * 12 + semitones[step]! + alter, text.textContent!];
  });
}

function scoreLyrics(doc: Document): Array<string | null> {
  return Array.from(doc.querySelectorAll('lyric text'), (text) => text.textContent);
}

function makeProject(opts: {
  notes?: ReadonlyArray<readonly [pitch: number, startBeat: number, durationBeats: number]>;
  signatures?: readonly Signature[];
  lengthBeats?: number;
  title?: string;
  trackName?: string;
}): { project: Project; trackId: string } {
  const project = createEmptyProject({ clock: () => new Date('2026-01-01T00:00:00.000Z') });
  const signatures = opts.signatures ?? [[0, 4, 4]];
  project.timeSignatureMap = signatures.map(([beat, numerator, denominator], i) => ({
    id: `sig-${i}`, beat, numerator, denominator,
  }));
  project.timeSignature = [signatures[0]![1], signatures[0]![2]];
  if (opts.lengthBeats !== undefined) project.lengthBeats = opts.lengthBeats;
  if (opts.title !== undefined) project.title = opts.title;
  const track = project.tracks.find((t) => t.type === 'instrument')!;
  if (opts.trackName !== undefined) track.name = opts.trackName;
  const clip = createMidiClip(track.id, 0, project.lengthBeats);
  clip.notes = (opts.notes ?? []).map(([pitch, startBeat, durationBeats], i) => ({
    id: `n${i}`, pitch, startBeat, durationBeats, velocity: 100,
  }));
  track.clips = [clip];
  return { project, trackId: track.id };
}

type ParsedNote = Readonly<{
  measure: number;
  start: number;
  duration: number;
  rest: boolean;
  step: string | null;
  ties: string[];
}>;

/** 出力を DOM で読み、全 note/rest の duration と type+dot の一致・各声部の小節長を検査する。 */
function parseScore(xml: string): { doc: Document; measureLengths: number[]; notes: ParsedNote[] } {
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  expect(doc.querySelector('parsererror')).toBeNull();
  const notes: ParsedNote[] = [];
  const measureLengths: number[] = [];
  Array.from(doc.querySelectorAll('measure')).forEach((measure, m) => {
    const voiceTotals = new Map<string, number>();
    let position = 0;
    let previousStart = 0;
    for (const element of Array.from(measure.children)) {
      if (element.tagName !== 'note' && element.tagName !== 'backup') continue;
      const duration = Number(element.querySelector('duration')!.textContent);
      if (element.tagName === 'backup') {
        position -= duration;
        continue;
      }
      const type = element.querySelector(':scope > type')!.textContent!;
      const dots = element.querySelectorAll(':scope > dot').length;
      expect(dots).toBeLessThanOrEqual(1);
      expect(duration).toBe(TYPE_DIVISIONS[type]! * (dots === 1 ? 1.5 : 1));
      const isChord = element.querySelector(':scope > chord') !== null;
      const start = isChord ? previousStart : position;
      if (!isChord) {
        previousStart = position;
        position += duration;
        const voice = element.querySelector(':scope > voice')!.textContent!;
        voiceTotals.set(voice, (voiceTotals.get(voice) ?? 0) + duration);
      }
      const ties = Array.from(element.querySelectorAll(':scope > tie'), (t) => t.getAttribute('type')!);
      const tied = Array.from(element.querySelectorAll('notations > tied'), (t) => t.getAttribute('type')!);
      expect(tied).toEqual(ties);
      notes.push({
        measure: m,
        start,
        duration,
        rest: element.querySelector(':scope > rest') !== null,
        step: element.querySelector('pitch > step')?.textContent ?? null,
        ties,
      });
    }
    const totals = [...voiceTotals.values()];
    expect(totals.length).toBeGreaterThan(0);
    // 全声部が同じ小節長で埋まっていること。
    expect(new Set(totals).size).toBe(1);
    measureLengths.push(totals[0]!);
  });
  return { doc, measureLengths, notes };
}

/** タイで連結された音符片を 1 本の音にまとめ、元の長さ(divisions)を返す。 */
function tiedChainLengths(notes: readonly ParsedNote[]): number[] {
  const lengths: number[] = [];
  let open: number | null = null;
  for (const note of notes.filter((n) => !n.rest)) {
    const stop = note.ties.includes('stop');
    const start = note.ties.includes('start');
    if (stop) {
      expect(open).not.toBeNull();
      open! += note.duration;
    } else {
      expect(open).toBeNull();
      open = note.duration;
    }
    if (!start) {
      lengths.push(open!);
      open = null;
    }
  }
  expect(open).toBeNull();
  return lengths;
}

describe('escapeXml: XML 1.0 禁止文字の除去', () => {
  it('removes C0 controls, U+FFFE/U+FFFF and lone surrogates but keeps TAB/LF/CR and emoji pairs', () => {
    expect(escapeXml('A\u0001B')).toBe('AB');
    expect(escapeXml('\u0000\u0008\u000B\u000C\u000E\u001F￾￿x')).toBe('x');
    expect(escapeXml('a\tb\nc\rd')).toBe('a\tb\nc\rd');
    expect(escapeXml('😀')).toBe('😀');
    expect(escapeXml('x\uD83Dy')).toBe('xy');
    expect(escapeXml('\uDE00z')).toBe('z');
    expect(escapeXml('end\uD83D')).toBe('end');
    expect(escapeXml('\uDE00\uD83D')).toBe('');
    expect(escapeXml('<&>"\'')).toBe('&lt;&amp;&gt;&quot;&apos;');
  });

  it('strips forbidden characters from the title and track name in the exported document', () => {
    const { project, trackId } = makeProject({
      title: 'A\u0001B',
      trackName: 'Lead\u0000\u000B￾\uD800 😀\t<1>',
      notes: [[60, 0, 1]],
    });
    const xml = exportProjectToMusicXml(project, trackId);
    expect(FORBIDDEN.test(xml)).toBe(false);
    const { doc } = parseScore(xml);
    expect(doc.querySelector('work-title')!.textContent).toBe('AB');
    expect(doc.querySelector('part-name')!.textContent).toBe('Lead 😀\t<1>');
  });

  it('never emits forbidden characters for any user string built from every C0 control and lone surrogate', () => {
    const nasty = Array.from({ length: 32 }, (_, i) => String.fromCharCode(i)).join('')
      + '￾￿\uD800-\uDBFF-\uDC00-\uDFFF😀\uDE00\uD83D';
    const { project, trackId } = makeProject({ title: nasty, trackName: nasty, notes: [[60, 0, 1]] });
    const xml = exportProjectToMusicXml(project, trackId);
    expect(FORBIDDEN.test(xml)).toBe(false);
    expect(xml).toContain('<work-title>\t\n\r---😀</work-title>');
    expect(xml).toContain('<part-name>\t\n\r---😀</part-name>');
    // XML パーサーは行末 CR を LF に正規化する。
    const { doc } = parseScore(xml);
    expect(doc.querySelector('work-title')!.textContent).toBe('\t\n\n---😀');
  });
});

describe('splitDurationIntoNoteValues: 標準音価への分割', () => {
  it('represents every length from 1 to 64 divisions with consistent type/dot pieces', () => {
    for (let durDiv = 1; durDiv <= 64; durDiv += 1) {
      const pieces = splitDurationIntoNoteValues(durDiv);
      for (const piece of pieces) {
        expect(piece.durDiv).toBe(TYPE_DIVISIONS[piece.type]! * (piece.dots === 1 ? 1.5 : 1));
      }
      expect(pieces.reduce((sum, piece) => sum + piece.durDiv, 0)).toBe(durDiv);
    }
  });

  it('uses a dotted half for 3 beats and splits unrepresentable lengths greedily', () => {
    expect(splitDurationIntoNoteValues(12)).toEqual([{ durDiv: 12, type: 'half', dots: 1 }]);
    expect(splitDurationIntoNoteValues(5).map((p) => p.durDiv)).toEqual([4, 1]);
    expect(splitDurationIntoNoteValues(7).map((p) => p.durDiv)).toEqual([6, 1]);
    expect(splitDurationIntoNoteValues(10).map((p) => p.durDiv)).toEqual([8, 2]);
    expect(splitDurationIntoNoteValues(11).map((p) => p.durDiv)).toEqual([8, 3]);
    expect(splitDurationIntoNoteValues(13).map((p) => p.durDiv)).toEqual([12, 1]);
    expect(splitDurationIntoNoteValues(14).map((p) => p.durDiv)).toEqual([12, 2]);
    expect(splitDurationIntoNoteValues(15).map((p) => p.durDiv)).toEqual([12, 3]);
  });

  it('rejects non-positive or fractional lengths', () => {
    expect(() => splitDurationIntoNoteValues(0)).toThrow(RangeError);
    expect(() => splitDurationIntoNoteValues(1.5)).toThrow(RangeError);
  });
});

describe('exportProjectToMusicXml: 音価表記の整合', () => {
  it('writes duration matching type+dot for every note length 1..16 divisions, tying the pieces', () => {
    for (let durDiv = 1; durDiv <= 16; durDiv += 1) {
      const { project, trackId } = makeProject({ notes: [[60, 0, durDiv / DIVISIONS]] });
      const { notes, measureLengths } = parseScore(exportProjectToMusicXml(project, trackId));
      expect(measureLengths.every((length) => length === 16)).toBe(true);
      const pitched = notes.filter((n) => !n.rest);
      expect(pitched.reduce((sum, n) => sum + n.duration, 0)).toBe(durDiv);
      expect(tiedChainLengths(notes)).toEqual([durDiv]);
      pitched.forEach((n, i) => {
        expect(n.ties).toEqual([
          ...(i > 0 ? ['stop'] : []),
          ...(i < pitched.length - 1 ? ['start'] : []),
        ]);
      });
    }
  });

  it('keeps durations consistent for every start offset and length, also across barlines', () => {
    for (let startDiv = 0; startDiv < 16; startDiv += 1) {
      for (let durDiv = 1; durDiv <= 16; durDiv += 1) {
        const { project, trackId } = makeProject({
          notes: [[60, startDiv / DIVISIONS, durDiv / DIVISIONS]],
        });
        const { notes, measureLengths } = parseScore(exportProjectToMusicXml(project, trackId));
        expect(measureLengths).toEqual(Array(8).fill(16));
        expect(tiedChainLengths(notes)).toEqual([durDiv]);
      }
    }
  });

  it('splits chords identically and ties every chord tone piece', () => {
    const { project, trackId } = makeProject({ notes: [[60, 0, 1.25], [64, 0, 1.25]] });
    const { notes } = parseScore(exportProjectToMusicXml(project, trackId));
    const pitched = notes.filter((n) => !n.rest);
    expect(pitched.map((n) => `${n.step}@${n.start}+${n.duration} ${n.ties.join(',')}`)).toEqual([
      'C@0+4 start', 'E@0+4 start', 'C@4+1 stop', 'E@4+1 stop',
    ]);
  });

  it('rounds sub-division (triplet) positions to the 16th grid while keeping every measure exact', () => {
    const { project, trackId } = makeProject({
      notes: [[60, 1 / 3, 1 / 3], [62, 2 / 3, 1 / 3], [64, 1, 2 / 3]],
    });
    const { doc, measureLengths } = parseScore(exportProjectToMusicXml(project, trackId));
    expect(doc.querySelector('divisions')!.textContent).toBe('4');
    expect(measureLengths).toEqual(Array(8).fill(16));
  });

  it('writes empty measures as rests whose type matches the duration', () => {
    const { project, trackId } = makeProject({ signatures: [[0, 7, 8]], lengthBeats: 7 });
    const { notes, measureLengths } = parseScore(exportProjectToMusicXml(project, trackId));
    expect(measureLengths).toEqual([14, 14]);
    expect(notes.every((n) => n.rest)).toBe(true);
    expect(notes.filter((n) => n.measure === 0).map((n) => n.duration)).toEqual([12, 2]);
  });
});

describe('exportProjectToMusicXml: 拍子変更', () => {
  // 4/4 × 2 小節(拍 0–8)の後、拍 8 から 3/4 × 8 小節(拍 8–32)。3/4 区間の小節線は 8, 11, 14, ...
  const signatures: readonly Signature[] = [[0, 4, 4], [8, 3, 4]];

  it('builds the measure layout from the time-signature map', () => {
    const { project } = makeProject({ signatures, lengthBeats: 32 });
    const layout = buildMeasureLayout(project);
    expect(layout).toHaveLength(10);
    expect(layout.map((m) => m.startDiv / DIVISIONS)).toEqual([0, 4, 8, 11, 14, 17, 20, 23, 26, 29]);
    expect(layout.map((m) => `${m.numerator}/${m.denominator}`)).toEqual([
      '4/4', '4/4', '3/4', '3/4', '3/4', '3/4', '3/4', '3/4', '3/4', '3/4',
    ]);
  });

  it('writes 10 measures with matching lengths and time attributes only where the meter changes', () => {
    const { project, trackId } = makeProject({ signatures, lengthBeats: 32, notes: [[60, 8.5, 1]] });
    const { doc, measureLengths, notes } = parseScore(exportProjectToMusicXml(project, trackId));
    expect(measureLengths).toEqual([16, 16, 12, 12, 12, 12, 12, 12, 12, 12]);
    const measures = Array.from(doc.querySelectorAll('measure'));
    expect(Array.from(measures[0]!.querySelector('attributes')!.children, (e) => e.tagName))
      .toEqual(['divisions', 'key', 'time', 'clef']);
    expect(measures[0]!.querySelector('time beats')!.textContent).toBe('4');
    expect(measures[0]!.querySelector('time beat-type')!.textContent).toBe('4');
    expect(measures[2]!.querySelector('attributes time beats')!.textContent).toBe('3');
    expect(measures[2]!.querySelector('attributes time beat-type')!.textContent).toBe('4');
    measures.forEach((measure, m) => {
      if (m !== 0 && m !== 2) expect(measure.querySelector('attributes')).toBeNull();
    });
    // 拍 8.5–9.5 は小節 3 (拍 8–11) 内に収まり、タイは付かない。
    expect(notes.filter((n) => !n.rest)).toEqual([
      { measure: 2, start: 2, duration: 4, rest: false, step: 'C', ties: [] },
    ]);
  });

  it('ties a note starting at beat 10 for 2 beats across the 3/4 barline at beat 11', () => {
    const { project, trackId } = makeProject({ signatures, lengthBeats: 32, notes: [[60, 10, 2]] });
    const { notes } = parseScore(exportProjectToMusicXml(project, trackId));
    expect(notes.filter((n) => !n.rest).map((n) => `${n.measure}:${n.start}+${n.duration} ${n.ties.join(',')}`))
      .toEqual(['2:8+4 start', '3:0+4 stop']);
  });

  it('ties a note starting at beat 10.5 for 1 beat across the 3/4 barline at beat 11', () => {
    const { project, trackId } = makeProject({ signatures, lengthBeats: 32, notes: [[60, 10.5, 1]] });
    const { notes } = parseScore(exportProjectToMusicXml(project, trackId));
    expect(notes.filter((n) => !n.rest).map((n) => `${n.measure}:${n.start}+${n.duration} ${n.ties.join(',')}`))
      .toEqual(['2:10+2 start', '3:0+2 stop']);
  });

  it('ties a note across the 4/4 to 3/4 change at beat 8', () => {
    const { project, trackId } = makeProject({ signatures, lengthBeats: 32, notes: [[60, 7, 2]] });
    const { notes } = parseScore(exportProjectToMusicXml(project, trackId));
    expect(notes.filter((n) => !n.rest).map((n) => `${n.measure}:${n.start}+${n.duration} ${n.ties.join(',')}`))
      .toEqual(['1:12+4 start', '2:0+4 stop']);
  });

  it('uses quarter-note beats for x/8 meters (6/8 bar = 3 beats = 12 divisions)', () => {
    const { project, trackId } = makeProject({ signatures: [[0, 6, 8]], lengthBeats: 6, notes: [[60, 2, 2]] });
    expect(buildMeasureLayout(project).map((m) => m.lengthDiv)).toEqual([12, 12]);
    const { doc, measureLengths, notes } = parseScore(exportProjectToMusicXml(project, trackId));
    expect(measureLengths).toEqual([12, 12]);
    expect(doc.querySelector('time beat-type')!.textContent).toBe('8');
    expect(tiedChainLengths(notes)).toEqual([8]);
  });

  it('pads the final measure with rests when the song ends mid-bar', () => {
    const { project, trackId } = makeProject({ lengthBeats: 30, notes: [[60, 28, 1]] });
    const { measureLengths, notes } = parseScore(exportProjectToMusicXml(project, trackId));
    expect(measureLengths).toEqual(Array(8).fill(16));
    expect(notes.filter((n) => n.measure === 7).map((n) => `${n.rest ? 'r' : n.step}@${n.start}+${n.duration}`))
      .toEqual(['C@0+4', 'r@4+12']);
  });
});

describe('MusicXML vocal lyrics', () => {
  it('keeps pitch and lyric pairs when swing reverses the sounding order (B2-a)', () => {
    const { project, trackId } = makeProject({ notes: [[60, 0.25, 0.1], [62, 0.38, 0.5]] });
    project.swing = 60;
    const options = { lyrics: ['a', 'b'] };
    const { doc } = parseScore(exportProjectToMusicXml(project, trackId, options));
    const scorePairs = scorePitchLyrics(doc);
    const midiPairs = midiPitchLyrics(projectToVocalMidi(project, trackId, options));

    expect(scorePairs).toEqual([[60, 'a'], [62, 'b']]);
    expect(midiPairs).toEqual([[62, 'b'], [60, 'a']]);
    expect(midiPairs.sort(([a], [b]) => a - b)).toEqual(scorePairs);
  });

  it('drops a note swung past its clip end before assigning lyrics (B2-b)', () => {
    const { project, trackId } = makeProject({ notes: [[60, 0.25, 0.1]] });
    project.swing = 60;
    const track = project.tracks.find((track) => track.id === trackId)!;
    track.clips[0]!.lengthBeats = 0.35;
    const second = createMidiClip(trackId, 1, 1);
    second.notes = [createNoteEvent(62, 0, 1, 100)];
    track.clips.push(second);
    const options = { lyrics: ['a', 'b'] };
    const { doc, notes } = parseScore(exportProjectToMusicXml(project, trackId, options));
    const midi = projectToVocalMidi(project, trackId, options);
    const scorePairs = scorePitchLyrics(doc);

    expect(notes.filter((note) => !note.rest)).toHaveLength(1);
    expect(parseMidiFile(midi).tracks.flatMap((track) => track.notes)).toHaveLength(1);
    expect(scorePairs).toEqual([[62, 'a']]);
    expect(midiPitchLyrics(midi)).toEqual(scorePairs);
  });

  it.each([0, 60])('shares a sixteenth onset across small offsets with swing %i', (swing) => {
    const { project, trackId } = makeProject({ notes: [[60, 0, 1], [64, 0.1, 0.9], [62, 1, 1]] });
    project.swing = swing;
    project.hiHatChoke = false;
    const options = { lyrics: ['あ', 'い', 'う'] };
    const { doc } = parseScore(exportProjectToMusicXml(project, trackId, options));

    expect(scoreLyrics(doc)).toEqual(['あ', 'い']);
    expect(midiLyrics(projectToVocalMidi(project, trackId, options))).toEqual(scoreLyrics(doc));
  });

  it('clamps the last onset and excludes attacks beyond the last complete score measure', () => {
    const { project, trackId } = makeProject({
      lengthBeats: 8, signatures: [[0, 4, 4], [4, 3, 4]],
      notes: [[60, 6.75, 0.25], [64, 6.95, 0.05], [62, 7, 1]],
    });
    project.lengthBeats = 6;
    project.hiHatChoke = false;
    project.swing = 0;
    const options = { lyrics: ['あ', 'い', 'う'] };
    const { doc } = parseScore(exportProjectToMusicXml(project, trackId, options));

    expect(scoreLyrics(doc)).toEqual(['あ']);
    expect(midiLyrics(projectToVocalMidi(project, trackId, options))).toEqual(scoreLyrics(doc));
  });

  it.each([1, 0.5])('matches MIDI lyrics at chord onsets when the second note lasts %s beats', (duration) => {
    const { project, trackId } = makeProject({ notes: [[60, 0, 1], [64, 0, duration], [62, 1, 1]] });
    const options = { lyrics: parseVocalLyrics('あ い う') };
    const lyrics = midiLyrics(projectToVocalMidi(project, trackId, options));
    const { doc } = parseScore(exportProjectToMusicXml(project, trackId, options));

    expect(lyrics).toEqual(['あ', 'い']);
    expect(scoreLyrics(doc)).toEqual(lyrics);
  });

  it('assigns lyrics across loop repetitions and shortens the final note at the clip end', () => {
    const { project, trackId } = makeProject({ lengthBeats: 4, notes: [[60, 0, 1]] });
    const clip = project.tracks.find((track) => track.id === trackId)!.clips[0]!;
    clip.startBeat = 0.5;
    clip.lengthBeats = 2.5;
    clip.loop = true;
    const options = { lyrics: ['あ', 'い', 'う', '余り'] };
    const { doc, notes } = parseScore(exportProjectToMusicXml(project, trackId, options));

    expect(notes.filter((note) => !note.rest).map(({ step, start, duration }) => [step, start, duration]))
      .toEqual([['C', 2, 4], ['C', 6, 4], ['C', 10, 2]]);
    expect(scoreLyrics(doc)).toEqual(['あ', 'い', 'う']);
    expect(midiLyrics(projectToVocalMidi(project, trackId, options))).toEqual(scoreLyrics(doc));
  });

  it('matches vocal MIDI on a chord instrument with automatic accompaniment and no clip notes', () => {
    const { project } = makeProject({ notes: [[60, 0, 1]] });
    const track = findChordTrack(project)!;
    track.clips = [];
    project.chordTrack = [{
      id: 'c-major', startBeat: 0, durationBeats: 1, symbol: 'C', root: 'C', quality: 'major', notes: [0, 4, 7],
    }];
    const options = { lyrics: ['あ'] };
    const bytes = projectToVocalMidi(project, track.id, options);
    const { doc, notes } = parseScore(exportProjectToMusicXml(project, track.id, options));

    expect(notes.filter((note) => !note.rest)).toEqual([]);
    expect(parseMidiFile(bytes).tracks.flatMap((item) => item.notes)).toEqual([]);
    expect(scoreLyrics(doc)).toEqual([]);
    expect(midiLyrics(bytes)).toEqual(scoreLyrics(doc));
  });

  it('keeps the original score byte-for-byte without lyrics', () => {
    const { project, trackId } = makeProject({ notes: [[60, 0, 1]] });
    const original = exportProjectToMusicXml(project, trackId);
    expect(original).not.toContain('<lyric');
    expect(exportProjectToMusicXml(project, trackId, {})).toBe(original);
    expect(exportProjectToMusicXml(project, trackId, { lyrics: [] })).toBe(original);
    expect(exportProjectToMusicXml(project)).toBe(original);
  });

  it('escapes text after notations once per chord, skipping tied continuations and rests', () => {
    const { project, trackId } = makeProject({ notes: [[60, 3, 3.25], [64, 3, 3.25], [67, 7, 1]] });
    const xml = exportProjectToMusicXml(project, trackId, { lyrics: ['あ<&>', 'い', '余り'] });
    expect(xml).toContain('</notations><lyric number="1"><syllabic>single</syllabic><text>あ&lt;&amp;&gt;</text></lyric></note>');
    const { doc } = parseScore(xml);
    expect(Array.from(doc.querySelectorAll('lyric text'), (t) => t.textContent)).toEqual(['あ<&>', 'い']);
    expect(doc.querySelector('chord ~ lyric, tie[type="stop"] ~ lyric, rest ~ lyric')).toBeNull();
    expect(xml.replace(/<lyric .*?<\/lyric>/g, '')).toBe(exportProjectToMusicXml(project, trackId));
  });
});
