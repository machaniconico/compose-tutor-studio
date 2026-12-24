import { beatsPerBar, MAX_PROJECT_LENGTH_BARS } from '@cts/project-model';
import { assert, describe, expect, it } from 'vitest';
import {
  ALL_COURSES,
  ALL_LESSONS,
  checkRequires,
  explainGoal,
  getLessonById,
  resolveStepExplanation,
  resolveStepInstruction,
  type TheoryLevel,
  type TutorialLessonStep,
} from '../src/index.js';
import { makeProject } from './helpers.js';

const theoryLevels = ['beginner', 'standard', 'advanced'] as const satisfies readonly TheoryLevel[];
const blankProject = makeProject();
const blankContext = { eventCount: 0, lastMismatch: null, exerciseAttempts: 0 };
const allSteps = ALL_LESSONS.flatMap((lesson) => lesson.steps);

function expectUniqueIds(kind: string, items: readonly { id: string }[]): void {
  const seen = new Set<string>();
  for (const { id } of items) {
    expect(seen.has(id), `Duplicate ${kind} ID: ${id}`).toBe(false);
    seen.add(id);
  }
}

function expectNonBlank(value: unknown, field: string): void {
  expect(value, field).toBeTypeOf('string');
  expect(value, field).toMatch(/\S/);
}

describe('content integrity', () => {
  it('has unique course, lesson, and step IDs', () => {
    expectUniqueIds('course', ALL_COURSES);
    expectUniqueIds('lesson', ALL_LESSONS);
    expectUniqueIds('step', allSteps);
  });

  for (const course of ALL_COURSES) {
    it(`${course.id} refers to registered lessons`, () => {
      for (const lessonId of course.lessonIds) {
        expect(getLessonById(lessonId)?.id, `Missing lesson: ${lessonId}`).toBe(lessonId);
      }
    });
  }

  for (const lesson of ALL_LESSONS) {
    describe(lesson.id, () => {
      it('has at least one step', () => {
        expect(lesson.steps.length).toBeGreaterThan(0);
      });

      for (const step of lesson.steps) {
        it(`${step.id} has readable instructions, explanations, and goal feedback`, () => {
          expectNonBlank(step.title, 'title');
          expectNonBlank(step.instruction, 'instruction');
          expectNonBlank(step.explanation, 'explanation');
          expectNonBlank(explainGoal(step, blankProject, blankContext).reason, 'goal reason');

          for (const level of theoryLevels) {
            expectNonBlank(resolveStepExplanation(step, level), `${level} explanation`);
          }
          expectNonBlank(resolveStepInstruction(step, true), 'simple instruction');
          expectNonBlank(resolveStepInstruction(step, false), 'full instruction');
        });

        if (step.goal.kind === 'exercise') {
          it(`${step.id} has an exercise with valid answer indices`, () => {
            const { exercise } = step;
            assert(exercise, 'Missing exercise');
            const choiceCount = exercise.choices.length;
            expect(choiceCount).toBeGreaterThan(0);

            if (exercise.kind === 'multipleChoice') {
              expect(Number.isInteger(exercise.correctIndex)).toBe(true);
              expect(exercise.correctIndex).toBeGreaterThanOrEqual(0);
              expect(exercise.correctIndex).toBeLessThan(choiceCount);
            } else {
              expect([...exercise.correctOrder].sort((a, b) => a - b)).toEqual(
                Array.from({ length: choiceCount }, (_, index) => index),
              );
            }
          });
        }

        const { requires, demo } = step;
        if (requires !== undefined) {
          it(`${step.id} has valid prerequisites`, () => {
            expect(() => checkRequires(requires, blankProject)).not.toThrow();
            for (const requirement of requires) {
              switch (requirement.type) {
                case 'minBars':
                  expect(Number.isInteger(requirement.bars), 'minBars must be a whole number').toBe(true);
                  expect(requirement.bars).toBeGreaterThan(0);
                  expect(requirement.bars).toBeLessThanOrEqual(MAX_PROJECT_LENGTH_BARS);
                  break;
                case 'minBeats':
                  expect(Number.isFinite(requirement.beats), 'minBeats must be finite').toBe(true);
                  expect(requirement.beats).toBeGreaterThan(0);
                  break;
                case 'chordTrackMaxCount':
                  expect(Number.isInteger(requirement.maxCount), 'chordTrackMaxCount must be a whole number').toBe(true);
                  expect(requirement.maxCount).toBeGreaterThanOrEqual(0);
                  break;
              }
            }
          });
        }

        if (demo !== undefined) {
          it(`${step.id} has a demo summary and at least one demo item`, () => {
            expectNonBlank(demo.summary, 'demo summary');
            const items = demo.kind === 'notes' ? demo.notes : demo.kind === 'chords' ? demo.symbols : demo.steps;
            expect(Array.isArray(items)).toBe(true);
            expect(items.length).toBeGreaterThan(0);
          });
        }

        if (demo?.kind === 'notes') {
          it(`${step.id} requires enough room for its note demo in 3/4`, () => {
            const endBeat = Math.max(...demo.notes.map(note => note.startBeat + note.durationBeats));
            expect(requires?.some(requirement =>
              (requirement.type === 'minBeats' && requirement.beats >= endBeat) ||
              (requirement.type === 'minBars' && requirement.bars * beatsPerBar([3, 4]) >= endBeat),
            )).toBe(true);
          });
        }
      }
    });
  }

  it.each(allSteps)('$id has a short instruction and explanations for every level', (step) => {
    expectNonBlank(step.shortInstruction, 'shortInstruction');
    for (const level of theoryLevels) {
      expectNonBlank(step.explanationByLevel?.[level], `explanationByLevel.${level}`);
    }
  });
});

describe('step text resolution', () => {
  const step: TutorialLessonStep = {
    id: 'test-step',
    title: '練習',
    instruction: ' 元の指示。 ',
    explanation: ' 元の説明。 ',
    goal: { kind: 'exercise' },
    hints: [],
  };

  it('trims the requested level and falls back verbatim for missing or blank text', () => {
    const leveledStep = {
      ...step,
      explanationByLevel: { beginner: ' やさしい説明。\n', advanced: '\t　' },
    };
    expect(resolveStepExplanation(leveledStep, 'beginner')).toBe('やさしい説明。');
    expect(resolveStepExplanation(leveledStep, 'standard')).toBe(step.explanation);
    expect(resolveStepExplanation(leveledStep, 'advanced')).toBe(step.explanation);
    expect(resolveStepExplanation(step, 'beginner')).toBe(step.explanation);
  });

  it('trims short instructions in simple mode and returns the full instruction verbatim otherwise', () => {
    const shortStep = { ...step, shortInstruction: ' 短い指示。\n' };
    expect(resolveStepInstruction(shortStep, true)).toBe('短い指示。');
    expect(resolveStepInstruction(shortStep, false)).toBe(step.instruction);
    expect(resolveStepInstruction({ ...step, shortInstruction: '\t　' }, true)).toBe(step.instruction);
    expect(resolveStepInstruction(step, true)).toBe(step.instruction);
  });
});
