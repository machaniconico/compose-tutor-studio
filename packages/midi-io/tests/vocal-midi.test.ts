import { describe, expect, it } from 'vitest';
import { createEmptyProject, createMidiClip, createNoteEvent, findChordTrack } from '@cts/project-model';
import { MidiExportError, parseMidiFile, parseVocalLyrics, projectToMidi, projectToVocalMidi } from '../src';

function song() {
  const project = createEmptyProject({ bpm: 120 });
  const lead = project.tracks.find((t) => t.type === 'instrument')!;
  const clip = createMidiClip(lead.id, 0, 4);
  clip.notes = [createNoteEvent(67, 0, 1, 100), createNoteEvent(60, 0, 1, 100),
    createNoteEvent(62, 1, 1, 90)];
  lead.clips = [clip];
  return { project, lead, clip };
}

describe('parseVocalLyrics', () => {
  it('splits Japanese and ASCII whitespace and skips empty syllables', () => {
    expect(parseVocalLyrics('  あ　い\r\n う\tえ ')).toEqual(['あ', 'い', 'う', 'え']);
    expect(parseVocalLyrics('　 ')).toEqual([]);
  });
  it('cuts at 256 UTF-8 bytes and 4096 syllables without splitting emoji', () => {
    const prefix = 'あ'.repeat(84);
    expect(parseVocalLyrics(prefix + '🎵x ' + prefix + 'a🎵')).toEqual([prefix + '🎵', prefix + 'a']);
    expect(parseVocalLyrics('ら '.repeat(4097))).toEqual(Array(4096).fill('ら'));
  });
});

function conductor(bytes: Uint8Array) {
  return bytes.slice(14, 22 + new DataView(bytes.buffer, bytes.byteOffset).getUint32(18));
}

