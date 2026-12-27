// ピアノロールのノート操作(移植 P34 / wave5 US-015):
// レガート、スタッカート、連結、分割、移動、強さの変化、固定長、時間倍率、反転、ストラム。
//
// 決めた規則(P33 の規則 D1〜D3 をそのまま使う。noteEditActions.ts の先頭を参照):
// - どの操作も、選んだ音だけが対象で、Undo 1 段。理由つきで断るときは一部だけ反映しない。
// - 結果の位置・長さは整数 tick(PPQ 480)。目盛りに乗らない・長さ 0 以下・クリップや曲の外に
//   出る結果は、丸めたり切り詰めたりせず断る。
// - 同じ高さの音の重なりと「選んだ音以外は鳴り方が変わらない」ことは、P33 と同じ
//   scheduleProblem(buildScheduleEvents の多重集合で完全一致、スウィング込み)で確かめる。
// - ループするクリップでは、ループの周期(最後の音の終わり)が変わる操作は断る。
// - レガート(鳴る時間で定義): 長さ = 次に鳴り始める選んだ音(高さは問わない)の鳴り始め − 自分の鳴り始め
//   (スウィング込み、P20 の resolveGrooveNoteSpan)。いちばん後ろの音は変えない。
// - スタッカート: 長さを半分(STACCATO_RATIO)にする。tick で Math.round(0.5 は切り上げ、123 → 62)、最低 1 tick。
//   1 tick の音が 1 つでもあれば全体を断る。
// - 連結: 同じ高さで、鳴る区間(スウィング込み)が接する・重なる選んだ音だけを 1 つにする。長さ =
//   最後の終わりの鳴る時刻 − 最初の鳴り始め。いちばん早く鳴る音の id と強さを残す。
// - 分割: 再生ヘッドの位置(クリップ内の tick)で、またぐ選んだ音を 2 つにする。
//   ループするクリップは (再生ヘッド − クリップの始まり) mod 周期 の位置で元の音を分ける(全部の繰り返しが分かれる)。
//   どちらも 1 tick 以上。後半は同じ高さ・強さで、新しい id。
// - グリッド移動: 開始位置を「グリッド幅 × 段数」tick だけ動かす(長さ・高さは変えない)。
// - ベロシティランプ: 開始位置が最初の音の強さ from、最後の音の強さ to で、間は拍位置に比例して
//   直線的に変える(四捨五入、1〜127)。同じ位置から始まる音は同じ強さ。

import {
  MAX_EVENTS_PER_CLIP,
  PPQ,
  beatTick,
  midiClipNaturalPatternLength,
  resolveGrooveNoteSpan,
  type Clip,
  type GrooveNoteSpan,
  type NoteEvent,
  type Project,
} from '@cts/project-model';
import { uid } from './ids';
import {
  SOUND_CHANGED,
  clipDomainProblem,
  commit,
  editLockReason,
  exactTicks,
  locateTarget,
  noteName,
  pickNotes,
  refuse,
  scheduleProblem,
  withOwnerNotes,
  type EditTarget,
  type NoteEditOutcome,
  type NoteEditResult,
} from './noteEditActions';
import { useStore } from './store';

/** スタッカートで残す長さの割合。 */
export const STACCATO_RATIO = 0.5;
/** 1 回のグリッド移動で動かせる段数の上限。 */
export const MAX_NUDGE_STEPS = 64;

/** 別の編集(ドラッグなど)の途中は、その Undo 1 段に相乗りしない。P3A と同じ文。 */
const BUSY_REASON = 'ほかの操作が終わってから試してください。';
const OFF_GRID =
  '1/480 拍の目盛りに乗っていない音があるため、この操作はできません。先に「ゆらぎ…」のクオンタイズで位置をそろえてください。';
const TICK_EPSILON = 1e-9;
const LOOP_PERIOD_CHANGED = 'ループしているクリップでは、ループの長さ(最後の音の終わり)が変わる操作はできません。';

/** 元の音 id → 置き換え後の音(空 = 消す、1 つ = 変更、2 つ = 分割)。 */
type Plan = Readonly<{
  replace: ReadonlyMap<string, readonly NoteEvent[]>;
  message: (count: number) => string;
  unchanged: string;
}>;

type Build = (ordered: readonly NoteEvent[], target: EditTarget) => Plan | string;

