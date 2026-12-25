import type { Project, ReadyAudioAsset } from '@cts/project-model';
import {
  acquireProjectAudioBuffers,
  assertProjectAudioAssetCombinedResourceBudget,
  getAudioAssetPlaybackCache,
  preflightProjectAudioAssets,
  reserveProjectAudioAssetResourceBudget,
  type AudioAssetBufferLease,
} from './audioAssetResolver';
import { SamplerVoiceManager, type SamplerPatch } from './sampler';

export async function prepareSamplerPreview(
  project: Project,
  asset: ReadyAudioAsset,
  context: AudioContext,
  master: AudioNode,
  patch: SamplerPatch,
  signal: AbortSignal,
) {
  const selection = { ...project, audioAssets: [asset] };
  const estimate = assertProjectAudioAssetCombinedResourceBudget(
    selection, context.sampleRate, getAudioAssetPlaybackCache().retainedDecodedBytes,
  );
  const budget = reserveProjectAudioAssetResourceBudget(selection, estimate.estimatedPeakBytes);
  let lease: AudioAssetBufferLease;
  try {
    const prepared = await preflightProjectAudioAssets(selection, {
      signal, targetSampleRate: context.sampleRate,
    });
    signal.throwIfAborted();
    lease = await acquireProjectAudioBuffers(prepared, context, { signal });
  } finally {
    // The cache tracks the leased PCM through retainedDecodedBytes.
    budget.release();
  }
  try {
    signal.throwIfAborted();
    const buffer = lease.buffersByAssetId.get(asset.id);
    if (!buffer) throw new Error('Audio clip unavailable');
    const manager = new SamplerVoiceManager(context, master, buffer, patch);
    signal.addEventListener('abort', () => {
      manager.dispose();
      lease.release();
    }, { once: true });
    return manager;
  } catch (error) {
    lease.release();
    throw error;
  }
}
