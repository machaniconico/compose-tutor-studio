import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type Ref,
} from 'react';
import { resolveClipContent, type NoteEvent } from '@cts/project-model';
import {
  analyzeChord,
  analyzeNoteAgainstChordAndScale,
  midiToNoteName,
  suggestNextChords,
  type HarmonicFunction,
} from '@cts/theory-engine';
import { useStore } from '../../state/store';
import {
  buildChordEvent,
  findNextEmptyChordBar,
  insertSuggestedNextChord,
} from '../../state/editorActions';
import {
  clearAssistantHandoff,
  dispatchAssistantHandoff,
} from '../../state/assistantHandoff';
import { pushToast } from '../../state/tutorialBridgeStore';
import { buildCoachQuestion } from './coachQuestion';
import './contextHandoff.css';
import { previewChord } from '../../audio/livePreview';
import { useScaleInfo } from '../pianoRoll/useScaleInfo';
import {
  DeferredFeature,
  type DeferredFeatureLoader,
} from '../common/DeferredFeature';
import { handleTabKeyDown } from '../common/tabs';
import { TrackInspector } from '../tracklist/TrackInspector';
import { GroovePanel } from './GroovePanel';

type EmptyProps = Record<string, never>;
type AssistantDeferredProps = Readonly<{
  onOpenLesson?: (lessonId: string) => void;
}>;

const loadAssistantPanel: DeferredFeatureLoader<AssistantDeferredProps> = () =>
  import('../assistant/AssistantPanel').then((module) => ({
    default: module.AssistantPanel,
  }));

const loadTutorialPanel: DeferredFeatureLoader<EmptyProps> = () =>
  import('../tutorial/TutorialPanel').then((module) => ({
    default: module.TutorialPanel,
  }));

function preloadRightTab(tab: RightTab): void {
  if (tab === 'assistant') void loadAssistantPanel().catch(() => undefined);
  if (tab === 'tutorial') void loadTutorialPanel().catch(() => undefined);
}

const FUNCTION_LABEL: Record<HarmonicFunction, string> = {
  T: 'トニック（安定）',
  SD: 'サブドミナント（展開）',
  D: 'ドミナント（緊張）',
  Other: 'その他',
};

export type RightTab = 'inspector' | 'assistant' | 'tutorial';

const TABS: { id: RightTab; label: string }[] = [
  { id: 'inspector', label: 'インスペクター' },
  { id: 'assistant', label: 'アシスタント' },
  { id: 'tutorial', label: 'チュートリアル' },
];

const TAB_ORDER = TABS.map(({ id }) => id);
const rightTabId = (tab: RightTab): string => `right-tab-${tab}`;
const rightTabPanelId = (tab: RightTab): string =>
  `right-tabpanel-${tab}`;

type InspectorPanelProps = {
  activeTab: RightTab;
  onTabChange: (tab: RightTab) => void;
  /** Lets the onboarding flow focus the tutorial destination after its dialog closes. */
  tutorialTabRef?: Ref<HTMLButtonElement>;
};

