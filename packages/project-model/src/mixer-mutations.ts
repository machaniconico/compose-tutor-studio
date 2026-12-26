import type { Project, TrackSampler, VcaGroup, SidechainRoute } from './types';
import { collectProjectEntityIds } from './ids';
import { MAX_PROJECT_STRING_LENGTH } from './limits';
import { validateSamplerFields, SHA256_PATTERN } from './validation';
import {
  equalTrackSamplers, MAX_VCA_GROUPS, MAX_SIDECHAIN_ROUTES, MAX_TRACK_FREEZES, canFreeze,
  canTriggerSidechain, hasSidechainCycle, reconcileMixerReferences,
} from './mixer';

export type VcaGroupPatch = Readonly<Partial<Pick<VcaGroup, 'gain' | 'mute'>>>;
export type SidechainRouteInput = Readonly<Omit<SidechainRoute, 'targetTrackId'>>;
export type MixerMutationErrorCode = 'track-not-found' | 'ineligible-track' | 'group-not-found'
  | 'duplicate-id' | 'limit' | 'invalid-value' | 'sidechain-cycle';
export type MixerMutationResult =
  | { ok: true; changed: boolean; project: Project }
  | { ok: false; code: MixerMutationErrorCode };

const fail = (code: MixerMutationErrorCode): MixerMutationResult => ({ ok: false, code });
function result(project: Project, patch?: Partial<Project>): MixerMutationResult {
  return { ok: true, changed: !!patch, project: patch ? reconcileMixerReferences({ ...project, ...patch }) : project };
}
const findTrack = (p: Project, id: string) => p.tracks.find(t => t.id === id);
const within = (n: number, min: number, max: number) => Number.isFinite(n) && n >= min && n <= max;
function newIdError(p: Project, id: string, full: boolean) {
  if (full) return fail('limit');
  if (!id || id.length > MAX_PROJECT_STRING_LENGTH) return fail('invalid-value');
  return collectProjectEntityIds(p).has(id) ? fail('duplicate-id') : null;
}

export function addVcaGroup(p: Project, group: VcaGroup): MixerMutationResult {
  const error = newIdError(p, group.id, p.vcaGroups.length >= MAX_VCA_GROUPS);
  if (error) return error;
  if (typeof group.name !== 'string' || group.name.length > MAX_PROJECT_STRING_LENGTH ||
      !within(group.gain, 0, 2) || typeof group.mute !== 'boolean') return fail('invalid-value');
  const members = new Set(p.vcaGroups.flatMap(g => g.memberTrackIds));
  for (const id of group.memberTrackIds) {
    const track = findTrack(p, id);
    if (!track) return fail('track-not-found');
    if (track.type === 'master') return fail('ineligible-track');
    if (members.has(id)) return fail('duplicate-id');
    members.add(id);
  }
  return result(p, { vcaGroups: [...p.vcaGroups, group] });
}

export function updateVcaGroup(p: Project, id: string, patch: VcaGroupPatch): MixerMutationResult {
  const group = p.vcaGroups.find(g => g.id === id);
  if (!group) return fail('group-not-found');
  const { gain, mute } = { ...group, ...patch };
  if (!within(gain, 0, 2) || typeof mute !== 'boolean') return fail('invalid-value');
  if (gain === group.gain && mute === group.mute) return result(p);
  return result(p, { vcaGroups: p.vcaGroups.map(g => g === group ? { ...g, gain, mute } : g) });
}

export function assignTrackToVca(p: Project, id: string, groupId: string | null): MixerMutationResult {
  const track = findTrack(p, id);
  if (!track) return fail('track-not-found');
  if (track.type === 'master') return fail('ineligible-track');
  if (groupId !== null && !p.vcaGroups.some(g => g.id === groupId)) return fail('group-not-found');
  const old = p.vcaGroups.find(g => g.memberTrackIds.includes(id));
  if ((old?.id ?? null) === groupId) return result(p);
  return result(p, { vcaGroups: p.vcaGroups.map(g => {
    if (g === old) return { ...g, memberTrackIds: g.memberTrackIds.filter(t => t !== id) };
    return g.id === groupId ? { ...g, memberTrackIds: [...g.memberTrackIds, id] } : g;
  }) });
}

