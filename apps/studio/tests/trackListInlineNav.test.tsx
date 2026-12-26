// @vitest-environment jsdom
import userEvent from '@testing-library/user-event';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TrackInspector } from '../src/features/tracklist/TrackInspector';
import { TrackList } from '../src/features/tracklist/TrackList';
import { trackSelectionControlId } from '../src/features/tracklist/trackPresentation';
import { addStudioTrack, createStudioTrackFolder, moveStudioTrackToFolder } from '../src/state/trackActions';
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

describe('TrackList folders', () => {
  it('keeps selection on collapse and walks only visible rows with the keyboard', async () => {
    const user = userEvent.setup();
    const [first, second, third] = tracks();
    expect(createStudioTrackFolder(first!.id)).toBe(true);
    expect(moveStudioTrackToFolder(second!.id, useStore.getState().trackFolders[0]!.id)).toBe(true);
    render(<><TrackList /><TrackInspector /></>);

    selectButton(second!.id).focus();
    await user.keyboard('{Enter}');
    const editor = useStore.getState().editor;
    expect(editor.selectedTrackId).toBe(second!.id);
    expect(editor.selectedClipId).toBe(second!.clips[0]?.id ?? null);
    const disclosure = screen.getByRole('button', { name: 'フォルダ 1（2件）' });
    expect(disclosure.getAttribute('aria-expanded')).toBe('true');
    disclosure.focus();
    await user.keyboard('{Enter}');
    expect(disclosure.getAttribute('aria-expanded')).toBe('false');
    expect(disclosure.textContent).toContain('選択中のトラックあり');
    expect(document.activeElement).toBe(disclosure);
    expect(selectButton(first!.id)).toBeNull();
    expect(selectButton(second!.id)).toBeNull();
    expect(useStore.getState().editor).toBe(editor);
    expect(screen.getByRole('group', { name: `${second!.name} 管理` })).toBeTruthy();

    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'フォルダ 1 の一括ミュート' }));
    await user.tab();
    await user.tab();
    await user.tab();
    expect(document.activeElement).toBe(selectButton(third!.id));
    await user.keyboard('{End}');
    const last = tracks().at(-1)!;
    await waitFor(() => expect(document.activeElement).toBe(selectButton(last.id)));
    await user.keyboard('{Home}');
    await waitFor(() => expect(document.activeElement).toBe(selectButton(third!.id)));

    disclosure.focus();
    await user.keyboard(' ');
    expect(disclosure.getAttribute('aria-expanded')).toBe('true');
    selectButton(second!.id).focus();
    await user.keyboard('{ArrowDown}');
    await waitFor(() => expect(document.activeElement).toBe(selectButton(third!.id)));
    await user.keyboard('{ArrowUp}');
    await waitFor(() => expect(document.activeElement).toBe(selectButton(second!.id)));
  });

  it('connects the Inspector controls to folder membership and offers keyboard activation', async () => {
    const user = userEvent.setup();
    const [a, b] = tracks();
    render(<><TrackList /><TrackInspector /></>);
    const chooseTrack = async (trackId: string) => {
      selectButton(trackId).focus();
      await user.keyboard('{Enter}');
    };
    const create = () => screen.getByRole('button', { name: '新しいフォルダにまとめる' });

    await chooseTrack(a!.id);
    create().focus();
    await user.keyboard('{Enter}');
    const source = useStore.getState().trackFolders[0]!;
    await chooseTrack(b!.id);
    await user.selectOptions(screen.getByRole('combobox', { name: '既存フォルダに入れる' }), source.id);
    screen.getByRole('button', { name: '選んだフォルダに入れる' }).focus();
    await user.keyboard(' ');
    expect(useStore.getState().trackFolders[0]?.trackIds).toEqual([a!.id, b!.id]);
    expect(document.activeElement).toBe(create());
    expect(screen.getByRole('button', { name: 'フォルダ 1（2件）' })).toBeTruthy();

    screen.getByRole('button', { name: 'フォルダから外す' }).focus();
    await user.keyboard('{Enter}');
    expect(useStore.getState().trackFolders[0]?.trackIds).toEqual([a!.id]);
    expect(selectButton(b!.id).closest('.track-folder')).toBeNull();

    screen.getByRole('button', { name: 'フォルダ 1 のフォルダを解除' }).focus();
    await user.keyboard(' ');
    expect(useStore.getState().trackFolders).toEqual([]);
    expect(selectButton(a!.id).closest('.track-folder')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(selectButton(a!.id)));
  });

  it.each(['ミュート', 'ソロ'] as const)('toggles mixed folder %s and follows Undo', async (label) => {
    const user = userEvent.setup();
    const [a, b] = tracks();
    createStudioTrackFolder(a!.id);
    moveStudioTrackToFolder(b!.id, useStore.getState().trackFolders[0]!.id);
    const before = useStore.getState();
    (label === 'ミュート' ? before.toggleMute : before.toggleSolo)(a!.id);
    const mixed = useStore.getState();
    render(<TrackList />);
    const button = screen.getByRole('button', { name: `フォルダ 1 の一括${label}` });
    expect(button.getAttribute('aria-pressed')).toBe('mixed');
    button.focus();
    await user.keyboard(' ');
    expect(button.getAttribute('aria-pressed')).toBe('true');
    expect(useStore.getState().past).toHaveLength(mixed.past.length + 1);
    expect(useStore.getState().saveState.revision).toBe(mixed.saveState.revision + 1);
    act(() => useStore.getState().undo());
    expect(button.getAttribute('aria-pressed')).toBe('mixed');
  });
});
