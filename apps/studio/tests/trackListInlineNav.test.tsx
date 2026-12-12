// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TrackList } from '../src/features/tracklist/TrackList';
import { trackSelectionControlId } from '../src/features/tracklist/trackPresentation';
import { addStudioTrack } from '../src/state/trackActions';
import { useStore } from '../src/state/store';
import { installLocalStorage } from './localStorageStub';

const tracks = () => useStore.getState().project.tracks;
const selectButton = (trackId: string) =>
  document.getElementById(trackSelectionControlId(trackId)) as HTMLButtonElement;
const renameInput = () => screen.queryByRole('textbox') as HTMLInputElement | null;

// jsdom has no Web Locks; the repository fails closed without them, so give
// it a serial in-process lock (one renderer, as in the app).
beforeAll(() => {
  let tail: Promise<unknown> = Promise.resolve();
  const locks = {
    request<T>(_name: string, _options: unknown, callback: () => Promise<T> | T): Promise<T> {
      const run = tail.then(() => callback());
      tail = run.catch(() => undefined);
      return run;
    },
  };
  Object.defineProperty(navigator, 'locks', { value: locks, configurable: true });
});

beforeEach(async () => {
  await useStore.getState().flushPendingSave();
  installLocalStorage();
  expect(await useStore.getState().createNewProject('トラック一覧キーボード検証')).toBe(true);
  expect(addStudioTrack({ kind: 'instrument', name: 'リード' }).ok).toBe(true);
});

function renamableTrack() {
  const track = tracks().find((candidate) => candidate.name === 'リード');
  if (!track) throw new Error('fixture track missing');
  return track;
}

describe('TrackList arrow-key navigation', () => {
  it('moves selection and focus with ArrowUp/ArrowDown and stops at both ends', async () => {
    render(<TrackList />);
    const all = tracks();
    const first = all[0]!;
    const second = all[1]!;
    fireEvent.click(selectButton(first.id));
    selectButton(first.id).focus();

    fireEvent.keyDown(selectButton(first.id), { key: 'ArrowUp' });
    expect(useStore.getState().editor.selectedTrackId).toBe(first.id);

    fireEvent.keyDown(selectButton(first.id), { key: 'ArrowDown' });
    expect(useStore.getState().editor.selectedTrackId).toBe(second.id);
    await waitFor(() => expect(document.activeElement).toBe(selectButton(second.id)));
    expect(useStore.getState().editor.selectedClipId).toBe(second.clips[0]?.id ?? null);

    fireEvent.keyDown(selectButton(second.id), { key: 'ArrowUp' });
    await waitFor(() => expect(document.activeElement).toBe(selectButton(first.id)));
    expect(useStore.getState().editor.selectedTrackId).toBe(first.id);

    const last = all[all.length - 1]!;
    fireEvent.keyDown(selectButton(first.id), { key: 'End' });
    await waitFor(() => expect(document.activeElement).toBe(selectButton(last.id)));
    expect(useStore.getState().editor.selectedTrackId).toBe(last.id);
    fireEvent.keyDown(selectButton(last.id), { key: 'ArrowDown' });
    expect(useStore.getState().editor.selectedTrackId).toBe(last.id);

    fireEvent.keyDown(selectButton(last.id), { key: 'Home' });
    await waitFor(() => expect(document.activeElement).toBe(selectButton(first.id)));
    expect(useStore.getState().editor.selectedTrackId).toBe(first.id);
  });

  it('ignores arrow keys combined with modifier keys', () => {
    render(<TrackList />);
    const [first, second] = tracks();
    fireEvent.click(selectButton(first!.id));
    fireEvent.keyDown(selectButton(first!.id), { key: 'ArrowDown', ctrlKey: true });
    expect(useStore.getState().editor.selectedTrackId).toBe(first!.id);
    expect(useStore.getState().editor.selectedTrackId).not.toBe(second!.id);
  });
});

