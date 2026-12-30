import { describe, expect, it } from 'vitest';
import {
  createEmptyProject, createNoteEvent, flattenMidiTakeFolder, groupMidiClipsIntoTakeFolder,
  paintMidiCompRange, PPQ, type Project, type V15Result,
} from '@cts/project-model';
import { importMidiIntoProject, parseMidiFile, projectToMidi } from '../src/index.js';

function requireEdit<T>(result: V15Result<T>) {
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result;
}

function exportMelody(project: Project) {
  const track = parseMidiFile(projectToMidi(project)).tracks.find(track => track.name === 'Melody')!;
  return {
    notes: track.notes,
    controls: track.controlEvents?.map(({ control, beat, value }) => ({ control, beat, value })),
  };
}

it.each([4, 8])('S5 keeps CC64 events at the flattened clip end at beat %s in SMF', right => {
  const project = createEmptyProject({ lengthBars: 2 });
  const track = project.tracks.find(track => track.name === 'Melody')!;
  const clip = track.clips[0]!;
  clip.notes = [createNoteEvent(64, 0, 1, 90)];
  clip.controlPoints = [
    { id: 'down', control: 'sustain', beat: 0, value: 1 },
    { id: 'a-up', control: 'sustain', beat: right, value: 0 },
    ...(right === 4 ? [
      { id: 'z-down', control: 'sustain' as const, beat: right, value: 1 },
      { id: 'zz-up', control: 'sustain' as const, beat: right, value: 0 },
    ] : []),
  ];
  const before = exportMelody(project);
  const copy = {
    ...structuredClone(clip), id: 'second-clip',
    notes: right === 8 ? [createNoteEvent(64, 0, 1, 90)] : [],
    controlPoints: right === 8
      ? clip.controlPoints.map(point => ({ ...point, id: 'copy-' + point.id })) : [],
  };
  track.clips.push(copy);
  const grouped = requireEdit(groupMidiClipsIntoTakeFolder(project, { clipIds: [clip.id, copy.id] }));
  const comp = right === 8 ? grouped.project : requireEdit(paintMidiCompRange(grouped.project, {
    folderId: grouped.folderId, takeId: grouped.takeIds[1]!, startBeat: right, endBeat: 8,
  })).project;
  const flat = requireEdit(flattenMidiTakeFolder(comp, grouped)).project;
  expect(before.controls).toEqual(clip.controlPoints.map(({ control, beat, value }) => ({ control, beat, value })));
  expect(exportMelody(flat)).toEqual(before);
});

it('S5 exports CC11 from a flattened take with no notes', () => {
  const project = createEmptyProject({ lengthBars: 2 });
  const track = project.tracks.find(track => track.name === 'Melody')!;
  const clip = track.clips[0]!;
  clip.notes = [];
  clip.controlPoints = [{ id: 'expression', control: 'expression', beat: 1, value: 0.5 }];
  const before = exportMelody(project);
  const copy = { ...clip, id: 'second-clip',
    controlPoints: [{ ...clip.controlPoints[0]!, id: 'copy-expression' }] };
  track.clips.push(copy);
  const grouped = requireEdit(groupMidiClipsIntoTakeFolder(project, { clipIds: [clip.id, copy.id] }));
  const flat = requireEdit(flattenMidiTakeFolder(grouped.project, grouped)).project;
  expect(before).toEqual({
    notes: [], controls: [{ control: 'expression', beat: 1, value: 64 / 127 }],
  });
  expect(exportMelody(flat)).toEqual(before);
});

it('exports resolved SMF with the raw note loop period even when CC64 extends the note', () => {
  const project = createEmptyProject({ lengthBars: 1 });
  project.hiHatChoke = true;
  const loopTrack = project.tracks.find(track => track.name === 'Melody')!;
  const loop = loopTrack.clips[0]!;
  loop.loop = true;
  loop.notes = [createNoteEvent(64, 0, 2, 90)];
  loop.controlPoints = [
    { id: 'pedal-down', control: 'sustain', beat: 0, value: 1 },
    { id: 'pedal-up', control: 'sustain', beat: 3, value: 0 },
  ];
  const bass = project.tracks.find(track => track.name === 'Bass')!;
  // Two adjacent ticks hold 256 notes in one density window without overlapping a MIDI pitch.
  bass.clips[0]!.notes = Array.from({ length: 256 }, (_, index) =>
    createNoteEvent(index % 128, 3 + Math.floor(index / 128) / PPQ, 1 / PPQ, 90));

  const exported = parseMidiFile(projectToMidi(project));
  expect(exported.tracks.find(track => track.name === loopTrack.name)?.notes.map(note => note.startBeat))
    .toEqual([0, 2]);
  expect(exported.tracks.find(track => track.name === bass.name)?.notes).toHaveLength(256);
});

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
