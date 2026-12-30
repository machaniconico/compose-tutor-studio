import { clipContentOwnerId, findClip, resolveClipSource } from './clip-resolution';
import { MAX_MIDI_CONTROL_POINTS_PER_CLIP, MIN_EVENT_DURATION_BEATS } from './limits';
import { copyLoopControls } from './live-loop-projection';
import { pruneLostAssets } from './performance-mutations';
import { compileDrumStepProjector, compileMusicalTime, projectDrumStep } from './time';
import type { AudioClip, LaunchQuantize, LiveLoopCell, LiveLoopGrid, LiveLoopScene, Project } from './types';
import { edit, reject, type IdOptions } from './v15-mutation';
import { MAX_EVENTS_PER_CLIP, MAX_PROJECT_TIMELINE_BEATS, validVersionText } from './validation';

type SceneSettings = { name?: string; color?: string | null; launchQuantize?: LaunchQuantize };
type Audio = Extract<LiveLoopCell, { audioAssetId: string }>;
type AudioSettings = Pick<
  Audio,
  'sourceStartFrame' | 'sourceFrameCount' | 'gainDb' | 'fadeInFrames' | 'fadeOutFrames'
>;
export type LiveLoopSettings = Partial<AudioSettings> & {
  loop?: boolean;
  lengthBeats?: number;
  launchQuantize?: LaunchQuantize | null;
};
type Payload<T> = T extends LiveLoopCell ? Omit<T, 'id'> : never;
export type LiveLoopCellInput = Payload<LiveLoopCell>;

function grid(p: Project, patch: Partial<LiveLoopGrid>) {
  return { ...p, liveLoopGrid: { ...p.liveLoopGrid, ...patch } };
}
function scene(p: Project, id: string) {
  return p.liveLoopGrid.scenes.find((s) => s.id === id) ?? reject('scene-not-found', 'シーンを選び直してください。');
}
function cell(p: Project, id: string) {
  return p.liveLoopGrid.cells.find((c) => c.id === id) ?? reject('cell-not-found', 'セルを選び直してください。');
}
export function liveLoopQuantize(p: Project, c: LiveLoopCell) {
  return c.launchQuantize ?? scene(p, c.sceneId).launchQuantize;
}
export function setLiveLoopDefault(p: Project, defaultLaunchQuantize: LaunchQuantize) {
  return edit(p, undefined, () => [
    defaultLaunchQuantize === p.liveLoopGrid.defaultLaunchQuantize ? p : grid(p, { defaultLaunchQuantize }),
    {},
  ]);
}
function style(s: LiveLoopScene, patch: SceneSettings) {
  const result = {
    id: s.id,
    name: patch.name ?? s.name,
    launchQuantize: patch.launchQuantize ?? s.launchQuantize,
    color: patch.color === null ? undefined : (patch.color ?? s.color),
  };
  if (!validVersionText(result.name)) reject('invalid-name', 'シーン名を入力してください。');
  if (result.color === undefined) delete result.color;
  return result;
}
export function addLiveLoopScene(p: Project, input: SceneSettings & { name: string }, ids?: IdOptions) {
  return edit(p, ids, (next) => {
    const { scenes, defaultLaunchQuantize } = p.liveLoopGrid;
    if (scenes.length >= 64) reject('grid-limit', 'シーンは64件までです。');
    const id = next('scene');
    return [
      grid(p, { scenes: [...scenes, style({ id, name: input.name, launchQuantize: defaultLaunchQuantize }, input)] }),
      { id },
    ];
  });
}
export function updateLiveLoopScene(p: Project, id: string, patch: SceneSettings) {
  return edit(p, undefined, () => {
    const old = scene(p, id),
      s = style(old, patch);
    return [
      old.name === s.name && old.color === s.color && old.launchQuantize === s.launchQuantize
        ? p
        : grid(p, { scenes: p.liveLoopGrid.scenes.map((x) => (x === old ? s : x)) }),
      { id },
    ];
  });
}
export function reorderLiveLoopScene(p: Project, id: string, index: number) {
  return edit(p, undefined, () => {
    const s = scene(p, id),
      scenes = [...p.liveLoopGrid.scenes];
    if (!Number.isInteger(index) || !scenes[index]) reject('invalid-value', '移動先を選び直してください。');
    if (scenes[index] === s) return [p, { id }];
    scenes.splice(scenes.indexOf(s), 1);
    scenes.splice(index, 0, s);
    return [grid(p, { scenes }), { id }];
  });
}

