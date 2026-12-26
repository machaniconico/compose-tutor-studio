import { createTrack, createTrackSampler } from '@cts/project-model';
import type { Project, ReadyAudioAsset } from '@cts/project-model';
import {
  AudioAssetPlaybackError, acquireProjectAudioBuffers,
  assertProjectAudioAssetCombinedResourceBudget,
  getAudioAssetPlaybackCache,
  preflightProjectAudioAssets,
  reserveProjectAudioAssetResourceBudget,
  type AudioAssetBufferLease,
} from './audioAssetResolver';
import { SamplerVoiceManager, type SamplerPatch } from './sampler';

async function loadSample(project: Project, asset: ReadyAudioAsset, context: BaseAudioContext, signal: AbortSignal) {
  const selection = {
    ...project, audioAssets: [asset], audioTakeFolders: [],
    tracks: [{ ...createTrack('試聴', 'instrument'), sampler: createTrackSampler(asset) }],
  };
  const estimate = assertProjectAudioAssetCombinedResourceBudget(
    selection, context.sampleRate, getAudioAssetPlaybackCache().retainedDecodedBytes,
  );
  const budget = reserveProjectAudioAssetResourceBudget(selection, estimate.estimatedPeakBytes);
  try {
    const prepared = await preflightProjectAudioAssets(selection, {
      signal, targetSampleRate: context.sampleRate,
    });
    signal.throwIfAborted();
    return await acquireProjectAudioBuffers(prepared, context, { signal });
  } finally {
    // The cache tracks the leased PCM through retainedDecodedBytes.
    budget.release();
  }
}

// One reservation and PCM lease per material, independent voices per key.
const samples = new Map<string, {
  controller: AbortController;
  ready: Promise<AudioAssetBufferLease>;
  lease?: AudioAssetBufferLease;
  users: number;
}>();

export async function prepareSamplerPreview(
  project: Project,
  asset: ReadyAudioAsset,
  context: BaseAudioContext,
  master: AudioNode,
  patch: SamplerPatch,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const key = JSON.stringify([project.id, asset.id, asset.checksumSha256, asset.byteLength,
    asset.frameCount, asset.channelCount, asset.sampleRate, context.sampleRate]);
  let entry = samples.get(key);
  if (!entry) {
    const controller = new AbortController();
    entry = { controller, ready: loadSample(project, asset, context, controller.signal), users: 0 };
    samples.set(key, entry);
  }
  const shared = entry;
  shared.users++;
  let manager: SamplerVoiceManager | undefined;
  function detach() {
    signal.removeEventListener('abort', detach);
    manager?.dispose();
    if (--shared.users > 0) return;
    samples.delete(key);
    shared.controller.abort();
    // A decoder may still deliver a lease after the last key was released.
    if (shared.lease) shared.lease.release();
    else void shared.ready.then(lease => lease.release(), () => {});
  }
  signal.addEventListener('abort', detach, { once: true });
  try {
    const lease = await shared.ready;
    shared.lease = lease;
    signal.throwIfAborted();
    const buffer = lease.buffersByAssetId.get(asset.id);
    if (!buffer) throw new AudioAssetPlaybackError('asset-unavailable', asset.id);
    manager = new SamplerVoiceManager(context, master, buffer, patch);
    return manager;
  } catch (error) {
    if (!signal.aborted) detach();
    throw error;
  }
}
