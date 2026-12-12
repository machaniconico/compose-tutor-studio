import { areRendererStorageWritesFenced } from '../../platform/rendererStorageFence';

/**
 * 特定機能ごとのコンテキストヒント(FeatureHint)のカタログと既読状態。
 * 文言は初心者向けの平易な日本語にする。ヒントは非モーダルで、操作を妨げない。
 */
export type FeatureHintId =
  | 'chordTemplates'
  | 'scaleSnapAndRole'
  | 'automationModes'
  | 'mixerRouting'
  | 'punchRecording'
  | 'takeComping';

export type FeatureHintEntry = {
  id: FeatureHintId;
  title: string;
  summary: string;
  whenToUse: string;
  tip?: string;
  /** true のとき、未既読なら最初に表示された瞬間に一度だけ自動で開く。 */
  autoShowOnce?: boolean;
};

export const FEATURE_HINTS: readonly FeatureHintEntry[] = [
  {
    id: 'chordTemplates',
    title: 'コード進行テンプレート / コード検出',
    summary: '定番のコード進行を試聴してから、1クリックで曲に置けます。',
    whenToUse: '何から並べればよいか迷ったときや、メロディに合うコードを探したいときに使います。',
    tip: '気に入らなければ、置いたあとでも1つずつ差し替えられます。',
  },
  {
    id: 'scaleSnapAndRole',
    title: 'スケールスナップと役割色',
    summary:
      'スケールスナップは、曲のキーから外れにくい音へ自動でそろえる仕組みです。役割色は音を色と記号で分けます(● コードの音、○ スケールの音、◇ スケールの外の音)。',
    whenToUse: 'ノートを置くたびに「この音で合っているかな」と不安なときに使います。',
    tip: '外れた音(◇)は間違いとは限りません。味付けとして使えることもあります。',
  },
  {
    id: 'automationModes',
    title: 'オートメーション',
    summary: '時間とともに音量やフィルターなどの設定を自動で動かす機能です。',
    whenToUse:
      '最初は Read のままで大丈夫です。つまみを動かした動きを録りたいときだけ Touch を使います。',
    tip: 'Read は、描いた動きを再生するだけのモードです。',
    autoShowOnce: true,
  },
  {
    id: 'mixerRouting',
    title: 'ミキサーの経路',
    summary: '音の出力先と、別のトラック(Bus)へ音を分けて送る「センド」を決めます。',
    whenToUse: '複数のトラックに同じリバーブをかけたいときに、Bus へ送ります。',
    tip: 'Bus に1つだけリバーブを置くと、全体の響きをそろえやすくなります。',
  },
  {
    id: 'punchRecording',
    title: 'パンチ録音',
    summary: '決めた範囲だけを録り直し、その前後の演奏はそのまま残す録音方法です。',
    whenToUse: '演奏の中で苦手な小節だけを録り直したいときに使います。',
    tip: '範囲の少し前から流れる「プリロール」で、入るタイミングをつかめます。',
  },
  {
    id: 'takeComping',
    title: 'テイク編集',
    summary: '何回か録音したテイクから良い区間だけを選び、つなげて1本にまとめます。',
    whenToUse: '同じフレーズを何度か録って、ベストな部分を組み合わせたいときに使います。',
    tip: '元の録音は消えないので、いつでも選び直せます。',
    autoShowOnce: true,
  },
];

export function findFeatureHint(id: string): FeatureHintEntry | undefined {
  return FEATURE_HINTS.find((entry) => entry.id === id);
}

// ---- 既読状態(localStorage + このセッション内メモリ) ----

export const FEATURE_HINTS_STORAGE_KEY = 'cts.seenFeatureHints';

function getStorage(): Storage | null {
  try {
    if (typeof localStorage !== 'undefined') return localStorage;
  } catch {
    // sandboxed contexts can throw
  }
  return null;
}

/**
 * resetFeatureHints で保存値を消せなかったとき true。古い保存値を読まず、
 * このセッションの既読だけを正とする。次に保存へ書けたら false に戻す。
 */
let ignoreStoredIds = false;

