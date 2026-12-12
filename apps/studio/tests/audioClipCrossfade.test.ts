import { describe, expect, it } from 'vitest';
import { createEmptyProject, createTrack, type AudioClip, type ReadyAudioAsset } from '@cts/project-model';
import { createAudioClipPlaybackIndex, planAudioClipPlaybackWindow } from '../src/audio/audioClipPlanner';

describe('Phase 1B: automatic equal-power overlap crossfade for Audio Clips', () => {
  it('applies equal-power crossfade curves (gainA^2 + gainB^2 ≈ 1) on overlapping clips on the same track', () => {
    const base = createEmptyProject({ clock: () => new Date('2026-01-01T00:00:00.000Z') });
    const track = createTrack('Guitar', 'audio');
    const asset: ReadyAudioAsset = {
      id: 'asset-1',
      availability: 'ready',
      checksumSha256: 'a'.repeat(64),
      originalName: 'guitar.wav',
      mediaType: 'audio/wav',
      byteLength: 48_000 * 4 * 2,
      sampleRate: 48_000,
      channelCount: 1,
      frameCount: 48_000 * 4,
    };
    // At 120 BPM (0.5s/beat): clipA is beat 0..4 (0..2s), clipB is beat 2..6 (1..3s) -> 1s overlap [1s..2s]
    const clipA: AudioClip = {
      id: 'clip-a',
      trackId: track.id,
      type: 'audio',
      startBeat: 0,
      lengthBeats: 4,
      loop: false,
      audioAssetId: asset.id,
      sourceStartFrame: 0,
      sourceFrameCount: 96_000,
      fadeInFrames: 0,
      fadeOutFrames: 0,
      gainDb: 0,
    };
    const clipB: AudioClip = {
      id: 'clip-b',
      trackId: track.id,
      type: 'audio',
      startBeat: 2,
      lengthBeats: 4,
      loop: false,
      audioAssetId: asset.id,
      sourceStartFrame: 0,
      sourceFrameCount: 96_000,
      fadeInFrames: 0,
      fadeOutFrames: 0,
      gainDb: 0,
    };
    track.clips.push(clipA, clipB);
    const project = {
      ...base,
      audioAssets: [asset],
      tracks: [track, ...base.tracks],
      audioRouting: {
        ...base.audioRouting,
        outputs: [
          { sourceTrackId: track.id, destination: { type: 'master' as const } },
          ...base.audioRouting.outputs,
        ],
      },
    };

    const index = createAudioClipPlaybackIndex(project);
    const plans = planAudioClipPlaybackWindow(project, {
      windowStartBeat: 0,
      windowEndBeat: 8,
      index,
    });
    expect(plans).toHaveLength(2);
    const planA = plans.find((p) => p.clipId === 'clip-a')!;
    const planB = plans.find((p) => p.clipId === 'clip-b')!;

    // At midpoint of overlap (t = 1.5s => offset 1.5s in clipA, offset 0.5s in clipB),
    // both gains should be sin(pi/4) = cos(pi/4) ≈ 0.7071 so gainA^2 + gainB^2 = 1.
    const midA = planA.gainPoints.find((pt) => Math.abs(pt.offsetSeconds - 1.5) < 1e-6);
    const midB = planB.gainPoints.find((pt) => Math.abs(pt.offsetSeconds - 0.5) < 1e-6);
    expect(midA).toBeDefined();
    expect(midB).toBeDefined();
    expect(midA!.value).toBeCloseTo(Math.SQRT1_2, 4);
    expect(midB!.value).toBeCloseTo(Math.SQRT1_2, 4);
    expect(midA!.value ** 2 + midB!.value ** 2).toBeCloseTo(1, 4);
  });
});
