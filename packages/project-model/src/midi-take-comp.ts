import { findClip } from './clip-resolution';
import { isGrooveResolvedMode } from './groove-schedule';
import { collectProjectEntityIds } from './ids';
import { MAX_CLIPS_PER_TRACK, MAX_MIDI_CONTROL_POINTS_PER_CLIP, MIN_EVENT_DURATION_BEATS as MIN,
  MAX_PERSISTED_EFFECTIVE_SCHEDULE_EVENTS } from './limits';
import { resolveSustainedNotes, sortMidiControlPoints } from './midi-control';
import { compOnsets, compSwingGates, hasCompFlattenCollision, hasCompPackCollision, hasExactCompControls, midiCompInputs, type MidiCompInput } from './midi-comp-projection';
import { compileDrumStepProjector, compileMusicalTime, projectDrumStep } from './time';
import type { Clip, DrumLane, MidiCompSegment, MidiControlPoint, MidiTake, MidiTakeFolder, Project, Track } from './types';
import { edit, reject, type IdOptions } from './v15-mutation';
import { validVersionText } from './validation';

type Folder = { folderId: string };
type Take = Folder & { takeId: string };
type Window = Pick<Clip, 'trackId' | 'startBeat' | 'lengthBeats'>;
type Next = (kind: string) => string;

function locate(p: Project, { folderId }: Folder) {
  return p.midiTakeFolders.find(f => f.id === folderId) ?? reject('midi-folder-not-found', 'フォルダを選び直してください。');
}
function takeIn(f: MidiTakeFolder, id: string) {
  return f.takes.find(t => t.id === id) ?? reject('midi-take-not-found', 'テイクを選び直してください。');
}
function replace(p: Project, folder: MidiTakeFolder): Project {
  return { ...p, midiTakeFolders: p.midiTakeFolders.map(f => f.id === folder.id ? folder : f) };
}
function consume(p: Project, trackId: string, ids: Set<string>): Project {
  return { ...p, tracks: p.tracks.map(t => t.id !== trackId ? t : { ...t, clips: t.clips.filter(c => !ids.has(c.id)) }) };
}
function sameWindow(a: Window, b: Window) {
  return a.trackId === b.trackId && a.startBeat === b.startBeat && a.lengthBeats === b.lengthBeats;
}
function validBeat(n: number) {
  return Number.isFinite(n) && !Object.is(n, -0) && n >= 0;
}

export function isMidiTakeCandidate(track: Track, clip: Clip, window?: Window) {
  if (clip.trackId !== track.id || clip.loop || clip.aliasOf !== undefined || clip.automationLanes?.length ||
      track.clips.some(c => c.aliasOf === clip.id) || (window && !sameWindow(window, clip)) ||
      !validBeat(clip.startBeat) || !validBeat(clip.lengthBeats) || clip.lengthBeats < MIN || clip.lengthBeats > 8192) return false;
  if (track.type === 'instrument') return clip.type === 'midi' &&
    !clip.notes?.some(n => n.startBeat + n.durationBeats > clip.lengthBeats);
  const groove = clip.drumGroove;
  return track.type === 'drum' && clip.type === 'drum' &&
    (!groove || (groove.swing === 0 && groove.humanizeVelocity === 0 && groove.seed === 1));
}

