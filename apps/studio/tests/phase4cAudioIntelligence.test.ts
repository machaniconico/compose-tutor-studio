import { describe, expect, it } from 'vitest';
import {
  buildQuantizedWarpMarkers,
  detectAudioTransients,
  estimateAudioBpm,
} from '../src/audio/audioIntelligence';

function synthClickTrack(bpm: number, durationSeconds: number, sampleRate: number, jitterSeconds = 0): Float32Array {
  const total = Math.floor(durationSeconds * sampleRate);
  const buf = new Float32Array(total);
  const beatSeconds = 60 / bpm;
  for (let beat = 0; beat * beatSeconds < durationSeconds - 0.05; beat += 1) {
    const offset = beat === 0 ? 0 : (beat % 2 === 1 ? jitterSeconds : -jitterSeconds);
    const start = Math.max(0, Math.round((beat * beatSeconds + offset) * sampleRate));
    for (let i = 0; i < 400 && start + i < total; i += 1) {
      buf[start + i] = Math.exp(-i / 60) * Math.sin(i * 0.4);
    }
  }
  return buf;
}

describe('Phase 4C: Audio Quantize & Smart Tempo Lite', () => {
  it('detects transients and quantizes off-grid hits into valid AudioWarp markers', () => {
    const sr = 48_000;
    // 120 BPM (0.5s/beat) with 40ms jitter on alternating beats
    const pcm = synthClickTrack(120, 4, sr, 0.04);
    const transients = detectAudioTransients(pcm, sr);
    expect(transients.length).toBeGreaterThanOrEqual(5);

    const markers = buildQuantizedWarpMarkers({
      transientFrames: transients,
      sourceStartFrame: 0,
      sourceFrameCount: pcm.length,
      sampleRate: sr,
      bpm: 120,
      clipLengthBeats: 8,
      gridBeats: 1,
      strength: 1,
    });
    expect(markers.length).toBeGreaterThanOrEqual(4);
    expect(markers[0]!.targetBeatOffset).toBe(0);
    expect(markers[markers.length - 1]!.targetBeatOffset).toBe(8);
    // Intermediate markers should snap cleanly to integer beats
    for (const m of markers.slice(1, -1)) {
      expect(Math.abs(m.targetBeatOffset - Math.round(m.targetBeatOffset))).toBeLessThan(1e-6);
    }
  });

  it('estimates BPM accurately from a rhythmic audio track (Smart Tempo Lite)', () => {
    const sr = 48_000;
    const pcm120 = synthClickTrack(120, 6, sr);
    const est = estimateAudioBpm(pcm120, sr);
    expect(est).not.toBeNull();
    expect(Math.abs(est!.bpm - 120)).toBeLessThanOrEqual(2);
    expect(est!.confidence).toBeGreaterThan(0.3);
  });
});
