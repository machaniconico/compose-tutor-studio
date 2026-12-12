// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { render, fireEvent } from '@testing-library/react';
import {
  createEmptyProject,
  createTrack,
  type AudioClip,
  type ReadyAudioAsset,
} from '@cts/project-model';
import { samplerPlaybackRate } from '../src/audio/sampler';
import {
  collectReachableAssetChecksums,
  pruneOrphanWebAudioAssets,
  summarizeProjectAssets,
} from '../src/platform/assetPool';
import { AssetPoolDialog } from '../src/features/projectMenu/AssetPoolDialog';

describe('Phase 3: Built-in Sampler, Asset Pool Browser & Web Orphan GC', () => {
  it('computes accurate chromatic playbackRate clamped to ±2 octaves', () => {
    expect(samplerPlaybackRate(60, 60)).toBeCloseTo(1, 6);
    expect(samplerPlaybackRate(72, 60)).toBeCloseTo(2, 6);
    expect(samplerPlaybackRate(48, 60)).toBeCloseTo(0.5, 6);
    expect(samplerPlaybackRate(120, 60)).toBeCloseTo(4, 6); // clamped +2 octaves
    expect(samplerPlaybackRate(0, 60)).toBeCloseTo(0.25, 6); // clamped -2 octaves
  });

  it('summarizes project assets, renders AssetPoolDialog, and prunes only unreachable Web orphans', async () => {
    const base = createEmptyProject({ clock: () => new Date('2026-01-01T00:00:00.000Z') });
    const track = createTrack('Vox', 'audio');
    const usedAsset: ReadyAudioAsset = {
      id: 'a-used',
      availability: 'ready',
      checksumSha256: '1'.repeat(64),
      originalName: 'vocal.wav',
      mediaType: 'audio/wav',
      byteLength: 96_000,
      sampleRate: 48_000,
      channelCount: 1,
      frameCount: 48_000,
    };
    const unusedAsset: ReadyAudioAsset = {
      ...usedAsset,
      id: 'a-unused',
      checksumSha256: '2'.repeat(64),
      originalName: 'old-take.wav',
    };
    const clip: AudioClip = {
      id: 'c1',
      trackId: track.id,
      type: 'audio',
      startBeat: 0,
      lengthBeats: 2,
      loop: false,
      audioAssetId: usedAsset.id,
      sourceStartFrame: 0,
      sourceFrameCount: 48_000,
      fadeInFrames: 0,
      fadeOutFrames: 0,
      gainDb: 0,
    };
    track.clips.push(clip);
    const project = { ...base, audioAssets: [usedAsset, unusedAsset], tracks: [track, ...base.tracks] };

    const summaries = summarizeProjectAssets(project);
    expect(summaries).toHaveLength(2);
    expect(summaries[0]!.unused).toBe(false);
    expect(summaries[1]!.unused).toBe(true);

    // Web generation-aware orphan GC protects retained generations & crash drafts
    const reachable = collectReachableAssetChecksums([project]);
    const deleted: string[] = [];
    const gc = await pruneOrphanWebAudioAssets(
      ['1'.repeat(64), '2'.repeat(64), '3'.repeat(64)],
      reachable,
      async (sha) => {
        deleted.push(sha);
      },
    );
    expect(gc.deletedChecksums).toEqual(['3'.repeat(64)]);
    expect(gc.retainedCount).toBe(2);

    const onRemoveUnused = vi.fn();
    const { getByText } = render(
      <AssetPoolDialog project={project} onRemoveUnused={onRemoveUnused} />,
    );
    expect(getByText('vocal.wav')).toBeTruthy();
    fireEvent.click(getByText(/未使用素材を整理/));
    expect(onRemoveUnused).toHaveBeenCalledTimes(1);
  });
});