function candidate(p: Project, id: string) {
  const { track, clip } = findClip(p, id) ?? reject('clip-not-found', 'クリップを選び直してください。');
  if (track.type !== 'instrument' && track.type !== 'drum') reject('ineligible-track', '楽器かドラムを選んでください。');
  if (!isMidiTakeCandidate(track, clip) || clip.startBeat + clip.lengthBeats > p.lengthBeats) {
    reject('ineligible-clip', '同じ範囲の独立したクリップを選んでください。ループや個別の効果は使えません。');
  }
  return clip;
}
function importTake(p: Project, clip: Clip, i: number): MidiTake {
  const common = { id: '', name: 'テイク ' + (i + 1) };
  if (clip.type === 'midi') return { ...common, notes: structuredClone(clip.notes ?? []),
    ...(clip.controlPoints && { controlEvents: structuredClone(clip.controlPoints) }) };
  const projector = compileDrumStepProjector(clip.stepsPerBar ?? 16, clip.startBeat, compileMusicalTime(p));
  return { ...common, drumEvents: (clip.drumEvents ?? []).map(({ stepIndex, ...hit }) => {
    const beat = projectDrumStep(projector, stepIndex).beat - clip.startBeat;
    if (!validBeat(beat) || beat >= clip.lengthBeats) reject('ineligible-clip', '範囲外のドラムを移動してください。');
    return { ...hit, beat, ...(clip.drumGroove && { probability: hit.probability ?? clip.drumGroove.probability }) };
  }) };
}
function checkCount(count: number) {
  if (count > 128) reject('midi-take-limit', 'テイクは128件までです。');
}
function mismatch(): never {
  return reject('clip-window-mismatch', 'トラックと開始位置、長さをそろえてください。');
}

export function groupMidiClipsIntoTakeFolder(p: Project, input: { clipIds: readonly string[]; preferredClipId?: string }, ids?: IdOptions) {
  return edit(p, ids, next => {
    const { clipIds, preferredClipId } = input;
    if (!Array.isArray(clipIds) || clipIds.length < 2 || new Set(clipIds).size !== clipIds.length ||
        (preferredClipId !== undefined && !clipIds.includes(preferredClipId))) {
      reject('invalid-clip-selection', '異なるクリップを2件以上選び、使うクリップを指定してください。');
    }
    checkCount(clipIds.length);
    const clips = clipIds.map(id => candidate(p, id));
    const first = clips[0]!;
    if (clips.some(c => !sameWindow(first, c))) mismatch();
    if (p.midiTakeFolders.some(f => sameWindow(first, f))) reject('midi-folder-window-conflict', 'この範囲のフォルダに追加してください。');
    if (p.midiTakeFolders.length >= 1024) reject('midi-folder-limit', 'フォルダは1024件までです。');
    const takes = clips.map((c,i) => importTake(p,c,i));
    const { trackId, startBeat, lengthBeats } = first;
    const preferredIndex = preferredClipId === undefined ? 0 : clipIds.indexOf(preferredClipId);
    const selected = new Set(clipIds);
    const resolved = isGrooveResolvedMode(p);
    if (resolved) {
      const track = p.tracks.find(t => t.id === trackId)!;
      const later = track.clips.slice(track.clips.indexOf(clips[preferredIndex]!) + 1).filter(c => !selected.has(c.id));
      const active: MidiTakeFolder = { id: '', trackId, startBeat, lengthBeats, takes: [takes[preferredIndex]!],
        compSegments: [{ id: '', takeId: '', offsetBeats: 0, lengthBeats }] };
      if (hasCompPackCollision(p, active, later)) {
        reject('midi-pack-onset-conflict', '選んでいないクリップと同時に鳴る音があり、まとめると再生が変わることがあります。重なるクリップも選ぶか、音の位置をずらしてください。');
      }
    }
    const folderId = next('folder');
    for (const take of takes) take.id = next('take');
    const takeIds = takes.map(t => t.id);
    const takeId = takeIds[preferredIndex]!;
    const folder = { id: folderId, trackId, startBeat, lengthBeats, takes,
      compSegments: [{ id: next('segment'), takeId, offsetBeats: 0, lengthBeats }] };
    // Ordinary clips play before existing folders, so preserve that order when packing.
    const midiTakeFolders = [folder, ...p.midiTakeFolders];
    return [{ ...consume(p, trackId, selected), midiTakeFolders },
      { folderId, takeIds, removedClipIds: clips.map(c => c.id) }];
  });
}

export function addMidiClipToTakeFolder(p: Project, input: Folder & { clipId: string }, ids?: IdOptions) {
  return edit(p, ids, next => {
    const f = locate(p, input), c = candidate(p, input.clipId);
    if (!sameWindow(f,c)) mismatch();
    checkCount(f.takes.length + 1);
    const take = importTake(p,c,f.takes.length);
    take.id = next('take');
    return [replace(consume(p,f.trackId,new Set([c.id])), { ...f, takes: [...f.takes, take] }),
      { folderId: f.id, takeId: take.id, removedClipId: c.id }];
  });
}