function ticksOf(note: NoteEvent): { start: number; duration: number } | null {
  const start = exactTicks(note.startBeat);
  const duration = exactTicks(note.durationBeats);
  return start === null || duration === null ? null : { start, duration };
}

function placementOf(target: EditTarget, clipId: string): Clip {
  return target.placements.find((clip) => clip.id === clipId) ?? target.placements[0]!;
}

/** 実際に鳴る区間(スウィング込み、P20 の resolveGrooveNoteSpan)。鳴らない音は null。編集中の配置の 1 回目で数える。 */
function soundingSpan(project: Project, placement: Clip, note: NoteEvent): GrooveNoteSpan | null {
  return resolveGrooveNoteSpan(
    project,
    placement.startBeat + note.startBeat,
    note.durationBeats,
    placement.startBeat + placement.lengthBeats,
  );
}

const LOOP_SWING = 'ループしているクリップにスイングがかかっているため、この操作はできません。';

/**
 * ループするクリップで、スイングが選んだ音の鳴り始めを動かしているか。2 回目以降は鳴り方の関係が
 * 1 回目と変わるので、レガート・連結は断る(周ごとの計算はしない)。
 */
function loopSwingProblem(project: Project, target: EditTarget, placement: Clip, ordered: readonly NoteEvent[]): string | null {
  void placement;
  const period = midiClipNaturalPatternLength(target.owner.notes ?? []);
  // 1 回目だけでなく、ループするすべての配置の各周で鳴り始めが動くかを見る(周数は上限つき)。
  const MAX_PASSES = 4096;
  for (const clip of target.placements) {
    if (!clip.loop || !(period > 0)) continue;
    const passes = Math.min(MAX_PASSES, Math.ceil(clip.lengthBeats / period));
    for (let pass = 0; pass < passes; pass += 1) {
      for (const note of ordered) {
        const local = pass * period + note.startBeat;
        if (local >= clip.lengthBeats) continue;
        const span = resolveGrooveNoteSpan(
          project,
          clip.startBeat + local,
          note.durationBeats,
          clip.startBeat + clip.lengthBeats,
        );
        if (span === null || span.onsetTick !== beatTick(clip.startBeat + local)) return LOOP_SWING;
      }
    }
  }
  return null;
}

/** 変えた項目だけ整数 tick を求め、クリップ・曲の終わりに収まるか(tick で数える)確かめる。 */
function resultProblem(project: Project, target: EditTarget, original: NoteEvent | undefined, note: NoteEvent): string | null {
  if (!Number.isInteger(note.pitch) || note.pitch < 0 || note.pitch > 127
    || !Number.isInteger(note.velocity) || note.velocity < 1 || note.velocity > 127) {
    return '音の高さや強さが使える範囲を外れるため、取りやめました。どの音も変えていません。';
  }
  const startChanged = original === undefined || note.startBeat !== original.startBeat;
  const durationChanged = original === undefined || note.durationBeats !== original.durationBeats;
  if (!startChanged && !durationChanged) return null;
  const start = exactTicks(note.startBeat);
  const duration = exactTicks(note.durationBeats);
  if (start === null || duration === null) return OFF_GRID;
  if (start < 0) return 'クリップの先頭より前に出る音があるため、取りやめました。どの音も動かしていません。';
  if (duration < 1) return '長さが 1 ティック未満になる音があるため、取りやめました。どの音も変えていません。';
  const endTick = start + duration;
  for (const placement of target.placements) {
    if (endTick > Math.floor(placement.lengthBeats * PPQ + TICK_EPSILON)) {
      return 'クリップの終わりを超える音があるため、取りやめました(クリップの長さは変わりません)。';
    }
    if (placement.startBeat * PPQ + endTick > project.lengthBeats * PPQ + TICK_EPSILON) {
      return '曲の終わりを超える音があるため、取りやめました。先に曲を長くしてください。';
    }
  }
  return null;
}

