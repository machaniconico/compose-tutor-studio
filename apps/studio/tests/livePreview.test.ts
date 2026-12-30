import { describe, expect, it, vi } from 'vitest';
import { useStore } from '../src/state/store';
import { listSynthPresets } from '../src/audio/synth';
import {
  canPreview,
  LivePreview,
  MAX_HELD_SECONDS,
  MAX_PREVIEW_SECONDS,
  MAX_PREVIEW_VOICES,
  type PreviewTarget,
} from '../src/audio/livePreview';

function param() {
  return { value: 0, setTargetAtTime: vi.fn(), setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn(), cancelScheduledValues: vi.fn() };
}
function node() {
  return { connect: vi.fn(), disconnect: vi.fn() };
}

function makeContext() {
  const oscillators: Array<ReturnType<typeof node> & { start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; onended: null | (() => void) }> = [];
  const ctx = {
    currentTime: 10,
    createOscillator: vi.fn(() => {
      const o = { ...node(), type: 'sine', frequency: param(), detune: param(), start: vi.fn(), stop: vi.fn(), onended: null };
      oscillators.push(o);
      return o;
    }),
    createGain: vi.fn(() => ({ ...node(), gain: param() })),
    createBiquadFilter: vi.fn(() => ({ ...node(), type: 'lowpass', frequency: param(), Q: param() })),
  };
  return { ctx, oscillators };
}

function setup() {
  const { ctx, oscillators } = makeContext();
  const target = { context: ctx, master: node() } as unknown as PreviewTarget;
  const getTarget = vi.fn(async () => target);
  const preview = new LivePreview(getTarget);
  return { preview, ctx, oscillators, getTarget };
}

/** Earliest scheduled stop of an oscillator. */
const stopAt = (o: { stop: ReturnType<typeof vi.fn> }) =>
  Math.min(...o.stop.mock.calls.map((c) => c[0] as number));

describe('LivePreview', () => {
  it('bounds every voice: duration is clamped to the hard maximum', async () => {
    const { preview, ctx, oscillators } = setup();
    await preview.play(undefined, [60], 60, false);
    expect(oscillators.length).toBeGreaterThan(0);
    for (const o of oscillators) {
      expect(stopAt(o)).toBeLessThan(ctx.currentTime + MAX_PREVIEW_SECONDS + 1);
      expect(stopAt(o)).toBeGreaterThan(ctx.currentTime);
    }
  });

  it('caps concurrent voices by stealing the oldest', async () => {
    const { preview, oscillators } = setup();
    const perVoice = (await (async () => {
      await preview.play(undefined, [40], 1, false);
      return oscillators.length;
    })());
    for (let i = 1; i <= MAX_PREVIEW_VOICES + 4; i += 1) {
      await preview.play(undefined, [40 + i], 1, false);
    }
    // The oldest voices were soft-stopped (stop rescheduled) once the cap was exceeded.
    const stolen = oscillators.filter((o) => o.stop.mock.calls.length > 1);
    expect(stolen.length).toBeGreaterThanOrEqual(4 * perVoice);
  });

  it('a new chord preview cancels the previous chord', async () => {
    const { preview, oscillators } = setup();
    await preview.play(undefined, [60, 64, 67], 1.2, true);
    const first = oscillators.length;
    await preview.play(undefined, [62, 65, 69], 1.2, true);
    const firstVoices = oscillators.slice(0, first);
    expect(firstVoices.every((o) => o.stop.mock.calls.length > 1)).toBe(true);
    expect(oscillators.length).toBe(first * 2);
  });

  it('cancel releases everything and drops a start still waiting for audio', async () => {
    const { ctx, oscillators } = makeContext();
    let resolve!: (t: PreviewTarget) => void;
    const pending = new Promise<PreviewTarget>((r) => { resolve = r; });
    const preview = new LivePreview(() => pending);
    const started = preview.play(undefined, [60], 1, false);
    preview.cancel();
    resolve({ context: ctx, master: node() } as unknown as PreviewTarget);
    await started;
    expect(oscillators).toHaveLength(0);

    const live = setup();
    await live.preview.play(undefined, [60, 64], 1, false);
    live.preview.cancel();
    expect(live.oscillators.every((o) => o.stop.mock.calls.length > 1)).toBe(true);
  });

  it('ignores unplayable pitches and non-finite durations', async () => {
    const { preview, getTarget } = setup();
    await preview.play(undefined, [NaN, -1, 128, 60.5], 1, false);
    await preview.play(undefined, [60], Infinity, false);
    expect(getTarget).not.toHaveBeenCalled();
  });

  it('dispose disconnects the bus and later plays rebuild it', async () => {
    const { preview, ctx } = setup();
    await preview.play(undefined, [60], 1, false);
    preview.dispose();
    const before = ctx.createGain.mock.calls.length;
    await preview.play(undefined, [60], 1, false);
    expect(ctx.createGain.mock.calls.length).toBeGreaterThan(before);
  });
});

