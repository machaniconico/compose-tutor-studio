// Phase 1 受け入れテスト(実装前にロックする)。
// SPEC の「型・契約」1〜4 と「受け入れテスト」の tutorial-engine 分を検証する。
import type { ChordEvent, Project, Track, TrackRole } from '@cts/project-model';
import { describe, expect, it } from 'vitest';
import {
  ALL_LESSONS,
  TutorialEngine,
  evaluateProjectPredicate,
  explainGoal,
  explainPredicate,
  normalizeSavedProgress,
  resolvePredicateTracks,
  type AppEvent,
  type GoalContext,
  type ProjectPredicate,
  type SavedProgress,
  type StepGoal,
  type TutorialLesson,
  type TutorialLessonStep,
} from '../src/index.js';
import { makeDrumEvent, makeDrumTrack, makeNote, makeProject, makeSection } from './helpers.js';

// ─── fixtures ────────────────────────────────────────────────────────────────

function noteTrack(id: string, name: string, role: TrackRole, noteCount: number, volume = 1): Track {
  return {
    id,
    name,
    type: 'instrument',
    role,
    clips: [
      {
        id: `${id}-clip`,
        trackId: id,
        type: 'midi',
        startBeat: 0,
        lengthBeats: 16,
        loop: false,
        notes: Array.from({ length: noteCount }, (_, i) => ({
          ...makeNote(60 + i, i),
          id: `${id}-note-${i}`,
        })),
      },
    ],
    volume,
    pan: 0,
    mute: false,
    solo: false,
    effects: [],
  };
}

function chords(...symbols: string[]): ChordEvent[] {
  return symbols.map((symbol, i) => ({
    id: `chord-${i}`,
    startBeat: i * 4,
    durationBeats: 4,
    symbol,
    root: symbol.replace('m', ''),
    quality: symbol.endsWith('m') ? 'minor' : 'major',
    notes: [60, 64, 67],
  }));
}

function makeStep(goal: StepGoal, extra: Partial<TutorialLessonStep> = {}): TutorialLessonStep {
  return {
    id: 'step-x',
    title: 'ステップ',
    instruction: 'やることの説明です。',
    explanation: '理由の説明です。',
    goal,
    hints: [],
    ...extra,
  };
}

function makeLesson(steps: TutorialLessonStep[], id = 'p1'): TutorialLesson {
  return {
    id,
    courseId: 'test',
    level: 'basic',
    schemaVersion: 1,
    title: 'Phase 1 テスト',
    description: '受け入れテスト用',
    steps,
  };
}

const LESSON = makeLesson([
  makeStep(
    { kind: 'event', eventType: 'note.added', count: 2, match: { trackName: 'Bass' } },
    { id: 'p1-s1' },
  ),
  makeStep(
    { kind: 'exercise' },
    {
      id: 'p1-s2',
      exercise: {
        kind: 'multipleChoice',
        question: 'どれが正しいですか？',
        choices: ['まちがいの選択肢アルファ', '正解の選択肢ブラボー'],
        correctIndex: 1,
        explanation: '解説テキストチャーリー',
      },
    },
  ),
  makeStep({ kind: 'event', eventType: 'chord.added', match: { chordSymbol: 'C' } }, { id: 'p1-s3' }),
  makeStep({ kind: 'project', predicate: { type: 'bpmInRange', min: 60, max: 180 } }, { id: 'p1-s4' }),
]);

const project = makeProject({ bpm: 120 });

const noteAdded = (trackName: string): AppEvent => ({
  type: 'note.added',
  payload: {
    pitch: 60,
    startBeat: 0,
    durationBeats: 1,
    trackId: trackName,
    trackName,
    inScale: true,
  },
});
const played: AppEvent = { type: 'transport.played', payload: { positionBeats: 0 } };
const chordAdded = (chordSymbol: string): AppEvent => ({
  type: 'chord.added',
  payload: { bar: 0, chordSymbol },
});

const rawProgress = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({
  lessonId: 'p1',
  status: 'inProgress',
  currentStep: 0,
  updatedAt: '2025-01-01T00:00:00.000Z',
  ...patch,
});