function runTool(
  project: Project,
  clipId: string,
  noteIds: readonly string[],
  build: Build,
): NoteEditOutcome {
  const target = locateTarget(project, clipId);
  if (typeof target === 'string') return refuse(target);
  const domain = clipDomainProblem(target);
  if (domain !== null) return refuse(domain);
  const picked = pickNotes(target, noteIds);
  if (typeof picked === 'string') return refuse(picked);
  const pickedSet = new Set(picked);
  const ordered = (target.owner.notes ?? []).filter((note) => pickedSet.has(note));
  let plan: Plan | string;
  try {
    plan = build(ordered, target);
  } catch {
    return refuse(SOUND_CHANGED);
  }
  if (typeof plan === 'string') return refuse(plan);
  const selected = picked.map((note) => note.id);
  if (plan.replace.size === 0) return { ok: true, changed: false, project, noteIds: selected, message: plan.unchanged };

  const originals = new Map((target.owner.notes ?? []).map((note) => [note.id, note]));
  const addedIds = new Set<string>();
  for (const [id, notes] of plan.replace) {
    for (const note of notes) {
      const problem = resultProblem(project, target, note.id === id ? originals.get(id) : undefined, note);
      if (problem !== null) return refuse(problem);
      addedIds.add(note.id);
    }
  }
  const notes = (target.owner.notes ?? []).flatMap((note) => plan.replace.get(note.id) ?? [note]);
  if (notes.length > MAX_EVENTS_PER_CLIP) return refuse('このクリップの音の数が上限を超えるため、取りやめました。');
  if (target.placements.some((placement) => placement.loop)) {
    const before = midiClipNaturalPatternLength(target.owner.notes ?? []);
    const after = midiClipNaturalPatternLength(notes);
    // 周期のわずかな差でもクリップ末尾の繰り返し回数が変わり得る。
    if (before !== after) return refuse(LOOP_PERIOD_CHANGED);
  }
  const next = withOwnerNotes(project, target.owner.id, notes);
  const problem = scheduleProblem(project, next, target, new Set(plan.replace.keys()), addedIds, (pitch) =>
    `この操作をすると、このトラックで同じ高さの音(${noteName(pitch)})どうしが重なってしまうため、取りやめました。どの音も変えていません。`);
  if (problem !== null) return refuse(problem);
  const noteIdsAfter = selected.flatMap((id) => {
    const replaced = plan.replace.get(id);
    return replaced ? replaced.map((note) => note.id) : [id];
  });
  return { ok: true, changed: true, project: next, noteIds: noteIdsAfter, message: plan.message(plan.replace.size) };
}

// ---------------------------------------------------------------------------
// 純粋関数(Project を受け取って結果を返す)
// ---------------------------------------------------------------------------

/**
 * レガート(鳴る時間で定義): 選んだ音の長さを、「次に鳴り始める選んだ音の鳴り始め − 自分の鳴り始め」に
 * する(スウィング込み。高さは問わず、同じ鳴り始めの音は 1 つと数える)。鳴らない音があれば断る。
 */
export function legatoNotesInProject(project: Project, clipId: string, noteIds: readonly string[]): NoteEditOutcome {
  return runTool(project, clipId, noteIds, (ordered, target) => {
    const placement = placementOf(target, clipId);
    const loopSwing = loopSwingProblem(project, target, placement, ordered);
    if (loopSwing !== null) return loopSwing;
    const spans = ordered.map((note) => soundingSpan(project, placement, note));
    if (spans.some((span) => span === null)) return 'スウィングなどで鳴らない音が含まれるため、レガートはできません。';
    const onsets = [...new Set(spans.map((span) => span!.onsetTick))].sort((a, b) => a - b);
    const replace = new Map<string, readonly NoteEvent[]>();
    for (const [index, note] of ordered.entries()) {
      const own = spans[index]!.onsetTick;
      const next = onsets[onsets.indexOf(own) + 1];
      if (next === undefined) continue;
      const ticks = next - own;
      if (!Number.isSafeInteger(ticks) || ticks <= 0) return OFF_GRID;
      const durationBeats = ticks / PPQ;
      if (durationBeats !== note.durationBeats) replace.set(note.id, [{ ...note, durationBeats }]);
    }
    return {
      replace,
      message: (count) => `${count}個の音を、次の音の始まりまでのばしました(レガート)。`,
      unchanged: 'のばせる音はありませんでした。2 つ以上、始まりの違う音を選んでください。',
    };
  });
}