describe('2 s hard maximum covers the release tail', () => {
  it('every preset, with maximum release and attack macros, is silent and stopped by 2 s', async () => {
    for (const { name } of listSynthPresets()) {
      for (const params of [
        { macroRelease: 1, macroAttack: 1 },
        { macroRelease: 1, macroAttack: 0 },
        {},
      ]) {
        const { preview, ctx, oscillators } = setup();
        await preview.play({ preset: name, params } as never, [60], 60, false);
        expect(oscillators.length).toBeGreaterThan(0);
        for (const o of oscillators) {
          expect(stopAt(o) - ctx.currentTime, `${name} ${JSON.stringify(params)}`)
            .toBeLessThanOrEqual(MAX_PREVIEW_SECONDS + 1e-9);
        }
      }
    }
  });
});

describe('a pending preview re-checks the guard after audio init', () => {
  it('does not start voices when recording began while the context was resuming', async () => {
    const { ctx, oscillators } = makeContext();
    let resolve!: (t: PreviewTarget) => void;
    const pending = new Promise<PreviewTarget>((r) => { resolve = r; });
    const preview = new LivePreview(() => pending, canPreview);
    const started = preview.play(undefined, [60], 1, false);
    useStore.setState({ audioRecordingOperationId: 7 });
    resolve({ context: ctx, master: node() } as unknown as PreviewTarget);
    await started;
    useStore.setState({ audioRecordingOperationId: null });
    expect(oscillators).toHaveLength(0);
  });
});

describe('preview guard', () => {
  it('is allowed while playing, refused while a recording owns the audio path', () => {
    expect(canPreview()).toBe(true);
    useStore.setState((s) => ({ transport: { ...s.transport, phase: 'playing' } }));
    expect(canPreview()).toBe(true);
    useStore.setState({ audioRecordingOperationId: 1 });
    expect(canPreview()).toBe(false);
    useStore.setState({ audioRecordingOperationId: null });
    useStore.setState((s) => ({ transport: { ...s.transport, phase: 'stopped' } }));
  });
});

describe('8 s hard maximum of a held note covers the release tail', () => {
  it('every preset, with maximum release and attack macros, is silent and stopped by 8 s', async () => {
    for (const { name } of listSynthPresets()) {
      for (const params of [{ macroRelease: 1, macroAttack: 1 }, { macroRelease: 1, macroAttack: 0 }, {}]) {
        const { preview, ctx, oscillators } = setup();
        await preview.hold('KeyA', { preset: name, params } as never, 60);
        expect(oscillators.length).toBeGreaterThan(0);
        for (const o of oscillators) {
          expect(stopAt(o) - ctx.currentTime, `${name} ${JSON.stringify(params)}`).toBeLessThanOrEqual(MAX_HELD_SECONDS + 1e-9);
        }
      }
    }
  });
});

