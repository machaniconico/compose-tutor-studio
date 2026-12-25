// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createEmptyProject, createTrack } from '@cts/project-model';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useStore } from '../src/state/store';
import { MixerStrip } from '../src/features/mixer/MixerStrip';
import { setSidechain, sidechainStore } from '../src/features/mixer/sidechainStore';
import { freezeTrack, getFrozenEntry, isFreezing, isFrozen, unfreezeTrack } from '../src/features/mixer/trackFreezeStore';
import { initAudioBridge, startSynchronizedRecordingPlayback } from '../src/audio/playback';
import * as wav from '../src/audio/wav';

function param() {
  return {
    value: 1, setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn(),
    exponentialRampToValueAtTime: vi.fn(), cancelScheduledValues: vi.fn(),
    setTargetAtTime: vi.fn(),
  };
}
function node() {
  return {
    connect: vi.fn(), disconnect: vi.fn(), start: vi.fn(), stop: vi.fn(),
    gain: param(), pan: param(), frequency: param(), Q: param(), detune: param(),
    threshold: param(), knee: param(), attack: param(), release: param(), ratio: param(),
  };
}

class Context {
  currentTime = 0;
  state = 'running';
  destination = node();
  constructor(readonly channels = 2, readonly length = 1, readonly sampleRate = 48000) {}
  createGain = vi.fn(node);
  createOscillator = vi.fn(node);
  createBufferSource = vi.fn(() => ({ ...node(), buffer: null as AudioBuffer | null }));
  createDynamicsCompressor = node;
  createStereoPanner = node;
  createBiquadFilter = node;
  createBuffer(numberOfChannels: number, length: number, sampleRate: number) {
    const channels = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
    return { numberOfChannels, sampleRate, length, getChannelData: (i: number) => channels[i]! };
  }
  async startRendering() {
    const buffer = this.createBuffer(this.channels, this.length, this.sampleRate);
    buffer.getChannelData(0)[0] = 0.25;
    if (this.channels > 1) buffer.getChannelData(1)[0] = -0.25;
    return buffer;
  }
}

let live: Context;
let offline: Context;
vi.mock('../src/audio/engine', () => ({
  getAudioEngine: () => ({
    audioContext: live, contextGeneration: 1, now: () => live.currentTime,
    ensureContext: async () => ({ context: live, master: node(), contextGeneration: 1 }),
    subscribeStateChange: () => () => {},
  }),
}));

