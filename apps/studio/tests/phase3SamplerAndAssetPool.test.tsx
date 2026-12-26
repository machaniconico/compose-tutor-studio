// @vitest-environment jsdom
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, fireEvent } from '@testing-library/react';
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

afterEach(cleanup);

function assetProject() {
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
  return { ...base, audioAssets: [usedAsset, unusedAsset], tracks: [track, ...base.tracks] };
}

it('opens the read-only asset pool by keyboard and shows usage and empty states', async () => {
  const { useStore } = await import('../src/state/store');
  const { ProjectMenuContent } = await import('../src/features/projectMenu/ProjectMenuContent');
  const user = userEvent.setup();
  const project = assetProject();
  useStore.setState({ project });
  const menu = render(<ProjectMenuContent onDone={() => undefined} />);
  const tab = menu.getByRole('tab', { name: '素材プール' });
  menu.getByRole('tab', { name: '新規プロジェクト' }).focus();
  await user.keyboard('{End}');
  expect(document.activeElement).toBe(tab);
  expect(tab.getAttribute('aria-selected')).toBe('true');
  expect(menu.getByText('vocal.wav')).toBeTruthy();
  expect(menu.getByText(/使用中 1箇所/)).toBeTruthy();
  expect(menu.getByText('old-take.wav')).toBeTruthy();
  expect(menu.getByText(/使用中 0箇所.*未使用/)).toBeTruthy();
  expect(menu.queryByRole('button', { name: /未使用素材を整理/ })).toBeNull();
  menu.unmount();
  useStore.setState({ project: createEmptyProject() });
  const empty = render(<ProjectMenuContent onDone={() => undefined} />);
  await user.click(empty.getByRole('tab', { name: '素材プール' }));
  expect(empty.getByText(/まだオーディオ素材がありません/)).toBeTruthy();
});

describe('Phase 3: Built-in Sampler, Asset Pool Browser & Web Orphan GC', () => {
  it('computes accurate chromatic playbackRate clamped to ±2 octaves', () => {
    expect(samplerPlaybackRate(60, 60)).toBeCloseTo(1, 6);
    expect(samplerPlaybackRate(72, 60)).toBeCloseTo(2, 6);
    expect(samplerPlaybackRate(48, 60)).toBeCloseTo(0.5, 6);
    expect(samplerPlaybackRate(120, 60)).toBeCloseTo(4, 6); // clamped +2 octaves
    expect(samplerPlaybackRate(0, 60)).toBeCloseTo(0.25, 6); // clamped -2 octaves
  });

  it('summarizes project assets, renders AssetPoolDialog, and prunes only unreachable Web orphans', async () => {
    const project = assetProject();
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

it('6E-4 counts a sampler-only material as used', async () => {
  const { createTrackSampler } = await import('@cts/project-model');
  const project = assetProject();
  const asset = project.audioAssets[1]!;
  if (asset.availability !== 'ready') throw new Error('missing fixture');
  project.tracks.find(t => t.type === 'instrument')!.sampler = createTrackSampler(asset);
  expect(summarizeProjectAssets(project)[1]).toMatchObject({
    clipRefCount: 0, takeRefCount: 0, totalRefCount: 1, unused: false,
  });
});
