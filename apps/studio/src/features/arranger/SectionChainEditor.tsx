import { useEffect, useId, useRef, useState } from 'react';
import { type ExpandedSectionSlice, type Section, type SectionChainStep } from '@cts/project-model';
import { runtimeAuditionBlockReason } from '../../audio/playback';
import { auditionSectionChain, chainLengthAuditionBlockReason, flattenSectionChainInSong } from '../../state/sectionActions';
import { uid } from '../../state/ids';
import { useStore } from '../../state/store';

export function SectionChainEditor({ sections }: { sections: readonly Section[] }) {
  const [selection, setSelection] = useState('');
  const [steps, setSteps] = useState<SectionChainStep[]>([]);
  const [isAuditioning, setIsAuditioning] = useState(false);
  const [activeSlice, setActiveSlice] = useState<ExpandedSectionSlice | null>(null);
  const stopAudition = useRef<(() => void) | null>(null);
  const blockReasonId = useId();
  const runtimeBlockReason = useStore(runtimeAuditionBlockReason);
  useEffect(() => () => { stopAudition.current?.(); }, []);
  const byId = new Map(sections.map(s => [s.id, s]));
  const sectionId = byId.has(selection) ? selection : sections[0]?.id;
  const chain = steps.filter(step => byId.has(step.sectionId));
  const bars = chain.reduce((sum, step) => sum + byId.get(step.sectionId)!.lengthBars * step.repeats, 0);
  const chainBlockReason = chainLengthAuditionBlockReason(bars);
  const blockReason = runtimeBlockReason ?? chainBlockReason;
  const activeIndex = activeSlice ? chain.findIndex(step => step.id === activeSlice.stepId) : -1;

  function updateSteps(next: SectionChainStep[]) {
    stopAudition.current?.();
    setSteps(next);
  }

  function toggleAudition() {
    if (stopAudition.current) {
      stopAudition.current();
      return;
    }
    const stop = auditionSectionChain(chain, setActiveSlice, () => {
      stopAudition.current = null;
      setIsAuditioning(false);
      setActiveSlice(null);
    });
    if (stop) {
      stopAudition.current = stop;
      setIsAuditioning(true);
    }
  }

  function move(index: number, direction: number) {
    const next = [...chain];
    next.splice(index + direction, 0, ...next.splice(index, 1));
    updateSteps(next);
  }

  return (
    <details className="arranger__editor">
      <summary>セクション再生順（チェーン展開）</summary>
      <div className="section-chain">
        {!sectionId ? <p>まずセクションを追加してください。</p> : <>
          <span>追加した部分だけで曲を作り直します。展開後は一度で元に戻せます。</span>
          <div className="arranger__clip-actions">
            <select aria-label="追加するセクション" value={sectionId} onChange={e => setSelection(e.target.value)}>
              {sections.map(s => <option key={s.id} value={s.id}>{s.name}（{s.startBar + 1}小節目から）</option>)}
            </select>
            <button type="button" onClick={() => updateSteps([...chain, { id: uid('step'), sectionId, repeats: 1 }])}>
              再生順に追加
            </button>
          </div>
          {chain.map((step, i) => (
            <div key={step.id} className="arranger__clip-actions section-chain__step"
              role="group" aria-label={`${i + 1}番目`} aria-current={i === activeIndex ? 'step' : undefined}>
              <strong>{i + 1}. {byId.get(step.sectionId)!.name}</strong>
              <label>繰り返し
                <select value={step.repeats} onChange={e => {
                  const repeats = Number(e.target.value);
                  updateSteps(chain.map(s => s === step ? { ...s, repeats } : s));
                }}>
                  {Array.from({ length: 16 }, (_, n) => <option key={n} value={n + 1}>{n + 1}回</option>)}
                </select>
              </label>
              <button type="button" disabled={!i} onClick={() => move(i, -1)}>上へ</button>
              <button type="button" disabled={i === chain.length - 1} onClick={() => move(i, 1)}>下へ</button>
              <button type="button" onClick={() => updateSteps(chain.filter(s => s !== step))}>削除</button>
            </div>
          ))}
        </>}
        <div className="arranger__clip-actions">
          <span aria-live="polite">展開後の合計 {bars} 小節</span>
          <button type="button" disabled={!isAuditioning && !!blockReason}
            aria-describedby={!isAuditioning && blockReason ? blockReasonId : undefined}
            onClick={toggleAudition}>
            {isAuditioning ? '試聴を停止' : 'この順番で試聴'}
          </button>
          <button type="button" disabled={!!chainBlockReason} onClick={() => {
            if (flattenSectionChainInSong(chain)) setSteps([]);
          }}>この順番で曲を展開</button>
        </div>
        {blockReason && <span id={blockReasonId}>{blockReason}</span>}
        <span aria-live="polite" aria-atomic="true">
          {activeSlice && activeIndex >= 0
            ? `試聴中：${activeIndex + 1}番目「${activeSlice.section.name}」の ${activeSlice.repeatIndex + 1}回目`
            : isAuditioning ? '試聴中' : ''}
        </span>
      </div>
    </details>
  );
}
