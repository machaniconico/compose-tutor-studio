import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { findLearningTrack } from '@cts/project-model';
import type { BassMode, GeneratedNote, MelodyAnalysis, MelodyFinding } from '@cts/theory-engine';
import { analyzeMelody } from '@cts/theory-engine';
import { useStore } from '../../state/store';
import {
  applyProgressionTemplate,
  chordTrackInputs,
  firstMidiClipOfTrack,
  generateBassIntoClip,
  generateMelodyIntoClip,
  projectBeatsPerBar,
} from '../../state/editorActions';
import {
  analyzeProjectForCoaching,
  coachCategoryLabel,
  melodyNotesOnProjectTimeline,
  type CoachAction,
  type CoachSeverity,
} from '../../state/coach';
import { pushToast, startLesson } from '../../state/tutorialBridge';
import { AutoAccompanimentAssistant } from './AutoAccompanimentAssistant';
import { CompingAssistant } from './CompingAssistant';
import { HummingMelodyAssistant } from '../hummingToMelody/HummingMelodyAssistant';
import { LlmCoachPanel } from './LlmCoachPanel';
import { IconTip, IconWarn } from '../common/Icons';
import { revealQuickTarget } from '../common/quickTarget';
import { consumeAssistantHandoff, useAssistantHandoff } from '../../state/assistantHandoff';

const BASS_MODES: { value: BassMode; label: string; hint: string }[] = [
  { value: 'rootOnly', label: 'ルートのみ', hint: '各コードのルート音を拍頭に置きます。最もシンプルです。' },
  { value: 'rootFifth', label: 'ルート+5度', hint: 'ルートと5度を組み合わせ、厚みを出します。' },
  { value: 'walkingSimple', label: 'シンプルウォーキング', hint: '次のコードへ滑らかにつなぐ経過音を加えます。' },
  { value: 'octavePulse', label: 'オクターブ', hint: 'ルートとオクターブ上を交互に刻み、躍動感を出します。' },
];

const REJECTED_MESSAGE =
  'いまは曲を変更できませんでした。録音や書き出しが終わってから、もう一度お試しください。';

export type AssistantPanelProps = Readonly<{
  onOpenLesson?: (lessonId: string) => void;
}>;

/** Bass + Melody assistant, plus the local (network-free) composition coach. */
export function AssistantPanel({ onOpenLesson }: AssistantPanelProps = {}) {
  return (
    <div className="assistant">
      <HummingMelodyAssistant />
      <LlmCoachPanel />
      <CoachPanel onOpenLesson={onOpenLesson} />
      <AccompanimentHandoffTarget />
      <BassAssistant />
      <CompingAssistant />
      <MelodyAssistant />
    </div>
  );
}

/** インスペクターの「おまかせ伴奏を作る」から来たら、ここを強調する。生成は実行しない。 */
function AccompanimentHandoffTarget() {
  const targetRef = useRef<HTMLDivElement | null>(null);
  const handoff = useAssistantHandoff('auto-accompaniment');

  useEffect(() => {
    const target = targetRef.current;
    if (!handoff || !target || !consumeAssistantHandoff('auto-accompaniment')) return;
    revealQuickTarget(target, { block: 'start' });
  }, [handoff]);

  return (
    <div ref={targetRef} data-quick-target="auto-accompaniment">
      <AutoAccompanimentAssistant />
    </div>
  );
}

const COACH_ICON: Record<CoachSeverity, ReactNode> = {
  good: '◎',
  tip: <IconTip />,
  warn: <IconWarn />,
};

/**
 * ローカル完結の作曲コーチ。現在のプロジェクトを解析して説明付きの日本語提案を出す。
 * 外部ネットワークは使わず、store の project が変わるたびに再計算する。
 */
