// @vitest-environment jsdom
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReadyAudioAsset } from '@cts/project-model';
import { AudioClipWaveform } from '../src/features/arranger/AudioClipWaveform';
import { WaveformPeakCache } from '../src/audio/waveformPeaks';
import type { AudioAssetRepository } from '../src/platform/audioAssetRepository';

function buildMonoWav(frameCount: number, amplitude: number): Uint8Array {
  const sampleRate = 48_000;
  const dataLength = frameCount * 2;
  const bytes = new Uint8Array(44 + dataLength);
  const view = new DataView(bytes.buffer);
  const writeStr = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i += 1) bytes[offset + i] = value.charCodeAt(i);
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataLength, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataLength, true);
  for (let i = 0; i < frameCount; i += 1) {
    view.setInt16(44 + i * 2, Math.round(amplitude * 32_767), true);
  }
  return bytes;
}

describe('AudioClipWaveform', () => {
  afterEach(() => {
    cleanup();
  });

  it('loads peaks asynchronously from the repository and renders an aria-hidden SVG path', async () => {
    const wav = buildMonoWav(960, 0.6);
    const asset: ReadyAudioAsset = {
      id: 'asset_1',
      availability: 'ready',
      originalName: 'vocal.wav',
      mediaType: 'audio/wav',
      byteLength: wav.byteLength,
      checksumSha256: 'a'.repeat(64),
      sampleRate: 48_000,
      channelCount: 1,
      frameCount: 960,
    };
    const read = vi.fn(async () => wav);
    const repository: AudioAssetRepository = {
      kind: 'memory',
      store: vi.fn(),
      read,
      verify: vi.fn(),
    };
    const cache = new WaveformPeakCache(8);

    const { container } = render(
      <AudioClipWaveform
        asset={asset}
        sourceStartFrame={0}
        sourceFrameCount={960}
        widthPx={120}
        repository={repository}
        cache={cache}
      />,
    );

    await waitFor(() => {
      const svg = container.querySelector('svg.arranger__clip-wave');
      expect(svg).not.toBeNull();
      expect(svg?.getAttribute('aria-hidden')).toBe('true');
      const path = svg?.querySelector('path');
      expect(path?.getAttribute('d')).toContain('M0.5 ');
    });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('falls back silently without rendering SVG when repository read fails', async () => {
    const asset: ReadyAudioAsset = {
      id: 'asset_missing',
      availability: 'ready',
      originalName: 'missing.wav',
      mediaType: 'audio/wav',
      byteLength: 1024,
      checksumSha256: 'b'.repeat(64),
      sampleRate: 48_000,
      channelCount: 1,
      frameCount: 480,
    };
    const repository: AudioAssetRepository = {
      kind: 'memory',
      store: vi.fn(),
      read: vi.fn(async () => {
        throw new Error('missing');
      }),
      verify: vi.fn(),
    };

    const { container } = render(
      <AudioClipWaveform
        asset={asset}
        sourceStartFrame={0}
        sourceFrameCount={480}
        widthPx={120}
        repository={repository}
        cache={new WaveformPeakCache(4)}
      />,
    );

    await waitFor(() => {
      expect(repository.read).toHaveBeenCalledTimes(1);
    });
    expect(container.querySelector('svg.arranger__clip-wave')).toBeNull();
  });
});
