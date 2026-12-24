import { describe, expect, it } from 'vitest';
import { createDefaultProject, createMidiClip, resolveExportRange } from '@cts/project-model';
import {
  countExportChecklistWarnings,
  evaluateExportChecklist,
  EXPORT_CHECKLIST_ITEM_IDS,
  hasExportChecklistWarnings,
} from '../src/features/export/exportChecklist';

describe('exportChecklist', () => {
  it('adds a sharing warning only when the loop exports part of the song', () => {
    const project = createDefaultProject({ title: 'Range', bpm: 120, lengthBars: 4 });
    const range = (startBeat: number, endBeat: number) => {
      const result = resolveExportRange({ enabled: true, startBeat, endBeat }, project.lengthBeats);
      if (!result.ok) throw new Error(result.message);
      return result.range;
    };
    const base = evaluateExportChecklist(project);
    expect(evaluateExportChecklist(project, { range: range(0, project.lengthBeats) })).toEqual(base);
    for (const partial of [range(0, 4), range(4, project.lengthBeats)]) {
      expect(evaluateExportChecklist(project, { range: partial })).toEqual([
        ...base,
        expect.objectContaining({ id: 'exportRange', level: 'warning', advice: expect.stringContaining('曲全体') }),
      ]);
    }
  });

  it('returns items in fixed order and flags no warnings for a clean project', () => {
    let p = createDefaultProject({ title: 'Clean Song', bpm: 120, lengthBars: 4 });
    // Ensure every sound track has content and sections are named
    p = {
      ...p,
      sections: [{ id: 'sec-1', name: 'Aメロ', type: 'verse', startBar: 0, lengthBars: 4 }],
      tracks: p.tracks.map((t) => {
        if (t.type === 'instrument') {
          return {
            ...t,
            mute: false,
            volume: 1.0,
            clips: [
              {
                ...createMidiClip(t.id, 0, 16),
                id: `clip-${t.id}`,
                notes: [{ id: `n-${t.id}`, pitch: 60, startBeat: 0, durationBeats: 2, velocity: 100 }],
              },
            ],
          };
        }
        if (t.type === 'drum') {
          return {
            ...t,
            mute: false,
            volume: 1.0,
            clips: t.clips.map((c) => ({
              ...c,
              drumEvents: [{ id: `d-${c.id}`, lane: 'kick' as const, stepIndex: 0, velocity: 100 }],
            })),
          };
        }
        return { ...t, mute: false, volume: 1.0 };
      }),
    };

    const items = evaluateExportChecklist(p);
    expect(items.map((i) => i.id)).toEqual([...EXPORT_CHECKLIST_ITEM_IDS]);
    expect(hasExportChecklistWarnings(items)).toBe(false);
    expect(countExportChecklistWarnings(items)).toBe(0);
  });

  it('flags deep reverb, loud master, muted content track, missing sections, and empty tracks', () => {
    let p = createDefaultProject({ title: 'Warn Song', bpm: 120, lengthBars: 4 });
    const inst = p.tracks.find((t) => t.type === 'instrument')!;
    const drum = p.tracks.find((t) => t.type === 'drum')!;
    p = {
      ...p,
      sections: [],
      tracks: p.tracks.map((t) => {
        if (t.type === 'master') return { ...t, volume: 1.9 };
        if (t.id === inst.id) {
          return {
            ...t,
            mute: true,
            effects: [{ id: 'fx-rev', type: 'reverb', enabled: true, params: { mix: 0.85 } }],
            clips: [
              {
                ...createMidiClip(t.id, 0, 16),
                id: 'clip-1',
                notes: [{ id: 'n-1', pitch: 60, startBeat: 0, durationBeats: 2, velocity: 100 }],
              },
            ],
          };
        }
        if (t.id === drum.id) return { ...t, clips: [] };
        return t;
      }),
    };

    const items = evaluateExportChecklist(p);
    const byId = Object.fromEntries(items.map((i) => [i.id, i]));
    expect(byId.reverb?.level).toBe('warning');
    expect(byId.volume?.level).toBe('warning');
    expect(byId.mutedTracks?.level).toBe('warning');
    expect(byId.sections?.level).toBe('warning');
    expect(byId.emptyTracks?.level).toBe('warning');
    expect(hasExportChecklistWarnings(items)).toBe(true);
    expect(countExportChecklistWarnings(items)).toBeGreaterThanOrEqual(5);
  });

  it('flags unresolved audio assets under clipLinks', () => {
    let p = createDefaultProject({ title: 'Audio Warn', bpm: 120, lengthBars: 4 });
    p = {
      ...p,
      audioAssets: [
        {
          id: 'asset-missing',
          availability: 'unresolved',
          reason: 'missing-reference',
        },
      ],
    };
    const items = evaluateExportChecklist(p);
    const clipLinks = items.find((i) => i.id === 'clipLinks')!;
    expect(clipLinks.level).toBe('warning');
    expect(clipLinks.advice).toContain('未解決の音声素材');
  });
});
