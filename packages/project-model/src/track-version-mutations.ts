import { pruneLostAssets } from './performance-mutations';
import type { Project, Clip } from './types';
import { validVersionText } from './validation';
import { MAX_TRACK_VERSION_SETS, MAX_VERSIONS_PER_TRACK, MAX_CLIPS_PER_TRACK } from './limits';
import { edit, reject, type IdOptions } from './v15-mutation';

function snapshot(clips: Clip[], next: (kind: string) => string) {
  if (clips.length > MAX_CLIPS_PER_TRACK) reject('invalid-clip-layout', 'クリップ数が上限を超えています。');
  const ids = new Map(clips.map(c => [c.id, next('clip')]));
  const copy = structuredClone(clips);
  for (const c of copy) {
    c.id = ids.get(c.id)!;
    if (c.aliasOf !== undefined) c.aliasOf = ids.get(c.aliasOf) ?? reject('invalid-clip-layout', 'リンク元がありません。');
    for (const n of c.notes ?? []) n.id = next('note');
    if (c.controlPoints) c.controlPoints = c.controlPoints.map(n => ({ ...n, id: next('control') }));
    for (const n of c.drumEvents ?? []) n.id = next('drum');
    for (const lane of c.automationLanes ?? []) {
      lane.id = next('region');
      for (const point of lane.points) point.id = next('point');
    }
  }
  return copy;
}

type Action = { kind: 'create'; name: string } | { kind: 'rename'; id: string; name: string }
  | { kind: 'switch' | 'remove'; id: string };
function change(p: Project, trackId: string, action: Action, ids?: IdOptions) {
  return edit<{trackId: string; versionId: string; activeVersionId: string | null}>(p, ids, next => {
    const track = p.tracks.find(t => t.id === trackId) ?? reject('track-not-found', 'トラックを選んでください。');
    if (!['instrument', 'audio', 'drum'].includes(track.type)) reject('ineligible-track', 'このトラックには版を保存できません。');
    const set = p.trackVersions.find(s => s.trackId === trackId);
    const versions = [...(set?.versions ?? [])];
    const versionId = action.kind === 'create' ? next('version') : action.id;
    const index = versions.findIndex(v => v.id === versionId);
    if (action.kind !== 'create' && index < 0) reject('version-not-found', '版を選び直してください。');
    const name = 'name' in action && typeof action.name === 'string' ? action.name.trim() : '';
    if ('name' in action && !validVersionText(name)) reject('invalid-name', '版名は1〜4096文字で入力してください。');
    let activeVersionId = set?.activeVersionId ?? versionId;
    let tracks = p.tracks;
    if (action.kind === 'create') {
      if (!set && p.trackVersions.length >= MAX_TRACK_VERSION_SETS) reject('version-set-limit', '保存先は128トラックまでです。');
      if (versions.length >= MAX_VERSIONS_PER_TRACK) reject('version-limit', '保存できる版は16個までです。');
      versions.push({ id: versionId, name, clips: snapshot(track.clips, next) });
      activeVersionId = versionId;
    } else if (action.kind === 'rename') {
      if (versions[index]!.name === name) return [p, { trackId, versionId, activeVersionId }];
      versions[index] = { ...versions[index]!, name };
    } else {
      if (action.kind === 'remove') versions.splice(index, 1);
      else {
        if (versionId === activeVersionId) return [p, { trackId, versionId, activeVersionId }];
        const old = versions.findIndex(v => v.id === activeVersionId);
        versions[old] = { ...versions[old]!, clips: structuredClone(track.clips) };
      }
      // Move the original IDs into the workspace to preserve deterministic drum seeds.
      if (versions.length && (action.kind === 'switch' || activeVersionId === versionId)) {
        const dest = Math.min(index, versions.length - 1);
        const version = versions[dest]!;
        activeVersionId = version.id;
        tracks = tracks.map(t => t === track ? { ...track, clips: structuredClone(version.clips) } : t);
        versions[dest] = { ...version, clips: snapshot(version.clips, next) };
      }
    }
    const trackVersions = [...p.trackVersions];
    trackVersions.splice(set ? trackVersions.indexOf(set) : trackVersions.length, set ? 1 : 0,
      ...(versions.length ? [{ trackId, activeVersionId, versions }] : []));
    return [pruneLostAssets(p, { ...p, tracks, trackVersions }), { trackId, versionId, activeVersionId: versions.length ? activeVersionId : null }];
  });
}
export const createTrackVersion = (p: Project, t: string, name: string, ids?: IdOptions) => change(p,t,{kind:'create', name},ids);
export const renameTrackVersion = (p: Project, t: string, id: string, name: string) => change(p,t,{kind:'rename', id, name});
export const switchTrackVersion = (p: Project, t: string, id: string, ids?: IdOptions) => change(p,t,{kind:'switch', id},ids);
export const removeTrackVersion = (p: Project, t: string, id: string, ids?: IdOptions) => change(p,t,{kind:'remove', id},ids);
