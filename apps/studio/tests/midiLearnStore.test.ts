import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createMidiParser, parseMidiCc } from '../src/platform/webMidi';
import { installLocalStorage } from './localStorageStub';

let useStore: typeof import('../src/state/store')['useStore'];
let midiLearn: typeof import('../src/features/input/midiLearnStore');
beforeAll(async () => {
  installLocalStorage();
  ({ useStore } = await import('../src/state/store'));
  midiLearn = await import('../src/features/input/midiLearnStore');
});

let initial: ReturnType<typeof useStore.getState>;
beforeEach(async () => {
  installLocalStorage();
  expect(await useStore.getState().createNewProject('MIDI Learn test')).toBe(true);
  initial = useStore.getState();
});

afterEach(async () => {
  midiLearn.clearMidiLearnBindings();
  useStore.setState({ midiRecordingActive: false, audioRecordingOperationId: null, projectOperationBusy: false });
  await useStore.getState().flushPendingSave();
  vi.useRealTimers();
});

it('parses only valid CC bytes, including split packets and running status', () => {
  expect(parseMidiCc(0xbf, 127, 0)).toEqual({ channel: 15, ccNumber: 127, value7Bit: 0 });
  expect(parseMidiCc(0x90, 7, 127)).toBeNull();
  expect(parseMidiCc(0xb0, 128, 0)).toBeNull();
  expect(parseMidiCc(0xb0, 7, NaN)).toBeNull();
  const values: number[][] = [];
  const parser = createMidiParser((...cc) => values.push(cc));
  parser.feed([0xb2, 7]);
  parser.feed([0xf8, 40, 10, 120]);
  expect(values).toEqual([[2, 7, 40], [2, 10, 120]]);
});

it('maps pan and master volume, ignoring stale targets and recording', () => {
  const { armMidiLearn, getMidiLearnSnapshot, processIncomingMidiCc } = midiLearn;
  const trackId = initial.project.tracks[0]!.id;
  const master = initial.project.tracks.find(t => t.type === 'master')!;
  armMidiLearn({ kind: 'track-pan', trackId });
  useStore.setState({ midiRecordingActive: true });
  processIncomingMidiCc(1, 10, 0);
  expect(getMidiLearnSnapshot().bindings).toHaveLength(0);
  useStore.setState({ midiRecordingActive: false });
  processIncomingMidiCc(1, 10, 0);
  expect(useStore.getState().project.tracks[0]?.pan).toBe(-1);
  processIncomingMidiCc(1, 10, 127);
  expect(useStore.getState().project.tracks[0]?.pan).toBe(1);
  processIncomingMidiCc(1, 10, 64);
  expect(useStore.getState().project.tracks[0]?.pan).toBe(0);
  armMidiLearn({ kind: 'master-volume', trackId: master.id });
  processIncomingMidiCc(1, 12, 75);
  const changed = useStore.getState().project;
  expect(changed.tracks.find(t => t.id === master.id)?.volume).toBeCloseTo(75 / 127);
  armMidiLearn({ kind: 'track-volume', trackId: 'deleted' });
  processIncomingMidiCc(1, 7, 0);
  useStore.setState({ audioRecordingOperationId: 1 });
  processIncomingMidiCc(1, 12, 0);
  expect(useStore.getState().project).toBe(changed);
});

it.each(['flush', 'timeout'] as const)('records CC values 0–101 as one Undo step after %s', boundary => {
  const { armMidiLearn, flushMidiCcTransaction, processIncomingMidiCc } = midiLearn;
  vi.useFakeTimers();
  const track = initial.project.tracks[0]!;
  const volume = () => useStore.getState().project.tracks[0]?.volume;
  useStore.getState().setTrackVolume(track.id, 0.6);
  const edited = useStore.getState();
  expect(edited.past).toHaveLength(initial.past.length + 1);

  armMidiLearn({ kind: 'track-volume', trackId: track.id });
  for (let value = 0; value <= 101; value += 1) {
    processIncomingMidiCc(1, 7, value);
    vi.advanceTimersByTime(10);
  }
  expect(volume()).toBeCloseTo(101 / 127);
  expect(useStore.getState().past).toBe(edited.past);
  if (boundary === 'flush') flushMidiCcTransaction();
  else vi.advanceTimersByTime(400);
  expect(useStore.getState().isProjectTransactionOpen()).toBe(false);
  expect(useStore.getState().past).toEqual([...edited.past, edited.project]);

  useStore.getState().undo();
  expect(volume()).toBe(0.6);
  useStore.getState().undo();
  expect(volume()).toBe(track.volume);
});

