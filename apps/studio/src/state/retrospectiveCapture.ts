// 今の演奏を拾う(移植 P43 後続 / 課題 16):
// 録音ボタンを押さずに PC 鍵盤または MIDI キーボードで弾いた直前の演奏を、
// メモリ内だけのリングバッファに保持し、ピアノロールの「ゆらぎ…」からクリップへ取り込む。
//
// 決めた規則:
// - 入力履歴はメモリ内だけで保持する。localStorage・プロジェクトファイル・外部通信へは一切保存・送信しない。
// - 直近 60 秒・最大 1024 イベントに収める。4 秒以上の無音で区切った「最後のフレーズ」を取り込む。
// - オーディオ録音中・MIDI 録音中・ステップ入力中はバッファへ積まない。
// - 取り込み先は現在開いている MIDI クリップ(リンク先なら元クリップ)。
//   再生ヘッドがクリップ内ならその位置、外ならクリップの先頭から置く。
// - 位置・長さは PPQ 480 の整数 tick。貼り付け(P33)と同じ事後確認(クリップ・曲の終わり、
//   同じ高さの音の重なり、予定イベントの多重集合一致、ループ周期の維持、プロジェクト検証、
//   イベント上限)を通らなければ全体を断り、曲もバッファもそのまま残す。
// - 取り込みは Undo 1 段。成功したらバッファを空にし、取り込んだ音を選択状態にする。

import { create } from 'zustand';
import {
  MAX_PERSISTED_EFFECTIVE_SCHEDULE_EVENTS,
  MAX_RUNTIME_SCHEDULE_EVENTS,
  PPQ,
  beatTick,
  beatToSecondsAt,
  compileMusicalTime,
  preflightScheduleEventBudget,
  resolveClipContent,
  secondsToBeatAt,
  validateProject,
  type Project,
} from '@cts/project-model';
import { getScalePitchClasses } from '@cts/theory-engine';
import { buildScheduleEvents } from '../audio/events';
import { publishAppEvent } from './appEvents';
import { uid } from './ids';
import type { ClipboardNote } from './noteClipboard';
import {
  commit,
  editLockReason,
  locateTarget,
  pasteNotesIntoProject,
  refuse,
  type NoteEditOutcome,
  type NoteEditResult,
} from './noteEditActions';
import { useStore } from './store';

/** メモリに保持する最大時間(ミリ秒)。 */
export const RECENT_WINDOW_MS = 60_000;
/** メモリに保持する最大イベント数(上限ありで肥大化しない)。 */
export const RECENT_MAX_EVENTS = 1024;
/** この時間以上の無音があれば別のフレーズとみなし、最後のフレーズだけを拾う。 */
export const PHRASE_GAP_MS = 4_000;

export type RecentPerformanceEvent = Readonly<{
  type: 'on' | 'off';
  key: string;
  pitch: number;
  velocity: number;
  timeMs: number;
}>;

type RecentPerformanceState = {
  events: readonly RecentPerformanceEvent[];
  hasNotes: boolean;
};

export const useRecentPerformance = create<RecentPerformanceState>(() => ({
  events: [],
  hasNotes: false,
}));

function defaultNowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function clampVelocity(velocity: number): number {
  if (!Number.isFinite(velocity)) return 90;
  return Math.max(1, Math.min(127, Math.round(velocity)));
}

function pruneEvents(events: readonly RecentPerformanceEvent[], nowMs: number): RecentPerformanceEvent[] {
  const cutoff = nowMs - RECENT_WINDOW_MS;
  // まだ離されていないキーの最初の on だけは窓より前でも残す。
  const openKeys = new Set<string>();
  for (const event of events) {
    if (event.type === 'on') openKeys.add(event.key);
    else openKeys.delete(event.key);
  }
  const latestOpenOnIndex = new Map<string, number>();
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]!;
    if (event.type === 'on' && openKeys.has(event.key) && !latestOpenOnIndex.has(event.key)) {
      latestOpenOnIndex.set(event.key, i);
    }
  }
  const kept = events.filter((event, index) => (
    event.timeMs >= cutoff || latestOpenOnIndex.get(event.key) === index
  ));
  return kept.length > RECENT_MAX_EVENTS ? kept.slice(kept.length - RECENT_MAX_EVENTS) : kept;
}

function hasAnyNoteOn(events: readonly RecentPerformanceEvent[]): boolean {
  return events.some((event) => event.type === 'on');
}

