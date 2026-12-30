// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createTrackSampler } from '@cts/project-model';
import { clearRecentPerformance, useRecentPerformance } from '../src/state/retrospectiveCapture';

const { holdNote, updateHeldNoteExpression, releaseHeldNote, releaseHeldNotesMatching, stopPreview } = vi.hoisted(() => ({
  holdNote: vi.fn(),
  updateHeldNoteExpression: vi.fn(),
  releaseHeldNotesMatching: vi.fn(),
  releaseHeldNote: vi.fn(),
  stopPreview: vi.fn(),
}));
vi.mock('../src/audio/livePreview', () => ({ holdNote, updateHeldNoteExpression, releaseHeldNote, releaseHeldNotesMatching, stopPreview }));

import { MidiKeyboardControl } from '../src/features/tracklist/MidiKeyboardControl';
import { useStore } from '../src/state/store';

class Input extends EventTarget {
  type = 'input';
  state = 'connected';
  constructor(public id: string, public name: string) { super(); }
  send(data: number[]) {
    this.dispatchEvent(Object.assign(new Event('midimessage'), { data: Uint8Array.from(data) }));
  }
}
class Access extends EventTarget {
  inputs = new Map<string, Input>();
  change() { this.dispatchEvent(new Event('statechange')); }
}

const nav = navigator as unknown as { requestMIDIAccess?: unknown };

beforeEach(() => {
  holdNote.mockClear();
  releaseHeldNote.mockClear();
  releaseHeldNotesMatching.mockClear();
  stopPreview.mockClear();
  localStorage.clear();
  stopPreview.mockClear();
  const s = useStore.getState();
  s.selectTrack(s.project.tracks.find((t) => t.type === 'instrument')!.id);
});
afterEach(() => {
  cleanup();
  delete nav.requestMIDIAccess;
});

async function open() {
  render(<MidiKeyboardControl />);
  fireEvent.click(screen.getByRole('button', { name: 'MIDI' }));
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'MIDI キーボードを使う' }));
  });
}

it('does not request access on load and explains when unsupported', async () => {
  render(<MidiKeyboardControl />);
  fireEvent.click(screen.getByRole('button', { name: 'MIDI' }));
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'MIDI キーボードを使う' }));
  });
  expect(screen.getByRole('status').textContent).toContain('Windows・Linux 版で使えます');
});

it('explains permission denial and a missing device', async () => {
  nav.requestMIDIAccess = vi.fn(async () => { throw new Error('denied'); });
  await open();
  expect(screen.getByRole('status').textContent).toContain('許可されませんでした');
  cleanup();
  const access = new Access();
  nav.requestMIDIAccess = vi.fn(async () => access);
  await open();
  expect(screen.getByRole('status').textContent).toContain('見つかりません');
  expect(nav.requestMIDIAccess).toHaveBeenCalledWith({ sysex: false });
});

it('plays note-on with velocity, handles hot-plug, and releases on disconnect and unmount', async () => {
  const access = new Access();
  nav.requestMIDIAccess = vi.fn(async () => access);
  await open();
  const kb = new Input('a', 'Keys');
  act(() => { access.inputs.set('a', kb); access.change(); });
  expect(screen.getByRole('option', { name: 'Keys' })).toBeTruthy();
  act(() => kb.send([0x90, 64, 100]));
  expect(holdNote).toHaveBeenCalledWith('midi:a:0:64', expect.anything(), 64, 100);
  act(() => kb.send([0x90, 64, 0]));
  expect(releaseHeldNote).toHaveBeenCalledWith('midi:a:0:64');
  act(() => kb.send([0x81, 66, 0]));
  expect(releaseHeldNote).toHaveBeenCalledWith('midi:a:1:66');
  expect(holdNote).toHaveBeenCalledTimes(1);
  act(() => { kb.state = 'disconnected'; access.change(); });
  expect(releaseHeldNotesMatching).toHaveBeenCalledWith('midi:');
  expect(stopPreview).not.toHaveBeenCalled();
  expect(screen.queryByRole('option', { name: 'Keys' })).toBeNull();
  act(() => kb.send([0x90, 65, 100]));
  expect(holdNote).toHaveBeenCalledTimes(1);
  releaseHeldNotesMatching.mockClear();
  cleanup();
  expect(releaseHeldNotesMatching).toHaveBeenCalledWith('midi:');
  expect(stopPreview).not.toHaveBeenCalled();
});

