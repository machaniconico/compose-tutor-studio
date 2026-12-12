import { describe, expect, it } from 'vitest';
import {
  WaveformPeakCache,
  extractCanonicalPcm16WaveformPeaks,
  waveformPeaksToSvgPath,
} from '../src/audio/waveformPeaks';

function buildCanonicalWav(samples: readonly number[], channels: 1 | 2 = 1): Uint8Array {
  const sampleRate = 48_000;
  const frameCount = Math.floor(samples.length / channels);
  const dataLength = frameCount * channels * 2;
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
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataLength, true);
  for (let i = 0; i < frameCount * channels; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
    view.setInt16(44 + i * 2, Math.round(clamped * 32_767), true);
  }
  return bytes;
}

describe('waveformPeaks', () => {
  it('extracts bounded peak amplitudes for a trimmed source window without decoding the whole file', () => {
    // 1600 frames: first half silent, second half amplitude 0.5
    const samples = new Array<number>(1600).fill(0);
    for (let i = 800; i < 1600; i += 1) samples[i] = i % 2 === 0 ? 0.5 : -0.5;
    const wav = buildCanonicalWav(samples, 1);

    const fullPeaks = extractCanonicalPcm16WaveformPeaks(
      wav,
      { sampleRate: 48_000, channelCount: 1, frameCount: 1600 },
      { startFrame: 0, frameCount: 1600 },
      16,
    );
    expect(fullPeaks).toHaveLength(16);
    expect(fullPeaks[0]).toBe(0);
    expect(fullPeaks[7]).toBe(0);
    expect(fullPeaks[8]).toBeGreaterThan(0.49);
    expect(fullPeaks[15]).toBeGreaterThan(0.49);

    // Trimmed window starting inside the louder half
    const trimmedPeaks = extractCanonicalPcm16WaveformPeaks(
      wav,
      { sampleRate: 48_000, channelCount: 1, frameCount: 1600 },
      { startFrame: 800, frameCount: 800 },
      8,
    );
    expect(trimmedPeaks).toHaveLength(8);
    expect(trimmedPeaks.every((v) => v > 0.49)).toBe(true);
  });

  it('downmixes stereo channels by taking the maximum peak across both channels', () => {
    // 160 frames stereo: left silent, right 0.75
    const interleaved = new Array<number>(320).fill(0);
    for (let f = 0; f < 160; f += 1) interleaved[f * 2 + 1] = 0.75;
    const wav = buildCanonicalWav(interleaved, 2);

    const peaks = extractCanonicalPcm16WaveformPeaks(
      wav,
      { sampleRate: 48_000, channelCount: 2, frameCount: 160 },
      { startFrame: 0, frameCount: 160 },
      8,
    );
    expect(peaks.every((v) => v > 0.74 && v <= 0.76)).toBe(true);
  });

  it('builds a valid SVG path string and evicts oldest entries in LRU cache', () => {
    const path = waveformPeaksToSvgPath([0, 0.5, 1], 24);
    expect(path.split(' ').length).toBeGreaterThan(3);
    expect(path).toContain('M0.5 ');
    expect(path).toContain('M2.5 ');

    const cache = new WaveformPeakCache(2);
    cache.set('a', [0.1]);
    cache.set('b', [0.2]);
    // Touch 'a' so 'b' becomes the oldest
    expect(cache.get('a')).toEqual([0.1]);
    cache.set('c', [0.3]);
    expect(cache.size).toBe(2);
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')).toEqual([0.1]);
    expect(cache.get('c')).toEqual([0.3]);
  });
});
