/// <reference types="vite/client" />
import { createEmptyProject, createTrack, type AutomationTarget } from '@cts/project-model';
import { initAudioBridge } from '../../src/audio/playback';
import { getAudioEngine } from '../../src/audio/engine';
import { renderProjectToWav, renderSelectedTrackToWav } from '../../src/audio/wav';
import { getReservedHeavyAudioResourceBytes } from '../../src/audio/audioResourceReservation';
import { useStore } from '../../src/state/store';

async function measure(sampleRate: 44100 | 48000) {
  const project = createEmptyProject({ lengthBars: 1, bpm: 120 });
  const source = project.tracks[1]!;
  // Give both native compressor paths identical settled silence before the first onset.
  source.clips[0]!.notes = [{ id: 'note', startBeat: 0.75, durationBeats: 2, pitch: 48, velocity: 65 }];
  const bus = createTrack('Wet', 'bus');
  bus.solo = true;
  bus.effects.push({ id: 'fx', type: 'reverb', enabled: true, params: { wet: 0.3, decay: 0.2 } });
  project.tracks.push(bus);
  project.audioRouting.outputs.push({ sourceTrackId: bus.id, destination: { type: 'master' } });
  project.audioRouting.sends.push({ id: 's', enabled: true, sourceTrackId: source.id, targetBusId: bus.id, gain: 0, position: 'post-fader' });
  const master = project.tracks.find(t => t.type === 'master')!;
  master.effects.push({ id: 'c', type: 'compressor', enabled: true, params: {} });
  function lane(id: string, target: AutomationTarget, a: number, b: number) {
    project.automationLanes.push({
      id, bypassed: false, target, points: [
      { id: id + 'a', beat: 0, value: a, interpolation: 'linear' },
      { id: id + 'b', beat: 2, value: b, interpolation: 'hold' },
    ]
    });
  }
  lane('send', { type: 'track-send-level', trackId: source.id, sendId: 's' }, 0, 1.2);
  lane('pan', { type: 'master-pan', trackId: master.id }, -1, 1);
  lane('wet', { type: 'track-insert-param', trackId: bus.id, effectId: 'fx', param: 'wet' }, 0.2, 0.8);
  lane('rt', { type: 'track-insert-param', trackId: bus.id, effectId: 'fx', param: 'decay' }, 0.1, 0.7);
  lane('ratio', { type: 'track-insert-param', trackId: master.id, effectId: 'c', param: 'ratio' }, 0.1, 0.5);

  // Capture actual WAV input before quantization, including the range preroll.
  const rendered: AudioBuffer[] = [];
  const render = OfflineAudioContext.prototype.startRendering;
  OfflineAudioContext.prototype.startRendering = async function() {
    const buffer = await render.call(this);
    rendered.push(buffer);
    return buffer;
  };
  const load = Worklet.prototype.addModule;
  let reject = true;
  let blocked = 0;
  Worklet.prototype.addModule = async function(url, options) {
    if (reject && String(url).includes('reverbDecay')) { blocked++; throw new Error('module blocked'); }
    return load.call(this, url, options).catch(error => { throw new Error(String(url) + ' ' + error); });
  };
  const failed = await renderProjectToWav(project, { sampleRate }).then(() => false, () => true);
  const rolledBack = getReservedHeavyAudioResourceBytes() === 0;
  reject = false;
  (await renderProjectToWav(project, { sampleRate })).release();
  (await renderProjectToWav(project, { sampleRate, range: { startBeat: 0.5, endBeat: 1.75, startTick: 240, endTick: 840 } })).release();

  // Tap the live limiter without changing its destination or the session graph.
  const Native = AudioContext;
  let limiter!: DynamicsCompressorNode;
  window.AudioContext = class extends Native {
    constructor() { super({ sampleRate }); }
    override createDynamicsCompressor() {
      const node = super.createDynamicsCompressor();
      limiter ??= node;
      return node;
    }
  };
  useStore.setState({ project });
  const engine = getAudioEngine();
  const { context } = await engine.ensureContext();
  await context.audioWorklet.addModule(URL.createObjectURL(new Blob([
    'registerProcessor("capture",class extends AudioWorkletProcessor{process(i){this.port.postMessage([currentFrame,i[0]]);return true}})'
  ], { type: 'application/javascript' })));
  const tap = new AudioWorkletNode(context, 'capture', {
    channelCount: 2, channelCountMode: 'explicit', outputChannelCount: [2],
  });
  limiter.connect(tap);
  tap.connect(context.destination);
  const blocks = new Map<number, Float32Array[]>();
  tap.port.onmessage = e => blocks.set(e.data[0], e.data[1]);
  const commands: number[][] = [];
  const pan = context.createStereoPanner.bind(context);
  context.createStereoPanner = () => {
    const node = pan();
    for (const key of ['setValueAtTime', 'linearRampToValueAtTime'] as const) {
      const write = node.pan[key].bind(node.pan);
      node.pan[key] = (v, t) => { commands.push([v, t]); return write(v, t); };
    }
    return node;
  };
  const dispose = initAudioBridge();
  const wait = async (test: () => boolean) => {
    for (let i = 0; i < 500; i++) {
      if (test()) return;
      await new Promise(r => setTimeout(r, 10));
    }
    throw new Error(JSON.stringify([useStore.getState().transport, commands.slice(0, 5)]));
  };
  // Start only after the live tap has delivered a complete stereo quantum.
  await context.resume();
  await wait(() => [...blocks.values()].some(block => block[1]?.length === 128));
  reject = true;
  useStore.getState().play();
  await wait(() => useStore.getState().transport.phase === 'stopped');
  const rejectedStart = blocked === 2 && commands.length === 0;
  reject = false;
  useStore.getState().play();
  await wait(() => commands.some(c => c[0] === -1));
  const start = commands.find(c => c[0] === -1)![1]!;
  const frame = Math.round(start * sampleRate);
  await wait(() => blocks.has(frame + Math.ceil(sampleRate / 128) * 128));
  const ramps = commands.filter(([v, t]) => v !== 0 && t! >= start && t! <= start + 1);
  let max = 0, rangeError = 0;
  const energy = [0, 0, 0, 0];
  for (let ch = 0; ch < 2; ch++) {
    const offline = rendered[0]!.getChannelData(ch);
    const range = rendered[1]!.getChannelData(ch);
    for (let i = 0; i < sampleRate; i++) {
      const live = blocks.get(frame + i - i % 128)![ch]![i % 128]!;
      max = Math.max(max, Math.abs(live - offline[i]!));
      if (i >= sampleRate / 4 && i < sampleRate * 0.875) rangeError = Math.max(rangeError, Math.abs(range[i]! - offline[i]!));
      const index = ch + (i < sampleRate / 2 ? 0 : 2);
      energy[index] = energy[index]! + live * live;
    }
  }
  const request = useStore.getState().transport.playbackRequestId;
  const suspend = useStore.getState().setAutomationGroupSuspended;
  const marker = commands.length;
  for (const group of ['send', 'pan', 'insert'] as const) suspend(group, true);
  if (!commands.slice(marker).some(([v]) => v === 0)) throw Error('No live pan reset');
  suspend('pan', false);
  if (!commands.slice(marker).some(([v]) => v !== 0)) throw Error('Pan did not resume');
  if (useStore.getState().transport.playbackRequestId !== request) throw Error('Playback restarted');
  dispose();
  await engine.dispose();

  // Compare encoded bytes for both scopes with seeded drum noise.
  const song = createEmptyProject({ lengthBars: 1 });
  const track = song.tracks.find(t => t.type === 'drum')!;
  const clip = track.clips[0]!;
  clip.drumGroove = { swing: 0, probability: 1, humanizeVelocity: 0, seed: 42 };
  clip.drumEvents = [{ id: 'hat', lane: 'closedHat', stepIndex: 0, velocity: 72 }];
  song.automationLanes = [{ id: 'vol', target: { type: 'track-volume', trackId: track.id },
    bypassed: false, points: [{ id: 'p', beat: 0, value: 0.2, interpolation: 'hold' }] }];
  useStore.setState({ project: song });
  async function bytes(selected: boolean) {
    const lease = await (selected ? renderSelectedTrackToWav(song, track.id, { sampleRate })
      : renderProjectToWav(song, { sampleRate }));
    try { return new Uint8Array(await lease.blob.arrayBuffer()); }
    finally { lease.release(); }
  }
  for (const selected of [false, true]) {
    suspend('volume', false);
    const before = await bytes(selected);
    suspend('volume', true);
    const after = await bytes(selected);
    if (!before.subarray(44).some(v => v) || before.length !== after.length || before.some((v, i) => after[i] !== v)) {
      throw Error('WAV differs under live suspend, selected=' + selected);
    }
  }
  return {
    max, rangeError, energy, failed, rolledBack, rejectedStart, phase: frame % 128, count: ramps.length,
    commandError: Math.max(...ramps.map(c => Math.abs(c[0]! - (2 * (c[1]! - start) - 1))))
  };
}
Object.assign(window, { measure });