it('commits on target changes and keeps external transactions in control', () => {
  const { armMidiLearn, flushMidiCcTransaction, processIncomingMidiCc } = midiLearn;
  const track = initial.project.tracks[0]!;
  armMidiLearn({ kind: 'track-pan', trackId: track.id });
  processIncomingMidiCc(1, 10, 127);
  armMidiLearn({ kind: 'track-volume', trackId: track.id });
  expect(useStore.getState().past).toHaveLength(initial.past.length + 1);
  processIncomingMidiCc(1, 7, 25);
  processIncomingMidiCc(1, 10, 64);
  expect(useStore.getState().past).toHaveLength(initial.past.length + 2);

  const token = {};
  expect(useStore.getState().beginProjectTransaction(token)).toBe(true);
  expect(useStore.getState().past).toHaveLength(initial.past.length + 3);
  const project = useStore.getState().project;
  processIncomingMidiCc(1, 7, 100);
  flushMidiCcTransaction();
  expect(useStore.getState().project).toBe(project);
  expect(useStore.getState().ownsProjectTransaction(token)).toBe(true);
  expect(useStore.getState().cancelProjectTransaction(token)).toBe(true);
});

it.each([
  { midiRecordingActive: true },
  { audioRecordingOperationId: 1 },
  { projectOperationBusy: true },
])('closes the CC transaction if input arrives while blocked by %j', blocked => {
  const { armMidiLearn, processIncomingMidiCc } = midiLearn;
  const track = initial.project.tracks[0]!;
  armMidiLearn({ kind: 'track-volume', trackId: track.id });
  processIncomingMidiCc(1, 7, 25);
  const project = useStore.getState().project;
  expect(useStore.getState().isProjectTransactionOpen()).toBe(true);
  useStore.setState(blocked);
  processIncomingMidiCc(1, 7, 127);
  expect(useStore.getState().project).toBe(project);
  expect(useStore.getState().isProjectTransactionOpen()).toBe(false);
  expect(useStore.getState().past).toHaveLength(initial.past.length + 1);
});

it('commits the MIDI volume change before an unrelated mixer edit', () => {
  const { armMidiLearn, processIncomingMidiCc } = midiLearn;
  const track = initial.project.tracks[0]!;
  armMidiLearn({ kind: 'track-volume', trackId: track.id });
  processIncomingMidiCc(1, 7, 25);
  useStore.getState().toggleMute(track.id);
  expect(useStore.getState().past).toHaveLength(initial.past.length + 2);
  useStore.getState().undo();
  expect(useStore.getState().project.tracks[0]).toMatchObject({ mute: track.mute, volume: 25 / 127 });
  useStore.getState().undo();
  expect(useStore.getState().project.tracks[0]?.volume).toBe(track.volume);
});

it.each(['audio recording', 'native close'] as const)('commits CC before starting %s', operation => {
  const track = initial.project.tracks[0]!;
  midiLearn.armMidiLearn({ kind: 'track-volume', trackId: track.id });
  midiLearn.processIncomingMidiCc(1, 7, 25);
  const state = useStore.getState();
  expect(state.isProjectTransactionOpen()).toBe(true);

  if (operation === 'audio recording') {
    const id = state.tryBeginAudioRecordingOperation();
    expect(id).not.toBeNull();
    if (id !== null) state.finishAudioRecordingOperation(id);
  } else {
    expect(state.tryBeginNativeClose()).toBe(true);
    state.cancelNativeClose();
  }
  expect(state.isProjectTransactionOpen()).toBe(false);
  expect(useStore.getState().past).toEqual([...initial.past, initial.project]);
  expect(useStore.getState().project.tracks[0]?.volume).toBe(25 / 127);
});