describe('projectToVocalMidi', () => {
  it('keeps the conductor with linear ramp and writes UTF-8 lyrics before pitch-sorted onsets', () => {
    const { project, lead } = song();
    project.tempoMap = [
      { id: 'a', beat: 0, bpm: 120, curve: 'linear' },
      { id: 'b', beat: 4, bpm: 90 },
    ];
    const before = projectToMidi(project);
    const bytes = projectToVocalMidi(project, lead.id, { lyrics: ['あ'], defaultLyric: '🎵' });
    expect([...bytes.slice(8, 12)]).toEqual([0, 1, 0, 2]);
    expect(conductor(bytes)).toEqual(conductor(before));
    const melody = bytes.slice(22 + conductor(bytes).length);
    const first = melody.findIndex((b, i) => b === 0xff && melody[i + 1] === 5);
    expect([...melody.slice(first)]).toEqual([
      0xff, 5, 3, 0xe3, 0x81, 0x82, 0, 0x90, 60, 100, 0, 0x90, 67, 100,
      0x83, 0x60, 0x80, 67, 0, 0, 0x80, 60, 0,
      0, 0xff, 5, 4, 0xf0, 0x9f, 0x8e, 0xb5, 0, 0x90, 62, 90,
      0x83, 0x60, 0x80, 62, 0, 0, 0xff, 0x2f, 0,
    ]);
    expect(projectToMidi(project)).toEqual(before);
  });
  it.each([
    [0, 0, 0.1, [0], 60, 64],
    // Swing moves beat 0.25 to 0.4, after the other note in its original bucket.
    [60, 0.25, 0.3, [0x81, 0x10], 64, 60],
  ] as const)('writes one lyric before the earliest Note On per score onset (swing %i)',
    (swing, start, offset, delta, firstPitch, secondPitch) => {
      const { project, lead, clip } = song();
      project.swing = swing;
      project.hiHatChoke = false;
      clip.notes = [
        createNoteEvent(64, offset, 1 - offset, 100),
        createNoteEvent(60, start, 1 - start, 100),
        createNoteEvent(62, 1, 1, 100),
      ];
      const bytes = projectToVocalMidi(project, lead.id, { lyrics: ['a', 'b', 'c'] });
      const melody = bytes.slice(22 + conductor(bytes).length);
      const starts = [...melody.keys()].filter((i) => melody[i] === 0xff && melody[i + 1] === 5);
      expect(starts).toHaveLength(2);
      const first = starts[0]!;
      expect([...melody.slice(first - delta.length, first + 12)]).toEqual([
        ...delta, 0xff, 5, 1, 97, 0, 0x90, firstPitch, 100, 48, 0x90, secondPitch, 100,
      ]);
      expect([...melody.slice(starts[1]!, starts[1]! + 8)]).toEqual([0xff, 5, 1, 98, 0, 0x90, 62, 100]);
    });
  it('writes lyrics at the swung ticks in reversed syllable order when onsets cross', () => {
    const { project, lead, clip } = song();
    project.swing = 60;
    clip.notes = [createNoteEvent(60, 0.25, 0.1, 100), createNoteEvent(62, 0.38, 0.5, 100)];
    const bytes = projectToVocalMidi(project, lead.id, { lyrics: ['a', 'b'] });
    const melody = bytes.slice(22 + conductor(bytes).length);
    const first = melody.findIndex((byte, index) => byte === 0xff && melody[index + 1] === 0x05);

    expect([...melody.slice(first - 2, first + 17)]).toEqual([
      0x81, 0x36, 0xff, 0x05, 1, 98, 0, 0x90, 62, 100, // Tick 182: 62 = b
      10, 0xff, 0x05, 1, 97, 0, 0x90, 60, 100, // Tick 192: 60 = a
    ]);
  });
  it('keeps chord markers but omits generated accompaniment on the chord instrument', () => {
    const { project } = song();
    const track = findChordTrack(project)!;
    track.clips = [];
    project.chordTrack = [{
      id: 'c-major', startBeat: 0, durationBeats: 1, symbol: 'C', root: 'C', quality: 'major', notes: [0, 4, 7],
    }];
    const regular = projectToMidi(project);
    const vocal = projectToVocalMidi(project, track.id, { lyrics: ['あ'] });

    expect(parseMidiFile(regular).tracks.find((item) => item.name === track.name)!.notes).toHaveLength(3);
    expect(parseMidiFile(vocal).tracks.flatMap((item) => item.notes)).toEqual([]);
    expect(conductor(vocal)).toEqual(conductor(regular));
    expect(projectToMidi(project)).toEqual(regular);
  });
  it('uses variable lengths and consumes one syllable per loop occurrence', () => {
    const { project, lead, clip } = song();
    clip.loop = true;
    clip.notes = [createNoteEvent(60, 0, 1, 100)];
    const bytes = projectToVocalMidi(project, lead.id, { lyrics: ['a'.repeat(256), 'b', 'c'] });
    const starts = [...bytes.keys()].filter((i) => bytes[i] === 255 && bytes[i+1] === 5);
    expect(starts).toHaveLength(3);
    expect([...bytes.slice(starts[0]! + 2, starts[0]! + 4)]).toEqual([0x82, 0]);
  });
  it('rejects unknown and non-instrument tracks and overlapping notes', () => {
    const { project, lead, clip } = song();
    for (const id of ['missing', project.tracks.find((t) => t.type !== 'instrument')!.id]) {
      const run = () => projectToVocalMidi(project, id);
      expect(run).toThrow(MidiExportError);
      expect(run).toThrow(expect.objectContaining({ code: 'invalid-project' }));
    }
    clip.notes!.push(createNoteEvent(60, 0.5, 1, 100));
    expect(() => projectToVocalMidi(project, lead.id)).toThrow(expect.objectContaining({ code: 'overlapping-note' }));
  });
  it('counts lyrics against the event limit', () => {
    const { project, lead, clip } = song();
    clip.loop = true;
    clip.lengthBeats = project.lengthBeats = 67_000;
    project.hiHatChoke = false;
    clip.notes = [createNoteEvent(60, 0, 1, 100)];
    expect(() => projectToVocalMidi(project, lead.id)).not.toThrow();
    expect(() => projectToVocalMidi(project, lead.id, { defaultLyric: 'a' }))
      .toThrow(expect.objectContaining({ code: 'event-limit-exceeded' }));
  });
});
