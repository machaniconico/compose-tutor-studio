// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it } from 'vitest';
import { TempoMapEditor } from '../src/features/tempoMap/TempoMapEditor';
import { useStore } from '../src/state/store';
import { addStudioTempoMapEvent } from '../src/state/tempoMapActions';
import { startEmptyProject } from './startEmptyProject';

afterEach(cleanup);

it('applies a tempo ramp, follows undo/redo and reloads the saved curve', async () => {
  await startEmptyProject();
  expect(addStudioTempoMapEvent({ beat: 4, bpm: 90 }).ok).toBe(true);
  const user = userEvent.setup();
  const anchor = () => useStore.getState().project.tempoMap[0]!;
  const { unmount } = render(<TempoMapEditor />);
  await user.click(screen.getByRole('button', { name: /テンポ 1件目.*ステップ/ }));
  const curve = screen.getByRole<HTMLSelectElement>('combobox', { name: '変化のしかた' });
  expect(curve.value).toBe('step');
  await user.selectOptions(curve, 'linear');
  expect(anchor().curve ?? 'step').toBe('step');
  await user.click(screen.getByRole('button', { name: '変更を反映' }));
  expect(anchor().curve).toBe('linear');
  expect(screen.getByRole('button', { name: /テンポ 1件目.*リニア/ })).toBeTruthy();
  act(() => { useStore.getState().undo(); });
  expect(curve.value).toBe('step');
  act(() => { useStore.getState().redo(); });
  expect(curve.value).toBe('linear');
  unmount();
  const id = useStore.getState().project.id;
  await useStore.getState().flushPendingSave();
  expect(await useStore.getState().loadProjectById(id)).toBe(true);
  expect(anchor().curve).toBe('linear');
});