/** スタッカート: 長さを STACCATO_RATIO 倍に(tick に四捨五入して 0.5 は切り上げ)。1 tick の音が 1 つでもあれば全体を断る。 */
export function staccatoNotesInProject(project: Project, clipId: string, noteIds: readonly string[]): NoteEditOutcome {
  return runTool(project, clipId, noteIds, (ordered) => {
    const replace = new Map<string, readonly NoteEvent[]>();
    for (const note of ordered) {
      const ticks = Math.round(note.durationBeats * PPQ);
      if (!Number.isSafeInteger(ticks)) return SOUND_CHANGED;
      const shorter = Math.max(1, Math.round(ticks * STACCATO_RATIO));
      if (!(shorter < ticks)) {
        return '1 ティックしかない短い音は、これ以上短くできないため、取りやめました。どの音も変えていません。';
      }
      replace.set(note.id, [{ ...note, durationBeats: shorter / PPQ }]);
    }
    return {
      replace,
      message: (count) => `${count}個の音を短くしました(スタッカート)。`,
      unchanged: '',
    };
  });
}

/**
 * 連結: 同じ高さで、鳴る区間(スウィング込み)が接する・重なる選んだ音を 1 つにする。
 * 長さは「最後の終わりの鳴る時刻 − 最初の鳴り始め」。いちばん早く鳴る音の id と強さを残す。
 */
export function joinNotesInProject(project: Project, clipId: string, noteIds: readonly string[]): NoteEditOutcome {
  return runTool(project, clipId, noteIds, (ordered, target) => {
    const placement = placementOf(target, clipId);
    const loopSwing = loopSwingProblem(project, target, placement, ordered);
    if (loopSwing !== null) return loopSwing;
    type Entry = { note: NoteEvent; span: GrooveNoteSpan };
    const byPitch = new Map<number, Entry[]>();
    for (const note of ordered) {
      const span = soundingSpan(project, placement, note);
      if (span === null) continue;
      byPitch.set(note.pitch, [...(byPitch.get(note.pitch) ?? []), { note, span }]);
    }
    const replace = new Map<string, readonly NoteEvent[]>();
    for (const group of byPitch.values()) {
      group.sort((a, b) => a.span.onsetTick - b.span.onsetTick || (a.note.id < b.note.id ? -1 : a.note.id > b.note.id ? 1 : 0));
      let head = group[0]!;
      let end = head.span.endTick;
      let joined: string[] = [];
      const flush = (): void => {
        if (joined.length === 0) return;
        replace.set(head.note.id, [{ ...head.note, durationBeats: (end - head.span.onsetTick) / PPQ }]);
        for (const id of joined) replace.set(id, []);
        joined = [];
      };
      for (const entry of group.slice(1)) {
        if (entry.span.onsetTick <= end) {
          joined.push(entry.note.id);
          end = Math.max(end, entry.span.endTick);
        } else {
          flush();
          head = entry;
          end = entry.span.endTick;
        }
      }
      flush();
    }
    if (replace.size === 0) {
      return 'つなげられる音がありません。同じ高さで、鳴る時間が隣り合う(または重なる)音を 2 つ以上選んでください。';
    }
    const heads = [...replace.values()].filter((notes) => notes.length === 1).length;
    return {
      replace,
      message: () => `${replace.size}個の音を、${heads}個につなげました。`,
      unchanged: '',
    };
  });
}

/** 分割: クリップ内の tick `atTick` をまたぐ選んだ音を 2 つに。後半の id は `newId` で作る。 */
export function splitNotesInProject(
  project: Project,
  clipId: string,
  noteIds: readonly string[],
  atTick: number,
  newId: () => string = () => uid('note'),
): NoteEditOutcome {
  return runTool(project, clipId, noteIds, (ordered) => {
    if (typeof atTick !== 'number' || !Number.isSafeInteger(atTick) || atTick <= 0) {
      return '分ける位置がクリップの外です。再生ヘッドを、分けたい音の途中に置いてください。';
    }
    const info = ordered.map((note) => ({ note, ticks: ticksOf(note) }));
    if (info.some((entry) => entry.ticks === null)) return OFF_GRID;
    const replace = new Map<string, readonly NoteEvent[]>();
    for (const { note, ticks } of info) {
      const { start, duration } = ticks!;
      if (!(start < atTick && atTick < start + duration)) continue;
      replace.set(note.id, [
        { ...note, durationBeats: (atTick - start) / PPQ },
        { ...note, id: newId(), startBeat: atTick / PPQ, durationBeats: (start + duration - atTick) / PPQ },
      ]);
    }
    if (replace.size === 0) {
      return '再生ヘッドの位置にかかる、選んだ音がありません。再生ヘッドを音の途中に置いてください(音の始まりや終わりでは分けられません)。';
    }
    return {
      replace,
      message: (count) => `${count}個の音を、再生ヘッドの位置で 2 つに分けました。`,
      unchanged: '',
    };
  });
}

