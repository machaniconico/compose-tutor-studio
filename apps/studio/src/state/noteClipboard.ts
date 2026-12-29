// ピアノロールのノート用クリップボード(アプリ内だけ)。
//
// OS のクリップボードは権限が要るので使わない。中身は音の高さ・強さ・長さ・奏法と、
// いちばん早い音からの相対位置(整数 tick)だけで、プロジェクトやクリップ、
// ノートの ID は持たない。だから別の曲を開いても、そのまま貼り付けられる。

import type { NoteEvent, NoteExpression } from '@cts/project-model';
import { useSyncExternalStore } from 'react';

type NotePerformance = Pick<NoteEvent, 'expression' | 'articulationId'>;

export function copyNotePerformance(note: NotePerformance): NotePerformance {
  return {
    ...('expression' in note ? { expression: structuredClone(note.expression) } : {}),
    ...('articulationId' in note ? { articulationId: note.articulationId } : {}),
  };
}

/**
 * 外から渡されたオブジェクトを、getter を実行せずに浅く写す。
 * own property に accessor(getter/setter)が 1 つでもあれば `null`。
 */
export function copyDataProperties<T extends object>(input: T): T | null {
  for (const key of Reflect.ownKeys(input)) {
    const own = Object.getOwnPropertyDescriptor(input, key);
    if (!own || !('value' in own)) return null;
  }
  // すべて値だけのプロパティだと確かめたので、spread しても外のコードは動かない。
  return { ...input };
}

/** v16 の契約で許す表情の値の範囲。 */
const EXPRESSION_RANGES: Readonly<Record<keyof NoteExpression, readonly [number, number]>> = {
  pitchBendCents: [-4800, 4800],
  timbre: [0, 1],
  pressure: [0, 1],
};

/**
 * 外から渡された `note.expression` を、getter を実行せずに新しいオブジェクトへ写す。
 * キーがなければ `undefined`、許可キーと数値だけの plain object でなければ `null`。
 * 数値の範囲はここでは見ない(`isExpressionInRange` かプロジェクトの検証で見る)。
 */
export function readNoteExpression(note: object): NoteExpression | null | undefined {
  const own = Object.getOwnPropertyDescriptor(note, 'expression');
  if (!own) return undefined;
  const source: unknown = own.value;
  if (typeof source !== 'object' || source === null) return null;
  const prototype: unknown = Object.getPrototypeOf(source);
  if (prototype !== Object.prototype && prototype !== null) return null;
  const copy: NoteExpression = {};
  for (const key of Reflect.ownKeys(source)) {
    if (typeof key !== 'string' || !Object.hasOwn(EXPRESSION_RANGES, key)) return null;
    // accessor の descriptor は value を持たないので、getter もここで断る。
    const value: unknown = Object.getOwnPropertyDescriptor(source, key)?.value;
    if (typeof value !== 'number') return null;
    copy[key as keyof NoteExpression] = value;
  }
  return copy;
}

/** 1 つ以上の値を持ち、どれも範囲内の有限数(`-0` は不可)か。 */
export function isExpressionInRange(expression: NoteExpression): boolean {
  const entries = Object.entries(expression) as Array<[keyof NoteExpression, number]>;
  return entries.length > 0 && entries.every(([key, value]) => {
    const [low, high] = EXPRESSION_RANGES[key];
    return value >= low && value <= high && !Object.is(value, -0);
  });
}

/** キーの順番は無視し、キーの有無と値(`-0` と `0` も区別)で比べる。 */
export function sameNoteExpression(a: NoteExpression | undefined, b: NoteExpression | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const keys = Object.keys(a) as Array<keyof NoteExpression>;
  return keys.length === Object.keys(b).length
    && keys.every((key) => Object.hasOwn(b, key) && Object.is(a[key], b[key]));
}

export type ClipboardNote = Readonly<NotePerformance & {
  pitch: number;
  /** いちばん早い音の開始からの位置(整数 tick、PPQ 480)。 */
  offsetTicks: number;
  durationTicks: number;
  velocity: number;
}>;

export type NoteClipboard = Readonly<{
  /** コピーした時の、いちばん早い音のクリップ内位置(整数 tick)。 */
  originTicks: number;
  notes: readonly ClipboardNote[];
}>;

let current: NoteClipboard | null = null;
const listeners = new Set<() => void>();

export function getNoteClipboard(): NoteClipboard | null {
  return current;
}

export function setNoteClipboard(next: NoteClipboard | null): void {
  current = next === null
    ? null
    : Object.freeze({
      originTicks: next.originTicks,
      notes: Object.freeze(next.notes.map((note) => Object.freeze({ ...note }))),
    });
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** React から読むときのフック。 */
export function useNoteClipboard(): NoteClipboard | null {
  return useSyncExternalStore(subscribe, getNoteClipboard, getNoteClipboard);
}
