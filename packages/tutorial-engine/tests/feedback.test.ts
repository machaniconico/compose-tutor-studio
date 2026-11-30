import { describe, expect, it } from 'vitest';
import {
  addChordEvent,
  addSection,
  createDefaultProject,
  createMidiClip,
  type Project,
} from '@cts/project-model';
import { explainPredicate } from '../src/feedback.js';

function makeProject(): Project {
  const p = createDefaultProject({ title: 'Feedback Test', bpm: 120, lengthBars: 4 });
  return {
    ...p,
    chordTrack: [],
    sections: [],
    tracks: p.tracks.map((t) => ({ ...t, clips: [] })),
  };
}

describe('explainPredicate', () => {
  it('grades chordCountAtLeast across needs_work, close, and success', () => {
    let p = makeProject();
    const empty = explainPredicate({ type: 'chordCountAtLeast', value: 4 }, p);
    expect(empty.satisfied).toBe(false);
    expect(empty.grade).toBe('needs_work');
    expect(empty.nextAction).not.toBe('');

    p = addChordEvent(p, {
      id: 'c1',
      startBeat: 0,
      durationBeats: 4,
      symbol: 'C',
      root: 'C',
      quality: 'maj',
      notes: [0, 4, 7],
    });
    const partial = explainPredicate({ type: 'chordCountAtLeast', value: 4 }, p);
    expect(partial.satisfied).toBe(false);
    expect(partial.grade).toBe('close');
    expect(partial.reason).toContain('あと3個');

    for (let i = 1; i < 4; i += 1) {
      p = addChordEvent(p, {
        id: `c${i + 1}`,
        startBeat: i * 4,
        durationBeats: 4,
        symbol: 'G',
        root: 'G',
        quality: 'maj',
        notes: [7, 11, 2],
      });
    }
    const done = explainPredicate({ type: 'chordCountAtLeast', value: 4 }, p);
    expect(done.satisfied).toBe(true);
    expect(done.grade).toBe('success');
    expect(done.nextAction).toBe('');
  });

  it('grades progressionEquals across needs_work, close, and success', () => {
    let p = makeProject();
    expect(explainPredicate({ type: 'progressionEquals', symbols: ['C', 'G'] }, p).grade).toBe(
      'needs_work',
    );

    p = addChordEvent(p, {
      id: 'c1',
      startBeat: 0,
      durationBeats: 4,
      symbol: 'C',
      root: 'C',
      quality: 'maj',
      notes: [0, 4, 7],
    });
    expect(explainPredicate({ type: 'progressionEquals', symbols: ['C', 'G'] }, p).grade).toBe(
      'close',
    );

    p = addChordEvent(p, {
      id: 'c2',
      startBeat: 4,
      durationBeats: 4,
      symbol: 'G',
      root: 'G',
      quality: 'maj',
      notes: [7, 11, 2],
    });
    expect(explainPredicate({ type: 'progressionEquals', symbols: ['C', 'G'] }, p).grade).toBe(
      'success',
    );
  });

  it('grades drumLaneActive across needs_work, close, and success', () => {
    let p = makeProject();
    expect(explainPredicate({ type: 'drumLaneActive', lane: 'kick', minSteps: 4 }, p).grade).toBe(
      'needs_work',
    );

    const drum = p.tracks.find((t) => t.type === 'drum')!;
    p = {
      ...p,
      tracks: p.tracks.map((t) =>
        t.id === drum.id
          ? {
              ...t,
              clips: [
                {
                  id: 'd1',
                  trackId: drum.id,
                  type: 'drum',
                  startBeat: 0,
                  lengthBeats: 16,
                  loop: false,
                  stepsPerBar: 16,
                  drumEvents: [
                    { id: 'h1', lane: 'kick', stepIndex: 0, velocity: 100 },
                    { id: 'h2', lane: 'kick', stepIndex: 4, velocity: 100 },
                  ],
                },
              ],
            }
          : t,
      ),
    };
    expect(explainPredicate({ type: 'drumLaneActive', lane: 'kick', minSteps: 4 }, p).grade).toBe(
      'close',
    );

    p = {
      ...p,
      tracks: p.tracks.map((t) =>
        t.id === drum.id
          ? {
              ...t,
              clips: t.clips.map((c) => ({
                ...c,
                drumEvents: [
                  ...(c.drumEvents ?? []),
                  { id: 'h3', lane: 'kick', stepIndex: 8, velocity: 100 },
                  { id: 'h4', lane: 'kick', stepIndex: 12, velocity: 100 },
                ],
              })),
            }
          : t,
      ),
    };
    expect(explainPredicate({ type: 'drumLaneActive', lane: 'kick', minSteps: 4 }, p).grade).toBe(
      'success',
    );
  });

  it('grades noteCountAtLeast, hasSection, bpmInRange, and trackVolumeInRange', () => {
    let p = makeProject();
    const inst = p.tracks.find((t) => t.type === 'instrument')!;
    expect(
      explainPredicate({ type: 'noteCountAtLeast', trackName: inst.name, value: 2 }, p).grade,
    ).toBe('needs_work');
    expect(
      explainPredicate({ type: 'noteCountAtLeast', trackName: '存在しない', value: 2 }, p).grade,
    ).toBe('needs_work');

    p = {
      ...p,
      tracks: p.tracks.map((t) =>
        t.id === inst.id
          ? {
              ...t,
              volume: 0.7,
              clips: [
                {
                  ...createMidiClip(inst.id, 0, 16),
                  id: 'm1',
                  notes: [{ id: 'n1', pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100 }],
                },
              ],
            }
          : t,
      ),
    };
    expect(
      explainPredicate({ type: 'noteCountAtLeast', trackName: inst.name, value: 2 }, p).grade,
    ).toBe('close');

    // hasSection
    expect(explainPredicate({ type: 'hasSection', sectionType: 'chorus' }, p).grade).toBe(
      'needs_work',
    );
    p = addSection(p, { id: 's1', name: 'Aメロ', type: 'verse', startBar: 0, lengthBars: 4 });
    expect(explainPredicate({ type: 'hasSection', sectionType: 'chorus' }, p).grade).toBe('close');
    p = addSection(p, { id: 's2', name: 'サビ', type: 'chorus', startBar: 0, lengthBars: 4 });
    expect(explainPredicate({ type: 'hasSection', sectionType: 'chorus' }, p).grade).toBe(
      'success',
    );

    // bpmInRange (current 120)
    expect(explainPredicate({ type: 'bpmInRange', min: 110, max: 130 }, p).grade).toBe('success');
    expect(explainPredicate({ type: 'bpmInRange', min: 125, max: 140 }, p).grade).toBe('close');
    expect(explainPredicate({ type: 'bpmInRange', min: 60, max: 80 }, p).grade).toBe('needs_work');

    // trackVolumeInRange (inst volume 0.7)
    expect(
      explainPredicate({ type: 'trackVolumeInRange', trackName: inst.name, min: 0.5, max: 0.8 }, p)
        .grade,
    ).toBe('success');
    expect(
      explainPredicate({ type: 'trackVolumeInRange', trackName: inst.name, min: 0.9, max: 1.0 }, p)
        .grade,
    ).toBe('close');
    expect(
      explainPredicate({ type: 'trackVolumeInRange', trackName: inst.name, min: 0.0, max: 0.2 }, p)
        .grade,
    ).toBe('needs_work');
  });
});