/** グリッド移動: 開始位置を `deltaTicks` だけ動かす(長さ・高さはそのまま)。 */
export function nudgeNotesInProject(
  project: Project,
  clipId: string,
  noteIds: readonly string[],
  deltaTicks: number,
): NoteEditOutcome {
  if (typeof deltaTicks !== 'number' || !Number.isSafeInteger(deltaTicks) || deltaTicks === 0) {
    return refuse('動かす量を指定してください。');
  }
  return runTool(project, clipId, noteIds, (ordered) => {
    const replace = new Map<string, readonly NoteEvent[]>();
    for (const note of ordered) {
      const start = exactTicks(note.startBeat);
      if (start === null) return OFF_GRID;
      replace.set(note.id, [{ ...note, startBeat: (start + deltaTicks) / PPQ }]);
    }
    return {
      replace,
      message: (count) => `${count}個の音を${deltaTicks < 0 ? '左(前)' : '右(後ろ)'}へ動かしました。`,
      unchanged: '',
    };
  });
}

/** ベロシティランプ: 最初の音の強さ `from` から最後の音の強さ `to` まで、拍位置に比例して直線的に。 */
export function rampVelocityInProject(
  project: Project,
  clipId: string,
  noteIds: readonly string[],
  from: number,
  to: number,
): NoteEditOutcome {
  const valid = (value: unknown): value is number =>
    typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 127;
  if (!valid(from) || !valid(to)) return refuse('強さは 1〜127 の整数で指定してください。');
  return runTool(project, clipId, noteIds, (ordered) => {
    const sorted = [...ordered].sort((a, b) =>
      a.startBeat - b.startBeat || a.pitch - b.pitch || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const first = sorted[0]!.startBeat;
    const span = sorted[sorted.length - 1]!.startBeat - first;
    const replace = new Map<string, readonly NoteEvent[]>();
    for (const note of sorted) {
      const fraction = span > 0 ? (note.startBeat - first) / span : 0;
      const velocity = Math.min(127, Math.max(1, Math.round(from + (to - from) * fraction)));
      if (velocity !== note.velocity) replace.set(note.id, [{ ...note, velocity }]);
    }
    return {
      replace,
      message: (count) => `${count}個の音の強さを、${from}から${to}へなめらかに変えました。`,
      unchanged: '強さは変わりませんでした。',
    };
  });
}

export function setFixedLengthInProject(
  project: Project, clipId: string, noteIds: readonly string[], lengthTicks: number,
): NoteEditOutcome {
  if (!Number.isSafeInteger(lengthTicks) || lengthTicks < 1) {
    return refuse('長さは 1 ティック以上の整数で指定してください。');
  }
  return runTool(project, clipId, noteIds, (ordered) => {
    const durationBeats = lengthTicks / PPQ;
    const replace = new Map<string, readonly NoteEvent[]>();
    for (const note of ordered) {
      if (note.durationBeats !== durationBeats) replace.set(note.id, [{ ...note, durationBeats }]);
    }
    return {
      replace,
      message: (count) => `${count}個の音を指定した長さにそろえました。`,
      unchanged: '選んだ音はすでに指定した長さです。',
    };
  });
}

export function scaleNoteTimeInProject(
  project: Project, clipId: string, noteIds: readonly string[], factor: 0.5 | 2,
): NoteEditOutcome {
  if (factor !== 0.5 && factor !== 2) return refuse('倍速か半速を選んでください。');
  return runTool(project, clipId, noteIds, (ordered) => {
    const info = ordered.map((note) => ({ note, ticks: ticksOf(note) }));
    if (info.some(({ ticks }) => ticks === null)) return OFF_GRID;
    const first = Math.min(...info.map(({ ticks }) => ticks!.start));
    const replace = new Map<string, readonly NoteEvent[]>();
    for (const { note, ticks } of info) {
      const start = first + (ticks!.start - first) * factor;
      const duration = ticks!.duration * factor;
      if (duration < 1) return '長さが 1 ティック未満になる音があるため、取りやめました。';
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(duration)) {
        return '音の位置や長さがティックの目盛りに合わなくなるため、取りやめました。';
      }
      replace.set(note.id, [{ ...note, startBeat: start / PPQ, durationBeats: duration / PPQ }]);
    }
    return {
      replace,
      message: (count) => `${count}個の音を${factor === 0.5 ? '倍速' : '半速'}にしました。`,
      unchanged: '',
    };
  });
}

