// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { installLocalStorage } from './localStorageStub';

let useStore: typeof import('../src/state/store')['useStore'];
let PianoRoll: typeof import('../src/features/pianoRoll/PianoRoll')['PianoRoll'];
let PcKeyboardPlayer: typeof import('../src/features/input/PcKeyboardPlayer')['PcKeyboardPlayer'];
let capture: typeof import('../src/state/retrospectiveCapture');
let pcMode: typeof import('../src/features/input/pcKeyboardMode');

beforeAll(async () => {
  Object.defineProperty(navigator, 'locks', {
    value: { request: async (_n: string, _o: unknown, cb: () => unknown) => cb() },
    configurable: true,
  });
  installLocalStorage();
  ({ useStore } = await import('../src/state/store'));
  ({ PianoRoll } = await import('../src/features/pianoRoll/PianoRoll'));
  ({ PcKeyboardPlayer } = await import('../src/features/input/PcKeyboardPlayer'));
  capture = await import('../src/state/retrospectiveCapture');
  pcMode = await import('../src/features/input/pcKeyboardMode');
});

beforeEach(async () => {
  installLocalStorage();
  useStore.setState({ projectOperationBusy: false, audioRecordingOperationId: null, midiRecordingActive: false });
  expect(await useStore.getState().createNewProject('拾うテスト')).toBe(true);
  capture.clearRecentPerformance();
  pcMode.setPcKeyboardPlaying(false);
});

afterEach(async () => {
  cleanup();
  capture.clearRecentPerformance();
  pcMode.setPcKeyboardPlaying(false);
  await useStore.getState().flushPendingSave();
});

it('captures notes played on PC keyboard without recording via the ゆらぎ… popover', () => {
  const state = useStore.getState();
  const melodyTrack = state.project.tracks.find((t) => t.name === 'Melody')!;
  const clip = melodyTrack.clips[0]!;
  state.selectTrack(melodyTrack.id);
  state.selectClip(clip.id);
  state.setActiveView('pianoRoll');
  const noteCount = () => (
    useStore.getState().project.tracks.flatMap((t) => t.clips).find((c) => c.id === clip.id)?.notes ?? []
  ).length;
  const before = noteCount();

  render(
    <>
      <PcKeyboardPlayer />
      <PianoRoll />
    </>,
  );

  // Turn on PC keyboard playing mode and play two keys without pressing record
  fireEvent.click(screen.getByRole('button', { name: 'PC鍵盤で弾く' }));
  fireEvent.keyDown(window, { code: 'KeyA', key: 'a' });
  fireEvent.keyUp(window, { code: 'KeyA', key: 'a' });
  fireEvent.keyDown(window, { code: 'KeyS', key: 's' });
  fireEvent.keyUp(window, { code: 'KeyS', key: 's' });

  // No notes in clip yet
  expect(noteCount()).toBe(before);

  // Open ゆらぎ… popover and click 「今の演奏を拾う」
  fireEvent.click(screen.getByRole('button', { name: /ゆらぎ/ }));
  fireEvent.click(screen.getByRole('button', { name: '今の演奏を拾う' }));

  expect(noteCount()).toBe(before + 2);
  expect(screen.getAllByRole('status').some((el) => /2 個の音を拾いました/.test(el.textContent ?? ''))).toBe(true);
});

it('shows beginner-friendly guidance when empty and disables capture during recording', () => {
  const state = useStore.getState();
  const clip = state.project.tracks.find((t) => t.name === 'Melody')!.clips[0]!;
  state.selectClip(clip.id);
  state.setActiveView('pianoRoll');

  render(<PianoRoll />);
  fireEvent.click(screen.getByRole('button', { name: /ゆらぎ/ }));
  const btn = screen.getByRole('button', { name: '今の演奏を拾う' }) as HTMLButtonElement;
  expect(btn.disabled).toBe(false);

  fireEvent.click(btn);
  expect(screen.getAllByRole('status').some((el) => /拾える演奏がありません/.test(el.textContent ?? ''))).toBe(true);

  // Disabled during MIDI recording
  act(() => {
    useStore.setState({ midiRecordingActive: true });
  });
  expect((screen.getByRole('button', { name: '今の演奏を拾う' }) as HTMLButtonElement).disabled).toBe(true);
});
