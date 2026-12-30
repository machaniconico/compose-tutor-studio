import {
  compileMusicalTime,
  indexLiveLoopCell,
  liveLoopBoundary,
  liveLoopClock,
  liveLoopCycles,
  liveLoopQuantize,
  MAX_RUNTIME_EVENTS_PER_DENSITY_WINDOW,
  MAX_RUNTIME_SCHEDULE_EVENTS,
  projectLiveLoopCycle,
  RUNTIME_SCHEDULE_DENSITY_WINDOW_BEATS,
  ScheduleEventLimitError,
  type LaunchQuantize,
  type LiveLoopCell,
  type Project,
  type Track,
} from '@cts/project-model';
import { useStore } from '../state/store';
import type { AudioClipPlaybackBufferLease as Lease } from './audioClipBuffers';
import {
  MAX_AUDIO_CLIP_PLANS_PER_WINDOW,
  planAudioClipPlaybackWindow,
  type AudioClipPlaybackPlan,
} from './audioClipPlanner';
import { buildScheduleEvents } from './events';
import { startRuntimeAudition } from './playback';
import {
  createScheduleEventIndex,
  nextIndexedEventsInWindow,
  type BeatTimeMapping,
  type DueEvent,
} from './scheduler';
import type { AudioTailSource } from './tail';

export interface LaunchGroup {
  readonly voiceEndTime: number;
  cut(time: number): void;
  fire(events: DueEvent[], plans: AudioClipPlaybackPlan[]): void;
  dispose(): void;
}
interface Host {
  anchorBeat: number;
  anchorTime: number;
  tempo: BeatTimeMapping;
  now(): number;
  frontier(): number;
  acquire(project: Project, signal: AbortSignal): Promise<Lease>;
  group(track: Track, lease?: Lease): LaunchGroup;
}
export interface DynamicAudition {
  project: Project;
  activationId: string;
  attach(host: Host): void;
  schedule(from: number, until: number): void;
  seal(): void;
  tailSources(): AudioTailSource[];
  dispose(activationChanged: boolean): void;
}
export type LiveLoopTransition = Readonly<{
  trackId: string;
  beat: number;
  cellId: string | null;
  unresolved?: boolean;
}>;
export type LiveLoopPosition = {
  beat: number;
  playing: readonly LiveLoopTransition[];
  queued: readonly LiveLoopTransition[];
};
export type LiveLoopHandlers = {
  position?(state: LiveLoopPosition): void;
  transition?(event: LiveLoopTransition): void;
  stopped?(beat: number, activationChanged: boolean, issue?: string): void;
};
type Claim = { ready: Promise<Lease>; release(): void };
type Intent = { event: LiveLoopTransition; claim?: Claim; lease?: Lease };
type Launch = Intent & {
  end: number;
  group?: LaunchGroup;
  cached?: { cycle: number; index: ReturnType<typeof createScheduleEventIndex> };
};

function emptyTimeline(project: Project): Project {
  return {
    ...project,
    midiTakeFolders: [],
    audioTakeFolders: [],
    trackFreezes: [],
    chordTrack: [],
    trackVersions: [],
    tracks: project.tracks.map(({ sampler: _sampler, ...t }) => ({ ...t, clips: [] })),
  };
}

// The owner of each claim moves from loading -> queued -> scheduled -> retired.
// A second request can share an in-flight decode without owning its abort signal.
function leasePool(host: Host) {
  type Entry = { refs: number; abort: AbortController; ready: Promise<Lease>; lease?: Lease };
  const entries = new Map<string, Entry>();
  return (id: string, projection: Project): Claim => {
    let entry = entries.get(id);
    if (!entry) {
      const abort = new AbortController();
      const created: Entry = {
        refs: 0,
        abort,
        ready: host.acquire(projection, abort.signal).then((lease) => {
          if (!created.refs) lease.release();
          else created.lease = lease;
          return lease;
        }),
      };
      entry = created;
      entries.set(id, entry);
    }
    entry.refs++;
    let held = true;
    return {
      ready: entry.ready,
      release() {
        if (!held) return;
        held = false;
        if (--entry.refs === 0) {
          entries.delete(id);
          entry.abort.abort();
          entry.lease?.release();
        }
      },
    };
  };
}

