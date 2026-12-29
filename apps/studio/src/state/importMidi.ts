import {
  MAX_MIDI_IMPORT_BYTES, MidiImportError, appendImportedMidiTracks, mapParsedMidiToTracks,
  midiTrackName, parseMidiFile, type ParsedMidiFile,
} from '@cts/midi-io';
import { MAX_PROJECT_TRACKS, compileMusicalTime, type Project } from '@cts/project-model';
import { uid } from './ids';
import { useStore } from './store';

export {
  MAX_MIDI_IMPORT_BYTES, appendImportedMidiTracks, appendImportedMidiTrack, mapParsedMidiToTrack,
  mapParsedMidiToTracks, midiTrackName, type ImportMidiIdFactory, type MidiImportMapping, type MapParsedMidiOptions,
} from '@cts/midi-io';

export type MidiImportResult =
  | {
      ok: true;
      trackId: string;
      clipId: string;
      trackName: string;
      trackIds: string[];
      clipIds: string[];
      trackCount: number;
      noteCount: number;
      warnings: string[];
    }
  | {
      ok: false;
      message: string;
    };

export type MidiImportStoreController = {
  project: Project;
  saveState: { activationId: string };
  projectOperationBusy: boolean;
  applyProjectChange: (change: (project: Project) => Project) => boolean;
  selectTrack: (trackId: string | null) => void;
  selectClip: (clipId: string | null) => void;
  selectNotes: (noteIds: string[]) => void;
  setActiveView: (view: 'pianoRoll' | 'drums') => void;
};

export type MidiImportStoreProvider = () => MidiImportStoreController;

type MidiImportStart = Readonly<{
  projectId: string;
  activationId: string;
}>;

function captureImportStart(
  getStore: MidiImportStoreProvider,
): MidiImportStart | MidiImportResult {
  const started = getStore();
  if (started.projectOperationBusy) {
    return {
      ok: false,
      message: 'プロジェクトの処理中です。完了してからMIDIをもう一度選んでください。',
    };
  }
  return {
    projectId: started.project.id,
    activationId: started.saveState.activationId,
  };
}

function importMidiData(
  fileName: string,
  bytes: Uint8Array,
  start: MidiImportStart,
  getStore: MidiImportStoreProvider,
): MidiImportResult {
  if (bytes.byteLength === 0) {
    return { ok: false, message: 'ファイルが空です。.midファイルを選んでください。' };
  }
  if (bytes.byteLength > MAX_MIDI_IMPORT_BYTES) {
    return { ok: false, message: 'MIDIファイルが大きすぎます（上限8MB）。' };
  }

  let parsed: ParsedMidiFile;
  try {
    parsed = parseMidiFile(bytes);
  } catch (error) {
    if (error instanceof MidiImportError && error.code !== 'invalid-midi') {
      return {
        ok: false,
        message:
          error.code === 'input-too-large'
            ? 'MIDIファイルが大きすぎます（上限8MB）。'
            : 'MIDIのデータ量や同時発音数が多すぎます。内容を減らしてからもう一度お試しください。',
      };
    }
    return {
      ok: false,
      message: 'MIDIファイルを読み込めませんでした。壊れているか、対応していない形式かもしれません。',
    };
  }

  const store = getStore();
  if (
    store.projectOperationBusy ||
    store.project.id !== start.projectId ||
    store.saveState.activationId !== start.activationId
  ) {
    return {
      ok: false,
      message: 'MIDIの読み込み中にプロジェクトが切り替わったため、追加を中止しました。',
    };
  }
  const mapped = mapParsedMidiToTracks(parsed, {
    makeId: uid,
    trackName: midiTrackName(fileName),
    reservedTrackNames: store.project.tracks.map((track) => track.name),
    targetBpm: store.project.bpm,
    targetTimeSignature: store.project.timeSignature,
    targetMusicalTime: compileMusicalTime(store.project),
    targetKey: store.project.key,
    targetScale: store.project.scale,
    maxTracks: Math.max(0, MAX_PROJECT_TRACKS - store.project.tracks.length),
  });
  if (!mapped.ok) return mapped;

  const nextProject = appendImportedMidiTracks(store.project, mapped.tracks);
  if (!store.applyProjectChange(() => nextProject)) {
    return {
      ok: false,
      message: 'MIDIトラックを安全に保存できなかったため、読み込みを反映しませんでした。もう一度お試しください。',
    };
  }
  const firstTrack = mapped.tracks[0]!;
  const firstClip = mapped.clips[0]!;
  store.selectTrack(firstTrack.id);
  store.selectClip(firstClip.id);
  store.selectNotes([]);
  store.setActiveView(firstTrack.type === 'drum' ? 'drums' : 'pianoRoll');

  return {
    ok: true,
    trackId: firstTrack.id,
    clipId: firstClip.id,
    trackName: firstTrack.name,
    trackIds: mapped.tracks.map((track) => track.id),
    clipIds: mapped.clips.map((clip) => clip.id),
    trackCount: mapped.importedTrackCount,
    noteCount: mapped.noteCount,
    warnings: mapped.warnings,
  };
}

/** Imports already-read bytes, used by the native file gateway without a DOM File. */
export async function importMidiBytes(
  fileName: string,
  bytes: Uint8Array,
  getStore: MidiImportStoreProvider = () => useStore.getState(),
): Promise<MidiImportResult> {
  const start = captureImportStart(getStore);
  if ('ok' in start) return start;
  return importMidiData(fileName, bytes, start, getStore);
}

export async function importMidiFile(
  file: File,
  getStore: MidiImportStoreProvider = () => useStore.getState(),
): Promise<MidiImportResult> {
  if (file.size === 0) {
    return { ok: false, message: 'ファイルが空です。.midファイルを選んでください。' };
  }
  if (file.size > MAX_MIDI_IMPORT_BYTES) {
    return { ok: false, message: 'MIDIファイルが大きすぎます（上限8MB）。' };
  }
  const start = captureImportStart(getStore);
  if ('ok' in start) return start;
  const bytes = new Uint8Array(await file.arrayBuffer());
  return importMidiData(file.name, bytes, start, getStore);
}
