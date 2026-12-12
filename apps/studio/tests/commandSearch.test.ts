import { describe, expect, it } from 'vitest';
import {
  STUDIO_COMMANDS,
  getCommandDisabledReason,
  searchCommands,
  type CommandAvailabilityContext,
} from '../src/features/common/commandSearch';
import { GLOSSARY, searchGlossary } from '../src/features/tutorial/glossary';

describe('commandSearch', () => {
  it('returns all commands for empty query and ensures unique IDs', () => {
    expect(searchCommands('')).toHaveLength(STUDIO_COMMANDS.length);
    expect(new Set(STUDIO_COMMANDS.map((c) => c.id)).size).toBe(STUDIO_COMMANDS.length);
  });

  it('matches hiragana, katakana, kanji, and English aliases', () => {
    expect(searchCommands('どらむ').map((c) => c.id)).toContain('view:drums');
    expect(searchCommands('drum').map((c) => c.id)).toContain('view:drums');
    expect(searchCommands('こーち').map((c) => c.id)).toContain('panel:assistant');
    expect(searchCommands('かんたん').map((c) => c.id)).toContain('settings:toggleDensity');
    expect(searchCommands('zzzzzz')).toEqual([]);
  });

  it.each([
    ['楽譜', 'view:score'],
    ['鼻歌', 'action:humToMelody'],
    ['音割れ', 'panel:spectrum'],
    ['強弱', 'view:controllerLane'],
    ['相談', 'panel:llmCoach'],
  ])('ranks the natural-language query %s first', (query, id) => {
    expect(searchCommands(query)[0]?.id).toBe(id);
  });

  const ready: CommandAvailabilityContext = {
    canUndo: true,
    canRedo: true,
    hasChords: true,
    hasBassTarget: true,
    hasInstrumentTrack: true,
    hasMidiClip: true,
    projectOperationBusy: false,
    isRecording: false,
    isAudioRecording: false,
  };

  it('enables every command when nothing blocks it', () => {
    for (const { id } of STUDIO_COMMANDS) {
      expect(getCommandDisabledReason(id, ready)).toBeNull();
    }
  });

  it.each([
    ['action:undo', { canUndo: false }, 'まだありません'],
    ['action:redo', { canRedo: false }, 'やり直せる操作がありません'],
    ['action:undo', { isRecording: true }, '録音中'],
    ['action:generateBass', { hasChords: false }, 'コード'],
    ['action:generateBass', { hasBassTarget: false }, 'ベーストラック'],
    ['action:applyProgression', { isRecording: true }, '録音中'],
    ['action:humToMelody', { isRecording: true }, '録音中'],
    ['action:save', { projectOperationBusy: true }, 'プロジェクト処理中'],
    ['view:score', { hasInstrumentTrack: false }, '楽器'],
    ['view:controllerLane', { hasMidiClip: false }, 'MIDIクリップ'],
  ] as const)('explains why %s is unavailable (%o)', (id, override, text) => {
    expect(getCommandDisabledReason(id, { ...ready, ...override })).toContain(text);
  });

  it('keeps views usable while a project operation is running', () => {
    expect(
      getCommandDisabledReason('view:drums', { ...ready, projectOperationBusy: true }),
    ).toBeNull();
  });

  it('filters glossary entries by category as well as query', () => {
    const mixing = searchGlossary('', GLOSSARY, 'mixing');
    expect(mixing.length).toBeGreaterThan(0);
    expect(mixing.every((entry) => entry.category === 'mixing')).toBe(true);

    const editingQuantize = searchGlossary('くおんたいず', GLOSSARY, 'editing');
    expect(editingQuantize.map((e) => e.id)).toEqual(['quantize']);

    const wrongCategory = searchGlossary('くおんたいず', GLOSSARY, 'mixing');
    expect(wrongCategory).toEqual([]);
  });
});
