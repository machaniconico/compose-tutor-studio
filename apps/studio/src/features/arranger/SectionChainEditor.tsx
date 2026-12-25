import { useState } from 'react';
import { MAX_PROJECT_LENGTH_BARS, type Section, type SectionChainStep } from '@cts/project-model';
import { flattenSectionChainInSong } from '../../state/sectionActions';
import { uid } from '../../state/ids';

export function SectionChainEditor({ sections }: { sections: readonly Section[] }) {
  const [selection, setSelection] = useState('');
  const [steps, setSteps] = useState<SectionChainStep[]>([]);
  const byId = new Map(sections.map(s => [s.id, s]));
  const sectionId = byId.has(selection) ? selection : sections[0]?.id;
  const chain = steps.filter(step => byId.has(step.sectionId));
  const bars = chain.reduce((sum, step) => sum + byId.get(step.sectionId)!.lengthBars * step.repeats, 0);
  const tooLong = bars > MAX_PROJECT_LENGTH_BARS;

  function move(index: number, direction: number) {
    const next = [...chain];
    next.splice(index + direction, 0, ...next.splice(index, 1));
    setSteps(next);
  }

  return (
    <details className="arranger__editor">
      <summary>セクション再生順（チェーン展開）</summary>
      {!sectionId ? <p>まずセクションを追加してください。</p> : (
        <div className="section-chain">
          <span>追加した部分だけで曲を作り直します。展開後は一度で元に戻せます。</span>
          <div className="arranger__clip-actions">
            <select aria-label="追加するセクション" value={sectionId} onChange={e => setSelection(e.target.value)}>
              {sections.map(s => <option key={s.id} value={s.id}>{s.name}（{s.startBar + 1}小節目から）</option>)}
            </select>
            <button type="button" onClick={() => setSteps([...chain, { id: uid('step'), sectionId, repeats: 1 }])}>
              再生順に追加
            </button>
          </div>
          {chain.map((step, i) => (
            <div key={step.id} className="arranger__clip-actions" role="group" aria-label={`${i + 1}番目`}>
              <strong>{i + 1}. {byId.get(step.sectionId)!.name}</strong>
              <label>繰り返し
                <select value={step.repeats} onChange={e => {
                  const repeats = Number(e.target.value);
                  setSteps(chain.map(s => s === step ? { ...s, repeats } : s));
                }}>
                  {Array.from({ length: 16 }, (_, n) => <option key={n} value={n + 1}>{n + 1}回</option>)}
                </select>
              </label>
              <button type="button" disabled={!i} onClick={() => move(i, -1)}>上へ</button>
              <button type="button" disabled={i === chain.length - 1} onClick={() => move(i, 1)}>下へ</button>
              <button type="button" onClick={() => setSteps(chain.filter(s => s !== step))}>削除</button>
            </div>
          ))}
          <div className="arranger__clip-actions">
            <span aria-live="polite">展開後の合計 {bars} 小節{tooLong && `（${MAX_PROJECT_LENGTH_BARS} 小節までに減らしてください）`}</span>
            <button type="button" disabled={!bars || tooLong} onClick={() => {
              if (flattenSectionChainInSong(chain)) setSteps([]);
            }}>この順番で曲を展開</button>
          </div>
        </div>
      )}
    </details>
  );
}