it.each([44100, 48000])('6E-3 schedules source frames, pitch and polyphony at %i Hz', async sampleRate => {
  const { SamplerVoiceManager, samplerPatch, samplerLifetime } = await import('../src/audio/sampler');
  const { ctx } = makeContext();
  const context = {
    ...ctx, currentTime: 0, sampleRate,
    createBufferSource: () => ({ ...node(), start: vi.fn(), stop: vi.fn(), playbackRate: param(), detune: param() }),
    createBiquadFilter: () => ({ ...node(), frequency: param(), detune: param() }),
  } as unknown as AudioContext;
  const buffer = { duration: 1, sampleRate } as AudioBuffer;
  const patch = samplerPatch({
    audioAssetId: 'a', rootNote: 60, gain: 1, trimStartFrame: 12000, trimEndFrame: 48000,
    loop: { enabled: true, startFrame: 24000, endFrame: 36000 },
    envelope: { attack: 0, decay: 0, sustain: 1, release: 0.1 },
  }, 48000);
  const slowest = 2 ** ((-1200 - 35) / 1200);
  expect(samplerLifetime({ ...patch, loop: false }, 60, 5, 0.75, {
    pitchBendCurve: [{ cents: -1200 }], modulation: 1,
  })).toBeCloseTo(0.75 / slowest + 0.02);
  const manager = new SamplerVoiceManager(context, context.destination, buffer, patch);
  const edited = new SamplerVoiceManager(context, context.destination, buffer, patch);
  const later = Array.from({ length: 16 }, () => edited.noteOn(60, 2, 0.5, 100)!);
  const early = edited.noteOn(60, 1, 0.5, 100)!;
  for (const voice of later) expect(voice.source.stop).toHaveBeenCalledOnce();
  const overlappingEarly = edited.noteOn(60, 1, 2, 100)!;
  expect(overlappingEarly.source.start).toHaveBeenCalledWith(1, 0.25);
  expect(overlappingEarly.stopAt).toBe(2);
  expect(overlappingEarly.source.stop).toHaveBeenLastCalledWith(2);
  for (const voice of later) expect(voice.source.stop).toHaveBeenCalledOnce();
  edited.noteOn(60, 4, 0.5, 100);
  edited.noteOn(60, 2, 0.5, 100);
  expect(later[0]!.source.stop).toHaveBeenLastCalledWith(2);
  expect(early.source.stop).toHaveBeenCalledOnce();
  edited.dispose();
  const spaced = Array.from({ length: 20 }, (_, i) => manager.noteOn(60, i, 0.5, 120)!);
  for (const [i, voice] of spaced.entries()) {
    expect(voice.source.start).toHaveBeenCalledWith(i, 0.25);
    expect(voice.source).toMatchObject({ loopStart: 0.5, loopEnd: 0.75 });
    expect(voice.source.stop).toHaveBeenCalledOnce();
    expect(voice.source.disconnect).not.toHaveBeenCalled();
  }
  const chord = Array.from({ length: 17 }, () => manager.noteOn(60, 21, 0.5, 100)!);
  expect(chord[0]!.source.stop).toHaveBeenLastCalledWith(21);
  for (const voice of chord.slice(1)) expect(voice.source.stop).toHaveBeenCalledOnce();
  const cut = vi.fn();
  const expressed = manager.noteOn(100, 25, 0.5, 120, { midiExpression: {
    expression: 0, pitchBendCents: 100, pitchBendCurve: [{ offsetSeconds: 0.1, cents: -100 }], modulation: 1,
  } }, cut)!;
  expect(expressed.source.playbackRate.setValueAtTime).toHaveBeenCalledWith(4, 25);
  expect(expressed.source.detune.setValueAtTime).toHaveBeenCalledWith(100, 25);
  expect(expressed.source.detune.linearRampToValueAtTime).toHaveBeenCalledWith(-100, 25.1);
  expect(expressed.gain.gain.setValueAtTime).toHaveBeenCalledWith(0, 25.5);
  expect(cut).toHaveBeenCalledWith(expressed.filter!.detune, expressed.stopAt);
  expressed.release(25.1);
  expect(expressed.gain.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0, expressed.stopAt);
  expect(expressed.stopAt).toBeCloseTo(25.13);
  expect(expressed.lfo!.frequency.setValueAtTime).toHaveBeenCalledWith(5.5, 25);
  expect(expressed.depth!.gain.setValueAtTime).toHaveBeenCalledWith(35, 25);
  expect(expressed.filter!.detune).not.toBe(expressed.source.detune);
  const future = manager.noteOn(60, 26, 1, 100)!;
  future.release(25.2);
  expect(future.source.disconnect).toHaveBeenCalledOnce();
  const one = new SamplerVoiceManager(context, context.destination, buffer,
    { ...patch, loop: false, trimEndSeconds: 0.25 + 1 / 48000 });
  expect(one.noteOn(60, 0, 1, 100)?.stopAt).toBeCloseTo(0.02 + 1 / 48000, 9);
  const last = new SamplerVoiceManager(context, context.destination,
    { duration: 1 - 1 / sampleRate, sampleRate } as AudioBuffer,
    { ...patch, trimStartSeconds: 47999 / 48000, loopStartSeconds: 47999 / 48000, loopEndSeconds: 1 });
  const finalFrame = last.noteOn(60, 0, 1, 100)!;
  expect(finalFrame.source.loopStart).toBeLessThan(finalFrame.source.loopEnd);
  expect(finalFrame.source.loopEnd).toBeCloseTo(1 - 1 / sampleRate, 9);
  last.dispose();
  manager.dispose();
  one.dispose();
});

