import { describe, expect, it } from 'vitest';
import {
  STUDIO_COMMANDS,
  searchCommands,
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