/** PC 鍵盤または MIDI キーボードのノートオンをメモリ内バッファへ記録する。 */
export function recordRecentNoteOn(
  key: string,
  pitch: number,
  velocity = 90,
  timeMs: number = defaultNowMs(),
): void {
  if (!key || !Number.isInteger(pitch) || pitch < 0 || pitch > 127 || !Number.isFinite(timeMs)) return;
  const current = useRecentPerformance.getState().events;
  const next = pruneEvents(
    [...current, { type: 'on', key, pitch, velocity: clampVelocity(velocity), timeMs }],
    timeMs,
  );
  useRecentPerformance.setState({ events: next, hasNotes: hasAnyNoteOn(next) });
}

/** PC 鍵盤または MIDI キーボードのノートオフをメモリ内バッファへ記録する。 */
export function recordRecentNoteOff(key: string, timeMs: number = defaultNowMs()): void {
  if (!key || !Number.isFinite(timeMs)) return;
  const current = useRecentPerformance.getState().events;
  // 対応する未終了の on があるときだけ off を積む。
  let openPitch: number | null = null;
  for (let i = current.length - 1; i >= 0; i -= 1) {
    const event = current[i]!;
    if (event.key !== key) continue;
    if (event.type === 'on') openPitch = event.pitch;
    break;
  }
  if (openPitch === null) return;
  const next = pruneEvents(
    [...current, { type: 'off', key, pitch: openPitch, velocity: 0, timeMs }],
    timeMs,
  );
  useRecentPerformance.setState({ events: next, hasNotes: hasAnyNoteOn(next) });
}

/** 指定接頭辞(省略時はすべて)の押しっぱなしキーをまとめて閉じる。 */
export function releaseAllRecentNotes(keyPrefix?: string, timeMs: number = defaultNowMs()): void {
  if (!Number.isFinite(timeMs)) return;
  const current = useRecentPerformance.getState().events;
  const open = new Map<string, number>();
  for (const event of current) {
    if (keyPrefix && !event.key.startsWith(keyPrefix)) continue;
    if (event.type === 'on') open.set(event.key, event.pitch);
    else open.delete(event.key);
  }
  if (open.size === 0) return;
  const releases: RecentPerformanceEvent[] = [];
  for (const [key, pitch] of open) {
    releases.push({ type: 'off', key, pitch, velocity: 0, timeMs });
  }
  const next = pruneEvents([...current, ...releases], timeMs);
  useRecentPerformance.setState({ events: next, hasNotes: hasAnyNoteOn(next) });
}

/** メモリ内の演奏履歴を空にする(曲の切り替え・取り込み成功後)。 */
export function clearRecentPerformance(): void {
  useRecentPerformance.setState({ events: [], hasNotes: false });
}

type TimedNote = Readonly<{
  pitch: number;
  velocity: number;
  startMs: number;
  endMs: number;
  order: number;
}>;

/**
 * 純粋関数: イベント列から直近フレーズを抽出し、アンカー位置のテンポマップを使って
 * 整数 tick のノート列へ変換する。内部で同じ高さが重なる場合は前の音を次の開始で切る。
 */