export function removeVcaGroup(p: Project, id: string): MixerMutationResult {
  const vcaGroups = p.vcaGroups.filter(g => g.id !== id);
  return vcaGroups.length === p.vcaGroups.length ? fail('group-not-found') : result(p, { vcaGroups });
}

function sourceError(p: Project, target: string, source: string) {
  const t = findTrack(p, target);
  const s = findTrack(p, source);
  if (!t || !s) return fail('track-not-found');
  if (t.type === 'master' || !canTriggerSidechain(s)) return fail('ineligible-track');
  const edges = new Map(p.sidechains.map(r => [r.targetTrackId, r.sourceTrackId]));
  return hasSidechainCycle(edges, target, source) ? fail('sidechain-cycle') : null;
}

export function canSetSidechainSource(p: Project, target: string, source: string): boolean {
  return !sourceError(p, target, source);
}

function upsert<T>(items: T[], old: T | undefined, next: T | null): T[] {
  if (!next) return items.filter(v => v !== old);
  return old ? items.map(v => v === old ? next : v) : [...items, next];
}

export function setSidechainRoute(p: Project, targetTrackId: string, route: SidechainRouteInput | null): MixerMutationResult {
  const target = findTrack(p, targetTrackId);
  if (!target) return fail('track-not-found');
  if (target.type === 'master') return fail('ineligible-track');
  const old = p.sidechains.find(r => r.targetTrackId === targetTrackId);
  if (!route) return result(p, old ? { sidechains: upsert(p.sidechains, old, null) } : undefined);
  const { sourceTrackId, amount, attackSeconds, releaseSeconds, enabled } = route;
  const error = sourceError(p, targetTrackId, sourceTrackId) ||
    (!old && newIdError(p, route.id, p.sidechains.length >= MAX_SIDECHAIN_ROUTES));
  if (error) return error;
  if (!within(amount, 0, 1) || !within(attackSeconds, .002, .05) ||
      !within(releaseSeconds, .03, .6) || typeof enabled !== 'boolean') return fail('invalid-value');
  if (old && old.sourceTrackId === sourceTrackId && old.amount === amount && old.enabled === enabled &&
      old.attackSeconds === attackSeconds && old.releaseSeconds === releaseSeconds) return result(p);
  return result(p, { sidechains: upsert(p.sidechains, old, { ...route, id: old?.id ?? route.id, targetTrackId }) });
}

export function setTrackFreezeRecord(p: Project, trackId: string, contentKeySha256: string | null): MixerMutationResult {
  const track = findTrack(p, trackId);
  if (!track) return fail('track-not-found');
  if (!canFreeze(track)) return fail('ineligible-track');
  const old = p.trackFreezes.find(r => r.trackId === trackId);
  if ((old?.contentKeySha256 ?? null) === contentKeySha256) return result(p);
  if (contentKeySha256 !== null && !SHA256_PATTERN.test(contentKeySha256)) return fail('invalid-value');
  if (!old && p.trackFreezes.length >= MAX_TRACK_FREEZES) return fail('limit');
  return result(p, { trackFreezes: upsert(p.trackFreezes, old, contentKeySha256 ? { trackId, contentKeySha256 } : null) });
}

export function setTrackSampler(p: Project, id: string, sampler: TrackSampler | null): MixerMutationResult {
  const track = findTrack(p, id);
  if (!track) return fail('track-not-found');
  if (track.type !== 'instrument') return fail('ineligible-track');
  if (sampler !== null) {
    if (!sampler?.loop || !sampler.envelope) return fail('invalid-value');
    const asset = p.audioAssets.find(a => a.id === sampler.audioAssetId);
    let invalid = false;
    validateSamplerFields(sampler, asset, 'sampler', () => { invalid = true; });
    if (invalid) return fail('invalid-value');
  }
  if (equalTrackSamplers(track.sampler, sampler ?? undefined)) return result(p);
  const { sampler: previous, ...rest } = track;
  const next = sampler ? { ...rest, sampler: structuredClone(sampler) } : rest;
  return result(p, { tracks: p.tracks.map(t => t === track ? next : t) });
}
