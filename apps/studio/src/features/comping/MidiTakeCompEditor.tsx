import { memo, useEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import { compileMusicalTime, flattenMidiTakeFolder, type MidiTake, type MidiTakeFolder } from '@cts/project-model';
import { consumeMidiFocus, useStore } from '../../state/store';
import * as edit from '../../state/v16EditorActions';
import { beatAsBarNumber } from '../arranger/AudioClipEditor';
import { Dialog } from '../common/Dialog';

const beat = (value: number) => Number(value.toFixed(6));
const parse = (value: string) => value.trim() ? Number(value) : NaN;

// A single path per take, even when thousands of events share a pixel.
const Marks = memo(function Marks({ take, length }: { take: MidiTake; length: number }) {
  const points = new Set<number>();
  for (const event of 'notes' in take ? take.notes : take.drumEvents)
    points.add(Math.floor(2048 * ('beat' in event ? event.beat : event.startBeat) / length));
  return <svg aria-hidden="true" viewBox="0 0 2048 24" preserveAspectRatio="none">
    <path stroke="currentColor" strokeWidth="2" vectorEffect="non-scaling-stroke"
      d={Array.from(points, x => `M${x} 4v16`).join(' ')} />
  </svg>;
});

type Drag = {
  pointer: number; x: number; rect: DOMRect; anchor: number; current: number;
  boundary?: number; snapshot: edit.MidiSnapshot;
};
type Confirmation = { snapshot: edit.MidiSnapshot; count?: number };
type Outcome = { ok: true; changed: boolean } | { ok: false; message: string };

export function MidiTakeCompEditor({ folder }: { folder: MidiTakeFolder }) {
  const project = useStore(s => s.project);
  const activation = useStore(s => s.saveState.activationId);
  const request = useStore(s => s.editor.midiFocus);
  const blocked = useStore(edit.midiBlockReason);
  const { id: folderId, lengthBeats: length, takes, compSegments: segments } = folder;
  const [expanded, setExpanded] = useState(false);
  const [selected, setSelected] = useState(request?.takeId ?? segments[0]!.takeId);
  const take = takes.find(t => t.id === selected) ?? takes[0]!;
  const takeId = take.id;
  const snapshot = { project, activation, takeId };
  const target = { folderId, takeId };
  const [range, setRange] = useState(['0', String(length)]);
  const [boundary, setBoundary] = useState(1);
  const [offset, setOffset] = useState<string>();
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const [error, setError] = useState('');
  const [invalid, setInvalid] = useState<'range' | 'position'>();
  const [status, setStatus] = useState('');
  const finish = useRef<HTMLDivElement>(null);
  const rows = useRef(new Map<string, HTMLButtonElement>());
  const drag = useRef<Drag | null>(null);
  const [preview, setPreview] = useState<Drag>();
  const track = project.tracks.find(t => t.id === folder.trackId)!;
  const time = useMemo(() => compileMusicalTime(project), [project]);
  const absolute = (at: number) => beat(beatAsBarNumber(time, folder.startBeat + at));
  const percent = (at: number) => 100 * at / length + '%';
  const used = new Set(segments.map(s => s.takeId));
  const reason = used.has(takeId) ? '仕上がりに使っているテイクは削除できません。'
    : takes.length <= 2 ? 'テイクを2件以上残してください。' : '';
  const names = new Map(takes.map(t => [t.id, t.name]));
  const position = segments[boundary]?.offsetBeats;
  const format = (start: number, end: number) => `${beat(start)}〜${beat(end)}拍`;

  function cancelDrag() {
    drag.current = null;
    setPreview(undefined);
  }
  function reset() {
    cancelDrag();
    setRange(['0', String(length)]);
    setOffset(undefined);
    setInvalid(undefined);
    setError('');
  }
  useEffect(() => {
    const conflict = !!drag.current;
    reset();
    if (conflict) setError(edit.staleMidiEdit);
    setBoundary(i => segments[i] ? i : 1);
    setStatus(request?.message ?? '');
    if (request?.folderId === folderId) {
      if (request.takeId) setSelected(request.takeId);
      consumeMidiFocus(request, request.takeId ? rows.current.get(request.takeId) ?? finish.current : finish.current);
    }
  }, [project, request]);
  useEffect(() => { if (blocked) cancelDrag(); }, [blocked]);

  function report(result: Outcome, field?: typeof invalid) {
    setInvalid(result.ok ? undefined : field);
    setError(result.ok ? '' : result.message);
    setStatus(result.ok && !result.changed ? 'すでにこの仕上がりです。' : '');
  }
  function move(index: number, value: number, source: edit.MidiSnapshot) {
    report(edit.moveMidiCompBoundary({ folderId, leftSegmentId: segments[index - 1]!.id,
      rightSegmentId: segments[index]!.id, offsetBeats: value }, source), 'position');
  }
  function paint(startBeat: number, endBeat: number, source: edit.MidiSnapshot) {
    report(edit.paintMidiCompRange({ folderId, takeId: source.takeId!, startBeat, endBeat }, source), 'range');
  }
  function pointerBeat(rect: DOMRect, x: number) {
    const raw = Math.max(0, Math.min(length, (x - rect.left) * length / rect.width));
    if (raw === 0 || raw === length) return raw;
    const near = Math.round(raw * 4) / 4;
    return Math.abs(near - raw) <= Math.min(.03, 3 * length / rect.width) && near <= length ? near : raw;
  }
  function begin(e: PointerEvent<HTMLElement>, id: string, index?: number) {
    if (blocked || drag.current || e.button !== 0) return;
    const lane = index ? e.currentTarget.closest('.take-comp__row-track')! : e.currentTarget;
    const rect = lane.getBoundingClientRect();
    if (!rect.width) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    if (index) {
      setBoundary(index);
      setOffset(undefined);
      finish.current?.focus({ preventScroll: true });
    } else {
      setSelected(id);
      rows.current.get(id)?.focus({ preventScroll: true });
    }
    const anchor = index ? segments[index]!.offsetBeats : pointerBeat(rect, e.clientX);
    drag.current = { pointer: e.pointerId, x: e.clientX, rect, anchor, current: anchor,
      snapshot: { ...snapshot, takeId: id }, boundary: index };
  }
  function update(e: PointerEvent, commit: boolean) {
    const d = drag.current;
    if (!d || d.pointer !== e.pointerId) return;
    if (commit) cancelDrag();
    if (Math.abs(e.clientX - d.x) < 6) { setPreview(undefined); return; }
    const current = pointerBeat(d.rect, d.boundary
      ? d.rect.left + d.anchor * d.rect.width / length + e.clientX - d.x : e.clientX);
    if (!commit) { setPreview({ ...d, current }); return; }
    if (d.boundary) move(d.boundary, current, d.snapshot);
    else paint(Math.min(d.anchor, current), Math.max(d.anchor, current), d.snapshot);
  }
  function numberField(label: string, value: string, change: (v: string) => void, field: typeof invalid) {
    return <label>{label}（拍）
      <input type="number" step="any" value={value} aria-invalid={field === invalid}
        aria-describedby={field === invalid ? 'midi-comp-error' : undefined}
        onChange={e => change(e.target.value)} onKeyDown={e => {
          if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
          e.preventDefault();
          change(String(Math.min(length, Math.max(0, Number(value) + (e.key === 'ArrowUp' ? .25 : -.25)))));
        }} />
    </label>;
  }
  const stale = confirmation && confirmation.snapshot.project !== project;
  return <section className="take-comp midi-comp" aria-label="MIDIテイク編集"
    onKeyDown={e => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement ||
          e.key === ' ' || e.key === 'Enter' || e.key === 'Escape') e.stopPropagation();
      if (e.key === 'Escape') { e.preventDefault(); reset(); setStatus('編集を取り消しました。'); }
    }}
    onPointerMove={e => update(e, false)} onPointerUp={e => update(e, true)}
    onPointerCancel={e => { if (drag.current?.pointer === e.pointerId) cancelDrag(); }}
    onLostPointerCapture={e => { if (drag.current?.pointer === e.pointerId) cancelDrag(); }}>
    <header className="take-comp__header">
      <div><h3>{track.name}のテイク編集</h3>
        <p>曲の{absolute(0)}〜{absolute(length)}小節（0から） · 先頭から{length}拍分</p>
      </div>
      <button onClick={() => useStore.getState().selectTakeFolder(null)}>フォルダー一覧へ</button>
    </header>
    {blocked && <div role="status">{blocked}</div>}
    <div className="take-comp__timeline-scroll">
      <div className="midi-comp__timeline" style={{ minWidth: Math.min(length * 30, 16384) }}>
        <div className="midi-comp__row" ref={finish} role="group" aria-label="仕上がり" tabIndex={0}>
          <strong>仕上がり</strong>
          <div className="take-comp__row-track">
            {segments.map((s,i) => {
              const label = names.get(s.takeId) + ' ' + format(s.offsetBeats, s.offsetBeats + s.lengthBeats);
              return <span key={s.id}>
                <span className="take-comp__finish-segment" title={label}
                  style={{ left: percent(s.offsetBeats), width: percent(s.lengthBeats) }}>{label}</span>
                {i > 0 && <span className="midi-comp__handle" aria-hidden="true" title="切り替え位置"
                  style={{ left: percent(s.offsetBeats) }} onPointerDown={e => begin(e, takeId, i)} />}
              </span>;
            })}
            {preview?.boundary && <span className="midi-comp__handle is-moving" style={{ left: percent(preview.current) }} />}
          </div>
        </div>
        <div className="midi-comp__list" role="group" aria-label="テイク一覧">
          {takes.map((item, i) => {
            const active = item.id === takeId;
            const silent = !('notes' in item ? item.notes.length : item.drumEvents.some(d => d.probability !== 0));
            return <button key={item.id} className="midi-comp__row" aria-pressed={active} tabIndex={active ? 0 : -1}
              ref={node => { if (node) rows.current.set(item.id, node); else rows.current.delete(item.id); }}
              onClick={() => setSelected(item.id)} onKeyDown={e => {
                const index = { ArrowUp: i-1, ArrowDown: i+1, Home: 0, End: takes.length-1 }[e.key];
                if (index === undefined) return;
                e.preventDefault();
                const next = takes[index];
                if (next) { setSelected(next.id); rows.current.get(next.id)?.focus(); }
              }}>
              <span title={item.name}>{item.name}<small>{used.has(item.id) ? '採用中' : '未採用'}{silent && ' · 音なし'}</small></span>
              <span className="take-comp__take-lane" onPointerDown={e => begin(e, item.id)}>
                <Marks take={item} length={length} />
                {active && preview && !preview.boundary && <span className="take-comp__drag-preview"
                  style={{ left: percent(Math.min(preview.anchor, preview.current)), width: percent(Math.abs(preview.current-preview.anchor)) }} />}
              </span>
            </button>;
          })}
        </div>
      </div>
    </div>
    <details className="midi-comp__summary" onToggle={e => setExpanded(e.currentTarget.open)}>
      <summary>仕上がりの範囲を確認（{segments.length}区間）</summary>
      <ol>{expanded && segments.map(s => <li key={s.id}>
        {names.get(s.takeId)} · {format(s.offsetBeats, s.offsetBeats + s.lengthBeats)}
        （曲の{absolute(s.offsetBeats)}〜{absolute(s.offsetBeats + s.lengthBeats)}小節）
      </li>)}</ol>
    </details>
    <div role="status">{preview ? preview.boundary ? `切り替え位置 ${beat(preview.current)}拍`
      : format(Math.min(preview.anchor,preview.current), Math.max(preview.anchor,preview.current)) : status}</div>
    {error && <div role="alert" id="midi-comp-error">{error}</div>}
    <fieldset disabled={!!blocked}>
      <legend>{take.name} · 先頭を0拍として入力するか、行をドラッグしてください。</legend>
      <form noValidate onSubmit={e => { e.preventDefault(); paint(parse(range[0]!), parse(range[1]!), snapshot); }}>
        {numberField('開始', range[0]!, v => setRange([v, range[1]!]), 'range')}
        {numberField('終了', range[1]!, v => setRange([range[0]!, v]), 'range')}
        <button className="take-comp__primary">選んだ範囲で使う</button>
        <button type="button" onClick={() => report(edit.selectMidiTake(target, snapshot))}>このテイクを全部使う</button>
      </form>
      {position !== undefined && <form noValidate onSubmit={e => { e.preventDefault(); move(boundary, parse(offset ?? String(position)), snapshot); }}>
        <label>切り替える場所<select value={boundary} onChange={e => { setBoundary(Number(e.target.value)); setOffset(undefined); }}>
          {segments.slice(1).map((s,i) => <option key={s.id} value={i+1}>{beat(s.offsetBeats)}拍 · {names.get(segments[i]!.takeId)} → {names.get(s.takeId)}</option>)}
        </select></label>
        {numberField('切り替え位置', offset ?? String(position), setOffset, 'position')}
        <button>切り替え位置を変更</button>
      </form>}
      <div>
        <button onClick={() => report(edit.duplicateMidiTake(target, snapshot))}>テイクを複製</button>
        <button disabled={!!reason} aria-describedby="midi-delete-reason"
          onClick={() => report(edit.deleteUnusedMidiTake(target, snapshot))}>使っていないテイクを削除</button>
        <span id="midi-delete-reason">{reason}</span>
      </div>
      <div>
        <button onClick={() => {
          const result = flattenMidiTakeFolder(project, { folderId });
          if (result.ok) setConfirmation({ snapshot, count: result.clipIds.length });
          else setError(result.error.message + ' 元のテイクは残っています。');
        }}>通常のクリップに戻す</button>
        <button onClick={() => setConfirmation({ snapshot })}>テイクフォルダを削除</button>
      </div>
    </fieldset>
    {confirmation && <Dialog title={confirmation.count ? '通常のクリップに戻す' : 'テイクフォルダを削除'}
      onClose={() => setConfirmation(undefined)}>
      <p>{track.name}の{format(folder.startBeat,folder.startBeat+length)}。
        {confirmation.count ? `仕上がりを${confirmation.count}件のクリップに置き換えます。` : `${takes.length}件のテイクをすべて削除します。`}
        「元に戻す」で復元できます。</p>
      {stale && <p role="alert">{edit.staleMidiEdit}</p>}
      {blocked && <p role="status">{blocked}</p>}
      <button data-modal-initial-focus onClick={() => setConfirmation(undefined)}>キャンセル</button>
      <button disabled={!!blocked || stale} onClick={() => {
        report((confirmation.count ? edit.flattenMidiTakeFolder : edit.deleteMidiTakeFolder)({ folderId }, confirmation.snapshot));
        setConfirmation(undefined);
      }}>{confirmation.count ? 'クリップに戻す' : 'すべて削除する'}</button>
    </Dialog>}
  </section>;
}
