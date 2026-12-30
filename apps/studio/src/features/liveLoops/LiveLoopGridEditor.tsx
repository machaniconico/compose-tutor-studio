import { memo, useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react';
import {
  type LaunchQuantize,
  type LiveLoopCell,
  type LiveLoopScene,
  type Project,
  type Track,
} from '@cts/project-model';
import { useStore } from '../../state/store';
import { liveLoopSession, loopBlockReason } from '../../state/liveLoopSession';
import * as edit from '../../state/v16EditorActions';
import { Dialog } from '../common/Dialog';
import './liveLoopGrid.css';

const timing: Record<LaunchQuantize, string> = {
  none: 'すぐ',
  beat: '次の拍',
  'half-bar': '半小節ごと',
  bar: '次の小節',
  'two-bars': '2小節ごと',
};
const options = Object.entries(timing).map(([q, label]) => (
  <option key={q} value={q}>
    {label}
  </option>
));
const format = (beat: number) => Number(beat.toFixed(3));
type Slot = { scene: LiveLoopScene; track?: Track; cell?: LiveLoopCell };
type Result = { ok: true } | { ok: false; message: string };

function Settings({
  project,
  slot,
  close,
}: {
  project: Project;
  slot: Slot | null;
  close: (restore?: boolean) => void;
}) {
  const { scenes, defaultLaunchQuantize } = project.liveLoopGrid;
  const { scene, track, cell } = slot ?? {};
  const selected = useStore((s) => s.editor.selectedClipId);
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [destination, setDestination] = useState(scenes.find((s) => s !== scene)?.id ?? '');
  const [source, setSource] = useState('');
  const index = scenes.findIndex((s) => s === scene);
  const busy = useStore(loopBlockReason);
  const report = useRef<HTMLParagraphElement>(null);
  function apply(result: Result) {
    if (result.ok) close(true);
    else {
      setError(result.message);
      requestAnimationFrame(() => report.current?.focus());
    }
  }
  const assets = track?.type === 'audio' ? project.audioAssets.filter((a) => a.availability === 'ready') : [];
  const clips = track?.clips ?? [];
  const sources = [
    ...clips.map((c, i) => ({
      key: 'c' + c.id,
      label: 'クリップ' + (i + 1) + '（' + format(c.startBeat) + '拍から）',
    })),
    ...assets.map((a) => ({ key: 'a' + a.id, label: a.originalName })),
  ];
  const choice = source || sources.find((s) => s.key === 'c' + selected)?.key || sources[0]?.key;
  const title = !scene ? '再生タイミング' : track ? track.name + ' / ' + scene.name : scene.name + ' の設定';
  return (
    <Dialog title={title} className="loops-panel" onClose={() => close()}>
      <p role="alert" tabIndex={-1} ref={report}>
        {busy || error}
      </p>
      <fieldset disabled={!!busy}>
        {!track ? (
          <>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const data = new FormData(e.currentTarget);
                const q = data.get('q') as LaunchQuantize;
                apply(
                  scene
                    ? edit.updateLiveLoopScene(scene.id, {
                        name: String(data.get('name')),
                        launchQuantize: q,
                        color: String(data.get('color')) || null,
                      })
                    : edit.setLiveLoopDefault(q),
                );
              }}
            >
              {scene && (
                <>
                  <label>
                    シーン名
                    <input name="name" required defaultValue={scene.name} data-modal-initial-focus />
                  </label>
                  <label>
                    色（#RRGGBB）
                    <input
                      name="color"
                      pattern="#([a-fA-F0-9]{3,4}|[a-fA-F0-9]{6}|[a-fA-F0-9]{8})"
                      defaultValue={scene.color}
                    />
                  </label>
                </>
              )}
              <label>
                {scene ? '再生タイミング' : '新しいシーンの初期設定'}
                <select name="q" defaultValue={scene?.launchQuantize ?? defaultLaunchQuantize}>
                  {options}
                </select>
              </label>
              <p>
                拍は拍子の分母の音符です。半小節は各小節の頭と中央、2小節ごとは1・3・5小節目の頭に合わせます。再生の準備が間に合う最初の位置から始まります。
              </p>
              <button className="is-active">設定を保存</button>
            </form>
            {scene && (
              <div>
                <button
                  disabled={!index}
                  onClick={() => apply(edit.reorderLiveLoopScene(scene.id, index - 1))}
                >
                  左へ移動
                </button>
                <button
                  disabled={index === scenes.length - 1}
                  onClick={() => apply(edit.reorderLiveLoopScene(scene.id, index + 1))}
                >
                  右へ移動
                </button>
                <button onClick={() => apply(edit.deleteLiveLoopScene(scene.id))}>シーンを削除</button>
              </div>
            )}
          </>
        ) : (
          scene && (
            <>
              {cell && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    const data = new FormData(e.currentTarget);
                    const audio =
                      'audioAssetId' in cell
                        ? Object.fromEntries(audioFields.map(([name]) => [name, Number(data.get(name))]))
                        : {};
                    apply(
                      edit.updateLiveLoopCell(cell.id, {
                        loop: data.has('loop'),
                        lengthBeats: Number(data.get('length')),
                        launchQuantize: (data.get('q') || null) as LaunchQuantize | null,
                        ...audio,
                      }),
                    );
                  }}
                >
                  <label>
                    再生タイミング
                    <select name="q" data-modal-initial-focus defaultValue={cell.launchQuantize ?? ''}>
                      <option value="">シーンと同じ（{timing[scene.launchQuantize]}）</option>
                      {options}
                    </select>
                  </label>
                  <label>
                    長さ（四分音符の拍数）
                    <input
                      required
                      name="length"
                      type="number"
                      step="any"
                      min={1 / 960}
                      max={Math.min(8192, project.lengthBeats)}
                      defaultValue={cell.lengthBeats}
                    />
                  </label>
                  <label>
                    繰り返す
                    <input type="checkbox" name="loop" defaultChecked={cell.loop} />
                  </label>
                  {'audioAssetId' in cell &&
                    audioFields.map(([name, label]) => (
                      <label key={name}>
                        {label}
                        <input
                          type="number"
                          step={name === 'gainDb' ? 'any' : 1}
                          min={name === 'gainDb' ? undefined : 0}
                          name={name}
                          required
                          defaultValue={cell[name]}
                        />
                      </label>
                    ))}
                  <button className="is-active">設定を保存</button>
                </form>
              )}
              {sources.length ? (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!choice) return;
                    if (cell && !confirm) return setConfirm(true);
                    const dest = { sceneId: scene.id, replaceId: cell?.id };
                    apply(
                      choice.startsWith('a')
                        ? edit.addLiveLoopAudio({
                            ...dest,
                            trackId: track.id,
                            audioAssetId: choice.slice(1),
                            lengthBeats: Math.min(4, project.lengthBeats),
                          })
                        : edit.copyClipToLiveLoop({ ...dest, clipId: choice.slice(1) }),
                    );
                  }}
                >
                  <label>
                    コピー元
                    <select
                      data-modal-initial-focus={!cell || undefined}
                      value={choice}
                      onChange={(e) => {
                        setSource(e.target.value);
                        setConfirm(false);
                      }}
                    >
                      {sources.map((s) => (
                        <option key={s.key} value={s.key}>
                          {s.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button>
                    {!cell ? 'セルに追加' : confirm ? '今の内容を消して置き換える' : 'セルを置き換える'}
                  </button>
                </form>
              ) : (
                <p>
                  {track.type === 'audio'
                    ? '音声素材を読み込んでください。'
                    : 'アレンジでこのトラックにクリップを作ってください。'}
                </p>
              )}
              {cell && (
                <div>
                  {destination && (
                    <>
                      <label>
                        コピー・移動先
                        <select value={destination} onChange={(e) => setDestination(e.target.value)}>
                          {scenes
                            .filter((s) => s !== scene)
                            .map((s) => (
                              <option key={s.id} value={s.id}>
                                {s.name}
                              </option>
                            ))}
                        </select>
                      </label>
                      <button onClick={() => apply(edit.duplicateLiveLoopCell(cell.id, destination))}>
                        コピー
                      </button>
                      <button onClick={() => apply(edit.moveLiveLoopCell(cell.id, destination))}>移動</button>
                    </>
                  )}
                  <button onClick={() => apply(edit.deleteLiveLoopCell(cell.id))}>セルを削除</button>
                </div>
              )}
            </>
          )
        )}
      </fieldset>
    </Dialog>
  );
}
const audioFields = [
  ['sourceStartFrame', '開始フレーム'],
  ['sourceFrameCount', 'フレーム数'],
  ['fadeInFrames', 'フェードイン（フレーム）'],
  ['fadeOutFrames', 'フェードアウト（フレーム）'],
  ['gainDb', '音量（dB）'],
] as const;