it('a permission grant that resolves after unmount installs nothing', async () => {
  const access = new Access();
  const add = vi.spyOn(access, 'addEventListener');
  let grant!: (a: Access) => void;
  nav.requestMIDIAccess = vi.fn(() => new Promise<Access>((r) => { grant = r; }));
  render(<MidiKeyboardControl />);
  fireEvent.click(screen.getByRole('button', { name: 'MIDI' }));
  fireEvent.click(screen.getByRole('button', { name: 'MIDI キーボードを使う' }));
  cleanup();
  releaseHeldNotesMatching.mockClear();
  await act(async () => { grant(access); });
  expect(add).not.toHaveBeenCalled();
  expect(releaseHeldNotesMatching).not.toHaveBeenCalled();
});

it('note-off is processed for a held note even when the input filter excludes that device', async () => {
  const access = new Access();
  nav.requestMIDIAccess = vi.fn(async () => access);
  localStorage.setItem('cts.midiInputName', 'Keys');
  await open();
  const other = new Input('o', 'Other');
  act(() => { access.inputs.set('o', other); access.change(); });
  act(() => other.send([0x90, 60, 100]));
  expect(holdNote).not.toHaveBeenCalled();
  act(() => other.send([0x80, 60, 0]));
  expect(releaseHeldNote).toHaveBeenCalledWith('midi:o:0:60');
  const kb = new Input('k', 'Keys');
  act(() => { access.inputs.set('k', kb); access.change(); });
  act(() => kb.send([0x90, 61, 90]));
  expect(holdNote).toHaveBeenCalledTimes(1);
});

it('persists only a non-empty device name, never a port id', async () => {
  const access = new Access();
  nav.requestMIDIAccess = vi.fn(async () => access);
  await open();
  const unnamed = new Input('port-1', '');
  const named = new Input('port-2', 'Keys');
  act(() => { access.inputs.set('a', unnamed); access.inputs.set('b', named); access.change(); });
  const select = screen.getByRole('combobox', { name: '入力' }) as HTMLSelectElement;
  const options = Array.from(select.options);
  fireEvent.change(select, { target: { value: options[1]!.value } });
  expect(localStorage.getItem('cts.midiInputName')).not.toBe('port-1');
  expect(localStorage.getItem('cts.midiInputName') ?? '').not.toContain('port-1');
  act(() => unnamed.send([0x90, 60, 100]));
  expect(holdNote).toHaveBeenCalledTimes(1);
  fireEvent.change(select, { target: { value: options[2]!.value } });
  expect(localStorage.getItem('cts.midiInputName')).toBe('Keys');
});

it('arms, cancels, learns only the selected input, dispatches and unbinds a knob', async () => {
  const access = new Access();
  const kb = new Input('private-port-id', 'Keys');
  const other = new Input('second', 'Other');
  access.inputs.set(kb.id, kb);
  access.inputs.set(other.id, other);
  localStorage.setItem('cts.midiInputName', kb.name);
  nav.requestMIDIAccess = vi.fn(async () => access);
  await open();
  const track = useStore.getState().project.tracks.find(t => t.id === useStore.getState().editor.selectedTrackId)!;
  const volume = () => useStore.getState().project.tracks.find(t => t.id === track.id)?.volume;
  const arm = () => fireEvent.click(screen.getByRole('button', { name: track.name + ' 音量 割り当て待機' }));
  arm();
  fireEvent.click(screen.getByText('キャンセル'));
  arm();
  act(() => other.send([0xb0, 11, 0]));
  expect(screen.getByText('キャンセル')).toBeTruthy();
  act(() => kb.send([0xb0, 7, 127]));
  expect(screen.getByText('Ch 1 CC 7 → ' + track.name + ' 音量')).toBeTruthy();
  expect(volume()).toBe(1);
  act(() => kb.send([0xb0, 7, 40]));
  expect(volume()).toBeCloseTo(40 / 127);
  fireEvent.click(screen.getByText('解除'));
  act(() => kb.send([0xb0, 7, 0]));
  expect(volume()).toBeCloseTo(40 / 127);
  expect(JSON.stringify([localStorage, useStore.getState().project])).not.toContain(kb.id);
});

