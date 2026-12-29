import { collectReferencedAudioAssetIds } from './mixer';
import type { Project, Track } from './types';
import type { TrackEntityIdKind } from './track-mutations';
import { edit, reject } from './v15-mutation';

export function pruneLostAssets(before: Project, after: Project): Project {
  const prior = collectReferencedAudioAssetIds(before);
  const kept = collectReferencedAudioAssetIds(after);
  return { ...after, audioAssets: after.audioAssets.filter(a => !prior.has(a.id) || kept.has(a.id)) };
}

function removeGridItem(p: Project, id: string, scene: boolean) {
  return edit(p, undefined, () => {
    const grid = p.liveLoopGrid;
    if (!(scene ? grid.scenes : grid.cells).some(item => item.id === id)) reject('invalid-project', '削除する項目が見つかりません。');
    const liveLoopGrid = {
      ...grid,
      scenes: scene ? grid.scenes.filter(s => s.id !== id) : grid.scenes,
      cells: grid.cells.filter(c => (scene ? c.sceneId : c.id) !== id),
    };
    return [pruneLostAssets(p, { ...p, liveLoopGrid }), { id }];
  });
}
export const deleteLiveLoopScene = (p: Project, id: string) => removeGridItem(p, id, true);
export const deleteLiveLoopCell = (p: Project, id: string) => removeGridItem(p, id, false);

export function clonePerformance(p: Project, owner: string, copy: Track, next: (kind: TrackEntityIdKind) => string) {
  const owned = <T extends { trackId: string }>(items: T[]) =>
    structuredClone(items.filter(i => i.trackId === owner)).map(i => ({ ...i, trackId: copy.id }));
  const maps = owned(p.expressionMaps);
  const folders = owned(p.midiTakeFolders);
  const cells = owned(p.liveLoopGrid.cells);
  const bindings = new Map<string, string>();
  for (const map of maps) {
    map.id = next('map');
    for (const a of map.articulations) {
      const id = next('articulation');
      bindings.set(a.id, id);
      a.id = id;
    }
  }
  for (const folder of folders) {
    folder.id = next('folder');
    const ids = new Map(folder.takes.map(t => [t.id, next('take')]));
    for (const t of folder.takes) t.id = ids.get(t.id)!;
    for (const s of folder.compSegments) {
      s.id = next('segment');
      s.takeId = ids.get(s.takeId)!;
    }
  }
  for (const c of cells) c.id = next('cell');
  for (const item of [...cells, ...folders.flatMap(f => f.takes)]) {
    if ('notes' in item) {
      for (const n of item.notes) n.id = next('note');
      if (item.controlEvents) item.controlEvents = item.controlEvents.map(c => ({ ...c, id: next('cc') }));
    } else if ('drumEvents' in item) {
      for (const h of item.drumEvents) h.id = next('drum');
    }
  }
  for (const item of [...copy.clips, ...cells, ...folders.flatMap(f => f.takes)]) {
    if ('notes' in item) for (const n of item.notes ?? []) {
      if (n.expression) n.expression = { ...n.expression };
      if (n.articulationId !== undefined) n.articulationId = bindings.get(n.articulationId)!;
    }
  }
  return {
    expressionMaps: [...p.expressionMaps, ...maps],
    midiTakeFolders: [...p.midiTakeFolders, ...folders],
    liveLoopGrid: { ...p.liveLoopGrid, cells: [...p.liveLoopGrid.cells, ...cells] },
  };
}
