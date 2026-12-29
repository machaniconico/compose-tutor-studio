import type { Clip, Project } from './types';

// A per-realm nonce prevents persisted ids from repeating after an app reload;
// the counter keeps ids unique and cheap within the current realm.

let _counter = 0;

function createRealmNonce(): string {
  try {
    if (typeof globalThis.crypto?.randomUUID === 'function') {
      return globalThis.crypto.randomUUID().replaceAll('-', '');
    }
  } catch {
    // Fall through for restricted runtimes.
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
}

const _realmNonce = createRealmNonce();

/**
 * Return a unique id of the form `<prefix>-<realm nonce>-<counter>`.
 */
export function makeId(prefix = 'id'): string {
  _counter += 1;
  return `${prefix}-${_realmNonce}-${_counter.toString(36)}`;
}

/** Reset only the counter (for deterministic tests in the current realm). */
export function _resetIdCounter(): void {
  _counter = 0;
}

/** Reserve the global ID namespace before allocating any new entity. */
export function collectProjectEntityIds(project: Project): Set<string> {
  const ids = new Set<string>([project.id]);
  for (const event of project.tempoMap) ids.add(event.id);
  for (const event of project.timeSignatureMap) ids.add(event.id);
  for (const asset of project.audioAssets) ids.add(asset.id);
  for (const folder of project.audioTakeFolders) {
    ids.add(folder.id);
    for (const take of folder.takes) ids.add(take.id);
    for (const segment of folder.compSegments) ids.add(segment.id);
  }
  for (const lane of project.automationLanes) {
    ids.add(lane.id);
    for (const point of lane.points) ids.add(point.id);
  }
  for (const track of project.tracks) {
    ids.add(track.id);
    for (const effect of track.effects) ids.add(effect.id);
  }
  const collectClips = (clips: Clip[]) => {
    for (const clip of clips) {
      for (const lane of clip.automationLanes ?? []) {
        ids.add(lane.id);
        for (const point of lane.points) ids.add(point.id);
      }
      ids.add(clip.id);
      for (const note of clip.notes ?? []) ids.add(note.id);
      for (const point of clip.controlPoints ?? []) ids.add(point.id);
      for (const event of clip.drumEvents ?? []) ids.add(event.id);
    }
  };
  for (const track of project.tracks) collectClips(track.clips);
  for (const set of project.trackVersions) {
    for (const version of set.versions) {
      ids.add(version.id);
      collectClips(version.clips);
    }
  }
  for (const map of project.expressionMaps) {
    ids.add(map.id);
    for (const a of map.articulations) ids.add(a.id);
  }
  for (const scene of project.liveLoopGrid.scenes) ids.add(scene.id);
  for (const f of project.midiTakeFolders) {
    ids.add(f.id);
    for (const s of f.compSegments) ids.add(s.id);
  }
  for (const item of [...project.liveLoopGrid.cells, ...project.midiTakeFolders.flatMap(f => f.takes)]) {
    ids.add(item.id);
    if ('notes' in item) {
      for (const n of item.notes) ids.add(n.id);
      for (const c of item.controlEvents ?? []) ids.add(c.id);
    } else if ('drumEvents' in item) for (const h of item.drumEvents) ids.add(h.id);
  }
  for (const route of project.modulationRoutes) ids.add(route.id);
  for (const chord of project.chordTrack) ids.add(chord.id);
  for (const section of project.sections) ids.add(section.id);
  for (const group of project.vcaGroups) ids.add(group.id);
  for (const route of project.sidechains) ids.add(route.id);
  for (const send of project.audioRouting.sends) ids.add(send.id);
  return ids;
}