/** Controlled right column tab host: inspector / assistant / tutorial. */
export function InspectorPanel({
  activeTab,
  onTabChange,
  tutorialTabRef,
}: InspectorPanelProps) {
  return (
    <aside className="inspector-panel" aria-label="インスペクタ" data-lesson-target="inspector-panel">
      <div
        className="right-tabs"
        role="tablist"
        aria-label="右パネル切替"
        onFocusCapture={() => {
          preloadRightTab('assistant');
          preloadRightTab('tutorial');
        }}
      >
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            id={rightTabId(t.id)}
            data-lesson-target={`right-tab-${t.id}`}
            aria-controls={rightTabPanelId(t.id)}
            aria-selected={activeTab === t.id}
            tabIndex={activeTab === t.id ? 0 : -1}
            className={activeTab === t.id ? 'is-active' : ''}
            ref={t.id === 'tutorial' ? tutorialTabRef : undefined}
            onClick={() => onTabChange(t.id)}
            onKeyDown={(event) =>
              handleTabKeyDown(
                event,
                TAB_ORDER,
                t.id,
                onTabChange,
                rightTabId,
              )
            }
            onFocus={() => preloadRightTab(t.id)}
            onPointerEnter={() => preloadRightTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>

      <HandoffExpiry activeTab={activeTab} />

      {TABS.map(({ id }) => {
        const active = activeTab === id;
        return (
          <div
            key={id}
            className="right-tabs__body"
            id={rightTabPanelId(id)}
            role="tabpanel"
            aria-labelledby={rightTabId(id)}
            hidden={!active}
            tabIndex={active ? 0 : -1}
          >
            {active && id === 'inspector' ? (
              <InspectorContent onSwitchTab={onTabChange} />
            ) : null}
            {active && id === 'assistant' ? (
              <DeferredFeature
                load={loadAssistantPanel}
                componentProps={{ onOpenLesson: () => onTabChange('tutorial') }}
                loadingLabel="アシスタントを読み込んでいます…"
                errorLabel="アシスタントを読み込めませんでした。アプリを再読み込んでください。"
              />
            ) : null}
            {active && id === 'tutorial' ? (
              <DeferredFeature
                load={loadTutorialPanel}
                componentProps={{}}
                loadingLabel="チュートリアルを読み込んでいます…"
                errorLabel="チュートリアルを読み込めませんでした。アプリを再読み込んでください。"
              />
            ) : null}
          </div>
        );
      })}
    </aside>
  );
}

/** アシスタント以外へ移ったら、受け取られなかった依頼は捨てる。 */
function HandoffExpiry({ activeTab }: { activeTab: RightTab }) {
  useEffect(() => {
    if (activeTab !== 'assistant') clearAssistantHandoff();
  }, [activeTab]);
  return null;
}

/** The inspector content itself: selected chord, selected note(s), or a hint. */
function InspectorContent({ onSwitchTab }: { onSwitchTab: (tab: RightTab) => void }) {
  // コードを追加すると解析欄が作り直されるので、押した候補の位置を覚えてフォーカスを戻す。
  const focusNextRef = useRef<number | null>(null);
  const project = useStore((s) => s.project);
  const selectedChordId = useStore((s) => s.editor.selectedChordId);
  const selectedNoteIds = useStore((s) => s.editor.selectedNoteIds);

  const chord = project.chordTrack.find((c) => c.id === selectedChordId) ?? null;
  const notes = useSelectedNotes(selectedNoteIds);
  const [firstNote] = notes;

  return (
    <>
      <TrackInspector />
      <GroovePanel />
      {chord ? (
        <ChordInspector
          key={chord.id}
          selectedNotes={notes}
          focusNextRef={focusNextRef}
          onSwitchTab={onSwitchTab}
        />
      ) : null}
      {!chord && firstNote && notes.length === 1 ? (
        <NoteInspector note={firstNote} startBeat={firstNote.startBeat} />
      ) : null}
      {!chord && notes.length > 1 ? <MultiNoteInspector notes={notes} /> : null}
      {!chord && !firstNote ? (
        <div className="panel-section">
          <p className="panel-section__title">操作ヒント</p>
          <ul className="inspector-hints">
            <li>上のコードトラックでコードを選ぶと、構成音や機能の解説が出ます。</li>
            <li>空いている小節をクリックするとコードを追加できます。</li>
            <li>ピアノロールでノートをクリックすると、その音の役割を説明します。</li>
            <li>「アシスタント」タブからベースやメロディを自動生成できます。</li>
          </ul>
        </div>
      ) : null}
    </>
  );
}

/** Resolve every selected note that lives in the selected clip. */
function useSelectedNotes(selectedNoteIds: readonly string[]): NoteEvent[] {
  const project = useStore((s) => s.project);
  const selectedClipId = useStore((s) => s.editor.selectedClipId);
  return useMemo(() => {
    if (selectedNoteIds.length === 0) return [];
    const ids = new Set(selectedNoteIds);
    for (const track of project.tracks) {
      const instance = track.clips.find((c) => c.id === selectedClipId);
      if (!instance) continue;
      const clip = resolveClipContent(project, instance);
      return clip?.notes?.filter((n) => ids.has(n.id)) ?? [];
    }
    return [];
  }, [project, selectedClipId, selectedNoteIds]);
}

/** Full chord analysis display with "next chord" buttons. */
function ChordInspector({
  selectedNotes,
  focusNextRef,
  onSwitchTab,
}: {
  selectedNotes: readonly NoteEvent[];
  focusNextRef: MutableRefObject<number | null>;
  onSwitchTab: (tab: RightTab) => void;
}) {
  const project = useStore((s) => s.project);
  const selectedChordId = useStore((s) => s.editor.selectedChordId);
  const chord = project.chordTrack.find((c) => c.id === selectedChordId);

  const analysis = useMemo(() => {
    if (!chord) return null;
    try {
      return analyzeChord({ symbol: chord.symbol, key: project.key, scale: project.scale });
    } catch {
      return null;
    }
  }, [chord, project.key, project.scale]);

  const nextChords = useMemo(() => {
    if (!chord) return [];
    const before = [...project.chordTrack]
      .sort((a, b) => a.startBeat - b.startBeat)
      .filter((c) => c.startBeat <= chord.startBeat)
      .map((c) => c.symbol);
    try {
      return suggestNextChords({ key: project.key, scale: project.scale, currentProgression: before });
    } catch {
      return [];
    }
  }, [chord, project.chordTrack, project.key, project.scale]);

  // Which candidate's reason is shown: the last one hovered or focused.
  const [activeNext, setActiveNext] = useState(0);
  const reasonId = useId();

  const slot = useMemo(
    () => (chord ? findNextEmptyChordBar(project, chord.id) : null),
    [project, chord],
  );
  const rootRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const index = focusNextRef.current;
    if (index === null) return;
    focusNextRef.current = null;
    const buttons = rootRef.current?.querySelectorAll<HTMLButtonElement>('.inspector-next__btn');
    (buttons?.[index] ?? buttons?.[0])?.focus();
  }, [focusNextRef]);

  if (!chord) return null;

  const addNextChord = (symbol: string, index: number) => {
    focusNextRef.current = index;
    const id = insertSuggestedNextChord(symbol, chord.id);
    if (id === null) {
      focusNextRef.current = null;
      pushToast('コードを追加できませんでした。録音中か、曲の長さが上限です。', 'error');
      return;
    }
    const state = useStore.getState();
    state.selectChord(id);
    state.setInspectorContent(`chord:${id}`);
  };

  const askAssistant = (kind: 'auto-accompaniment' | 'llm-coach') => {
    const timestamp = Date.now();
    dispatchAssistantHandoff(
      kind === 'llm-coach'
        ? {
            kind,
            timestamp,
            question: buildCoachQuestion(
              project,
              chord,
              analysis?.degree ?? chord.degree,
              selectedNotes.map((note) => note.pitch),
            ),
          }
        : { kind, timestamp },
    );
    onSwitchTab('assistant');
  };

  const fnLabel = analysis?.function ? FUNCTION_LABEL[analysis.function] : 'なし';
  const notes = analysis?.notes?.length ? analysis.notes.join(' ') : 'なし';
  const activeReason = (nextChords[activeNext] ?? nextChords[0])?.reason;

  return (
    <div className="panel-section" ref={rootRef}>
      <p className="panel-section__title">コード解析</p>
      <div className="chord-headline">{chord.symbol}</div>
      <div className="kv">
        <span>構成音</span>
        <span>{notes}</span>
      </div>
      <div className="kv">
        <span>度数</span>
        <span>{analysis?.degree ?? chord.degree ?? 'なし'}</span>
      </div>
      <div className="kv">
        <span>機能</span>
        <span>{fnLabel}</span>
      </div>
      {analysis?.explanation ? (
        <p className="inspector-explain">{analysis.explanation}</p>
      ) : null}

      {nextChords.length > 0 ? (
        <div className="inspector-next">
          <p className="panel-section__title">次に進みやすいコード</p>
          {slot ? (
            <p className="inspector-next__target">
              追加先: 第{slot.bar + 1}小節{slot.needsExtendProject ? '（曲がのびます）' : ''}
            </p>
          ) : null}
          <div className="inspector-next__buttons">
            {nextChords.map((n, i) => (
              <div
                key={`${n.symbol}-${i}`}
                className="inspector-next__item"
                onMouseEnter={() => setActiveNext(i)}
                onFocus={() => setActiveNext(i)}
              >
                <button
                  type="button"
                  className="inspector-next__btn"
                  aria-label={
                    slot
                      ? `${n.symbol} を第${slot.bar + 1}小節に追加`
                      : `${n.symbol} を追加（曲の長さが上限です）`
                  }
                  aria-describedby={reasonId}
                  title={n.reason}
                  onClick={() => addNextChord(n.symbol, i)}
                >
                  {n.symbol}
                </button>
                <button
                  type="button"
                  className="inspector-next__preview"
                  aria-label={`${n.symbol} を試聴`}
                  aria-describedby={reasonId}
                  title="曲を変えずに試聴"
                  onClick={() =>
                    previewChord(project, buildChordEvent(project, n.symbol, 0, 4, 'preview'))
                  }
                >
                  {/* U+FE0E keeps the triangle a text glyph, not an emoji. */}
                  <span aria-hidden="true">{'▶︎'}</span>
                </button>
              </div>
            ))}
          </div>
          <p id={reasonId} className="inspector-next__reason">
            {activeReason}
          </p>
        </div>
      ) : null}

      <div className="context-cta" onPointerEnter={() => preloadRightTab('assistant')}>
        <button
          type="button"
          className="context-cta__btn"
          disabled={project.chordTrack.length === 0}
          onClick={() => askAssistant('auto-accompaniment')}
        >
          この進行でおまかせ伴奏を作る →
        </button>
        <button
          type="button"
          className="context-cta__btn"
          onClick={() => askAssistant('llm-coach')}
        >
          なぜこの響きになるかコーチに聞く →
        </button>
        <p className="context-cta__note">
          アシスタントへ移ります。伴奏の生成や質問の送信は、移った先のボタンを押すまで始まりません。
        </p>
      </div>
    </div>
  );
}