function CoachPanel({ onOpenLesson }: AssistantPanelProps) {
  const project = useStore((s) => s.project);
  const setActiveView = useStore((s) => s.setActiveView);
  const selectTrack = useStore((s) => s.selectTrack);
  const selectClip = useStore((s) => s.selectClip);
  const selectNotes = useStore((s) => s.selectNotes);
  // project 参照が変わったときだけ再解析(純粋関数なのでメモ化して無駄な再計算を避ける)。
  const suggestions = useMemo(() => analyzeProjectForCoaching(project), [project]);

  const runCoachAction = (action: CoachAction) => {
    if (action.kind === 'inspect-chord-source') {
      selectTrack(action.trackId);
      selectClip(action.clipId);
      selectNotes([]);
      setActiveView('pianoRoll');
      return;
    }
    if (action.kind === 'switch-view') {
      if (action.trackName) {
        const track = findLearningTrack(project, action.trackName);
        if (track) {
          selectTrack(track.id);
          const firstClip = track.clips[0];
          if (firstClip) selectClip(firstClip.id);
        }
      }
      setActiveView(action.view);
      return;
    }
    if (action.kind === 'apply-progression') {
      if (!applyProgressionTemplate(action.templateId)) {
        pushToast(REJECTED_MESSAGE, 'error');
        return;
      }
      pushToast('定番のコード進行を置きました（元に戻すで取り消せます）。', 'success');
      return;
    }
    if (action.kind === 'generate-bass') {
      const bassTrack = findLearningTrack(project, 'Bass');
      const bassClip = firstMidiClipOfTrack(project, 'Bass');
      if (!bassTrack || !bassClip) {
        pushToast('ベース用のクリップが見つかりませんでした。', 'error');
        return;
      }
      if (project.chordTrack.length === 0) {
        pushToast('先にコードトラックへコードを置いてください。', 'error');
        return;
      }
      if (generateBassIntoClip(bassClip.id, 'rootOnly') === null) {
        pushToast(REJECTED_MESSAGE, 'error');
        return;
      }
      selectTrack(bassTrack.id);
      selectClip(bassClip.id);
      pushToast('コードに合わせたベースを自動生成しました（元に戻すで取り消せます）。', 'success');
    }
  };

  return (
    <section className="panel-section">
      <p className="panel-section__title">作曲コーチ</p>
      <p className="assistant__hint">
        いまの曲を見て、次の一手を提案します(この解析はすべて端末内で完結します)。
      </p>
      {suggestions.length > 0 ? (
        <ul className="assistant__coach">
          {suggestions.map((s) => (
            <li key={s.id} className={`assistant__coach-item is-${s.severity}`}>
              <span className="assistant__coach-icon" aria-hidden="true">
                {COACH_ICON[s.severity]}
              </span>
              <div className="assistant__coach-body">
                <p className="assistant__coach-title">
                  <span className="assistant__coach-cat">{coachCategoryLabel(s.category)}</span>
                  {s.title}
                </p>
                <p className="assistant__coach-detail">{s.detail}</p>
                {s.action || s.lessonLink ? (
                  <div className="assistant__coach-actions">
                    {s.action ? (
                      <button
                        type="button"
                        className="assistant__coach-action"
                        onClick={() => runCoachAction(s.action!)}
                      >
                        {s.action.label}
                      </button>
                    ) : null}
                    {s.lessonLink ? (
                      <button
                        type="button"
                        className="assistant__coach-lesson"
                        onClick={() => {
                          startLesson(s.lessonLink!.lessonId);
                          onOpenLesson?.(s.lessonLink!.lessonId);
                        }}
                      >
                        {s.lessonLink.label}
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p className="empty-hint">いまのところ大きな改善点はありません。良い調子です。</p>
      )}
    </section>
  );
}

function BassAssistant() {
  const project = useStore((s) => s.project);
  const [mode, setMode] = useState<BassMode>('rootOnly');
  const [reasons, setReasons] = useState<GeneratedNote[]>([]);

  const clip = firstMidiClipOfTrack(project, 'Bass');

  const onGenerate = () => {
    if (!clip) return;
    const generated = generateBassIntoClip(clip.id, mode);
    if (generated === null) return;
    setReasons(generated);
  };

  return (
    <section className="panel-section">
      <p className="panel-section__title">ベース生成</p>
      {clip ? (
        <>
          <div className="assistant__modes" role="group" aria-label="ベース生成モード">
            {BASS_MODES.map((m) => (
              <button
                key={m.value}
                type="button"
                className={`assistant__mode${mode === m.value ? ' is-active' : ''}`}
                aria-pressed={mode === m.value}
                onClick={() => setMode(m.value)}
                title={m.hint}
              >
                {m.label}
              </button>
            ))}
          </div>
          <p className="assistant__hint">{BASS_MODES.find((m) => m.value === mode)?.hint}</p>
          <button type="button" className="assistant__generate" onClick={onGenerate}>
            生成
          </button>
          {reasons.length > 0 ? (
            <ul className="assistant__reasons">
              {reasons.map((r, i) => (
                <li key={i}>{r.reason}</li>
              ))}
            </ul>
          ) : null}
        </>
      ) : (
        <p className="empty-hint">ベーストラックが見つかりません。</p>
      )}
    </section>
  );
}

const SEVERITY_ICON: Record<MelodyFinding['severity'], ReactNode> = {
  info: '◎',
  warn: <IconWarn />,
};

function MelodyAssistant() {
  const project = useStore((s) => s.project);
  const [seed, setSeed] = useState(1);
  const [analysis, setAnalysis] = useState<MelodyAnalysis | null>(null);

  const clip = firstMidiClipOfTrack(project, 'Melody');

  const onGenerate = () => {
    if (!clip) return;
    // Seed = note count + project length so repeat clicks vary deterministically.
    const nextSeed = seed + project.lengthBars;
    const generated = generateMelodyIntoClip(clip.id, nextSeed);
    if (generated === null) return;
    setSeed(nextSeed);
    setAnalysis(null);
  };

  const onReview = () => {
    if (!clip) return;
    const current = useStore.getState().project;
    const melodyTrack = findLearningTrack(current, 'Melody');
    const notes = melodyNotesOnProjectTimeline(current, melodyTrack);
    try {
      const result = analyzeMelody({
        key: current.key,
        scale: current.scale,
        chords: chordTrackInputs(current),
        notes,
        beatsPerBar: projectBeatsPerBar(current),
      });
      setAnalysis(result);
    } catch {
      setAnalysis(null);
    }
  };

  return (
    <section className="panel-section">
      <p className="panel-section__title">メロディ</p>
      {clip ? (
        <>
          <div className="assistant__melody-buttons">
            <button type="button" className="assistant__generate" onClick={onGenerate}>
              スケールメロディを生成
            </button>
            <button type="button" onClick={onReview}>
              メロディを添削
            </button>
          </div>

          {analysis ? (
            <div className="assistant__review">
              <div className="assistant__score">
                <span>スコア</span>
                <strong>{Math.round(analysis.score * 100)}%</strong>
              </div>
              <ul className="assistant__findings">
                {analysis.findings.map((f, i) => (
                  <li key={i} className={`assistant__finding is-${f.severity}`}>
                    <span className="assistant__finding-icon" aria-hidden="true">
                      {SEVERITY_ICON[f.severity]}
                    </span>
                    <span>{f.message}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </>
      ) : (
        <p className="empty-hint">メロディトラックが見つかりません。</p>
      )}
    </section>
  );
}
