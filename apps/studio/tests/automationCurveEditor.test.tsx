// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { AutomationLaneEditor } from '../src/features/automation/AutomationLaneEditor';
import { addStudioAutomationPoint } from '../src/state/automationActions';
import { useStore } from '../src/state/store';
import { startEmptyProject } from './startEmptyProject';

afterEach(cleanup);

it('edits the displayed curve and trims the whole lane with independent undo', async () => {
  await startEmptyProject();
  const trackId = useStore.getState().project.tracks.find(track => track.type !== 'master')!.id;
  useStore.getState().selectTrack(trackId);
  const target = { type: 'track-volume' as const, trackId };
  const { container } = render(<AutomationLaneEditor />);
  const plus = screen.getByRole<HTMLButtonElement>('button', { name: '全体を ＋5%' });
  expect(plus.disabled).toBe(true);
  act(() => {
    addStudioAutomationPoint(target, { beat: 0, value: 0.5, interpolation: 'linear' });
    addStudioAutomationPoint(target, { beat: 0.5, value: 1, interpolation: 'hold' });
  });
  const points = () => useStore.getState().project.automationLanes[0]!.points;
  const path = () => container.querySelector('[data-interpolation="linear"]')!.getAttribute('d')!;
  const straight = path();
  const slider = () => screen.getByRole<HTMLInputElement>('slider', { name: 'カーブ' });
  fireEvent.click(screen.getByRole('button', { name: /音量 2点目/ }));
  expect(slider().disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: /音量 1点目/ }));
  expect(slider().disabled).toBe(false);
  fireEvent.change(slider(), { target: { value: '-0.5' } });
  expect(points()[0]!.curve).toBe(-0.5);
  expect(path().match(/ L /g)!.length).toBeGreaterThan(1);
  fireEvent.click(plus);
  expect(points().map(point => point.value)).toEqual([0.55, 1.05]);
  expect(points()[0]!.curve).toBe(-0.5);
  act(() => { useStore.getState().undo(); });
  expect(points().map(point => point.value)).toEqual([0.5, 1]);
  expect(slider().value).toBe('-0.5');
  act(() => { useStore.getState().undo(); });
  expect(points()[0]!.curve).toBeUndefined();
  expect(slider().value).toBe('0');
  expect(path()).toBe(straight);
});