export function extractRecentPhraseNotes(
  events: readonly RecentPerformanceEvent[],
  project: Project,
  anchorAbsoluteBeat: number,
  nowMs: number,
): readonly ClipboardNote[] {
  if (events.length === 0 || !Number.isFinite(anchorAbsoluteBeat) || !Number.isFinite(nowMs)) return [];

  const held = new Map<string, { pitch: number; velocity: number; startMs: number; order: number }>();
  const completed: TimedNote[] = [];
  let order = 0;

  for (const event of events) {
    if (!Number.isFinite(event.timeMs)) continue;
    if (event.type === 'on') {
      if (!Number.isInteger(event.pitch) || event.pitch < 0 || event.pitch > 127) continue;
      const previous = held.get(event.key);
      if (previous) {
        completed.push({
          ...previous,
          endMs: Math.max(previous.startMs, event.timeMs),
        });
      }
      held.set(event.key, {
        pitch: event.pitch,
        velocity: clampVelocity(event.velocity),
        startMs: event.timeMs,
        order: order++,
      });
    } else {
      const previous = held.get(event.key);
      if (previous) {
        held.delete(event.key);
        completed.push({
          ...previous,
          endMs: Math.max(previous.startMs, event.timeMs),
        });
      }
    }
  }
  for (const stillHeld of held.values()) {
    completed.push({
      ...stillHeld,
      endMs: Math.max(stillHeld.startMs, nowMs),
    });
  }

  const cutoff = nowMs - RECENT_WINDOW_MS;
  const recent = completed
    .filter((note) => note.startMs >= cutoff && note.startMs <= nowMs)
    .sort((a, b) => a.startMs - b.startMs || a.order - b.order);

  if (recent.length === 0) return [];

  // PHRASE_GAP_MS 以上の無音で区切り、最後のフレーズだけを取り出す。
  let phraseStartIndex = 0;
  let phraseMaxEndMs = recent[0]!.endMs;
  for (let i = 1; i < recent.length; i += 1) {
    const note = recent[i]!;
    if (note.startMs - phraseMaxEndMs >= PHRASE_GAP_MS) {
      phraseStartIndex = i;
      phraseMaxEndMs = note.endMs;
    } else if (note.endMs > phraseMaxEndMs) {
      phraseMaxEndMs = note.endMs;
    }
  }
  const phrase = recent.slice(phraseStartIndex);
  const phraseOriginMs = phrase[0]!.startMs;

  let musicalTime;
  try {
    musicalTime = compileMusicalTime(project);
  } catch {
    return [];
  }
  const originSeconds = beatToSecondsAt(musicalTime, anchorAbsoluteBeat);
  const anchorTick = Math.round(anchorAbsoluteBeat * PPQ);

  const rawNotes: Array<{ pitch: number; velocity: number; offsetTicks: number; durationTicks: number; order: number }> = [];
  for (const note of phrase) {
    const startSec = originSeconds + Math.max(0, note.startMs - phraseOriginMs) / 1000;
    const endSec = originSeconds + Math.max(0, note.endMs - phraseOriginMs) / 1000;
    const startAbsTick = Math.round(secondsToBeatAt(musicalTime, startSec) * PPQ);
    const endAbsTick = Math.round(secondsToBeatAt(musicalTime, endSec) * PPQ);
    const offsetTicks = Math.max(0, startAbsTick - anchorTick);
    const durationTicks = Math.max(1, endAbsTick - startAbsTick);
    rawNotes.push({
      pitch: note.pitch,
      velocity: note.velocity,
      offsetTicks,
      durationTicks,
      order: note.order,
    });
  }

  // フレーズ内で同じ高さの音が重なる場合は前の音を次の開始位置で切る(同時押し重複は後ろを残す)。
  rawNotes.sort((a, b) => a.offsetTicks - b.offsetTicks || a.order - b.order);
  const resolved: Array<{ pitch: number; velocity: number; offsetTicks: number; durationTicks: number }> = [];
  const lastIndexByPitch = new Map<number, number>();
  for (const note of rawNotes) {
    const prevIdx = lastIndexByPitch.get(note.pitch);
    if (prevIdx !== undefined) {
      const prev = resolved[prevIdx]!;
      const prevEnd = prev.offsetTicks + prev.durationTicks;
      if (prevEnd > note.offsetTicks) {
        if (note.offsetTicks === prev.offsetTicks) {
          resolved[prevIdx] = {
            pitch: note.pitch,
            velocity: note.velocity,
            offsetTicks: note.offsetTicks,
            durationTicks: note.durationTicks,
          };
          continue;
        }
        prev.durationTicks = note.offsetTicks - prev.offsetTicks;
      }
    }
    lastIndexByPitch.set(note.pitch, resolved.length);
    resolved.push({
      pitch: note.pitch,
      velocity: note.velocity,
      offsetTicks: note.offsetTicks,
      durationTicks: note.durationTicks,
    });
  }

  return resolved;
}

function adaptPasteReason(reason: string): string {
  return reason
    .replaceAll('貼り付け・切り取り', '今の演奏の取り込み')
    .replaceAll('貼り付けると', '取り込むと')
    .replaceAll('貼り付ける', '取り込む')
    .replaceAll('貼り付けられません', '今の演奏を拾えませんでした');
}

/**
 * 純粋関数: 抽出したノート列をプロジェクト内の MIDI クリップへ取り込む。
 * クリップ境界・曲末・ループ周期・同音重複・予定イベント完全一致・プロジェクト検証・上限をすべて確認する。
 */