function duplicateControls(points: MidiControlPoint[], next: Next) {
  const groups = new Map<string, number[]>();
  const copy = points.map((point, index) => {
    const key = point.control + ':' + point.beat;
    const indices = groups.get(key) ?? [];
    indices.push(index);
    groups.set(key, indices);
    return { ...point, id: next('cc') };
  });
  for (const indices of groups.values()) {
    if (indices.length < 2) continue;
    const ordered = sortMidiControlPoints(indices.map(i => points[i]!));
    const fresh = indices.map(i => copy[i]!.id).sort((a,b) => a.localeCompare(b));
    // Distinct Unicode IDs can compare equal. In that case the evaluator
    // breaks ties by array order, so emit the group in evaluation order.
    const tied = fresh.some((id, i) => i > 0 && id.localeCompare(fresh[i - 1]!) === 0);
    const ids = new Map(ordered.map((point, i) => [point, fresh[i]!]));
    indices.forEach((index, i) => {
      const point = tied ? ordered[i]! : points[index]!;
      copy[index] = { ...point, id: ids.get(point)! };
    });
  }
  return copy;
}

export function duplicateMidiTake(p: Project, input: Take, ids?: IdOptions) {
  return edit(p, ids, next => {
    const f = locate(p,input), source = takeIn(f,input.takeId);
    checkCount(f.takes.length + 1);
    const copy = structuredClone(source);
    copy.id = next('take');
    copy.name += 'のコピー';
    if (!validVersionText(copy.name)) copy.name = 'テイク ' + (f.takes.length + 1);
    if ('notes' in copy) {
      for (const n of copy.notes) n.id = next('note');
      if (copy.controlEvents) copy.controlEvents = duplicateControls(copy.controlEvents, next);
    } else for (const hit of copy.drumEvents) hit.id = next('drum');
    return [replace(p, { ...f, takes: [...f.takes, copy] }), { folderId: f.id, takeId: copy.id }];
  });
}

function invalidRange(): never {
  return reject('invalid-comp-range', '切り替え位置が近すぎるか、範囲外です。');
}

function compRangeLength(start: number, end: number) {
  const length = end - start;
  // Subtraction can round below MIN even when adding MIN reaches the exact endpoint.
  return length > 0 && length < MIN && start + MIN === end ? MIN : length;
}

type Piece = { id: string; takeId: string; start: number; end: number };
function partition(p: Project, f: MidiTakeFolder, pieces: Piece[], next: Next) {
  if (pieces.length > 4096) reject('midi-segment-limit', '区間は4096件までです。');
  let edge = 0;
  const originals = new Map(f.compSegments.map(segment => [segment.id, segment]));
  const segments = pieces.map(({ id, takeId, start, end }, i): MidiCompSegment => {
    const original = originals.get(id);
    const lengthBeats = original?.offsetBeats === start && start + original.lengthBeats === end
      ? original.lengthBeats : compRangeLength(start, end);
    if (start !== edge || lengthBeats < MIN || start + lengthBeats !== end || pieces[i-1]?.takeId === takeId) invalidRange();
    edge = end;
    return { id, takeId, offsetBeats: start, lengthBeats };
  });
  if (edge !== f.lengthBeats) invalidRange();
  if (segments.length === f.compSegments.length && segments.every((s,i) => {
    const old = f.compSegments[i]!;
    return old.takeId === s.takeId && old.offsetBeats === s.offsetBeats && old.lengthBeats === s.lengthBeats;
  })) return p;
  for (const s of segments) if (!s.id) s.id = next('segment');
  return replace(p, { ...f, compSegments: segments });
}

