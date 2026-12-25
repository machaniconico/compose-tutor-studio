// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { Arranger } from '../src/features/arranger/Arranger';
import { flattenSectionChainInSong } from '../src/state/sectionActions';
import { useStore } from '../src/state/store';
import { getBridgeSnapshot } from '../src/state/tutorialBridgeStore';

const initial = useStore.getState();
afterEach(() => {
  cleanup();
  useStore.setState(initial);
});

it('edits a runtime chain, stops playback and expands in one undo', () => {
  const project = { ...initial.project, sections: [
    { id: 'a', type: 'verse' as const, name: 'A', startBar: 0, lengthBars: 4 },
    { id: 'b', type: 'chorus' as const, name: 'B', startBar: 4, lengthBars: 4 },
  ] };
  useStore.setState({ project, transport: { ...initial.transport, phase: 'playing', isPlaying: true } });
  render(<Arranger />);
  fireEvent.click(screen.getByText('セクション再生順（チェーン展開）'));
  const add = screen.getByText('再生順に追加');
  fireEvent.click(add);
  fireEvent.change(screen.getByLabelText('繰り返し'), { target: { value: '2' } });
  fireEvent.change(screen.getByLabelText('追加するセクション'), { target: { value: 'b' } });
  fireEvent.click(add);
  const row = (index: number) => within(screen.getByRole('group', { name: index + '番目' }));
  fireEvent.click(row(2).getByText('上へ'));
  fireEvent.click(add);
  fireEvent.click(row(3).getByText('削除'));
  expect(screen.getByText('展開後の合計 12 小節')).toBeTruthy();
  expect(useStore.getState().project).toBe(project);
  fireEvent.click(screen.getByText('この順番で曲を展開'));
  expect(useStore.getState().project.sections.map(s => s.name)).toEqual(['B', 'A', 'A (2)']);
  expect(useStore.getState().transport.phase).toBe('stopped');
  expect(getBridgeSnapshot().toasts.at(-1)?.kind).toBe('success');
  expect(useStore.getState().past).toHaveLength(initial.past.length + 1);
  act(() => useStore.getState().undo());
  expect(useStore.getState().project).toEqual({ ...project, updatedAt: expect.any(String) });
});

it('refuses invalid chains, recording, busy operations and open transactions', () => {
  const step = { id: 'step', sectionId: initial.project.sections[0]!.id, repeats: 1 };
  expect(flattenSectionChainInSong([])).toBe(false);
  for (const busy of [{ midiRecordingActive: true }, { audioRecordingOperationId: 1 }, { projectOperationBusy: true }]) {
    useStore.setState({ ...initial, ...busy });
    expect(flattenSectionChainInSong([step])).toBe(false);
  }
  useStore.setState(initial);
  const token = {};
  expect(initial.beginProjectTransaction(token)).toBe(true);
  expect(flattenSectionChainInSong([step])).toBe(false);
  initial.cancelProjectTransaction(token);
  expect(getBridgeSnapshot().toasts.at(-1)?.kind).toBe('error');
  expect(useStore.getState().project).toBe(initial.project);
});
