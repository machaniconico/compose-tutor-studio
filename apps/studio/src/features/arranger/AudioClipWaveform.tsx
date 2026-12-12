import { useEffect, useMemo, useState } from 'react';
import type { ReadyAudioAsset } from '@cts/project-model';
import {
  arrangerWaveformPeakCache,
  extractCanonicalPcm16WaveformPeaks,
  waveformPeakCacheKey,
  waveformPeaksToSvgPath,
  type WaveformPeakCache,
} from '../../audio/waveformPeaks';
import type { AudioAssetRepository } from '../../platform/audioAssetRepository';
import { selectedAudioAssetRepository } from '../../platform/runtime';

export type AudioClipWaveformProps = Readonly<{
  asset: ReadyAudioAsset;
  sourceStartFrame: number;
  sourceFrameCount: number;
  widthPx: number;
  repository?: AudioAssetRepository;
  cache?: WaveformPeakCache;
}>;

/**
 * Lightweight, non-blocking waveform preview rendered behind an Audio Clip label
 * in the Arranger. Falls back silently to null if the asset cannot be read.
 */
export function AudioClipWaveform({
  asset,
  sourceStartFrame,
  sourceFrameCount,
  widthPx,
  repository = selectedAudioAssetRepository,
  cache = arrangerWaveformPeakCache,
}: AudioClipWaveformProps) {
  const binCount = Math.max(16, Math.min(96, Math.round(widthPx / 3)));
  const cacheKey = useMemo(
    () =>
      waveformPeakCacheKey({
        checksumSha256: asset.checksumSha256,
        byteLength: asset.byteLength,
        startFrame: sourceStartFrame,
        frameCount: sourceFrameCount,
        binCount,
      }),
    [asset.checksumSha256, asset.byteLength, sourceStartFrame, sourceFrameCount, binCount],
  );

  const [peaks, setPeaks] = useState<readonly number[] | null>(
    () => cache.get(cacheKey) ?? null,
  );

  useEffect(() => {
    const cached = cache.get(cacheKey);
    if (cached) {
      setPeaks(cached);
      return;
    }

    let cancelled = false;
    void repository
      .read({
        checksumSha256: asset.checksumSha256,
        byteLength: asset.byteLength,
      })
      .then((bytes) => {
        if (cancelled) return;
        const computed = extractCanonicalPcm16WaveformPeaks(
          bytes,
          {
            sampleRate: asset.sampleRate,
            channelCount: asset.channelCount,
            frameCount: asset.frameCount,
          },
          {
            startFrame: sourceStartFrame,
            frameCount: sourceFrameCount,
          },
          binCount,
        );
        cache.set(cacheKey, computed);
        setPeaks(computed);
      })
      .catch(() => {
        if (!cancelled) setPeaks(null);
      });

    return () => {
      cancelled = true;
    };
  }, [
    asset.byteLength,
    asset.channelCount,
    asset.checksumSha256,
    asset.frameCount,
    asset.sampleRate,
    binCount,
    cache,
    cacheKey,
    repository,
    sourceFrameCount,
    sourceStartFrame,
  ]);

  const path = useMemo(() => (peaks ? waveformPeaksToSvgPath(peaks, 24) : ''), [peaks]);
  if (!peaks || !path) return null;

  return (
    <svg
      className="arranger__clip-wave"
      viewBox={`0 0 ${peaks.length} 24`}
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <path d={path} />
    </svg>
  );
}