const EMPTY_CTX: GoalContext = { eventCount: 0, lastMismatch: null, exerciseAttempts: 0 };
const ctx = (patch: Partial<GoalContext> = {}): GoalContext => ({ ...EMPTY_CTX, ...patch });

function loaded(progress?: unknown, lesson: TutorialLesson = LESSON): TutorialEngine {
  const engine = new TutorialEngine();
  engine.loadLesson(lesson, progress as SavedProgress | undefined);
  return engine;
}

/** p1-s2(演習)まで進めたエンジン。 */
function atExercise(): TutorialEngine {
  const engine = loaded();
  engine.handleEvent(noteAdded('Bass'), project);
  engine.handleEvent(noteAdded('Bass'), project);
  expect(engine.getState().stepIndex).toBe(1);
  return engine;
}

const wrongAnswer = { kind: 'multipleChoice', selectedIndex: 0 } as const;
const rightAnswer = { kind: 'multipleChoice', selectedIndex: 1 } as const;

// ─── role ────────────────────────────────────────────────────────────────────

describe('role:', () => {
  const byRole: ProjectPredicate = {
    type: 'noteCountAtLeast',
    trackName: 'Melody',
    trackRole: 'learning.melody',
    value: 2,
  };
  const volumeByRole: ProjectPredicate = {
    type: 'trackVolumeInRange',
    trackName: 'Melody',
    trackRole: 'learning.melody',
    min: 0.8,
    max: 1.2,
  };
  const ids = (p: Project) =>
    resolvePredicateTracks(p, { trackName: 'Melody', trackRole: 'learning.melody' }).map((t) => t.id);

  it('改名後も role が一致すれば達成し、explain は現在の名前を表示する', () => {
    const enough = makeProject({ tracks: [noteTrack('m', 'うた', 'learning.melody', 2)] });
    expect(ids(enough)).toEqual(['m']);
    expect(evaluateProjectPredicate(byRole, enough)).toBe(true);
    expect(evaluateProjectPredicate(volumeByRole, enough)).toBe(true);
    expect(explainPredicate(byRole, enough).reason).toContain('うた');

    const short = makeProject({ tracks: [noteTrack('m', 'うた', 'learning.melody', 1, 0.1)] });
    expect(explainPredicate(byRole, short).reason).toContain('うた');
    expect(explainPredicate(volumeByRole, short).reason).toContain('うた');
  });

  it('改名した role トラックで project ステップが前進する', () => {
    const engine = loaded(undefined, makeLesson([makeStep({ kind: 'project', predicate: byRole })]));
    const renamed = makeProject({ tracks: [noteTrack('m', 'うた', 'learning.melody', 2)] });
    expect(engine.reconcileProject(renamed).advanced).toBe(true);
  });

  it('role 一致が1本以上あれば general の同名トラックは見ない', () => {
    const p = makeProject({
      tracks: [
        noteTrack('role', 'うた', 'learning.melody', 0, 0.1),
        noteTrack('plain', 'Melody', 'general', 5, 1),
      ],
    });
    expect(ids(p)).toEqual(['role']);
    expect(evaluateProjectPredicate(byRole, p)).toBe(false);
    expect(evaluateProjectPredicate(volumeByRole, p)).toBe(false);
  });

  it('role が不在なら general の同名トラックへ', () => {
    const p = makeProject({ tracks: [noteTrack('plain', 'Melody', 'general', 2)] });
    expect(ids(p)).toEqual(['plain']);
    expect(evaluateProjectPredicate(byRole, p)).toBe(true);
    expect(evaluateProjectPredicate(volumeByRole, p)).toBe(true);
  });

  it('別の learning role の同名トラックは対象外', () => {
    const onlyOther = makeProject({ tracks: [noteTrack('b', 'Melody', 'learning.bass', 5)] });
    expect(ids(onlyOther)).toEqual([]);
    expect(evaluateProjectPredicate(byRole, onlyOther)).toBe(false);
    expect(evaluateProjectPredicate(volumeByRole, onlyOther)).toBe(false);

    const withGeneral = makeProject({
      tracks: [
        noteTrack('b', 'Melody', 'learning.bass', 5),
        noteTrack('plain', 'Melody', 'general', 0),
      ],
    });
    expect(ids(withGeneral)).toEqual(['plain']);
    expect(evaluateProjectPredicate(byRole, withGeneral)).toBe(false);
  });

  it('role 指定のない predicate は名前一致のまま', () => {
    const byName: ProjectPredicate = { type: 'noteCountAtLeast', trackName: 'Melody', value: 2 };
    const sameName = makeProject({ tracks: [noteTrack('b', 'Melody', 'learning.bass', 2)] });
    expect(resolvePredicateTracks(sameName, { trackName: 'Melody' }).map((t) => t.id)).toEqual(['b']);
    expect(evaluateProjectPredicate(byName, sameName)).toBe(true);

    const renamed = makeProject({ tracks: [noteTrack('m', 'うた', 'learning.melody', 2)] });
    expect(evaluateProjectPredicate(byName, renamed)).toBe(false);
  });

  it('content の該当 predicate すべてに trackRole が付いている', () => {
    const predicates = ALL_LESSONS.flatMap((lesson) => lesson.steps).flatMap((step) =>
      step.goal.kind === 'project' &&
      (step.goal.predicate.type === 'noteCountAtLeast' ||
        step.goal.predicate.type === 'trackVolumeInRange')
        ? [step.goal.predicate]
        : [],
    );
    expect(predicates.length).toBeGreaterThan(0);
    for (const predicate of predicates) {
      expect(predicate.trackRole, predicate.trackName).toBe(
        `learning.${predicate.trackName.toLowerCase()}`,
      );
    }
  });
});