/** Lowest and highest value of a non-empty list (safe for very large selections). */
function minMax(values: readonly number[]): [number, number] {
  return values.reduce<[number, number]>(
    ([low, high], value) => [Math.min(low, value), Math.max(high, value)],
    [Infinity, -Infinity],
  );
}

/** Summary of two or more selected notes; differing values are shown as mixed. */
function MultiNoteInspector({ notes }: { notes: readonly NoteEvent[] }) {
  const project = useStore((s) => s.project);
  const scaleInfo = useScaleInfo(project);

  const [lowPitch, highPitch] = minMax(notes.map((n) => n.pitch));
  const [softest, loudest] = minMax(notes.map((n) => n.velocity));
  const inScaleCount = notes.filter((n) =>
    scaleInfo.scalePcs.has(((n.pitch % 12) + 12) % 12),
  ).length;

  return (
    <div className="panel-section">
      <p className="panel-section__title">ノート情報</p>
      <div className="chord-headline">{notes.length} 音を選択中</div>
      <div className="kv">
        <span>音域</span>
        <span>
          {lowPitch === highPitch
            ? `${midiToNoteName(lowPitch)}（同音高）`
            : `${midiToNoteName(lowPitch)} 〜 ${midiToNoteName(highPitch)}`}
        </span>
      </div>
      <div className="kv">
        <span>強さ</span>
        <span>{softest === loudest ? softest : `${softest} 〜 ${loudest}（混在）`}</span>
      </div>
      <div className="kv">
        <span>スケール</span>
        <span>
          {inScaleCount} / {notes.length} 音がスケール内
        </span>
      </div>
      {inScaleCount < notes.length ? (
        <p className="inspector-explain">外れた音は経過音や色付けとして使えます</p>
      ) : null}
    </div>
  );
}

