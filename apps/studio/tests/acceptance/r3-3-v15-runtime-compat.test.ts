import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import {
  decodeProject, removeAudioSend, resizeClip, setProjectLengthBars, type Project,
} from '@cts/project-model';
import { exportProjectToMidi } from '@cts/midi-io';
import {
  AUDIO, DRUM, INST, baseV15, expectedV15, fixture, insert, meaningfulV15, point, region,
  route, sampler, sendTarget, snapshotAudio, track, type Wire,
} from '../../../../packages/project-model/tests/acceptance/r3-3-fixtures';
import { samplerFixture } from '../../e2e/samplerFixture';
import { parseCanonicalPcm16 } from '../../src/audio/canonicalPcm16';
import { setAudioAssetBytesResolver } from '../../src/audio/audioAssetResolver';
import { getAudioEngine } from '../../src/audio/engine';
import { computeTrackFreezeKey } from '../../src/audio/trackFreeze';
import { buildScheduleEvents } from '../../src/audio/events';
import {
  acquireRuntimeProjectAudioBuffers, hasScheduleContentChanged, initAudioBridge,
} from '../../src/audio/playback';
import {
  buildWavScheduleEvents, renderProjectToWav, renderSelectedTrackToWav,
} from '../../src/audio/wav';
import { executeOrphanAudioGc, previewOrphanAudioGc } from '../../src/platform/orphanAudioGc';
import { applyTrackChannelPreset, removeTrackEffect } from '../../src/state/editorActions';
import { hasPlaybackTopologyChanged, useStore } from '../../src/state/store';
import { localHarness, openProject, readyAsset, storeByte } from './r3-1-orphan-audio-gc-helpers';

const asProject = (p: unknown) => p as Project;

function accept(value: Wire): Project {
  const result = decodeProject(value);
  expect(result).toMatchObject({ ok: true, project: { schemaVersion: 15 } });
  if (!result.ok) throw new Error('valid v15 fixture failed to decode');
  return result.project;
}

