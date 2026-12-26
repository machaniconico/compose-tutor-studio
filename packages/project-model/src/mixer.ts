import type { Project, ReadyAudioAsset, TrackSampler, VcaGroup, Track } from './types';
import { makeId } from './ids';
import { isSupportedAutomationTarget } from './automation-targets';

export const MAX_VCA_GROUPS = 32;
export const MAX_SIDECHAIN_ROUTES = 128;
export const MAX_TRACK_FREEZES = 128;

export function createVcaGroup(name: string): VcaGroup {
  return { id: makeId('vca'), name, gain: 1, mute: false, memberTrackIds: [] };
}

export function createTrackSampler(asset: ReadyAudioAsset): TrackSampler {
  return {
    audioAssetId: asset.id, rootNote: 60, gain: 0.9,
    trimStartFrame: 0, trimEndFrame: asset.frameCount,
    loop: { enabled: false, startFrame: 0, endFrame: asset.frameCount },
    envelope: { attack: 0.01, decay: 0.12, sustain: 0.75, release: 0.16 },
  };
}

export function collectReferencedAudioAssetIds(project: Pick<Project, 'tracks' | 'audioTakeFolders'>): Set<string> {
  const ids = new Set<string>();
  for (const track of project.tracks) {
    if (track.sampler) ids.add(track.sampler.audioAssetId);
    for (const clip of track.clips) if (clip.type === 'audio' && clip.audioAssetId) ids.add(clip.audioAssetId);
  }
  for (const folder of project.audioTakeFolders) for (const take of folder.takes) ids.add(take.audioAssetId);
  return ids;
}

export function canFreeze(track?: Track): boolean {
  return track?.type === 'instrument' || track?.type === 'drum';
}

export function canTriggerSidechain(track?: Track): boolean {
  return canFreeze(track) || track?.type === 'audio';
}

export function reconcileMixerReferences(project: Project): Project {
  const tracks = new Map(project.tracks.map(track => [track.id, track]));
  const nonMaster = (id: string) => tracks.has(id) && tracks.get(id)?.type !== 'master';
  const automationLanes = project.automationLanes.filter(lane => isSupportedAutomationTarget(project, lane.target));
  const sidechains = project.sidechains.filter(route =>
    nonMaster(route.targetTrackId) && canTriggerSidechain(tracks.get(route.sourceTrackId)));
  const trackFreezes = project.trackFreezes.filter(record => canFreeze(tracks.get(record.trackId)));
  const vcaGroups = project.vcaGroups.map(group => {
    const memberTrackIds = group.memberTrackIds.filter(nonMaster);
    return memberTrackIds.length === group.memberTrackIds.length ? group : { ...group, memberTrackIds };
  });
  if (automationLanes.length === project.automationLanes.length && sidechains.length === project.sidechains.length
    && trackFreezes.length === project.trackFreezes.length && vcaGroups.every((group, i) => group === project.vcaGroups[i])) {
    return project;
  }
  return { ...project, automationLanes, sidechains, trackFreezes, vcaGroups };
}

/** Validate that targetTrackId cannot side-chain from itself or form a cycle. */
export function hasSidechainCycle(
  edges: ReadonlyMap<string, string>,
  targetTrackId: string,
  sourceTrackId: string,
): boolean {
  if (targetTrackId === sourceTrackId) return true;
  const visited = new Set<string>([targetTrackId]);
  let cursor: string | undefined = sourceTrackId;
  while (cursor !== undefined) {
    if (visited.has(cursor)) return true;
    visited.add(cursor);
    cursor = edges.get(cursor);
  }
  return false;
}

export function equalTrackSamplers(a?: TrackSampler, b?: TrackSampler): boolean {
  return a === b || (!!a && !!b && a.audioAssetId === b.audioAssetId &&
    a.rootNote === b.rootNote && a.gain === b.gain &&
    a.trimStartFrame === b.trimStartFrame && a.trimEndFrame === b.trimEndFrame &&
    a.loop.enabled === b.loop.enabled && a.loop.startFrame === b.loop.startFrame &&
    a.loop.endFrame === b.loop.endFrame && a.envelope.attack === b.envelope.attack &&
    a.envelope.decay === b.envelope.decay && a.envelope.sustain === b.envelope.sustain &&
    a.envelope.release === b.envelope.release);
}