describe('TrackList inline rename', () => {
  it('F2 opens a focused, fully selected editor and Enter commits exactly once', async () => {
    render(<TrackList />);
    const track = renamableTrack();
    selectButton(track.id).focus();
    fireEvent.keyDown(selectButton(track.id), { key: 'F2' });

    const input = screen.getByRole('textbox', { name: 'リード のトラック名を変更' }) as HTMLInputElement;
    expect(input.value).toBe('リード');
    await waitFor(() => expect(document.activeElement).toBe(input));
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe('リード'.length);

    const pastBefore = useStore.getState().past.length;
    fireEvent.change(input, { target: { value: 'リ' } });
    fireEvent.change(input, { target: { value: '  ギター  ' } });
    expect(useStore.getState().past.length).toBe(pastBefore);
    expect(renamableTrack().name).toBe('リード');

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(useStore.getState().past.length).toBe(pastBefore + 1);
    expect(tracks().find((candidate) => candidate.id === track.id)?.name).toBe('ギター');
    expect(renameInput()).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(selectButton(track.id)));
  });

  it('double-click opens the editor and blur commits once without stealing focus', () => {
    render(<TrackList />);
    const track = renamableTrack();
    fireEvent.doubleClick(selectButton(track.id));
    const input = renameInput()!;
    expect(input).not.toBeNull();

    const pastBefore = useStore.getState().past.length;
    fireEvent.change(input, { target: { value: 'シンセ' } });
    fireEvent.blur(input);
    expect(useStore.getState().past.length).toBe(pastBefore + 1);
    expect(tracks().find((candidate) => candidate.id === track.id)?.name).toBe('シンセ');
    expect(renameInput()).toBeNull();
  });

  it('Escape discards the draft, keeps history untouched and restores focus', async () => {
    render(<TrackList />);
    const track = renamableTrack();
    fireEvent.doubleClick(selectButton(track.id));
    const input = renameInput()!;
    const pastBefore = useStore.getState().past.length;
    const projectBefore = useStore.getState().project;

    fireEvent.change(input, { target: { value: '消える名前' } });
    fireEvent.keyDown(input, { key: 'Escape' });

    expect(renameInput()).toBeNull();
    expect(useStore.getState().project).toBe(projectBefore);
    expect(useStore.getState().past.length).toBe(pastBefore);
    await waitFor(() => expect(document.activeElement).toBe(selectButton(track.id)));
    expect(selectButton(track.id).textContent).toContain('リード');
  });

  it.each([
    ['unchanged name', 'リード'],
    ['blank name', '   '],
    ['empty name', ''],
  ])('does not commit an %s', (_label, value) => {
    render(<TrackList />);
    const track = renamableTrack();
    fireEvent.keyDown(selectButton(track.id), { key: 'F2' });
    const pastBefore = useStore.getState().past.length;
    const projectBefore = useStore.getState().project;

    fireEvent.change(renameInput()!, { target: { value } });
    fireEvent.keyDown(renameInput()!, { key: 'Enter' });

    expect(renameInput()).toBeNull();
    expect(useStore.getState().project).toBe(projectBefore);
    expect(useStore.getState().past.length).toBe(pastBefore);
  });

  it('does not commit while an IME composition is confirming with Enter', () => {
    render(<TrackList />);
    const track = renamableTrack();
    fireEvent.keyDown(selectButton(track.id), { key: 'F2' });
    const input = renameInput()!;
    fireEvent.change(input, { target: { value: 'へんかん' } });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(renameInput()).not.toBeNull();
    expect(renamableTrack().name).toBe('リード');
  });

  it('does not commit when IME confirm Enter arrives as keyCode 229 with isComposing=false', () => {
    render(<TrackList />);
    const track = renamableTrack();
    fireEvent.keyDown(selectButton(track.id), { key: 'F2' });
    const input = renameInput()!;
    fireEvent.change(input, { target: { value: 'へんかん' } });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: false, keyCode: 229 });
    expect(renameInput()).not.toBeNull();
    expect(renamableTrack().name).toBe('リード');
  });

  it('keeps the draft open and announces an error when the name is refused', () => {
    render(<TrackList />);
    const track = renamableTrack();
    fireEvent.keyDown(selectButton(track.id), { key: 'F2' });
    const pastBefore = useStore.getState().past.length;

    fireEvent.change(renameInput()!, { target: { value: 'あ'.repeat(129) } });
    fireEvent.keyDown(renameInput()!, { key: 'Enter' });

    expect(renameInput()).not.toBeNull();
    expect(renameInput()!.value).toBe('あ'.repeat(129));
    expect(screen.getByRole('alert').textContent).toContain('128文字以内');
    expect(useStore.getState().past.length).toBe(pastBefore);
    expect(renamableTrack().name).toBe('リード');

    fireEvent.change(renameInput()!, { target: { value: 'ベル' } });
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.keyDown(renameInput()!, { key: 'Enter' });
    expect(tracks().find((candidate) => candidate.id === track.id)?.name).toBe('ベル');
  });

  it('moves focus into the still-open rename input when ArrowDown targets the refused row', async () => {
    render(<TrackList />);
    const track = renamableTrack();
    const index = tracks().findIndex((candidate) => candidate.id === track.id);
    const previous = tracks()[index - 1];
    if (!previous) throw new Error('fixture needs a row above the renamed track');
    fireEvent.keyDown(selectButton(track.id), { key: 'F2' });
    fireEvent.change(renameInput()!, { target: { value: 'あ'.repeat(129) } });

    // 直前の行をクリック: blur で拒否され、改名欄は開いたまま。
    fireEvent.blur(renameInput()!);
    fireEvent.click(selectButton(previous.id));
    selectButton(previous.id).focus();
    expect(renameInput()).not.toBeNull();
    expect(useStore.getState().editor.selectedTrackId).toBe(previous.id);

    fireEvent.keyDown(selectButton(previous.id), { key: 'ArrowDown' });
    expect(useStore.getState().editor.selectedTrackId).toBe(track.id);
    await waitFor(() => expect(document.activeElement).toBe(renameInput()));
    expect(renameInput()!.value).toBe('あ'.repeat(129));
  });

  it('keeps Space and arrow keys typed in the editor away from parent shortcuts', () => {
    const seen = vi.fn();
    try {
      render(<TrackList />);
      const track = renamableTrack();
      fireEvent.keyDown(selectButton(track.id), { key: 'F2' });
      document.addEventListener('keydown', seen);
      const selectedBefore = useStore.getState().editor.selectedTrackId;
      for (const key of [' ', 'ArrowDown', 'ArrowUp', 'Home', 'a']) {
        fireEvent.keyDown(renameInput()!, { key });
      }
      expect(seen).not.toHaveBeenCalled();
      expect(useStore.getState().editor.selectedTrackId).toBe(selectedBefore);
      expect(renameInput()).not.toBeNull();
    } finally {
      document.removeEventListener('keydown', seen);
    }
  });

  it('never offers rename for the Master track', () => {
    render(<TrackList />);
    const master = tracks().find((candidate) => candidate.type === 'master')!;
    fireEvent.keyDown(selectButton(master.id), { key: 'F2' });
    expect(renameInput()).toBeNull();
    fireEvent.doubleClick(selectButton(master.id));
    expect(renameInput()).toBeNull();
    expect(tracks().find((candidate) => candidate.id === master.id)?.name).toBe(master.name);
  });
});
