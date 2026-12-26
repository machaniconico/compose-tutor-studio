// Export history persistence helpers (localStorage only, never sent externally).

import { DEFAULT_WAV_FORMAT, type WavFormatOptions } from '../../audio/wav';

export const EXPORT_HISTORY_STORAGE_KEY = 'cts.exportHistory';
export const EXPORT_HISTORY_LIMIT = 50;

export type ExportHistoryKind = 'midi' | 'musicxml' | 'wav' | 'm4a' | 'project' | 'portable';
export type ExportHistoryRange = 'full' | 'loop';

export type ExportHistoryEntry = {
  kind: ExportHistoryKind;
  fileName: string;
  exportedAt: string;
  projectId: string;
  sampleRate?: WavFormatOptions['sampleRate'];
  range?: ExportHistoryRange;
  bitDepth?: WavFormatOptions['bitDepth'];
  dither?: boolean;
  normalize?: boolean;
  stems?: boolean;
};

export type ExportHistoryInput = Omit<ExportHistoryEntry, 'exportedAt'> & {
  exportedAt?: string;
};

const KIND_LABELS: Record<ExportHistoryKind, string> = {
  midi: 'MIDI',
  musicxml: 'MusicXML',
  wav: 'WAV',
  m4a: 'M4A (AAC)',
  project: 'プロジェクト',
  portable: 'ポータブル',
};

const KIND_ICONS: Record<ExportHistoryKind, string> = {
  midi: '♪',
  musicxml: '♫',
  wav: '波',
  m4a: '波',
  project: '箱',
  portable: '鞄',
};

/** Add one export entry, newest first, while enforcing the history cap. */
export function addExportHistoryEntry(
  history: readonly ExportHistoryEntry[],
  input: ExportHistoryInput,
  limit = EXPORT_HISTORY_LIMIT,
): ExportHistoryEntry[] {
  const entry: ExportHistoryEntry = {
    kind: input.kind,
    fileName: input.fileName,
    projectId: input.projectId,
    exportedAt: input.exportedAt ?? new Date().toISOString(),
    ...((input.kind === 'wav' || input.kind === 'm4a') && {
      sampleRate: input.sampleRate ?? DEFAULT_WAV_FORMAT.sampleRate,
      range: input.range ?? 'full',
      normalize: input.normalize ?? false,
    }),
    ...(input.kind === 'wav' && {
      bitDepth: input.bitDepth ?? DEFAULT_WAV_FORMAT.bitDepth,
      dither: input.bitDepth !== 24 && (input.dither ?? DEFAULT_WAV_FORMAT.dither),
      stems: input.stems ?? false,
    }),
  };

  return [entry, ...history].slice(0, Math.max(0, limit));
}

/** Read export history from localStorage-compatible storage. */
export function loadExportHistory(
  storage: Storage | null = getLocalStorage(),
): ExportHistoryEntry[] {
  if (!storage) return [];

  try {
    const raw = storage.getItem(EXPORT_HISTORY_STORAGE_KEY);
    if (!raw) return [];

    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];

    return parsed
      .filter(isExportHistoryEntry)
      .sort((a, b) => Date.parse(b.exportedAt) - Date.parse(a.exportedAt))
      .slice(0, EXPORT_HISTORY_LIMIT);
  } catch {
    return [];
  }
}

/** Persist one successful export and return the updated newest-first history. */
export function recordExportHistory(
  input: ExportHistoryInput,
  storage: Storage | null = getLocalStorage(),
): ExportHistoryEntry[] {
  if (!storage) return [];

  const next = addExportHistoryEntry(loadExportHistory(storage), input);

  try {
    storage.setItem(EXPORT_HISTORY_STORAGE_KEY, JSON.stringify(next));
  } catch {
    return loadExportHistory(storage);
  }

  return next;
}

/** Remove all stored export history. */
export function clearExportHistory(
  storage: Storage | null = getLocalStorage(),
): boolean {
  if (!storage) return false;

  try {
    storage.removeItem(EXPORT_HISTORY_STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
}

export function formatExportKindJa(kind: ExportHistoryKind): string {
  return KIND_LABELS[kind];
}

export function getExportKindIcon(kind: ExportHistoryKind): string {
  return KIND_ICONS[kind];
}

export function formatWavExportSettingsJa({
  sampleRate,
  range,
  bitDepth,
  dither,
  normalize,
  stems,
}: Pick<
  ExportHistoryEntry,
  'sampleRate' | 'range' | 'bitDepth' | 'dither' | 'normalize' | 'stems'
>): string {
  return [
    sampleRate === 48000 ? '48 kHz' : '44.1 kHz',
    range === 'loop' ? 'ループ範囲' : '全体',
    bitDepth === 24 ? '24ビット' : '16ビット',
    stems ? 'ステム ZIP' : 'WAV',
    dither && 'ディザあり',
    normalize && 'ピーク調整あり',
  ]
    .filter(Boolean)
    .join(' / ');
}

/** Beginner-friendly Japanese relative time for the history list. */
export function formatExportRelativeTimeJa(
  exportedAt: string,
  now = new Date(),
): string {
  const exportedTime = Date.parse(exportedAt);
  const nowTime = now.getTime();
  if (Number.isNaN(exportedTime) || Number.isNaN(nowTime)) return '日時不明';

  const diffSeconds = Math.floor((nowTime - exportedTime) / 1000);
  if (diffSeconds < 60) return 'たった今';
  const diffMinutes = Math.floor(diffSeconds / 60);
  if (diffMinutes < 60) return `${diffMinutes}分前`;
  const diffHours = Math.floor(diffMinutes / 60);
  if (diffHours < 24) return `${diffHours}時間前`;
  const diffDays = Math.floor(diffHours / 24);
  return `${diffDays}日前`;
}

function isExportHistoryEntry(value: unknown): value is ExportHistoryEntry {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    (candidate.kind === 'midi'
      || candidate.kind === 'musicxml'
      || candidate.kind === 'wav'
      || candidate.kind === 'm4a'
      || candidate.kind === 'project'
      || candidate.kind === 'portable')
    && typeof candidate.fileName === 'string'
    && typeof candidate.exportedAt === 'string'
    && typeof candidate.projectId === 'string'
  );
}

function getLocalStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}
