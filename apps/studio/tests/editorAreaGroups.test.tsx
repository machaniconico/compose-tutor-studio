// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EditorArea } from '../src/features/editor/EditorArea';
import { useStore } from '../src/state/store';

const download = vi.hoisted(() => vi.fn(async (_blob: Blob, _name: string) => undefined));
vi.mock('../src/features/export/download', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/features/export/download')>()),
  downloadBlobAndWaitForHandoff: download,
}));

const editor = () => useStore.getState().editor;
const tab = (name: string) => screen.getByRole('tab', { name });

beforeEach(() => {
  download.mockClear();
  useStore.getState().setActiveView('pianoRoll');
  useStore.getState().setPianoRollMode('roll');
});

describe('EditorArea tab groups', () => {
  it('shows aria-hidden group labels and keeps exact tab names in one tablist', () => {
    const { container } = render(<EditorArea />);
    expect(screen.getAllByRole('tablist')).toHaveLength(1);
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual([
      'ピアノロール', 'ドラム', 'ループ演奏', 'テイク編集', 'アレンジ', 'オートメーション', 'テンポ / 拍子',
    ]);
    const labels = [...container.querySelectorAll('.editor-tabs__group-label')];
    expect(labels.map((l) => l.textContent)).toEqual(['音を作る', '曲を整える']);
    expect(labels.every((l) => l.getAttribute('aria-hidden') === 'true')).toBe(true);
    expect(container.querySelectorAll('.editor-tabs__divider')).toHaveLength(1);
  });

  it('moves across the group boundary with arrow keys', () => {
    render(<EditorArea />);
    fireEvent.click(tab('テイク編集'));
    fireEvent.keyDown(tab('テイク編集'), { key: 'ArrowRight' });
    expect(editor().activeView).toBe('arranger');
    fireEvent.keyDown(tab('アレンジ'), { key: 'ArrowLeft' });
    expect(editor().activeView).toBe('comping');
  });
});

describe('EditorArea score mode', () => {
  it('swaps the piano roll for the lazy score view and exports MusicXML', async () => {
    render(<EditorArea />);
    fireEvent.click(screen.getByRole('button', { name: '楽譜' }));
    expect(editor().pianoRollMode).toBe('score');
    expect(screen.queryByRole('button', { name: 'スケールスナップ' })).toBeNull();
    expect(await screen.findByRole('region', { name: '五線譜ビュー' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'MusicXML 書き出し' }));
    await waitFor(() => expect(download).toHaveBeenCalledTimes(1));
    const [blob, name] = download.mock.calls[0]!;
    expect(name).toMatch(/\.musicxml$/);
    expect(blob.type).toBe('application/vnd.recordare.musicxml+xml');

    fireEvent.click(screen.getByRole('button', { name: 'ロール' }));
    expect(screen.queryByRole('region', { name: '五線譜ビュー' })).toBeNull();
    expect(screen.getByRole('button', { name: 'スケールスナップ' })).toBeTruthy();
  });

  it('falls back to the first instrument track when a drum track is selected', async () => {
    const tracks = useStore.getState().project.tracks;
    const instrument = tracks.find((t) => t.type === 'instrument')!;
    useStore.getState().selectTrack(tracks.find((t) => t.type === 'drum')!.id);
    useStore.getState().setPianoRollMode('score');
    render(<EditorArea />);
    expect(await screen.findByText(`${instrument.name} の五線譜`)).toBeTruthy();
  });
});
