// スタート画面の状態を持つ部分(前回の続き / テンプレート一覧)。
// OnboardingOverlay 本体は状態を持たない形を保つため、ここに分ける。

import { useEffect, useState, useSyncExternalStore } from 'react';
import {
  getActiveProgressionPreviewId,
  previewChordProgression,
  stopProgressionPreview,
  subscribeProgressionPreview,
} from '../../audio/progressionPreview';
import { useStore } from '../../state/store';
import {
  AUDITION_BLOCKED_REASON,
  isTemplateAuditionBlocked,
} from '../common/templateAuditionGuard';
import {
  STARTER_TEMPLATES,
  buildStarterProject,
  type StarterTemplateId,
  type StarterTemplateSpec,
} from './starterTemplates';

type ResumeSectionProps = {
  busy: boolean;
  pending: boolean;
  /** いま開いている曲に戻る(閉じるだけ)。 */
  onContinueCurrent: () => void;
  onResume?: (projectId: string) => void;
};

/** 保存済みの曲があるときだけ「前回の続き」を出す。 */
export function ResumeSection({
  busy,
  pending,
  onContinueCurrent,
  onResume,
}: ResumeSectionProps) {
  const savedProjects = useStore((s) => s.savedProjects);
  const currentId = useStore((s) => s.project.id);
  const currentTitle = useStore((s) => s.project.title);
  const latest = savedProjects
    .filter((summary) => summary.status === 'ready')
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  if (!latest) return null;

  const isCurrent = latest.id === currentId;
  if (!isCurrent && !onResume) return null;

  return (
    <section className="onboarding__resume" aria-label="前回の続き">
      <button
        type="button"
        className="onboarding__resume-btn"
        data-modal-initial-focus
        disabled={busy}
        onClick={() => (isCurrent ? onContinueCurrent() : onResume?.(latest.id))}
      >
        {pending
          ? '前回の曲を開いています…'
          : isCurrent
            ? `いまの曲の編集を続ける（${currentTitle || '名称未設定'}）`
            : `前回の続きを開く：${latest.title || '名称未設定'}`}
      </button>
    </section>
  );
}

type StarterTemplateListProps = {
  busy: boolean;
  pendingId: StarterTemplateId | null;
  onSelect: (id: StarterTemplateId) => void;
};

/** テンプレートの一覧。作成ボタンと試聴ボタンは必ず兄弟に並べる。 */
export function StarterTemplateList({ busy, pendingId, onSelect }: StarterTemplateListProps) {
  const activePreview = useSyncExternalStore(
    subscribeProgressionPreview,
    getActiveProgressionPreviewId,
    getActiveProgressionPreviewId,
  );
  const [previewFailed, setPreviewFailed] = useState(false);
  const blocked = useStore(isTemplateAuditionBlocked);

  // 試聴中に録音が始まると停止ボタンも押せなくなるので、ここで止める。
  useEffect(() => {
    if (blocked) stopProgressionPreview();
  }, [blocked]);

  const audition = (spec: StarterTemplateSpec, active: boolean) => {
    // 描画より後に録音が始まった場合に備え、押した時点の状態も確かめる。
    if (isTemplateAuditionBlocked(useStore.getState())) return;
    stopProgressionPreview();
    setPreviewFailed(false);
    if (active) return;
    // ダイアログ表示中は Space で止められないので、曲の再生はここで止める。
    const state = useStore.getState();
    if (state.transport.phase !== 'stopped') state.stop();
    const started = previewChordProgression(
      `starter:${spec.id}`,
      buildStarterProject(spec),
      spec.symbols,
    );
    setPreviewFailed(!started);
  };

  return (
    <section className="onboarding__templates-section" aria-labelledby="onboarding-templates-title">
      <h3 className="onboarding__section-title" id="onboarding-templates-title">
        テンプレートから作る
      </h3>
      <ul className="onboarding__templates">
        {STARTER_TEMPLATES.map((spec) => {
          const active = activePreview === `starter:${spec.id}`;
          return (
            <li key={spec.id} className="onboarding__template-card">
              <div className="onboarding__template-info">
                <span className="onboarding__template-title">{spec.title}</span>
                <span className="onboarding__template-meta">{spec.subtitle}</span>
                <span className="onboarding__template-meta">
                  {spec.key} {spec.scale === 'major' ? 'メジャー' : 'マイナー'}・BPM {spec.bpm}・
                  {spec.lengthBars}小節
                </span>
              </div>
              <div className="onboarding__template-actions">
                <button
                  type="button"
                  className="onboarding__template-create"
                  aria-label={`${spec.title}で始める`}
                  disabled={busy}
                  onClick={() => onSelect(spec.id)}
                >
                  {pendingId === spec.id ? '準備中…' : 'これで始める'}
                </button>
                {spec.symbols.length > 0 ? (
                  <button
                    type="button"
                    className="onboarding__template-audition"
                    aria-label={
                      blocked
                        ? `${spec.title}を試聴（${AUDITION_BLOCKED_REASON}）`
                        : `${spec.title}を試聴`
                    }
                    title={blocked ? AUDITION_BLOCKED_REASON : undefined}
                    aria-pressed={active}
                    disabled={busy || blocked}
                    onClick={() => audition(spec, active)}
                  >
                    {active ? '停止 ■' : '試聴 ▶'}
                  </button>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
      {previewFailed ? (
        <p className="onboarding__preview-note" role="status">
          いまは試聴できません。録音などの操作を終えてから、もう一度お試しください。
        </p>
      ) : null}
    </section>
  );
}
