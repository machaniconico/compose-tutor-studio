// R3-2: v14 のサンプラー発音と既存の再生・書き出し互換性の受け入れテスト (AC-70〜AC-72、AC-57 の GC 側)。
import { createHash } from 'node:crypto';
import { samplerFixture } from '../../e2e/samplerFixture';
import { parseCanonicalPcm16 } from '../../src/audio/canonicalPcm16';
import { setAudioAssetBytesResolver } from '../../src/audio/audioAssetResolver';
import { getAudioEngine } from '../../src/audio/engine';
import { setStudioTrackSampler } from '../../src/state/trackActions';
import { hasScheduleContentChanged, initAudioBridge } from '../../src/audio/playback';
import { hasPlaybackTopologyChanged } from '../../src/state/store';
import { renderSelectedTrackToWav, renderBusTrackToWav, renderFrozenTrackPcm } from '../../src/audio/wav';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  createEmptyProject,
  decodeProject,
  validateProject,
  type Project,
} from '@cts/project-model';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildScheduleEvents } from '../../src/audio/events';
import { buildWavScheduleEvents, renderProjectToWav } from '../../src/audio/wav';
import { previewOrphanAudioGc } from '../../src/platform/orphanAudioGc';
import { removeTrackEffect } from '../../src/state/editorActions';
import { useStore } from '../../src/state/store';
import { localHarness, openProject, readyAsset, storeByte } from './r3-1-orphan-audio-gc-helpers';

type Json = any;

const BASE = join(
  import.meta.dirname, '..', '..', '..', '..',
  'packages', 'project-model', 'tests', 'fixtures', 'r3-2', 'base-v14.json',
);

const sampler = (audioAssetId: string, frames: number) => ({
  audioAssetId,
  rootNote: 60,
  gain: 0.9,
  trimStartFrame: 0,
  trimEndFrame: frames,
  loop: { enabled: false, startFrame: 0, endFrame: frames },
  envelope: { attack: 0.01, decay: 0.12, sustain: 0.75, release: 0.16 },
});

/** base-v14 without the audio clip, so rendering needs no stored audio bytes. */
function plain(): Json {
  const project = JSON.parse(readFileSync(BASE, 'utf8')) as Json;
  project.tracks.find((track: Json) => track.id === 'track-audio').clips = [];
  return project;
}

function enriched(): Json {
  const project = plain();
  project.vcaGroups = [
    { id: 'vca-1', name: 'VCA', gain: 0.5, mute: true, memberTrackIds: ['track-inst-a', 'track-drum'] },
  ];
  project.sidechains = [{
    id: 'sc-1', targetTrackId: 'track-inst-a', sourceTrackId: 'track-drum', enabled: true,
    amount: 1, attackSeconds: 0.01, releaseSeconds: 0.2,
  }];
  project.trackFreezes = [{ trackId: 'track-inst-a', contentKeySha256: '0'.repeat(64) }];
  project.tracks[0].sampler = sampler('asset-1', 48000);
  const lane = (id: string, target: Json, value?: number) => ({
    id,
    bypassed: false,
    target,
    points: value === undefined ? [] : [{ id: `${id}-p`, beat: 0, value, interpolation: 'hold' }],
  });
  project.automationLanes.push(
    lane('l-send', { type: 'track-send-level', trackId: 'track-inst-a', sendId: 'send-1' }, 2),
    lane('l-fx', { type: 'track-insert-param', trackId: 'track-inst-a', effectId: 'fx-1', param: 'cutoff' }, 0),
    lane('l-mpan', { type: 'master-pan', trackId: 'track-master' }, 1),
    lane('l-tempo', { type: 'tempo', trackId: 'track-master' }),
  );
  return project;
}

function accept(value: Json): Project {
  const result = decodeProject(value);
  expect(result.ok ? [] : result.error.issues).toEqual([]);
  if (!result.ok) throw new Error('rejected');
  return result.project;
}

const METHODS = new Set([
  'connect', 'disconnect', 'start', 'stop', 'setValueAtTime', 'linearRampToValueAtTime',
  'exponentialRampToValueAtTime', 'setTargetAtTime', 'setValueCurveAtTime', 'cancelScheduledValues',
  'cancelAndHoldAtTime', 'setPeriodicWave', 'addEventListener', 'removeEventListener',
]);

