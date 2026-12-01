import { describe, expect, it } from 'vitest';
import { createDefaultProject } from '../src/state/defaultProject';
import { analyzeProjectForCoaching } from '../src/state/coach';

describe('actionable coach suggestions', () => {
  it('attaches concrete one-click actions for empty progression, melody, drums, bass, and single section', () => {
    const project = createDefaultProject();
    project.chordTrack = [];
    const suggestions = analyzeProjectForCoaching(project);

    const byId = new Map(suggestions.map((s) => [s.id, s]));
    expect(byId.get('prog-empty')?.action).toEqual({
      kind: 'apply-progression',
      templateId: 'I-V-vi-IV',
      label: '定番進行（I–V–vi–IV）を置く',
    });
    expect(byId.get('melody-empty')?.action?.kind).toBe('switch-view');
    expect(byId.get('arr-drums')?.action?.kind).toBe('switch-view');
    expect(byId.get('arr-bass')?.action?.kind).toBe('generate-bass');
    expect(byId.get('arr-sections')?.action?.kind).toBe('switch-view');
  });
});
