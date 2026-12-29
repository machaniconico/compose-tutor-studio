import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createEmptyProject,
  decodeProject,
  duplicateClip,
  splitClip,
  type NoteEvent,
  type Project,
} from '@cts/project-model';
import { installLocalStorage } from './localStorageStub';

let useStore: typeof import('../src/state/store')['useStore'];
let editor: typeof import('../src/state/editorActions');
let edits: typeof import('../src/state/noteEditActions');
let clipboardModule: typeof import('../src/state/noteClipboard');
let tools: typeof import('../src/state/noteToolActions');
let groove: typeof import('../src/state/grooveActions');
let transpose: typeof import('../src/state/transposeActions');

beforeAll(async () => {
  installLocalStorage();
  ({ useStore } = await import('../src/state/store'));
  editor = await import('../src/state/editorActions');
  edits = await import('../src/state/noteEditActions');
  clipboardModule = await import('../src/state/noteClipboard');
  tools = await import('../src/state/noteToolActions');
  groove = await import('../src/state/grooveActions');
  transpose = await import('../src/state/transposeActions');
});

const CLIP = 'mel';
const IDS = ['full', 'pressure-only', 'articulation-only', 'plain'];

/** id ごとに違うキーの組み合わせ。値だけでなくキーの有無も確かめる。 */
const PERFORMANCE: Readonly<Record<string, Partial<NoteEvent>>> = {
  full: { expression: { pressure: 0 }, articulationId: 'art-1' },
  'pressure-only': { expression: { pressure: 0 } },
  'articulation-only': { articulationId: 'art-1' },
  plain: {},
};

function song(): Project {
  const base = createEmptyProject({ key: 'C', scale: 'major' });
  const melody = base.tracks.find((track) => track.role === 'learning.melody')!;
  const project: Project = {
    ...base,
    tracks: base.tracks.map((track) => track.id !== melody.id ? track : {
      ...track,
      clips: [{
        id: CLIP, trackId: track.id, type: 'midi', startBeat: 0, lengthBeats: 16, loop: false,
        notes: IDS.map((id, index) => ({
          id, pitch: 61 + index * 2, startBeat: 1.125 + index * 0.25, durationBeats: 1, velocity: 90,
          ...structuredClone(PERFORMANCE[id]),
        })),
      }],
    }),
    expressionMaps: [{
      id: 'map-1', name: 'Lead', trackId: melody.id,
      articulations: [
        { id: 'art-1', name: 'Accent', shortName: 'A' },
        { id: 'art-2', name: 'Soft', shortName: 'S' },
      ],
    }],
  };
  const decoded = decodeProject(project);
  if (!decoded.ok) throw new Error(JSON.stringify(decoded));
  return project;
}

const currentNotes = (): NoteEvent[] => useStore.getState().project.tracks
  .flatMap((track) => track.clips)
  .find((clip) => clip.id === CLIP)?.notes ?? [];

/** toStrictEqual は `undefined` の値を持つキーと、キーなしを区別する。 */
function performanceOf(note: NoteEvent): Partial<NoteEvent> {
  const { id: _id, pitch: _pitch, startBeat: _start, durationBeats: _duration, velocity: _velocity, ...rest } = note;
  return rest;
}

function expectPerformanceKept(notes: readonly NoteEvent[]): void {
  expect(notes.map(({ id }) => id)).toEqual(IDS);
  for (const note of notes) expect(performanceOf(note), note.id).toStrictEqual(PERFORMANCE[note.id]);
}

beforeEach(() => {
  useStore.setState({ project: { ...song(), id: useStore.getState().project.id }, past: [], future: [] });
});

