import { describe, expect, it } from 'vitest';
import {
  assessStuck,
  BASIC_LESSONS,
  checkLessonRequires,
  checkRequires,
  evaluateProjectPredicate,
  explainPredicate,
  normalizeSavedProgress,
  TutorialEngine,
  type ProjectPredicate,
  type StepRequirement,
} from '../src/index.js';
import { makeDrumTrack, makeMelodyTrack, makeNote, makeNoteClip, makeProject } from './helpers.js';

const first = BASIC_LESSONS[0]!;
const scale = BASIC_LESSONS[1]!;
const chords = BASIC_LESSONS[2]!;
const last = BASIC_LESSONS[3]!;
const activity = { stepStartedAtMs: 100, lastActionAtMs: 200, mismatchCount: 0, wrongAnswerCount: 0 };

describe('assessStuck', () => {
  it('measures idle time from the later of step entry and last action', () => {
    expect(assessStuck(activity, 45_199)).toEqual({ stuck: false, reason: null, suggestedLevel: 1 });
    expect(assessStuck(activity, 45_200).reason).toBe('idle');
    expect(assessStuck(activity, 30_199, { mode: 'beginner' }).stuck).toBe(false);
    expect(assessStuck(activity, 30_200, { mode: 'beginner' }).reason).toBe('idle');
    expect(assessStuck({ ...activity, lastActionAtMs: 0 }, 45_099).stuck).toBe(false);
    expect(assessStuck(activity, 210, { idleThresholdMs: 10 }).stuck).toBe(true);
  });

  it('ignores invalid and backwards elapsed times', () => {
    for (const now of [NaN, Infinity, 199]) {
      expect(assessStuck(activity, now, { idleThresholdMs: 0 }).stuck).toBe(false);
    }
    expect(assessStuck({ ...activity, lastActionAtMs: NaN }, 99_999).reason).toBeNull();
  });

  it('uses inclusive count thresholds and prioritizes wrong answers over mismatches and idle', () => {
    const log = { ...activity, mismatchCount: 2, wrongAnswerCount: 1 };
    expect(assessStuck(log, 200).stuck).toBe(false);
    expect(assessStuck(log, 200, { mismatchThreshold: 2 }).reason).toBe('mismatch');
    expect(assessStuck(log, 200, { wrongAnswerThreshold: 1 }).reason).toBe('wrongAnswer');
    expect(assessStuck({ ...log, mismatchCount: 3 }, 50_000).reason).toBe('mismatch');
    expect(assessStuck({ ...log, mismatchCount: 3, wrongAnswerCount: 2 }, 50_000).reason).toBe('wrongAnswer');
  });

  it.each([
    [false, true, false, 1],
    [true, true, false, 2],
    [true, true, true, 3],
    [true, false, false, 4],
    [true, false, true, 4],
  ] as const)('hints exhausted %s, demo %s, previewed %s → level %i',
    (hintsExhausted, hasDemo, demoPreviewed, suggestedLevel) => {
      const log = Object.freeze({ ...activity, hintsExhausted, hasDemo, demoPreviewed });
      expect(assessStuck(log, 50_000)).toEqual({ stuck: true, reason: 'idle', suggestedLevel });
    });
});

const melody = (pitches: number[]) => makeMelodyTrack(pitches.map((pitch, i) => makeNote(pitch, i)));
const withNotes = (...pitches: number[]) => makeProject({ tracks: [melody(pitches)] });
const withChords = (...symbols: string[]) => makeProject({
  chordTrack: symbols.map((symbol, i) => ({
    id: String(i), startBeat: i * 4, durationBeats: 4, symbol, root: symbol, quality: 'major', notes: [],
  })),
});