it.each(['keyup', 'cancel'])('6E-6 drops a pending sampler on %s', async cause => {
  const { createEmptyProject, createTrackSampler } = await import('@cts/project-model');
  const { setAudioAssetBytesResolver, sha256Hex } = await import('../src/audio/audioAssetResolver');
  const { getReservedHeavyAudioResourceBytes } = await import('../src/audio/audioResourceReservation');
  const before = getReservedHeavyAudioResourceBytes();
  const project = createEmptyProject();
  const bytes = Uint8Array.of(1);
  const asset = { id: 'a', availability: 'ready' as const, originalName: 'a.wav', mediaType: 'audio/wav' as const,
    sampleRate: 48000, frameCount: 1, channelCount: 1, byteLength: 1, checksumSha256: await sha256Hex(bytes) };
  project.audioAssets = [asset];
  const { preview, ctx } = setup();
  const createBufferSource = vi.fn();
  Object.assign(ctx, { sampleRate: 48000, createBufferSource });
  let finish!: (data: Uint8Array) => void;
  const resolve = vi.fn(() => new Promise<Uint8Array>(done => { finish = done; }));
  const restore = setAudioAssetBytesResolver({ resolve });
  try {
    const pending = preview.sample(project, createTrackSampler(asset), [60], 8, 'key');
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledOnce());
    if (cause === 'keyup') preview.release('key');
    else preview.cancel();
    await pending;
    expect(getReservedHeavyAudioResourceBytes()).toBe(before);
    finish(bytes);
    expect(createBufferSource).not.toHaveBeenCalled();
  } finally { restore(); preview.dispose(); }
});