describe('v16 note performance survives every note edit', () => {
  it.each<[string, () => unknown]>([
    ['commitNoteUpdates pitch', () => editor.commitNoteUpdates(CLIP, IDS.map((id, i) => ({ id, patch: { pitch: 40 + i } })))],
    ['commitNoteUpdates start', () => editor.commitNoteUpdates(CLIP, IDS.map((id, i) => ({ id, patch: { startBeat: 4 + i } })))],
    ['commitNoteUpdates duration', () => editor.commitNoteUpdates(CLIP, IDS.map((id) => ({ id, patch: { durationBeats: 2 } })))],
    ['commitNoteUpdates velocity', () => editor.commitNoteUpdates(CLIP, IDS.map((id) => ({ id, patch: { velocity: 45 } })))],
    ['quantizeNotes', () => editor.quantizeNotes(CLIP, IDS, 1)],
    ['setNoteVelocity', () => editor.setNoteVelocity(CLIP, IDS, 44)],
    ['store.updateNote', () => IDS.forEach((id) => useStore.getState().updateNote(CLIP, id, { velocity: 43 }))],
    ['quantizeNotesWithStrength', () => groove.quantizeNotesWithStrength(CLIP, IDS, 1, 50)],
    ['humanizeNotes', () => groove.humanizeNotes(CLIP, IDS, { timingTicks: 10, velocity: 20, seed: 7 })],
    ['transposeSelectedNotes', () => edits.transposeSelectedNotes(CLIP, IDS, { semitones: 2 })],
    ['fitSelectedNotesToScale', () => edits.fitSelectedNotesToScale(CLIP, IDS)],
    ['transposeSong', () => transpose.transposeSong(2)],
    ['legato', () => tools.legatoSelectedNotes(CLIP, IDS)],
    ['staccato', () => tools.staccatoSelectedNotes(CLIP, IDS)],
    ['nudge', () => tools.nudgeSelectedNotes(CLIP, IDS, 1, 0.25)],
    ['velocity ramp', () => tools.rampSelectedVelocity(CLIP, IDS, 20, 110)],
    ['fixed length', () => tools.setSelectedNotesFixedLength(CLIP, IDS, 0.5)],
    ['time scale', () => tools.scaleSelectedNotesTime(CLIP, IDS, 2)],
    ['reverse', () => tools.reverseSelectedNotes(CLIP, IDS)],
    ['invert', () => tools.invertSelectedNotesPitch(CLIP, IDS)],
  ])('%s', (_name, edit) => {
    const before = currentNotes();
    edit();
    expect(currentNotes()).not.toEqual(before);
    expectPerformanceKept(currentNotes());
  });

  it('strum keeps performance on shifted notes', () => {
    editor.commitNoteUpdates(CLIP, IDS.map((id) => ({ id, patch: { startBeat: 2 } })));
    expect(tools.strumSelectedNotes(CLIP, IDS, 10, 'up')).toMatchObject({ ok: true, changed: true });
    expectPerformanceKept(currentNotes());
  });

  it('split keeps performance on both halves, and join keeps it on the surviving note', () => {
    useStore.setState((state) => ({ transport: { ...state.transport, positionBeat: 2 } }));
    const split = tools.splitSelectedNotesAtPlayhead(CLIP, ['full']);
    if (!split.ok) throw new Error(split.reason);
    const halves = currentNotes().filter(({ pitch }) => pitch === 61);
    expect(halves).toHaveLength(2);
    for (const half of halves) expect(performanceOf(half)).toStrictEqual(PERFORMANCE.full);
    expect(tools.joinSelectedNotes(CLIP, halves.map(({ id }) => id))).toMatchObject({ ok: true, changed: true });
    expectPerformanceKept(currentNotes());
  });

  it('duplicate and copy/paste keep performance without sharing expression objects', () => {
    const duplicates = editor.duplicateNotes(CLIP, IDS, 4);
    expect(duplicates.map(performanceOf)).toStrictEqual(IDS.map((id) => PERFORMANCE[id]));
    expect(duplicates[0]!.expression).not.toBe(currentNotes()[0]!.expression);

    expect(edits.copySelectedNotes(CLIP, IDS)).toMatchObject({ ok: true });
    useStore.setState((state) => ({ transport: { ...state.transport, positionBeat: 10 } }));
    const pasted = edits.pasteClipboardNotes(CLIP, 'auto');
    if (!pasted.ok) throw new Error(pasted.reason);
    const copies = currentNotes().filter(({ id }) => pasted.noteIds.includes(id));
    expect(copies.map(performanceOf)).toStrictEqual(IDS.map((id) => PERFORMANCE[id]));
  });

  it('clip duplicate and clip split keep performance', () => {
    const project = useStore.getState().project;
    const notesIn = (next: Project, clipId: string): NoteEvent[] =>
      next.tracks.flatMap((track) => track.clips).find(({ id }) => id === clipId)?.notes ?? [];

    const copied = duplicateClip(project, CLIP, { startBeat: 16, linked: false });
    if (!copied.ok) throw new Error(copied.reason);
    expect(notesIn(copied.project, copied.clipId).map(performanceOf)).toStrictEqual(IDS.map((id) => PERFORMANCE[id]));

    const split = splitClip(project, CLIP, 1);
    if (!split.ok) throw new Error(split.reason);
    expect(notesIn(split.project, split.rightClipId).map(performanceOf)).toStrictEqual(IDS.map((id) => PERFORMANCE[id]));
  });

  it('store.addNote adopts the performance it is given', () => {
    IDS.forEach((id, index) => useStore.getState().addNote(CLIP, {
      id: `added-${id}`, pitch: 80, startBeat: 6 + index, durationBeats: 1, velocity: 90, ...PERFORMANCE[id],
    }));
    const added = currentNotes().filter(({ id }) => id.startsWith('added-'));
    expect(added.map(performanceOf)).toStrictEqual(IDS.map((id) => PERFORMANCE[id]));
  });

  it('store.updateNote commits a performance-only patch and ignores an equal one', () => {
    const { updateNote } = useStore.getState();
    updateNote(CLIP, 'full', { expression: { pressure: 0 }, articulationId: 'art-1' });
    expect(useStore.getState().past).toHaveLength(0);
    updateNote(CLIP, 'full', { expression: { pressure: 0.5 } });
    updateNote(CLIP, 'full', { articulationId: 'art-2' });
    expect(useStore.getState().past).toHaveLength(2);
    expect(performanceOf(currentNotes()[0]!)).toStrictEqual({ expression: { pressure: 0.5 }, articulationId: 'art-2' });
  });

  it('store.addNote and store.updateNote do not share the expression they are given', () => {
    const { addNote, updateNote } = useStore.getState();
    const expression = { pressure: 0.5 };
    addNote(CLIP, { id: 'added', pitch: 80, startBeat: 6, durationBeats: 1, velocity: 90, expression });
    updateNote(CLIP, 'full', { expression });
    const { project, past } = useStore.getState();
    expect(past).toHaveLength(2);
    expression.pressure = 2;
    for (const id of ['added', 'full']) {
      expect(currentNotes().find((note) => note.id === id)?.expression, id).toStrictEqual({ pressure: 0.5 });
    }
    expect(decodeProject(project).ok).toBe(true);
  });

  const boom = (): never => { throw new Error('boom'); };
  it.each<[string, () => object]>([
    ['throwing getter in expression', () => ({ expression: { get pressure() { return boom(); } } })],
    ['throwing expression getter', () => ({ get expression() { return boom(); } })],
    ['class instance', () => ({ expression: new (class { pressure = 0.5; })() })],
    ['array', () => ({ expression: [] })],
    ['null', () => ({ expression: null })],
    ['unknown key', () => ({ expression: { pressure: 0.5, extra: 1 } })],
    ['undefined value', () => ({ expression: { pressure: undefined } })],
    ['negative zero', () => ({ expression: { pressure: -0 } })],
    ['out of range', () => ({ expression: { pressure: 1.5 } })],
    ['empty', () => ({ expression: {} })],
  ])('store and paste refuse an unsafe expression without throwing: %s', (_name, make) => {
    const before = useStore.getState();
    const base = { id: 'added', pitch: 80, startBeat: 6, durationBeats: 1, velocity: 90 };
    // Object.assign や spread は getter を実行するので、descriptor ごと写す。
    const withInput = (target: object): never =>
      Object.defineProperties(target, Object.getOwnPropertyDescriptors(make())) as never;
    expect(() => before.addNote(CLIP, withInput({ ...base }))).not.toThrow();
    expect(() => before.updateNote(CLIP, 'full', withInput({}))).not.toThrow();
    const after = useStore.getState();
    expect(after.project).toBe(before.project);
    expect(after.past).toBe(before.past);
    expect(after.saveState.revision).toBe(before.saveState.revision);

    const entry = withInput({ pitch: 80, offsetTicks: 0, durationTicks: 480, velocity: 90 });
    expect(edits.pasteNotesIntoProject(before.project, CLIP, { originTicks: 0, notes: [entry] }, 6 * 480)).toEqual({
      ok: false, reason: '貼り付け先のトラックで使えない奏法などがあるため、貼り付けられません。',
    });
  });

  it.each(['id', 'pitch', 'startBeat', 'durationBeats', 'velocity', 'articulationId', 'expression'])(
    'store.addNote and store.updateNote refuse a %s accessor without running it',
    (key) => {
      const before = useStore.getState();
      let reads = 0;
      const withAccessor = (target: object, accessor: PropertyDescriptor): never =>
        Object.defineProperty(target, key, { enumerable: true, configurable: true, ...accessor }) as never;
      const base = { id: 'added', pitch: 80, startBeat: 6, durationBeats: 1, velocity: 90 };
      for (const accessor of [{ get: () => { reads += 1; return boom(); } }, { set: () => undefined }]) {
        expect(() => before.addNote(CLIP, withAccessor({ ...base }, accessor))).not.toThrow();
        expect(() => before.updateNote(CLIP, 'full', withAccessor({ velocity: 40 }, accessor))).not.toThrow();
      }
      expect(reads).toBe(0);
      const after = useStore.getState();
      expect(after.project).toBe(before.project);
      expect(after.past).toBe(before.past);
      expect(after.future).toBe(before.future);
      expect(after.saveState.revision).toBe(before.saveState.revision);
    },
  );

  it('store.addNote and store.updateNote refuse a literal throwing articulationId getter', () => {
    const before = useStore.getState();
    expect(() => before.addNote(CLIP, {
      id: 'added', pitch: 80, startBeat: 6, durationBeats: 1, velocity: 90,
      get articulationId(): string { throw new Error('boom'); },
    })).not.toThrow();
    expect(() => before.updateNote(CLIP, 'full', {
      get articulationId(): string { throw new Error('boom'); },
    })).not.toThrow();
    const after = useStore.getState();
    expect(after.project).toBe(before.project);
    expect(after.past).toBe(before.past);
    expect(after.future).toBe(before.future);
  });

  it('store.updateNote ignores expression key order but not key presence', () => {
    const { updateNote } = useStore.getState();
    updateNote(CLIP, 'full', { expression: { pressure: 0, timbre: 1 } });
    const { past, saveState } = useStore.getState();
    expect(past).toHaveLength(1);
    updateNote(CLIP, 'full', { expression: { timbre: 1, pressure: 0 } });
    updateNote(CLIP, 'full', { expression: { pressure: 0, timbre: 1 } });
    expect(useStore.getState().past).toHaveLength(1);
    expect(useStore.getState().saveState.revision).toBe(saveState.revision);
    updateNote(CLIP, 'full', { expression: { timbre: 1 } });
    expect(useStore.getState().past).toHaveLength(2);
    expect(currentNotes()[0]!.expression).toStrictEqual({ timbre: 1 });
  });
});