function paint(p: Project, input: Take, range: { startBeat: number; endBeat: number } | undefined, ids?: IdOptions) {
  return edit(p, ids, next => {
    const f = locate(p,input), { takeId } = input;
    takeIn(f,takeId);
    const { startBeat: a, endBeat: b } = range ?? { startBeat: 0, endBeat: f.lengthBeats };
    if (!validBeat(a) || !validBeat(b) || b > f.lengthBeats || compRangeLength(a, b) < MIN) invalidRange();
    const pieces: Piece[] = [];
    function append(id: string, takeId: string, start: number, end: number) {
      const last = pieces.at(-1);
      if (last?.takeId === takeId) {
        last.end = end;
        last.id ||= id;
      } else pieces.push({ id, takeId, start, end });
    }
    for (const s of f.compSegments) {
      const l = s.offsetBeats, r = l + s.lengthBeats;
      if (r <= a || l >= b || s.takeId === takeId) append(s.id,s.takeId,l,r);
      else {
        if (l < a) append(s.id,s.takeId,l,a);
        append('',takeId,Math.max(l,a),Math.min(r,b));
        if (r > b) append(l < a ? '' : s.id,s.takeId,b,r);
      }
    }
    return [partition(p,f,pieces,next), { folderId: f.id, takeId }];
  });
}
export function paintMidiCompRange(p: Project, input: Take & { startBeat: number; endBeat: number }, ids?: IdOptions) {
  return paint(p,input,input,ids);
}
export function selectMidiTake(p: Project, input: Take, ids?: IdOptions) {
  return paint(p,input,undefined,ids);
}
export function moveMidiCompBoundary(p: Project, input: Folder & {
  leftSegmentId: string; rightSegmentId: string; offsetBeats: number;
}, ids?: IdOptions) {
  return edit(p, ids, next => {
    const f = locate(p,input), { leftSegmentId, rightSegmentId, offsetBeats } = input;
    const i = f.compSegments.findIndex(s => s.id === leftSegmentId);
    if (i < 0 || f.compSegments[i+1]?.id !== rightSegmentId) reject('midi-boundary-not-found', '境界を選び直してください。');
    if (!validBeat(offsetBeats)) invalidRange();
    const pieces = f.compSegments.map(s => ({ id: s.id, takeId: s.takeId, start: s.offsetBeats, end: s.offsetBeats + s.lengthBeats }));
    pieces[i]!.end = pieces[i+1]!.start = offsetBeats;
    return [partition(p,f,pieces,next), { folderId: f.id, leftSegmentId, rightSegmentId }];
  });
}

export function deleteUnusedMidiTake(p: Project, input: Take, ids?: IdOptions) {
  return edit(p, ids, () => {
    const f = locate(p,input), { takeId } = input;
    takeIn(f,takeId);
    if (f.compSegments.some(s => s.takeId === takeId)) reject('midi-take-in-use', '仕上がりに使うテイクは削除できません。');
    if (f.takes.length <= 2) reject('midi-take-minimum', 'テイクを2件以上残してください。');
    return [replace(p,{ ...f, takes: f.takes.filter(t => t.id !== takeId) }), { folderId: f.id, takeId }];
  });
}
function withoutFolder(p: Project, f: MidiTakeFolder) {
  return { ...p, midiTakeFolders: p.midiTakeFolders.filter(item => item !== f) };
}
export function deleteMidiTakeFolder(p: Project, input: Folder, ids?: IdOptions) {
  return edit(p, ids, () => {
    const f = locate(p,input);
    return [withoutFolder(p,f), { folderId: f.id, trackId: f.trackId }];
  });
}

function cannotFlatten(reason: string): never {
  return reject('midi-flatten-unrepresentable', reason + ' フォルダはそのままです。');
}