export function reverseNotesInProject(project: Project, clipId: string, noteIds: readonly string[]): NoteEditOutcome {
  return runTool(project, clipId, noteIds, (ordered) => {
    const replace = new Map<string, readonly NoteEvent[]>();
    if (ordered.length > 1) {
      const info = ordered.map((note) => ({ note, ticks: ticksOf(note) }));
      if (info.some(({ ticks }) => ticks === null)) return OFF_GRID;
      const first = Math.min(...info.map(({ ticks }) => ticks!.start));
      const lastEnd = Math.max(...info.map(({ ticks }) => ticks!.start + ticks!.duration));
      for (const { note, ticks } of info) {
        const startBeat = (first + (lastEnd - (ticks!.start + ticks!.duration))) / PPQ;
        if (startBeat !== note.startBeat) replace.set(note.id, [{ ...note, startBeat }]);
      }
    }
    return {
      replace,
      message: (count) => `${count}個の音の並びを反転しました。`,
      unchanged: '並びは変わりませんでした。始まりや終わりが異なる音を選んでください。',
    };
  });
}

export function invertNotesPitchInProject(project: Project, clipId: string, noteIds: readonly string[]): NoteEditOutcome {
  return runTool(project, clipId, noteIds, (ordered) => {
    const pitches = ordered.map((note) => note.pitch);
    const pitchSum = Math.min(...pitches) + Math.max(...pitches);
    const replace = new Map<string, readonly NoteEvent[]>();
    for (const note of ordered) {
      const pitch = pitchSum - note.pitch;
      if (pitch !== note.pitch) replace.set(note.id, [{ ...note, pitch }]);
    }
    return {
      replace,
      message: (count) => `${count}個の音の高さを反転しました。`,
      unchanged: '選んだ音はすべて同じ高さです。高さの異なる音を選んでください。',
    };
  });
}

export function strumNotesInProject(
  project: Project, clipId: string, noteIds: readonly string[], stepTicks: number, direction: 'up' | 'down',
): NoteEditOutcome {
  if (!Number.isInteger(stepTicks) || stepTicks < 1 || stepTicks > 120) {
    return refuse('ずれ幅は 1〜120 ティックの整数で指定してください。');
  }
  if (direction !== 'up' && direction !== 'down') return refuse('ずらす方向を選んでください。');
  return runTool(project, clipId, noteIds, (ordered) => {
    const groups = new Map<number, NoteEvent[]>();
    for (const note of ordered) {
      const start = exactTicks(note.startBeat);
      if (start === null) return OFF_GRID;
      const group = groups.get(start);
      if (group) group.push(note);
      else groups.set(start, [note]);
    }
    const replace = new Map<string, readonly NoteEvent[]>();
    const order = direction === 'up' ? 1 : -1;
    for (const [start, group] of groups) {
      if (group.length < 2) continue;
      group.sort((a, b) => order * (a.pitch - b.pitch));
      for (const [index, note] of group.entries()) {
        const duration = exactTicks(note.durationBeats);
        if (duration === null) return OFF_GRID;
        const offset = index * stepTicks;
        if (duration - offset < 1) return 'ずらすと短すぎる音があります。ずれ幅を小さくしてください。';
        if (offset === 0) continue;
        replace.set(note.id, [{
          ...note, startBeat: (start + offset) / PPQ, durationBeats: (duration - offset) / PPQ,
        }]);
      }
    }
    if (replace.size === 0) return '同じ位置から始まる音を 2 つ以上選んでください。';
    return {
      replace,
      message: (count) => `${count}個の音の始まりをずらしました。`,
      unchanged: '',
    };
  });
}

// ---------------------------------------------------------------------------
// 店(store)への反映。どれも Undo 1 段。録音中は断る。
// ---------------------------------------------------------------------------

function run(verb: string, make: (snapshot: Project) => NoteEditOutcome): NoteEditResult {
  const locked = editLockReason(verb);
  if (locked) return refuse(locked);
  if (useStore.getState().isProjectTransactionOpen()) return refuse(BUSY_REASON);
  const snapshot = useStore.getState().project;
  return commit(make(snapshot), snapshot, verb);
}