export function captureRecentNotesIntoProject(
  project: Project,
  clipId: string,
  anchorTicks: number,
  capturedNotes: readonly ClipboardNote[],
  makeId: () => string = () => uid('note'),
): NoteEditOutcome {
  if (capturedNotes.length === 0) {
    return refuse('拾える演奏がありません。PC 鍵盤か MIDI キーボードで弾いてから押してください。');
  }
  const outcome = pasteNotesIntoProject(
    project,
    clipId,
    { originTicks: 0, notes: capturedNotes },
    anchorTicks,
    makeId,
  );
  if (!outcome.ok) {
    return refuse(adaptPasteReason(outcome.reason));
  }
  const budget = preflightScheduleEventBudget(outcome.project, {
    limit: MAX_PERSISTED_EFFECTIVE_SCHEDULE_EVENTS,
    projection: 'resolved-stored',
  });
  if (!budget.ok) {
    return refuse('取り込むと曲全体の音の数が保存上限を超えるため、今の演奏を拾えませんでした。');
  }
  let runtimeCount: number;
  try {
    runtimeCount = buildScheduleEvents(outcome.project).length;
  } catch {
    return refuse('取り込むと再生の予定を組めなくなるため、今の演奏を拾えませんでした。曲はそのままです。');
  }
  if (runtimeCount > MAX_RUNTIME_SCHEDULE_EVENTS) {
    return refuse('取り込むと曲全体の音の数が再生できる上限を超えるため、今の演奏を拾えませんでした。');
  }
  if (!validateProject(outcome.project).ok) {
    return refuse('プロジェクトの内容を検証できないため、今の演奏を拾えませんでした。曲はそのままです。');
  }
  return {
    ...outcome,
    message: `直前の演奏から ${outcome.noteIds.length} 個の音を拾いました。`,
  };
}

/**
 * 直前に PC 鍵盤 / MIDI キーボードで弾いた演奏を、現在の MIDI クリップへ取り込む(Undo 1 段)。
 * 再生ヘッドがクリップ内ならその位置、外ならクリップの先頭へ置く。
 */
export function captureRecentPerformance(
  clipId: string,
  nowMs: number = defaultNowMs(),
): NoteEditResult {
  const locked = editLockReason('今の演奏の取り込み');
  if (locked) return refuse(locked);
  const state = useStore.getState();
  const snapshot = state.project;
  const track = snapshot.tracks.find((candidate) => candidate.clips.some((clip) => clip.id === clipId));
  const raw = track?.clips.find((clip) => clip.id === clipId);
  const placement = raw ? resolveClipContent(snapshot, raw) : null;
  if (!placement || placement.type !== 'midi') {
    return refuse('MIDI クリップを選んでから「今の演奏を拾う」を押してください。');
  }

  let anchorTicks = 0;
  const position = state.transport.positionBeat;
  if (Number.isFinite(position) && position >= placement.startBeat && position < placement.startBeat + placement.lengthBeats) {
    anchorTicks = Math.max(0, beatTick(position) - beatTick(placement.startBeat));
  }
  const anchorAbsoluteBeat = placement.startBeat + anchorTicks / PPQ;

  const events = useRecentPerformance.getState().events;
  const captured = extractRecentPhraseNotes(events, snapshot, anchorAbsoluteBeat, nowMs);
  const outcome = captureRecentNotesIntoProject(snapshot, clipId, anchorTicks, captured);
  const result = commit(outcome, snapshot, '今の演奏の取り込み');

  if (result.ok && result.changed && outcome.ok) {
    clearRecentPerformance();
    const project = useStore.getState().project;
    const afterTrack = project.tracks.find((candidate) => candidate.clips.some((clip) => clip.id === clipId));
    let scalePcs: number[] = [];
    try {
      scalePcs = getScalePitchClasses(project.key, project.scale);
    } catch {
      scalePcs = [];
    }
    const addedIds = new Set(outcome.noteIds);
    const owner = locateTarget(project, clipId);
    const addedNotes = typeof owner === 'string'
      ? []
      : (owner.owner.notes ?? []).filter((note) => addedIds.has(note.id));
    for (const note of addedNotes) {
      publishAppEvent({
        type: 'note.added',
        payload: {
          pitch: note.pitch,
          startBeat: note.startBeat,
          durationBeats: note.durationBeats,
          trackId: afterTrack?.id ?? '',
          trackName: afterTrack?.name ?? '',
          inScale: scalePcs.includes(((note.pitch % 12) + 12) % 12),
        },
      });
    }
  }
  return result;
}