/**
 * A recording OfflineAudioContext: every node creation, connection and parameter write is logged,
 * so two renders produce the same audio only if their logs are identical.
 */
function installRecordingContext(log: string[]): void {
  let nextId = 0;
  const started: AudioBuffer[] = [];
  const show = (value: unknown): string => JSON.stringify(value, (_key, item) => (
    typeof item === 'function' ? (item as Json).nodeId ?? 'fn' : item
  ));
  const node = (kind: string): Json => {
    const id = `${kind}#${nextId += 1}`;
    const store = new Map<string, unknown>();
    return new Proxy(function fakeNode() {} as Json, {
      get(_target, key) {
        if (key === 'nodeId') return id;
        if (typeof key !== 'string' || key === 'then' || key === 'toJSON') return undefined;
        if (store.has(key)) return store.get(key);
        if (METHODS.has(key)) {
          return (...args: unknown[]) => {
            if (kind === 'BufferSource' && key === 'start' && store.has('buffer')) {
              started.push(store.get('buffer') as AudioBuffer);
            }
            log.push(`${id}.${key}(${show(args)})`);
            return args[0];
          };
        }
        if (key === 'value') return 0;
        const child = node(`${id}.${key}`);
        store.set(key, child);
        return child;
      },
      set(_target, key, value) {
        log.push(`${id}.${String(key)}=${show(value)}`);
        store.set(String(key), value);
        return true;
      },
    });
  };
  vi.stubGlobal('OfflineAudioContext', function (channels: number, length: number, sampleRate: number) {
    const buffer = (count: number, frames: number, rate: number) => {
      const data = Array.from({ length: count }, () => new Float32Array(frames));
      return {
        length: frames,
        sampleRate: rate,
        numberOfChannels: count,
        duration: frames / rate,
        getChannelData: (index: number) => data[index]!,
        copyToChannel: (source: Float32Array, index: number) => data[index]!.set(source),
      };
    };
    const own: Record<string, unknown> = {
      sampleRate,
      length,
      currentTime: 0,
      destination: node('destination'),
      createBuffer: buffer,
      decodeAudioData: async (raw: ArrayBuffer) => {
        const pcm = parseCanonicalPcm16(new Uint8Array(raw));
        const decoded = buffer(pcm.channelCount, sampleRate, sampleRate);
        pcm.channels.forEach((data, c) => {
          const output = decoded.getChannelData(c);
          for (let i = 0; i < output.length; i++) output[i] = data[Math.floor(i * pcm.sampleRate / sampleRate)]!;
        });
        return decoded;
      },
      startRendering: async () => {
        const rendered = buffer(channels, length, sampleRate);
        // This graph spy passes through only started buffers. Chromium checks the actual DSP.
        for (const source of started) {
          for (let ch = 0; ch < Math.min(channels, source.numberOfChannels); ch++) {
            rendered.copyToChannel(source.getChannelData(ch).subarray(0, length), ch);
          }
        }
        return rendered;
      },
    };
    return new Proxy(own, {
      get(target, key) {
        if (typeof key !== 'string' || key === 'then') return undefined;
        if (key in target) return target[key];
        if (key.startsWith('create')) {
          return (...args: unknown[]) => {
            const created = node(key.slice('create'.length));
            log.push(`${created.nodeId}=new(${show(args)})`);
            return created;
          };
        }
        return undefined;
      },
    });
  });
}

