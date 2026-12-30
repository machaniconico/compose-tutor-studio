import { dynamicCutoff, layerSignature } from './automation';
import { compPlayback, playbackClips } from './playbackClips';
import { sha256Hex } from './audioAssetResolver';
import { isPlaybackTarget } from '@cts/project-model';
import type { Project } from '@cts/project-model';

export type FrozenTrackCacheEntry = Readonly<{
  trackId: string;
  cacheKey: string;
  sampleRate: number;
  frameCount: number;
  channelCount: number;
  pcmLeft: Float32Array;
  pcmRight: Float32Array;
}>;

/**
 * Compute a deterministic content key for a track's audible inputs so a frozen
 * render is automatically invalidated whenever clips, instrument, effects,
 * automation, or tempo change.
 */
export function computeTrackFreezeKey(project: Project, trackId: string): string | null {
  const track = project.tracks.find((t) => t.id === trackId);
  if (!track || (track.type !== 'instrument' && track.type !== 'drum')) return null;
  if (dynamicCutoff(project,trackId)) return null;
  const asset = track.sampler && project.audioAssets.find(a => a.id === track.sampler?.audioAssetId);
  const trackAutomation = project.automationLanes.filter(
    (lane) => isPlaybackTarget(lane.target) && lane.target.trackId === trackId,
  );
  const comp = compPlayback(project, trackId);
  if (comp === null) return null;
  const expressionMaps = project.expressionMaps.filter(m => m.trackId === trackId);
  return JSON.stringify({
    ...(comp && { comp }),
    ...(expressionMaps.length && { expressionMaps }),
    trackId: track.id,
    type: track.type,
    sampler: track.sampler,
    samplerSource: asset?.availability === 'ready' ? {
      version: 1, checksum: asset.checksumSha256, bytes: asset.byteLength,
      rate: asset.sampleRate, channels: asset.channelCount, frames: asset.frameCount,
    } : undefined,
    instrument: track.instrument ?? null,
    effects: track.effects,
    clips: playbackClips(track.clips),
    automation: trackAutomation,
    cutoff: layerSignature(project,trackId),
    automationRead: project.automationReadState.globalEnabled &&
      !project.automationReadState.disabledTrackIds.includes(trackId),
    bpm: project.bpm,
    role: track.role,
    chordTrack: track.role === 'learning.chords' ? project.chordTrack : null,
    timeSignature: project.timeSignature,
    swing: project.swing,
    hiHatChoke: project.hiHatChoke,
    tempoMap: project.tempoMap,
    timeSignatureMap: project.timeSignatureMap,
    lengthBeats: project.lengthBeats,
  }, (_, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value);
}

export function hashTrackFreezeKey(key: string): Promise<string> {
  return sha256Hex(new TextEncoder().encode(key));
}

/**
 * Runtime non-destructive Track Freeze cache.
 * Preserves canonical MIDI/effects untouched while allowing CPU-light audio playback.
 */
export class TrackFreezeManager {
  private readonly entries = new Map<string, FrozenTrackCacheEntry>();

  getFrozenEntry(project: Project, trackId: string): FrozenTrackCacheEntry | null {
    const entry = this.entries.get(trackId);
    if (!entry) return null;
    const expectedKey = computeTrackFreezeKey(project, trackId);
    if (expectedKey === null || entry.cacheKey !== expectedKey) {
      this.entries.delete(trackId);
      return null;
    }
    return entry;
  }

  isFrozen(project: Project, trackId: string): boolean {
    return this.getFrozenEntry(project, trackId) !== null;
  }

  async freezeTrack(
    project: Project,
    trackId: string,
    renderTrack: (project: Project, trackId: string) => Promise<{
      sampleRate: number;
      channelCount?: 1 | 2;
      pcmLeft: Float32Array;
      pcmRight: Float32Array;
    }>,
  ): Promise<FrozenTrackCacheEntry | null> {
    const cacheKey = computeTrackFreezeKey(project, trackId);
    if (!cacheKey) return null;
    const existing = this.entries.get(trackId);
    if (existing && existing.cacheKey === cacheKey) return existing;

    const rendered = await renderTrack(project, trackId);
    const entry: FrozenTrackCacheEntry = {
      trackId,
      cacheKey,
      sampleRate: rendered.sampleRate,
      frameCount: rendered.pcmLeft.length,
      channelCount: rendered.channelCount ?? 2,
      pcmLeft: rendered.pcmLeft,
      pcmRight: rendered.pcmRight,
    };
    this.entries.set(trackId, entry);
    return entry;
  }

  unfreezeTrack(trackId: string): boolean {
    return this.entries.delete(trackId);
  }

  clear(): void {
    this.entries.clear();
  }
}