function useLoops() {
  const session = liveLoopSession();
  return useSyncExternalStore(session.subscribe, session.getSnapshot);
}

const Matrix = memo(function Matrix({
  project,
  settings,
  playing,
  queued,
  blocked,
}: {
  project: Project;
  settings: (s: Slot) => void;
  playing: ReturnType<typeof useLoops>['playingCells'];
  queued: ReturnType<typeof useLoops>['launchQueue'];
  blocked: boolean;
}) {
  const { scenes, cells } = project.liveLoopGrid;
  const session = liveLoopSession();
  const issues = useStore((s) => s.audioAssetIssues);
  const tracks = project.tracks.filter((t) => t.type !== 'bus' && t.type !== 'master');
  const [cursor, setCursor] = useState<[number, number]>([0, 0]);
  const row = Math.min(cursor[0], tracks.length),
    col = Math.min(cursor[1], scenes.length - 1);
  const bySlot = useMemo(
    () => new Map(cells.map((c) => [JSON.stringify([c.trackId, c.sceneId]), c])),
    [cells],
  );
  function keys(e: KeyboardEvent<HTMLButtonElement>, r: number, c: number, slot: Slot) {
    e.stopPropagation();
    if (e.key === 'F2') {
      e.preventDefault();
      settings(slot);
      return;
    }
    if (e.key === 'Delete' && slot.track) {
      e.preventDefault();
      session.stopTrack(slot.track.id);
      return;
    }
    const delta: Record<string, number[]> = {
      ArrowUp: [-1, 0],
      ArrowDown: [1, 0],
      ArrowLeft: [0, -1],
      ArrowRight: [0, 1],
      Home: [0, -c],
      End: [0, scenes.length - 1 - c],
    };
    const step = delta[e.key];
    if (!step) return;
    e.preventDefault();
    const next = document.getElementById('loop-' + (r + step[0]!) + '-' + (c + step[1]!));
    next?.focus({ preventScroll: true });
    next?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  function pad(r: number, c: number, slot: Slot) {
    const { track, scene, cell } = slot;
    const name = (track ? track.name + '、' : '') + scene.name;
    const pending = cell && queued.find((e) => e.cellId === cell.id);
    const active = cell && playing.some((e) => e.cellId === cell.id);
    const stopping = active && queued.find((e) => !e.cellId && e.trackId === track?.id);
    const missing = cell && 'audioAssetId' in cell && (!cell.sourceFrameCount || !!issues[cell.audioAssetId]);
    const label = !track
      ? 'まとめて再生'
      : !cell
        ? '＋ 音を追加'
        : pending
          ? '再生待ち ' + format(pending.beat) + '拍'
          : stopping
            ? '停止待ち ' + format(stopping.beat) + '拍'
            : active
              ? '再生中'
              : timing[cell.launchQuantize ?? scene.launchQuantize] + 'から再生';
    const disabled = blocked && (!track || !!cell);
    return (
      <div className="loop-pad">
        <button
          id={'loop-' + r + '-' + c}
          tabIndex={r === row && c === col ? 0 : -1}
          aria-keyshortcuts="F2"
          aria-disabled={disabled}
          title={name}
          aria-label={name + '、' + label + (missing ? '、音声なし' : '')}
          data-playing={active}
          data-pending={!!pending}
          onFocus={() => setCursor([r, c])}
          onKeyDown={(e) => keys(e, r, c, slot)}
          onClick={() => {
            if (!disabled) {
              if (track && !cell) settings(slot);
              else void session.launch(cell ? 'cell' : 'scene', cell?.id ?? scene.id);
            }
          }}
        >
          {!track ? (
            <strong style={{ borderLeftColor: scene.color }}>{scene.name}</strong>
          ) : cell ? (
            <strong>
              {missing ? '音声なし' : format(cell.lengthBeats) + '拍 ' + (cell.loop ? '反復' : '1回')}
            </strong>
          ) : null}
          {label}
        </button>
        <button
          tabIndex={-1}
          aria-label={name + ' の設定'}
          title="設定（F2）"
          onClick={() => {
            setCursor([r, c]);
            settings(slot);
          }}
        >
          設定
        </button>
      </div>
    );
  }
  return (
    <div className="loop-scroll">
      <table aria-label="ループ演奏" role="grid">
        <thead>
          <tr>
            <th scope="col">トラック</th>
            {scenes.map((scene, c) => (
              <th key={scene.id} scope="col">
                {pad(0, c, { scene })}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {tracks.map((track, r) => (
            <tr key={track.id}>
              <th scope="row">
                <strong title={track.name}>{track.name}</strong>
                {playing.concat(queued).some((e) => e.trackId === track.id) && (
                  <button
                    tabIndex={-1}
                    aria-label={track.name + ' を停止'}
                    onClick={() => session.stopTrack(track.id)}
                  >
                    停止
                  </button>
                )}
              </th>
              {scenes.map((scene, c) => (
                <td key={scene.id}>
                  {pad(r + 1, c, { track, scene, cell: bySlot.get(JSON.stringify([track.id, scene.id])) })}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
});

export function LiveLoopGridEditor() {
  const project = useStore((s) => s.project);
  const blocked = useStore(loopBlockReason);
  const { scenes, cells } = project.liveLoopGrid;
  const session = liveLoopSession();
  const { take, stale, armed, running, playhead, message, playingCells, launchQueue, loading } = useLoops();
  const [slot, setSlot] = useState<Slot | null | undefined>();
  const [error, setError] = useState('');
  const root = useRef<HTMLElement>(null);
  const add = useRef<HTMLButtonElement>(null);
  useEffect(() => () => session.stop(), [session]);
  useEffect(() => {
    setSlot(undefined);
    setError('');
  }, [project]);
  const ranges = useMemo(
    () =>
      take?.spans
        .map(
          (span) =>
            take.project.tracks.find((t) => t.id === span.trackId)?.name +
            ' ' +
            format(span.startBeat) +
            '〜' +
            format(span.endBeat) +
            '拍',
        )
        .join('、'),
    [take],
  );
  function close(restore = false) {
    setSlot(undefined);
    if (restore)
      requestAnimationFrame(() => {
        const target =
          root.current?.querySelector<HTMLButtonElement>('table button[tabindex="0"]') ?? add.current;
        target?.focus();
        target?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      });
  }
  return (
    <section
      onKeyDown={(e) => {
        if (e.key === ' ') e.stopPropagation();
        if (e.key === 'Escape' && slot !== undefined && !e.nativeEvent.isComposing) {
          e.stopPropagation();
          close();
        }
      }}
      ref={root}
      className="loops"
      aria-label="ループ演奏の操作"
    >
      <div className="loop-tools">
        <button
          ref={add}
          disabled={!!blocked || scenes.length >= 64}
          className={!scenes.length ? 'is-active' : ''}
          onClick={() => {
            const result = edit.addLiveLoopScene({ name: 'シーン ' + (scenes.length + 1) });
            if (!result.ok) setError(result.message);
          }}
        >
          シーンを追加
        </button>
        <button aria-label="再生タイミング" onClick={() => setSlot(null)}>
          {timing[project.liveLoopGrid.defaultLaunchQuantize]}
        </button>
        <button
          disabled={!!blocked || !!take || !cells.length}
          aria-pressed={armed}
          className={armed ? 'is-active' : ''}
          onClick={() => (armed ? session.finish() : session.arm())}
        >
          {armed ? '記録を終了' : '演奏を記録'}
        </button>
        <button disabled={!running && !armed} onClick={session.stop}>
          全停止
        </button>
        <span>{running ? playhead.toFixed(2) + '拍' : '停止中'}</span>
        {take && (
          <>
            <button
              className="is-active"
              disabled={running || !!blocked || stale}
              onClick={() => {
                const result = edit.commitLiveLoops(take);
                if (!result.ok) setError(result.message);
              }}
            >
              曲に配置
            </button>
            <button
              onClick={() => {
                session.discard(take);
                setError('');
                requestAnimationFrame(() => add.current?.focus());
              }}
            >
              記録を破棄
            </button>
          </>
        )}
      </div>
      {take && (
        <div className="loop-preview" tabIndex={0}>
          配置先　{ranges}
          {running ? '（全停止してから配置）' : ''}
        </div>
      )}
      <div role="status" aria-live="polite">
        {running && (
          <span className="visually-hidden">
            再生待ち {launchQueue.length}件、再生中 {playingCells.length}件。
          </span>
        )}
        {blocked ||
          error ||
          (loading ? '音声を準備中…' : message) ||
          (!scenes.length
            ? 'シーンを追加して、曲のクリップや音声を並べましょう。'
            : !cells.length
              ? '「音を追加」で同じトラックのクリップをコピーします。'
              : '矢印で移動　F2 で設定　Delete でトラック停止')}
      </div>
      {(scenes.length >= 64 || cells.length >= 512) && (
        <div>上限です（64シーン、512セル）。不要な項目を削除してください。</div>
      )}
      {!!scenes.length && (
        <Matrix
          project={project}
          settings={setSlot}
          playing={playingCells}
          queued={launchQueue}
          blocked={!!blocked}
        />
      )}
      {slot !== undefined && <Settings project={project} slot={slot} close={close} />}
    </section>
  );
}
