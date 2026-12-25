import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { TransportBar } from './features/transport/TransportBar';
import { TrackList } from './features/tracklist/TrackList';
import { ChordLane } from './features/chordTrack/ChordLane';
import { EditorArea } from './features/editor/EditorArea';
import {
  InspectorPanel,
  type RightTab,
} from './features/inspector/InspectorPanel';
import { MixerStrip } from './features/mixer/MixerStrip';
import { ToastStack } from './features/tutorial/ToastStack';
import { StatusHintBar } from './features/common/StatusHintBar';
import { ActiveToolGuidePopup } from './features/common/ActiveToolGuidePopup';
import {
  OnboardingOverlay,
  shouldShowOnboarding,
  type OnboardingBusyAction,
} from './features/onboarding/OnboardingOverlay';
import type { StarterTemplateId } from './features/onboarding/starterTemplates';
import { LessonFocusSync } from './features/tutorial/LessonFocusSync';
import { areRendererStorageWritesFenced } from './platform/rendererStorageFence';
import {
  LEFT_PANEL_BOUNDS,
  PANEL_RESIZE_STEP,
  RIGHT_PANEL_BOUNDS,
  usePanelLayout,
  type WorkspacePresetId,
} from './features/common/usePanelLayout';
import { WorkspacePresetBar } from './features/common/WorkspacePresetBar';
import { LeftRailSummary } from './features/tracklist/LeftRailSummary';
import './features/common/panelLayout.css';
import { findLearningTrack } from '@cts/project-model';
import { useStore } from './state/store';
import { installPreviewLifecycle } from './audio/livePreview';
import { pushToast } from './state/tutorialBridgeStore';
import {
  applyProgressionTemplate,
  firstMidiClipOfTrack,
  generateBassIntoClip,
} from './state/editorActions';
import { getUiPreferences, setUiPreferences } from './state/uiPreferences';
import type { QuickCommandId } from './features/common/commandSearch';
import { getCommandDisabledReason } from './features/common/commandAvailability';
import { focusQuickTarget, focusAdjacentArea } from './features/common/quickTarget';
import type { QuickSearchDialogProps } from './features/common/QuickSearchDialog';
import { isAnyDialogOpen } from './features/common/dialogState';
import { isImeComposing, isModalDialogOpen, matchShortcut, type ShortcutAction } from './features/common/keymap';
import {
  DeferredFeature,
  type DeferredFeatureLoader,
} from './features/common/DeferredFeature';
import { isPcKeyboardPlaying } from './features/input/pcKeyboardMode';
import { studioRuntime } from './platform/runtime';
import { registerWebTabPresence } from './platform/webTabPresence';
import { registerPersistenceLifecycle } from './state/persistenceLifecycle';
import {
  registerRecordingLatencyCalibrationInvalidation,
} from './state/recordingLatencyCalibrationLifecycle';

/** Native/custom controls own Space while focused; the transport shortcut does not. */
function isInteractiveTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.closest(
      [
        'button',
        'input',
        'textarea',
        'select',
        'a[href]',
        'summary',
        '[role="button"]',
        '[role="checkbox"]',
        '[role="menuitem"]',
        '[role="slider"]',
        '[role="tab"]',
        '[tabindex]:not([tabindex="-1"])',
      ].join(','),
    ) !== null
  );
}

type FocusTarget = { focus: () => void };

const PRESET_BY_ACTION: Partial<Record<ShortcutAction, WorkspacePresetId>> = {
  applyPresetFocus: 'focus',
  applyPresetLearn: 'learn',
  applyPresetMix: 'mix',
};

const FIRST_SONG_TITLE = '最初の1曲';
const FIRST_COMPOSITION_LESSON_ID = 'compose-1';
const FIRST_SONG_START_ERROR =
  'いまの曲を安全に保存できなかったため、レッスンを始められませんでした。保存のお知らせを確認して、もう一度お試しください。';