export function legatoSelectedNotes(clipId: string, noteIds: readonly string[]): NoteEditResult {
  return run('レガート', (project) => legatoNotesInProject(project, clipId, noteIds));
}

export function staccatoSelectedNotes(clipId: string, noteIds: readonly string[]): NoteEditResult {
  return run('スタッカート', (project) => staccatoNotesInProject(project, clipId, noteIds));
}

export function joinSelectedNotes(clipId: string, noteIds: readonly string[]): NoteEditResult {
  return run('連結', (project) => joinNotesInProject(project, clipId, noteIds));
}

/** 再生ヘッドの、クリップ内の tick。クリップの外なら断る理由の文。 */
export function playheadTickInClip(project: Project, clipId: string, positionBeat: number): number | string {
  const target = locateTarget(project, clipId);
  if (typeof target === 'string') return target;
  const placement = target.placements.find((clip) => clip.id === clipId) ?? target.placements[0]!;
  let local = beatTick(positionBeat) - beatTick(placement.startBeat);
  if (!Number.isFinite(positionBeat) || !Number.isSafeInteger(local) || local <= 0 || local >= beatTick(placement.lengthBeats)) {
    return '再生ヘッドがクリップの外にあります。分けたい音の途中に再生ヘッドを置いてください。';
  }
  // ループするクリップは、再生ヘッドをループ 1 周の中の位置に直す((再生ヘッド − クリップの始まり) mod 周期)。
  const period = beatTick(midiClipNaturalPatternLength(target.owner.notes ?? []));
  if (placement.loop && period > 0) local %= period;
  if (local <= 0) return '再生ヘッドがループの頭にあります。分けたい音の途中に再生ヘッドを置いてください。';
  return local;
}

export function splitSelectedNotesAtPlayhead(clipId: string, noteIds: readonly string[]): NoteEditResult {
  return run('分割', (project) => {
    const at = playheadTickInClip(project, clipId, useStore.getState().transport.positionBeat);
    return typeof at === 'string' ? refuse(at) : splitNotesInProject(project, clipId, noteIds, at);
  });
}

/** `gridSteps` 段(負は前)だけ、`snapBeats`(グリッド幅。整数 tick のものだけ)ずつ動かす。 */
export function nudgeSelectedNotes(
  clipId: string,
  noteIds: readonly string[],
  gridSteps: number,
  snapBeats: number,
): NoteEditResult {
  if (typeof gridSteps !== 'number' || !Number.isInteger(gridSteps) || gridSteps === 0 || Math.abs(gridSteps) > MAX_NUDGE_STEPS) {
    return refuse('動かす量を指定してください。');
  }
  const snapTicks = exactTicks(snapBeats);
  if (snapTicks === null || snapTicks < 1) return refuse('グリッドを正しく選んでください。');
  return run('移動', (project) => nudgeNotesInProject(project, clipId, noteIds, gridSteps * snapTicks));
}

export function rampSelectedVelocity(clipId: string, noteIds: readonly string[], from: number, to: number): NoteEditResult {
  return run('強さの編集', (project) => rampVelocityInProject(project, clipId, noteIds, from, to));
}

export function setSelectedNotesFixedLength(clipId: string, noteIds: readonly string[], lengthBeats: number): NoteEditResult {
  return run('長さの変更', (project) =>
    setFixedLengthInProject(project, clipId, noteIds, exactTicks(lengthBeats) ?? 0));
}

export function scaleSelectedNotesTime(clipId: string, noteIds: readonly string[], factor: 0.5 | 2): NoteEditResult {
  return run('倍速・半速への変更', (project) => scaleNoteTimeInProject(project, clipId, noteIds, factor));
}

export function reverseSelectedNotes(clipId: string, noteIds: readonly string[]): NoteEditResult {
  return run('並びの反転', (project) => reverseNotesInProject(project, clipId, noteIds));
}

export function invertSelectedNotesPitch(clipId: string, noteIds: readonly string[]): NoteEditResult {
  return run('高さの反転', (project) => invertNotesPitchInProject(project, clipId, noteIds));
}

export function strumSelectedNotes(
  clipId: string, noteIds: readonly string[], stepTicks: number, direction: 'up' | 'down',
): NoteEditResult {
  return run('ストラム', (project) => strumNotesInProject(project, clipId, noteIds, stepTicks, direction));
}
