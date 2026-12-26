import { useStore } from '../src/state/store';
import { installLocalStorage } from './localStorageStub';

export function installSerialLocks(): void {
  let tail: Promise<unknown> = Promise.resolve();
  const locks = {
    request<T>(_name: string, _options: unknown, callback: () => Promise<T> | T): Promise<T> {
      const run = tail.then(() => callback());
      tail = run.catch(() => undefined);
      return run;
    },
  };
  Object.defineProperty(navigator, 'locks', { value: locks, configurable: true });
}

/** 新しい曲を作り、コード・ノート・打点をすべて消して空状態にする。 */
export async function startEmptyProject(): Promise<void> {
  installSerialLocks();
  await useStore.getState().flushPendingSave();
  installLocalStorage();
  useStore.setState({ midiRecordingActive: false, audioRecordingOperationId: null });
  if (!(await useStore.getState().createNewProject('空状態の確認'))) {
    throw new Error('テスト用の新しい曲を作れませんでした');
  }
  useStore.getState().applyProjectChange((project) => ({
    ...project,
    chordTrack: [],
    tracks: project.tracks.map((track) => ({
      ...track,
      clips: track.clips.map((clip) => ({
        ...clip,
        ...(clip.notes ? { notes: [] } : {}),
        ...(clip.drumEvents ? { drumEvents: [] } : {}),
      })),
    })),
  }));
}
