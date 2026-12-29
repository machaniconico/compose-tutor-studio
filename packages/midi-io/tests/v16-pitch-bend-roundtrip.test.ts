import { describe, expect, it } from 'vitest';
import { createEmptyProject } from '@cts/project-model';
import { importMidiIntoProject, parseMidiFile, projectToMidi } from '../src/index.js';

it('roundtrips positive pitch bends without losing a 14-bit step', () => {
  const bytes = Uint8Array.of(
    0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, 1, 0xe0,
    0x4d, 0x54, 0x72, 0x6b, 0, 0, 0, 21,
    0, 0xe0, 0, 0x60,
    0, 0x90, 60, 90,
    1, 0xe0, 0x7e, 0x7f,
    0x83, 0x5f, 0x80, 60, 0,
    0, 0xff, 0x2f, 0,
  );
  const imported = importMidiIntoProject(createEmptyProject(), bytes);
  if (!imported.ok) throw new Error(imported.message);
  const exported = projectToMidi(imported.project);
  expect(exported.some((status, i) =>
    (status & 0xf0) === 0xe0 && exported[i + 1] === 0x7e && exported[i + 2] === 0x7f)).toBe(true);
  expect(parseMidiFile(bytes).tracks[0]?.controlEvents?.[0]?.value).toBe(4096 / 8191);
});

describe('negative pitch bend roundtrip', () => {
  const pitchBendFile = (lsb: number, msb: number): Uint8Array => Uint8Array.of(
    0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, 1, 0xe0,
    0x4d, 0x54, 0x72, 0x6b, 0, 0, 0, 17,
    0, 0xe0, lsb, msb,
    0, 0x90, 60, 90,
    0x83, 0x60, 0x80, 60, 0,
    0, 0xff, 0x2f, 0,
  );
  const pitchBends = (bytes: Uint8Array): number[] => {
    const found: number[] = [];
    bytes.forEach((status, index) => {
      if ((status & 0xf0) === 0xe0 && bytes[index - 1] === 0) {
        found.push(bytes[index + 1]! | (bytes[index + 2]! << 7));
      }
    });
    return found;
  };

  it.each([
    ['E0 01 00', 0x01, 0x00, 1],
    ['E0 00 20', 0x00, 0x20, 4096],
  ])('keeps %s exact across repeated roundtrips', (_label, lsb, msb, raw14) => {
    let bytes = pitchBendFile(lsb, msb);
    for (let pass = 0; pass < 3; pass += 1) {
      const imported = importMidiIntoProject(createEmptyProject(), bytes);
      if (!imported.ok) throw new Error(imported.message);
      const points = imported.project.tracks.flatMap((track) =>
        track.clips.flatMap((clip) => clip.controlPoints ?? []));
      expect(points.map(({ control, value }) => ({ control, value })))
        .toEqual([{ control: 'pitchBend', value: (raw14 - 8192) / 8191 }]);
      bytes = projectToMidi(imported.project);
      expect(pitchBends(bytes)).toEqual([raw14]);
    }
  });
});