/** Selected-note inspector: pitch name, scale membership, classification. */
function NoteInspector(props: { note: NoteEvent; startBeat: number }) {
  const { note } = props;
  const project = useStore((s) => s.project);
  const scaleInfo = useScaleInfo(project);

  const pc = ((note.pitch % 12) + 12) % 12;
  const inScale = scaleInfo.scalePcs.has(pc);
  const chord = scaleInfo.chordAtBeat(note.startBeat);

  const classification = useMemo(() => {
    if (!chord) {
      return inScale
        ? 'この音はスケール内の音です。安定して使えます。'
        : 'この音はスケール外の音です。経過音やテンションとして使えます。';
    }
    try {
      const result = analyzeNoteAgainstChordAndScale(
        note.pitch,
        chord.symbol,
        project.key,
        project.scale,
      );
      return result.message;
    } catch {
      return '';
    }
  }, [chord, inScale, note.pitch, project.key, project.scale]);

  return (
    <div className="panel-section">
      <p className="panel-section__title">ノート情報</p>
      <div className="chord-headline">{midiToNoteName(note.pitch)}</div>
      <div className="kv">
        <span>スケール</span>
        <span>{inScale ? '内（自然な音）' : '外（色付けの音）'}</span>
      </div>
      <div className="kv">
        <span>強さ</span>
        <span>{note.velocity}</span>
      </div>
      {chord ? (
        <div className="kv">
          <span>現在のコード</span>
          <span>{chord.symbol}</span>
        </div>
      ) : null}
      {classification ? <p className="inspector-explain">{classification}</p> : null}
    </div>
  );
}
