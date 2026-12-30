import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { useStore } from '../../state/store';
import type { EditorView } from '../../state/store';
import { PianoRoll } from '../pianoRoll/PianoRoll';
import { TimelineRuler } from '../transport/TimelineRuler';
import { DeferredFeature, type DeferredFeatureLoader } from '../common/DeferredFeature';
import { editorTabId, handleTabKeyDown } from '../common/tabs';
import { isPcKeyboardPlaying } from '../input/pcKeyboardMode';
import { useUiPreferences } from '../../state/uiPreferences';
import { requiredEditorTabTarget } from '../tutorial/lessonFocusTarget';
import { useTutorialBridge } from '../tutorial/useTutorialBridge';
import { ScorePane } from './ScorePane';
import './editorTabGroups.css';

type EmptyProps = Record<string, never>;

// ピアノロール以外のエディタは、タブを開いた時に読み込む(起動時の JS を軽くするため)。
const loadLiveLoops: DeferredFeatureLoader<EmptyProps> = () =>
  import('../liveLoops/LiveLoopGridEditor').then(module => ({ default: module.LiveLoopGridEditor }));
const loadDrumGrid: DeferredFeatureLoader<EmptyProps> = () =>
  import('../drums/DrumGrid').then((module) => ({ default: module.DrumGrid }));
const loadArranger: DeferredFeatureLoader<EmptyProps> = () =>
  import('../arranger/Arranger').then((module) => ({ default: module.Arranger }));
const loadAutomationLaneEditor: DeferredFeatureLoader<EmptyProps> = () =>
  import('./timelineEditors').then((module) => ({
    default: module.AutomationLaneEditor,
  }));
const loadTempoMapEditor: DeferredFeatureLoader<EmptyProps> = () =>
  import('./timelineEditors').then((module) => ({
    default: module.TempoMapEditor,
  }));
const loadSongLengthPanel: DeferredFeatureLoader<EmptyProps> = () =>
  import('./timelineEditors').then((module) => ({
    default: module.SongLengthPanel,
  }));
const loadTakeCompEditor: DeferredFeatureLoader<EmptyProps> = () =>
  import('../comping/TakeCompEditor').then((module) => ({
    default: module.TakeCompEditor,
  }));

function deferredEditor(load: DeferredFeatureLoader<EmptyProps>, label: string) {
  return (
    <DeferredFeature
      load={load}
      componentProps={{}}
      loadingLabel={`${label}を読み込み中…`}
      errorLabel={`${label}を読み込めませんでした。アプリを再読み込みしてください。`}
    />
  );
}

function isUnmodifiedCharacterKey(event: React.KeyboardEvent, key: string): boolean {
  return (
    !event.repeat &&
    event.key.toLowerCase() === key &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    // PC鍵盤で弾くモード中は、フォーカスにかかわらず S(スケールスナップ)と C(コードトーン)を止める。
    !isPcKeyboardPlaying()
  );
}

type TabGroup = 'create' | 'arrange';
const GROUP_LABEL: Readonly<Record<TabGroup, string>> = {
  create: '音を作る',
  arrange: '曲を整える',
};

const TABS: { view: EditorView; label: string; group: TabGroup }[] = [
  { view: 'pianoRoll', label: 'ピアノロール', group: 'create' },
  { view: 'drums', label: 'ドラム', group: 'create' },
  { view: 'liveLoops', label: 'ループ演奏', group: 'create' },
  { view: 'comping', label: 'テイク編集', group: 'create' },
  { view: 'arranger', label: 'アレンジ', group: 'arrange' },
  { view: 'automation', label: 'オートメーション', group: 'arrange' },
  { view: 'tempoMap', label: 'テンポ / 拍子', group: 'arrange' },
];

// かんたん表示で見せるタブ(densityMode.css の非表示と一致させる)。
const SIMPLE_VIEWS: readonly EditorView[] = ['pianoRoll', 'drums', 'liveLoops', 'arranger'];
const lessonTargets: Partial<Record<EditorView, string>> = {
  pianoRoll: 'piano-roll',
  drums: 'drum-grid',
  arranger: 'arranger',
  tempoMap: 'song-length',
};

const editorTabPanelId = (view: EditorView): string =>
  `editor-tabpanel-${view}`;

