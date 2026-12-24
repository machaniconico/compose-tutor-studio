// Course / lesson browser shown in the チュートリアル tab when no lesson is running.
// Lists ALL_COURSES with their lessons; each lesson card shows its saved status
// and step count, and clicking starts (or resumes) it.

import {
  ALL_COURSES,
  getLessonById,
  type LessonStatus,
  type TutorialLesson,
} from '@cts/tutorial-engine';
import {
  getReviewItems,
  lessonSavedStep,
  lessonStatus,
  startLesson,
} from '../../state/tutorialBridge';
import { useTutorialBridge } from './useTutorialBridge';
import './learningPolish.css';

const STATUS_LABEL: Record<LessonStatus, string> = {
  idle: '未開始',
  inProgress: '進行中',
  completed: '完了',
};

/** Browse courses and lessons; start/resume on click. */
export function LessonBrowser() {
  useTutorialBridge();
  const reviews = getReviewItems();
  return (
    <div className="lesson-browser">
      <p className="panel-section__title">レッスン一覧</p>
      {reviews.length > 0 && (
        <section className="course-card" aria-labelledby="lesson-review-title">
          <h3 id="lesson-review-title" className="course-card__title">あとで復習する</h3>
          <ul className="lesson-list">
            {reviews.map(item => (
              <li key={item.lessonId} className="lesson-review">
                <div>
                  <strong>{item.lessonTitle}</strong>
                  <span>
                    {item.skippedCount || item.assistedCount
                      ? `スキップ ${item.skippedCount}・お手本 ${item.assistedCount}`
                      : item.isDue ? '復習の時期です' : '復習中'}
                  </span>
                </div>
                <button
                  type="button"
                  aria-label={`${item.lessonTitle}を復習する`}
                  onClick={() => startLesson(item.lessonId, { restart: true })}
                >
                  復習する
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {ALL_COURSES.map((course) => {
        const lessons = course.lessonIds
          .map((id) => getLessonById(id))
          .filter((l): l is TutorialLesson => Boolean(l));
        const completedCount = lessons.filter((l) => lessonStatus(l.id) === 'completed').length;
        const pct = lessons.length > 0 ? Math.round((completedCount / lessons.length) * 100) : 0;
        return (
          <section key={course.id} className="course-card">
            <div className="course-card__head">
              <h3 className="course-card__title">{course.title}</h3>
              <span className="course-card__count">
                {completedCount} / {lessons.length} 完了
              </span>
            </div>
            <div className="course-card__progress" aria-hidden="true">
              <div className="course-card__progress-fill" style={{ width: `${pct}%` }} />
            </div>
            <p className="course-card__desc">{course.description}</p>
            <ul className="lesson-list">
              {lessons.map((lesson) => (
                <LessonCard key={lesson.id} lesson={lesson} />
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

function LessonCard({ lesson }: { lesson: TutorialLesson }) {
  const status = lessonStatus(lesson.id);
  const savedStep = lessonSavedStep(lesson.id);
  const stepCount = lesson.steps.length;
  const cta =
    status === 'completed' ? 'もう一度' : status === 'inProgress' ? '再開する' : '始める';

  return (
    <li className="lesson-card">
      <button
        type="button"
        className={`lesson-card__btn is-${status}`}
        onClick={() => startLesson(lesson.id)}
      >
        <span className="lesson-card__head">
          <span className="lesson-card__title">{lesson.title}</span>
          <span className={`lesson-status lesson-status--${status}`}>
            {STATUS_LABEL[status]}
          </span>
        </span>
        <span className="lesson-card__desc">{lesson.description}</span>
        <span className="lesson-card__meta">
          {status === 'inProgress'
            ? `ステップ ${Math.min(savedStep + 1, stepCount)} / ${stepCount}`
            : `全 ${stepCount} ステップ`}
          <span className="lesson-card__cta">{cta}</span>
        </span>
      </button>
    </li>
  );
}
