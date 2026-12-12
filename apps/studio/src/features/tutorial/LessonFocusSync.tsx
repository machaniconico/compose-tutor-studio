// レッスン中の操作対象へ目印(data-lesson-*)を付ける。画面には何も描かない。
// 右パネルのタブを切り替えても消えないよう、App の直下に置く。

import { useEffect } from 'react';
import { useUiPreferences } from '../../state/uiPreferences';
import { findLessonTargetElement, resolveStepFocusTarget } from './lessonFocusTarget';
import { useTutorialBridge } from './useTutorialBridge';
import './learningPolish.css';

const TARGET_ATTR = 'data-lesson-active-target';
const BADGE_ATTR = 'data-lesson-step-badge';

function unmark(element: Element): void {
  element.removeAttribute(TARGET_ATTR);
  element.removeAttribute(BADGE_ATTR);
}

export function LessonFocusSync() {
  const { engineState } = useTutorialBridge();
  const dimming = useUiPreferences().lessonFocusDimming !== false;
  const step = engineState?.status === 'inProgress' ? engineState.currentStep : null;
  const focus = step ? resolveStepFocusTarget(step, engineState!.stepIndex) : null;
  const active = step !== null;
  const targetKey = focus?.targetIds.join(' ') ?? '';
  const badge = focus ? String(focus.stepNumber) : '';

  useEffect(() => {
    if (!active) return undefined;
    const root = document.documentElement;
    root.setAttribute('data-lesson-focus-mode', 'active');

    const apply = () => {
      const element = focus ? findLessonTargetElement(focus.targetIds) : null;
      for (const marked of document.querySelectorAll(`[${TARGET_ATTR}]`)) {
        if (marked !== element) unmark(marked);
      }
      element?.setAttribute(TARGET_ATTR, 'true');
      element?.setAttribute(BADGE_ATTR, badge);
      // 対象が画面にないときは、全体を暗くしない。
      root.setAttribute('data-lesson-focus-dim', dimming && element ? 'on' : 'off');
    };
    apply();
    // ビューの切り替えや遅延読み込みで、対象は後から現れる。
    const observer = new MutationObserver(apply);
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['hidden', 'data-lesson-target'],
    });

    return () => {
      observer.disconnect();
      document.querySelectorAll(`[${TARGET_ATTR}]`).forEach(unmark);
      root.removeAttribute('data-lesson-focus-mode');
      root.removeAttribute('data-lesson-focus-dim');
    };
    // focus は targetKey と badge で表せる。
  }, [active, targetKey, badge, dimming]);

  return null;
}
