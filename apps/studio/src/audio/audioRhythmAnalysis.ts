import type { AudioClip, Project, ReadyAudioAsset } from '@cts/project-model';
import { preflightProjectAudioAssets } from './audioAssetResolver';
import { parseCanonicalPcm16Window } from './canonicalPcm16';
import { reserveHeavyAudioResources } from './audioResourceReservation';

/** Keep the PCM window local to the reservation. The callback runs synchronously. */
export async function analyzeRhythmWindow<T>(
  project: Project,
  clip: AudioClip,
  asset: ReadyAudioAsset,
  signal: AbortSignal,
  analyze: (mono: Float32Array, rate: number) => T,
): Promise<T> {
  const reservation = reserveHeavyAudioResources(
    asset.byteLength + clip.sourceFrameCount * asset.channelCount * Float32Array.BYTES_PER_ELEMENT,
  );
  try {
    const prepared = await preflightProjectAudioAssets(
      { ...project, tracks: project.tracks.filter(track => !track.sampler), audioAssets: [asset] },
      { signal },
    );
    const source = prepared.assets[0];
    if (signal.aborted || !source || source.asset.id !== clip.audioAssetId) {
      throw new Error('Audio clip unavailable');
    }
    const { channels, sampleRate } = parseCanonicalPcm16Window(source.bytes, asset, {
      startFrame: clip.sourceStartFrame,
      frameCount: clip.sourceFrameCount,
    });
    const mono = channels[0]!;
    const right = channels[1];
    if (right) {
      for (let i = 0; i < mono.length; i++) mono[i] = (mono[i]! + right[i]!) / 2;
    }
    return analyze(mono, sampleRate);
  } finally {
    reservation.release();
  }
}