function isCurrentProjectDurable(current: ReturnType<typeof useStore.getState>): boolean {
  const { saveState } = current;
  return (
    saveState.phase === 'saved' &&
    saveState.projectId === current.project.id &&
    saveState.persistedRevision >= saveState.revision
  );
}

export type FirstSongStartResult =
  | { ok: true; retryProjectId: null }
  | { ok: false; retryProjectId: string | null };

/** Activate and save a blank project before starting the first composition lesson. */
export async function startFirstSongLesson(
  retryProjectId: string | null = null,
): Promise<FirstSongStartResult> {
  const { startLesson } = await import('./state/tutorialBridge');
  let current = useStore.getState();
  let activeAttemptProjectId: string;

  // Only the project activated by this still-open onboarding attempt may be
  // retried. A title or content-shape check could silently reuse an older song.
  if (retryProjectId !== null && current.project.id === retryProjectId) {
    activeAttemptProjectId = retryProjectId;
    if (!isCurrentProjectDurable(current)) {
      if (!(await current.saveToLocalStorage())) {
        return {
          ok: false,
          retryProjectId:
            useStore.getState().project.id === retryProjectId ? retryProjectId : null,
        };
      }
      current = useStore.getState();
    }
  } else {
    const previousProjectId = current.project.id;
    const created = await current.createNewProject(FIRST_SONG_TITLE);
    current = useStore.getState();
    const activatedProjectId =
      current.project.id === previousProjectId ? null : current.project.id;
    if (!created || activatedProjectId === null) {
      return { ok: false, retryProjectId: activatedProjectId };
    }
    activeAttemptProjectId = activatedProjectId;
  }
  if (
    current.project.id !== activeAttemptProjectId ||
    !isCurrentProjectDurable(current)
  ) {
    return {
      ok: false,
      retryProjectId:
        current.project.id === activeAttemptProjectId ? activeAttemptProjectId : null,
    };
  }
  // The CTA always uses a pristine blank canvas, so resuming a later step from
  // a previous song would make the instructions disagree with this project.
  startLesson(FIRST_COMPOSITION_LESSON_ID, { restart: true });
  return { ok: true, retryProjectId: null };
}

const STARTER_ACTION_ERROR =
  'いまの曲を安全に保存できなかったか、選んだ曲を準備できませんでした。保存のお知らせを確認して、もう一度お試しください。';

/** 保存済みの曲を開く。未保存分の退避に失敗したら切り替えない。 */
export async function resumeSavedProject(projectId: string): Promise<boolean> {
  if (areRendererStorageWritesFenced()) return false;
  const current = useStore.getState();
  if (current.project.id === projectId) return true;
  if (!(await current.loadProjectById(projectId))) return false;
  const next = useStore.getState();
  return next.project.id === projectId && isCurrentProjectDurable(next);
}

/**
 * テンプレートから新しい曲を作り、保存まで確認する。
 * 保存だけ失敗した場合は、次の試行で同じ曲を保存し直す(曲を増やさない)。
 */
export async function startTemplateProject(
  templateId: StarterTemplateId,
  retryProjectId: string | null = null,
): Promise<FirstSongStartResult> {
  if (areRendererStorageWritesFenced()) return { ok: false, retryProjectId };
  const current = useStore.getState();

  if (retryProjectId !== null && current.project.id === retryProjectId) {
    if (!isCurrentProjectDurable(current) && !(await current.saveToLocalStorage())) {
      return { ok: false, retryProjectId };
    }
  } else {
    const { buildStarterProject, getStarterTemplate } = await import(
      './features/onboarding/starterTemplates'
    );
    const project = buildStarterProject(getStarterTemplate(templateId));
    const created = await current.replaceProject(project);
    const activated = useStore.getState().project.id === project.id;
    if (!created || !activated) {
      return { ok: false, retryProjectId: activated ? project.id : null };
    }
  }

  const latest = useStore.getState();
  if (!isCurrentProjectDurable(latest)) {
    return { ok: false, retryProjectId: latest.project.id };
  }
  return { ok: true, retryProjectId: null };
}