it('M2 reconnects after denial, orders MPE by device and keeps the other port on unplug', async () => {
  const access = new Access();
  const a = new Input('a','A'), b = new Input('b','B');
  access.inputs.set('a',a);
  access.inputs.set('b',b);
  nav.requestMIDIAccess = vi.fn().mockRejectedValueOnce(Error()).mockResolvedValue(access);
  await open();
  await act(async () => { fireEvent.click(screen.getByText('MIDI キーボードを使う')); });
  const before = useStore.getState();
  const zone = screen.getByLabelText('MPE 入力');
  fireEvent.change(zone,{ target: { value:'lower' } });
  act(() => {
    a.send([0xb1,74,0,0x91,60,99,0xd1,127,0x92,60,99,0xa1,60,0]);
    b.send([0xe1,127,127,0x91,60,99]);
  });
  expect(holdNote.mock.calls[0]![5].initial).toEqual({ timbre: 0 });
  expect(holdNote.mock.calls[2]![5].initial).toEqual({ pitchBendCents: 4800 });
  expect(updateHeldNoteExpression.mock.calls).toEqual([['midi:a:1:60',{pressure:1}],['midi:a:1:60',{pressure:0}]]);
  releaseHeldNotesMatching.mockClear();
  act(() => { a.state = 'disconnected'; access.change(); b.send([0xb1,74,127]); });
  expect(releaseHeldNotesMatching).not.toHaveBeenCalled();
  expect(releaseHeldNote).toHaveBeenCalledTimes(2);
  expect(updateHeldNoteExpression).toHaveBeenLastCalledWith('midi:b:1:60',{timbre:1});
  fireEvent.change(zone,{ target: { value:'off' } });
  expect(releaseHeldNote).toHaveBeenCalledWith('midi:b:1:60');
  act(() => b.send([0xd1,0]));
  expect(updateHeldNoteExpression).toHaveBeenCalledTimes(3);
  const after = useStore.getState();
  expect(after.project).toBe(before.project);
  expect(after.past).toBe(before.past);
  expect(after.saveState.revision).toBe(before.saveState.revision);
});

async function lowerZone() {
  const access = new Access();
  const keyboard = new Input('a', 'Keys');
  access.inputs.set(keyboard.id, keyboard);
  nav.requestMIDIAccess = vi.fn(async () => access);
  await open();
  fireEvent.change(screen.getByLabelText('MPE 入力'), { target: { value: 'lower' } });
  clearRecentPerformance();
  return { keyboard, access };
}

it('M2-1 accepts ch1 again after the eight-second preview limit without Note Off', async () => {
  const { keyboard } = await lowerZone();
  vi.useFakeTimers();
  try {
    holdNote.mockImplementationOnce((...args) => setTimeout(() => args[5]?.ended(), 8000));
    keyboard.send([0x90, 60, 100]);
    vi.advanceTimersByTime(8000);
    keyboard.send([0x90, 60, 100]);
    expect(holdNote).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it.each(['noteOff', 'disconnect'])('M2-2 retains a two-second press after a 100 ms sample ends until %s', async end => {
  const { keyboard, access } = await lowerZone();
  const { project, editor } = useStore.getState();
  const next = structuredClone(project);
  const asset = { id: 'short', availability: 'ready' as const, originalName: 'short.wav', mediaType: 'audio/wav' as const,
    frameCount: 4800, sampleRate: 48000, channelCount: 1, byteLength: 9644, checksumSha256: '0'.repeat(64) };
  next.audioAssets.push(asset);
  next.tracks.find(t => t.id === editor.selectedTrackId)!.sampler = createTrackSampler(asset);
  act(() => useStore.setState({ project: next }));
  vi.useFakeTimers();
  try {
    keyboard.send([0x91, 60, 100]);
    const call = holdNote.mock.calls[0]!;
    expect(call[4].sampler.loop.enabled).toBe(false);
    vi.advanceTimersByTime(100);
    call[5].ended();
    expect.soft(useRecentPerformance.getState().events.map(e => e.type)).toEqual(['on']);
    vi.advanceTimersByTime(1900);
    if (end === 'noteOff') keyboard.send([0x81, 60, 0]);
    else act(() => { keyboard.state = 'disconnected'; access.change(); });
    const events = useRecentPerformance.getState().events;
    expect(events.map(e => e.type)).toEqual(['on', 'off']);
    expect(events[1]!.timeMs - events[0]!.timeMs).toBe(2000);
  } finally {
    vi.useRealTimers();
    act(() => useStore.setState({ project }));
  }
});
