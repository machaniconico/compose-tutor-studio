import { useRef, useState } from 'react';
import type { ArticulationValues } from '@cts/project-model';
import { useStore } from '../../state/store';
import { v15Busy } from '../../state/v15EditorActions';
import * as actions from '../../state/v16EditorActions';
import { busyMessage, useFeedback } from '../automation/LayerControls';
import { Dialog } from '../common/Dialog';

const preset = [
  { name: '標準', shortName: '標準' },
  { name: '短く', shortName: '短', gateRatio: 0.5 },
  { name: '強調', shortName: '強', velocityOffset: 20 },
];
const fields = [
  ['velocityOffset', '強さ補正', -126, 126, 1],
  ['gateRatio', '長さ倍率', 0.125, 4, 'any'],
  ['attackScale', '立ち上がり倍率', 0.125, 4, 'any'],
  ['releaseScale', '余韻倍率', 0.125, 4, 'any'],
] as const;

export function ExpressionMapSection({ trackId }: { trackId: string }) {
  const maps = useStore(s => s.project.expressionMaps);
  const revision = useStore(s => s.saveState.revision);
  const busy = useStore(v15Busy);
  const map = maps.find(m => m.trackId === trackId);
  const rows = map?.articulations ?? [];
  const [selected, select] = useState('');
  const [adding, add] = useState(false);
  const [confirm, ask] = useState<'map' | 'row'>();
  const [error, fail] = useState<{ field: string; message: string }>();
  const [reset, refresh] = useState(0);
  const { report, id, notice } = useFeedback();
  const picker = useRef<HTMLSelectElement>(null);
  const createButton = useRef<HTMLButtonElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const name = useRef<HTMLInputElement>(null);
  const row = rows.find(r => r.id === selected) ?? rows[0];
  const editing = adding ? undefined : row;
  const full = map ? rows.length >= 128 : maps.length >= 128;
  const focus = () => requestAnimationFrame(() => (picker.current ?? addButton.current ?? createButton.current)?.focus());
  const cancel = () => {
    add(false);
    fail(undefined);
    refresh(n => n + 1);
    focus();
  };
  const invalid = (field: string) => ({
    'aria-invalid': error?.field === field,
    'aria-describedby': error?.field === field ? id : undefined,
  });
  function create(basic: boolean) {
    const result = actions.createExpressionMap({ trackId, name: basic ? '基本の奏法' : '奏法マップ', articulations: basic ? preset : [] });
    if (!result.ok) return fail({ field: '', message: result.message });
    cancel();
    report(result, '奏法マップを作りました。');
  }
  const title = confirm === 'map' ? 'マップを削除' : '奏法を削除';
  return <details className="layer-controls expression-map" onKeyDown={e => {
    e.stopPropagation();
    if (e.key === 'Escape' && !confirm) cancel();
  }}>
    <summary>奏法マップ</summary>
    <fieldset disabled={busy}>
      {!map ? <>
        <p>マップはありません。</p>
        <button className="mini-btn" ref={createButton} disabled={full} onClick={() => create(false)}>空のマップを作る</button>
        <button className="mini-btn" disabled={full} onClick={() => create(true)}>基本の奏法で作る</button>
      </> : <>
        <strong>{map.name}（{rows.length} / 128）</strong>
        {row ? <label>編集する奏法<select ref={picker} value={row.id} disabled={adding}
          onChange={e => { select(e.target.value); fail(undefined); }}>
          {rows.map((r,i) => <option key={r.id} value={r.id}>{i+1}. {r.name}（{r.shortName}）</option>)}
        </select></label> : <p>奏法はまだありません。</p>}
        <button className="mini-btn" disabled={full || adding} ref={addButton} onClick={() => {
          fail(undefined);
          add(true);
          requestAnimationFrame(() => name.current?.focus());
        }}>奏法を追加</button>
        {(adding || row) && <form noValidate key={JSON.stringify([revision, editing?.id, reset])} onSubmit={e => {
          e.preventDefault();
          const form = e.currentTarget;
          const data = new FormData(form);
          const values: ArticulationValues = { name: String(data.get('name')).trim(), shortName: String(data.get('shortName')).trim() };
          for (const field of ['name', 'shortName'] as const) {
            const limit = field === 'name' ? 4096 : 32;
            if (!values[field] || values[field].length > limit || /\p{Cc}|\p{Cs}/u.test(values[field]))
              return fail({ field, message: (field === 'name' ? '名前' : '略称') + 'を1〜' + limit + '文字で入力してください。' });
          }
          for (const [field,label,min,max,step] of fields) {
            const input = form.elements.namedItem(field) as HTMLInputElement;
            if (!input.validity.valid || Object.is(input.valueAsNumber, -0))
              return fail({ field, message: label + 'は' + min + '〜' + max + (step === 1 ? 'の整数' : '') + 'で入力してください。' });
            if (input.value !== '') values[field] = input.valueAsNumber;
          }
          const result = actions.upsertArticulation({ trackId, mapId: map.id, values, ...(editing && { articulationId: editing.id }) });
          if (!result.ok) return fail({ field: '', message: result.message });
          select(result.articulationId);
          cancel();
          report(result, '奏法を保存しました。');
        }}>
          <strong>{adding ? '新しい奏法' : '奏法を編集中'}</strong>
          <label>奏法名<input ref={name} name="name" defaultValue={editing?.name} {...invalid('name')}/></label>
          <label>略称<input name="shortName" defaultValue={editing?.shortName} {...invalid('shortName')}/></label>
          {fields.map(([field,label,min,max,step]) => <label key={field}>{label}
            <input type="number" name={field} min={min} max={max} step={step} placeholder="未設定"
              defaultValue={editing?.[field]} {...invalid(field)}/>
          </label>)}
          {(editing?.keyswitchPitch !== undefined || editing?.ccNumber !== undefined) && <details>
            <summary>MIDI 詳細</summary>
            {editing.keyswitchPitch !== undefined && <p>キースイッチ {editing.keyswitchPitch}</p>}
            {editing.ccNumber !== undefined && <p>CC {editing.ccNumber} 値 {editing.ccValue}</p>}
          </details>}
          <button className="mini-btn">適用</button>
          <button type="button" className="mini-btn" onClick={cancel}>キャンセル</button>
        </form>}
        {editing && <button className="mini-btn" onClick={() => ask('row')}>奏法を削除</button>}
        <button className="mini-btn" onClick={() => ask('map')}>マップを削除</button>
      </>}
      {full && <p>{map ? '奏法' : 'マップ'}は128件までです。</p>}
    </fieldset>
    {busy && <p role="status">{busyMessage}</p>}
    {error ? <p role="alert" id={id}>{error.message}</p> : notice}
    {map && confirm && <Dialog title={title} onClose={() => ask(undefined)}>
      <p>「{confirm === 'map' ? map.name : row?.name}」を削除すると、クリップ、保存版、テイク、ループの音から該当する奏法が外れます。音とほかの表現は残ります。</p>
      <div className="track-management__actions">
        <button data-modal-initial-focus onClick={() => ask(undefined)}>キャンセル</button>
        <button disabled={busy} onClick={() => {
          ask(undefined);
          const target = { trackId, mapId: map.id };
          const result = confirm === 'map' ? actions.deleteExpressionMap(target)
            : actions.deleteArticulation({ ...target, articulationId: row!.id });
          if (!result.ok) return fail({ field: '', message: result.message });
          const index = row ? rows.indexOf(row) : -1;
          select((rows[index+1] ?? rows[index-1])?.id ?? '');
          cancel();
          report(result, '削除しました。' + result.clearedCount + '音の設定を解除しました。');
        }}>{title}</button>
      </div>
    </Dialog>}
  </details>;
}
