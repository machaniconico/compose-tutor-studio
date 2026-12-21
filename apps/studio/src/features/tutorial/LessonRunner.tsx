// Lesson runner — drives a single active lesson. Shows the current step's
// title / instruction (何をするか) / explanation (なぜか), a hint button cycling
// engine hints, a progress bar (step x/y), the exercise UI for exercise steps,
// and a 中断 button that returns to the browser keeping progress.

import {
  explainGoal,
  getLessonById,
  type PredicateGrade,
  type TutorialLessonStep,
} from '@cts/tutorial-engine';
import { useStore } from '../../state/store';
import { setUiPreferences, useUiPreferences } from '../../state/uiPreferences';
import { focusLessonTarget, resolveStepFocusTarget } from './lessonFocusTarget';
import { continueOnCurrentProject, requestHint, startLesson, stopLesson } from '../../state/tutorialBridge';
import { useTutorialBridge } from './useTutorialBridge';
import { ExerciseView } from './ExerciseView';
import { TermText } from '../common/Term';
import { IconTip } from '../common/Icons';
import { getCourseCompletion, getLessonCourseContext } from './lessonFlow';

const GRADE_LABELS: Record<PredicateGrade, string> = {
  success: '達成',
  close: 'もう少し',
  needs_work: 'これから',
};

/** Render the active lesson, or null when none is running. */
export function LessonRunner() {
  const { engineState, hint, projectMismatch } = useTutorialBridge();
  const project = useStore((s) => s.project);
  const dimming = useUiPreferences().lessonFocusDimming !== false;
  if (!engineState || engineState.status === 'idle') return null;

  const lesson = getLessonById(engineState.lessonId);
  const courseContext = getLessonCourseContext(engineState.lessonId);
  const total = lesson ? lesson.steps.length : 0;
  const stepNo = Math.min(engineState.stepIndex + 1, Math.max(total, 1));
  const step: TutorialLessonStep | null = engineState.currentStep;
  const completed = engineState.status === 'completed';
  const progressPct = total > 0 ? Math.round((stepNo / total) * 100) : 0;
  const feedback = !completed && step && !projectMismatch ? explainGoal(step, project, engineState) : null;
  const courseDone = completed && courseContext?.nextLesson === null &&
    getCourseCompletion(engineState.lessonId)?.allCompleted;
  const restart = (
    <button
      type="button"
      className="lesson-runner__restart"
      onClick={() => {
        if (completed || window.confirm('このレッスンの進み具合を消して、いまの曲で最初からやり直しますか？')) {
          startLesson(engineState.lessonId, { restart: true });
        }
      }}
    >
      最初からやり直す
    </button>
  );
  const focusTarget = step ? resolveStepFocusTarget(step, engineState.stepIndex) : null;

  return (
    <div className="lesson-runner">
      <div className="lesson-runner__bar">
        <button type="button" className="lesson-runner__back" onClick={() => stopLesson()}>
          ← 中断して一覧へ戻る
        </button>
        <span className="lesson-runner__progress-text">
          ステップ {stepNo} / {total}
        </span>
      </div>

      <div className="lesson-runner__progress" aria-hidden="true">
        <div className="lesson-runner__progress-fill" style={{ width: `${progressPct}%` }} />
      </div>

      {!completed && !projectMismatch ? (
        <button
          type="button"
          className="lesson-runner__dim-toggle"
          aria-pressed={dimming}
          onClick={() => setUiPreferences({ lessonFocusDimming: !dimming })}
        >
          集中ハイライト：{dimming ? 'オン' : 'オフ'}
        </button>
      ) : null}

      {courseContext ? (
        <p className="lesson-runner__course-meta">
          {courseContext.courseTitle} {courseContext.lessonIndex} / {courseContext.totalLessons}
        </p>
      ) : null}
      <h3 className="lesson-runner__lesson-title">{lesson?.title}</h3>

      {projectMismatch ? (
        <div role="alert" className="lesson-runner__block lesson-runner__mismatch">
          <strong>前回と違う曲を開いています</strong>
          <p>レッスンを一時停止しました。元の曲を開くと、続きから再開できます。</p>
          <button type="button" className="lesson-runner__next-btn" onClick={continueOnCurrentProject}>
            いまの曲で続ける
          </button>
          {restart}
        </div>
      ) : completed ? (
        <div className="lesson-runner__done">
          <p className="lesson-runner__done-emoji">🎉</p>
          <p>
            {courseContext?.nextLesson
              ? 'このレッスンは完了しました！このまま次のステップへ進めます。'
              : courseDone
                ? 'このコースをすべて完了しました！上の「保存」や「書き出し」で作品を残しましょう。'
                : 'このレッスンは完了しました！一覧から他のレッスンを選べます。'}
          </p>
          <div className="lesson-runner__done-actions">
            {courseContext?.nextLesson ? (
              <button
                type="button"
                className="lesson-runner__next-btn"
                onClick={() => startLesson(courseContext.nextLesson!.id)}
              >
                次へ進む：{courseContext.nextLesson.title} →
              </button>
            ) : null}
            <button type="button" className="lesson-runner__back" onClick={() => stopLesson()}>
              一覧へ戻る
            </button>
          </div>
        </div>
      ) : step ? (
        <div className="lesson-runner__step">
          <p className="lesson-runner__step-title">{step.title}</p>

          <div className="lesson-runner__block">
            <span className="lesson-runner__label">やること</span>
            <p>{step.instruction}</p>
          </div>

          <div className="lesson-runner__block lesson-runner__why">
            <span className="lesson-runner__label">なぜ？</span>
            <p>
              <TermText text={step.explanation} />
            </p>
          </div>

          {focusTarget ? (
            <button
              type="button"
              className="lesson-runner__focus-jump"
              onClick={() => focusLessonTarget(focusTarget.targetIds)}
            >
              次の操作対象へフォーカスを移す →
            </button>
          ) : null}

          {feedback ? (
            <div
              className={`lesson-runner__block lesson-runner__feedback is-${feedback.grade}`}
              role="status"
            >
              <span className="lesson-runner__label">
                いまの状態: {GRADE_LABELS[feedback.grade]}
              </span>
              <p>{feedback.reason}</p>
              {feedback.nextAction ? (
                <p className="lesson-runner__next-action">{feedback.nextAction}</p>
              ) : null}
            </div>
          ) : null}

          {step.goal.kind === 'exercise' && step.exercise ? (
            <ExerciseView key={step.id} exercise={step.exercise} />
          ) : null}

          {step.hints.length > 0 ? (
            <div className="lesson-runner__hints">
              <button
                type="button"
                className="lesson-runner__hint-btn"
                onClick={() => requestHint()}
              >
                ヒントを見る
              </button>
              {hint ? <p className="lesson-runner__hint"><IconTip /> {hint}</p> : null}
            </div>
          ) : null}
        </div>
      ) : null}
      {!projectMismatch && restart}
    </div>
  );
}
