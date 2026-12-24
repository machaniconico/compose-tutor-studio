import { describe, expect, it } from 'vitest';
import { findLearningTrack } from '@cts/project-model';
import { buildLlmCoachPayload } from '../src/features/assistant/llmCoach';
import { countParts, resolveActiveToolGuide, resolveNextStepAdvice } from '../src/features/common/toolGuideCatalog';
import { BASS_TRACK_NAME, generateAccompanimentInProject } from '../src/state/accompanimentGeneration';
import { createDefaultProject } from '../src/state/defaultProject';

const roll = { activeView: 'pianoRoll', pianoRollMode: 'roll', pianoRollTool: 'smart', scaleSnap: false } as const;

describe('tool guide', () => {
  it.each([
    ['smart', 'スマート'], ['pencil', '鉛筆'], ['eraser', '消しゴム'], ['select', '選択'],
  ] as const)('explains %s and updates snap without changing identity', (pianoRollTool, toolLabel) => {
    const guide = resolveActiveToolGuide({ ...roll, pianoRollTool });
    expect(guide.toolLabel).toBe(toolLabel);
    expect(guide.howToUse).not.toContain('スケールスナップ');
    const snap = resolveActiveToolGuide({ ...roll, pianoRollTool, scaleSnap: true });
    expect(snap.id).toBe(guide.id);
    expect(snap.howToUse).toContain('スケールスナップ');
  });

  it('distinguishes score and every other view from roll tools', () => {
    expect(resolveActiveToolGuide({ ...roll, pianoRollMode: 'score' }).toolLabel).toBe('五線譜ビュー');
    for (const activeView of ['drums', 'arranger', 'automation', 'tempoMap', 'comping'] as const) {
      expect(resolveActiveToolGuide({ ...roll, activeView }).id).toBe(activeView);
    }
  });

  it.each([false, true])('counts generated bass and advances to melody (name collision: %s)', (nameCollision) => {
    const project = createDefaultProject();
    if (nameCollision) findLearningTrack(project, 'Melody')!.name = BASS_TRACK_NAME;

    const result = generateAccompanimentInProject(project, { mood: 'soft' });
    if (!result.ok) throw new Error(result.reason);

    const advice = resolveNextStepAdvice(result.project, roll.activeView);
    expect(advice.openAssistant).toBeFalsy();
    expect(advice.targetView).toBe('pianoRoll');
    expect(countParts(result.project).bass).toBeGreaterThan(0);
    expect(countParts(result.project).bass).toBe(result.counts.bass);
    expect(buildLlmCoachPayload(result.project, '次は何を作る？', roll).trackSummary)
      .toContain(`bass: ${result.counts.bass}`);
  });

  it('follows actual progress even after track renames', () => {
    const project = createDefaultProject();
    const next = () => resolveNextStepAdvice(project, 'pianoRoll');
    expect(resolveNextStepAdvice({ ...project, chordTrack: [] }, 'drums').summary).toContain('コード');
    expect(next().targetView).toBe('drums');
    expect(resolveNextStepAdvice(project, 'drums').summary).toContain('キック');
    project.tracks.find(t => t.type === 'drum')!.clips[0]!.drumEvents = [
      { id: 'hit', lane: 'kick', stepIndex: 0, velocity: 90 },
    ];
    expect(next().openAssistant).toBe(true);
    for (const role of ['Bass', 'Melody'] as const) {
      const track = findLearningTrack(project, role)!;
      track.name = 'renamed';
      track.clips[0]!.notes = [{ id: role, pitch: 60, startBeat: 0, durationBeats: 1, velocity: 90 }];
      if (role === 'Bass') expect(next().targetView).toBe('pianoRoll');
    }
    expect(resolveNextStepAdvice({ ...project, sections: [] }, 'drums').targetView).toBe('arranger');
    expect(next().targetView).toBe('automation');
    expect(resolveNextStepAdvice(project, 'automation').summary).toContain('書き出し');
  });
});