function flattenPlan(p: Project, f: MidiTakeFolder, track: Track) {
  const clips: Clip[] = [];
  const onsetsByLane = new Map<DrumLane | undefined, Set<number>>();
  const resolved = isGrooveResolvedMode(p);
  const inputs: MidiCompInput[] = [];
  const used = collectProjectEntityIds(p);
  const expressionMap = p.expressionMaps.find(map => map.trackId === track.id);
  const gateRatios = new Map(expressionMap?.articulations.map(art => [art.id, art.gateRatio ?? 1]));
  let count = 0;
  let hasControls = false;
  let exact = true;
  for (const input of midiCompInputs(f)) {
    const { clip, starts, endBeat } = input;
    count += clip.notes?.length ?? clip.drumEvents?.length ?? 0;
    if (count > MAX_PERSISTED_EFFECTIVE_SCHEDULE_EVENTS) reject('schedule-budget', '音の数が保存上限を超えています。');
    if (clip.notes && input.resolvedNotes) {
      const replay = resolveSustainedNotes(clip.notes, clip.controlPoints, clip.lengthBeats);
      if (replay.some((note, i) => note.durationBeats !== input.resolvedNotes![i]!.durationBeats)) {
        cannotFlatten('通常のクリップではペダルで伸びる音の長さが変わります。');
      }
    }
    clips.push(clip);
    if (clip.type === 'drum' && clips.length > MAX_CLIPS_PER_TRACK) reject('project-limit', 'クリップが多すぎます。');
    for (const { beat, event } of compOnsets(p,input)) {
      const lane = resolved && 'lane' in event ? event.lane : undefined;
      const onsets = onsetsByLane.get(lane) ?? new Set<number>();
      onsets.add(beat);
      onsetsByLane.set(lane, onsets);
    }
    if (clip.type === 'drum') {
      if (used.has(clip.id)) reject('duplicate-id', 'ドラムの識別子が重複しています。');
      used.add(clip.id);
    }
    if (clip.lengthBeats < MIN || clip.startBeat + clip.lengthBeats !== endBeat ||
        clip.notes?.some(n => clip.startBeat + n.startBeat !== starts.get(n.id) || n.startBeat + n.durationBeats > clip.lengthBeats)) {
      exact = false;
    }
    const controlCount = clip.controlPoints?.length ?? 0;
    if (controlCount > MAX_MIDI_CONTROL_POINTS_PER_CLIP) cannotFlatten('区間のコントロールが1024点を超えます。');
    hasControls ||= controlCount > 0;
    inputs.push(input);
  }
  const hasContent = count > 0 || hasControls;
  if (hasContent && exact) {
    const swingGates = count && resolved ? compSwingGates(p, track, f, inputs) : undefined;
    exact = inputs.every(input => hasExactCompControls(input, f.startBeat, p, gateRatios, swingGates));
  }
  if (hasContent && !exact) cannotFlatten('通常のクリップでは同じ拍位置や長さを保てません。');
  if (!hasContent) {
    clips.length = 0;
    clips.push({ id: '', trackId: f.trackId, startBeat: f.startBeat, lengthBeats: f.lengthBeats, loop: false,
      ...(track.type === 'drum' ? { type: 'drum', drumEvents: [] } : { type: 'midi', notes: [] }) });
  }
  if (track.clips.length + clips.length > MAX_CLIPS_PER_TRACK) reject('project-limit', 'クリップは1トラック1024件までです。');
  if (hasCompFlattenCollision(p, f, onsetsByLane)) cannotFlatten('重なるフォルダと同時に鳴る音の順番が変わります。');
  return clips;
}

export function flattenMidiTakeFolder(p: Project, input: Folder, ids?: IdOptions) {
  return edit(p, ids, next => {
    const f = locate(p,input), { trackId } = f;
    const track = p.tracks.find(t => t.id === trackId) ?? reject('track-not-found', 'トラックを選び直してください。');
    const clips = flattenPlan(p,f,track);
    for (const clip of clips) {
      if (clip.type === 'midi' || !clip.id) clip.id = next('clip');
      for (const note of clip.notes ?? []) note.id = next('note');
      if (clip.controlPoints) {
        const edges = duplicateControls(clip.controlPoints.filter(point => !point.id), next);
        let edge = 0;
        clip.controlPoints = clip.controlPoints.map(point => point.id ? point : edges[edge++]!);
      }
    }
    const flattenedTrack = { ...track, clips: [...track.clips, ...clips] };
    const tracks = p.tracks.map(t => t === track ? flattenedTrack : t);
    const flattened = { ...withoutFolder(p,f), tracks };
    return [flattened, { folderId: f.id, trackId, clipIds: clips.map(c => c.id) }];
  });
}
