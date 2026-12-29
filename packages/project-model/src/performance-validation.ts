import type { Clip, LiveLoopCell, MidiTake, NoteEvent, Project } from './types';

export function validatePerformance(p: Project, mark: (id: string, path: string) => void,
  fail: (path: string, message: string) => void): void {
  const owners = new Map(p.tracks.map(t => [t.id, t.type]));
  const assets = new Map(p.audioAssets.map(a => [a.id, a]));
  const bindings = new Map<string, Set<string>>();
  p.expressionMaps.forEach((map, i) => {
    const path = `expressionMaps[${i}]`;
    mark(map.id, path + '.id');
    if (owners.get(map.trackId) !== 'instrument' || bindings.has(map.trackId)) {
      fail(path + '.trackId', 'Choose an instrument without another expression map.');
    }
    const ids = new Set<string>();
    bindings.set(map.trackId, ids);
    map.articulations.forEach((a, j) => {
      const at = path + `.articulations[${j}]`;
      mark(a.id, at + '.id');
      ids.add(a.id);
      if (a.shortName.length > 32) fail(at + '.shortName', 'Use a shorter label.');
      if ((a.ccNumber === undefined) !== (a.ccValue === undefined)) fail(at, 'Provide both controller number and value.');
    });
  });
  function binding(n: NoteEvent, owner: string, path: string) {
    if (n.expression && (!Object.keys(n.expression).length || owners.get(owner) !== 'instrument')) {
      fail(path + '.expression', 'Set at least one expression value on an instrument note.');
    }
    if (n.articulationId !== undefined && !bindings.get(owner)?.has(n.articulationId)) {
      fail(path + '.articulationId', 'This note references an articulation outside its track.');
    }
  }
  function clips(items: Clip[], owner: string, path: string) {
    items.forEach((clip, i) => clip.notes?.forEach((n, j) => binding(n, owner, path + `.clips[${i}].notes[${j}]`)));
  }
  p.tracks.forEach((t, i) => clips(t.clips, t.id, `tracks[${i}]`));
  p.trackVersions.forEach((set, i) => set.versions.forEach((v, j) =>
    clips(v.clips, set.trackId, `trackVersions[${i}].versions[${j}]`)));
  function payload(item: MidiTake | LiveLoopCell, owner: string, length: number, path: string) {
    mark(item.id, path + '.id');
    const kind = owners.get(owner);
    if ('notes' in item) {
      if (kind !== 'instrument') fail(path, 'Notes need an instrument track.');
      item.notes.forEach((n, i) => {
        const at = path + `.notes[${i}]`;
        mark(n.id, at + '.id');
        binding(n, owner, at);
        if (n.startBeat >= length || n.startBeat + n.durationBeats > length) fail(at, 'The note extends beyond the end.');
      });
      item.controlEvents?.forEach((c, i) => {
        const at = path + `.controlEvents[${i}]`;
        mark(c.id, at + '.id');
        if (c.beat > length || (c.control !== 'pitchBend' && c.value < 0)) fail(at, 'Check the controller time and value.');
      });
    } else if ('drumEvents' in item) {
      if (kind !== 'drum') fail(path, 'Drum hits need a drum track.');
      item.drumEvents.forEach((hit, i) => {
        const at = path + `.drumEvents[${i}]`;
        mark(hit.id, at + '.id');
        if (hit.beat >= length) fail(at + '.beat', 'The hit must start before the end.');
      });
    } else {
      const asset = assets.get(item.audioAssetId);
      const { sourceStartFrame: start, sourceFrameCount: count, fadeInFrames: up, fadeOutFrames: down } = item;
      if (kind !== 'audio' || !asset || (asset.availability === 'ready'
        ? count < 1 || start > asset.frameCount || count > asset.frameCount - start || up > count || down > count - up
        : start || count || up || down)) fail(path, 'Choose an audio range within the source recording.');
    }
  }
  const windows = new Set<string>();
  p.midiTakeFolders.forEach((folder, i) => {
    const path = `midiTakeFolders[${i}]`;
    mark(folder.id, path + '.id');
    const { trackId, startBeat, lengthBeats } = folder;
    const key = JSON.stringify([trackId, startBeat, lengthBeats]);
    if (windows.has(key) || startBeat + lengthBeats > p.lengthBeats) fail(path, 'Choose a unique take range within the song.');
    windows.add(key);
    const takes = new Set(folder.takes.map(t => t.id));
    folder.takes.forEach((t, j) => payload(t, trackId, lengthBeats, path + `.takes[${j}]`));
    let end = 0;
    let previous: string | undefined;
    folder.compSegments.forEach((s, j) => {
      const at = path + `.compSegments[${j}]`;
      mark(s.id, at + '.id');
      if (!takes.has(s.takeId) || previous === s.takeId || s.offsetBeats !== end || end >= lengthBeats) {
        fail(at, 'Join consecutive segments exactly and switch takes at each boundary.');
      }
      end = s.offsetBeats + s.lengthBeats;
      previous = s.takeId;
    });
    if (end !== lengthBeats) fail(path + '.compSegments', 'Cover the entire take range.');
  });
  const scenes = new Set<string>();
  const slots = new Set<string>();
  p.liveLoopGrid.scenes.forEach((s, i) => {
    const path = `liveLoopGrid.scenes[${i}]`;
    mark(s.id, path + '.id');
    scenes.add(s.id);
    if (s.color !== undefined && !/^#(?:[a-fA-F0-9]{3,4}|[a-fA-F0-9]{6}|[a-fA-F0-9]{8})$/.test(s.color)) {
      fail(path + '.color', 'Use a hexadecimal color.');
    }
  });
  p.liveLoopGrid.cells.forEach((cell, i) => {
    const path = `liveLoopGrid.cells[${i}]`;
    const key = JSON.stringify([cell.trackId, cell.sceneId]);
    if (!scenes.has(cell.sceneId) || slots.has(key)) fail(path + '.sceneId', 'Choose an empty slot in an existing scene.');
    slots.add(key);
    if (cell.lengthBeats > p.lengthBeats) fail(path + '.lengthBeats', 'The cell is longer than the song.');
    payload(cell, cell.trackId, cell.lengthBeats, path);
  });
}