// ─── explainGoal ─────────────────────────────────────────────────────────────

const richProject = makeProject({
  bpm: 100,
  tracks: [
    noteTrack('c', 'Chords', 'learning.chords', 8),
    noteTrack('b', 'Bass', 'learning.bass', 8),
    noteTrack('m', 'Melody', 'learning.melody', 8),
    makeDrumTrack(
      Array.from({ length: 16 }, (_, i) => makeDrumEvent(i % 2 ? 'snare' : 'kick', i)),
    ),
  ],
  chordTrack: chords('C', 'G', 'Am', 'F'),
  sections: [makeSection('chorus')],
});

describe('explainGoal:', () => {
  it('project ゴールは explainPredicate と同値', () => {
    const predicates: ProjectPredicate[] = [
      { type: 'chordCountAtLeast', value: 2 },
      { type: 'progressionEquals', symbols: ['C', 'G', 'Am', 'F'] },
      { type: 'drumLaneActive', lane: 'kick', minSteps: 4 },
      { type: 'noteCountAtLeast', trackName: 'Melody', trackRole: 'learning.melody', value: 4 },
      { type: 'hasSection', sectionType: 'chorus' },
      { type: 'bpmInRange', min: 90, max: 110 },
      { type: 'trackVolumeInRange', trackName: 'Melody', min: 0.8, max: 1.2 },
    ];
    for (const predicate of predicates) {
      for (const p of [makeProject({ bpm: 200 }), richProject]) {
        const status = explainGoal(makeStep({ kind: 'project', predicate }), p, EMPTY_CTX);
        expect(status.kind).toBe('project');
        expect({
          satisfied: status.satisfied,
          grade: status.grade,
          reason: status.reason,
          nextAction: status.nextAction,
        }).toEqual(explainPredicate(predicate, p));
      }
    }
  });

  it('event ゴールは progress と grade が遷移し、current はクランプされる', () => {
    const step = makeStep({ kind: 'event', eventType: 'note.added', count: 3 });
    const at = (eventCount: number) => explainGoal(step, project, ctx({ eventCount }));

    expect(at(0)).toMatchObject({
      kind: 'event',
      satisfied: false,
      grade: 'needs_work',
      progress: { current: 0, required: 3 },
    });
    expect(at(1)).toMatchObject({
      satisfied: false,
      grade: 'close',
      progress: { current: 1, required: 3 },
    });
    expect(at(2)).toMatchObject({ grade: 'close', progress: { current: 2, required: 3 } });
    expect(at(3)).toMatchObject({
      satisfied: true,
      grade: 'success',
      nextAction: '',
      progress: { current: 3, required: 3 },
    });
    expect(at(99).progress).toEqual({ current: 3, required: 3 });
    expect(at(-5).progress).toEqual({ current: 0, required: 3 });

    const single = makeStep({ kind: 'event', eventType: 'transport.played' });
    expect(explainGoal(single, project, EMPTY_CTX).progress).toEqual({ current: 0, required: 1 });
  });

  it('不一致があると close になり reason が変わる', () => {
    const step = LESSON.steps[0]!;
    const lastMismatch = { stepId: step.id, source: 'event' } as const;
    for (const eventCount of [0, 1]) {
      const plain = explainGoal(step, project, ctx({ eventCount }));
      const mismatched = explainGoal(step, project, ctx({ eventCount, lastMismatch }));
      expect(mismatched.grade).toBe('close');
      expect(mismatched.satisfied).toBe(false);
      expect(mismatched.reason).not.toBe(plain.reason);
      expect(mismatched.progress).toEqual(plain.progress);
    }
  });

  it('exercise は回答すると close になり、正解を漏らさない', () => {
    const step = LESSON.steps[1]!;
    const before = explainGoal(step, project, EMPTY_CTX);
    const after = explainGoal(
      step,
      project,
      ctx({ exerciseAttempts: 1, lastMismatch: { stepId: step.id, source: 'exercise' } }),
    );
    expect(before).toMatchObject({ kind: 'exercise', satisfied: false, grade: 'needs_work' });
    expect(after).toMatchObject({ kind: 'exercise', satisfied: false, grade: 'close' });
    for (const status of [before, after]) {
      const text = `${status.reason}\n${status.nextAction}`;
      expect(text).not.toContain('正解の選択肢ブラボー');
      expect(text).not.toContain('解説テキストチャーリー');
    }
  });

  it('全コース全ステップで reason が非空、nextAction が空なのは satisfied の時だけ', () => {
    const contexts = (stepId: string): GoalContext[] => [
      EMPTY_CTX,
      ctx({ eventCount: 1 }),
      ctx({ eventCount: 99 }),
      ctx({ lastMismatch: { stepId, source: 'event' } }),
      ctx({ exerciseAttempts: 3, lastMismatch: { stepId, source: 'exercise' } }),
    ];
    for (const lesson of ALL_LESSONS) {
      for (const step of lesson.steps) {
        for (const p of [makeProject(), richProject]) {
          for (const context of contexts(step.id)) {
            const status = explainGoal(step, p, context);
            const label = `${step.id} ${JSON.stringify(context)}`;
            expect(status.kind, label).toBe(step.goal.kind);
            expect(status.reason.trim().length, label).toBeGreaterThan(0);
            expect(status.nextAction === '', label).toBe(status.satisfied);
            expect(status.grade === 'success', label).toBe(status.satisfied);
            if (step.goal.kind === 'exercise' && step.exercise) {
              expect(`${status.reason}${status.nextAction}`, label).not.toContain(
                step.exercise.explanation,
              );
            }
          }
        }
      }
    }
  });

  it.each([1, 2])('進行に余分なコードが %i 個あれば「N個中N個一致」ではなく超過数を出す', (k) => {
    const predicate: ProjectPredicate = {
      type: 'progressionEquals',
      symbols: ['C', 'G', 'Am', 'F'],
    };
    const p = makeProject({
      chordTrack: chords('C', 'G', 'Am', 'F', ...Array.from({ length: k }, () => 'C')),
    });
    for (const status of [
      explainPredicate(predicate, p),
      explainGoal(makeStep({ kind: 'project', predicate }), p, EMPTY_CTX),
    ]) {
      const text = `${status.reason}\n${status.nextAction}`;
      expect(status.satisfied).toBe(false);
      expect(status.nextAction).not.toBe('');
      expect(text).not.toMatch(/(\d+)個中\1個一致/);
      expect(text).toContain(`${k}個多い`);
    }
  });
});