/** メロディーのクリップ `mel`(0 拍目から)と、ベースのクリップ `bass`(8 拍目から)を持つ曲。 */
function twoTrackSong(): Project {
  const base = createEmptyProject({ key: 'C', scale: 'major' });
  const clips: Readonly<Record<string, { id: string; startBeat: number; notes: NoteEvent[] }>> = {
    'learning.melody': {
      id: 'mel', startBeat: 0,
      notes: [60, 64, 67].map((pitch, i) => ({ id: `n${i}`, pitch, startBeat: i, durationBeats: 1, velocity: 90 })),
    },
    'learning.bass': {
      id: 'bass', startBeat: 8,
      notes: [{ id: 'b0', pitch: 36, startBeat: 0, durationBeats: 2, velocity: 90 }],
    },
  };
  return {
    ...base,
    chordTrack: [],
    tracks: base.tracks.map((track) => {
      const clip = clips[track.role ?? ''];
      return clip
        ? { ...track, clips: [{ ...clip, trackId: track.id, type: 'midi', lengthBeats: 8, loop: false }] }
        : track;
    }),
  };
}

function clipNotes(project: Project, clipId: string): NoteEvent[] {
  const clip = project.tracks.flatMap((track) => track.clips).find(({ id }) => id === clipId);
  if (!clip) throw new Error(`missing clip ${clipId}`);
  return clip.notes ?? [];
}