/** Focus the tutorial destination only for a completed primary onboarding handoff. */
export function focusTutorialTabAfterOnboarding(
  guideOpen: boolean,
  rightTab: RightTab,
  focusRequested: boolean,
  target: FocusTarget | null,
): boolean {
  if (guideOpen || rightTab !== 'tutorial' || !focusRequested || !target) return false;
  target.focus();
  return true;
}

const loadShortcutHelpDialog: DeferredFeatureLoader<{ onClose: () => void }> = () =>
  import('./features/common/ShortcutHelpDialog').then((module) => ({
    default: module.ShortcutHelpDialog,
  }));

const loadQuickSearchDialog: DeferredFeatureLoader<QuickSearchDialogProps> = () =>
  import('./features/common/QuickSearchDialog').then((module) => ({
    default: module.QuickSearchDialog,
  }));

/** 機能検索で、いま実行できないコマンドの理由を返す。 */
function quickCommandDisabledReason(id: QuickCommandId): string | null {
  const s = useStore.getState();
  const bassTrack = findLearningTrack(s.project, 'Bass');
  return getCommandDisabledReason(id, {
    canUndo: s.canUndo(),
    canRedo: s.canRedo(),
    hasChords: s.project.chordTrack.length > 0,
    hasBassTarget: Boolean(bassTrack && firstMidiClipOfTrack(s.project, 'Bass')),
    hasInstrumentTrack: s.project.tracks.some((track) => track.type === 'instrument'),
    hasMidiClip: controllerLaneTarget() !== null,
    projectOperationBusy: s.projectOperationBusy,
    isRecording: s.audioRecordingOperationId !== null || s.midiRecordingActive,
    isAudioRecording: s.audioRecordingOperationId !== null,
  });
}

/** 表現レーンを出すクリップ: 選択中の MIDI クリップ、なければ楽器トラックの最初の MIDI クリップ。 */
function controllerLaneTarget(): { trackId: string; clipId: string } | null {
  const { project, editor } = useStore.getState();
  for (const track of project.tracks) {
    const selected = track.clips.find((clip) => clip.id === editor.selectedClipId);
    if (selected?.type === 'midi') return { trackId: track.id, clipId: selected.id };
  }
  for (const track of project.tracks) {
    if (track.type !== 'instrument') continue;
    const clip = track.clips.find((candidate) => candidate.type === 'midi');
    if (clip) return { trackId: track.id, clipId: clip.id };
  }
  return null;
}

/** 五線譜を開く。楽器以外を選んでいるときは最初の楽器トラックへ移る。 */
function openScoreView(): void {
  const s = useStore.getState();
  const current = s.project.tracks.find((track) => track.id === s.editor.selectedTrackId);
  const instrument = s.project.tracks.find((track) => track.type === 'instrument');
  if (current?.type !== 'instrument' && instrument) {
    s.selectTrack(instrument.id);
    s.selectClip(instrument.clips[0]?.id ?? null);
  }
  s.setActiveView('pianoRoll');
  s.setPianoRollMode('score');
}

function openControllerLane(): void {
  const s = useStore.getState();
  const target = controllerLaneTarget();
  if (target) {
    s.selectTrack(target.trackId);
    s.selectClip(target.clipId);
  }
  s.setActiveView('pianoRoll');
  s.setPianoRollMode('roll');
  focusQuickTarget('controller-lane');
}