// ─── mismatch ────────────────────────────────────────────────────────────────

describe('mismatch:', () => {
  const eventMismatch = { stepId: 'p1-s1', source: 'event' };

  it('読み込み直後は GoalContext の3値が初期値', () => {
    expect(loaded().getState()).toMatchObject(EMPTY_CTX);
  });

  it('型が一致して match が不一致なら記録し、count は変えない', () => {
    const engine = loaded();
    expect(engine.handleEvent(noteAdded('Melody'), project).advanced).toBe(false);
    expect(engine.getState()).toMatchObject({ eventCount: 0, lastMismatch: eventMismatch });
  });

  it('イベントの型違いは何も変えない', () => {
    const engine = loaded();
    engine.handleEvent(played, project);
    expect(engine.getState()).toMatchObject({ eventCount: 0, lastMismatch: null });

    engine.handleEvent(noteAdded('Bass'), project);
    engine.handleEvent(noteAdded('Melody'), project);
    engine.handleEvent(played, project);
    expect(engine.getState()).toMatchObject({ eventCount: 1, lastMismatch: eventMismatch });
  });

  it('一致するイベントで消える(前進しなくても)', () => {
    const engine = loaded();
    engine.handleEvent(noteAdded('Melody'), project);
    engine.handleEvent(noteAdded('Bass'), project);
    expect(engine.getState()).toMatchObject({ stepIndex: 0, eventCount: 1, lastMismatch: null });
  });

  it('前進で消え、次のステップの値になる', () => {
    const engine = loaded();
    engine.handleEvent(noteAdded('Bass'), project);
    engine.handleEvent(noteAdded('Melody'), project);
    engine.handleEvent(noteAdded('Bass'), project);
    expect(engine.getState()).toMatchObject({ stepIndex: 1, ...EMPTY_CTX });
  });

  it('演習は採点時だけ attempts が増え、正解で前進すると消える', () => {
    const engine = atExercise();
    engine.handleEvent(noteAdded('Bass'), project);
    expect(engine.getState().exerciseAttempts).toBe(0);

    engine.answerExercise(wrongAnswer);
    expect(engine.getState()).toMatchObject({
      exerciseAttempts: 1,
      lastMismatch: { stepId: 'p1-s2', source: 'exercise' },
    });
    engine.answerExercise(wrongAnswer);
    expect(engine.getState().exerciseAttempts).toBe(2);

    engine.answerExercise(rightAnswer);
    expect(engine.getState()).toMatchObject({ stepIndex: 2, ...EMPTY_CTX });
    engine.answerExercise(wrongAnswer); // 演習ではないステップ
    expect(engine.getState().exerciseAttempts).toBe(0);
  });

  it('reset と再 load で消える', () => {
    const reset = loaded();
    reset.handleEvent(noteAdded('Melody'), project);
    reset.resetLesson();
    expect(reset.getState()).toMatchObject(EMPTY_CTX);

    const reloaded = loaded();
    reloaded.handleEvent(noteAdded('Melody'), project);
    reloaded.loadLesson(LESSON);
    expect(reloaded.getState()).toMatchObject(EMPTY_CTX);
  });
});

