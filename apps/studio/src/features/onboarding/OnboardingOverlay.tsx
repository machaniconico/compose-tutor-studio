// First-launch welcome overlay. Auto-shows once when there are no saved projects
// and the 'cts.onboarded' flag is unset, and can be re-opened any time from the
// transport bar's "はじめてガイド" button. Its open/close state is lifted to App
// so the persistent entry point survives the first dismissal. Escape/backdrop
// dismiss it; it registers as a modal dialog so global shortcuts are suppressed.

import { useEffect, useId } from 'react';
import { stopProgressionPreview } from '../../audio/progressionPreview';
import { useStore } from '../../state/store';
import { getUiPreferences, setUiPreferences } from '../../state/uiPreferences';
import { areRendererStorageWritesFenced } from '../../platform/rendererStorageFence';
import { useModalDialog } from '../common/useModalDialog';
import { ResumeSection, StarterTemplateList } from './StarterHubSections';
import type { StarterTemplateId } from './starterTemplates';
import '../tutorial/learningPolish.css';
import './starterHub.css';

const ONBOARDED_KEY = 'cts.onboarded';

function getStorage(): Storage | null {
  try {
    if (typeof localStorage !== 'undefined') return localStorage;
  } catch {
    // sandboxed contexts can throw
  }
  return null;
}

/** Persist the "seen onboarding" flag so it does not auto-show again. */
function markOnboarded(): void {
  if (areRendererStorageWritesFenced()) return;
  const storage = getStorage();
  try {
    storage?.setItem(ONBOARDED_KEY, '1');
  } catch {
    // best-effort
  }
}

/** Decide whether this is a first launch worth auto-showing onboarding. */
export function shouldShowOnboarding(): boolean {
  const storage = getStorage();
  if (!storage) return false;
  if (storage.getItem(ONBOARDED_KEY)) return false;
  return useStore.getState().listSavedProjects().length === 0;
}

const STEPS = [
  { n: '①', text: '約1分：最初のコードを置いて、曲の土台を作ります。' },
  { n: '②', text: '約1分：4つのコードを並べ、8小節の進行へ広げます。' },
  { n: '③', text: '約1分：できた進行を再生し、響きを確かめます。' },
];

type OnboardingOverlayProps = {
  /** Whether the overlay is currently shown. Controlled by App. */
  open: boolean;
  /** Close the overlay. */
  onClose: () => void;
  /** Create the first-song project and reveal its composition lesson. */
  onLessonStarted: () => Promise<boolean>;
  /** Prevent duplicate project creation while the primary handoff is running. */
  lessonStartPending: boolean;
  /** Beginner-facing explanation when the project could not be prepared. */
  lessonStartError: string | null;
  /** Open a saved song. The parent owns the unsaved-work guard and closes on success. */
  onResumeLatestProject?: (projectId: string) => Promise<boolean>;
  /** Create a song from a template. Same ownership as resume. */
  onCreateFromTemplate?: (templateId: StarterTemplateId) => Promise<boolean>;
  /** Which resume/template handoff is running. */
  busyAction?: OnboardingBusyAction;
  actionError?: string | null;
};

export type OnboardingBusyAction = 'resume' | `template:${StarterTemplateId}` | null;

/** Welcome overlay shown on first launch and re-openable from the guide button. */
export function OnboardingOverlay({
  open,
  onClose,
  onLessonStarted,
  lessonStartPending,
  lessonStartError,
  onResumeLatestProject,
  onCreateFromTemplate,
  busyAction = null,
  actionError = null,
}: OnboardingOverlayProps) {
  const titleId = useId();
  const descriptionId = useId();

  const busy = lessonStartPending || busyAction !== null;
  const errorMessage = lessonStartError ?? actionError;

  // "あとで" / backdrop: remember we've onboarded, then dismiss.
  const skip = () => {
    stopProgressionPreview();
    if (busy) return;
    markOnboarded();
    onClose();
  };
  const dialogRef = useModalDialog({
    open,
    onEscape: skip,
    escapeDisabled: busy,
    // App chooses between the guide trigger and tutorial destination.
    restoreFocus: false,
  });

  // 試聴は、閉じる・アンマウント・ウィンドウを離れる・曲の再生開始で必ず止める。
  useEffect(() => {
    if (!open) {
      stopProgressionPreview();
      return undefined;
    }
    const stop = () => stopProgressionPreview();
    window.addEventListener('blur', stop);
    const unsubscribe = useStore.subscribe((state) => {
      if (state.transport.phase !== 'stopped') stop();
    });
    return () => {
      window.removeEventListener('blur', stop);
      unsubscribe();
      stop();
    };
  }, [open]);

  if (!open) return null;

  // The parent owns the atomic project switch and closes this dialog only after
  // the new project is durable and the lesson has started.
  const begin = async () => {
    stopProgressionPreview();
    if (busy) return;
    if (await onLessonStarted()) markOnboarded();
  };
  const resume = async (projectId: string) => {
    stopProgressionPreview();
    if (busy) return;
    if (await onResumeLatestProject?.(projectId)) markOnboarded();
  };
  const createFromTemplate = async (templateId: StarterTemplateId) => {
    stopProgressionPreview();
    if (busy) return;
    if (await onCreateFromTemplate?.(templateId)) markOnboarded();
  };

  return (
    <div
      className="onboarding-backdrop"
      data-modal-layer
      role="presentation"
      onClick={skip}
    >
      <div
        ref={dialogRef}
        className="onboarding"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        aria-busy={busy}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="onboarding__title" id={titleId}>
          Compose Tutor Studio へようこそ
        </h2>
        <p className="onboarding__lead" id={descriptionId}>
          作曲をしながら音楽の仕組みを学べるアプリです。まずは3ステップから。
        </p>
        <ResumeSection
          busy={busy}
          pending={busyAction === 'resume'}
          onContinueCurrent={skip}
          onResume={onResumeLatestProject ? (id) => void resume(id) : undefined}
        />
        <h3 className="onboarding__section-title">3分チュートリアル（最初の1曲）</h3>
        <ol className="onboarding__steps">
          {STEPS.map((s) => (
            <li key={s.n} className="onboarding__step">
              <span className="onboarding__step-n">{s.n}</span>
              <span>{s.text}</span>
            </li>
          ))}
        </ol>
        {errorMessage ? (
          <p className="onboarding__error" role="alert">
            {errorMessage}
          </p>
        ) : null}
        <div className="onboarding__actions">
          <button
            type="button"
            className="onboarding__start"
            data-modal-initial-focus
            onClick={() => void begin()}
            aria-disabled={busy}
            aria-busy={lessonStartPending}
          >
            {lessonStartPending ? '最初の1曲を準備中…' : '最初の1曲を作る'}
          </button>
        </div>
        {onCreateFromTemplate ? (
          <StarterTemplateList
            busy={busy}
            pendingId={
              busyAction?.startsWith('template:')
                ? (busyAction.slice('template:'.length) as StarterTemplateId)
                : null
            }
            onSelect={(id) => void createFromTemplate(id)}
          />
        ) : null}
        <label className="onboarding__density-opt">
          <input
            type="checkbox"
            defaultChecked={getUiPreferences().densityMode === 'simple'}
            onChange={(event) =>
              setUiPreferences({
                densityMode: event.target.checked ? 'simple' : 'standard',
              })
            }
          />
          <span>かんたん表示で始める（高度な項目を隠す・あとで変更できます）</span>
        </label>
        <div className="onboarding__footer">
          <button type="button" className="onboarding__skip" onClick={skip} disabled={busy}>
            あとで
          </button>
        </div>
      </div>
    </div>
  );
}