/** Root layout: CSS-grid studio shell wiring the feature panels together. */
export function App() {
  // Onboarding visibility is lifted here so the transport bar's guide button can
  // re-open it after the first dismissal.
  const [guideOpen, setGuideOpen] = useState(() => shouldShowOnboarding());
  const [shortcutHelpOpen, setShortcutHelpOpen] = useState(false);
  const [quickSearchOpen, setQuickSearchOpen] = useState(false);
  const [rightTab, setRightTab] = useState<RightTab>('inspector');
  const [lessonStartState, setLessonStartState] = useState<'idle' | 'pending' | 'error'>('idle');
  const {
    layout: panelLayout,
    activePreset,
    applyPreset,
    toggleLeft,
    toggleRight,
    expandRight,
    setLeftWidth,
    setRightWidth,
    stepLeftWidth,
    stepRightWidth,
    setMixerHeight,
    stepMixerHeight,
    resetMixerHeight,
  } = usePanelLayout();
  const applyWorkspacePreset = useCallback(
    (id: WorkspacePresetId) => {
      applyPreset(id);
      // 低い画面ではミキサーがたたまれて始まるので、「ミックス」では開く。
      if (id === 'mix') useStore.getState().requestExpandMixer();
    },
    [applyPreset],
  );
  const tutorialTabRef = useRef<HTMLButtonElement>(null);
  const guideButtonRef = useRef<HTMLButtonElement>(null);
  const shouldFocusTutorialRef = useRef(false);
  const shouldFocusGuideRef = useRef(false);
  const lessonStartInFlightRef = useRef(false);
  const firstSongRetryProjectIdRef = useRef<string | null>(null);
  const templateRetryRef = useRef<{ templateId: StarterTemplateId; projectId: string } | null>(null);
  const [starterAction, setStarterAction] = useState<OnboardingBusyAction>(null);
  const [starterFailed, setStarterFailed] = useState(false);
  const persistenceNotice = useStore((state) => state.persistenceNotice);
  const clearPersistenceNotice = useStore((state) => state.clearPersistenceNotice);

  const openGuide = useCallback(() => {
    shouldFocusGuideRef.current = false;
    firstSongRetryProjectIdRef.current = null;
    templateRetryRef.current = null;
    setStarterFailed(false);
    setLessonStartState('idle');
    setGuideOpen(true);
  }, []);
  const closeGuide = useCallback(() => {
    shouldFocusGuideRef.current = true;
    firstSongRetryProjectIdRef.current = null;
    templateRetryRef.current = null;
    setStarterFailed(false);
    setLessonStartState('idle');
    setGuideOpen(false);
  }, []);
  const handleLessonStarted = useCallback(async (): Promise<boolean> => {
    if (lessonStartInFlightRef.current) return false;
    lessonStartInFlightRef.current = true;
    setStarterFailed(false);
    setLessonStartState('pending');
    try {
      const result = await startFirstSongLesson(firstSongRetryProjectIdRef.current);
      if (!result.ok) {
        firstSongRetryProjectIdRef.current = result.retryProjectId;
        setLessonStartState('error');
        return false;
      }

      firstSongRetryProjectIdRef.current = null;
      shouldFocusGuideRef.current = false;
      shouldFocusTutorialRef.current = true;
      expandRight();
      setRightTab('tutorial');
      setGuideOpen(false);
      return true;
    } catch {
      setLessonStartState('error');
      return false;
    } finally {
      lessonStartInFlightRef.current = false;
    }
  }, [expandRight]);

  // 「前回の続き」とテンプレートは、レッスン開始と同じ排他フラグで二重実行を防ぐ。
  const runStarterAction = useCallback(
    async (action: OnboardingBusyAction, run: () => Promise<boolean>): Promise<boolean> => {
      if (lessonStartInFlightRef.current) return false;
      lessonStartInFlightRef.current = true;
      setStarterAction(action);
      setStarterFailed(false);
      setLessonStartState('idle');
      let ok = false;
      try {
        ok = await run();
      } catch {
        ok = false;
      }
      lessonStartInFlightRef.current = false;
      setStarterAction(null);
      if (ok) closeGuide();
      else setStarterFailed(true);
      return ok;
    },
    [closeGuide],
  );
  const handleResumeProject = useCallback(
    (projectId: string) => runStarterAction('resume', () => resumeSavedProject(projectId)),
    [runStarterAction],
  );
  const handleCreateFromTemplate = useCallback(
    (templateId: StarterTemplateId) =>
      runStarterAction(`template:${templateId}`, async () => {
        const retry = templateRetryRef.current;
        const result = await startTemplateProject(
          templateId,
          retry?.templateId === templateId ? retry.projectId : null,
        );
        templateRetryRef.current =
          result.retryProjectId === null
            ? null
            : { templateId, projectId: result.retryProjectId };
        return result.ok;
      }),
    [runStarterAction],
  );

  // The onboarding dialog is removed in the same render that reveals the lesson.
  // Move focus only after that commit so keyboard and screen-reader users land on
  // the newly selected, meaningful destination instead of the removed CTA.
  useEffect(() => {
    const focused = focusTutorialTabAfterOnboarding(
      guideOpen,
      rightTab,
      shouldFocusTutorialRef.current,
      tutorialTabRef.current,
    );
    if (focused) shouldFocusTutorialRef.current = false;
    if (!guideOpen && shouldFocusGuideRef.current && guideButtonRef.current) {
      guideButtonRef.current.focus();
      shouldFocusGuideRef.current = false;
    }
  }, [guideOpen, rightTab]);

  // Global keyboard shortcuts from the central keymap (Space, Cmd/Ctrl+S,
  // Undo/Redo). Skipped during IME composition, while typing in a field, and
  // while a modal dialog (incl. onboarding) is open.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const action = matchShortcut(e, 'global');
      if (action === 'focusNextArea' || action === 'focusPreviousArea') {
        // F6 also moves focus to the browser chrome unless its default is canceled.
        e.preventDefault();
        if (isAnyDialogOpen() || isModalDialogOpen()) return;
        focusAdjacentArea(action === 'focusNextArea' ? 1 : -1);
        return;
      }

      if (isAnyDialogOpen()) return;
      if (
        e.key === '?' &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !isImeComposing(e) &&
        !isInteractiveTarget(e.target) &&
        !isPcKeyboardPlaying()
      ) {
        e.preventDefault();
        setShortcutHelpOpen(true);
        return;
      }
      if (action === null) return;
      const s = useStore.getState();

      const preset = PRESET_BY_ACTION[action];
      if (preset) {
        if (isModalDialogOpen() || isPcKeyboardPlaying()) return;
        e.preventDefault();
        applyWorkspacePreset(preset);
        return;
      }

      if (action === 'togglePlayback') {
        if (isInteractiveTarget(e.target)) return;
        e.preventDefault();
        if (s.transport.phase !== 'stopped') s.stop();
        else s.play();
        return;
      }

      e.preventDefault();
      if (action === 'save') void s.saveToLocalStorage();
      else if (action === 'undo') s.undo();
      else if (action === 'redo') s.redo();
      else if (action === 'toggleLeftPanel') toggleLeft();
      else if (action === 'toggleRightPanel') toggleRight();
      else if (action === 'toggleLoop') s.toggleLoop();
      else if (action === 'toggleMetronome') s.toggleMetronome();
      else if (action === 'returnToStart') s.stop(true);
      else if (action === 'openQuickSearch') setQuickSearchOpen(true);
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [applyWorkspacePreset, toggleLeft, toggleRight]);

  // A drag whose pointerup never arrives (window switch or hidden tab
  // mid-gesture) must not stay open: commit it as one Undo step and end it.
  useEffect(() => {
    const onBlur = () => useStore.getState().finalizeProjectTransaction();
    const onVisibility = () => {
      onBlur();
    };
    window.addEventListener('blur', onBlur);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  // Auditioned notes must never outlive transport start, project switch, blur or unmount.
  useEffect(() => installPreviewLifecycle(), []);

  // A measured profile is bound to the physical device route, not a Project or
  // dialog. Keep invalidation alive even while the recording dialog is closed.
  useEffect(() => registerRecordingLatencyCalibrationInvalidation(), []);

  // Flush the latest immutable edit snapshot before the browser backgrounds or
  // discards the page. The store makes duplicate lifecycle events idempotent.
  useEffect(
    () => {
      if (studioRuntime.kind === 'web') registerWebTabPresence();
      return registerPersistenceLifecycle({
        flushAsync: () => useStore.getState().flushPendingSave(),
        flushSynchronously: () => useStore.getState().flushPendingSaveSynchronously(),
        hasUnsavedChanges: () => {
          const state = useStore.getState();
          return (
            state.audioRecordingOperationId !== null
            || state.midiRecordingActive
            || state.saveState.phase === 'pending'
            || state.saveState.phase === 'error'
          );
        },
      });
    },
    [],
  );

  const beginLeftResize = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const startX = event.clientX;
      const startWidth = panelLayout.leftWidth;
      const target = event.currentTarget;
      target.setPointerCapture?.(event.pointerId);
      const onMove = (moveEvent: PointerEvent) => {
        setLeftWidth(startWidth + (moveEvent.clientX - startX));
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    },
    [panelLayout.leftWidth, setLeftWidth],
  );

  const beginRightResize = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const startX = event.clientX;
      const startWidth = panelLayout.rightWidth;
      const target = event.currentTarget;
      target.setPointerCapture?.(event.pointerId);
      const onMove = (moveEvent: PointerEvent) => {
        setRightWidth(startWidth - (moveEvent.clientX - startX));
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    },
    [panelLayout.rightWidth, setRightWidth],
  );

  const onLeftResizerKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'ArrowRight') {
        event.preventDefault();
        stepLeftWidth(PANEL_RESIZE_STEP);
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        stepLeftWidth(-PANEL_RESIZE_STEP);
      }
    },
    [stepLeftWidth],
  );

  const onRightResizerKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        stepRightWidth(PANEL_RESIZE_STEP);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        stepRightWidth(-PANEL_RESIZE_STEP);
      }
    },
    [stepRightWidth],
  );

  const shellStyle = {
    '--left-panel-col': panelLayout.leftCollapsed ? '32px' : `${panelLayout.leftWidth}px`,
    '--right-panel-col': panelLayout.rightCollapsed ? '32px' : `${panelLayout.rightWidth}px`,
  } as CSSProperties;

  const shellClassName = [
    'app-shell',
    panelLayout.leftCollapsed ? 'is-left-collapsed' : '',
    panelLayout.rightCollapsed ? 'is-right-collapsed' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div className={shellClassName} style={shellStyle}>
      {persistenceNotice ? (
        <div
          className={`persistence-notice persistence-notice--${persistenceNotice.kind}`}
          role={persistenceNotice.kind === 'warning' ? 'alert' : 'status'}
          aria-live={persistenceNotice.kind === 'warning' ? 'assertive' : 'polite'}
        >
          <span>{persistenceNotice.message}</span>
          <button type="button" onClick={clearPersistenceNotice} aria-label="保存のお知らせを閉じる">
            閉じる
          </button>
        </div>
      ) : null}
      <TransportBar
        onOpenGuide={openGuide}
        guideButtonRef={guideButtonRef}
        onOpenQuickSearch={() => setQuickSearchOpen(true)}
      />
      <div className="panel-slot panel-slot--left">
        <TrackList />
        {panelLayout.leftCollapsed ? (
          <div className="panel-rail panel-rail--left">
            <button
              type="button"
              className="panel-rail__btn"
              aria-expanded={false}
              aria-label="トラック一覧を開く"
              data-lesson-opens="track-list"
              onClick={toggleLeft}
            >
              ▸ トラック
            </button>
            <LeftRailSummary />
          </div>
        ) : (
          <div className="panel-edge-controls panel-edge-controls--left">
            <div
              className="panel-resizer"
              role="separator"
              aria-orientation="vertical"
              aria-label="トラック一覧の幅を調整"
              aria-valuemin={LEFT_PANEL_BOUNDS.min}
              aria-valuemax={LEFT_PANEL_BOUNDS.max}
              aria-valuenow={panelLayout.leftWidth}
              tabIndex={0}
              onPointerDown={beginLeftResize}
              onKeyDown={onLeftResizerKeyDown}
            />
            <button
              type="button"
              className="panel-collapse-btn"
              aria-expanded={true}
              aria-label="トラック一覧をたたむ"
              title="トラック一覧をたたむ"
              onClick={toggleLeft}
            >
              ◂
            </button>
          </div>
        )}
      </div>
      <main className="center-pane">
        <ChordLane />
        <EditorArea />
      </main>
      <div className="panel-slot panel-slot--right">
        <InspectorPanel
          activeTab={rightTab}
          onTabChange={setRightTab}
          tutorialTabRef={tutorialTabRef}
        />
        {!guideOpen && (
          <ActiveToolGuidePopup onOpenAssistant={() => {
            expandRight();
            setRightTab('assistant');
          }} />
        )}
        {panelLayout.rightCollapsed ? (
          <div className="panel-rail panel-rail--right">
            <button
              type="button"
              className="panel-rail__btn"
              aria-expanded={false}
              aria-label="右パネルを開く"
              data-lesson-opens="right-tab-assistant"
              onClick={toggleRight}
            >
              ◂ 右パネル
            </button>
          </div>
        ) : (
          <div className="panel-edge-controls panel-edge-controls--right">
            <div
              className="panel-resizer"
              role="separator"
              aria-orientation="vertical"
              aria-label="右パネルの幅を調整"
              aria-valuemin={RIGHT_PANEL_BOUNDS.min}
              aria-valuemax={RIGHT_PANEL_BOUNDS.max}
              aria-valuenow={panelLayout.rightWidth}
              tabIndex={0}
              onPointerDown={beginRightResize}
              onKeyDown={onRightResizerKeyDown}
            />
            <button
              type="button"
              className="panel-collapse-btn"
              aria-expanded={true}
              aria-label="右パネルをたたむ"
              title="右パネルをたたむ"
              onClick={toggleRight}
            >
              ▸
            </button>
          </div>
        )}
      </div>
      <MixerStrip
        mixerHeight={panelLayout.mixerHeight}
        onResizeMixerHeight={setMixerHeight}
        onStepMixerHeight={stepMixerHeight}
        onResetMixerHeight={resetMixerHeight}
      />
      <StatusHintBar
        workspaceControl={<WorkspacePresetBar activePreset={activePreset} onApply={applyWorkspacePreset} />}
      />
      <ToastStack />
      <OnboardingOverlay
        open={guideOpen}
        onClose={closeGuide}
        onLessonStarted={handleLessonStarted}
        lessonStartPending={lessonStartState === 'pending'}
        lessonStartError={lessonStartState === 'error' ? FIRST_SONG_START_ERROR : null}
        onResumeLatestProject={handleResumeProject}
        onCreateFromTemplate={handleCreateFromTemplate}
        busyAction={starterAction}
        actionError={starterFailed ? STARTER_ACTION_ERROR : null}
      />
      <LessonFocusSync />
      {shortcutHelpOpen ? (
        <DeferredFeature
          load={loadShortcutHelpDialog}
          componentProps={{ onClose: () => setShortcutHelpOpen(false) }}
          loadingLabel="ショートカット一覧を読み込んでいます…"
          errorLabel="ショートカット一覧を読み込めませんでした。"
        />
      ) : null}
      {quickSearchOpen ? (
        <DeferredFeature
          load={loadQuickSearchDialog}
          componentProps={{
            onClose: () => setQuickSearchOpen(false),
            getDisabledReason: quickCommandDisabledReason,
            onExecuteCommand: (id: QuickCommandId) => {
              // 検索画面を開いた後に録音が始まる場合があるので、実行直前にも確認する。
              const disabledReason = quickCommandDisabledReason(id);
              if (disabledReason !== null) {
                pushToast(`${disabledReason}。`, 'error');
                return;
              }
              const s = useStore.getState();
              if (id === 'view:pianoRoll') {
                s.setActiveView('pianoRoll');
                s.setPianoRollMode('roll');
              } else if (id === 'view:score') openScoreView();
              else if (id === 'view:controllerLane') openControllerLane();
              else if (id === 'panel:spectrum') {
                s.setSpectrumOpen(true);
                s.requestExpandMixer();
                focusQuickTarget('spectrum-meter');
              } else if (id === 'panel:llmCoach' || id === 'action:humToMelody') {
                expandRight();
                setRightTab('assistant');
                focusQuickTarget(id === 'panel:llmCoach' ? 'llm-coach' : 'hum-to-melody');
              }
              else if (id === 'view:drums') s.setActiveView('drums');
              else if (id === 'view:arranger') s.setActiveView('arranger');
              else if (id === 'view:automation') s.setActiveView('automation');
              else if (id === 'view:tempoMap') s.setActiveView('tempoMap');
              else if (id === 'view:comping') s.setActiveView('comping');
              else if (id === 'panel:inspector') { expandRight(); setRightTab('inspector'); }
              else if (id === 'panel:assistant') { expandRight(); setRightTab('assistant'); }
              else if (id === 'panel:tutorial') { expandRight(); setRightTab('tutorial'); }
              else if (id === 'action:togglePlayback') {
                if (s.transport.phase !== 'stopped') s.stop();
                else s.play();
              } else if (id === 'action:returnToStart') s.stop(true);
              else if (id === 'action:toggleLoop') s.toggleLoop();
              else if (id === 'action:toggleMetronome') s.toggleMetronome();
              else if (id === 'action:undo') s.undo();
              else if (id === 'action:redo') s.redo();
              else if (id === 'action:save') void s.saveToLocalStorage();
              else if (id === 'action:applyProgression') {
                if (applyProgressionTemplate('I-V-vi-IV')) {
                  pushToast('定番のコード進行を置きました（元に戻すで取り消せます）。', 'success');
                } else {
                  pushToast('コード進行を置けませんでした。録音などの操作を終えてから、もう一度お試しください。', 'error');
                }
              } else if (id === 'action:generateBass') {
                const bassTrack = findLearningTrack(s.project, 'Bass');
                const bassClip = bassTrack ? firstMidiClipOfTrack(s.project, 'Bass') : null;
                if (!bassTrack || !bassClip || s.project.chordTrack.length === 0) {
                  pushToast('先にコードトラックへコードを置いてください。', 'error');
                } else if (generateBassIntoClip(bassClip.id, 'rootOnly')) {
                  pushToast('ベースを自動生成しました（元に戻すで取り消せます）。', 'success');
                } else {
                  pushToast('ベースを生成できませんでした。録音などの操作を終えてから、もう一度お試しください。', 'error');
                }
              } else if (id === 'settings:toggleDensity') {
                const next = getUiPreferences().densityMode === 'simple' ? 'standard' : 'simple';
                setUiPreferences({ densityMode: next });
                pushToast(
                  next === 'simple' ? 'かんたん表示へ切り替えました。' : '標準表示へ切り替えました。',
                  'info',
                );
              } else if (id === 'settings:toggleLeftPanel') toggleLeft();
              else if (id === 'settings:toggleRightPanel') toggleRight();
              else if (id === 'help:shortcuts') setShortcutHelpOpen(true);
              else if (id === 'help:guide') openGuide();
            },
          }}
          loadingLabel="検索パレットを読み込んでいます…"
          errorLabel="検索パレットを読み込めませんでした。"
        />
      ) : null}
    </div>
  );
}