describe('v16 note performance data', () => {
  const performance = { expression: { pressure: 0.75, timbre: 0, pitchBendCents: 20 }, articulationId: 'accent' };

  beforeEach(() => {
    const project = { ...twoTrackSong(), id: useStore.getState().project.id };
    const melody = project.tracks.find(track => track.role === 'learning.melody')!;
    project.expressionMaps = [{
      id: 'map', name: 'Melody', trackId: melody.id,
      articulations: [{ id: 'accent', name: 'Accent', shortName: 'A' }],
    }];
    Object.assign(clipNotes(project, 'mel')[0]!, structuredClone(performance));
    clipboardModule.setNoteClipboard(null);
    useStore.setState(s => ({
      project, past: [], future: [], transport: { ...s.transport, positionBeat: 4 },
      editor: { ...s.editor, selectedNoteIds: ['n0', 'n1'] },
    }));
  });

  it.each(['duplicateNotes', 'duplicateNotesAt'])('%s preserves values and absent keys', action => {
    const { duplicateNotes, duplicateNotesAt } = editor;
    const source = clipNotes(useStore.getState().project, 'mel');
    const copies = action === 'duplicateNotes'
      ? duplicateNotes('mel', ['n0', 'n1'], 4)
      : duplicateNotesAt('mel', source.slice(0, 2).map(n => ({
        sourceId: n.id, startBeat: n.startBeat + 4, pitch: n.pitch + 1,
      })));
    expect(copies[0]).toMatchObject(performance);
    expect(copies[0]?.expression).not.toBe(source[0]?.expression);
    expect(copies[1]).not.toHaveProperty('expression');
    expect(copies[1]).not.toHaveProperty('articulationId');
  });

  it.each(['copySelectedNotes', 'cutSelectedNotes'] as const)('%s isolates clipboard and pasted values', action => {
    const source = clipNotes(useStore.getState().project, 'mel')[0]!;
    expect(edits[action]('mel', ['n0', 'n1']).ok).toBe(true);
    const clipboard = clipboardModule.getNoteClipboard()!;
    expect(clipboard.notes[0]).toMatchObject(performance);
    expect(clipboard.notes[0]?.expression).not.toBe(source.expression);
    expect(edits.pasteClipboardNotes('mel', 'auto').ok).toBe(true);
    const pasted = clipNotes(useStore.getState().project, 'mel').slice(-2);
    expect(pasted[0]).toMatchObject(performance);
    expect(pasted[0]?.expression).not.toBe(clipboard.notes[0]?.expression);
    expect(pasted[1]).not.toHaveProperty('expression');
    expect(pasted[1]).not.toHaveProperty('articulationId');
  });

  it('allows expression alone on another track without adding an articulation key', () => {
    const source = clipNotes(useStore.getState().project, 'mel')[0]!;
    delete source.articulationId;
    expect(edits.copySelectedNotes('mel', ['n0']).ok).toBe(true);
    expect(edits.pasteClipboardNotes('bass', 'original').ok).toBe(true);
    const pasted = clipNotes(useStore.getState().project, 'bass').at(-1);
    expect(pasted?.expression).toEqual(performance.expression);
    expect(pasted).not.toHaveProperty('articulationId');
  });

  it('rejects the entire paste when the destination lacks the articulation', () => {
    expect(edits.copySelectedNotes('mel', ['n0', 'n1']).ok).toBe(true);
    const before = useStore.getState();
    expect(edits.pasteClipboardNotes('bass', 'original').ok).toBe(false);
    const after = useStore.getState();
    expect(after.project).toBe(before.project);
    expect(after.past).toBe(before.past);
    expect(after.future).toBe(before.future);
    expect(after.editor.selectedNoteIds).toBe(before.editor.selectedNoteIds);
    expect(edits.pasteNotesIntoProject(before.project, 'bass', clipboardModule.getNoteClipboard(), 0).ok).toBe(false);
  });
});

