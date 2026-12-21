import {
  ALL_COURSES,
  getLessonById,
  type TutorialLesson,
} from '@cts/tutorial-engine';
import { lessonStatus } from '../../state/tutorialBridge';

export type LessonCourseContext = Readonly<{
  courseId: string;
  courseTitle: string;
  lessonIndex: number;
  totalLessons: number;
  nextLesson: TutorialLesson | null;
}>;

/** Resolve where a lesson sits in its course and which lesson comes next. */
export function getLessonCourseContext(lessonId: string): LessonCourseContext | null {
  for (const course of ALL_COURSES) {
    const idx = course.lessonIds.indexOf(lessonId);
    if (idx === -1) continue;
    const nextId = course.lessonIds[idx + 1] ?? null;
    return {
      courseId: course.id,
      courseTitle: course.title,
      lessonIndex: idx + 1,
      totalLessons: course.lessonIds.length,
      nextLesson: nextId ? getLessonById(nextId) ?? null : null,
    };
  }
  return null;
}

export function getCourseCompletion(lessonId: string): { allCompleted: boolean } | null {
  const course = ALL_COURSES.find((item) => item.lessonIds.includes(lessonId));
  if (!course) return null;
  return { allCompleted: course.lessonIds.every((id) => lessonStatus(id) === 'completed') };
}
