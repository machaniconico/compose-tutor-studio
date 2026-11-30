import { describe, expect, it } from 'vitest';
import {
  addExportHistoryEntry,
  clearExportHistory,
  EXPORT_HISTORY_LIMIT,
  formatExportKindJa,
  formatExportRelativeTimeJa,
  formatWavExportSettingsJa,
  getExportKindIcon,
  loadExportHistory,
  recordExportHistory,
} from '../src/features/export/exportHistory';

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key) => map.get(key) ?? null,
    key: (index) => [...map.keys()][index] ?? null,
    removeItem: (key) => {
      map.delete(key);
    },
    setItem: (key, value) => {
      map.set(key, String(value));
    },
  };
}

describe('exportHistory', () => {
  it('records newest-first entries, enforces cap, and clears cleanly', () => {
    const storage = makeMemoryStorage();
    recordExportHistory(
      { kind: 'midi', fileName: 'song.mid', projectId: 'p1', exportedAt: '2026-11-30T10:00:00.000Z' },
      storage,
    );
    const list = recordExportHistory(
      {
        kind: 'wav',
        fileName: 'song.wav',
        projectId: 'p1',
        exportedAt: '2026-11-30T10:05:00.000Z',
        sampleRate: 48000,
        bitDepth: 24,
        range: 'loop',
        normalize: true,
      },
      storage,
    );

    expect(list).toHaveLength(2);
    expect(list[0]?.fileName).toBe('song.wav');
    expect(list[0]?.dither).toBe(false);
    expect(list[1]?.fileName).toBe('song.mid');

    expect(loadExportHistory(storage)).toEqual(list);
    expect(clearExportHistory(storage)).toBe(true);
    expect(loadExportHistory(storage)).toEqual([]);
  });

  it('caps history length at EXPORT_HISTORY_LIMIT', () => {
    let entries = addExportHistoryEntry([], { kind: 'midi', fileName: '0.mid', projectId: 'p' });
    for (let i = 1; i <= EXPORT_HISTORY_LIMIT + 10; i += 1) {
      entries = addExportHistoryEntry(entries, { kind: 'midi', fileName: `${i}.mid`, projectId: 'p' });
    }
    expect(entries).toHaveLength(EXPORT_HISTORY_LIMIT);
    expect(entries[0]?.fileName).toBe(`${EXPORT_HISTORY_LIMIT + 10}.mid`);
  });

  it('formats labels, WAV settings, and Japanese relative times', () => {
    expect(formatExportKindJa('portable')).toBe('ポータブル');
    expect(getExportKindIcon('midi')).toBe('♪');
    expect(
      formatWavExportSettingsJa({
        sampleRate: 48000,
        range: 'loop',
        bitDepth: 24,
        dither: false,
        normalize: true,
        stems: true,
      }),
    ).toBe('48 kHz / ループ範囲 / 24ビット / ステム ZIP / ピーク調整あり');

    const now = new Date('2026-11-30T12:00:00.000Z');
    expect(formatExportRelativeTimeJa('2026-11-30T11:59:30.000Z', now)).toBe('たった今');
    expect(formatExportRelativeTimeJa('2026-11-30T11:45:00.000Z', now)).toBe('15分前');
    expect(formatExportRelativeTimeJa('2026-11-30T09:00:00.000Z', now)).toBe('3時間前');
    expect(formatExportRelativeTimeJa('2026-11-28T12:00:00.000Z', now)).toBe('2日前');
  });
});
