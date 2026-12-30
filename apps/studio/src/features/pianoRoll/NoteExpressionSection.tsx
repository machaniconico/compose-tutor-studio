import { useId, useState } from 'react';
import type { ExpressionMap, NoteEvent, NoteExpression, NotePerformancePatch } from '@cts/project-model';
import { useStore } from '../../state/store';
import { v15Busy } from '../../state/v15EditorActions';
import { setNotesPerformance } from '../../state/v16EditorActions';
import { busyMessage, useFeedback } from '../automation/LayerControls';

const fields = [
  ['pitchBendCents', '音の高さをずらす（セント）', -4800, 4800, 1],
  ['timbre', '明るさ（%）', 0, 100, 100],
  ['pressure', '押す強さ（%）', 0, 100, 100],
] as const;
type Draft = Partial<Record<keyof NoteExpression, string | null>>;
type Props = { clipId: string; notes: NoteEvent[]; map?: ExpressionMap; linked: boolean };
const mixed = '音によって異なります';

export function NoteExpressionSection(props: Props) {
  const revision = useStore(s => s.saveState.revision);
  const { report, notice } = useFeedback();
  return <details className="layer-controls pr-expression">
    <summary>ノート表現・奏法</summary>
    {props.notes.length ? <Editor {...props} key={JSON.stringify([revision, props.notes.map(n => n.id)])}
      success={result => report(result, '選んだ音に適用しました。')}/> : <p>編集する音を選んでください。</p>}
    {notice}
  </details>;
}

function Editor({ clipId, notes, map, linked, success }: Props & {
  success: (result: Extract<ReturnType<typeof setNotesPerformance>, { ok: true }>) => void;
}) {
  const busy = useStore(v15Busy);
  const [draft, set] = useState<Draft>({});
  const [choice, choose] = useState<string>();
  const [error, fail] = useState('');
  const id = useId();
  const first = notes[0]!;
  const different = notes.some(n => n.articulationId !== first.articulationId);
  const reset = () => { set({}); choose(undefined); fail(''); };
  const invalid = fields.find(([key,,min,max]) => {
    const value = draft[key];
    return value != null && (!value || !Number.isFinite(+value) || Object.is(+value,-0) || +value < min || +value > max);
  });
  const message = invalid ? invalid[1] + 'は' + invalid[2] + '〜' + invalid[3] + 'で入力するか、クリアしてください。' : error;
  return <form noValidate aria-label="ノート表現・奏法" onKeyDown={e => {
    e.stopPropagation();
    if (e.key === 'Escape') { e.preventDefault(); reset(); }
  }} onSubmit={e => {
    e.preventDefault();
    if (invalid || busy) return;
    const patch: NotePerformancePatch = {};
    if (choice !== undefined) patch.articulationId = choice.slice(3) || null;
    for (const [key,,,,scale] of fields) {
      const value = draft[key];
      if (value !== undefined) (patch.expression ??= {})[key] = value === null ? null : Number(value) / scale;
    }
    if (!Object.keys(patch).length) return;
    const result = setNotesPerformance({ clipId, noteIds: notes.map(n => n.id), patch });
    if (!result.ok) return fail(result.message);
    reset();
    success(result);
  }}>
    <fieldset disabled={busy}>
      <legend>選んだ音 {notes.length} 件</legend>
      {linked && <p>同じ元クリップを使う音にも反映されます</p>}
      <label>奏法<select aria-label="奏法" value={choice ?? (different ? 'mixed' : first.articulationId ? 'id:' + first.articulationId : '')}
        onChange={e => choose(e.target.value)}>
        {different && <option value="mixed" disabled>{mixed}</option>}
        <option value="">設定なし</option>
        {map?.articulations.map((r,i) => <option key={r.id} value={'id:' + r.id}>{i+1}. {r.name}（{r.shortName}）</option>)}
      </select></label>
      {!map?.articulations.length && <p>インスペクターの「奏法マップ」で奏法を追加できます。</p>}
      <div className="pr-expression__fields">
        {fields.map(([key,label,min,max,scale]) => {
          const original = first.expression?.[key];
          const varies = notes.some(n => n.expression?.[key] !== original);
          const value = draft[key] === undefined
            ? varies || original === undefined ? '' : String(Number((original * scale).toPrecision(12)))
            : draft[key] ?? '';
          const hint = draft[key] === null ? 'クリア予定' : varies ? mixed : '未設定';
          const update = (v: string | null) => set({ ...draft, [key]: v });
          return <div key={key}>
            <label>{label}
              <input aria-label={label + ' スライダー'} type="range" min={min} max={max} step={1}
                value={value || (min < 0 ? 0 : 50)} aria-valuetext={value ? value + (scale === 100 ? '%' : 'セント') : hint}
                onChange={e => update(e.target.value)}/>
            </label>
            <input type="number" aria-label={label} min={min} max={max} step="any" value={value}
              placeholder={hint} aria-invalid={invalid?.[0] === key} aria-describedby={invalid?.[0] === key ? id : undefined}
              onChange={e => update(e.target.value)}/>
            <button type="button" className="mini-btn" aria-label={label + 'をクリア'} onClick={() => update(null)}>クリア</button>
          </div>;
        })}
      </div>
      <div className="track-management__actions">
        <button type="button" className="mini-btn" onClick={() => set({ pitchBendCents: null, pressure: null, timbre: null })}>全表現をクリア</button>
        <button className="mini-btn" disabled={!!invalid || (choice === undefined && !Object.keys(draft).length)}>適用</button>
        <button type="button" className="mini-btn" onClick={reset}>キャンセル</button>
      </div>
    </fieldset>
    {busy && <p role="status">{busyMessage}</p>}
    {message && <p role="alert" id={id}>{message}</p>}
  </form>;
}
