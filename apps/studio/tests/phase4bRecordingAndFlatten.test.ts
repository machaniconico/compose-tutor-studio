import { describe, expect, it } from 'vitest';
import {
  createEmptyProject,
  createTrack,
  flattenAudioTakeFolder,
  validateProject,
  type AudioTakeFolder,
  type ReadyAudioAsset,
} from '@cts/project-model';
import {
  ChunkedPcm16Recorder,
  QuickPunchController,
  shouldMonitorInput,
} from '../src/audio/streamingRecording';

describe('Phase 4B: Chunked >60s recording, Quick Punch, Auto Monitoring & Take Folder Flatten', () => {
  it('accumulates >60s PCM16 chunks cleanly and enforces maxSeconds cap', () => {
    const rec = new ChunkedPcm16Recorder(1000, 120); // 120s at 1kHz for fast test
    const block = new Float32Array(70_000).fill(0.5);
    const r1 = rec.appendFloat32(block);
    expect(r1.acceptedFrames).toBe(70_000);
    expect(r1.limitReached).toBe(false);
    expect(rec.recordedSeconds).toBe(70); // > 60 seconds!

    const r2 = rec.appendFloat32(block);
    expect(r2.acceptedFrames).toBe(50_000);
    expect(r2.limitReached).toBe(true);

    const pcm = rec.finalize();
    expect(pcm.length).toBe(120_000);
    expect(pcm[0]).toBeGreaterThan(16000);
  });

  it('handles Quick Punch spans and Auto Input Monitoring rules', () => {
    expect(shouldMonitorInput('auto', true, false, false)).toBe(true); // stopped + armed
    expect(shouldMonitorInput('auto', true, true, false)).toBe(false); // playing, not punched in
    expect(shouldMonitorInput('auto', true, true, true)).toBe(true); // punched in
    expect(shouldMonitorInput('off', true, false, true)).toBe(false);

    const qp = new QuickPunchController();
    expect(qp.punchIn(4)).toBe(true);
    expect(qp.isPunchedIn).toBe(true);
    const span = qp.punchOut(8);
    expect(span).toEqual({ punchInBeat: 4, punchOutBeat: 8 });
    expect(qp.spans).toHaveLength(1);
  });

  it('flattens an AudioTakeFolder into ordinary valid AudioClips in 1 immutable update', () => {
    const base = createEmptyProject({ clock: () => new Date('2026-01-01T00:00:00.000Z') });
    const track = createTrack('Vocal', 'audio');
    const asset: ReadyAudioAsset = {
      id: 'asset-v',
      availability: 'ready',
      checksumSha256: 'b'.repeat(64),
      originalName: 'vox.wav',
      mediaType: 'audio/wav',
      byteLength: 48_000 * 4 * 2,
      sampleRate: 48_000,
      channelCount: 1,
      frameCount: 48_000 * 4,
    };
    const folder: AudioTakeFolder = {
      id: 'tf-1',
      trackId: track.id,
      startBeat: 0,
      lengthBeats: 4,
      crossfadeMs: 10,
      takes: [
        {
          id: 'tk-1',
          audioAssetId: asset.id,
          offsetBeats: 0,
          lengthBeats: 4,
          sourceStartFrame: 0,
          sourceFrameCount: 96_000,
          fadeInFrames: 0,
          fadeOutFrames: 0,
          gainDb: 0,
        },
      ],
      compSegments: [
        { id: 'cs-1', takeId: 'tk-1', offsetBeats: 0, lengthBeats: 2 },
        { id: 'cs-2', takeId: 'tk-1', offsetBeats: 2, lengthBeats: 2 },
      ],
    };
    const project = {
      ...base,
      audioAssets: [asset],
      audioTakeFolders: [folder],
      tracks: [track, ...base.tracks],
      audioRouting: {
        ...base.audioRouting,
        outputs: [
          { sourceTrackId: track.id, destination: { type: 'master' as const } },
          ...base.audioRouting.outputs,
        ],
      },
    };

    const flattened = flattenAudioTakeFolder(project, folder.id);
    expect(flattened).not.toBeNull();
    expect(flattened!.audioTakeFolders).toHaveLength(0);
    const vocalTrack = flattened!.tracks.find((t) => t.id === track.id)!;
    expect(vocalTrack.clips).toHaveLength(2);
    expect(validateProject(flattened!).valid).toBe(true);
  });
});
