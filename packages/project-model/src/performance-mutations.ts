import { collectReferencedAudioAssetIds } from './mixer';
import { findClip, clipContentOwnerId } from './clip-content';
import { validVersionText } from './validation';
import type { IdOptions } from './v15-mutation';
import type { Articulation, NoteEvent, NoteExpression, Project, Track } from './types';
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

export type ArticulationValues = Omit<Articulation, 'id'>;
export type CreateExpressionMapInput = { trackId: string; name: string; articulations?: readonly ArticulationValues[] };
export type DeleteExpressionMapInput = { trackId: string; mapId: string };
export type DeleteArticulationInput = DeleteExpressionMapInput & { articulationId: string };
export type UpsertArticulationInput = DeleteExpressionMapInput & { articulationId?: string; values: ArticulationValues };
export type NotePerformancePatch = {
  articulationId?: string | null;
  expression?: { [K in keyof NoteExpression]?: number | null } | null;
};
export type SetNotesPerformanceInput = { clipId: string; noteIds: readonly string[]; patch: NotePerformancePatch };

function instrument(p: Project, id: string) {
  const track = p.tracks.find(t => t.id === id);
  if (!track) reject('track-not-found', 'トラックを選び直してください。');
  if (track.type !== 'instrument') reject('ineligible-track', '楽器トラックを選んでください。');
  return track;
}

function ownedMap(p: Project, { trackId, mapId }: DeleteExpressionMapInput) {
  instrument(p, trackId);
  return p.expressionMaps.find(m => m.trackId === trackId && m.id === mapId)
    ?? reject('expression-map-not-found', 'このトラックの奏法マップを選び直してください。');
}

function missingArticulation(): never {
  reject('articulation-not-found', 'このトラックにある奏法を選び直してください。');
}

function invalid(): never {
  reject('invalid-value', '奏法やノート表現の項目と値の範囲を確認してください。');
}

function checkFields(value: object, allowed: readonly string[]) {
  if (!value || typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) invalid();
  const keys = Reflect.ownKeys(value);
  if (!keys.length) invalid();
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    if (typeof key !== 'string' || !allowed.includes(key) || !descriptor.enumerable || descriptor.value === undefined) invalid();
  }
}

function checkText(value: string) {
  if (typeof value !== 'string' || !validVersionText(value) || /\p{Cc}/u.test(value)) {
    reject('invalid-name', '名前と略称には制御文字を含まない文字を入力してください。');
  }
}

function numeric(value: number, min: number, max: number, integer = false) {
  if (!Number.isFinite(value) || Object.is(value, -0) || value < min || value > max || (integer && !Number.isInteger(value))) invalid();
}

const artFields = ['name', 'shortName', 'keyswitchPitch', 'ccNumber', 'ccValue',
  'velocityOffset', 'gateRatio', 'attackScale', 'releaseScale'] as const;

function checkValues(v: ArticulationValues) {
  checkFields(v, artFields);
  checkText(v.name);
  checkText(v.shortName);
  if (v.shortName.length > 32 || (v.ccNumber === undefined) !== (v.ccValue === undefined)) invalid();
  for (const n of [v.keyswitchPitch, v.ccNumber, v.ccValue]) if (n !== undefined) numeric(n, 0, 127, true);
  if (v.velocityOffset !== undefined) numeric(v.velocityOffset, -126, 126, true);
  for (const n of [v.attackScale, v.releaseScale, v.gateRatio]) if (n !== undefined) numeric(n, 0.125, 4);
}

function checkCount(count: number) {
  if (count > 128) reject('project-limit', '奏法またはマップを128件以内にしてください。');
}

export function createExpressionMap(p: Project, input: CreateExpressionMapInput, ids?: IdOptions) {
  return edit(p, ids, next => {
    checkFields(input, ['trackId', 'name', 'articulations']);
    const { trackId, name, articulations = [] } = input;
    instrument(p, trackId);
    if (p.expressionMaps.some(m => m.trackId === trackId)) reject('expression-map-exists', '既存の奏法マップを編集してください。');
    checkText(name);
    if (!Array.isArray(articulations)) invalid();
    checkCount(p.expressionMaps.length + 1);
    checkCount(articulations.length);
    for (const v of articulations) checkValues(v);
    const mapId = next('map');
    const rows: Articulation[] = articulations.map(v => ({ ...v, id: next('articulation') }));
    const map = { id: mapId, name, trackId, articulations: rows };
    return [{ ...p, expressionMaps: [...p.expressionMaps, map] }, { mapId }];
  });
}

export function upsertArticulation(p: Project, input: UpsertArticulationInput, ids?: IdOptions) {
  return edit(p, ids, next => {
    checkFields(input, ['trackId', 'mapId', 'articulationId', 'values']);
    const map = ownedMap(p, input);
    const prior = map.articulations.find(a => a.id === input.articulationId);
    if (!prior && input.articulationId !== undefined) missingArticulation();
    if (!prior) checkCount(map.articulations.length + 1);
    checkValues(input.values);
    const articulationId = prior?.id ?? next('articulation');
    const row = { ...input.values, id: articulationId };
    if (prior) {
      for (const key of ['keyswitchPitch', 'ccNumber', 'ccValue'] as const) {
        if (prior[key] !== undefined) row[key] = prior[key];
      }
      if (artFields.every(k => prior[k] === row[k])) return [p, { articulationId }];
    }
    const articulations = prior ? map.articulations.map(a => a === prior ? row : a) : [...map.articulations, row];
    return [{ ...p, expressionMaps: p.expressionMaps.map(m => m === map ? { ...map, articulations } : m) }, { articulationId }];
  });
}