function readStoredIds(): string[] {
  if (ignoreStoredIds) return [];
  try {
    const raw = getStorage()?.getItem(FEATURE_HINTS_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((value): value is string => typeof value === 'string');
  } catch {
    return [];
  }
}

/** 書き込みが fence 済み・保存不可でも、このセッション中は既読を覚えておく。 */
const sessionSeen = new Set<string>();
const seenListeners = new Set<() => void>();

function notifySeen(): void {
  for (const listener of [...seenListeners]) listener();
}

function seenIds(): string[] {
  return [...new Set([...readStoredIds(), ...sessionSeen])].sort();
}

export function isFeatureHintSeen(id: string): boolean {
  return sessionSeen.has(id) || readStoredIds().includes(id);
}

/** useSyncExternalStore 用。既読集合が変わったときだけ値が変わる文字列。 */
export function getFeatureHintsSnapshot(): string {
  return seenIds().join(',');
}

export function markFeatureHintSeen(id: string): void {
  if (isFeatureHintSeen(id)) return;
  sessionSeen.add(id);
  if (!areRendererStorageWritesFenced()) {
    try {
      const storage = getStorage();
      if (storage) {
        storage.setItem(FEATURE_HINTS_STORAGE_KEY, JSON.stringify(seenIds()));
        ignoreStoredIds = false;
      }
    } catch {
      // best-effort
    }
  }
  notifySeen();
}

/** 保存値を消す。消せなかった(fence 済み・removeItem も setItem も失敗)なら false。 */
function clearStoredIds(): boolean {
  if (areRendererStorageWritesFenced()) return false;
  const storage = getStorage();
  // 取得できない(SecurityError 等)なら消せていない。復旧後に古い既読が復活しないよう false
  if (!storage) return false;
  try {
    storage.removeItem(FEATURE_HINTS_STORAGE_KEY);
    return true;
  } catch {
    // removeItem だけ拒否される環境もあるので、空配列での上書きを試す
  }
  try {
    storage.setItem(FEATURE_HINTS_STORAGE_KEY, '[]');
    return true;
  } catch {
    return false;
  }
}

export function resetFeatureHints(): void {
  sessionSeen.clear();
  ignoreStoredIds = !clearStoredIds();
  notifySeen();
}

export function subscribeFeatureHints(listener: () => void): () => void {
  seenListeners.add(listener);
  return () => {
    seenListeners.delete(listener);
  };
}

// ---- アプリ全体で同時に開くヒントを最大 1 件にする状態 ----

/** owner は FeatureHint の表示インスタンス。同じ id が複数並んでも 1 つだけ開く。 */
export type ActiveFeatureHint = { id: string; owner: string };

let activeHint: ActiveFeatureHint | null = null;
const activeListeners = new Set<() => void>();

function setActive(next: ActiveFeatureHint | null): void {
  if (activeHint === next) return;
  activeHint = next;
  for (const listener of [...activeListeners]) listener();
}

export function getActiveFeatureHint(): ActiveFeatureHint | null {
  return activeHint;
}

export function getActiveFeatureHintId(): string | null {
  return activeHint?.id ?? null;
}

export function subscribeActiveFeatureHint(listener: () => void): () => void {
  activeListeners.add(listener);
  return () => {
    activeListeners.delete(listener);
  };
}

/**
 * ヒントを開く。ユーザー操作(既定)は今開いているヒントを閉じて入れ替える。
 * `auto: true` の自動表示は、すでに別のヒントが開いていれば何もせず false を返す。
 */
export function openFeatureHint(
  id: string,
  owner: string,
  options: { auto?: boolean } = {},
): boolean {
  if (activeHint?.owner === owner) return true;
  if (options.auto && activeHint) return false;
  setActive({ id, owner });
  return true;
}

/** owner を渡すと、その owner が開いているときだけ閉じる。省略すると無条件で閉じる。 */
export function closeFeatureHint(owner?: string): void {
  if (owner !== undefined && activeHint?.owner !== owner) return;
  setActive(null);
}

/** Test isolation only. */
export function __resetFeatureHintsForTest(): void {
  sessionSeen.clear();
  ignoreStoredIds = false;
  activeHint = null;
  seenListeners.clear();
  activeListeners.clear();
}