const retry = '音が多すぎます。セルや繰り返しを減らして、もう一度試してください。';
const safetySeconds = 0.005;
export function createLiveLoopRuntime(project: Project, activationId: string, handlers: LiveLoopHandlers = {}) {
  const timeline = emptyTimeline(project);
  const sources = new Map(project.liveLoopGrid.cells.map((c) => [c.id, indexLiveLoopCell(c)]));
  const tracks = new Map(project.tracks.map((t) => [t.id, t]));
  const time = compileMusicalTime(project);
  const pending = new Map<string, Intent>();
  const loading = new Map<string, () => void>();
  const active = new Map<string, Launch>();
  const retired = new Map<Launch, boolean>();
  // Track effects can keep ringing after a retired launch's gate is disposed.
  const retiredTrackEndTimes = new Map<string, number>();
  const drumGroups = new Map<string, LaunchGroup>();
  const playing = new Map<string, LiveLoopTransition>();
  const future: LiveLoopTransition[] = [];
  let host: Host, clock: ReturnType<typeof liveLoopClock>, claim: ReturnType<typeof leasePool>;
  let resolveReady!: (ok: boolean) => void;
  const ready = new Promise<boolean>((resolve) => {
    resolveReady = resolve;
  });
  let closed = false,
    sealed = false,
    changed = false,
    reached = 0,
    total = 0;
  let recent: number[] = [];

  function attach(value: Host) {
    host = value;
    clock = liveLoopClock(time, host.anchorBeat, host.anchorTime);
    reached = host.anchorBeat;
    claim = leasePool(host);
    resolveReady(true);
  }
  function release(l: Launch) {
    l.group?.dispose();
    l.claim?.release();
  }
  function launchEndTime(l: Launch, allowRelease: boolean) {
    const voiceEndTime = l.group?.voiceEndTime ?? -Infinity;
    if (!Number.isFinite(voiceEndTime)) return -Infinity;
    return allowRelease ? voiceEndTime : Math.min(voiceEndTime, clock.at(l.end));
  }
  function advance(beat: number) {
    reached = Math.min(project.lengthBeats, Math.max(reached, beat));
    const now = host.now();
    const cuts: Launch[] = [];
    for (const l of active.values())
      if (l.end <= reached) retire(l, l.end, 'natural', cuts);
    for (const l of cuts) l.group?.cut(clock.at(l.end));
    for (const [l, allowRelease] of retired)
      if (l.end <= reached && (!allowRelease || (l.group?.voiceEndTime ?? -Infinity) <= now)) {
        const endTime = launchEndTime(l, allowRelease);
        if (Number.isFinite(endTime)) {
          const { trackId } = l.event;
          retiredTrackEndTimes.set(trackId, Math.max(retiredTrackEndTimes.get(trackId) ?? -Infinity, endTime));
        }
        retired.delete(l);
        release(l);
      }
    future.sort((a, b) => a.beat - b.beat);
    while (future.length && future[0]!.beat <= reached) {
      const e = future.shift()!;
      if (e.cellId) playing.set(e.trackId, e);
      else playing.delete(e.trackId);
      handlers.transition?.(e);
    }
  }
  function position(beat: number) {
    if (closed) return;
    advance(beat);
    handlers.position?.({
      beat: reached,
      playing: [...playing.values()],
      queued: [...future, ...Array.from(pending.values(), (i) => i.event)],
    });
  }
  function cancel(trackId: string) {
    loading.get(trackId)?.();
    pending.get(trackId)?.claim?.release();
    pending.delete(trackId);
  }
  function seal() {
    if (sealed) return;
    sealed = true;
    for (const abort of loading.values()) abort();
    for (const id of pending.keys()) cancel(id);
  }
  function tailSources(): AudioTailSource[] {
    const tails: AudioTailSource[] = [];
    function addEndTime(trackId: string, endTime: number) {
      if (Number.isFinite(endTime)) {
        tails.push({ trackId, endSeconds: endTime - host.anchorTime });
      }
    }
    for (const l of active.values()) addEndTime(l.event.trackId, l.group?.voiceEndTime ?? -Infinity);
    for (const [l, allowRelease] of retired) {
      addEndTime(l.event.trackId, launchEndTime(l, allowRelease));
    }
    for (const [trackId, endTime] of retiredTrackEndTimes) addEndTime(trackId, endTime);
    // Shared drum groups retain their latest voice end until runtime disposal.
    for (const [trackId, group] of drumGroups) addEndTime(trackId, group.voiceEndTime);
    return tails;
  }
  function safeBoundary(frontier: number, q: LaunchQuantize) {
    const scheduledThrough = host.frontier();
    let beat = liveLoopBoundary(time, frontier, q);
    if (beat !== null && beat < scheduledThrough) {
      // Step past the projection's 1e-9 snap tolerance. That beat was already scheduled.
      beat = liveLoopBoundary(time, Math.max(frontier, beat + 1e-6), q);
    }
    return beat !== null && beat >= scheduledThrough ? beat : null;
  }
  async function launch(cells: LiveLoopCell[]) {
    if (sealed || !cells.length) return false;
    let stale = false;
    const batch: Intent[] = [];
    const abort = () => {
      stale = true;
      for (const item of batch) item.claim?.release();
      for (const c of cells) if (loading.get(c.trackId) === abort) loading.delete(c.trackId);
    };
    for (const c of cells) {
      cancel(c.trackId);
      loading.set(c.trackId, abort);
    }
    if (!(await ready) || stale) return false;
    try {
      for (const c of cells) {
        const track = tracks.get(c.trackId)!;
        const audio = 'audioAssetId' in c;
        const unresolved = audio && !c.sourceFrameCount;
        const id = audio ? (unresolved ? undefined : c.audioAssetId) : track.sampler?.audioAssetId;
        const clips = audio
          ? projectLiveLoopCycle(sources.get(c.id)!, {
              index: 0, startBeat: 0, endBeat: c.lengthBeats, lengthBeats: c.lengthBeats,
            })
          : [];
        batch.push({
          event: { trackId: c.trackId, cellId: c.id, beat: 0, unresolved },
          claim: id ? claim(id, { ...timeline, tracks: [{ ...track, clips }] }) : undefined,
        });
      }
      await Promise.all(
        batch.map(async (item) => {
          item.lease = await item.claim?.ready;
        }),
      );
      if (stale || sealed) return false;
      const frontier = Math.max(host.frontier(), clock.beat(host.now() + safetySeconds));
      for (const [i, item] of batch.entries()) {
        const beat = safeBoundary(frontier, liveLoopQuantize(project, cells[i]!));
        if (beat === null) throw new RangeError('曲の終わりです。前に戻るか曲を延ばしてください。');
        item.event = { ...item.event, beat };
      }
      for (const item of batch) {
        loading.delete(item.event.trackId);
        pending.set(item.event.trackId, item);
      }
      return true;
    } catch (error) {
      if (stale || sealed) return false;
      abort();
      if (error instanceof RangeError) throw error;
      throw new Error('音声素材を読み込めません。ファイルを確認してもう一度試してください。');
    }
  }
  function stopTrack(trackId: string, quantize?: LaunchQuantize) {
    if (sealed || !tracks.has(trackId)) return false;
    cancel(trackId);
    const l = active.get(trackId);
    if (!l) return true;
    const q = quantize ?? liveLoopQuantize(project, sources.get(l.event.cellId!)!.cell);
    const beat = safeBoundary(Math.max(host.frontier(), clock.beat(host.now() + safetySeconds)), q);
    if (beat === null) return false;
    pending.set(trackId, { event: { trackId, beat, cellId: null } });
    return true;
  }
  function retire(l: Launch, end: number, reason: 'natural' | 'stop' | 'replace', cuts: Launch[]) {
    const allowRelease = reason === 'natural' && tracks.get(l.event.trackId)?.type === 'instrument';
    l.end = end;
    retired.set(l, allowRelease);
    if (!allowRelease) cuts.push(l);
    active.delete(l.event.trackId);
    if (reason !== 'replace') future.push({ trackId: l.event.trackId, beat: end, cellId: null });
  }
  function schedule(from: number, until: number) {
    if (sealed) return;
    advance(clock.beat(host.now()));
    if (sealed) return;
    const tasks: Array<() => void> = [];
    const cuts: Launch[] = [];
    const beats: number[] = [];
    let planCount = 0;
    function emit(l: Launch, windowStart: number, end: number) {
      const source = sources.get(l.event.cellId!)!;
      const c = source.cell;
      const start = Math.max(windowStart, l.event.beat);
      if (
        start >= end ||
        l.event.unresolved ||
        ('notes' in c && !c.notes.length) ||
        ('drumEvents' in c && !c.drumEvents.length)
      )
        return;
      const track = tracks.get(c.trackId)!;
      const due: DueEvent[] = [],
        plans: AudioClipPlaybackPlan[] = [];
      for (const cycle of liveLoopCycles(c, l.event.beat, l.end, start, end)) {
        if ('audioAssetId' in c && cycle.startBeat < start) continue;
        if (l.cached?.cycle !== cycle.index) {
          // Bound the raw work before projection. Silent probability draws and
          // groove drops must not permit unbounded expansion of short cycles.
          const count = 'notes' in c ? c.notes.length : 'drumEvents' in c ? c.drumEvents.length : 0;
          total += count;
          if (total > MAX_RUNTIME_SCHEDULE_EVENTS) throw new Error(retry);
          const clips = projectLiveLoopCycle(source, cycle);
          const part = { ...timeline, tracks: [{ ...track, clips }] };
          if ('audioAssetId' in c) {
            if (++planCount > MAX_AUDIO_CLIP_PLANS_PER_WINDOW) throw new Error(retry);
            plans.push(
              ...planAudioClipPlaybackWindow(part, {
                tempo: host.tempo,
                fadeOnSourceTimeline: true,
                windowStartBeat: cycle.startBeat,
                windowEndBeat: cycle.endBeat,
              }),
            );
            continue;
          }
          // Tick rounding can move a first note just before its launch. It
          // cannot be dispatched into the already scheduled previous window.
          const events = buildScheduleEvents(part).map((event) =>
            event.beat < cycle.startBeat ? { ...event, beat: cycle.startBeat } : event,
          );
          l.cached = { cycle: cycle.index, index: createScheduleEventIndex(events) };
        }
        const events = nextIndexedEventsInWindow(
          l.cached.index,
          start,
          end,
          host.tempo,
          host.anchorBeat,
          host.anchorTime,
        );
        due.push(...events);
        beats.push(...events.map((e) => e.beat));
        if (beats.length > MAX_RUNTIME_EVENTS_PER_DENSITY_WINDOW) throw new Error(retry);
      }
      if (due.length || plans.length)
        tasks.push(() => {
          if (track.type === 'drum') {
            // Keep triggered tails and choke state alive across cell boundaries.
            let group = drumGroups.get(track.id);
            if (!group) {
              group = host.group(track);
              drumGroups.set(track.id, group);
            }
            group.fire(due, plans);
          } else {
            l.group ??= host.group(track, l.lease);
            l.group.fire(due, plans);
          }
        });
    }
    for (const id of new Set([...active.keys(), ...pending.keys()])) {
      const old = active.get(id);
      const intent = pending.get(id);
      // Resolve an intent at the cell end before treating that end as natural,
      // even when the next window owns the new cell's first note.
      const next = intent && (intent.event.beat < until || (intent.event.beat === until && old?.end === until))
        ? intent : undefined;
      if (next) {
        if (next.event.beat < from) {
          cancel(id);
        } else {
          if (old) {
            const cut = Math.min(old.end, next.event.beat);
            emit(old, from, cut);
            const reason = old.end < next.event.beat ? 'natural' : next.event.cellId ? 'replace' : 'stop';
            retire(old, cut, reason, cuts);
          }
          pending.delete(id);
          if (next.event.cellId) {
            const c = sources.get(next.event.cellId)!.cell;
            const end = Math.min(project.lengthBeats, c.loop ? Infinity : next.event.beat + c.lengthBeats);
            active.set(id, { ...next, end });
            future.push(next.event);
          }
        }
      }
      const current = active.get(id);
      if (current) {
        emit(current, from, Math.min(until, current.end));
        if (current.end <= until) retire(current, current.end, 'natural', cuts);
      }
    }
    recent = recent
      .filter((b) => b > from - RUNTIME_SCHEDULE_DENSITY_WINDOW_BEATS)
      .concat(beats)
      .sort((a, b) => a - b);
    for (let i = MAX_RUNTIME_EVENTS_PER_DENSITY_WINDOW; i < recent.length; i++) {
      if (recent[i]! - recent[i - MAX_RUNTIME_EVENTS_PER_DENSITY_WINDOW]! < RUNTIME_SCHEDULE_DENSITY_WINDOW_BEATS)
        throw new Error(retry);
    }
    for (const task of tasks) task();
    for (const l of cuts) l.group?.cut(clock.at(l.end));
  }
  function dispose(activationChanged = false) {
    if (closed) return;
    closed = true;
    changed = activationChanged;
    resolveReady(false);
    try {
      seal();
      if (host && !changed) advance(clock.beat(host.now()));
    } finally {
      for (const l of [...active.values(), ...retired.keys()]) release(l);
      for (const group of drumGroups.values()) group.dispose();
      drumGroups.clear();
      active.clear();
      retired.clear();
      retiredTrackEndTimes.clear();
      playing.clear();
      future.length = 0;
    }
  }
  return {
    project,
    activationId,
    timeline,
    attach,
    schedule,
    seal,
    tailSources,
    position,
    sync: () => { if (host && !sealed) position(clock.beat(host.now())); },
    dispose,
    stopped: (issue?: string) => handlers.stopped?.(reached, changed, issue),
    launchCell: (id: string) => launch(project.liveLoopGrid.cells.filter((c) => c.id === id)),
    launchScene: (id: string) => launch(project.liveLoopGrid.cells.filter((c) => c.sceneId === id)),
    stopTrack,
  };
}

export function startLiveLoopRuntime(handlers: LiveLoopHandlers = {}) {
  const { project, saveState } = useStore.getState();
  const runtime = createLiveLoopRuntime(project, saveState.activationId, handlers);
  // Preserve the grid's actionable density error through the shared interruption path.
  let limitIssue: string | undefined;
  const stop = startRuntimeAudition(runtime.timeline, runtime.position, issue => runtime.stopped(limitIssue ?? issue), {
    ...runtime,
    schedule(from, until) {
      try { runtime.schedule(from, until); }
      catch (error) {
        if (error instanceof ScheduleEventLimitError || (error instanceof Error && error.message === retry)) limitIssue = retry;
        throw error;
      }
    },
  });
  if (!stop) return null;
  return { sync: runtime.sync, launchCell: runtime.launchCell, launchScene: runtime.launchScene, stopTrack: runtime.stopTrack, stop };
}