// ─── resetLesson ─────────────────────────────────────────────────────────────

describe('resetLesson:', () => {
  const expectPristine = (engine: TutorialEngine) => {
    expect(engine.getState()).toMatchObject({ stepIndex: 0, status: 'inProgress', ...EMPTY_CTX });
    const progress = engine.toProgress()!;
    expect(progress.currentStep).toBe(0);
    expect(Object.values(progress.eventCounts ?? {}).every((n) => n === 0)).toBe(true);
    expect(Object.values(progress.attempts ?? {}).every((n) => n === 0)).toBe(true);
  };

  it('途中から最初に戻し、カウンタを全部消す', () => {
    const engine = atExercise();
    engine.answerExercise(wrongAnswer);
    engine.resetLesson();
    expectPristine(engine);

    // 前の回のカウントが残っていれば 1 回で前進してしまう。
    engine.handleEvent(noteAdded('Bass'), project);
    expect(engine.getState()).toMatchObject({ stepIndex: 0, eventCount: 1 });
  });

  it('完了状態からも最初に戻せる', () => {
    const engine = atExercise();
    engine.answerExercise(rightAnswer);
    engine.handleEvent(chordAdded('C'), project);
    engine.reconcileProject(project);
    expect(engine.getState().status).toBe('completed');

    engine.resetLesson();
    expectPristine(engine);
  });

  it('読み込み前に呼んでも idle のまま', () => {
    const engine = new TutorialEngine();
    expect(() => engine.resetLesson()).not.toThrow();
    expect(engine.getState().status).toBe('idle');
  });
});

