import { useEffect, useId, useRef, useState } from 'react';
import { createTrackSampler, validateSamplerFields, type Track, type TrackSampler } from '@cts/project-model';
import { previewSampler, stopPreview } from '../../audio/livePreview';
import { setStudioTrackSampler } from '../../state/trackActions';
import { useStore } from '../../state/store';
import { audioAssetPresentationStatus } from '../audioTrack/audioAssetPresentation';

// Fit the inactive loop for validation and playback without changing the typed draft.
function fitInactiveLoop(draft: TrackSampler): TrackSampler {
  if (draft.loop.enabled) return draft;
  const startFrame = Math.max(draft.trimStartFrame, draft.loop.startFrame);
  const endFrame = Math.min(draft.trimEndFrame, draft.loop.endFrame);
  const loop = startFrame < endFrame ? { enabled: false, startFrame, endFrame }
    : { enabled: false, startFrame: draft.trimStartFrame, endFrame: draft.trimEndFrame };
  return { ...draft, loop };
}

export function TrackSamplerEditor({ track, onApplied }: {
  track: Track;
  onApplied: (message: string, stopped: boolean) => void;
}) {
  const assets = useStore(s => s.project.audioAssets);
  const issues = useStore(s => s.audioAssetIssues);
  const busy = useStore(s => s.projectOperationBusy || s.audioRecordingOperationId !== null ||
    s.midiRecordingActive || s.automationRecording.passActive);
  const [draft, setDraft] = useState(track.sampler);
  const sound = draft && fitInactiveLoop(draft);
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState('');
  const select = useRef<HTMLSelectElement>(null);
  const pending = useRef(0);
  const errorId = useId();
  const asset = assets.find(a => a.id === draft?.audioAssetId);
  const status = audioAssetPresentationStatus(asset ?? null, asset ? issues[asset.id] ?? null : null);
  const invalid = new Set<string>();
  if (sound) validateSamplerFields(sound, asset, 'sound', path => invalid.add(path.slice(6)));
  const error = draft && status.problem ? status.label + '。別の素材を選んでください。'
    : invalid.size ? '数値を確認してください。終わりは開始より後にし、くり返しは使う範囲に収めてください。'
    : failure;

  function reset(value?: TrackSampler) {
    pending.current++;
    stopPreview();
    setLoading(false);
    setFailure('');
    setDraft(value);
  }
  useEffect(() => {
    setDraft(track.sampler);
    setFailure('');
    setLoading(false);
    return () => {
      pending.current++;
      stopPreview();
    };
  }, [track.sampler]);

  function apply(value: TrackSampler | null) {
    const result = setStudioTrackSampler(track.id, value);
    if (!result.ok) return setFailure('編集中の操作を終えてから、もう一度適用してください。');
    reset(value ?? undefined);
    onApplied(value ? '録音した音を適用しました。' : '内蔵音色に戻しました。', result.playbackStopped);
    if (!value) select.current?.focus();
  }

  async function audition() {
    if (loading || disabled || !sound) return;
    const token = ++pending.current;
    setLoading(true);
    setFailure('');
    try {
      await previewSampler(useStore.getState().project, sound, [sound.rootNote], 1, true);
    } catch {
      if (token === pending.current) setFailure('音を読み込めませんでした。素材を選び直すか、もう一度試してください。');
    } finally {
      if (token === pending.current) setLoading(false);
    }
  }

  function field(key: string, label: string, value: number, max: number,
    update: (n: number) => TrackSampler, step: number | 'any' = 1) {
    return <label key={key} className="track-inspector__preset">
      <span>{label}</span>
      <input type="number" min={0} max={max} step={step} required
        value={Number.isFinite(value) ? value : ''} aria-invalid={invalid.has(key)}
        aria-describedby={invalid.has(key) ? errorId : undefined}
        onChange={event => reset(update(event.currentTarget.valueAsNumber))} />
    </label>;
  }
  const frames = asset?.availability === 'ready' ? asset.frameCount : 0;
  const disabled = busy || !draft || status.problem || invalid.size > 0;
  return <form className="track-inspector__rename" aria-label="録音した音を使う"
    onSubmit={e => { e.preventDefault(); if (!disabled && !loading && sound) apply(sound); }}
    onKeyDown={e => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      reset(track.sampler);
      select.current?.focus();
    }}>
    <label className="track-inspector__preset">
      <span>録音した音を使う</span>
      <select ref={select} aria-label="音声素材" value={draft?.audioAssetId ?? ''}
        aria-invalid={!!draft && status.problem} aria-describedby={error ? errorId : undefined}
        disabled={busy || !assets.length} onChange={e => {
          const next = assets.find(a => a.id === e.target.value);
          reset(next?.availability === 'ready' ? createTrackSampler(next) : undefined);
        }}>
        <option value="">素材を選ぶ</option>
        {assets.map(a => <option key={a.id} value={a.id} disabled={a.availability !== 'ready'}>
          {a.availability === 'ready' ? a.originalName : '利用できない素材'}
        </option>)}
      </select>
    </label>
    {draft && asset?.availability === 'ready' && <small className="track-inspector__help">
      {track.sampler?.audioAssetId === draft.audioAssetId ? '使用中' : '適用すると音色が変わります。'} {asset.originalName}
    </small>}
    {!assets.length && <p className="track-inspector__help">素材がありません。録音するか、音声ファイルを追加してください。</p>}
    {error && <p role="alert" id={errorId} className="track-inspector__status is-error">{error}</p>}
    {assets.length > 0 && assets.every(a => a.availability !== 'ready') &&
      <p className="track-inspector__help">利用できる素材がありません。音声を追加してください。</p>}
    {loading && <p role="status" className="track-inspector__help">音を読み込んでいます…</p>}
    <div className="track-inspector__operations">
      <button type="submit" disabled={disabled || loading}>適用</button>
      <button type="button" disabled={disabled} aria-disabled={disabled || loading} onClick={audition}>試聴</button>
    </div>
    {track.sampler && <button type="button" disabled={busy} onClick={() => apply(null)}>解除して内蔵音色に戻す</button>}
    {draft && sound && <details className="track-inspector__macros">
      <summary>詳細設定</summary>
      <p className="track-inspector__help">元の速さで鳴る鍵盤を選びます。60 は中央のドです。</p>
      {field('rootNote', '元の音の高さ', draft.rootNote, 127, rootNote => ({ ...draft, rootNote }))}
      {field('gain', '音量（倍）', draft.gain, 2, gain => ({ ...draft, gain }), 'any')}
      <p className="track-inspector__help">使う範囲をフレームで指定します。素材の終わりは {frames} です。</p>
      {field('trimStartFrame', '開始フレーム', draft.trimStartFrame, frames - 1, trimStartFrame =>
        ({ ...draft, trimStartFrame }))}
      {field('trimEndFrame', '終了フレーム', draft.trimEndFrame, frames, trimEndFrame =>
        ({ ...draft, trimEndFrame }))}
      <label className="track-inspector__repeat"><input type="checkbox" checked={draft.loop.enabled} onChange={e =>
        reset({ ...draft, loop: { ...sound.loop, enabled: e.target.checked } })} />鍵盤を押す間くり返す</label>
      {draft.loop.enabled && <>
        {field('loop.startFrame', 'くり返しの開始', draft.loop.startFrame, frames, startFrame =>
          ({ ...draft, loop: { ...draft.loop, startFrame } }))}
        {field('loop.endFrame', 'くり返しの終了', draft.loop.endFrame, frames, endFrame =>
          ({ ...draft, loop: { ...draft.loop, endFrame } }))}
      </>}
      <p className="track-inspector__help">音の立ち上がり・余韻を調整します。余韻を長くすると、ノートが終わったあとも音が残ります。</p>
      {([['attack', '立ち上がり（秒）'], ['decay', '音量が落ち着くまで（秒）'],
        ['sustain', '押している間の音量（0〜1）'], ['release', '余韻（秒）']] as const).map(([key, label]) =>
        field('envelope.' + key, label, draft.envelope[key], key === 'sustain' ? 1 : 10, n =>
          ({ ...draft, envelope: { ...draft.envelope, [key]: n } }), 'any'))}
    </details>}
  </form>;
}