it('shares a large pending sample across keys and releases the last lease after the fade', async () => {
  const { createEmptyProject, createTrackSampler } = await import('@cts/project-model');
  const { getAudioAssetPlaybackCache } = await import('../src/audio/audioAssetResolver');
  const { getReservedHeavyAudioResourceBytes } = await import('../src/audio/audioResourceReservation');
  const before = getReservedHeavyAudioResourceBytes();
  const project = createEmptyProject();
  const asset = { id: 'large', availability: 'ready' as const, originalName: 'large.wav', mediaType: 'audio/wav' as const,
    sampleRate: 48000, frameCount: 180 * 48000, channelCount: 2, byteLength: 180 * 48000 * 4 + 44,
    checksumSha256: 'a'.repeat(64) };
  project.audioAssets = [asset];
  const patch = createTrackSampler(asset);
  patch.loop.enabled = true;
  const { preview, ctx } = setup();
  const source = vi.fn(() => ({ ...node(), start: vi.fn(), stop: vi.fn(), detune: param(), playbackRate: param() }));
  Object.assign(ctx, { sampleRate: 48000, createBufferSource: source });
  const cache = getAudioAssetPlaybackCache();
  const preflight = vi.spyOn(cache, 'preflight').mockResolvedValue({
    assets: [{ asset, bytes: new Uint8Array() }], estimatedDecodedBytes: 0,
  });
  const lease = { buffersByAssetId: new Map([[asset.id, { duration: 180 } as AudioBuffer]]), release: vi.fn() };
  let finish!: () => void;
  const decode = vi.spyOn(cache, 'acquireDecoded').mockReturnValue(new Promise(done => { finish = () => done(lease); }));
  vi.useFakeTimers();
  try {
    const hold = (key: string, pitch = 60) => preview.sample(project, patch, [pitch], 8, key, 90,
      { initial: {}, ended: vi.fn() });
    const pending = Promise.all([hold('a'), hold('b', 62), hold('c', 64), hold('cancel')]);
    await vi.advanceTimersByTimeAsync(0);
    expect(preflight).toHaveBeenCalledOnce();
    expect(decode).toHaveBeenCalledOnce();
    expect(getReservedHeavyAudioResourceBytes()).toBeGreaterThan(before);
    preview.update('a', { pitchBendCents: 4800 });
    preview.release('cancel');
    finish();
    await pending;
    expect(source).toHaveBeenCalledTimes(3);
    expect(source.mock.results[0]!.value.detune.setValueAtTime).toHaveBeenCalledWith(4800, 10);
    preview.update('a', { pitchBendCents: -4800, pressure: 0, timbre: 0 });
    expect(source.mock.results[0]!.value.detune.setTargetAtTime).toHaveBeenCalledWith(-4800, 10, 0.005);
    expect(source.mock.results[1]!.value.detune.setTargetAtTime).not.toHaveBeenCalled();
    expect(getReservedHeavyAudioResourceBytes()).toBe(before);
    preview.release('b');
    preview.release('c');
    for (let i = 0; i < 16; i++) {
      await hold('tap');
      preview.release('tap');
    }
    const held = source.mock.results[0]!.value;
    await vi.advanceTimersByTimeAsync(50);
    expect(held.disconnect).not.toHaveBeenCalled();
    for (const tap of source.mock.results.slice(1)) expect(tap.value.disconnect).toHaveBeenCalledOnce();
    preview.release('a');
    await vi.advanceTimersByTimeAsync(20);
    expect(lease.release).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30);
    expect(lease.release).toHaveBeenCalledOnce();
    expect(held.disconnect).toHaveBeenCalledOnce();
  } finally {
    finish();
    preview.dispose();
    vi.useRealTimers();
    preflight.mockRestore();
    decode.mockRestore();
  }
});

it('M2 latest bend wins during synth startup and only one voice responds until release', async () => {
  const { preview, ctx } = setup();
  Object.assign(ctx, { sampleRate: 48000 });
  const ended = vi.fn();
  const pending = preview.hold('first', undefined, 60, 100, { initial: {}, ended });
  preview.update('first', { pitchBendCents: -4800 });
  preview.update('first', { pitchBendCents: 4800 });
  await pending;
  await preview.hold('second', undefined, 60, 100, { initial: {}, ended });
  const first = ctx.createOscillator.mock.results[0]!.value;
  const last = ctx.createOscillator.mock.results.at(-1)!.value;
  expect(first.detune.setValueAtTime).toHaveBeenCalledWith(4800,10);
  const count = ctx.createGain.mock.calls.length;
  preview.update('first', { pitchBendCents: 0, pressure: 0, timbre: 0 });
  expect(first.detune.setTargetAtTime).toHaveBeenCalledWith(0,10,.005);
  expect(last.detune.setTargetAtTime).not.toHaveBeenCalled();
  expect(ctx.createGain.mock.calls.length).toBe(count);
  expect(ctx.createGain.mock.results.some(r => r.value.gain.setTargetAtTime.mock.calls[0]?.[0] === .5)).toBe(true);
  expect(ctx.createBiquadFilter.mock.results[0]!.value.frequency.setTargetAtTime).toHaveBeenCalledOnce();
  preview.release('first');
  preview.update('first', { pitchBendCents: 200 });
  expect(first.detune.setTargetAtTime).toHaveBeenCalledOnce();
  expect(ended).toHaveBeenCalledOnce();
  preview.dispose();
});

it('M2 natural synth completion frees the same key without a late note-off', async () => {
  const { preview, oscillators } = setup();
  const ended = vi.fn();
  await preview.hold('same', undefined, 60, 90, { initial: {}, ended });
  const count = oscillators.length;
  for (const osc of oscillators) osc.onended?.();
  expect(ended).toHaveBeenCalledOnce();
  await preview.hold('same', undefined, 60, 90, { initial: {}, ended });
  expect(oscillators).toHaveLength(2 * count);
  preview.cancel();
  expect(ended).toHaveBeenCalledTimes(2);
  preview.dispose();
});