function validate(p: Project, c: LiveLoopCellInput, except?: string) {
  scene(p, c.sceneId);
  const track =
    p.tracks.find((t) => t.id === c.trackId) ?? reject('track-not-found', 'トラックを選び直してください。');
  if (p.liveLoopGrid.cells.some((x) => x.trackId === c.trackId && x.sceneId === c.sceneId && x.id !== except))
    reject('slot-occupied', '空きセルを選ぶか、置き換えてください。');
  if (!except && p.liveLoopGrid.cells.length >= 512) reject('grid-limit', 'セルは512件までです。');
  if (track.type !== ('notes' in c ? 'instrument' : 'drumEvents' in c ? 'drum' : 'audio'))
    reject('ineligible-track', '素材に合ったトラックを選んでください。');
  const n = c.lengthBeats;
  if (!(n >= MIN_EVENT_DURATION_BEATS && n <= Math.min(MAX_PROJECT_TIMELINE_BEATS, p.lengthBeats)))
    reject('invalid-cell', '曲の長さまでの範囲で、1/960拍以上にしてください。');
  if ('audioAssetId' in c) {
    const asset = p.audioAssets.find((a) => a.id === c.audioAssetId);
    const { sourceStartFrame: a, sourceFrameCount: b, fadeInFrames: u, fadeOutFrames: d } = c;
    if (
      !asset ||
      ![a, b, u, d].every((v) => Number.isSafeInteger(v) && v >= 0) ||
      (asset.availability === 'ready' ? b < 1 || a + b > asset.frameCount || u + d > b : a || b || u || d)
    )
      reject('invalid-audio-range', '素材の範囲内で再生位置、長さとフェードを設定してください。');
  } else {
    if (
      ('notes' in c ? c.notes : c.drumEvents).length > MAX_EVENTS_PER_CLIP ||
      ('notes' in c && (c.controlEvents?.length ?? 0) > MAX_MIDI_CONTROL_POINTS_PER_CLIP)
    )
      reject('grid-limit', '音は2万件、コントローラーは1024件までです。');
    if (
      'notes' in c
        ? c.notes.some((x) => x.startBeat + x.durationBeats > n) || c.controlEvents?.some((x) => x.beat > n)
        : c.drumEvents.some((x) => x.beat >= n)
    )
      reject('invalid-cell', '音が切れます。長さを戻すか、セルを置き換えてください。');
  }
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const aPrototype = Object.getPrototypeOf(a);
  const bPrototype = Object.getPrototypeOf(b);
  if (aPrototype !== null && aPrototype !== Object.prototype) return false;
  if (bPrototype !== null && bPrototype !== Object.prototype) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  return [...keys].every((key) =>
    deepEqual(Object.hasOwn(left, key) ? left[key] : undefined, Object.hasOwn(right, key) ? right[key] : undefined),
  );
}

function rekeyCellEvents(c: LiveLoopCell, next: (kind: string) => string): LiveLoopCell {
  if ('notes' in c) {
    const notes = c.notes.map((n) => ({ ...n, id: next('note') }));
    return c.controlEvents ? { ...c, notes, controlEvents: copyLoopControls(c.controlEvents, next) } : { ...c, notes };
  }
  if ('drumEvents' in c) return { ...c, drumEvents: c.drumEvents.map((h) => ({ ...h, id: next('hit') })) };
  return c;
}

function comparableCell(c: LiveLoopCell): LiveLoopCell {
  // Event IDs are generated on copy. Use stable IDs while preserving the
  // order of simultaneous controls, whose precedence depends on lexical ID order.
  let index = 0;
  return rekeyCellEvents(c, () => String(index++).padStart(5, '0'));
}