const project = createEmptyProject({ lengthBars: 1, bpm: 120 });
const target = project.tracks[0]!.id;
const source = project.tracks[1]!.id;
project.tracks[1]!.clips[0]!.notes = [
  { id: 'trigger', startBeat: 0.1, durationBeats: 1, pitch: 48, velocity: 90 },
];
const config = { sourceTrackId: source, amount: 0.5, attackSeconds: 0.01, releaseSeconds: 0.2 };
function activate() {
  useStore.setState(s => ({ project, saveState: { ...s.saveState, activationId: crypto.randomUUID() } }));
}
beforeEach(() => {
  activate();
  live = new Context();
  vi.stubGlobal('OfflineAudioContext', class extends Context {
    constructor(...args: ConstructorParameters<typeof Context>) {
      super(...args);
      offline = this;
    }
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('rejects cycles, removes missing references and clears on either activation change', () => {
  expect(setSidechain(source, config)).toBe(false);
  expect(setSidechain(target, config)).toBe(true);
  expect(setSidechain(source, { ...config, sourceTrackId: target })).toBe(false);
  useStore.setState({ project: { ...project, tracks: project.tracks.filter(t => t.id !== source) } });
  expect(sidechainStore.getSnapshot().size).toBe(0);
  activate();
  setSidechain(target, config);
  activate();
  expect(sidechainStore.getSnapshot().size).toBe(0);
  setSidechain(target, config);
  useStore.setState({ project: { ...project, id: 'other' } });
  expect(sidechainStore.getSnapshot().size).toBe(0);
});

it('rejects bus and master sidechain sources and omits them from the picker', () => {
  const bus = createTrack('Test Bus', 'bus');
  const master = project.tracks.find(track => track.type === 'master')!;
  useStore.setState({ project: { ...project, tracks: [...project.tracks, bus] } });
  expect(setSidechain(target, { ...config, sourceTrackId: bus.id })).toBe(false);
  expect(setSidechain(target, { ...config, sourceTrackId: master.id })).toBe(false);
  expect(sidechainStore.getSnapshot().has(target)).toBe(false);

  render(<MixerStrip />);
  const select = screen.getByLabelText<HTMLSelectElement>('Chords 音量を下げるきっかけ（サイドチェイン）');
  const values = Array.from(select.options, option => option.value);
  expect(values).toContain(source);
  expect(values).not.toContain(bus.id);
  expect(values).not.toContain(master.id);
});

function duckCommands(ctx: Context) {
  const gain = ctx.createGain.mock.results.map(r => r.value.gain as ReturnType<typeof param>)
    .find(g => g.linearRampToValueAtTime.mock.calls.some(([value]) =>
      Math.abs(value - 10 ** (-12 / 20)) < 1e-6));
  expect(gain?.setValueAtTime).toHaveBeenCalledWith(1, 0.05);
  expect(gain?.linearRampToValueAtTime.mock.calls[0]?.[1]).toBeCloseTo(0.06);
  expect(gain?.linearRampToValueAtTime.mock.calls[1]?.[1]).toBeCloseTo(0.26);
  return gain?.linearRampToValueAtTime.mock.calls;
}

it('adds only one configured duck gain and matches live and WAV onset times', async () => {
  (await wav.renderProjectToWav(project)).release();
  const count = offline.createGain.mock.calls.length;
  setSidechain(target, config);
  (await wav.renderProjectToWav(project)).release();
  expect(offline.createGain).toHaveBeenCalledTimes(count + 1);
  const expected = duckCommands(offline);
  const dispose = initAudioBridge();
  try {
    useStore.getState().play();
    await vi.waitFor(() => expect(useStore.getState().transport.phase).toBe('playing'));
    expect(duckCommands(live)).toEqual(expected);
  } finally {
    useStore.getState().stop();
    dispose();
  }
  setSidechain(target, null);
  (await wav.renderProjectToWav(project)).release();
  expect(offline.createGain).toHaveBeenCalledTimes(count);
});

it('plays dry mono PCM instead of notes, invalidates on edit and supports explicit release', async () => {
  expect(await freezeTrack(project, source)).toBe(true);
  expect(isFrozen(project, source)).toBe(true);
  expect(offline.channels).toBe(1);
  expect(getFrozenEntry(project, source)).toMatchObject({
    channelCount: 1,
    pcmLeft: expect.any(Float32Array),
    pcmRight: expect.any(Float32Array),
  });
  expect(getFrozenEntry(project, source)?.pcmRight[0]).toBe(0.25);
  const dispose = initAudioBridge();
  try {
    useStore.getState().play();
    await vi.waitFor(() => expect(useStore.getState().transport.phase).toBe('playing'));
    const bufferSource = live.createBufferSource.mock.results[0]!.value;
    expect(bufferSource.start).toHaveBeenCalledWith(0, 0);
    expect(bufferSource.buffer?.numberOfChannels).toBe(1);
    expect(bufferSource.buffer?.getChannelData(0)[0]).toBe(0.25);
    expect(live.createOscillator).not.toHaveBeenCalled();
    const edited = structuredClone(project);
    edited.tracks[1]!.clips[0]!.notes![0]!.velocity = 100;
    useStore.setState({ project: edited });
    expect(isFrozen(useStore.getState().project, source)).toBe(false);
    expect(bufferSource.stop).toHaveBeenCalled();
    expect(live.createOscillator).toHaveBeenCalled();
  } finally {
    useStore.getState().stop();
    dispose();
  }
  activate();
  expect(await freezeTrack(project, source)).toBe(true);
  expect(unfreezeTrack(source)).toBe(true);
  expect(isFrozen(project, source)).toBe(false);
});

it.each([
  { mode: 'cycle', cycle: { loopStartBeat: 0, loopEndBeat: 2, passCount: 2 } },
  { mode: 'one-shot', cycle: undefined },
])('uses scheduled notes for synchronized $mode playback with a frozen track', async ({ cycle }) => {
  expect(await freezeTrack(project, source)).toBe(true);
  const operationId = 1;
  const previousTransport = useStore.getState().transport;
  useStore.setState({
    audioRecordingOperationId: operationId,
    transport: {
      ...previousTransport,
      positionBeat: 0,
      loopEnabled: cycle !== undefined,
      loopStartBeat: 0,
      loopEndBeat: cycle?.loopEndBeat ?? 0,
    },
  });
  const dispose = initAudioBridge();
  vi.useFakeTimers();
  const controller = new AbortController();
  try {
    const armCapture = vi.fn(async (_context: AudioContext, _startFrame: number) => {});
    const playback = startSynchronizedRecordingPlayback({
      operationId,
      projectSnapshot: project,
      startBeat: 0,
      ...(cycle ? { cycle } : {}),
      signal: controller.signal,
      armCapture,
    });
    const started = expect(playback).resolves.toMatchObject({ anchorBeat: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(armCapture).toHaveBeenCalledOnce();
    live.currentTime = armCapture.mock.calls[0]![1] / live.sampleRate;
    await vi.advanceTimersByTimeAsync(25);
    await started;
    expect(useStore.getState().transport.phase).toBe('playing');
    expect(isFrozen(project, source)).toBe(true);
    expect(live.createBufferSource).not.toHaveBeenCalled();
    expect(live.createOscillator).toHaveBeenCalled();
  } finally {
    controller.abort();
    useStore.getState().stop();
    dispose();
    useStore.setState(state => ({
      audioRecordingOperationId: null,
      transport: {
        ...state.transport,
        loopEnabled: previousTransport.loopEnabled,
        loopStartBeat: previousTransport.loopStartBeat,
        loopEndBeat: previousTransport.loopEndBeat,
      },
    }));
    vi.useRealTimers();
  }
});

it('rejects recording, busy and external edits, and discards stale renders', async () => {
  for (const blocked of [{ midiRecordingActive: true }, { projectOperationBusy: true },
    { audioRecordingOperationId: 1 }]) {
    useStore.setState(blocked);
    expect(await freezeTrack(project, source)).toBe(false);
    useStore.setState({ midiRecordingActive: false, projectOperationBusy: false, audioRecordingOperationId: null });
  }
  const token = {};
  expect(useStore.getState().beginProjectTransaction(token)).toBe(true);
  expect(await freezeTrack(project, source)).toBe(false);
  useStore.getState().cancelProjectTransaction(token);
  const first = freezeTrack(project, source);
  expect(isFreezing(source)).toBe(true);
  activate();
  const retry = freezeTrack(project, source);
  expect(await first).toBe(false);
  expect(await retry).toBe(true);
  activate();
  expect(isFrozen(project, source)).toBe(false);
  const pending = freezeTrack(project, source);
  useStore.setState({ project: { ...project, lengthBeats: 8 } });
  expect(await pending).toBe(false);
  expect(isFreezing(source)).toBe(false);
});

it('edits the session controls and exposes disabled and pressed states', async () => {
  render(<MixerStrip />);
  const selectName = 'Chords 音量を下げるきっかけ（サイドチェイン）';
  const select = screen.getByLabelText<HTMLSelectElement>(selectName);
  select.closest('details')!.open = true;
  expect(screen.getByRole('combobox', { name: selectName })).toBe(select);
  expect(select.labels?.[0]?.textContent).toBe('音量を下げるきっかけ');
  fireEvent.change(select, { target: { value: source } });
  fireEvent.change(screen.getByLabelText('Chords サイドチェイン 深さ'), { target: { value: '76' } });
  fireEvent.change(screen.getByLabelText('Chords サイドチェイン 戻り'), { target: { value: '320' } });
  expect(sidechainStore.getSnapshot().get(target)).toMatchObject({ amount: 0.76, releaseSeconds: 0.32 });
  expect(screen.getByLabelText('Bass 音量を下げるきっかけ（サイドチェイン）')
    .querySelector(`option[value="${target}"]`)).toBeNull();
  const button = screen.getByRole<HTMLButtonElement>('button', { name: 'Chords フリーズ', pressed: false });
  expect(button.getAttribute('aria-pressed')).toBe('false');
  act(() => useStore.setState({ projectOperationBusy: true }));
  expect(button.disabled).toBe(true);
  act(() => useStore.setState({ projectOperationBusy: false, midiRecordingActive: true }));
  expect(button.disabled).toBe(true);
  act(() => useStore.setState({ midiRecordingActive: false }));
  fireEvent.click(button);
  expect(button.disabled).toBe(true);
  await screen.findByText('フリーズ中（編集すると自動解除）');
  expect(button.getAttribute('aria-pressed')).toBe('true');
  expect(button.textContent).toBe('フリーズ');
  fireEvent.click(screen.getByRole('button', { name: 'Chords フリーズ', pressed: true }));
  expect(button.getAttribute('aria-pressed')).toBe('false');
});
