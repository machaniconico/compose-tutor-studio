import { beatsPerBar, createDefaultProject, MAX_PROJECT_LENGTH_BARS } from '@cts/project-model';
import { describe, expect, it } from 'vitest';
import { checkRequires, requiredBarsForBeats } from '../src/index.js';

describe('beat-length prerequisites', () => {
  it.each([
    { timeSignature: [3, 4] as const, targetBars: 6 },
    { timeSignature: [2, 4] as const, targetBars: 8 },
    { timeSignature: [6, 8] as const, targetBars: 6 },
  ])('requires $targetBars bars for 16 beats in $timeSignature', ({ timeSignature, targetBars }) => {
    const project = createDefaultProject({ timeSignature: [...timeSignature], lengthBars: 4 });
    const requirement = { type: 'minBeats', beats: 16 } as const;

    expect(requiredBarsForBeats(project, requirement.beats)).toBe(targetBars);
    expect(checkRequires([requirement], project)).toEqual({
      ok: false,
      canAutoFixInCurrentProject: true,
      issues: [{
        requirement,
        fixKind: 'extendBars',
        message: `今の曲は4小節です。${targetBars}小節まで伸ばしましょう。`,
      }],
    });
  });

  it('uses meter changes and extends the final meter beyond the current end', () => {
    const project = {
      ...createDefaultProject({ timeSignature: [3, 4], lengthBars: 4 }),
      lengthBeats: 10,
      timeSignatureMap: [
        { id: 'first', beat: 0, numerator: 3, denominator: 4 },
        { id: 'second', beat: 6, numerator: 2, denominator: 4 },
      ],
    };

    expect(requiredBarsForBeats(project, 6)).toBe(2);
    expect(requiredBarsForBeats(project, 7)).toBe(3);
    expect(requiredBarsForBeats(project, 11)).toBe(5);
    expect(requiredBarsForBeats(project, 16)).toBe(7);
    expect(checkRequires([{ type: 'minBeats', beats: 16 }], project).issues[0]?.message).toContain('7小節');
  });

  it('accepts exact boundaries and floating-point noise at a boundary', () => {
    const project = createDefaultProject({ timeSignature: [3, 4], lengthBars: 4 });

    expect(requiredBarsForBeats(project, 0)).toBe(0);
    expect(requiredBarsForBeats(project, 12)).toBe(4);
    expect(requiredBarsForBeats(project, 12 + 5e-10)).toBe(4);
    expect(requiredBarsForBeats(project, 12 + 2e-9)).toBe(5);
    expect(checkRequires([{ type: 'minBeats', beats: 12 + 5e-10 }], project).ok).toBe(true);
  });

  it('falls back to the fixed meter when either timing map is empty', () => {
    const project = createDefaultProject({ timeSignature: [6, 8], lengthBars: 4 });

    expect(requiredBarsForBeats({ ...project, tempoMap: [] }, 16)).toBe(6);
    expect(requiredBarsForBeats({ ...project, timeSignatureMap: [] }, 16)).toBe(6);
  });

  it('offers practice mode when the meter cannot fit the required beats within the bar limit', () => {
    const project = createDefaultProject({ timeSignature: [2, 4], lengthBars: 4 });
    const maxBeats = MAX_PROJECT_LENGTH_BARS * beatsPerBar(project.timeSignature);

    expect(checkRequires([{ type: 'minBeats', beats: maxBeats }], project).issues[0]?.fixKind).toBe('extendBars');
    const result = checkRequires([{ type: 'minBeats', beats: maxBeats + 1 }], project);
    expect(result).toMatchObject({
      ok: false,
      canAutoFixInCurrentProject: false,
      issues: [{ fixKind: 'switchPractice' }],
    });
    expect(result.issues[0]?.message).toContain(`上限の${MAX_PROJECT_LENGTH_BARS}小節`);
  });
});