function write(
  p: Project,
  input: LiveLoopCellInput,
  next: (kind: string) => string,
  replaceId?: string,
): [Project, { id: string }] {
  const old = replaceId === undefined ? undefined : cell(p, replaceId);
  if (old && (old.trackId !== input.trackId || old.sceneId !== input.sceneId))
    reject('ineligible-track', '同じトラックの同じ位置を選んでください。');
  validate(p, input, replaceId);
  if (old && deepEqual(comparableCell({ ...input, id: old.id }), comparableCell(old))) return [p, { id: old.id }];
  const id = next('cell');
  const c = rekeyCellEvents({ ...structuredClone(input), id }, next);
  const cells = p.liveLoopGrid.cells;
  const result = grid(p, { cells: old ? cells.map((x) => (x === old ? c : x)) : [...cells, c] });
  return [old && 'audioAssetId' in old ? pruneLostAssets(p, result) : result, { id }];
}
export function createLiveLoopCell(p: Project, input: LiveLoopCellInput, ids?: IdOptions) {
  return edit(p, ids, (next) => write(p, input, next));
}
export function replaceLiveLoopCell(p: Project, id: string, input: LiveLoopCellInput, ids?: IdOptions) {
  return edit(p, ids, (next) => write(p, input, next, id));
}
export function duplicateLiveLoopCell(p: Project, id: string, sceneId: string, ids?: IdOptions) {
  return edit(p, ids, (next) => write(p, { ...cell(p, id), sceneId }, next));
}
function change(p: Project, id: string, patch: LiveLoopSettings & { sceneId?: string }) {
  return edit(p, undefined, () => {
    const old = cell(p, id);
    const allowed = ['sceneId', 'loop', 'lengthBeats', 'launchQuantize'];
    if ('audioAssetId' in old)
      allowed.push('gainDb', 'sourceStartFrame', 'sourceFrameCount', 'fadeInFrames', 'fadeOutFrames');
    if (Object.keys(patch).some((k) => !allowed.includes(k))) reject('invalid-cell', '音声セルを選んでください。');
    const c = {
      ...old,
      ...patch,
      launchQuantize: patch.launchQuantize === null ? undefined : (patch.launchQuantize ?? old.launchQuantize),
    };
    if (c.launchQuantize === undefined) delete c.launchQuantize;
    validate(p, c, id);
    return [
      Object.keys(patch).every((k) => Reflect.get(old, k) === Reflect.get(c, k))
        ? p
        : grid(p, { cells: p.liveLoopGrid.cells.map((x) => (x === old ? c : x)) }),
      { id },
    ];
  });
}
export const moveLiveLoopCell = (p: Project, id: string, sceneId: string) => change(p, id, { sceneId });
export const updateLiveLoopCell = (p: Project, id: string, patch: LiveLoopSettings) => change(p, id, patch);

type Destination = { sceneId: string; replaceId?: string; loop?: boolean };
export function addLiveLoopAudio(
  p: Project,
  input: Destination & { trackId: string; audioAssetId: string; lengthBeats: number },
  ids?: IdOptions,
) {
  return edit(p, ids, (next) => {
    const { replaceId, ...slot } = input;
    const asset = p.audioAssets.find((a) => a.id === slot.audioAssetId && a.availability === 'ready');
    if (asset?.availability !== 'ready') reject('invalid-source', '読み込み済みの音声を選んでください。');
    return write(
      p,
      {
        ...slot,
        loop: slot.loop ?? true,
        sourceStartFrame: 0,
        sourceFrameCount: asset.frameCount,
        fadeInFrames: 0,
        fadeOutFrames: 0,
        gainDb: 0,
      },
      next,
      replaceId,
    );
  });
}
export function copyClipToLiveLoop(p: Project, input: Destination & { clipId: string }, ids?: IdOptions) {
  return edit(p, ids, (next) => {
    const { clip, track } = findClip(p, input.clipId) ?? reject('clip-not-found', 'クリップを選び直してください。');
    const s = resolveClipSource(p, clip);
    if (
      !s ||
      s.id !== clipContentOwnerId(p, clip.id) ||
      clip.loop ||
      s.audioWarp ||
      s.automationLanes?.length ||
      clip.automationLanes?.length
    )
      reject('ineligible-clip', 'ループ、ワープ、クリップ内の自動調整がない素材を選んでください。');
    const base = {
      trackId: track.id,
      sceneId: input.sceneId,
      loop: input.loop ?? true,
      lengthBeats: clip.lengthBeats,
    };
    if (s.type === 'midi')
      return write(
        p,
        { ...base, notes: s.notes ?? [], ...(s.controlPoints && { controlEvents: s.controlPoints }) },
        next,
        input.replaceId,
      );
    if (s.type === 'drum') {
      const g = s.drumGroove;
      if (g && (g.swing || g.humanizeVelocity || g.seed !== 1))
        reject('ineligible-clip', 'ドラムの個別の揺れを解除してください。');
      const projector = compileDrumStepProjector(s.stepsPerBar ?? 16, clip.startBeat, compileMusicalTime(p));
      const drumEvents = (s.drumEvents ?? []).map(({ stepIndex, ...h }) => ({
        ...h,
        beat: projectDrumStep(projector, stepIndex).beat - clip.startBeat,
        ...(g && { probability: h.probability ?? g.probability }),
      }));
      return write(p, { ...base, drumEvents }, next, input.replaceId);
    }
    if (s.type !== 'audio') reject('ineligible-clip', '音のあるクリップを選んでください。');
    const { audioAssetId, sourceStartFrame, sourceFrameCount, fadeInFrames, fadeOutFrames, gainDb } = s as AudioClip;
    return write(
      p,
      { ...base, audioAssetId, sourceStartFrame, sourceFrameCount, fadeInFrames, fadeOutFrames, gainDb },
      next,
      input.replaceId,
    );
  });
}
