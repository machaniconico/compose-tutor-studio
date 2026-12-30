import type { LiveLoopSpan, LiveLoopTake } from '@cts/project-model';
import { startLiveLoopRuntime, type LiveLoopTransition } from '../audio/liveLoopRuntime';
import { useStore, type StoreState } from './store';
import { v15Busy } from './v15EditorActions';

export function loopBlockReason(s: StoreState) {
  if (s.transport.phase !== 'stopped') return '曲の再生を停止してください。';
  if (v15Busy(s) || s.localDataErase.phase !== 'idle') return '録音やほかの操作を終えてください。';
  return null;
}

const idle = {
  running: false,
  armed: false,
  playhead: 0,
  loading: 0,
  launchQueue: [] as readonly LiveLoopTransition[],
  playingCells: [] as readonly LiveLoopTransition[],
  take: null as LiveLoopTake | null,
  stale: false,
  message: '',
};

export function createLiveLoopSession(start = startLiveLoopRuntime, limit = 4096) {
  const listeners = new Set<() => void>();
  let state = idle;
  let runtime: ReturnType<typeof start> = null;
  let recordingBuffer: LiveLoopSpan[] = [];
  const open = new Map<string, LiveLoopTransition>();
  let lastPaint = -Infinity;
  let beat = 0;
  let overflow = false;
  function publish(patch: Partial<typeof idle>) {
    state = { ...state, ...patch };
    listeners.forEach((fn) => fn());
  }
  function close(trackId: string, endBeat: number) {
    const event = open.get(trackId);
    if (event?.cellId && event.beat < endBeat)
      recordingBuffer.push({ trackId, cellId: event.cellId, startBeat: event.beat, endBeat });
    open.delete(trackId);
  }
  function finish(end: number) {
    if (!state.armed) return;
    for (const id of open.keys()) close(id, end);
    const spans = recordingBuffer.sort((a, b) => a.startBeat - b.startBeat);
    recordingBuffer = [];
    const take: LiveLoopTake | null = spans.length ? { ...owner, finalized: true, spans } : null;
    const message = overflow
      ? '記録の上限です。ここまでの演奏を残しました。'
      : take
        ? '記録を終了しました。'
        : '再生が始まったセルはありません。';
    overflow = false;
    publish({ armed: false, take, stale: !!take && take.project !== useStore.getState().project, message });
  }
  function snapshot() {
    const s = useStore.getState();
    return { project: s.project, activationId: s.saveState.activationId };
  }
  let owner = snapshot();
  function stop() {
    if (runtime) runtime.stop();
    else if (state.armed) finish(beat);
  }
  const unsubscribe = useStore.subscribe((s, previous) => {
    if (s.saveState.activationId !== previous.saveState.activationId) {
      owner = snapshot();
      open.clear();
      recordingBuffer = [];
      overflow = false;
      const old = runtime;
      runtime = null;
      old?.stop();
      publish(idle);
    } else {
      if (
        (runtime || state.armed) &&
        (owner.project !== s.project || loopBlockReason(s) || previous.transport !== s.transport)
      )
        stop();
      if (state.take && state.take.project !== s.project && !state.stale)
        publish({ stale: true, message: '曲が変わりました。記録を破棄して演奏し直してください。' });
    }
  });
  function begin() {
    if (runtime) return runtime;
    owner = snapshot();
    beat = useStore.getState().transport.positionBeat;
    lastPaint = -Infinity;
    const handle = start({
      transition(e) {
        if (runtime !== handle || !state.armed) return;
        close(e.trackId, e.beat);
        if (!e.cellId) return;
        if (recordingBuffer.length + open.size >= limit) {
          overflow = true;
          finish(e.beat);
        } else open.set(e.trackId, e);
      },
      position(p) {
        if (runtime !== handle) return;
        beat = p.beat;
        const now = performance.now();
        const unchanged =
          p.playing.length === state.playingCells.length &&
          p.queued.length === state.launchQueue.length &&
          p.playing.every((e, i) => e === state.playingCells[i]) &&
          p.queued.every((e, i) => e === state.launchQueue[i]);
        if (unchanged && now - lastPaint < 80) return;
        lastPaint = now;
        publish(
          unchanged ? { playhead: beat } : { playhead: beat, playingCells: p.playing, launchQueue: p.queued },
        );
      },
      stopped(end, changed, issue) {
        if (runtime !== handle) return;
        runtime = null;
        if (!changed) finish(end);
        publish({
          ...idle,
          take: changed ? null : state.take,
          stale: !changed && state.stale,
          message: issue ?? (state.message || '演奏を停止しました。'),
        });
      },
    });
    runtime = handle;
    return handle;
  }
  async function launch(kind: 'scene' | 'cell', id: string) {
    const s = useStore.getState();
    const reason = loopBlockReason(s);
    if (reason) return publish({ message: reason });
    if (!s.project.liveLoopGrid.cells.some((c) => (kind === 'scene' ? c.sceneId : c.id) === id))
      return publish({ message: '空のシーンです。セルに音を追加してください。' });
    const handle = begin();
    if (!handle) return publish({ message: '曲の途中に戻るか曲を延ばして、もう一度試してください。' });
    publish({ running: true, loading: state.loading + 1, message: '' });
    try {
      await (kind === 'scene' ? handle.launchScene(id) : handle.launchCell(id));
      if (runtime === handle) handle.sync();
    } catch (error) {
      if (runtime === handle)
        publish({ message: error instanceof Error ? error.message : '再生できませんでした。' });
    } finally {
      if (runtime === handle) publish({ loading: state.loading - 1 });
    }
  }
  return {
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    getSnapshot: () => state,
    launch,
    stop,
    stopTrack(id: string) {
      if (!runtime?.stopTrack(id)) publish({ message: '曲の終わりです。全停止してください。' });
      runtime?.sync();
    },
    arm() {
      if (state.armed || state.take || loopBlockReason(useStore.getState())) return;
      runtime?.sync();
      owner = snapshot();
      publish({ armed: true, message: 'これから再生が始まるセルを記録します。' });
    },
    finish() {
      runtime?.sync();
      finish(beat);
    },
    discard(take: LiveLoopTake) {
      if (state.take === take) publish({ take: null, stale: false, message: '' });
    },
    dispose() {
      unsubscribe();
      stop();
      listeners.clear();
    },
  };
}

export type LoopSession = ReturnType<typeof createLiveLoopSession>;
let session: LoopSession | undefined;
export function liveLoopSession() {
  return (session ??= createLiveLoopSession());
}
