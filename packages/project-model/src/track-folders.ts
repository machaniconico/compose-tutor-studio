import { makeId } from './ids';
import type { Project } from './types';

export type TrackFolder = Readonly<{
  id: string;
  name: string;
  color?: string;
  trackIds: readonly string[];
  collapsed: boolean;
}>;

/** Create a validated Track Folder containing only existing non-master tracks. */
export function createTrackFolder(
  project: Project,
  name: string,
  trackIds: readonly string[],
  color?: string,
): TrackFolder | null {
  const trimmed = name.trim();
  if (!trimmed) return null;
  const nonMasterIds = new Set(
    project.tracks.filter((t) => t.type !== 'master').map((t) => t.id),
  );
  const validTrackIds = Array.from(new Set(trackIds.filter((id) => nonMasterIds.has(id))));
  if (validTrackIds.length === 0) return null;
  return {
    id: makeId('folder'),
    name: trimmed,
    ...(color ? { color } : {}),
    trackIds: validTrackIds,
    collapsed: false,
  };
}

/** Toggle a folder's collapsed UI state immutably. */
export function toggleTrackFolderCollapsed(folder: TrackFolder): TrackFolder {
  return { ...folder, collapsed: !folder.collapsed };
}

/** Add a non-master track to a folder without duplicates. */
export function addTrackToFolder(
  project: Project,
  folder: TrackFolder,
  trackId: string,
): TrackFolder {
  const track = project.tracks.find((t) => t.id === trackId && t.type !== 'master');
  if (!track || folder.trackIds.includes(trackId)) return folder;
  return { ...folder, trackIds: [...folder.trackIds, trackId] };
}

/** Remove a track from a folder. */
export function removeTrackFromFolder(folder: TrackFolder, trackId: string): TrackFolder {
  if (!folder.trackIds.includes(trackId)) return folder;
  return { ...folder, trackIds: folder.trackIds.filter((id) => id !== trackId) };
}

/** Prune deleted or master track IDs from a folder list. */
export function reconcileTrackFolders(
  project: Project,
  folders: readonly TrackFolder[],
): TrackFolder[] {
  const validIds = new Set(project.tracks.filter((t) => t.type !== 'master').map((t) => t.id));
  return folders
    .map((folder) => ({
      ...folder,
      trackIds: folder.trackIds.filter((id) => validIds.has(id)),
    }))
    .filter((folder) => folder.trackIds.length > 0);
}

/** Apply group Mute or Solo across every member track of a folder in one immutable update. */
export function setFolderTracksMixFlag(
  project: Project,
  folder: TrackFolder,
  flag: 'mute' | 'solo',
  value: boolean,
): Project {
  const memberIds = new Set(folder.trackIds);
  let changed = false;
  const tracks = project.tracks.map((track) => {
    if (!memberIds.has(track.id) || track.type === 'master') return track;
    if (track[flag] === value) return track;
    changed = true;
    return { ...track, [flag]: value };
  });
  return changed ? { ...project, tracks } : project;
}
