// インスペクター → アシスタントの「文脈バトン」。
//
// アシスタントは遅延ロードなので、イベント発火では取りこぼす。未消費の依頼を 1 件だけ保持し、
// 受け手がマウントされた時点で読み取って消費する。曲データや Undo 履歴には含めない。

import { useSyncExternalStore } from 'react';

export type AssistantHandoffIntent =
  | Readonly<{ kind: 'auto-accompaniment'; timestamp: number }>
  | Readonly<{ kind: 'llm-coach'; question: string; timestamp: number }>;

type Kind = AssistantHandoffIntent['kind'];
type IntentOf<K extends Kind> = Extract<AssistantHandoffIntent, { kind: K }>;

let pending: AssistantHandoffIntent | null = null;
const listeners = new Set<() => void>();

function publish(next: AssistantHandoffIntent | null): void {
  pending = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function dispatchAssistantHandoff(intent: AssistantHandoffIntent): void {
  publish(intent);
}

export function peekAssistantHandoff(): AssistantHandoffIntent | null {
  return pending;
}

/** 自分宛ての依頼だけを取り出す。ほかの受け手宛ては残す。 */
export function consumeAssistantHandoff<K extends Kind>(kind: K): IntentOf<K> | null {
  if (pending?.kind !== kind) return null;
  const intent = pending as IntentOf<K>;
  publish(null);
  return intent;
}

export function clearAssistantHandoff(): void {
  if (pending !== null) publish(null);
}

/** 自分宛ての未消費の依頼。無ければ null。 */
export function useAssistantHandoff<K extends Kind>(kind: K): IntentOf<K> | null {
  const intent = useSyncExternalStore(subscribe, peekAssistantHandoff, peekAssistantHandoff);
  return intent?.kind === kind ? (intent as IntentOf<K>) : null;
}
