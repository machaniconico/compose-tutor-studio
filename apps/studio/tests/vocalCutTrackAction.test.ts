import { describe, expect, it, vi } from 'vitest';
import type { ReadyAudioAsset } from '@cts/project-model';
import { encodeWav } from '../src/audio/wav';
import {
  createVocalCutAudioTrackFromClip,
  vocalCutDerivedTrackName,
  vocalCutTrackDisabledReason,
} from '../src/state/vocalCutTrackAction';

function makeStereoTestWav(stereoWide: boolean): { bytes: Uint8Array; asset: ReadyAudioAsset } {
  const sampleRate = 48_000;
  const frameCount = 4_800; // 0.1s
  const left = new Float32Array(frameCount);
  const right = new Float32Array(frameCount);
  for (let i = 0; i < frameCount; i += 1) {
    const t = i / sampleRate;
    const centerVocal = 0.35 * Math.sin(2 * Math.PI * 440 * t);
    const sideGuitar = stereoWide ? 0.25 * Math.sin(2 * Math.PI * 660 * t) : 0;
    left[i] = centerVocal + sideGuitar;
    right[i] = centerVocal - sideGuitar;
  }
  const wavBuffer = encodeWav([left, right], sampleRate, { bitDepth: 16, dither: false });
  const bytes = new Uint8Array(wavBuffer);
  return {
    bytes,
    asset: {
      id: 'asset-1',
      availability: 'ready',
      originalName: 'song.wav',
      mediaType: 'audio/wav',
      checksumSha256: 'a'.repeat(64),
      byteLength: bytes.byteLength,
      sampleRate,
      channelCount: 2,
      frameCount,
    },
  };
}

async function encodeStereoWavBytes(stereoWide: boolean): Promise<{
  bytes: Uint8Array;
  asset: ReadyAudioAsset;
}> {
  return makeStereoTestWav(stereoWide);
}

describe('vocalCutTrackAction', () => {
  it('reports clear disabled reasons for mono, missing, or busy clips', () => {
    const { asset } = makeStereoTestWav(true);
    expect(
      vocalCutTrackDisabledReason({
        projectOperationBusy: false,
        recordingActive: false,
        asset,
        issue: null,
      }),
    ).toBeNull();

    expect(
      vocalCutTrackDisabledReason({
        projectOperationBusy: false,
        recordingActive: false,
        asset: { ...asset, channelCount: 1 },
        issue: null,
      }),
    ).toContain('モノラル');

    expect(
      vocalCutTrackDisabledReason({
        projectOperationBusy: true,
        recordingActive: false,
        asset,
        issue: null,
      }),
    ).toContain('処理中');
  });

  it('formats derived track names cleanly', () => {
    expect(vocalCutDerivedTrackName('メイン楽曲', 'standard')).toBe(
      'メイン楽曲（ボーカル軽減・標準）',
    );
  });

  it('renders a stereo audio clip into a new vocal-reduced Audio Track', async () => {
    const { bytes, asset } = await encodeStereoWavBytes(true);
    const importTrack = vi.fn().mockResolvedValue({
      ok: true,
      trackId: 'track-new',
      clipId: 'clip-new',
      assetId: 'asset-new',
    });

    const result = await createVocalCutAudioTrackFromClip(
      {
        asset,
        trackName: 'デモ楽曲',
        startBeat: 4,
        presetId: 'standard',
      },
      {
        resolveBytes: async () => bytes,
        importTrack,
      },
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.trackId).toBe('track-new');
      expect(result.trackName).toBe('デモ楽曲（ボーカル軽減・標準）');
      expect(result.analysis?.suitability).toBeDefined();
    }
    expect(importTrack).toHaveBeenCalledTimes(1);
    const callArg = importTrack.mock.calls[0]?.[0];
    expect(callArg.startBeat).toBe(4);
    expect(callArg.trackName).toBe('デモ楽曲（ボーカル軽減・標準）');
    expect(callArg.blob.size).toBeGreaterThan(44);
  });

  it('rejects near-mono stereo assets with a plain-Japanese explanation', async () => {
    const { bytes, asset } = await encodeStereoWavBytes(false);
    const importTrack = vi.fn();

    const result = await createVocalCutAudioTrackFromClip(
      {
        asset,
        trackName: 'モノラル風',
        startBeat: 0,
        presetId: 'standard',
      },
      {
        resolveBytes: async () => bytes,
        importTrack,
      },
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toContain('左右の広がり');
    }
    expect(importTrack).not.toHaveBeenCalled();
  });
});