/** Tabbed editor host switching between the editors. */
export function EditorArea() {
  const activeView = useStore((s) => s.editor.activeView);
  const setActiveView = useStore((s) => s.setActiveView);
  const scaleSnap = useStore((s) => s.editor.scaleSnap);
  const chordToneHighlight = useStore((s) => s.editor.chordToneHighlight);
  const toggleScaleSnap = useStore((s) => s.toggleScaleSnap);
  const toggleChordToneHighlight = useStore((s) => s.toggleChordToneHighlight);
  const pianoRollMode = useStore((s) => s.editor.pianoRollMode);
  const setPianoRollMode = useStore((s) => s.setPianoRollMode);
  const isSimple = useUiPreferences().densityMode === 'simple';
  // かんたん表示中も、ユーザーが明示的に開いた高度タブ自身は表示する(他の非表示タブへは行けない)。
  // レッスン中は、今のステップが案内するタブも出す(出ないと目印も移動もできない)。
  const { engineState } = useTutorialBridge();
  const lessonStep = engineState?.status === 'inProgress' ? engineState.currentStep : null;
  const lessonTab = lessonStep ? requiredEditorTabTarget(lessonStep) : null;
  const hasTakes = useStore(s => !!(s.project.midiTakeFolders?.length || s.project.audioTakeFolders?.length));
  const visibleTabs = isSimple
    ? TABS.filter(
        ({ view }) =>
          SIMPLE_VIEWS.includes(view) || (view === 'comping' && hasTakes) || view === activeView || editorTabId(view) === lessonTab,
      )
    : TABS;
  const tabOrder = visibleTabs.map(({ view }) => view);
  const activeTabRef = useRef<HTMLButtonElement>(null);
  const tabListRef = useRef<HTMLDivElement>(null);
  const [tabOverflow, setTabOverflow] = useState({ left: false, right: false });

  // 標準→かんたんへ切り替わった瞬間だけ、非表示タブを開いていたらピアノロールへ退避する。
  // (切替後に明示的に開いた高度タブを強制で戻さないよう、activeView の変化では退避しない。
  //  初回マウントは現在値で初期化するので退避しない。)
  const wasSimpleRef = useRef(isSimple);
  useEffect(() => {
    const switchedToSimple = isSimple && !wasSimpleRef.current;
    wasSimpleRef.current = isSimple;
    if (switchedToSimple && !SIMPLE_VIEWS.includes(activeView)) setActiveView('pianoRoll');
  }, [isSimple, activeView, setActiveView]);

  const updateTabOverflow = useCallback(() => {
    const el = tabListRef.current;
    if (!el) return;
    const left = el.scrollLeft > 2;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
    setTabOverflow((prev) =>
      prev.left === left && prev.right === right ? prev : { left, right },
    );
  }, []);

  useEffect(() => {
    activeTabRef.current?.scrollIntoView?.({
      block: 'nearest',
      inline: 'nearest',
    });
    updateTabOverflow();
  }, [activeView, updateTabOverflow]);

  useEffect(() => {
    updateTabOverflow();
    const el = tabListRef.current;
    if (!el) return;
    window.addEventListener('resize', updateTabOverflow);
    const observer =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(updateTabOverflow)
        : null;
    observer?.observe(el);
    return () => {
      window.removeEventListener('resize', updateTabOverflow);
      observer?.disconnect();
    };
  }, [updateTabOverflow]);

  const tabsClassName = [
    'editor-tabs',
    tabOverflow.left ? 'is-overflow-left' : '',
    tabOverflow.right ? 'is-overflow-right' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div className="editor-area">
      <div className="editor-toolbar">
        <div
          ref={tabListRef}
          className={tabsClassName}
          role="tablist"
          aria-label="エディタ切替"
          onScroll={updateTabOverflow}
        >
          {visibleTabs.map(({ view, label, group }, index) => (
            <Fragment key={view}>
              {visibleTabs[index - 1]?.group !== group ? (
                // 見た目だけの区切り。タブ名と矢印キー巡回には影響させない。
                <>
                  {index > 0 ? (
                    <span className="editor-tabs__divider" aria-hidden="true" />
                  ) : null}
                  <span className="editor-tabs__group-label" aria-hidden="true">
                    {GROUP_LABEL[group]}
                  </span>
                </>
              ) : null}
              <button
                type="button"
                role="tab"
                id={editorTabId(view)}
                data-lesson-target={`editor-tab-${view}`}
                data-lesson-opens={activeView !== view ? lessonTargets[view] : undefined}
                data-lesson-required={lessonTab === editorTabId(view) || undefined}
                ref={activeView === view ? activeTabRef : undefined}
                aria-controls={editorTabPanelId(view)}
                aria-selected={activeView === view}
                tabIndex={activeView === view ? 0 : -1}
                className={activeView === view ? 'is-active' : ''}
                onClick={() => setActiveView(view)}
                onKeyDown={(event) =>
                  handleTabKeyDown(
                    event,
                    tabOrder,
                    view,
                    setActiveView,
                    editorTabId,
                  )
                }
              >
                {label}
              </button>
            </Fragment>
          ))}
        </div>

        {activeView === 'pianoRoll' ? (
          <div className="editor-options" role="group" aria-label="ピアノロール表示設定">
            <div className="segmented-control" role="group" aria-label="ピアノロール表示モード">
              {(
                [
                  { mode: 'roll', label: 'ロール' },
                  { mode: 'score', label: '楽譜' },
                ] as const
              ).map(({ mode, label }) => (
                <button
                  key={mode}
                  type="button"
                  data-lesson-target={mode === 'roll' ? 'piano-roll-mode-roll' : undefined}
                  data-lesson-opens={mode === 'roll' && pianoRollMode !== mode ? 'piano-roll' : undefined}
                  className={pianoRollMode === mode ? 'is-active' : ''}
                  aria-pressed={pianoRollMode === mode}
                  onClick={() => setPianoRollMode(mode)}
                >
                  {label}
                </button>
              ))}
            </div>
            {pianoRollMode === 'roll' ? (
              <>
              <button
                type="button"
                className={scaleSnap ? 'is-active' : ''}
                aria-label="スケールスナップ"
                aria-pressed={scaleSnap}
                aria-keyshortcuts="S"
                aria-describedby="scale-snap-status"
                onClick={() => toggleScaleSnap()}
                onKeyDown={(event) => {
                  if (isUnmodifiedCharacterKey(event, 's')) {
                    event.preventDefault();
                    toggleScaleSnap();
                  }
                }}
              >
                スケールスナップ{' '}
                <span className="badge" aria-hidden="true">
                  {scaleSnap ? 'オン' : 'オフ'}
                </span>
              </button>
              <span
                id="scale-snap-status"
                className="visually-hidden"
                role="status"
                aria-live="polite"
                aria-atomic="true"
              >
                {scaleSnap
                  ? 'スケールスナップはオンです。追加（複製を含む）または移動した音を現在のスケール内へ補正します。'
                  : 'スケールスナップはオフです。音の高さを補正せずに入力します。'}
              </span>
              <button
                type="button"
                className={chordToneHighlight ? 'is-active' : ''}
                aria-label="コードトーン"
                aria-pressed={chordToneHighlight}
                aria-keyshortcuts="C"
                onClick={() => toggleChordToneHighlight()}
                onKeyDown={(event) => {
                  if (isUnmodifiedCharacterKey(event, 'c')) {
                    event.preventDefault();
                    toggleChordToneHighlight();
                  }
                }}
              >
                コードトーン{' '}
                <span className="badge" aria-hidden="true">
                  {chordToneHighlight ? 'オン' : 'オフ'}
                </span>
              </button>
              </>
            ) : null}
          </div>
        ) : null}
      </div>

      <TimelineRuler />

      {TABS.map(({ view }) => {
        const active = activeView === view;
        return (
          <div
            key={view}
            className="editor-body"
            id={editorTabPanelId(view)}
            role="tabpanel"
            aria-labelledby={editorTabId(view)}
            hidden={!active}
            tabIndex={active ? 0 : -1}
          >
            {active && view === 'pianoRoll' ? (
              pianoRollMode === 'score' ? <ScorePane /> : <PianoRoll />
            ) : null}
            {active && view === 'drums' ? deferredEditor(loadDrumGrid, 'ドラム') : null}
            {active && view === 'liveLoops' ? deferredEditor(loadLiveLoops, 'ループ演奏') : null}
            {active && view === 'arranger' ? deferredEditor(loadArranger, 'アレンジ') : null}
            {active && view === 'automation'
              ? deferredEditor(loadAutomationLaneEditor, 'オートメーション')
              : null}
            {active && view === 'tempoMap' ? (
              <>
                {deferredEditor(loadTempoMapEditor, 'テンポ / 拍子')}
                {deferredEditor(loadSongLengthPanel, '曲の長さ')}
              </>
            ) : null}
            {active && view === 'comping' ? deferredEditor(loadTakeCompEditor, 'テイク編集') : null}
          </div>
        );
      })}
    </div>
  );
}