function removeBindings(p: Project, input: DeleteExpressionMapInput | DeleteArticulationInput, wholeMap: boolean) {
  return edit(p, undefined, () => {
    checkFields(input, wholeMap ? ['trackId', 'mapId'] : ['trackId', 'mapId', 'articulationId']);
    const single = 'articulationId' in input ? input.articulationId : undefined;
    if (!wholeMap && typeof single !== 'string') invalid();
    const map = ownedMap(p, input);
    const ids = new Set(map.articulations.filter(a => wholeMap || a.id === single).map(a => a.id));
    if (!wholeMap && !ids.size) missingArticulation();
    let clearedCount = 0;
    function clear<T extends object>(item: T): T {
      if (!('notes' in item) || !Array.isArray(item.notes)) return item;
      const before = clearedCount;
      const notes = item.notes.map((note: NoteEvent) => {
        if (note.articulationId === undefined || !ids.has(note.articulationId)) return note;
        clearedCount++;
        const { articulationId: _removed, ...rest } = note;
        return rest;
      });
      return before === clearedCount ? item : { ...item, notes };
    }
    const owns = (item: { trackId: string }) => item.trackId === map.trackId;
    const candidate: Project = {
      ...p,
      expressionMaps: wholeMap ? p.expressionMaps.filter(m => m !== map)
        : p.expressionMaps.map(m => m === map ? { ...m, articulations: m.articulations.filter(a => !ids.has(a.id)) } : m),
      tracks: p.tracks.map(t => t.id === map.trackId ? { ...t, clips: t.clips.map(clear) } : t),
      trackVersions: p.trackVersions.map(s => owns(s) ? {
        ...s, versions: s.versions.map(v => ({ ...v, clips: v.clips.map(clear) })),
      } : s),
      midiTakeFolders: p.midiTakeFolders.map(f => owns(f) ? { ...f, takes: f.takes.map(clear) } : f),
      liveLoopGrid: { ...p.liveLoopGrid, cells: p.liveLoopGrid.cells.map(c => owns(c) ? clear(c) : c) },
    };
    return [candidate, { clearedCount }];
  });
}

export const deleteExpressionMap = (p: Project, input: DeleteExpressionMapInput) => removeBindings(p, input, true);
export const deleteArticulation = (p: Project, input: DeleteArticulationInput) => removeBindings(p, input, false);

const expressionKeys = ['pitchBendCents', 'timbre', 'pressure'] as const;

export function setNotesPerformance(p: Project, input: SetNotesPerformanceInput) {
  return edit(p, undefined, () => {
    checkFields(input, ['clipId', 'noteIds', 'patch']);
    const { clipId, noteIds, patch } = input;
    const id = clipContentOwnerId(p, clipId);
    const owner = id && findClip(p, id);
    if (!owner) reject('clip-not-found', 'クリップを選び直してください。');
    const { track, clip } = owner;
    instrument(p, track.id);
    if (clip.type !== 'midi') reject('ineligible-clip', 'MIDIクリップを選んでください。');
    if (!Array.isArray(noteIds) || noteIds.some(n => typeof n !== 'string')) invalid();
    checkFields(patch, ['articulationId', 'expression']);
    const { articulationId, expression } = patch;
    if (articulationId != null) {
      if (typeof articulationId !== 'string') invalid();
      if (!p.expressionMaps.find(m => m.trackId === track.id)?.articulations.some(a => a.id === articulationId)) missingArticulation();
    }
    if (expression != null) {
      checkFields(expression, expressionKeys);
      for (const key of expressionKeys) {
        const value = expression[key];
        if (value == null) continue;
        if (key === 'pitchBendCents') numeric(value, -4800, 4800);
        else numeric(value, 0, 1);
      }
    }
    const pending = new Set(noteIds);
    let changed = false;
    const notes = (clip.notes ?? []).map(note => {
      if (!pending.delete(note.id)) return note;
      const updated = { ...note };
      if (articulationId === null) delete updated.articulationId;
      else if (articulationId !== undefined) updated.articulationId = articulationId;
      if (expression === null) delete updated.expression;
      else if (expression) {
        const values = { ...note.expression };
        for (const k of expressionKeys) {
          const value = expression[k];
          if (value === null) delete values[k];
          else if (value !== undefined) values[k] = value;
        }
        if (Object.keys(values).length) updated.expression = values;
        else delete updated.expression;
      }
      if (updated.articulationId === note.articulationId && expressionKeys.every(k => updated.expression?.[k] === note.expression?.[k])) return note;
      changed = true;
      return updated;
    });
    if (pending.size) reject('note-not-found', '編集する音を選び直してください。');
    if (!changed) return [p, {}];
    const clips = track.clips.map(c => c === clip ? { ...c, notes } : c);
    return [{ ...p, tracks: p.tracks.map(t => t === track ? { ...t, clips } : t) }, {}];
  });
}