describe('pasteNotesIntoProject refuses ids that would break global uniqueness', () => {
  const board = (count: number) => ({
    notes: Array.from({ length: count }, (_, index) => ({
      pitch: 40 + index, offsetTicks: 0, durationTicks: 480, velocity: 90,
    })),
  }) as unknown as NonNullable<ReturnType<typeof clipboardModule.getNoteClipboard>>;
  const paste = (project: Project, ids: readonly unknown[]) => {
    const queue = [...ids];
    return edits.pasteNotesIntoProject(project, CLIP, board(ids.length), 8 * 480, () => queue.shift() as string);
  };

  it('refuses an existing articulation id returned by makeId', () => {
    const project = song();
    const before = structuredClone(project);
    expect(edits.pasteNotesIntoProject(project, CLIP, board(1), 8 * 480, () => 'art-1')).toMatchObject({ ok: false });
    expect(project).toStrictEqual(before);
  });

  it('refuses the id of any other kind of entity', () => {
    const project = song();
    const track = project.tracks[0]!;
    for (const id of [project.id, track.id, CLIP, 'full', 'map-1', project.tempoMap[0]!.id]) {
      expect(paste(project, [id]).ok, id).toBe(false);
    }
  });

  it('refuses the whole paste when only a later id collides', () => {
    expect(paste(song(), ['new-1', 'art-1']).ok).toBe(false);
    expect(paste(song(), ['new-1', 'new-1']).ok).toBe(false);
  });

  it.each([['empty', ''], ['undefined', undefined], ['number', 1], ['lone surrogate', '\ud800']])(
    'refuses an invalid id: %s', (_label, id) => {
      expect(paste(song(), [id]).ok).toBe(false);
    });

  it('accepts fresh ids and the result still decodes', () => {
    const result = paste(song(), ['new-1', 'new-2']);
    expect(result).toMatchObject({ ok: true, noteIds: ['new-1', 'new-2'] });
    if (result.ok) expect(decodeProject(result.project).ok).toBe(true);
  });
});

describe('stepInsertNoteInProject refuses ids that would break global uniqueness', () => {
  it('refuses an existing articulation id returned by makeId', () => {
    const project = song();
    const before = structuredClone(project);
    expect(edits.stepInsertNoteInProject(project, 'mel', 60, 0, 480, () => 'art-1')).toEqual({
      ok: false, reason: '新しい音の識別子を用意できないため、入力できません。もう一度お試しください。',
    });
    expect(project).toStrictEqual(before);
    // 同じ入力でも新しい id なら通る(断った理由が id だけであること)。
    expect(edits.stepInsertNoteInProject(project, 'mel', 60, 0, 480, () => 'new-1')).toMatchObject({ ok: true });
  });
});
