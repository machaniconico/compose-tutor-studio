import { useMemo, useState } from 'react';
import { findLearningTrack } from '@cts/project-model';
import { dispatchAssistantHandoff } from '../../state/assistantHandoff';
import { useStore } from '../../state/store';
import { setUiPreferences, useUiPreferences } from '../../state/uiPreferences';
import { resolveActiveToolGuide, resolveNextStepAdvice } from './toolGuideCatalog';
import './activeToolGuide.css';

type Props = { onOpenAssistant: () => void };

export function ActiveToolGuidePopup({ onOpenAssistant }: Props) {
  const { toolGuidePopup = true } = useUiPreferences();
  const activeView = useStore(s => s.editor.activeView);
  const pianoRollTool = useStore(s => s.editor.pianoRollTool);
  const pianoRollMode = useStore(s => s.editor.pianoRollMode);
  const scaleSnap = useStore(s => s.editor.scaleSnap);
  const guide = resolveActiveToolGuide({ activeView, pianoRollTool, pianoRollMode, scaleSnap });
  return toolGuidePopup
    ? <GuideCard key={guide.id} guide={guide} onOpenAssistant={onOpenAssistant} />
    : null;
}

function GuideCard({ guide, onOpenAssistant }: Props & { guide: ReturnType<typeof resolveActiveToolGuide> }) {
  const [closed, setClosed] = useState(false);
  const project = useStore(s => s.project);
  const activeView = useStore(s => s.editor.activeView);
  const advice = useMemo(() => resolveNextStepAdvice(project, activeView), [project, activeView]);
  if (closed) return null;

  function advance() {
    if (advice.openAssistant) {
      dispatchAssistantHandoff({ kind: 'auto-accompaniment', timestamp: Date.now() });
      onOpenAssistant();
      return;
    }
    const { targetView } = advice;
    if (!targetView) return;
    const store = useStore.getState();
    const track = targetView === 'pianoRoll' ? findLearningTrack(project, 'Melody')
      : targetView === 'drums' ? project.tracks.find(t => t.type === 'drum') : undefined;
    if (track) {
      store.selectTrack(track.id);
      store.selectClip(track.clips[0]?.id ?? null);
      store.selectNotes([]);
    }
    if (targetView === 'pianoRoll') {
      store.setPianoRollMode('roll');
      if (!store.editor.scaleSnap) store.toggleScaleSnap();
    }
    store.setActiveView(targetView);
  }

  function ask() {
    dispatchAssistantHandoff({ kind: 'llm-coach', timestamp: Date.now(), question: advice.aiQuestion });
    onOpenAssistant();
  }

  return (
    <aside className="active-tool-guide" aria-label="操作ガイド">
      <header>
        <strong>いまのツール</strong>
        <button type="button" aria-label="操作ガイドを閉じる" onClick={() => setClosed(true)}>閉じる</button>
        <button type="button" onClick={() => setUiPreferences({ toolGuidePopup: false })}>ガイドOFF</button>
      </header>
      <section>
        <div>
          <h3>{guide.toolLabel}</h3>
          <span>{guide.shortcutHint}</span>
        </div>
        <p>{guide.roleSummary}{guide.howToUse}</p>
      </section>
      <section>
        <strong>つぎの一歩</strong>
        <p>{advice.summary}</p>
        <div>
          {(advice.openAssistant || (advice.targetView && advice.targetView !== activeView)) && (
            <button type="button" onClick={advance}>{advice.actionLabel}</button>
          )}
          <button type="button" onClick={ask}>AIアドバイザーに相談</button>
        </div>
      </section>
    </aside>
  );
}