function pcmFixture(resolved = false): { legacy: Wire; pcm: Uint8Array } {
  const pcm = Uint8Array.from(samplerFixture());
  const legacy = fixture('r3-2/base-v14.json');
  legacy.swing = resolved ? 0.4 : 0;
  legacy.hiHatChoke = resolved;
  track(legacy, INST).sampler = sampler('asset-1');
  track(legacy, DRUM).clips[0].drumEvents[0].stepIndex = 1;
  Object.assign(legacy.audioAssets[0], {
    channelCount: 2, byteLength: pcm.length,
    checksumSha256: createHash('sha256').update(pcm).digest('hex'),
  });
  return { legacy, pcm };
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
    typeof item === 'function' ? (item as Wire).nodeId ?? 'fn' : item
  ));
  const node = (kind: string): Wire => {
    const id = `${kind}#${nextId += 1}`;
    const store = new Map<string, unknown>();
    return new Proxy(function fakeNode() {} as Wire, {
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
      log.push(`createBuffer:${count}:${frames}:${rate}`);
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
        log.push(`decodeAudioData:${createHash('sha256').update(new Uint8Array(raw)).digest('hex')}`);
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

async function wavBytes(leasePromise: ReturnType<typeof renderProjectToWav>) {
  const lease = await leasePromise;
  try {
    return Buffer.from(await lease.blob.arrayBuffer());
  } finally {
    lease.release();
  }
}

function liveContext(log: string[]): AudioContext {
  installRecordingContext(log);
  const context = new OfflineAudioContext(2, 48000, 48000) as unknown as AudioContext;
  Object.assign(context, { state: 'running' });
  const engine = getAudioEngine();
  vi.spyOn(engine, 'ensureContext').mockResolvedValue({ context, master: context.createGain(), contextGeneration: 1 });
  vi.spyOn(engine, 'audioContext', 'get').mockReturnValue(context);
  vi.spyOn(engine, 'contextGeneration', 'get').mockReturnValue(1);
  return context;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('v15_metadata_preserves_v14_schedule_wav_and_midi', async () => {
  for (const resolved of [false, true]) {
    const { legacy, pcm } = pcmFixture(resolved);
    const before = accept(legacy);
    expect(before).toEqual(expectedV15(legacy));
    const after = accept(meaningfulV15(structuredClone(legacy)));
    expect(buildScheduleEvents(before).length).toBeGreaterThanOrEqual(2);
    expect(buildScheduleEvents(after)).toEqual(buildScheduleEvents(before));
    expect(buildWavScheduleEvents(after)).toEqual(buildWavScheduleEvents(before));
    expect(exportProjectToMidi(after)).toEqual(exportProjectToMidi(before));
    const key = computeTrackFreezeKey(before, INST);
    expect(key).toEqual(expect.any(String));
    expect(computeTrackFreezeKey(after, INST)).toBe(key);
    const options = { audioAssetResolver: { resolve: async () => pcm } };
    for (const render of [
      (p: Project) => renderProjectToWav(p, options),
      (p: Project) => renderSelectedTrackToWav(p, INST, options),
    ]) {
      const beforeLog: string[] = [];
      const afterLog: string[] = [];
      installRecordingContext(beforeLog);
      const beforeWav = await wavBytes(render(before));
      installRecordingContext(afterLog);
      const afterWav = await wavBytes(render(after));
      expect(afterWav.equals(beforeWav)).toBe(true);
      expect(beforeWav.subarray(44).some(value => value !== 0)).toBe(true);
      const params = (log: string[]) => log.filter(entry => /\.(setValueAtTime|linearRampToValueAtTime)\(/.test(entry));
      expect(params(beforeLog).length).toBeGreaterThan(0);
      expect(params(afterLog)).toEqual(params(beforeLog));
    }
  }
});

it('snapshot_only_assets_do_not_enter_playback_preflight', async () => {
  const { legacy, pcm } = pcmFixture();
  const raw = meaningfulV15(legacy);
  const project = accept(raw);
  const resolve = vi.fn(async (reference: { id?: string; audioAssetId?: string; checksumSha256: string }) => {
    if ((reference.id ?? reference.audioAssetId) === 'snapshot-asset') throw new Error('snapshot-only asset was requested');
    return pcm;
  });
  const log: string[] = [];
  const context = liveContext(log);
  const restore = setAudioAssetBytesResolver({ resolve });
  try {
    const lease = await acquireRuntimeProjectAudioBuffers(project, context, () => true);
    lease.release();
    expect(resolve).toHaveBeenCalled();
    for (const render of [
      () => renderProjectToWav(project, { audioAssetResolver: { resolve } }),
      () => renderSelectedTrackToWav(project, INST, { audioAssetResolver: { resolve } }),
    ]) {
      resolve.mockClear();
      log.length = 0;
      await wavBytes(render());
      expect(resolve).toHaveBeenCalled();
      expect(log.filter(entry => entry.startsWith('decodeAudioData:')).length).toBeGreaterThan(0);
      expect(resolve.mock.calls.map(([reference]) => reference.id ?? reference.audioAssetId))
        .not.toContain('snapshot-asset');
    }
    const audible = structuredClone(raw);
    track(audible, AUDIO).clips[0].audioAssetId = 'snapshot-asset';
    await expect(renderProjectToWav(accept(audible), { audioAssetResolver: { resolve } })).rejects.toBeDefined();
    expect(resolve.mock.calls.map(([reference]) => reference.id ?? reference.audioAssetId)).toContain('snapshot-asset');
  } finally {
    restore();
  }
});

it('v15_only_edits_do_not_restart_transport_or_invalidate_freeze', async () => {
  const { legacy, pcm } = pcmFixture();
  legacy.trackFreezes = [{ trackId: DRUM, contentKeySha256: '0'.repeat(64) }];
  const raw = meaningfulV15(legacy);
  const initial = useStore.getState();
  const project = accept({ ...raw, id: initial.project.id });
  const log: string[] = [];
  liveContext(log);
  const restore = setAudioAssetBytesResolver({ resolve: async () => pcm });
  const dispose = initAudioBridge();
  useStore.setState({ project });
  try {
    useStore.getState().play();
    await vi.waitFor(() => expect(useStore.getState().transport.phase).toBe('playing'));
    const request = useStore.getState().transport.playbackRequestId;
    for (const edit of [
      (q: Wire) => { q.trackVersions[0].activeVersionId = 'a-empty'; },
      (q: Wire) => { track(q, INST).clips[0].automationLanes[0].points[0].value = 0.75; },
      (q: Wire) => { q.modulationRoutes[0].source.enabled = false; },
      (q: Wire) => { q.audioAssets.find((asset: Wire) => asset.id === 'snapshot-asset').originalName = 'saved-only.wav'; },
    ]) {
      const current = useStore.getState().project;
      const candidate = structuredClone(current);
      edit(candidate);
      const next = accept(candidate);
      expect(hasPlaybackTopologyChanged(current, next)).toBe(false);
      expect(hasScheduleContentChanged(current, next)).toBe(false);
      expect(useStore.getState().applyProjectChange(() => next)).toBe(true);
      expect(useStore.getState().transport).toMatchObject({ phase: 'playing', playbackRequestId: request });
      expect(useStore.getState().project.trackFreezes).toEqual(project.trackFreezes);
      expect(computeTrackFreezeKey(next, DRUM)).toBe(computeTrackFreezeKey(current, DRUM));
    }
    const active = useStore.getState().project;
    const editedNote = structuredClone(active);
    track(editedNote, INST).clips[0].notes[0].pitch = 65;
    expect(hasScheduleContentChanged(active, accept(editedNote))).toBe(true);
    expect(useStore.getState().applyProjectChange(() => editedNote)).toBe(true);
  } finally {
    useStore.getState().stop();
    dispose();
    restore();
    useStore.setState(initial);
  }
});

it('studio_deletions_commit_one_consistent_revision', () => {
  const raw = meaningfulV15();
  const fx = insert(INST, 'fx-1', 'cutoff');
  const owned = [track(raw, INST).clips[0], raw.trackVersions[0].versions[0].clips[0]];
  for (const clip of owned) {
    clip.automationLanes = [region(`${clip.id}-send`, sendTarget), region(`${clip.id}-fx`, fx)];
  }
  raw.automationLanes.push(region('project-fx', fx), region('project-send', sendTarget));
  const initial = useStore.getState();
  const current = () => useStore.getState();
  const project = accept({ ...raw, id: initial.project.id });
  const commit = (operation: (p: Project) => { ok: boolean; project?: Project }) => current().applyProjectChange(p => {
    const result = operation(p);
    return result.ok && result.project ? result.project : p;
  });
  try {
    for (const [target, operation] of [
      [sendTarget, () => commit(p => removeAudioSend(p, 'send-1'))],
      [fx, () => removeTrackEffect(INST, 'fx-1')],
      [fx, () => applyTrackChannelPreset(INST, 'warm-piano')],
    ] as const) {
      useStore.setState({ project: structuredClone(project), past: [], future: [] });
      const revision = current().saveState.revision;
      operation();
      const after = current().project as Wire;
      const remaining = (entries: Wire[]) => entries.filter(entry => JSON.stringify(entry.target) !== JSON.stringify(target));
      expect(after.automationLanes).toEqual(remaining(raw.automationLanes));
      expect(after.modulationRoutes).toEqual(remaining(raw.modulationRoutes));
      expect(track(after, INST).clips[0].automationLanes).toEqual(remaining(owned[0].automationLanes));
      expect(after.trackVersions[0].versions[0].clips[0].automationLanes).toEqual(remaining(owned[1].automationLanes));
      expect(current().past).toHaveLength(1);
      expect(current().saveState.revision).toBe(revision + 1);
      current().undo();
      expect(current().project).toEqual(project);
    }
    const ending = structuredClone(project) as Wire;
    track(ending, INST).clips[0].automationLanes[0].points = [point('terminal-point', 8)];
    ending.trackVersions[0].versions[0].clips[0].startBeat = 8;
    useStore.setState({ project: accept(ending) });
    current().selectClip('clip-a');
    const saved = current();
    expect(commit(p => resizeClip(p, 'clip-a', { lengthBeats: 7 }))).toBe(false);
    expect(commit(p => setProjectLengthBars(p, 2))).toBe(false);
    expect(current().project).toEqual(saved.project);
    expect(current().past).toEqual(saved.past);
    expect(current().future).toEqual(saved.future);
    expect(current().editor).toEqual(saved.editor);
    expect(current().saveState.revision).toBe(saved.saveState.revision);
  } finally {
    useStore.setState(initial);
  }
});

it('studio_gc_protects_snapshot_assets_in_retained_evidence', async () => {
  for (const location of ['project', 'generation', 'undo', 'redo'] as const) {
    const { audio, store, repository, deps } = await localHarness();
    const kept = await storeByte(audio, 1);
    const orphan = await storeByte(audio, 2);
    const p = meaningfulV15();
    track(p, AUDIO).clips = [];
    p.audioAssets = [{ ...readyAsset(kept), id: 'snapshot-asset' }];
    Object.assign(snapshotAudio(p), { sourceFrameCount: 1 });
    const evidence = accept(p);
    const current = baseV15();
    current.id = 'r3-3-gc-current';
    current.audioAssets = [];
    track(current, AUDIO).clips = [];
    await openProject(store, location === 'project' ? evidence : accept(current));
    if (location === 'generation') {
      expect(await repository.save({ project: evidence, activationId: 'retained', revision: 1,
        writeId: 'retained-write', expectedHeadVersion: null })).toMatchObject({ ok: true });
    }
    if (location === 'undo') store.setState({ past: [evidence] });
    if (location === 'redo') store.setState({ future: [evidence] });
    const preview = await previewOrphanAudioGc(deps());
    expect(preview).toMatchObject({ status: 'ready', candidates: [
      expect.objectContaining({ checksumSha256: orphan.checksumSha256 }),
    ] });
  }
  for (const kind of ['future', 'dangling', 'smuggled']) {
    const { audio, store, deps, repository } = await localHarness();
    const orphan = await storeByte(audio, 3);
    const p = fixture('r3-2/base-v14.json');
    track(p, AUDIO).clips = [];
    p.audioAssets = [];
    await openProject(store, accept(expectedV15(p)));
    const suspect = kind === 'smuggled'
      ? { ...p, tracks: p.tracks.map((t: Wire) => t.id === INST
        ? { ...t, clips: [{ ...t.clips[0], automationLanes: [] }] } : t) }
      : meaningfulV15(fixture('r3-2/base-v14.json'));
    if (kind === 'future') suspect.schemaVersion = 16;
    if (kind === 'dangling') snapshotAudio(suspect).audioAssetId = 'missing';
    vi.spyOn(repository, 'inspectRetainedSnapshots').mockResolvedValue({
      complete: true, problems: [], snapshots: [
        { projectId: suspect.id, source: 'retained-generation', project: asProject(suspect) },
      ],
    });
    const remove = vi.spyOn(audio, 'deleteByChecksum');
    await executeOrphanAudioGc({ confirmedChecksums: [orphan.checksumSha256] }, deps());
    expect(remove).not.toHaveBeenCalled();
  }
});
