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
  recordingWindows,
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
    const base = createEmptyProject({ bpm: 120, clock: () => new Date('2026-01-01T00:00:00.000Z') });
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

    expect(flattenAudioTakeFolder(project, folder.id, () => folder.takes[0]!.id)).toBeNull();
    expect(flattenAudioTakeFolder(project, folder.id, () => 'duplicate')).toBeNull();
    const withFrameCount = (sourceFrameCount: number) => ({
      ...project,
      audioTakeFolders: [{
        ...folder,
        takes: [
          { ...folder.takes[0]!, sourceFrameCount },
          { ...folder.takes[0]!, id: 'tk-2' },
        ],
        compSegments: [{ ...folder.compSegments[0]!, lengthBeats: 4 }],
      }],
    });
    const rounded = withFrameCount(95_999);
    expect(validateProject(rounded)).toMatchObject({ valid: true, errors: [] });
    const clamped = flattenAudioTakeFolder(rounded, folder.id);
    expect(clamped?.tracks[0]?.clips).toMatchObject([
      { sourceStartFrame: 0, sourceFrameCount: 95_999 },
    ]);
    expect(validateProject(clamped!).valid).toBe(true);
    expect(flattenAudioTakeFolder(withFrameCount(95_998), folder.id)).toBeNull();
    for (const invalid of [
      { ...folder, compSegments: [folder.compSegments[0]!, { ...folder.compSegments[1]!, takeId: 'missing' }] },
      { ...folder, compSegments: [folder.compSegments[0]!] },
    ]) {
      expect(flattenAudioTakeFolder({ ...project, audioTakeFolders: [invalid] }, folder.id)).toBeNull();
    }
    const flattened = flattenAudioTakeFolder(project, folder.id);
    expect(flattened).not.toBeNull();
    expect(flattened!.audioTakeFolders).toHaveLength(0);
    const vocalTrack = flattened!.tracks.find((t) => t.id === track.id)!;
    expect(vocalTrack.clips).toHaveLength(2);
    expect(validateProject(flattened!).valid).toBe(true);
  });
});

it('caps mono streaming at exactly ten minutes and shifts a short final window without a gap', () => {
  const recorder = new ChunkedPcm16Recorder();
  const block = new Float32Array(48_000).fill(-0.5);
  for (let second = 0; second < 600; second++) recorder.appendFloat32(block);
  expect(recorder.recordedFrames).toBe(28_800_000);
  expect(recorder.appendFloat32(Float32Array.of(1))).toEqual({ acceptedFrames: 0, limitReached: true });
  expect(recorder.readWindow(28_799_999, 1)[0]).toBe(-0.5);
  expect(recordingWindows(recorder.recordedFrames, 48_000)).toHaveLength(10);
  expect(recordingWindows(2_880_001, 48_000)).toEqual([
    { start: 0, length: 2_832_000 }, { start: 2_832_000, length: 48_001 },
  ]);
});