// ─── progress ────────────────────────────────────────────────────────────────

describe('progress:', () => {
  it('v1 の保存データは従来の位置から再開する', () => {
    const v1 = rawProgress({ currentStep: 2, eventCounts: { 'p1-s1': 2 } });
    expect(normalizeSavedProgress(v1, LESSON)).toMatchObject({
      lessonId: 'p1',
      status: 'inProgress',
      currentStep: 2,
    });
    expect(loaded(v1).getState().stepIndex).toBe(2);
  });

  it('toProgress → JSON → 再読み込みで往復できる', () => {
    const roundTrip = (engine: TutorialEngine) => {
      const progress = engine.toProgress()!;
      expect(progress.schemaVersion).toBe(2);
      expect(progress.stepId).toBe(engine.getState().currentStep!.id);
      return loaded(
        normalizeSavedProgress(JSON.parse(JSON.stringify(progress)), LESSON) ?? undefined,
      );
    };

    const counting = loaded();
    counting.handleEvent(noteAdded('Bass'), project);
    expect(roundTrip(counting).getState()).toMatchObject({ stepIndex: 0, eventCount: 1 });

    const answering = atExercise();
    answering.answerExercise(wrongAnswer);
    expect(answering.toProgress()!.attempts?.['p1-s2']).toBe(1);
    expect(roundTrip(answering).getState()).toMatchObject({ stepIndex: 1, exerciseAttempts: 1 });
  });

  it('projectId は normalize で失われない', () => {
    expect(normalizeSavedProgress(rawProgress({ projectId: 'proj-1' }), LESSON)?.projectId).toBe(
      'proj-1',
    );
  });

  it.each<[string, unknown, number]>([
    ['-1', -1, 0],
    ['NaN', Number.NaN, 0],
    ['Infinity', Number.POSITIVE_INFINITY, 0],
    ['1.7', 1.7, 1],
    ['999', 999, 3],
    ["文字列 '2'", '2', 0],
    ['欠落', undefined, 0],
  ])('currentStep=%s をクランプする', (_label, currentStep, expected) => {
    const raw = rawProgress({ currentStep });
    expect(normalizeSavedProgress(raw, LESSON)?.currentStep).toBe(expected);
    const state = loaded(raw).getState();
    expect(state.stepIndex).toBe(expected);
    expect(state.currentStep?.id).toBe(LESSON.steps[expected]!.id);
  });

  it('stepId がレッスンにあれば index より優先し、無ければ index を使う', () => {
    const known = rawProgress({ currentStep: 0, stepId: 'p1-s3', schemaVersion: 2 });
    expect(normalizeSavedProgress(known, LESSON)?.currentStep).toBe(2);
    expect(loaded(known).getState().currentStep?.id).toBe('p1-s3');

    const unknown = rawProgress({ currentStep: 1, stepId: 'ghost', schemaVersion: 2 });
    expect(loaded(unknown).getState().currentStep?.id).toBe('p1-s2');
  });

  it.each(['done', 5, undefined])('不正な status %s は inProgress', (status) => {
    expect(normalizeSavedProgress(rawProgress({ status }), LESSON)?.status).toBe('inProgress');
  });

  it('counts / attempts はレッスンの stepId と有限数だけ残してクランプする', () => {
    const result = normalizeSavedProgress(
      rawProgress({
        eventCounts: { 'p1-s1': 999, 'p1-s3': -4, ghost: 1 },
        attempts: { 'p1-s2': 1e9, ghost: 1 },
      }),
      LESSON,
    )!;
    expect(result.eventCounts).toEqual({ 'p1-s1': 2, 'p1-s3': 0 });
    expect(result.attempts).toEqual({ 'p1-s2': 9999 });
    expect(
      normalizeSavedProgress(rawProgress({ attempts: { 'p1-s2': -3 } }), LESSON)?.attempts,
    ).toEqual({ 'p1-s2': 0 });
  });

  it.each<[string, unknown]>([
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['文字列', '1'],
    ['null', null],
    ['object', {}],
  ])('counts / attempts の %s は捨てる', (_label, value) => {
    const result = normalizeSavedProgress(
      rawProgress({ eventCounts: { 'p1-s1': value }, attempts: { 'p1-s2': value } }),
      LESSON,
    )!;
    expect(Object.keys(result.eventCounts ?? {})).toEqual([]);
    expect(Object.keys(result.attempts ?? {})).toEqual([]);
  });

  it.each<[string, unknown]>([
    ['文字列', 'broken'],
    ['数値', 3],
    ['null', null],
    ['配列', [1, 2]],
  ])('counts / attempts 全体が%sでも投げない', (_label, value) => {
    const result = normalizeSavedProgress(
      rawProgress({ eventCounts: value, attempts: value }),
      LESSON,
    )!;
    expect(Object.keys(result.eventCounts ?? {})).toEqual([]);
    expect(Object.keys(result.attempts ?? {})).toEqual([]);
  });

  it('敵対キー(__proto__ など)を取り込まず、prototype を汚さない', () => {
    const raw: unknown = JSON.parse(
      '{"lessonId":"p1","status":"inProgress","currentStep":0,"stepId":"__proto__",' +
        '"updatedAt":"2025-01-01T00:00:00.000Z",' +
        '"eventCounts":{"__proto__":{"polluted":1},"constructor":5,"toString":7,"p1-s1":1},' +
        '"attempts":{"__proto__":9,"hasOwnProperty":2,"prototype":3,"p1-s2":3}}',
    );
    const result = normalizeSavedProgress(raw, LESSON)!;
    expect(result.currentStep).toBe(0);
    expect(Object.keys(result.eventCounts ?? {})).toEqual(['p1-s1']);
    expect(Object.keys(result.attempts ?? {})).toEqual(['p1-s2']);
    expect((result.eventCounts as unknown as { polluted?: unknown }).polluted).toBeUndefined();
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
    expect(loaded(raw).getState()).toMatchObject({ stepIndex: 0, eventCount: 1 });
  });

  it.each<[string, unknown]>([
    ['null', null],
    ['undefined', undefined],
    ['数値', 1],
    ['文字列', 'x'],
    ['真偽値', true],
    ['配列', []],
    ['lessonId なし', { status: 'inProgress', currentStep: 0 }],
    ['lessonId が数値', rawProgress({ lessonId: 1 })],
    ['別レッスンの lessonId', rawProgress({ lessonId: 'other' })],
  ])('不正な入力(%s)は null', (_label, value) => {
    expect(normalizeSavedProgress(value, LESSON)).toBeNull();
  });

  it('lesson 引数なしでも使える', () => {
    expect(normalizeSavedProgress(rawProgress({ currentStep: 1 }))).toMatchObject({
      lessonId: 'p1',
      currentStep: 1,
    });
    expect(normalizeSavedProgress('x')).toBeNull();
  });

  it('steps が空のレッスンでも投げず、stepIndex は負にならない', () => {
    const empty = makeLesson([], 'p1');
    const raw = rawProgress({ currentStep: 3, stepId: 'p1-s1', eventCounts: { 'p1-s1': 1 } });
    expect(() => normalizeSavedProgress(raw, empty)).not.toThrow();
    expect(normalizeSavedProgress(raw, empty)?.currentStep ?? 0).toBe(0);

    for (const progress of [undefined, raw]) {
      const engine = loaded(progress, empty);
      expect(engine.getState()).toMatchObject({ stepIndex: 0, currentStep: null });
      expect(() => engine.handleEvent(played, project)).not.toThrow();
      expect(() => engine.toProgress()).not.toThrow();
      engine.resetLesson();
      expect(engine.getState().stepIndex).toBe(0);
    }
  });
});
