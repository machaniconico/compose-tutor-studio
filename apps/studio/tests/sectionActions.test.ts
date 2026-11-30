import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addChordEvent, addSection, createDefaultProject, createMidiClip } from '@cts/project-model';
import { __resetBridgeForTest, getBridgeSnapshot } from '../src/state/tutorialBridge';

function installLocalStorage(): void {
  const data = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (key) => data.get(key) ?? null,
    key: (index) => [...data.keys()][index] ?? null,
    removeItem: (key) => {
      data.delete(key);
    },
    setItem: (key, value) => {
      data.set(key, String(value));
    },
  };
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
}

let useStore: typeof import('../src/state/store').useStore;
let duplicateSectionInSong: typeof import('../src/state/sectionActions').duplicateSectionInSong;
let moveSectionInSong: typeof import('../src/state/sectionActions').moveSectionInSong;
let deleteSectionFromSong: typeof import('../src/state/sectionActions').deleteSectionFromSong;
let loopSection: typeof import('../src/state/sectionActions').loopSection;

beforeAll(async () => {
  installLocalStorage();
  ({ useStore } = await import('../src/state/store'));
  ({
    duplicateSectionInSong,
    moveSectionInSong,
    deleteSectionFromSong,
    loopSection,
  } = await import('../src/state/sectionActions'));
});

async function setupTwoSectionStore() {
  installLocalStorage();
  useStore.setState({
    projectOperationBusy: false,
    audioRecordingOperationId: null,
    midiRecordingActive: false,
  });
  expect(await useStore.getState().createNewProject('Studio Section Test')).toBe(true);
  const activeId = useStore.getState().project.id;
  let p = createDefaultProject({
    title: 'Studio Section Test',
    bpm: 120,
    lengthBars: 8,
  });
  p = { ...p, id: activeId, sections: [], chordTrack: [] };
  p = addSection(p, { id: 'sec-a', name: 'Aメロ', type: 'verse', startBar: 0, lengthBars: 4 });
  p = addSection(p, { id: 'sec-b', name: 'サビ', type: 'chorus', startBar: 4, lengthBars: 4 });
  p = addChordEvent(p, {
    id: 'ch-a',
    startBeat: 0,
    durationBeats: 8,
    symbol: 'C',
    root: 'C',
    quality: 'maj',
    notes: [0, 4, 7],
  });
  p = addChordEvent(p, {
    id: 'ch-b',
    startBeat: 16,
    durationBeats: 8,
    symbol: 'G',
    root: 'G',
    quality: 'maj',
    notes: [7, 11, 2],
  });
  const inst = p.tracks.find((t) => t.type === 'instrument')!;
  p = {
    ...p,
    tracks: p.tracks.map((t) =>
      t.id === inst.id
        ? {
            ...t,
            clips: [
              {
                ...createMidiClip(inst.id, 0, 16),
                id: 'clip-a',
                notes: [{ id: 'na', pitch: 60, startBeat: 0, durationBeats: 2, velocity: 100 }],
              },
              {
                ...createMidiClip(inst.id, 16, 16),
                id: 'clip-b',
                notes: [{ id: 'nb', pitch: 67, startBeat: 0, durationBeats: 2, velocity: 100 }],
              },
            ],
          }
        : { ...t, clips: [] },
    ),
  };
  const cur = useStore.getState();
  useStore.setState({
    project: p,
    past: [],
    future: [],
    transport: {
      ...cur.transport,
      phase: 'stopped',
      isPlaying: false,
      positionBeat: 0,
      loopEnabled: false,
      loopStartBeat: 0,
      loopEndBeat: 0,
    },
    editor: {
      ...cur.editor,
      selectedClipId: null,
      selectedTakeFolderId: null,
      selectedNoteIds: [],
    },
    projectOperationBusy: false,
    audioRecordingOperationId: null,
    midiRecordingActive: false,
  });
}

describe('sectionActions', () => {
  beforeEach(async () => {
    __resetBridgeForTest();
    await setupTwoSectionStore();
  });

  afterEach(async () => {
    await useStore.getState().flushPendingSave();
  });

  it('loopSection sets transport loop on section beat range without adding Undo history', () => {
    const beforePast = useStore.getState().past.length;
    expect(loopSection('sec-b')).toBe(true);
    const state = useStore.getState();
    expect(state.transport.loopEnabled).toBe(true);
    expect(state.transport.loopStartBeat).toBe(16);
    expect(state.transport.loopEndBeat).toBe(32);
    expect(state.past.length).toBe(beforePast);
  });

  it('duplicateSectionInSong commits as 1 undo step and restores cleanly on undo', () => {
    const beforePast = useStore.getState().past.length;
    const ok = duplicateSectionInSong('sec-a');
    expect(getBridgeSnapshot().toasts).toEqual([]);
    expect(ok).toBe(true);
    const after = useStore.getState();
    expect(after.project.lengthBars).toBe(12);
    expect(after.project.sections).toHaveLength(3);
    expect(after.past.length).toBe(beforePast + 1);

    after.undo();
    const undone = useStore.getState();
    expect(undone.project.lengthBars).toBe(8);
    expect(undone.project.sections).toHaveLength(2);
  });

  it('moveSectionInSong swaps sections as 1 undo step and moves matching loop range', () => {
    expect(loopSection('sec-a')).toBe(true);
    expect(moveSectionInSong('sec-a', 1)).toBe(true);

    const after = useStore.getState();
    expect(after.project.sections.find((s) => s.id === 'sec-a')?.startBar).toBe(4);
    expect(after.transport.loopEnabled).toBe(true);
    expect(after.transport.loopStartBeat).toBe(16);
    expect(after.transport.loopEndBeat).toBe(32);

    after.undo();
    expect(useStore.getState().project.sections.find((s) => s.id === 'sec-a')?.startBar).toBe(0);
  });

  it('deleteSectionFromSong clears deleted clip selection and collapses matching loop', () => {
    useStore.getState().selectClip('clip-a');
    expect(loopSection('sec-a')).toBe(true);

    expect(deleteSectionFromSong('sec-a')).toBe(true);
    const after = useStore.getState();
    expect(after.project.lengthBars).toBe(4);
    expect(after.editor.selectedClipId).not.toBe('clip-a');
    expect(after.transport.loopEnabled).toBe(false);

    after.undo();
    expect(useStore.getState().project.lengthBars).toBe(8);
  });

  it('surfaces beginner-friendly error toast and keeps project unchanged on refusal', () => {
    const beforePast = useStore.getState().past.length;
    expect(moveSectionInSong('sec-a', -1)).toBe(false);
    expect(useStore.getState().past.length).toBe(beforePast);
    const toasts = getBridgeSnapshot().toasts;
    expect(toasts.some((t) => t.kind === 'error' && t.message.includes('となり'))).toBe(true);
  });

  it('refuses section edits while MIDI recording is active', () => {
    useStore.setState({ midiRecordingActive: true });
    try {
      expect(duplicateSectionInSong('sec-a')).toBe(false);
      expect(useStore.getState().project.lengthBars).toBe(8);
      const toasts = getBridgeSnapshot().toasts;
      expect(toasts.some((t) => t.kind === 'error' && t.message.includes('録音中'))).toBe(true);
    } finally {
      useStore.setState({ midiRecordingActive: false });
    }
  });
});