describe('prerequisites', () => {
  const role = { type: 'hasTrackRole', role: 'learning.melody' } as const;
  it('accepts absent requirements and distinguishes explicit role from optional legacy name', () => {
    expect(checkRequires(undefined, makeProject()).issues).toEqual([]);
    expect(checkRequires([role], withNotes()).ok).toBe(false);
    expect(checkLessonRequires(first, 1, withNotes()).ok).toBe(true);
    const track = { ...melody([]), name: 'リード', role: role.role };
    expect(checkRequires([role], makeProject({ tracks: [track] })).ok).toBe(true);
  });

  it('returns all fixes in order, with Japanese instructions', () => {
    const requirements: StepRequirement[] = [role, { type: 'hasDrumClip' }, { type: 'minBars', bars: 9 }];
    const result = checkRequires(requirements, makeProject());
    expect(result.ok).toBe(false);
    expect(result.canAutoFixInCurrentProject).toBe(true);
    expect(result.issues.map(i => i.requirement)).toEqual(requirements);
    expect(result.issues.map(i => i.fixKind)).toEqual(['addTrack', 'addDrumClip', 'extendBars']);
    for (const issue of result.issues) expect(issue.message).toMatch(/[ぁ-ん]/);
  });

  it('requires a usable drum clip, even if it has no events', () => {
    const drum = makeDrumTrack([]);
    const check = (clips: typeof drum.clips) =>
      checkRequires([{ type: 'hasDrumClip' }], makeProject({ tracks: [{ ...drum, clips }] })).ok;
    expect(check([])).toBe(false);
    expect(check([makeNoteClip([])])).toBe(false);
    expect(check([{ ...drum.clips[0]!, aliasOf: 'missing' }])).toBe(false);
    expect(check(drum.clips)).toBe(true);
  });

  it('accepts exact bounds and protects prefilled templates even when other fixes are available', () => {
    expect(checkLessonRequires(chords, 0, makeProject()).ok).toBe(true);
    expect(checkLessonRequires(chords, 0, withChords('C')).ok).toBe(false);
    const four = withChords('C', 'F', 'G', 'C');
    expect(checkLessonRequires(last, 0, { ...four, lengthBars: 4 }).ok).toBe(true);
    const template = withChords(...Array(8).fill('C'));
    const result = checkLessonRequires(chords, 1, template);
    expect(result.issues[0]?.fixKind).toBe('switchPractice');
    expect(result.canAutoFixInCurrentProject).toBe(false);
    expect(checkRequires([role, { type: 'chordTrackMaxCount', maxCount: 4 }], template)
      .canAutoFixInCurrentProject).toBe(false);
  });
});

describe('rescue and progress', () => {
  it('saturates hints, resets on advance and reload, and handles an empty list', () => {
    const engine = new TutorialEngine();
    engine.loadLesson(first);
    expect(engine.getState()).toMatchObject({ hintIndex: -1, totalHints: 2, hintsExhausted: false });
    engine.requestHint();
    expect(engine.getState()).toMatchObject({ hintIndex: 0, hintsExhausted: false });
    engine.requestHint();
    engine.requestHint();
    expect(engine.getState()).toMatchObject({ hintIndex: 1, hintsExhausted: true });
    engine.skipStep();
    expect(engine.getState()).toMatchObject({ hintIndex: -1, hintsExhausted: false });
    engine.requestHint();
    engine.resetLesson();
    expect(engine.getState().hintIndex).toBe(-1);
    engine.loadLesson({ ...first, steps: [{ ...first.steps[0]!, hints: [] }] });
    expect(engine.requestHint()).toBeNull();
    expect(engine.getState()).toMatchObject({ totalHints: 0, hintsExhausted: true });
  });

  it('guards stale IDs and advances once without synthesizing events', () => {
    const engine = new TutorialEngine();
    expect(engine.markAssisted().advanced).toBe(false);
    expect(engine.skipStep().advanced).toBe(false);
    engine.loadLesson(scale);
    expect(engine.markAssisted('basic-2-s1')).toMatchObject({ advanced: true, completedLesson: false });
    expect(engine.markAssisted('basic-2-s1').advanced).toBe(false);
    expect(engine.getState()).toMatchObject({ stepIndex: 1, eventCount: 0 });
    expect(engine.toProgress()?.eventCounts).toEqual({});
    expect(engine.toProgress()?.stepOutcomes?.['basic-2-s1']).toEqual({ attempts: 0, outcome: 'assisted' });
  });

  it('round-trips all outcomes, preserving attempts and preventing changes after completion', () => {
    const engine = new TutorialEngine();
    engine.loadLesson(first);
    engine.markAssisted();
    expect(engine.reconcileProject(withNotes(60, 62)).advanced).toBe(true);
    engine.answerExercise({ kind: 'multipleChoice', selectedIndex: 0 });
    expect(engine.skipStep()).toMatchObject({ advanced: true, completedLesson: true });
    const restored = new TutorialEngine();
    restored.fromProgress(first, engine.toProgress()!);
    expect(restored.skipStep().advanced).toBe(false);
    expect(restored.markAssisted().advanced).toBe(false);
    expect(restored.toProgress()?.stepOutcomes).toEqual({
      'basic-1-s1': { attempts: 0, outcome: 'assisted' },
      'basic-1-s2': { attempts: 0, outcome: 'completed' },
      'basic-1-s3': { attempts: 1, outcome: 'skipped' },
    });
  });

  it('accepts legacy attempts and discards unknown outcome kinds', () => {
    const raw = { lessonId: first.id, stepOutcomes: {
      'basic-1-s1': { attempts: 2 },
      'basic-1-s2': { attempts: -1, outcome: 'unknown' },
      'basic-1-s3': { attempts: 10000, outcome: 'skipped' },
    } };
    for (const lesson of [first, undefined]) {
      expect(normalizeSavedProgress(raw, lesson)?.stepOutcomes).toEqual({
        'basic-1-s1': { attempts: 2 },
        'basic-1-s2': { attempts: 0 },
        'basic-1-s3': { attempts: 9999, outcome: 'skipped' },
      });
    }
  });
});

