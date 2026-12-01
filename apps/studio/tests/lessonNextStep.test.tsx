import { describe, expect, it } from 'vitest';
import { getLessonCourseContext } from '../src/features/tutorial/lessonFlow';

describe('getLessonCourseContext', () => {
  it('resolves course position and next lesson for compose-1', () => {
    const ctx = getLessonCourseContext('compose-1');
    expect(ctx).not.toBeNull();
    expect(ctx!.courseId).toBe('compose');
    expect(ctx!.lessonIndex).toBe(1);
    expect(ctx!.totalLessons).toBe(5);
    expect(ctx!.nextLesson?.id).toBe('compose-2');
  });

  it('returns null nextLesson at the final lesson of a course', () => {
    const ctx = getLessonCourseContext('compose-5');
    expect(ctx).not.toBeNull();
    expect(ctx!.lessonIndex).toBe(5);
    expect(ctx!.totalLessons).toBe(5);
    expect(ctx!.nextLesson).toBeNull();
  });

  it('returns null for an unknown lesson id', () => {
    expect(getLessonCourseContext('non-existent-lesson')).toBeNull();
  });
});
