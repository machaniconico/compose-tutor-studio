// @vitest-environment jsdom
import { installSerialLocks } from './startEmptyProject';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createEmptyProject, createTrack } from '@cts/project-model';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useStore } from '../src/state/store';
import { MixerStrip } from '../src/features/mixer/MixerStrip';
import { createHash, webcrypto } from 'node:crypto';
import { setStudioSidechain } from '../src/state/routingActions';
import { activeSidechains } from '../src/audio/sidechain';
import { computeTrackFreezeKey } from '../src/audio/trackFreeze';
import { getTrackFreezeStatus } from '../src/features/mixer/trackFreezeStore';
import { MAX_HEAVY_AUDIO_RESOURCE_BYTES, reserveHeavyAudioResources, getReservedHeavyAudioResourceBytes } from '../src/audio/audioResourceReservation';
import { decodeProjectJson, encodeProjectJson, reconcileMixerReferences } from '@cts/project-model';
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
  createBufferSource = vi.fn(() => ({ ...node(), playbackRate: param(), buffer: null as AudioBuffer | null }));
  createDynamicsCompressor = node;
  createStereoPanner = node;
  createBiquadFilter = node;
  createBuffer(numberOfChannels: number, length: number, sampleRate: number) {
    const channels = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
    return { numberOfChannels, sampleRate, length, getChannelData: (i: number) => channels[i]! };
  }
  async decodeAudioData() { return { ...this.createBuffer(2, this.sampleRate, this.sampleRate), duration: 1 }; }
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
const snapshot = () => useStore.getState().project;
const setSidechain = (id: string, patch: typeof config | null) => setStudioSidechain(id, patch).ok;
async function activate(projectToOpen = project) {
  expect(await useStore.getState().replaceProject(projectToOpen)).toBe(true);
}
beforeEach(async () => {
  installSerialLocks();
  vi.stubGlobal('crypto', webcrypto);
  await activate();
  live = new Context();
  vi.stubGlobal('OfflineAudioContext', class extends Context {
    constructor(...args: ConstructorParameters<typeof Context>) {
      super(...args);
      offline = this;
    }
  });
});
afterEach(async () => {
  cleanup();
  await useStore.getState().flushPendingSave();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('rejects cycles, removes missing references and clears on either activation change', async () => {
  expect(setSidechain(source, config)).toBe(false);
  expect(setSidechain(target, config)).toBe(true);
  expect(setSidechain(source, { ...config, sourceTrackId: target })).toBe(false);
  const saved = snapshot();
  useStore.setState({ project: reconcileMixerReferences({ ...saved, tracks: saved.tracks.filter(t => t.id !== source) }) });
  expect(activeSidechains(snapshot()).size).toBe(0);
  await activate(saved);
  expect(activeSidechains(snapshot()).get(target)).toMatchObject(config);
  await activate();
  expect(activeSidechains(snapshot()).size).toBe(0);
  setSidechain(target, config);
  await activate({ ...project, id: 'other' });
  expect(activeSidechains(snapshot()).size).toBe(0);
});

it('rejects bus and master sidechain sources and omits them from the picker', () => {
  const bus = createTrack('Test Bus', 'bus');
  const master = project.tracks.find(track => track.type === 'master')!;
  useStore.setState({ project: { ...project, tracks: [...project.tracks, bus] } });
  expect(setSidechain(target, { ...config, sourceTrackId: bus.id })).toBe(false);
  expect(setSidechain(target, { ...config, sourceTrackId: master.id })).toBe(false);
  expect(activeSidechains(snapshot()).has(target)).toBe(false);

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
  (await wav.renderProjectToWav(snapshot())).release();
  const count = offline.createGain.mock.calls.length;
  setSidechain(target, config);
  (await wav.renderProjectToWav(snapshot())).release();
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
  (await wav.renderProjectToWav(snapshot())).release();
  expect(offline.createGain).toHaveBeenCalledTimes(count);
});

it('plays dry mono PCM instead of notes, invalidates on edit and supports explicit release', async () => {
  expect(await freezeTrack(snapshot(), source)).toBe(true);
  expect(isFrozen(snapshot(), source)).toBe(true);
  expect(offline.channels).toBe(1);
  expect(getFrozenEntry(snapshot(), source)).toMatchObject({
    channelCount: 1,
    pcmLeft: expect.any(Float32Array),
    pcmRight: expect.any(Float32Array),
  });
  expect(getFrozenEntry(snapshot(), source)?.pcmRight[0]).toBe(0.25);
  const dispose = initAudioBridge();
  try {
    useStore.getState().play();
    await vi.waitFor(() => expect(useStore.getState().transport.phase).toBe('playing'));
    const bufferSource = live.createBufferSource.mock.results[0]!.value;
    expect(bufferSource.start).toHaveBeenCalledWith(0, 0);
    expect(bufferSource.buffer?.numberOfChannels).toBe(1);
    expect(bufferSource.buffer?.getChannelData(0)[0]).toBe(0.25);
    expect(live.createOscillator).not.toHaveBeenCalled();
    const edited = structuredClone(snapshot());
    edited.tracks[1]!.clips[0]!.notes![0]!.velocity = 100;
    useStore.setState({ project: edited });
    expect(isFrozen(useStore.getState().project, source)).toBe(false);
    expect(bufferSource.stop).toHaveBeenCalled();
    expect(live.createOscillator).toHaveBeenCalled();
  } finally {
    useStore.getState().stop();
    dispose();
  }
  await activate();
  expect(await freezeTrack(snapshot(), source)).toBe(true);
  expect(unfreezeTrack(source)).toBe(true);
  expect(isFrozen(snapshot(), source)).toBe(false);
});

it.each([
  { mode: 'cycle', cycle: { loopStartBeat: 0, loopEndBeat: 2, passCount: 2 } },
  { mode: 'one-shot', cycle: undefined },
])('uses scheduled notes for synchronized $mode playback with a frozen track', async ({ cycle }) => {
  expect(await freezeTrack(snapshot(), source)).toBe(true);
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
      projectSnapshot: snapshot(),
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
    expect(isFrozen(snapshot(), source)).toBe(true);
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
    expect(await freezeTrack(snapshot(), source)).toBe(false);
    useStore.setState({ midiRecordingActive: false, projectOperationBusy: false, audioRecordingOperationId: null });
  }
  const token = {};
  expect(useStore.getState().beginProjectTransaction(token)).toBe(true);
  expect(await freezeTrack(snapshot(), source)).toBe(false);
  useStore.getState().cancelProjectTransaction(token);
  const first = freezeTrack(snapshot(), source);
  expect(isFreezing(source)).toBe(true);
  await activate();
  const retry = freezeTrack(snapshot(), source);
  expect(await first).toBe(false);
  expect(await retry).toBe(true);
  await activate();
  expect(isFrozen(snapshot(), source)).toBe(false);
  const pending = freezeTrack(snapshot(), source);
  useStore.setState({ project: { ...project, lengthBeats: 8 } });
  expect(await pending).toBe(false);
  expect(isFreezing(source)).toBe(false);
});

it('edits the persisted controls and exposes disabled and pressed states', async () => {
  render(<MixerStrip />);
  const selectName = 'Chords 音量を下げるきっかけ（サイドチェイン）';
  const select = screen.getByLabelText<HTMLSelectElement>(selectName);
  select.closest('details')!.open = true;
  expect(screen.getByRole('combobox', { name: selectName })).toBe(select);
  expect(select.labels?.[0]?.textContent).toBe('音量を下げるきっかけ');
  fireEvent.change(select, { target: { value: source } });
  fireEvent.change(screen.getByLabelText('Chords サイドチェイン 深さ'), { target: { value: '76' } });
  fireEvent.change(screen.getByLabelText('Chords サイドチェイン 戻り'), { target: { value: '320' } });
  expect(activeSidechains(snapshot()).get(target)).toMatchObject({ amount: 0.76, releaseSeconds: 0.32 });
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

it('persists only the UTF-8 digest and repairs a cold cache without history', async () => {
  const key = computeTrackFreezeKey(project, source)!;
  const bytes = getReservedHeavyAudioResourceBytes();
  expect(await freezeTrack(snapshot(), source)).toBe(true);
  const frozen = snapshot();
  const entry = getFrozenEntry(frozen,source)!;
  expect(entry.pcmLeft).toBe(entry.pcmRight);
  expect(getReservedHeavyAudioResourceBytes()).toBe(bytes + entry.pcmLeft.byteLength);
  expect(frozen.trackFreezes).toEqual([{trackId:source,contentKeySha256:createHash('sha256').update(key).digest('hex')}]);
  const encoded = encodeProjectJson(frozen);
  if (!encoded.ok) throw Error('encode');
  expect(encoded.json).not.toContain('pcmLeft');
  const reopened = decodeProjectJson(encoded.json);
  if (!reopened.ok) throw Error('decode');
  expect(computeTrackFreezeKey(reopened.project,source)).toBe(key);
  await activate(reopened.project);
  expect(getReservedHeavyAudioResourceBytes()).toBe(bytes);
  expect(getTrackFreezeStatus(snapshot(),source)).toBe('needs-render');
  const before = useStore.getState();
  expect(await freezeTrack(snapshot(),source)).toBe(true);
  expect(useStore.getState().past).toBe(before.past);
  expect(useStore.getState().saveState.revision).toBe(before.saveState.revision);
  expect(setSidechain(target,config)).toBe(true);
  expect(getTrackFreezeStatus(snapshot(),source)).toBe('active');
  const edit = structuredClone(snapshot());
  edit.tracks[1]!.clips[0]!.notes![0]!.velocity++;
  useStore.setState({project:edit});
  await vi.waitFor(()=>expect(getTrackFreezeStatus(snapshot(),source)).toBe('stale'));
  expect(await freezeTrack(snapshot(),source)).toBe(true);
  expect(snapshot().trackFreezes).not.toEqual(frozen.trackFreezes);
  expect(unfreezeTrack(source)).toBe(true);
  useStore.getState().undo();
  expect(getTrackFreezeStatus(snapshot(),source)).toBe('needs-render');
  useStore.getState().redo();
  expect(snapshot().trackFreezes).toEqual([]);
});

function holdRender() {
  let finish!: () => void;
  const release = vi.fn();
  const mono = new Float32Array(32);
  const wait = new Promise<void>(resolve => { finish = resolve; });
  const render = vi.spyOn(wav,'renderFrozenTrackPcm').mockImplementationOnce(async () => {
    await wait;
    return { pcmLeft:mono,pcmRight:mono,sampleRate:48000,channelCount:1,release };
  });
  return { finish, release, render, mono };
}

it('clear and retry supersede a late render without losing intervening mixer changes', async () => {
  const first = holdRender();
  const old = freezeTrack(snapshot(),source);
  await vi.waitFor(()=>expect(first.render).toHaveBeenCalledOnce());
  expect(unfreezeTrack(source)).toBe(true);
  const second = holdRender();
  const retry = freezeTrack(snapshot(),source);
  await vi.waitFor(()=>expect(second.render).toHaveBeenCalledOnce());
  expect(setSidechain(target,config)).toBe(true);
  second.finish();
  expect(await retry).toBe(true);
  first.finish();
  expect(await old).toBe(false);
  expect(first.release).toHaveBeenCalledOnce();
  expect(second.release).not.toHaveBeenCalled();
  expect(getFrozenEntry(snapshot(),source)?.pcmLeft).toBe(second.mono);
  expect(snapshot().sidechains).toHaveLength(1);
  expect(unfreezeTrack(source)).toBe(true);
  expect(second.release).toHaveBeenCalledOnce();
});

it.each(['switch','edit','refusal'])('releases rendered PCM after %s',async reason=>{
  const pending = holdRender();
  const task = freezeTrack(snapshot(),source);
  await vi.waitFor(()=>expect(pending.render).toHaveBeenCalledOnce());
  if (reason === 'switch') await activate();
  else if (reason === 'edit') useStore.setState({project:{...snapshot(),swing:.1}});
  else vi.spyOn(useStore.getState(),'applyMixerProjectChange').mockReturnValue(false);
  pending.finish();
  expect(await task).toBe(false);
  expect(pending.release).toHaveBeenCalledOnce();
  expect(snapshot().trackFreezes).toEqual([]);
});

it('preserves a saved record across digest and renderer failure',async()=>{
  const stale = {...project,trackFreezes:[{trackId:source,contentKeySha256:'f'.repeat(64)}]};
  await activate(stale);
  vi.spyOn(webcrypto.subtle,'digest').mockRejectedValueOnce(Error('hash'));
  expect(await freezeTrack(snapshot(),source)).toBe(false);
  vi.spyOn(wav,'renderFrozenTrackPcm').mockRejectedValueOnce(Error('render'));
  expect(await freezeTrack(snapshot(),source)).toBe(false);
  expect(snapshot().trackFreezes).toEqual(stale.trackFreezes);
  expect(isFreezing(source)).toBe(false);
});

it('uses snapshot triggers outside stems and renders identical bytes with warm and cold PCM',async()=>{
  expect(setSidechain(target,config)).toBe(true);
  expect(await freezeTrack(snapshot(),source)).toBe(true);
  const a = snapshot();
  const bytes = async () => {
    const lease = await wav.renderProjectToWav(a);
    try {
      duckCommands(offline);
      return await new Promise<ArrayBuffer>((resolve,reject)=>{
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as ArrayBuffer);
        reader.onerror = reject;
        reader.readAsArrayBuffer(lease.blob);
      });
    } finally { lease.release(); }
  };
  const warm = await bytes();
  await activate();
  const cold = await bytes();
  expect(Buffer.compare(Buffer.from(warm),Buffer.from(cold))).toBe(0);
  const range = {startBeat:1,endBeat:2,startTick:480,endTick:960};
  (await wav.renderSelectedTrackToWav(a,target,{range})).release();
  duckCommands(offline);
  const bus = createTrack('Bus','bus');
  const routed = {...a, tracks:[...a.tracks,bus], audioRouting:{...a.audioRouting,outputs:[
    ...a.audioRouting.outputs.map(o=>o.sourceTrackId===target ? {...o,destination:{type:'bus' as const,trackId:bus.id}} : o),
    {sourceTrackId:bus.id,destination:{type:'master' as const}},
  ]}};
  (await wav.renderBusTrackToWav(routed,bus.id,{range})).release();
  duckCommands(offline);
});

it('groups tracks, rolls back Escape, saves a drag once and controls persisted sidechains', () => {
  vi.stubGlobal('PointerEvent', MouseEvent);
  render(<MixerStrip />);
  const add = screen.getByText('音量グループを追加');
  fireEvent.click(add);
  fireEvent.click(add);
  const select = screen.getByLabelText('Bass 音量グループ');
  const [one,two] = snapshot().vcaGroups;
  for (const value of [one!.id,two!.id]) fireEvent.change(select,{target:{value}});
  expect(snapshot().vcaGroups.map(g=>g.memberTrackIds)).toEqual([[],[source]]);
  const gain = screen.getByLabelText('音量グループ2 音量');
  const before = useStore.getState();
  const change = (value:string) => fireEvent.change(gain,{target:{value}});
  fireEvent.pointerDown(gain,{button:0});
  change('1.3');
  expect(snapshot().vcaGroups[1]?.gain).toBe(1.3);
  fireEvent.keyDown(gain,{key:'Escape',code:'Escape'});
  fireEvent.pointerUp(gain);
  expect(snapshot()).toBe(before.project);
  fireEvent.pointerDown(gain,{button:0});
  change('1.4');
  change('1.6');
  fireEvent.pointerUp(gain);
  expect(useStore.getState().past.length).toBe(before.past.length+1);
  expect(useStore.getState().saveState.revision).toBe(before.saveState.revision+1);
  change('1.61');
  expect(useStore.getState().past.length).toBe(before.past.length+2);
  fireEvent.click(screen.getByLabelText('音量グループ2 ミュート'));
  expect(screen.getByText('音量グループでミュート中')).toBeTruthy();
  fireEvent.click(screen.getByLabelText('音量グループ2 削除'));
  expect(snapshot().vcaGroups).toHaveLength(1);
  act(()=>{ setStudioSidechain(target,{sourceTrackId:source,attackSeconds:.044}); });
  fireEvent.click(screen.getByLabelText('Chords サイドチェイン 有効'));
  expect(snapshot().sidechains[0]).toMatchObject({enabled:false,attackSeconds:.044});
});

it('offers a stale record repair and direct clear after reopening', async()=>{
  await activate({...project,trackFreezes:[{trackId:source,contentKeySha256:'0'.repeat(64)}]});
  render(<MixerStrip />);
  await screen.findByText('編集内容が変わりました');
  fireEvent.click(screen.getByLabelText('Bass 再フリーズ'));
  await screen.findByText('フリーズ中（編集すると自動解除）');
  await act(()=>activate(snapshot()));
  expect(screen.getByText('再レンダーが必要')).toBeTruthy();
  fireEvent.click(screen.getByLabelText('Bass フリーズ解除'));
  expect(snapshot().trackFreezes).toEqual([]);
});

it('recovers an unsounded frozen note exactly once without retriggering its duck', async () => {
  const { SynthVoiceManager } = await import('../src/audio/synth');
  expect(setSidechain(target,config)).toBe(true);
  expect(await freezeTrack(snapshot(),source)).toBe(true);
  const notes = vi.spyOn(SynthVoiceManager.prototype,'noteOn');
  const dispose = initAudioBridge();
  try {
    useStore.getState().play();
    await vi.waitFor(()=>expect(useStore.getState().transport.phase).toBe('playing'));
    expect(notes).not.toHaveBeenCalled();
    expect(duckCommands(live)).toHaveLength(2);
    expect(unfreezeTrack(source)).toBe(true);
    expect(notes).toHaveBeenCalledOnce();
    expect(duckCommands(live)).toHaveLength(2);
    expect(live.createBufferSource.mock.results[0]!.value.disconnect).toHaveBeenCalledOnce();
  } finally {
    useStore.getState().stop();
    dispose();
  }
});

it('synthesizes when the shared ledger cannot admit a live copy', async () => {
  expect(await freezeTrack(snapshot(),source)).toBe(true);
  const held = getReservedHeavyAudioResourceBytes();
  const claim = reserveHeavyAudioResources(MAX_HEAVY_AUDIO_RESOURCE_BYTES-held);
  const dispose = initAudioBridge();
  try {
    useStore.getState().play();
    await vi.waitFor(()=>expect(useStore.getState().transport.phase).toBe('playing'));
    expect(live.createBufferSource).not.toHaveBeenCalled();
    expect(live.createOscillator).toHaveBeenCalled();
    expect(isFrozen(snapshot(),source)).toBe(true);
  } finally {
    useStore.getState().stop();
    dispose();
    claim.release();
  }
  expect(getReservedHeavyAudioResourceBytes()).toBe(held);
  expect(unfreezeTrack(source)).toBe(true);
});

it('keeps dry PCM and Freeze identity independent of downstream automation', async () => {
  const p = structuredClone(project);
  const master = p.tracks.find(t => t.type === 'master')!;
  const fx = { id: 'fx', enabled: true, type: 'filter' as const, params: {} };
  p.tracks[1]!.effects.push(fx);
  const key = computeTrackFreezeKey(p, source);
  const before = await wav.renderFrozenTrackPcm(p, source);
  const points = [{ id: 'p', beat: 0, value: 1, interpolation: 'hold' as const }];
  p.automationLanes.push(
    { id: 'f', target: { type: 'track-insert-param', trackId: source, effectId: 'fx', param: 'cutoff' }, points, bypassed: false },
    { id: 'm', target: { type: 'master-pan', trackId: master.id }, points, bypassed: false },
    { id: 't', target: { type: 'tempo', trackId: master.id }, points: [], bypassed: false });
  expect(computeTrackFreezeKey(p, source)).toBe(key);
  const after = await wav.renderFrozenTrackPcm(p, source);
  expect(after.pcmLeft.slice(0, 100)).toEqual(before.pcmLeft.slice(0, 100));
  before.release();
  after.release();
});

it('keeps VCA gain changes live but stops before changing an owned send base', async () => {
  const bus = createTrack('Wet', 'bus');
  const p = structuredClone(project);
  p.tracks.push(bus);
  p.audioRouting.outputs.push({ sourceTrackId: bus.id, destination: { type: 'master' } });
  p.audioRouting.sends.push({ id: 'send', sourceTrackId: source, targetBusId: bus.id, enabled: true, gain: 0, position: 'pre-fader' });
  p.automationLanes.push({
    id: 's', bypassed: false, target: { type: 'track-send-level', trackId: source, sendId: 'send' },
    points: [{ id: 'p', beat: 0, value: 1, interpolation: 'hold' }],
  });
  await activate(p);
  const dispose = initAudioBridge();
  try {
    useStore.getState().play();
    await vi.waitFor(() => expect(useStore.getState().transport.phase).toBe('playing'));
    useStore.getState().applyProjectChange(q => ({ ...q, vcaGroups: [{ id: 'group', gain: 0.5, mute: false, name: 'v', memberTrackIds: [source] }] }));
    expect(useStore.getState().transport.phase).toBe('playing');
    useStore.getState().applyProjectChange(q => ({ ...q, audioRouting: { ...q.audioRouting, sends: q.audioRouting.sends.map(s => ({ ...s, gain: 1 })) } }));
    expect(useStore.getState().transport.phase).toBe('stopped');
  } finally { dispose(); }
});

it('6E-5 invalidates stereo sampler PCM by checksum and verifies the file even when frozen', async () => {
  const { createTrackSampler } = await import('@cts/project-model');
  const { setAudioAssetBytesResolver } = await import('../src/audio/audioAssetResolver');
  const { samplerFixture } = await import('../e2e/samplerFixture');
  const bytes = Uint8Array.from(samplerFixture());
  const asset = { id: 'sample', originalName: 'sample.wav', availability: 'ready' as const,
    mediaType: 'audio/wav' as const, sampleRate: 48000, frameCount: 48000, channelCount: 2,
    byteLength: bytes.length, checksumSha256: createHash('sha256').update(bytes).digest('hex') };
  const sampled = structuredClone(project);
  sampled.audioAssets = [asset];
  sampled.tracks[1]!.sampler = createTrackSampler(asset);
  useStore.setState({ project: sampled });
  const resolve = vi.fn(async () => bytes);
  const restore = setAudioAssetBytesResolver({ resolve });
  const dispose = initAudioBridge();
  try {
    expect(await freezeTrack(snapshot(), source)).toBe(true);
    const frozen = getFrozenEntry(snapshot(), source)!;
    expect(frozen.channelCount).toBe(2);
    expect(frozen.pcmLeft[0]).not.toBe(frozen.pcmRight[0]);
    resolve.mockRejectedValueOnce(new Error('missing'));
    useStore.getState().play();
    await vi.waitFor(() => expect(useStore.getState().transport.phase).toBe('stopped'));
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(live.createBufferSource).not.toHaveBeenCalled();
    useStore.setState({ project: { ...snapshot(), audioAssets: [{ ...asset, checksumSha256: 'a'.repeat(64) }] } });
    expect(getFrozenEntry(snapshot(), source)).toBeNull();
  } finally { useStore.getState().stop(); dispose(); restore(); }
});

it.each(['edit', 'clear', 'switch'])('6E-5 discards a pending sampler render on %s', async change => {
  const { createTrackSampler } = await import('@cts/project-model');
  const { setStudioTrackSampler } = await import('../src/state/trackActions');
  const asset = { id: 'sample', originalName: 'sample.wav', availability: 'ready' as const,
    mediaType: 'audio/wav' as const, sampleRate: 48000, frameCount: 48000, channelCount: 2,
    byteLength: 192044, checksumSha256: 'b'.repeat(64) };
  const sampled = structuredClone(project);
  sampled.audioAssets = [asset];
  const patch = createTrackSampler(asset);
  sampled.tracks[1]!.sampler = patch;
  useStore.setState({ project: sampled });
  const held = holdRender();
  const pending = freezeTrack(snapshot(), source);
  await vi.waitFor(() => expect(held.render).toHaveBeenCalledOnce());
  if (change === 'switch') useStore.setState({ project: { ...sampled, id: 'replacement' } });
  else expect(setStudioTrackSampler(source, change === 'clear' ? null : { ...patch, gain: 0 }).ok).toBe(true);
  held.finish();
  expect(await pending).toBe(false);
  expect(held.release).toHaveBeenCalledOnce();
  expect(getFrozenEntry(snapshot(), source)).toBeNull();
  expect(snapshot().trackFreezes).toEqual([]);
});

function withPerformance() {
  const p = structuredClone(project);
  p.expressionMaps = [{ id: 'map', trackId: source, name: 'map',
    articulations: [{ id: 'a', name: 'Accent', shortName: 'A', velocityOffset: 10 }] }];
  p.tracks[1]!.clips[0]!.notes![0]!.articulationId = 'a';
  return p;
}

it.each(['pressure', 'binding', 'map'])('F1 hands off frozen lookahead once after %s edits', async field => {
  await activate(withPerformance());
  expect(setSidechain(target, config)).toBe(true);
  expect(await freezeTrack(snapshot(), source)).toBe(true);
  const saved = snapshot().trackFreezes;
  const { SynthVoiceManager } = await import('../src/audio/synth');
  const notes = vi.spyOn(SynthVoiceManager.prototype, 'noteOn');
  const dispose = initAudioBridge();
  try {
    useStore.getState().play();
    await vi.waitFor(() => expect(useStore.getState().transport.phase).toBe('playing'));
    const request = useStore.getState().transport.playbackRequestId;
    const next = structuredClone(snapshot());
    const n = next.tracks[1]!.clips[0]!.notes![0]!;
    if (field === 'map') next.expressionMaps[0]!.articulations[0]!.velocityOffset = 20;
    else if (field === 'binding') delete n.articulationId;
    else n.expression = { pressure: 0 };
    expect(useStore.getState().applyProjectChange(() => next)).toBe(true);
    expect(getFrozenEntry(snapshot(), source)).toBeNull();
    expect(snapshot().trackFreezes).toEqual(saved);
    await vi.waitFor(() => expect(getTrackFreezeStatus(snapshot(), source)).toBe('stale'));
    expect(useStore.getState().transport.playbackRequestId).toBe(request);
    expect(live.createBufferSource.mock.results[0]!.value.stop).toHaveBeenCalled();
    expect(notes).toHaveBeenCalledOnce();
    expect(notes.mock.calls[0]![3]).toBe(field === 'binding' ? 90 : field === 'map' ? 110 : 100);
    if (field === 'pressure') expect(notes.mock.calls[0]![4]?.midiExpression?.pressure).toBe(0);
    expect(duckCommands(live)).toHaveLength(2);
  } finally {
    useStore.getState().stop();
    dispose();
  }
});

it.each(['undo', 'switch', 'edit'])('F1 discards a pending performance render after %s', async action => {
  await activate(withPerformance());
  const held = holdRender();
  const pending = freezeTrack(snapshot(), source);
  await vi.waitFor(() => expect(held.render).toHaveBeenCalledOnce());
  if (action === 'switch') await activate({ ...project, id: 'other' });
  else {
    const next = structuredClone(snapshot());
    next.expressionMaps[0]!.name = 'changed';
    expect(useStore.getState().applyProjectChange(() => next)).toBe(true);
    if (action === 'undo') useStore.getState().undo();
  }
  held.finish();
  expect(await pending).toBe(false);
  expect(held.release).toHaveBeenCalledOnce();
  expect(getFrozenEntry(snapshot(), source)).toBeNull();
});