describe('pitch goals and basic course', () => {
  const target: ProjectPredicate = {
    type: 'pitchClassesPresent', trackName: 'Melody', trackRole: 'learning.melody', pitchClasses: [0, 2],
  };

  it('requires both pitch classes, independent of octave, and enforces a separate note minimum', () => {
    const engine = new TutorialEngine();
    engine.loadLesson(first, { lessonId: first.id, currentStep: 1 });
    expect(engine.reconcileProject(withNotes(60, 60)).advanced).toBe(false);
    expect(engine.reconcileProject(withNotes(60, 72)).advanced).toBe(false);
    expect(engine.reconcileProject(withNotes(72, 50)).advanced).toBe(true);
    const three = { ...target, minNotes: 3 };
    expect(explainPredicate(three, withNotes(60, 62))).toMatchObject({
      satisfied: false, nextAction: expect.stringContaining('あと1音'),
    });
    expect(evaluateProjectPredicate(three, withNotes(60, 62, 62))).toBe(true);
  });

  it('rejects repeated notes and explains missing and extra scale tones', () => {
    const goal = scale.steps[0]!.goal;
    if (goal.kind !== 'project') throw new Error('Expected a project goal');
    expect(evaluateProjectPredicate(goal.predicate, withNotes(...Array(7).fill(60)))).toBe(false);
    const feedback = explainPredicate(goal.predicate, withNotes(60, 62, 64, 66, 67, 69, 71));
    expect(feedback).toMatchObject({ satisfied: false, grade: 'close' });
    expect(feedback.reason).toContain('いまは F# が入っています');
    expect(feedback.reason).toContain('F が足りません');
    expect(feedback.nextAction).toContain('F の行');
    const complete = withNotes(60, 62, 64, 65, 66, 67, 69, 71);
    expect(explainPredicate(goal.predicate, complete)).toMatchObject({
      satisfied: true, grade: 'success', nextAction: '',
    });
  });

  it('uses the renamed owner before legacy names, without pooling tracks', () => {
    const owner = { ...melody([60]), role: 'learning.melody' as const, name: '主旋律', id: 'owner' };
    const project = makeProject({ tracks: [melody([60, 62]), owner] });
    expect(evaluateProjectPredicate(target, project)).toBe(false);
    expect(explainPredicate(target, project).nextAction).toContain('主旋律');
    const split = makeProject({ tracks: [melody([60, 60, 60]), melody([62])] });
    expect(evaluateProjectPredicate(target, split)).toBe(false);
    expect(evaluateProjectPredicate(target, makeProject({ tracks: [...split.tracks, melody([60, 62])] }))).toBe(true);
    expect(explainPredicate(target, makeProject()).nextAction).toContain('Melody');
  });

  it('counts resolved aliases and ignores dangling clip contents', () => {
    const track = { ...melody([60, 62]), id: 'melody' };
    const alias = { ...makeNoteClip([]), id: 'alias', aliasOf: 'clip-1' };
    track.clips.push(alias);
    const project = makeProject({ tracks: [track] });
    expect(evaluateProjectPredicate({ ...target, minNotes: 4 }, project)).toBe(true);
    track.clips = [{ ...alias, notes: [makeNote(60), makeNote(62)] }];
    expect(evaluateProjectPredicate(target, project)).toBe(false);
  });

  it('defines usable demos for every basic note, chord and project task', () => {
    const steps = BASIC_LESSONS.flatMap(lesson => lesson.steps).filter(({ goal }) =>
      goal.kind === 'project' || (goal.kind === 'event' && ['note.added', 'chord.added'].includes(goal.eventType)));
    expect(steps).toHaveLength(6);
    for (const { demo, requires, goal } of steps) {
      expect(requires?.length).toBeGreaterThan(0);
      expect(demo?.summary).toMatch(/[ぁ-ん]/);
      if (!demo || demo.kind === 'drumPattern') throw new Error('Expected notes or chords');
      const project = demo.kind === 'notes'
        ? withNotes(...demo.notes.map(note => note.pitch))
        : withChords(...demo.symbols);
      expect(checkRequires(requires, withNotes()).ok).toBe(true);
      if (goal.kind === 'project') expect(evaluateProjectPredicate(goal.predicate, project)).toBe(true);
    }
  });

  it('waits for a BPM change even when the project starts at 120', () => {
    const engine = new TutorialEngine();
    engine.loadLesson(last, { lessonId: last.id, stepId: 'basic-4-s5' });
    expect(engine.reconcileProject(makeProject()).advanced).toBe(false);
    expect(engine.handleEvent({ type: 'transport.played', payload: { positionBeats: 0 } }, makeProject()).advanced)
      .toBe(false);
    expect(engine.handleEvent({ type: 'bpm.changed', payload: { bpm: 110 } }, makeProject({ bpm: 110 }))
      .completedLesson).toBe(true);
  });
});