async function renderLog(project: Project): Promise<string[]> {
  const log: string[] = [];
  installRecordingContext(log);
  const lease = await renderProjectToWav(project);
  lease.release();
  vi.unstubAllGlobals();
  return log;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('R3-2 runtime compatibility', () => {
  it('R3-2-AC-70 offline rendering ignores metadata and unused lanes at both neutral and active mixer settings', async () => {
    const legacy = enriched();
    delete legacy.tracks[0].sampler;
    const active = accept(legacy);
    const full = {
      ...active, automationLanes: active.automationLanes.map(l =>
      ['l-send', 'l-fx', 'l-mpan'].includes(l.id) ? { ...l, bypassed: true } : l)
    };
    const neutral = accept(plain());
    const baseline = await renderLog(neutral);
    expect(await renderLog({
      ...full,
      vcaGroups: full.vcaGroups.map(group => ({ ...group, gain: 1, mute: false })),
      sidechains: full.sidechains.map(route => ({ ...route, enabled: false })),
    })).toEqual(baseline);

    for (const [id, evidence] of [
      ['l-send', /Gain#\d+\.gain#\d+\.setValueAtTime\(\[2,0/],
      ['l-fx', /detune#\d+\.setValueAtTime\(\[0,0/],
      ['l-mpan', /pan#\d+\.setValueAtTime\(\[1,0/],
    ] as const) {
      const log = await renderLog({ ...neutral, automationLanes: [...neutral.automationLanes, active.automationLanes.find(l => l.id === id)!] });
      expect(log.join(' ')).toMatch(evidence);
      expect(log).not.toEqual(baseline);
    }
    // Inactive lanes preserve every connection and command.
    const grouped = { ...neutral, vcaGroups: full.vcaGroups };
    const groupLog = await renderLog(grouped);
    expect(groupLog).not.toEqual(baseline);
    const before = await renderLog({ ...grouped, sidechains: full.sidechains });
    expect(before).not.toEqual(groupLog);
    const after = await renderLog(full);
    expect(before.length).toBeGreaterThan(0);
    expect(after).toEqual(before);
  });

  it('R3-2-AC-70 renders verified sampler-only PCM and scopes bad references', async () => {
    const bytes = Uint8Array.from(samplerFixture());
    const raw = plain();
    raw.tracks[0].sampler = sampler('asset-1', 48000);
    Object.assign(raw.audioAssets[0], { channelCount: 2, byteLength: bytes.length,
      checksumSha256: createHash('sha256').update(bytes).digest('hex') });
    const project = accept(raw);
    project.tracks[1]!.sampler = sampler('absent', 48000);
    const resolve = vi.fn(async () => bytes);
    const options = { audioAssetResolver: { resolve } };
    const log: string[] = [];
    installRecordingContext(log);
    await expect(renderProjectToWav(project, options)).rejects.toMatchObject({ code: 'asset-missing' });
    expect(resolve).not.toHaveBeenCalled();
    const lease = await renderSelectedTrackToWav(project, 'track-inst-a', options);
    try {
      expect(log.join(' ')).toMatch(/BufferSource#\d+\.start/);
      const wav = new Uint8Array(await lease.blob.arrayBuffer());
      expect(wav.slice(44).some(x => x !== 0)).toBe(true);
    } finally { lease.release(); }
    (await renderBusTrackToWav(project, 'track-bus', options)).release();
    (await renderFrozenTrackPcm(project, 'track-drum')).release();
    expect(resolve).toHaveBeenCalledTimes(2);
    const bad = { audioAssetResolver: { resolve: async () => new Uint8Array(bytes.length) } };
    await expect(renderSelectedTrackToWav(project, 'track-inst-a', bad)).rejects.toMatchObject({ code: 'asset-changed' });
    await expect(renderSelectedTrackToWav(project, 'track-inst-a', { audioAssetResolver: null }))
      .rejects.toMatchObject({ code: 'resolver-unavailable' });
  });

  it('R3-2-AC-71 playback schedules are built without errors and match the v13 lanes', () => {
    const before = accept(plain());
    const after = accept(enriched());
    const sampled = { ...before, tracks: before.tracks.map((track, index) =>
      index ? track : { ...track, sampler: after.tracks[0]!.sampler }) };
    expect(hasPlaybackTopologyChanged(before, sampled)).toBe(true);
    expect(hasPlaybackTopologyChanged(sampled, structuredClone(sampled))).toBe(false);
    expect(hasScheduleContentChanged(before, sampled)).toBe(false);
    expect(buildScheduleEvents(before).length).toBeGreaterThan(0);
    expect(buildScheduleEvents(after)).toEqual(buildScheduleEvents(before));
    expect(buildWavScheduleEvents(after)).toEqual(buildWavScheduleEvents(before));
  });

  it('R3-2-AC-71 switches live voices and cancels an obsolete sampler startup', async () => {
    const initial = useStore.getState();
    const bytes = Uint8Array.from(samplerFixture());
    const raw = plain();
    Object.assign(raw.audioAssets[0], { channelCount: 2, byteLength: bytes.length,
      checksumSha256: createHash('sha256').update(bytes).digest('hex') });
    const project = accept(raw);
    const log: string[] = [];
    installRecordingContext(log);
    const context = new OfflineAudioContext(2, 48000, 48000) as unknown as AudioContext;
    Object.assign(context, { state: 'running' });
    const engine = getAudioEngine();
    vi.spyOn(engine, 'ensureContext').mockResolvedValue({ context, master: context.createGain(), contextGeneration: 1 });
    vi.spyOn(engine, 'audioContext', 'get').mockReturnValue(context);
    vi.spyOn(engine, 'contextGeneration', 'get').mockReturnValue(1);
    useStore.setState({ project: { ...project, id: initial.project.id } });
    let finish!: () => void;
    const resolve = vi.fn(async () => bytes).mockImplementationOnce(() =>
      new Promise(done => { finish = () => done(bytes); }));
    const restore = setAudioAssetBytesResolver({ resolve });
    const dispose = initAudioBridge();
    const state = useStore.getState;
    const starts = () => log.filter(entry => /BufferSource#\d+\.start/.test(entry));
    try {
      state().play();
      await vi.waitFor(() => expect(state().transport.phase).toBe('playing'));
      expect(log.join(' ')).toMatch(/Oscillator#\d+\.start/);
      const config = sampler('asset-1', 48000);
      expect(setStudioTrackSampler('track-inst-a', config)).toMatchObject({ ok: true, playbackStopped: true });
      log.length = 0;
      state().play();
      await vi.waitFor(() => expect(resolve).toHaveBeenCalledOnce());
      const position = state().transport.positionBeat;
      expect(setStudioTrackSampler('track-inst-a', { ...config, rootNote: 72 }).ok).toBe(true);
      expect(state().transport).toMatchObject({ phase: 'stopped', positionBeat: position });
      finish();
      await new Promise(done => setTimeout(done, 20));
      expect(starts()).toHaveLength(0);
      state().play();
      await vi.waitFor(() => expect(state().transport.phase).toBe('playing'));
      expect(starts().length).toBeGreaterThan(0);
      expect(log.join(' ')).toMatch(/playbackRate#\d+\.setValueAtTime\(\[0.5,/);
      state().undo();
      expect(state().transport.phase).toBe('stopped');
    } finally {
      state().stop();
      dispose();
      restore();
      vi.restoreAllMocks();
      useStore.setState({ ...initial, saveState: state().saveState });
    }
  });

  it('R3-2-AC-72 removing a track effect removes its automation lane', () => {
    useStore.setState({ project: { ...accept(enriched()), id: useStore.getState().project.id } });
    removeTrackEffect('track-inst-a', 'fx-1');
    const project = useStore.getState().project;
    const ids = project.automationLanes.map((lane) => lane.id);
    expect(ids).not.toContain('l-fx');
    expect(ids).toEqual(expect.arrayContaining(['lane-volume', 'lane-pan', 'l-send', 'l-mpan', 'l-tempo']));
    expect(project.tracks[0]!.effects).toEqual([]);
    expect(validateProject(project).errors).toEqual([]);
  });

  it('R3-2-AC-57 orphan audio GC preview never offers a sampler-only asset', async () => {
    const { audio, store, deps } = await localHarness();
    const samplerOnly = await storeByte(audio, 2);
    const orphan = await storeByte(audio, 3);
    const project = createEmptyProject({ clock: () => new Date('2026-01-01T00:00:00.000Z') }) as Json;
    project.audioAssets = [readyAsset(samplerOnly)];
    const instrument = project.tracks.find((track: Json) => track.type === 'instrument');
    instrument.sampler = sampler(project.audioAssets[0].id, 1);
    await openProject(store, project);
    const preview = await previewOrphanAudioGc(deps());
    expect(preview.status).toBe('ready');
    if (preview.status !== 'ready') return;
    expect(preview.candidates.map((ref) => ref.checksumSha256)).toEqual([orphan.checksumSha256]);
  });
});
