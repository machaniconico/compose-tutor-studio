import { useId, useRef, useState } from 'react';
import {
  applyStepDemo, previewStepDemo, requestHint, skipCurrentStep, stopStepDemoPreview,
} from '../../state/tutorialBridge';
import { useTutorialBridge } from './useTutorialBridge';

export function LessonRescueBar() {
  const { engineState, hint, stuckAssessment, demoPreviewing } = useTutorialBridge();
  const [confirming, setConfirming] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const summaryId = useId();
  const reviewId = useId();
  const step = engineState?.currentStep;
  if (!step || !engineState || engineState.status !== 'inProgress') return null;
  const { demo } = step;
  const remaining = engineState.totalHints - engineState.hintIndex - 1;
  const suggestions = {
    1: '迷ったら、ヒントを見てみましょう。',
    2: 'お手本を聴いて、音を確かめてみましょう。',
    3: step.goal.kind === 'project'
      ? 'お手本を今の曲に適用して、音の並びを確認できます。'
      : 'もう一度お手本を聴くか、あとで復習できます。',
    4: '難しいときは、スキップしてあとで復習できます。',
  };

  return (
    <section className="lesson-help" aria-label="ステップのヒントと練習">
      {stuckAssessment?.stuck && (
        <p className="lesson-help__suggestion" role="status" aria-atomic="true">
          {suggestions[stuckAssessment.suggestedLevel]}
        </p>
      )}
      {engineState.totalHints > 0 && (
        <button type="button" onClick={requestHint} disabled={engineState.hintsExhausted}>
          {engineState.hintsExhausted ? 'ヒントはすべて表示しました' : `ヒントを見る (残り ${remaining})`}
        </button>
      )}
      <div aria-live="polite" aria-atomic="true">
        {hint && <p>{hint}</p>}
        {hint && engineState.hintsExhausted && demo && (
          <p>次は「お手本を聴く」で音を確認できます。曲は変わりません。</p>
        )}
      </div>
      {demo && (
        <button type="button" onClick={demoPreviewing ? stopStepDemoPreview : previewStepDemo}>
          {demoPreviewing ? '試聴を止める' : 'お手本を聴く'}
        </button>
      )}
      {demo && step.goal.kind === 'project' && (
        <>
          <button ref={trigger} type="button" aria-expanded={confirming} onClick={() => setConfirming(!confirming)}>
            お手本を適用する
          </button>
          {confirming && (
            <div className="lesson-help__confirm" role="group" aria-labelledby={summaryId}>
              <p id={summaryId} aria-live="polite">
                {demo.summary} 「元に戻す」（Ctrl+Z）を1回押すと、適用前の曲に戻せます。
              </p>
              <button type="button" onClick={() => {
                setConfirming(false);
                trigger.current?.focus();
              }}>キャンセル</button>
              <button type="button" className="lesson-help__primary" aria-describedby={summaryId}
                onClick={applyStepDemo}>今の曲に適用する</button>
            </div>
          )}
        </>
      )}
      <button type="button" onClick={skipCurrentStep} aria-describedby={reviewId}>
        このステップをスキップ
      </button>
      <p id={reviewId}>スキップした手順はあとで復習できます。</p>
    </section>
  );
}
