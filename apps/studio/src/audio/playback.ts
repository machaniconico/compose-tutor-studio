import { noteVoice } from './notePerformance';
import { midiCcState } from './midiCcState';
import { compContentChanged, samePlaybackClips, usedArticulationsChanged } from './playbackClips';
import { prepareAutomatedReverb } from './effects';
import { hasInsertAutomation, masterControls } from './automation';
// Store <-> audio engine bridge.
//
// The store owns transport intent and acknowledges an actual start only after
// this bridge has a running AudioContext and a live scheduler. Every async start
// carries a monotonically increasing request id; late work is disposed instead
// of being allowed to attach itself to a newer play request.

import { reserveHeavyAudioResources, getReservedHeavyAudioResourceBytes, MAX_HEAVY_AUDIO_RESOURCE_BYTES } from './audioResourceReservation';
import { activeSidechains } from './sidechain';
import { getFrozenEntry, trackFreezeStore } from '../features/mixer/trackFreezeStore';
import {
  beatTick,
  effectiveMasterTrackId,
  MAX_AUDIO_TAKES_PER_FOLDER,
  MAX_RUNTIME_EVENTS_PER_DENSITY_WINDOW,
  RUNTIME_SCHEDULE_DENSITY_WINDOW_BEATS,
  ScheduleEventLimitError,
  automationTargetKey, automationParameterGroup, automationTouchReturnBeat, automationLoopPosition,
  type AutomationTarget,
  type AudioRouting,
  type CompiledAudioRoutingPlan,
  type MusicalTimeIndex,
  type Project,
  type Track,
} from '@cts/project-model';
import {
  hasPlaybackTopologyChanged, safeLoopBounds,
  useStore,
  type AudioIssue,
  type StoreState,
} from '../state/store';
import {
  AutomationWriteLimitError, automationResolver, planningLanes, writeBudget, type AutomationBudget, activeFilterCutoffLanes,
  automationBaseValue, automationLaneForTarget, automationCurveSteps,
  activeRead,
  automationLaneForTrack,
  automationValueAt,
  isAutomationReadEnabled,
  scheduleFilterCutoff,
} from './automation';
import {
  acquireProjectAudioBuffers,
  AudioAssetPlaybackError,
  assertProjectAudioAssetCombinedResourceBudget,
  getAudioAssetPlaybackCache,
  preflightProjectAudioAssets,
  projectHasReferencedReadyAudioAssets,
  reserveProjectAudioAssetResourceBudget,
} from './audioAssetResolver';
import {
  acquireAudioClipPlaybackBuffers,
  estimateAudioWarpResourcePeakBytes,
  getAudioClipBufferCache,
  type AudioClipPlaybackBufferLease,
} from './audioClipBuffers';
import { AudioWarpDspError } from './audioWarpDsp';
import { AudioWarpPlanError } from './audioWarpPlan';
import { projectForAudioWarpAudition } from './audioWarpAudition';
import {
  AudioClipPlanLimitError,
  createAudioClipPlaybackIndex,
  planAudioClipTailSources,
  planAudioClipPlaybackWindow,
  type AudioClipPlaybackIndex,
} from './audioClipPlanner';
import { AudioClipVoiceManager } from './audioClipVoice';
import { createNoiseBuffer, DrumVoiceManager } from './drums';
import type { DynamicAudition, LaunchGroup } from './liveLoopRuntime';
import { getAudioEngine } from './engine';
import { buildScheduleEvents, type NoteScheduleEvent, type SchedulePayload } from './events';
import {
  applyMixState,
  applyReadScalarMixState,
  applyRoutingMixState,
  AudioRoutingGraphError,
  assertRoutingGraphNodeBudget, MAX_ROUTING_GRAPH_NODES,
  buildTrackGraphs,
  configureSidechains,
  scheduleSidechains,
  disposeMasterMeter,
  requireCompiledRouting, resolveAudioRoutingMix, scheduleMixWindow, mixWriter,
  type TrackGraph,
} from './graph';
import {
  rampFromCurrent, hasLiveMixChanged, hasLiveTrackMixScalarChanged,
  hasLiveRoutingMixChanged,
  resolveMasterMix,
} from './mixState';
import {
  buildSessionMasterGraph,
  type MasterAutomationGraph,
  type SessionMasterGraph,
} from './masterAutomationGraph';
import {
  beatDurationSeconds,
  createProjectMusicalTime,
  mappedBeatDurationSeconds,
} from './musicalTime';
import {
  metronomeMapEvents,
  scheduleMetronomeClick,
  type ScheduledMetronomeClick,
} from './metronome';
import {
  PlaybackController,
  type PlaybackSession,
  type PlaybackSessionHandlers,
} from './playbackController';
import {
  beatToTime,
  createScheduleEventIndex,
  LOOKAHEAD_S,
  loopBeatTimeMapping,
  nextIndexedEventsInWindow,
  preflightLoopScheduleDensity,
  resolveDrumOccurrence,
  Scheduler,
  timeToBeat,
  type BeatTimeMapping,
  type DueEvent,
  type LoopRegion,
  type ScheduledEvent,
} from './scheduler';
import { instrumentVoiceManager, type ActiveSamplerVoice } from './sampler';
import type { SynthVoiceHandle } from './synth';
import {
  type AudioTailSource,
  DEFAULT_AUDIO_TAIL_SAMPLE_RATE,
  FINAL_TAIL_FADE_SECONDS,
  planAudioTail,
} from './tail';

/** Position update rate while playing (ms ~= 30fps). */
const POSITION_TICK_MS = 33;
/** Web Audio render quanta are fixed at 128 sample-frames. */
export const AUDIO_RENDER_QUANTUM_FRAMES = 128;
/** Leave one lookahead plus browser/worklet acknowledgement headroom. */
export const SYNCHRONIZED_RECORDING_START_LEAD_SECONDS = LOOKAHEAD_S + 0.13;
const SYNCHRONIZED_ANCHOR_POLL_MS = 8;

type RuntimeSession = PlaybackSession & {
  requestId: number;
  scheduler: Scheduler;
  /** Session input/output drain stage, upstream of the persisted Master fader. */
  output: GainNode;
  /** Persisted Master fader; retained as `master` for runtime call-site clarity. */
  master: GainNode;
  /** Application-wide output/calibration stage, held at unity for playback. */
  engineMaster: GainNode;
  masterAutomation: MasterAutomationGraph;
  graphs: Map<string, TrackGraph>;
  sidechains: ReturnType<typeof activeSidechains>;
  frozenSources: Map<string, AudioBufferSourceNode>;
  frozenDue: DueEvent[];
  synths: Map<string, ReturnType<typeof instrumentVoiceManager>>;
  drums: Map<string, DrumVoiceManager>;
  audioVoices: Map<string, AudioClipVoiceManager>;
  audioBuffers: AudioClipPlaybackBufferLease;
  readonly audioClipIndex: AudioClipPlaybackIndex;
  metronomeClicks: Set<ScheduledMetronomeClick>;
  metronomeBeatFrontier: number;
  readonly metronomeOn: boolean;
  readonly musicalTime: MusicalTimeIndex;
  readonly tempo: BeatTimeMapping;
  readonly transportTempo: BeatTimeMapping;
  readonly tempoChangeBeats: readonly number[];
  spend: AutomationBudget;
  horizon: number;
  readonly cutoffLanes: ReturnType<typeof activeFilterCutoffLanes>;
  readonly anchorBeat: number;
  readonly anchorTime: number;
  readonly loop: LoopRegion | null;
  readonly lengthBeats: number;
  readonly projectSnapshot: Project;
  readonly isAudition?: boolean;
  readonly contextGeneration: number;
  readonly routingPlan: CompiledAudioRoutingPlan;
  /** Current schedule; replaced in place by a live note-content edit. */
  scheduleEvents: readonly ScheduledEvent[];
  /** Project the current scheduleEvents were built from. */
  scheduleProject: Project;
  /**
   * Latest Project this session was kept alive across. Starts as the startup
   * snapshot and advances on every accepted commit that keeps the session
   * (mixer edits, read-mode scalar commits, automation punch-out commits), so
   * a live note edit is checked against the topology the session follows now.
   */
  topologyBaseline: Project;
  /** Source placement and note of each note payload in scheduleEvents (see buildLiveSchedule). */
  noteSources: NoteSourceIndex;
  /**
   * Plans the natural-drain tail for a schedule; null for loop sessions,
   * which never drain.
   */
  readonly planTail: ((events: readonly ScheduledEvent[]) => PlannedTail) | null;
  /**
   * Largest tail planned for any schedule this session has played. A live
   * edit can only grow it, so the drain never cuts sound (delay, reverb,
   * release) that is already circulating. Two scalars, constant size.
   */
  plannedTail: PlannedTail;
  /** Note / drum events already handed to a voice and not yet finished. */
  firedVoices: FiredVoice[];
  readonly everAudibleTrackIds: Set<string>;
  readonly everAudibleEdgeIds: Set<string>;
  positionTimer: ReturnType<typeof setInterval> | null;

};

type PlannedTail = Readonly<{ tailSeconds: number; postLimiterTailSeconds: number }>;

function maxPlannedTail(left: PlannedTail, right: PlannedTail): PlannedTail {
  return {
    tailSeconds: Math.max(left.tailSeconds, right.tailSeconds),
    postLimiterTailSeconds: Math.max(left.postLimiterTailSeconds, right.postLimiterTailSeconds),
  };
}

/** One event the scheduler already fired, kept until its sound ends. */
type FiredVoice = {
  /** scheduleEventKey of the source event (full content). */
  readonly key: string;
  /** noteIdentity of a note voice (track, note id, pitch, onset beat); the key for a drum hit. */
  readonly sourceKey: string;
  readonly kind: SchedulePayload['kind'];
  readonly trackId: string;
  readonly time: number;
  readonly endTime: number;
  readonly detune?: AudioParam;
  /** Synth voice for a note; null for a drum hit, which cannot be cancelled. */
  readonly handle: SynthVoiceHandle | ActiveSamplerVoice | null;
};

type NaturalDrainControls = Readonly<{
  scheduler: Pick<Scheduler, 'stop'>;
  output: GainNode;
  now: () => number;
  projectEndTime: number;
  tailSeconds: number;
  postLimiterTailSeconds: number;
  stopPositionUpdates: () => void;
  cancelMetronomeClicks: () => void;
  onComplete: () => void;
}>;

type BridgeState = {
  controller: PlaybackController<RuntimeSession> | null;
  unsub: Array<() => void>;
  installed: boolean;
};

const bridge: BridgeState = {
  controller: null,
  unsub: [],
  installed: false,
};

let stopActiveAudition: (() => void) | null = null;
let auditionGeneration = 0;

export function runtimeAuditionBlockReason(
  state: Pick<StoreState, 'audioRecordingOperationId' | 'midiRecordingActive' | 'automationRecording' | 'projectOperationBusy'>,
): string | null {
  if (state.audioRecordingOperationId !== null || state.midiRecordingActive || state.automationRecording.ownership !== null) {
    return '録音を止めてから試聴してください。';
  }
  if (state.projectOperationBusy) return 'ほかの操作が終わってから試聴してください。';
  return null;
}

export function stopRuntimeAudition(): void {
  stopActiveAudition?.();
}

type RuntimeAudition = {
  dynamic?: DynamicAudition;
  project: Project;
  signal: AbortSignal;
  onPosition: (beat: number) => void;
};

/** Play a temporary timeline without publishing it to the transport or project store. */
export function startRuntimeAudition(
  project: Project,
  onPosition: (beat: number) => void,
  onStop: (issue?: string) => void,
  dynamic?: DynamicAudition,
): (() => void) | null {
  const controller = bridge.controller;
  if (!bridge.installed || !controller) return null;
  const before = useStore.getState();
  if (dynamic && (dynamic.project !== before.project || dynamic.activationId !== before.saveState.activationId ||
      before.transport.phase !== 'stopped' || before.transport.positionBeat >= project.lengthBeats)) return null;
  if (runtimeAuditionBlockReason(before)) return null;
  if (before.transport.phase !== 'stopped') before.stop();
  const initial = useStore.getState();
  if (
    bridge.controller !== controller
    || initial.transport.phase !== 'stopped'
    || initial.project !== before.project
    || initial.saveState.activationId !== before.saveState.activationId
    || runtimeAuditionBlockReason(initial)
  ) return null;
  const requestId = initial.transport.playbackRequestId;
  const matchesStore = (state: StoreState): boolean =>
    state.project === initial.project
    && state.saveState.activationId === initial.saveState.activationId
    && state.transport.phase === 'stopped'
    && (!dynamic || state.transport === initial.transport)
    && state.transport.playbackRequestId === requestId
    && runtimeAuditionBlockReason(state) === null;

  // The previous audition's onStop can synchronously start a newer audition.
  const generation = ++auditionGeneration;
  controller.stop();
  stopRuntimeAudition();
  if (bridge.controller !== controller || generation !== auditionGeneration || !matchesStore(useStore.getState())) return null;

  const abort = new AbortController();
  let session: RuntimeSession | null = null;
  const isCurrent = () => generation === auditionGeneration && !abort.signal.aborted && matchesStore(useStore.getState());
  const stop = (issue?: string): void => {
    if (abort.signal.aborted) return;
    if (stopActiveAudition === stop) stopActiveAudition = null;
    unsubscribe();
    abort.abort();
    try {
      dynamic?.dispose(useStore.getState().saveState.activationId !== initial.saveState.activationId);
    } finally {
      session?.dispose();
    }
    onStop(issue);
  };
  const unsubscribe = useStore.subscribe(() => {
    if (!isCurrent()) stop();
  });
  stopActiveAudition = stop;

  const onInterrupted = () => {
    if (isCurrent()) stop('音声の再生が中断されました。もう一度試してください。');
  };
  const onEnd = () => {
    if (!session || !isCurrent()) return;
    try {
      dynamic?.seal();
      onPosition(project.lengthBeats);
      if (session.beginNaturalDrain) session.beginNaturalDrain(stop);
      else stop();
    } catch {
      stop();
    }
  };
  void createRuntimeSessionImpl(
    requestId, { onEnd, onInterrupted }, isCurrent, null,
    { project, signal: abort.signal, onPosition, dynamic },
  ).then(candidate => {
    if (!isCurrent()) {
      candidate.dispose();
      return;
    }
    session = candidate;
    if (session.isReady?.() === false) onInterrupted();
    else onPosition(session.scheduler.currentBeat());
  }).catch(() => {
    if (isCurrent()) stop('試聴を始められませんでした。音声ファイルや出力先を確認してください。');
  });
  return stop;
}

class CancelledPlaybackRequest extends Error {
  constructor() {
    super('Playback request was superseded before audio startup completed.');
    this.name = 'CancelledPlaybackRequest';
  }
}

export type SynchronizedRecordingPlaybackErrorCode =
  | 'bridge-unavailable'
  | 'cancelled'
  | 'capture-arm-failed'
  | 'context-changed'
  | 'invalid-start'
  | 'loop-enabled'
  | 'playback-start-failed'
  | 'request-rejected'
  | 'stale-operation'
  | 'stale-request'
  | 'start-deadline-missed';

export class SynchronizedRecordingPlaybackError extends Error {
  constructor(readonly code: SynchronizedRecordingPlaybackErrorCode) {
    super(code);
    this.name = 'SynchronizedRecordingPlaybackError';
  }
}

export type SynchronizedRecordingPlaybackClock = Readonly<{
  context: AudioContext;
  contextGeneration: number;
  sampleRate: number;
  anchorContextFrame: number;
  anchorBeat: number;
  tempo: BeatTimeMapping;
  requestId: number;
  projectSnapshot: Project;
  /** Present only for a recording-owned finite loop generation. */
  cycle?: SynchronizedRecordingPlaybackCycle;
  /** Unwrapped Nth right boundary where finite cycle playback stops. */
  cycleEndBeat?: number;
  /** Present only for a bounded Auto Punch generation. */
  punch?: SynchronizedRecordingPlaybackPunch;
  /** Exact render frame where the microphone capture begins. */
  captureStartContextFrame?: number;
  /** Exact render frame for the half-open Auto Punch out boundary. */
  punchEndContextFrame?: number;
}>;

export type SynchronizedRecordingPlaybackCycle = Readonly<{
  loopStartBeat: number;
  loopEndBeat: number;
  passCount: number;
}>;

export type SynchronizedRecordingPlaybackPunch = Readonly<{
  targetTrackId: string;
  punchInBeat: number;
  punchOutBeat: number;
  playbackEndBeat: number;
}>;

export type StartSynchronizedRecordingPlaybackOptions = Readonly<{
  operationId: number;
  projectSnapshot: Project;
  startBeat: number;
  signal: AbortSignal;
  /** Frozen finite-cycle contract. Omit for the existing one-shot recording path. */
  cycle?: SynchronizedRecordingPlaybackCycle;
  /** Frozen bounded Auto Punch contract. Mutually exclusive with cycle. */
  punch?: SynchronizedRecordingPlaybackPunch;
  /**
   * Fires synchronously only when the scheduler reaches the requested Nth
   * cycle boundary. Manual stop/interruption never calls it.
   */
  onFiniteCycleComplete?: (requestId: number) => void;
  /** Fires only at the owned natural post-roll boundary. */
  onFinitePunchComplete?: (requestId: number) => void;
  armCapture: (
    context: AudioContext,
    startFrame: number,
    contextGeneration: number,
    playbackAnchorFrame?: number,
  ) => Promise<void>;
}>;

type SynchronizedStartIntent = StartSynchronizedRecordingPlaybackOptions & {
  requestId: number;
  claimed: boolean;
  settled: boolean;
  resolveClock: (clock: SynchronizedRecordingPlaybackClock) => void;
  rejectClock: (error: SynchronizedRecordingPlaybackError) => void;
  clockPromise: Promise<SynchronizedRecordingPlaybackClock>;
  removeAbortListener: () => void;
};

const synchronizedStartIntents = new Map<number, SynchronizedStartIntent>();

function synchronizedError(
  code: SynchronizedRecordingPlaybackErrorCode,
): SynchronizedRecordingPlaybackError {
  return new SynchronizedRecordingPlaybackError(code);
}

function isValidSynchronizedRecordingCycle(
  cycle: SynchronizedRecordingPlaybackCycle,
  projectLengthBeats: number,
): boolean {
  if (
    !Number.isFinite(cycle.loopStartBeat)
    || !Number.isFinite(cycle.loopEndBeat)
    || cycle.loopStartBeat < 0
    || cycle.loopEndBeat <= cycle.loopStartBeat
    || cycle.loopEndBeat > projectLengthBeats
    || !Number.isSafeInteger(cycle.passCount)
    || cycle.passCount < 2
    || cycle.passCount > MAX_AUDIO_TAKES_PER_FOLDER
  ) {
    return false;
  }
  const endBeat = cycle.loopStartBeat
    + (cycle.loopEndBeat - cycle.loopStartBeat) * cycle.passCount;
  return Number.isFinite(endBeat) && endBeat > cycle.loopEndBeat;
}

function isValidSynchronizedRecordingPunch(
  punch: SynchronizedRecordingPlaybackPunch,
  project: Project,
  startBeat: number,
): boolean {
  return (
    typeof punch.targetTrackId === 'string'
    && punch.targetTrackId.length > 0
    && project.tracks.some(
      (track) => track.id === punch.targetTrackId && track.type === 'audio',
    )
    && Number.isFinite(startBeat)
    && Number.isFinite(punch.punchInBeat)
    && Number.isFinite(punch.punchOutBeat)
    && Number.isFinite(punch.playbackEndBeat)
    && startBeat >= 0
    && startBeat <= punch.punchInBeat
    && punch.punchInBeat >= 0
    && punch.punchOutBeat > punch.punchInBeat
    && punch.playbackEndBeat >= punch.punchOutBeat
    && punch.playbackEndBeat <= project.lengthBeats
  );
}

function synchronizedRecordingModeMatchesTransport(
  cycle: SynchronizedRecordingPlaybackCycle | undefined,
  punch: SynchronizedRecordingPlaybackPunch | undefined,
  transport: Readonly<{
    loopEnabled: boolean;
    loopStartBeat: number;
    loopEndBeat: number;
    punchEnabled: boolean;
    punchInBeat: number;
    punchOutBeat: number;
  }>,
): boolean {
  if (cycle && punch) return false;
  if (punch) {
    return !transport.loopEnabled
      && transport.punchEnabled
      && transport.punchInBeat === punch.punchInBeat
      && transport.punchOutBeat === punch.punchOutBeat;
  }
  if (!cycle) return !transport.loopEnabled && !transport.punchEnabled;
  return transport.loopEnabled
    && !transport.punchEnabled
    && transport.loopStartBeat === cycle.loopStartBeat
    && transport.loopEndBeat === cycle.loopEndBeat;
}

export function synchronizedRecordingCycleEndBeat(
  cycle: SynchronizedRecordingPlaybackCycle,
): number {
  return cycle.loopStartBeat
    + (cycle.loopEndBeat - cycle.loopStartBeat) * cycle.passCount;
}

function rejectSynchronizedIntent(
  intent: SynchronizedStartIntent,
  error: SynchronizedRecordingPlaybackError,
): void {
  if (intent.settled) return;
  intent.settled = true;
  intent.rejectClock(error);
}

function resolveSynchronizedIntent(
  intent: SynchronizedStartIntent,
  clock: SynchronizedRecordingPlaybackClock,
): void {
  if (intent.settled) return;
  intent.settled = true;
  intent.resolveClock(clock);
}

function classifySynchronizedIntentFailure(
  intent: SynchronizedStartIntent,
  requestId: number,
  error: unknown,
): SynchronizedRecordingPlaybackError {
  if (error instanceof SynchronizedRecordingPlaybackError) return error;
  if (intent.signal.aborted) return synchronizedError('cancelled');
  const state = useStore.getState();
  if (
    state.project !== intent.projectSnapshot
    || state.audioRecordingOperationId !== intent.operationId
  ) {
    return synchronizedError('stale-operation');
  }
  if (
    state.transport.playbackRequestId !== requestId
    || state.transport.phase !== 'starting'
    || state.transport.positionBeat !== intent.startBeat
  ) {
    return synchronizedError('stale-request');
  }
  if (!synchronizedRecordingModeMatchesTransport(
    intent.cycle,
    intent.punch,
    state.transport,
  )) {
    return synchronizedError(
      intent.cycle || intent.punch ? 'stale-request' : 'loop-enabled',
    );
  }
  return synchronizedError('playback-start-failed');
}

function takeSynchronizedStartIntent(requestId: number): SynchronizedStartIntent | null {
  const intent = synchronizedStartIntents.get(requestId) ?? null;
  if (!intent) return null;
  synchronizedStartIntents.delete(requestId);
  intent.claimed = true;
  return intent;
}

/** Pick a future, render-quantum-aligned frame without using a wall clock. */
export function planSynchronizedRecordingStartFrame(
  currentContextTime: number,
  sampleRate: number,
): number {
  if (
    !Number.isFinite(currentContextTime)
    || currentContextTime < 0
    || !Number.isSafeInteger(sampleRate)
    || sampleRate <= 0
  ) {
    throw synchronizedError('invalid-start');
  }
  const currentFrame = Math.ceil(currentContextTime * sampleRate);
  const leadFrames = Math.ceil(SYNCHRONIZED_RECORDING_START_LEAD_SECONDS * sampleRate);
  const candidate = currentFrame + leadFrames;
  const aligned = Math.ceil(candidate / AUDIO_RENDER_QUANTUM_FRAMES)
    * AUDIO_RENDER_QUANTUM_FRAMES;
  if (!Number.isSafeInteger(currentFrame) || !Number.isSafeInteger(aligned)) {
    throw synchronizedError('invalid-start');
  }
  return aligned;
}

function assertSynchronizedIntentCurrent(
  intent: SynchronizedStartIntent,
  context: AudioContext,
  contextGeneration: number,
  isCurrent: () => boolean,
): void {
  if (intent.signal.aborted) throw synchronizedError('cancelled');
  const state = useStore.getState();
  if (
    !isCurrent()
    || state.transport.playbackRequestId !== intent.requestId
    || state.transport.phase !== 'starting'
    || state.transport.positionBeat !== intent.startBeat
  ) {
    throw synchronizedError('stale-request');
  }
  if (
    state.project !== intent.projectSnapshot
    || state.audioRecordingOperationId !== intent.operationId
  ) {
    throw synchronizedError('stale-operation');
  }
  if (!synchronizedRecordingModeMatchesTransport(
    intent.cycle,
    intent.punch,
    state.transport,
  )) {
    throw synchronizedError(
      intent.cycle || intent.punch ? 'stale-request' : 'loop-enabled',
    );
  }
  const engine = getAudioEngine();
  if (
    engine.audioContext !== context
    || engine.contextGeneration !== contextGeneration
    || String(context.state) !== 'running'
  ) {
    throw synchronizedError('context-changed');
  }
}

async function waitForSynchronizedAnchor(
  intent: SynchronizedStartIntent,
  context: AudioContext,
  contextGeneration: number,
  anchorTime: number,
  isCurrent: () => boolean,
): Promise<void> {
  for (;;) {
    assertSynchronizedIntentCurrent(intent, context, contextGeneration, isCurrent);
    const remainingSeconds = anchorTime - context.currentTime;
    if (remainingSeconds <= 0) return;
    await new Promise<void>((resolve) => {
      setTimeout(
        resolve,
        Math.max(1, Math.min(SYNCHRONIZED_ANCHOR_POLL_MS, remainingSeconds * 1_000)),
      );
    });
  }
}

async function armSynchronizedCapture(
  intent: SynchronizedStartIntent,
  context: AudioContext,
  anchorContextFrame: number,
  captureStartContextFrame: number,
  contextGeneration: number,
): Promise<void> {
  const deadlineSeconds = (
    anchorContextFrame / context.sampleRate
    - context.currentTime
    - LOOKAHEAD_S
  );
  if (intent.signal.aborted) throw synchronizedError('cancelled');
  if (deadlineSeconds <= 0) throw synchronizedError('start-deadline-missed');

  let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  let removeAbortListener = (): void => undefined;
  const guard = new Promise<never>((_resolve, reject) => {
    const onAbort = (): void => reject(synchronizedError('cancelled'));
    intent.signal.addEventListener('abort', onAbort, { once: true });
    removeAbortListener = () => intent.signal.removeEventListener('abort', onAbort);
    if (intent.signal.aborted) onAbort();
    deadlineTimer = setTimeout(
      () => reject(synchronizedError('start-deadline-missed')),
      Math.max(1, deadlineSeconds * 1_000),
    );
  });

  let captureArm: Promise<void>;
  try {
    captureArm = intent.armCapture(
      context,
      captureStartContextFrame,
      contextGeneration,
      anchorContextFrame,
    );
  } catch {
    removeAbortListener();
    if (deadlineTimer !== null) clearTimeout(deadlineTimer);
    throw synchronizedError('capture-arm-failed');
  }

  try {
    await Promise.race([captureArm, guard]);
  } catch (error) {
    if (error instanceof SynchronizedRecordingPlaybackError) throw error;
    throw synchronizedError('capture-arm-failed');
  } finally {
    removeAbortListener();
    if (deadlineTimer !== null) clearTimeout(deadlineTimer);
  }
}

function waitForSynchronizedPlaybackConfirmation(
  intent: SynchronizedStartIntent,
  clock: SynchronizedRecordingPlaybackClock,
): Promise<SynchronizedRecordingPlaybackClock> {
  return new Promise((resolve, reject) => {
    let unsubscribe = (): void => undefined;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let finished = false;
    const finish = (
      value?: SynchronizedRecordingPlaybackClock,
      error?: SynchronizedRecordingPlaybackError,
    ): void => {
      if (finished) return;
      finished = true;
      unsubscribe();
      if (pollTimer !== null) clearInterval(pollTimer);
      if (error) reject(error);
      else if (value) resolve(value);
      else reject(synchronizedError('playback-start-failed'));
    };
    const inspect = (): void => {
      if (intent.signal.aborted) {
        finish(undefined, synchronizedError('cancelled'));
        return;
      }
      if (!bridge.installed || bridge.controller === null) {
        finish(undefined, synchronizedError('bridge-unavailable'));
        return;
      }
      const state = useStore.getState();
      if (
        state.project !== intent.projectSnapshot
        || state.audioRecordingOperationId !== intent.operationId
      ) {
        finish(undefined, synchronizedError('stale-operation'));
        return;
      }
      if (!synchronizedRecordingModeMatchesTransport(
        intent.cycle,
        intent.punch,
        state.transport,
      )) {
        finish(
          undefined,
          synchronizedError(
            intent.cycle || intent.punch ? 'stale-request' : 'loop-enabled',
          ),
        );
        return;
      }
      if (state.transport.positionBeat !== intent.startBeat) {
        finish(undefined, synchronizedError('stale-request'));
        return;
      }
      if (
        state.transport.phase === 'playing'
        && state.transport.playbackRequestId === clock.requestId
      ) {
        finish(clock);
        return;
      }
      if (
        state.transport.playbackRequestId !== clock.requestId
        || state.transport.phase === 'stopped'
      ) {
        finish(undefined, synchronizedError('playback-start-failed'));
      }
    };
    unsubscribe = useStore.subscribe(inspect);
    // Bridge teardown itself is not a Zustand transition. A small bounded poll
    // closes that otherwise silent race while startup is awaiting confirmation.
    pollTimer = setInterval(inspect, SYNCHRONIZED_ANCHOR_POLL_MS);
    inspect();
  });
}

/** Map bounded startup failures to the transport issue vocabulary. */
export function classifyPlaybackStartFailure(
  error: unknown,
): Exclude<AudioIssue, 'interrupted' | null> {
  if (error instanceof AutomationWriteLimitError) return 'audio-resource-limit';
  if (error instanceof ScheduleEventLimitError || error instanceof AudioClipPlanLimitError) {
    return 'event-limit-exceeded';
  }
  if (error instanceof AudioAssetPlaybackError) {
    if (error.code === 'asset-missing') return 'audio-asset-missing';
    if (error.code === 'asset-changed') return 'audio-asset-changed';
    if (error.code === 'decode-failed') return 'audio-decode-failed';
    if (error.code === 'resource-limit') return 'audio-resource-limit';
    if (error.code === 'resolver-unavailable' || error.code === 'asset-unavailable') {
      return 'audio-asset-unavailable';
    }
  }
  if (error instanceof AudioRoutingGraphError && error.code === 'graph-node-limit') {
    return 'audio-resource-limit';
  }
  if (error instanceof AudioWarpDspError) {
    return error.code === 'resource-limit'
      ? 'audio-resource-limit'
      : 'audio-warp-failed';
  }
  if (error instanceof AudioWarpPlanError) {
    return error.code === 'resource-limit'
      ? 'audio-resource-limit'
      : 'audio-warp-failed';
  }
  return 'start-failed';
}

/** File-state failures should refresh the store's runtime availability evidence. */
export function shouldRefreshAudioAssetIssuesAfterFailure(error: unknown): boolean {
  return error instanceof AudioAssetPlaybackError && (
    error.code === 'asset-missing' ||
    error.code === 'asset-changed' ||
    error.code === 'asset-unavailable'
  );
}

/**
 * Resolve persisted transport loop state into a scheduler-safe region.
 * Invalid enabled bounds intentionally recover to the whole song so the loop
 * control remains useful even for older projects that stored the 0..0 default.
 */
export function normalizeTransportLoop(
  enabled: boolean,
  startBeat: number,
  endBeat: number,
  projectLength: number,
): LoopRegion | null {
  if (!enabled || !Number.isFinite(projectLength) || projectLength <= 0) {
    return null;
  }
  return safeLoopBounds(startBeat, endBeat, projectLength);
}

/**
 * Build the live-session tail plan from its immutable schedule snapshot.
 *
 * Effects may be edited while the session is active, so effects from the latest
 * matching track id are merged in. Audibility is conservative: once a track has
 * fed the live graph, muting it at the boundary must not erase delay/reverb
 * energy that is already circulating through that graph.
 */
export function planRuntimeAudioTail(
  projectSnapshot: Project,
  latestTracks: readonly Track[],
  rawEvents: readonly ScheduledEvent[],
  startBeat: number,
  endBeat: number,
  everAudibleTrackIds: ReadonlySet<string>,
  sampleRate: number = DEFAULT_AUDIO_TAIL_SAMPLE_RATE,
  everAudibleEdgeIds?: ReadonlySet<string>,
  latestAudioRouting: AudioRouting = projectSnapshot.audioRouting,
  additionalSources: readonly AudioTailSource[] = [],
): ReturnType<typeof planAudioTail> {
  const latestById = new Map(latestTracks.map((track) => [track.id, track]));
  const planningTracks = projectSnapshot.tracks.map((snapshotTrack) => {
    const latestTrack = latestById.get(snapshotTrack.id);
    const effects = latestTrack?.effects ?? snapshotTrack.effects;
    if (snapshotTrack.type === 'master') {
      return { ...snapshotTrack, effects };
    }
    return {
      ...snapshotTrack,
      effects,
      mute: !everAudibleTrackIds.has(snapshotTrack.id),
      solo: false,
    };
  });
  const planningProject: Project = {
    ...projectSnapshot,
    tracks: planningTracks,
    audioRouting: latestAudioRouting,
  };
  const resolvedEvents = rawEvents.flatMap((event) => {
    const resolved = resolveDrumOccurrence(event, event.beat);
    return resolved ? [resolved] : [];
  });
  const { tempo } = createProjectMusicalTime(planningProject);
  const audioSources = planAudioClipTailSources(planningProject, {
    startBeat,
    endBeat,
    tempo,
  });

  const compiled = requireCompiledRouting(planningProject);
  const currentMix = resolveAudioRoutingMix(planningProject, compiled);

  return planAudioTail(
    planningProject,
    resolvedEvents,
    startBeat,
    endBeat,
    sampleRate,
    [...audioSources, ...additionalSources],
    {
      plan: compiled,
      audibleChannelIds: everAudibleTrackIds,
      activeEdgeIds: everAudibleEdgeIds ?? currentMix.activeEdgeIds,
    },
  );
}

/**
 * Stop transport-owned controls and leave the audio graph connected until its
 * absolute tail deadline. The returned cancellation is used by manual stop,
 * supersession, context interruption, and bridge disposal.
 */
export function beginRuntimeNaturalDrain(controls: NaturalDrainControls): () => void {
  controls.scheduler.stop();
  controls.stopPositionUpdates();
  controls.cancelMetronomeClicks();

  const now = controls.now();
  const safeTailSeconds = Number.isFinite(controls.tailSeconds)
    ? Math.max(0, controls.tailSeconds)
    : 0;
  const cleanupDeadline = controls.projectEndTime + safeTailSeconds;
  const safePostLimiterTailSeconds = Number.isFinite(controls.postLimiterTailSeconds)
    ? Math.min(safeTailSeconds, Math.max(0, controls.postLimiterTailSeconds))
    : 0;
  const fadeEndTime = cleanupDeadline - safePostLimiterTailSeconds;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let settled = false;

  const complete = (): void => {
    if (settled) return;
    settled = true;
    timer = null;
    controls.onComplete();
  };

  if (!Number.isFinite(now) || !Number.isFinite(cleanupDeadline) || cleanupDeadline <= now) {
    complete();
    return () => {
      settled = true;
    };
  }

  if (safeTailSeconds > 0) {
    const fadeStartTime = Math.max(now, fadeEndTime - FINAL_TAIL_FADE_SECONDS);
    const fadeFromValue = Number.isFinite(controls.output.gain.value)
      ? controls.output.gain.value
      : 1;
    controls.output.gain.cancelScheduledValues(fadeStartTime);
    if (fadeEndTime <= fadeStartTime) {
      controls.output.gain.setValueAtTime(0, fadeStartTime);
    } else {
      controls.output.gain.setValueAtTime(fadeFromValue, fadeStartTime);
      controls.output.gain.linearRampToValueAtTime(0, fadeEndTime);
    }
  }

  timer = setTimeout(
    complete,
    Math.ceil((cleanupDeadline - now) * 1_000),
  );
  return () => {
    if (settled) return;
    settled = true;
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
}

/**
 * Dispose audio captured from an obsolete Project topology, including a
 * naturally draining session whose transport is already stopped.
 */
export function stopRuntimePlaybackForProjectTopologyChange(
  previousProject: Project,
  nextProject: Project,
  stop: () => void,
): boolean {
  if (!hasPlaybackTopologyChanged(previousProject, nextProject)) return false;
  stop();
  return true;
}

type RuntimeStopTransportSnapshot = Readonly<{
  phase: 'stopped' | 'starting' | 'playing';
  playbackRequestId: number;
}>;

/**
 * Whether the transport subscription owns disposal for the same atomic store
 * publication. Project topology remains the owner when an already-stopped
 * transport may still have a naturally draining session.
 */
export function transportTransitionOwnsRuntimeStop(
  previous: RuntimeStopTransportSnapshot,
  next: RuntimeStopTransportSnapshot,
): boolean {
  return next.phase === 'stopped'
    && (
      previous.phase !== next.phase
      || previous.playbackRequestId !== next.playbackRequestId
    );
}

/** Capture commits keep the exact frozen playback generation and natural tail alive. */
export function automationCaptureCommitPreservesRuntimeSession(
  previousRequestId: number,
  nextRequestId: number,
  captureCommitRequestId: number | null,
): boolean {
  return captureCommitRequestId !== null
    && captureCommitRequestId === previousRequestId
    && previousRequestId === nextRequestId;
}

/** A target-scoped Read scalar commit keeps the same playback generation. */
export function automationReadScalarCommitPreservesRuntimeSession(
  previousRequestId: number,
  nextRequestId: number,
  marker: Readonly<{ playbackRequestId: number }> | null,
): boolean {
  return marker !== null
    && marker.playbackRequestId === previousRequestId
    && previousRequestId === nextRequestId;
}

function effectiveMasterTrack(project: Project): Track | null {
  const trackId = effectiveMasterTrackId(project);
  return trackId === null
    ? null
    : project.tracks.find((track) => track.id === trackId) ?? null;
}

function isEffectiveMasterVolumeTarget(
  project: Project,
  target: AutomationTarget,
): boolean {
  const master = effectiveMasterTrack(project);
  return master !== null
    && target.trackId === master.id
    && target.type === 'track-volume';
}

function hasEnabledMasterVolumeLane(project: Project): boolean {
  const master = effectiveMasterTrack(project);
  if (!master) return false;
  const lane = automationLaneForTrack(
    project.automationLanes,
    master.id,
    'track-volume',
  );
  return lane !== null
    && isAutomationReadEnabled(project.automationReadState, lane, suspendedGroups());
}

function applyRuntimeReadScalarMixState(
  session: RuntimeSession,
  project: Project,
  targets: readonly AutomationTarget[],
  when: number,
): boolean {
  const master = effectiveMasterTrack(project);
  const targetsForMasterId = master
    ? targets.filter((target) => target.trackId === master.id)
    : [];
  const masterTargets = targets.filter((target) =>
    isEffectiveMasterVolumeTarget(project, target));
  const trackTargets = targets.filter((target) =>
    !isEffectiveMasterVolumeTarget(project, target));

  if (targetsForMasterId.length !== masterTargets.length) return false;
  if (masterTargets.length > 0) {
    if (hasEnabledMasterVolumeLane(project)) {
      return false;
    }
    if (session.masterAutomation.isAutomationOverridden(when)) {
      throw new Error('A manual automation override owns the Master fader.');
    }
  }

  if (!applyReadScalarMixState(
    session.graphs,
    project,
    trackTargets,
    when,
    session.routingPlan, suspendedGroups(),
  )) {
    return false;
  }

  if (masterTargets.length > 0) {
    if (
      !master
      || !session.masterAutomation.applyScalar(master.volume, when, 'smoothed')
    ) {
      throw new Error('The live Master fader is unavailable.');
    }
  }
  return true;
}

function replaceRuntimePlaybackAtCurrentPosition(
  playbackRequestId: number,
  exactPositionBeat: number,
): boolean {
  const before = useStore.getState();
  if (
    before.transport.phase === 'stopped'
    || before.transport.playbackRequestId !== playbackRequestId
    || !Number.isFinite(exactPositionBeat)
    || exactPositionBeat < 0
  ) {
    return false;
  }
  before.updatePlaybackPosition(playbackRequestId, exactPositionBeat);
  const synchronized = useStore.getState();
  if (
    synchronized.transport.phase !== 'playing'
    || synchronized.transport.playbackRequestId !== playbackRequestId
    || synchronized.transport.positionBeat !== exactPositionBeat
  ) {
    return false;
  }
  synchronized.interruptPlayback(playbackRequestId, 'interrupted');
  const stopped = useStore.getState();
  if (
    stopped.transport.phase !== 'stopped'
    || stopped.transport.playbackRequestId === playbackRequestId
    || stopped.transport.positionBeat !== exactPositionBeat
  ) {
    return false;
  }
  stopped.play();
  const replacement = useStore.getState().transport;
  return replacement.phase === 'starting'
    && replacement.positionBeat === exactPositionBeat;
}

/**
 * Install the store subscriptions. Idempotent — safe to call from multiple
 * component mounts. Returns a teardown function owned by the first caller.
 */
export function initAudioBridge(): () => void {
  if (bridge.installed) {
    return () => {
      /* already installed; teardown is owned by the first caller */
    };
  }
  bridge.installed = true;

  const controller = new PlaybackController<RuntimeSession>({
    getRequestState: () => {
      const { transport } = useStore.getState();
      return {
        phase: transport.phase,
        requestId: transport.playbackRequestId,
      };
    },
    createSession: (requestId, handlers, isCurrent) =>
      createRuntimeSession(requestId, handlers, isCurrent),
    confirmStarted: (requestId) => {
      useStore.getState().confirmPlaybackStarted(requestId);
      // The session was built from the Project of its start request. A note
      // edit adopted while it was starting is applied before the first audible
      // look-ahead window can drift further; seek replacements start here too.
      // A rename or mixer edit during startup changes nothing to rebuild.
      const started = bridge.controller?.activeSession;
      if (started && hasScheduleContentChanged(started.scheduleProject, useStore.getState().project)) {
        applyPendingScheduleEdit();
      }
    },
    failStart: (requestId, error) => {
      const store = useStore.getState();
      store.failPlaybackStart(requestId, classifyPlaybackStartFailure(error));
      if (shouldRefreshAudioAssetIssuesAfterFailure(error)) {
        void store.refreshAudioAssetIssues();
      }
    },
    finish: (requestId) => useStore.getState().finishPlayback(requestId),
    interrupt: (requestId) => useStore.getState().interruptPlayback(requestId),
  });
  bridge.controller = controller;

  // React to transport intent. Invoking requestStart synchronously is important:
  // AudioContext construction stays inside the originating click/key gesture.
  const unsubTransport = useStore.subscribe((next, previous) => {
    const current = next.transport;
    const prior = previous.transport;
    if (
      current.phase === prior.phase &&
      current.playbackRequestId === prior.playbackRequestId
    ) {
      return;
    }
    if (current.phase === 'starting') stopRuntimeAudition();
    controller.reconcile({
      phase: current.phase,
      requestId: current.playbackRequestId,
    });
  });

  // Note-content edits are coalesced to one rebuild on the next timer turn, so
  // a drag that commits many Project states rebuilds the schedule once.
  let scheduleEditTimer: ReturnType<typeof setTimeout> | null = null;
  // The running session survived this Project commit: advance its topology
  // baseline and queue a schedule rebuild when the commit changed content.
  // Returns false when the commit changed topology beyond what its kind
  // accepts: the baseline then stays put and playback stops right away.
  function keepSessionAcross(
    project: Project,
    previousProject: Project,
    accepted: KeptSessionChange,
  ): boolean {
    const session = bridge.controller?.activeSession;
    if (!session?.scheduler.isRunning) return true;
    if (keptSessionTopologyChanged(session.topologyBaseline, project, accepted)) {
      useStore.getState().interruptPlayback(session.requestId, 'interrupted');
      return false;
    }
    session.topologyBaseline = project;
    if (scheduleEditTimer === null && hasScheduleContentChanged(previousProject, project)) {
      scheduleEditTimer = setTimeout(applyPendingScheduleEdit, 0);
    }
    return true;
  }
  function applyPendingScheduleEdit(): void {
    if (scheduleEditTimer !== null) clearTimeout(scheduleEditTimer);
    scheduleEditTimer = null;
    const session = bridge.controller?.activeSession;
    if (!session?.scheduler.isRunning) return;
    const state = useStore.getState();
    if (
      state.project === session.scheduleProject
      || state.transport.phase !== 'playing'
      || state.transport.playbackRequestId !== session.requestId
      || state.project.id !== session.projectSnapshot.id
    ) {
      return;
    }
    if (hasPlaybackTopologyChanged(session.topologyBaseline, state.project)) {
      // Every commit that keeps the session advances its baseline, so this is
      // a topology change nothing else stopped. Never drop the edit silently.
      useStore.getState().interruptPlayback(session.requestId, 'interrupted');
      return;
    }
    try {
      applyRuntimeScheduleContentEdit(session, state.project, getAudioEngine().now());
    } catch {
      // An edit past the schedule budget cannot be half-applied: stop the
      // session like any other live resource failure.
      useStore.getState().interruptPlayback(session.requestId, 'audio-resource-limit');
    }
  }

  // Dispose sessions captured from obsolete topology, including a natural
  // drain whose transport already reached stopped. Apply compatible mixer
  // changes to the accepted running session only.
  const unsubProject = useStore.subscribe((next, previous) => {
    if (next.project === previous.project) return;
    if (automationCaptureCommitPreservesRuntimeSession(
      previous.transport.playbackRequestId,
      next.transport.playbackRequestId,
      next.automationRecordingCommitRequestId,
    )) {
      // The active pass intentionally keeps playing its frozen session snapshot.
      // This also preserves an already-started natural tail. Later note edits
      // are checked against this commit, not the startup snapshot.
      keepSessionAcross(next.project, previous.project, 'automation');
      return;
    }
    if (automationReadScalarCommitPreservesRuntimeSession(
      previous.transport.playbackRequestId,
      next.transport.playbackRequestId,
      next.automationReadScalarCommit,
    )) {
      const session = controller.activeSession;
      if (!session?.scheduler.isRunning) return;
      // A transaction rollback is marked as a read-scalar commit too and may
      // carry a clip move back: check topology before touching the mix.
      if (!keepSessionAcross(next.project, previous.project, 'mix')) return;
      try {
        const applied = applyRuntimeReadScalarMixState(
          session,
          next.project,
          next.automationReadScalarCommit!.targets,
          getAudioEngine().now(),
        );
        if (!applied) {
          const replaced = replaceRuntimePlaybackAtCurrentPosition(
            next.transport.playbackRequestId,
            session.scheduler.currentBeat(),
          );
          if (!replaced) {
            const current = useStore.getState();
            current.interruptPlayback(
              current.transport.playbackRequestId,
              'interrupted',
            );
          }
        }
      } catch {
        useStore.getState().interruptPlayback(
          next.transport.playbackRequestId,
          'audio-resource-limit',
        );
      }
      return;
    }
    // commitProject moves an active/starting transport to stopped before store
    // subscribers run. In that case unsubTransport already owns the single
    // controller stop. The Project subscriber remains responsible for a
    // topology change while transport is already stopped, notably a natural
    // drain whose graph still owns audible tail resources.
    const transportStopOwnsInvalidation = transportTransitionOwnsRuntimeStop(
      previous.transport,
      next.transport,
    );
    if (
      stopRuntimePlaybackForProjectTopologyChange(
        previous.project,
        next.project,
        () => {
          if (!transportStopOwnsInvalidation) controller.stop();
        },
      )
    ) {
      return;
    }
    if (!keepSessionAcross(next.project, previous.project, 'mix')) return;
    const trackMixChanged = previous.project.bpm !== next.project.bpm || hasLiveTrackMixScalarChanged(
      previous.project.tracks,
      next.project.tracks,
    );
    const audibilityChanged = !trackMixChanged && hasLiveMixChanged(previous.project.tracks, next.project.tracks);
    const routingMixChanged = hasLiveRoutingMixChanged(
      previous.project.audioRouting,
      next.project.audioRouting,
    );
    const vcaChanged = hasLiveMixChanged(next.project.tracks, next.project.tracks,
      previous.project.vcaGroups, next.project.vcaGroups);
    if (!trackMixChanged && !audibilityChanged && !routingMixChanged && !vcaChanged) return;
    const previousMasterMix = resolveMasterMix(previous.project.tracks);
    const nextMasterMix = resolveMasterMix(next.project.tracks);
    const masterMixChanged = previousMasterMix.trackId !== nextMasterMix.trackId
      || previousMasterMix.gain !== nextMasterMix.gain;
    const session = controller.activeSession;
    if (!session?.scheduler.isRunning) return;
    if (masterMixChanged && hasEnabledMasterVolumeLane(next.project)) {
      // Changing the base scalar changes the value before the first point and
      // after loop wrap. Rebuild from the accepted Project instead of
      // cancelling just part of the frozen Master lookahead.
      useStore.getState().interruptPlayback(
        next.transport.playbackRequestId,
        'interrupted',
      );
      return;
    }
    try {
      // Effect edits are live updates, so they must satisfy the same static-node
      // budget as startup before Master or any channel is mutated.
      if (trackMixChanged) {
        assertRoutingGraphNodeBudget(next.project, session.routingPlan, 'live');
      }
      const routingMix = resolveAudioRoutingMix(next.project, session.routingPlan);
      if (routingMixChanged && next.project.audioRouting.sends.some((send, index) => {
        const prior = previous.project.audioRouting.sends[index];
        return (send.gain !== prior?.gain || send.enabled !== prior?.enabled) &&
          next.project.automationLanes.some((lane) => lane.target.type === 'track-send-level'
            && lane.target.sendId === send.id && activeRead(next.project, lane));
      })) {
        // The queued curve uses the session's send base value. A routing
        // scalar edit still needs a fresh curve, unlike a channel Mute/Solo.
        useStore.getState().interruptPlayback(next.transport.playbackRequestId, 'interrupted');
        return;
      }
      for (const trackId of routingMix.audibleChannelIds) {
        if (session.graphs.has(trackId)) {
          session.everAudibleTrackIds.add(trackId);
        }
      }
      for (const edgeId of routingMix.activeEdgeIds) {
        session.everAudibleEdgeIds.add(edgeId);
      }
      const now = getAudioEngine().now();
      if (
        masterMixChanged
        && !session.masterAutomation.applyScalar(
          nextMasterMix.gain,
          now,
          'smoothed',
        )
      ) {
        throw new Error('A manual automation override owns the Master fader.');
      }
      if (trackMixChanged || vcaChanged) {
        applyMixState(session.graphs, next.project, now, session.routingPlan, trackMixChanged ? 'full' : 'vca', routingMix);
      } else {
        applyRoutingMixState(
          session.graphs,
          next.project,
          now,
          session.routingPlan,
          routingMix,
        );
      }
    } catch {
      // The Project change remains adopted and undoable, but the old session no
      // longer matches it. Stop and dispose the whole graph instead of exposing
      // a partially rebuilt mix or throwing out of the store subscriber.
      useStore.getState().interruptPlayback(
        next.transport.playbackRequestId,
        'audio-resource-limit',
      );
    }
  });

  bridge.unsub = [unsubTransport, unsubProject];
  controller.reconcile();

  return () => {
    if (bridge.controller !== controller) return;
    // onStop may synchronously request another audition during teardown.
    bridge.installed = false;
    bridge.controller = null;
    if (scheduleEditTimer !== null) clearTimeout(scheduleEditTimer);
    scheduleEditTimer = null;
    for (const unsubscribe of bridge.unsub) unsubscribe();
    bridge.unsub = [];
    stopRuntimeAudition();
    controller.dispose();
  };
}

/**
 * Dispose active or naturally draining runtime audio before an exclusive
 * non-transport operation reuses the shared Master graph.
 */
export function stopRuntimePlaybackAudio(): void {
  stopRuntimeAudition();
  bridge.controller?.stop();
}

/**
 * Start one transport generation whose playback and microphone capture share
 * an exact future AudioContext frame.
 *
 * The store performs the operation/loop/position transition atomically. This
 * layer owns the realtime preparation, render-thread arm acknowledgement and
 * confirmation barrier at the selected context frame.
 */
export function startSynchronizedRecordingPlayback(
  options: StartSynchronizedRecordingPlaybackOptions,
): Promise<SynchronizedRecordingPlaybackClock> {
  const state = useStore.getState();
  if (options.signal.aborted) {
    return Promise.reject(synchronizedError('cancelled'));
  }
  if (
    state.project !== options.projectSnapshot
    || state.audioRecordingOperationId !== options.operationId
  ) {
    return Promise.reject(synchronizedError('stale-operation'));
  }
  if (
    (options.cycle !== undefined && options.punch !== undefined)
    || (
      options.cycle
      && (
        !isValidSynchronizedRecordingCycle(
          options.cycle,
          options.projectSnapshot.lengthBeats,
        )
        || options.startBeat !== options.cycle.loopStartBeat
      )
    )
    || (
      options.punch
      && !isValidSynchronizedRecordingPunch(
        options.punch,
        options.projectSnapshot,
        options.startBeat,
      )
    )
  ) {
    return Promise.reject(synchronizedError('invalid-start'));
  }
  if (!synchronizedRecordingModeMatchesTransport(
    options.cycle,
    options.punch,
    state.transport,
  )) {
    return Promise.reject(
      synchronizedError(
        options.cycle || options.punch ? 'stale-request' : 'loop-enabled',
      ),
    );
  }
  if (
    !Number.isFinite(options.startBeat)
    || options.startBeat < 0
    || options.startBeat >= options.projectSnapshot.lengthBeats
  ) {
    return Promise.reject(synchronizedError('invalid-start'));
  }
  if (state.transport.phase !== 'stopped') {
    return Promise.reject(synchronizedError('request-rejected'));
  }
  if (!bridge.installed || bridge.controller === null) {
    return Promise.reject(synchronizedError('bridge-unavailable'));
  }

  const expectedRequestId = state.transport.playbackRequestId + 1;
  const frozenCycle = options.cycle
    ? Object.freeze({ ...options.cycle })
    : undefined;
  const frozenPunch = options.punch
    ? Object.freeze({ ...options.punch })
    : undefined;
  let resolveClock!: (clock: SynchronizedRecordingPlaybackClock) => void;
  let rejectClock!: (error: SynchronizedRecordingPlaybackError) => void;
  const clockPromise = new Promise<SynchronizedRecordingPlaybackClock>((resolve, reject) => {
    resolveClock = resolve;
    rejectClock = reject;
  });
  const intent: SynchronizedStartIntent = {
    ...options,
    ...(frozenCycle ? { cycle: frozenCycle } : {}),
    ...(frozenPunch ? { punch: frozenPunch } : {}),
    requestId: expectedRequestId,
    claimed: false,
    settled: false,
    resolveClock,
    rejectClock,
    clockPromise,
    removeAbortListener: () => undefined,
  };
  synchronizedStartIntents.set(expectedRequestId, intent);

  const requestId = state.startAudioRecordingPlayback(
    options.operationId,
    options.startBeat,
    frozenCycle,
    frozenPunch,
  );
  if (requestId !== expectedRequestId) {
    synchronizedStartIntents.delete(expectedRequestId);
    if (requestId !== null) stopSynchronizedRecordingPlayback(requestId);
    rejectSynchronizedIntent(intent, synchronizedError('request-rejected'));
    return clockPromise;
  }

  // Zustand subscribers run before the action returns. The bridge therefore
  // must have claimed this intent synchronously; otherwise no controller owns
  // the accepted transport generation and the promise could never settle.
  if (!intent.claimed) {
    synchronizedStartIntents.delete(requestId);
    stopSynchronizedRecordingPlayback(requestId);
    rejectSynchronizedIntent(intent, synchronizedError('bridge-unavailable'));
    return clockPromise;
  }

  const onAbort = (): void => {
    synchronizedStartIntents.delete(requestId);
    rejectSynchronizedIntent(intent, synchronizedError('cancelled'));
    stopSynchronizedRecordingPlayback(requestId);
    if (!intent.claimed) intent.removeAbortListener();
  };
  options.signal.addEventListener('abort', onAbort, { once: true });
  intent.removeAbortListener = () => options.signal.removeEventListener('abort', onAbort);
  if (options.signal.aborted) onAbort();

  return clockPromise.then((clock) =>
    waitForSynchronizedPlaybackConfirmation(intent, clock)
  ).catch((error: unknown) => {
    stopSynchronizedRecordingPlayback(requestId);
    if (!intent.claimed) intent.removeAbortListener();
    throw error;
  });
}

/** Snapshot the live transport anchor without scheduling another playback request. */
export function currentQuickPunchClock(): SynchronizedRecordingPlaybackClock | null {
  const session = bridge.controller?.activeSession;
  const state = useStore.getState();
  const engine = getAudioEngine();
  const context = engine.audioContext;
  if (!session || !context || context.state !== 'running' || session.loop
    || state.transport.phase !== 'playing' || state.transport.loopEnabled || state.transport.punchEnabled
    || session.scheduleProject !== state.project || session.requestId !== state.transport.playbackRequestId
    || session.contextGeneration !== engine.contextGeneration) return null;
  return {
    context, sampleRate: context.sampleRate, contextGeneration: session.contextGeneration,
    anchorContextFrame: Math.round(session.anchorTime * context.sampleRate),
    anchorBeat: session.anchorBeat, tempo: session.tempo, requestId: session.requestId,
    projectSnapshot: state.project,
  };
}

/** Stop only the exact synchronized playback generation named by the caller. */
export function stopSynchronizedRecordingPlayback(requestId: number): boolean {
  if (!Number.isSafeInteger(requestId) || requestId < 0) return false;
  const state = useStore.getState();
  if (
    state.transport.phase === 'stopped'
    || state.transport.playbackRequestId !== requestId
  ) {
    return false;
  }
  state.stop();
  const stopped = useStore.getState().transport;
  return stopped.phase === 'stopped' && stopped.playbackRequestId !== requestId;
}

/** Reserve startup atomically through verified decoded lease acquisition. */
export async function acquireRuntimeProjectAudioBuffers(
  project: Project,
  context: AudioContext,
  isCurrent: () => boolean,
  externalSignal?: AbortSignal,
): Promise<AudioClipPlaybackBufferLease> {
  const controller = new AbortController();
  const generation = useStore.getState().transport.playbackRequestId;
  const abort = (): void => controller.abort();
  externalSignal?.addEventListener('abort', abort, { once: true });
  if (externalSignal?.aborted) controller.abort();
  const unsubscribe = useStore.subscribe((state) => {
    if (
      state.transport.playbackRequestId !== generation
      || state.transport.phase === 'stopped'
      || !isCurrent()
    ) controller.abort();
  });
  try {
    return await acquireRuntimeProjectAudioBuffersForGeneration(
      project,
      context,
      isCurrent,
      generation,
      controller.signal,
    );
  } finally {
    unsubscribe();
    externalSignal?.removeEventListener('abort', abort);
  }
}

async function acquireRuntimeProjectAudioBuffersForGeneration(
  project: Project,
  context: AudioContext,
  isCurrent: () => boolean,
  generation: number,
  signal: AbortSignal,
  currentGeneration = () => useStore.getState().transport.playbackRequestId,
): Promise<AudioClipPlaybackBufferLease> {
  const audioAssetCache = getAudioAssetPlaybackCache();
  const derivedCache = getAudioClipBufferCache();
  // Only active leases and in-flight decodes survive; reclaimable LRU entries
  // cannot create a false process-level reservation failure.
  audioAssetCache.clearUnused();
  if (!projectHasReferencedReadyAudioAssets(project)) {
    const source = await acquireProjectAudioBuffers({ assets: [], estimatedDecodedBytes: 0 }, context, {
      cache: audioAssetCache,
    });
    return acquireAudioClipPlaybackBuffers(
      project,
      { assets: [], estimatedDecodedBytes: 0 },
      source,
      context,
      { signal, generation, currentGeneration },
    );
  }

  const retainedDecodedBytes = audioAssetCache.retainedDecodedBytes;
  let warpResources = estimateAudioWarpResourcePeakBytes(project, derivedCache);
  const estimate = assertProjectAudioAssetCombinedResourceBudget(
    project,
    context.sampleRate,
    retainedDecodedBytes,
    warpResources.estimatedPeakBytes,
  );
  const reservation = reserveProjectAudioAssetResourceBudget(
    project,
    estimate.estimatedPeakBytes - warpResources.retainedDerivedBytes,
  );
  try {
    const preparedAudio = await preflightProjectAudioAssets(project, {
      cache: audioAssetCache,
      signal,
      targetSampleRate: context.sampleRate,
    });
    // Cache state can change while resolver I/O is pending. Recompute and
    // atomically resize before decode/Worker allocation; retained cache PCM
    // already owns its own shared-ledger reservation.
    warpResources = estimateAudioWarpResourcePeakBytes(project, derivedCache);
    const currentEstimate = assertProjectAudioAssetCombinedResourceBudget(
      project,
      context.sampleRate,
      retainedDecodedBytes,
      warpResources.estimatedPeakBytes,
    );
    reservation.resize(
      currentEstimate.estimatedPeakBytes - warpResources.retainedDerivedBytes,
    );
    if (!isCurrent()) throw new CancelledPlaybackRequest();
    if (String(context.state) !== 'running') {
      throw new Error(`AudioContext left the running state (${String(context.state)}).`);
    }
    const sourceBuffers = await acquireProjectAudioBuffers(preparedAudio, context, {
      cache: audioAssetCache,
      signal,
    });
    if (!isCurrent()) {
      sourceBuffers.release();
      throw new CancelledPlaybackRequest();
    }
    const audioBuffers = await acquireAudioClipPlaybackBuffers(
      project,
      preparedAudio,
      sourceBuffers,
      context,
      {
        cache: derivedCache,
        resourceBudget: reservation,
        signal,
        generation,
        currentGeneration,
      },
    );
    if (!isCurrent()) {
      audioBuffers.release();
      throw new CancelledPlaybackRequest();
    }
    // The active decoded lease is now visible through retainedDecodedBytes, so
    // subsequent live/WAV/import reservations will include it directly.
    reservation.release();
    return audioBuffers;
  } catch (error) {
    reservation.release();
    throw error;
  }
}

/** Build and start one fully isolated render session. */
async function createRuntimeSession(
  requestId: number,
  handlers: PlaybackSessionHandlers,
  isCurrent: () => boolean,
): Promise<RuntimeSession> {
  const synchronizedIntent = takeSynchronizedStartIntent(requestId);
  try {
    return await createRuntimeSessionImpl(
      requestId,
      handlers,
      isCurrent,
      synchronizedIntent,
    );
  } catch (error) {
    if (synchronizedIntent) {
      rejectSynchronizedIntent(
        synchronizedIntent,
        classifySynchronizedIntentFailure(synchronizedIntent, requestId, error),
      );
      synchronizedIntent.removeAbortListener();
    }
    throw error;
  }
}

async function createRuntimeSessionImpl(
  requestId: number,
  handlers: PlaybackSessionHandlers,
  isCurrent: () => boolean,
  synchronizedIntent: SynchronizedStartIntent | null,
  audition?: RuntimeAudition,
): Promise<RuntimeSession> {
  const initialStore = useStore.getState();
  const persistedProject = initialStore.project;
  const project = audition?.project ?? (synchronizedIntent
    ? persistedProject
    : projectForAudioWarpAudition(
        persistedProject,
        initialStore.audioWarpAuditionClipId,
      ));
  const transport = initialStore.transport;
  if (synchronizedIntent) {
    if (synchronizedIntent.signal.aborted) throw synchronizedError('cancelled');
    if (
      persistedProject !== synchronizedIntent.projectSnapshot
      || initialStore.audioRecordingOperationId !== synchronizedIntent.operationId
    ) {
      throw synchronizedError('stale-operation');
    }
    if (
      transport.phase !== 'starting'
      || transport.playbackRequestId !== requestId
      || transport.positionBeat !== synchronizedIntent.startBeat
    ) {
      throw synchronizedError('stale-request');
    }
    if (!synchronizedRecordingModeMatchesTransport(
      synchronizedIntent.cycle,
      synchronizedIntent.punch,
      transport,
    )) {
      throw synchronizedError(
        synchronizedIntent.cycle || synchronizedIntent.punch
          ? 'stale-request'
          : 'loop-enabled',
      );
    }
  }
  const engine = getAudioEngine();
  const routingPlan = requireCompiledRouting(project);
  const staticNodes = assertRoutingGraphNodeBudget(project, routingPlan, 'live');
  // Context activation must begin in the originating click/key stack. Asset
  // I/O is asynchronous, so live playback starts this promise immediately and
  // still withholds every TrackGraph/source until preflight and decode succeed.
  // WAV export has no gesture constraint and preflights before OfflineContext.
  const contextActivation = engine.ensureContext();
  void contextActivation.catch(() => {
    // The authoritative rejection is awaited below if this request survives.
  });
  const {
    context,
    master: engineMaster,
    contextGeneration,
  } = await contextActivation;
  if (!isCurrent()) throw new CancelledPlaybackRequest();
  if (String(context.state) !== 'running') {
    throw new Error(`AudioContext did not enter the running state (${String(context.state)}).`);
  }
  if (synchronizedIntent) {
    assertSynchronizedIntentCurrent(
      synchronizedIntent,
      context,
      contextGeneration,
      isCurrent,
    );
  }

  const { index: musicalTime, tempo } = createProjectMusicalTime(project);
  const lengthBeats = project.lengthBeats;
  const loop = normalizeTransportLoop(
    !audition && transport.loopEnabled,
    transport.loopStartBeat,
    transport.loopEndBeat,
    lengthBeats,
  );
  if (
    synchronizedIntent?.cycle
    && (
      loop === null
      || loop.startBeat !== synchronizedIntent.cycle.loopStartBeat
      || loop.endBeat !== synchronizedIntent.cycle.loopEndBeat
    )
  ) {
    throw synchronizedError('stale-request');
  }
  const transportTempo = loop ? loopBeatTimeMapping(tempo, loop) : tempo;
  const tempoChangeBeats = Object.freeze(
    project.tempoMap.slice(1).map((event) => event.beat),
  );
  // Audio Clip regions are immutable for this playback generation. Compile
  // and bound them once; 25 ms scheduler ticks perform only indexed overlap
  // queries and never rebuild the full project region list.
  const audioClipIndex = createAudioClipPlaybackIndex(project, { tempo });
  // Build and budget the immutable schedule before allocating per-track Web
  // Audio graphs. Oversized linked projects fail closed at this boundary.
  const { events: scheduleEvents, sources: scheduleNoteSources } = buildLiveSchedule(project);
  const scheduleIndex = createScheduleEventIndex(scheduleEvents, loop);
  if (loop) {
    const density = preflightLoopScheduleDensity(
      scheduleIndex,
      RUNTIME_SCHEDULE_DENSITY_WINDOW_BEATS,
      MAX_RUNTIME_EVENTS_PER_DENSITY_WINDOW,
    );
    if (!density.ok) {
      throw new ScheduleEventLimitError(
        density.limit,
        density.observed,
        'density',
        density.windowStartBeat,
      );
    }
  }

  let graphs = new Map<string, TrackGraph>();
  let sessionMasterGraph: SessionMasterGraph | null = null;
  const frozenSources = new Map<string, AudioBufferSourceNode>();
  const copies = new Map<string, { entry: ReturnType<typeof getFrozenEntry>; release: () => void }>();
  const cutoffLanes = activeFilterCutoffLanes(project);
  const stillFrozen = (id: string) => !(cutoffLanes.has(id) && suspendedGroups().includes('filter')) && copies.get(id)?.entry === getFrozenEntry(useStore.getState().project, id);
  let unsubscribeFreeze = () => {};
  function stopFrozen(id: string, source: AudioBufferSourceNode) {
    try { source.stop(); } catch { /* Startup may have failed before start(). */ }
    try { source.disconnect(); } catch { /* already disconnected */ }
    frozenSources.delete(id);
    copies.get(id)?.release();
    copies.delete(id);
  }
  const synths = new Map<string, ReturnType<typeof instrumentVoiceManager>>();
  const drums = new Map<string, DrumVoiceManager>();
  const audioVoices = new Map<string, AudioClipVoiceManager>();
  if (hasInsertAutomation(project, 'reverb')) {
    await prepareAutomatedReverb(context);
    if (!isCurrent()) throw new CancelledPlaybackRequest();
  }
  const audioBuffers = audition
    ? await acquireRuntimeProjectAudioBuffersForGeneration(
      project, context, isCurrent, requestId, audition.signal,
    )
    : await acquireRuntimeProjectAudioBuffers(project, context, isCurrent, synchronizedIntent?.signal);
  // Byte I/O and decode may have taken long enough for non-topological state
  // to change without superseding this request. Adopt the latest mix, seek
  // position, and metronome value only after the final await. Loop/topology
  // edits increment the request id and have already failed isCurrent above.
  const startupStore = useStore.getState();
  if (startupStore.project.id !== project.id ||
      startupStore.saveState.activationId !== initialStore.saveState.activationId || !isCurrent()) {
    audioBuffers.release();
    throw new CancelledPlaybackRequest();
  }
  if (synchronizedIntent) {
    try {
      assertSynchronizedIntentCurrent(
        synchronizedIntent,
        context,
        contextGeneration,
        isCurrent,
      );
      if (
        startupStore.project !== persistedProject
        || startupStore.transport.positionBeat !== synchronizedIntent.startBeat
      ) {
        throw synchronizedError('stale-operation');
      }
    } catch (error) {
      audioBuffers.release();
      throw error;
    }
  }
  const startupProject = audition?.project ?? startupStore.project;
  const startupTracks = startupProject.tracks;
  const startupTransport = startupStore.transport;
  const startBeat = (
    (!audition || audition.dynamic) &&
    Number.isFinite(startupTransport.positionBeat) &&
    startupTransport.positionBeat >= 0 &&
    startupTransport.positionBeat < lengthBeats
  ) ? startupTransport.positionBeat : 0;
  if (synchronizedIntent && startBeat !== synchronizedIntent.startBeat) {
    audioBuffers.release();
    throw synchronizedError('stale-request');
  }
  const metronomeOn = !audition && startupTransport.metronome;
  const now = engine.now();
  let session: RuntimeSession | null = null;
  let unsubscribeContext = () => {};
  let cancelNaturalDrainTimer = () => {};
  let disposed = false;
  const automationOwnership = Object.freeze({
    projectId: project.id,
    activationId: initialStore.saveState.activationId,
    playbackRequestId: requestId,
  });
  let automationRuntimeAttached = false;

  const stopPositionUpdates = (): void => {
    if (session?.positionTimer != null) {
      clearInterval(session.positionTimer);
      session.positionTimer = null;
    }
  };

  const cancelMetronomeClicks = (): void => {
    for (const click of session?.metronomeClicks ?? []) click.cancel();
    session?.metronomeClicks.clear();
  };

  const disposeResources = (): void => {
    if (disposed) return;
    disposed = true;
    if (automationRuntimeAttached) {
      automationRuntimeAttached = false;
      useStore.getState().detachAutomationPlaybackRuntime(automationOwnership);
    }
    synchronizedIntent?.removeAbortListener();
    cancelNaturalDrainTimer();
    cancelNaturalDrainTimer = () => {};
    unsubscribeContext();
    unsubscribeContext = () => {};
    stopPositionUpdates();
    session?.scheduler.stop();
    cancelMetronomeClicks();
    unsubscribeFreeze();
    for (const [id, source] of frozenSources) stopFrozen(id, source);
    for (const synth of synths.values()) {
      try {
        synth.dispose();
      } catch {
        // A closed output device must not prevent the remaining graph cleanup.
      }
    }
    synths.clear();
    for (const drum of drums.values()) {
      try {
        drum.dispose();
      } catch {
        // Dispose every scheduled drum even if one source is already stopped.
      }
    }
    drums.clear();
    for (const voice of audioVoices.values()) {
      try {
        voice.dispose();
      } catch {
        // Dispose every AudioBufferSource even after an output interruption.
      }
    }
    audioVoices.clear();
    audioBuffers.release();
    for (const graph of graphs.values()) {
      try {
        graph.dispose();
      } catch {
        // Dispose every track even if one browser node was already disconnected.
      }
    }
    graphs.clear();
    if (sessionMasterGraph) {
      disposeMasterMeter(sessionMasterGraph.meterSource);
    }
    sessionMasterGraph?.dispose();
    sessionMasterGraph = null;
  };

  try {
    sessionMasterGraph = buildSessionMasterGraph(
      context,
      engineMaster,
      resolveMasterMix(startupTracks).gain,
      now, masterControls(project).pan,
    );
    const runtimeOutput = sessionMasterGraph.output;
    const runtimeMasterFader = sessionMasterGraph.master;
    const runtimeMasterAutomation = sessionMasterGraph.automation;
    const failProcessor = () => {
      if (disposed) return;
      if (audition) handlers.onInterrupted();
      else useStore.getState().interruptPlayback(requestId, 'audio-resource-limit');
    };
    const input = runtimeMasterAutomation.input(startupProject, runtimeOutput, failProcessor);
    graphs = buildTrackGraphs(context, input, {
      ...project,
      tracks: startupTracks,
      vcaGroups: startupProject.vcaGroups,
      audioRouting: startupProject.audioRouting,
    }, now, 'live', routingPlan, undefined, sessionMasterGraph.meterSource, failProcessor);
    const sidechains = activeSidechains(project);
    if (sidechains.size) configureSidechains(graphs, sidechains);
    let sharedDrumNoise: AudioBuffer | undefined;
    for (const track of audition?.dynamic ? [] : startupTracks) {
      const graph = graphs.get(track.id);
      if (!graph) continue;
      if (track.type === 'drum') {
        sharedDrumNoise ??= createNoiseBuffer(context);
        drums.set(
          track.id,
          new DrumVoiceManager(context, graph.input, sharedDrumNoise),
        );
      } else if (track.type === 'instrument') {
        synths.set(
          track.id,
          instrumentVoiceManager(context, graph.input, track, project, audioBuffers.source),
        );
      } else if (track.type === 'audio') {
        audioVoices.set(track.id, new AudioClipVoiceManager(context, graph.input));
      }
    }

    if (!isCurrent()) throw new CancelledPlaybackRequest();

    let startupAnchorTime: number | null = null;
    const schedulerEnd = synchronizedIntent?.cycle || synchronizedIntent?.punch
      ? (): void => {
          try {
            if (synchronizedIntent.cycle) {
              synchronizedIntent.onFiniteCycleComplete?.(requestId);
            } else {
              synchronizedIntent.onFinitePunchComplete?.(requestId);
            }
          } catch {
            // Completion observers are advisory and cannot turn a proven
            // scheduler boundary into an interruption.
          }
          handlers.onEnd();
        }
      : handlers.onEnd;
    const scheduler = new Scheduler({
      clock: () => startupAnchorTime ?? engine.now(),
      fire: (due) => {
        if (session) fireEvents(session, due);
      },
      onScheduleWindow: (window, due) => {
        if (session) {
          session.spend=writeBudget(65536);
          session.horizon=window.endBeat;
          if (audition?.dynamic) audition.dynamic.schedule(window.startBeat, window.endBeat);
          else scheduleAudioForWindow(session, window.startBeat, window.endBeat, due);
          scheduleAutomationForWindow(session, window.startBeat, window.endBeat);
        }
        if (session?.metronomeOn) {
          scheduleMetronomeForWindow(
            session,
            window.startBeat,
            window.endBeat,
            context,
            runtimeOutput,
          );
        }
      },
      onError: (error) => {
        if (error instanceof AutomationWriteLimitError && !audition) useStore.getState().interruptPlayback(requestId,'audio-resource-limit');
        else handlers.onInterrupted();
      },
      ...(loop && !synchronizedIntent?.cycle && !synchronizedIntent?.punch
        ? {}
        : { onEnd: schedulerEnd }),
    });

    // Synchronized capture uses scheduled voices so no frozen loop can
    // continue through the natural drain after a finite recording.
    if (!synchronizedIntent && !audition) {
      for (const [id, graph] of graphs) {
        if ((loop || startBeat !== 0 || suspendedGroups().includes('filter')) &&
            (project.tracks.find(t => t.id === id)?.sampler || hasComposedCutoff(project,id))) continue;
        const entry = getFrozenEntry(startupStore.project, id);
        if (!entry || entry.frameCount < Math.ceil(tempo.beatToSeconds(lengthBeats) * entry.sampleRate)) continue;
        let claim;
        try {
          const copyBytes = entry.frameCount * entry.channelCount * Float32Array.BYTES_PER_ELEMENT;
          // Live PCM leases are accounted for by the cache after startup.
          if (getReservedHeavyAudioResourceBytes() + getAudioAssetPlaybackCache().retainedDecodedBytes +
              copyBytes > MAX_HEAVY_AUDIO_RESOURCE_BYTES) continue;
          claim = reserveHeavyAudioResources(copyBytes);
          const buffer = context.createBuffer(entry.channelCount, entry.frameCount, entry.sampleRate);
          buffer.getChannelData(0).set(entry.pcmLeft);
          if (entry.channelCount === 2) buffer.getChannelData(1).set(entry.pcmRight);
          const source = context.createBufferSource();
          source.buffer = buffer;
          if (loop) {
            source.loop = true;
            source.loopStart = tempo.beatToSeconds(loop.startBeat);
            source.loopEnd = tempo.beatToSeconds(loop.endBeat);
          }
          source.connect(graph.input);
          frozenSources.set(id, source);
          copies.set(id, { entry, release: claim.release });
        } catch {
          claim?.release(); // Scheduled voices remain available under memory pressure.
        }
      }
    }

    let anchorTime = engine.now();
    if (!synchronizedIntent && hasInsertAutomation(project, 'compressor')) {
      anchorTime = (Math.ceil(anchorTime * context.sampleRate / 128) + 2) * 128 / context.sampleRate;
    }
    let synchronizedClock: SynchronizedRecordingPlaybackClock | null = null;
    if (synchronizedIntent) {
      assertSynchronizedIntentCurrent(
        synchronizedIntent,
        context,
        contextGeneration,
        isCurrent,
      );
      const anchorContextFrame = planSynchronizedRecordingStartFrame(
        context.currentTime,
        context.sampleRate,
      );
      let captureStartContextFrame = anchorContextFrame;
      let punchEndContextFrame: number | undefined;
      if (synchronizedIntent.punch) {
        const punchInOffsetSeconds =
          tempo.beatToSeconds(synchronizedIntent.punch.punchInBeat)
          - tempo.beatToSeconds(startBeat);
        const punchOutOffsetSeconds =
          tempo.beatToSeconds(synchronizedIntent.punch.punchOutBeat)
          - tempo.beatToSeconds(startBeat);
        const punchInOffsetFrames = Math.round(
          punchInOffsetSeconds * context.sampleRate,
        );
        const punchOutOffsetFrames = Math.round(
          punchOutOffsetSeconds * context.sampleRate,
        );
        if (
          !Number.isFinite(punchInOffsetSeconds)
          || !Number.isFinite(punchOutOffsetSeconds)
          || punchInOffsetSeconds < 0
          || punchOutOffsetSeconds <= punchInOffsetSeconds
          || !Number.isSafeInteger(punchInOffsetFrames)
          || !Number.isSafeInteger(punchOutOffsetFrames)
          || punchOutOffsetFrames <= punchInOffsetFrames
          || !Number.isSafeInteger(anchorContextFrame + punchInOffsetFrames)
          || !Number.isSafeInteger(anchorContextFrame + punchOutOffsetFrames)
        ) {
          throw synchronizedError('invalid-start');
        }
        captureStartContextFrame = anchorContextFrame + punchInOffsetFrames;
        punchEndContextFrame = anchorContextFrame + punchOutOffsetFrames;
      }
      anchorTime = anchorContextFrame / context.sampleRate;
      await armSynchronizedCapture(
        synchronizedIntent,
        context,
        anchorContextFrame,
        captureStartContextFrame,
        contextGeneration,
      );
      assertSynchronizedIntentCurrent(
        synchronizedIntent,
        context,
        contextGeneration,
        isCurrent,
      );
      const currentContextFrame = Math.ceil(context.currentTime * context.sampleRate);
      const minimumScheduleLeadFrames = Math.ceil(LOOKAHEAD_S * context.sampleRate);
      if (anchorContextFrame - currentContextFrame < minimumScheduleLeadFrames) {
        throw synchronizedError('start-deadline-missed');
      }
      synchronizedClock = Object.freeze({
        context,
        contextGeneration,
        sampleRate: context.sampleRate,
        anchorContextFrame,
        ...(synchronizedIntent.punch
          ? { captureStartContextFrame, punchEndContextFrame }
          : {}),
        anchorBeat: startBeat,
        tempo,
        requestId,
        projectSnapshot: project,
        ...(synchronizedIntent.cycle
          ? {
            cycle: synchronizedIntent.cycle,
            cycleEndBeat: synchronizedRecordingCycleEndBeat(synchronizedIntent.cycle),
          }
          : {}),
        ...(synchronizedIntent.punch
          ? { punch: synchronizedIntent.punch }
          : {}),
      });
    }
    const startupRoutingMix = resolveAudioRoutingMix(startupProject, routingPlan);
    if (synchronizedIntent?.punch && synchronizedClock) {
      const targetGraph = graphs.get(synchronizedIntent.punch.targetTrackId);
      if (!targetGraph) throw synchronizedError('stale-request');
      const {
        captureStartContextFrame,
        punchEndContextFrame,
      } = synchronizedClock;
      if (
        captureStartContextFrame === undefined
        || punchEndContextFrame === undefined
      ) {
        throw synchronizedError('invalid-start');
      }
      targetGraph.schedulePunchAudibility(
        captureStartContextFrame / context.sampleRate,
        punchEndContextFrame / context.sampleRate,
        startupRoutingMix.audibleChannelIds.has(
          synchronizedIntent.punch.targetTrackId,
        ),
      );
    }
    const everAudibleTrackIds = new Set(startupRoutingMix.audibleChannelIds);
    const everAudibleEdgeIds = new Set(startupRoutingMix.activeEdgeIds);
    let naturalDrainStarted = false;

    const planTail = (events: readonly ScheduledEvent[]): PlannedTail => {
      const latestProject = audition?.project ?? useStore.getState().project;
      const latestTracks = latestProject.id === project.id
        ? latestProject.tracks
        : project.tracks;
      return planRuntimeAudioTail(
        project,
        latestTracks,
        events,
        startBeat,
        lengthBeats,
        everAudibleTrackIds,
        context.sampleRate,
        everAudibleEdgeIds,
        latestProject.id === project.id
          ? latestProject.audioRouting
          : project.audioRouting,
        audition?.dynamic?.tailSources(),
      );
    };
    const beginNaturalDrain = (onComplete: () => void): void => {
      if (naturalDrainStarted) return;
      naturalDrainStarted = true;
      if (!session || disposed) {
        onComplete();
        return;
      }

      const tail = maxPlannedTail(session.plannedTail, planTail(session.scheduleEvents));
      const projectEndTime = beatToTime(
        lengthBeats,
        tempo,
        startBeat,
        anchorTime,
      );
      cancelNaturalDrainTimer = beginRuntimeNaturalDrain({
        scheduler,
        output: runtimeOutput,
        now: () => engine.now(),
        projectEndTime,
        tailSeconds: tail.tailSeconds,
        postLimiterTailSeconds: tail.postLimiterTailSeconds,
        stopPositionUpdates,
        cancelMetronomeClicks,
        onComplete,
      });
    };

    const runtimeSession: RuntimeSession = {
      requestId,
      scheduler,
      output: runtimeOutput,
      master: runtimeMasterFader,
      engineMaster,
      masterAutomation: runtimeMasterAutomation,
      graphs,
      sidechains,
      frozenSources,
      frozenDue: [],
      synths,
      drums,
      audioVoices,
      audioBuffers,
      audioClipIndex,
      metronomeClicks: new Set(),
      metronomeBeatFrontier: startBeat,
      metronomeOn,
      musicalTime,
      tempo,
      transportTempo,
      tempoChangeBeats,
      cutoffLanes, spend: writeBudget(65536), horizon:startBeat,
      anchorBeat: startBeat,
      anchorTime,
      loop,
      lengthBeats,
      projectSnapshot: project,
      isAudition: !!audition,
      contextGeneration,
      routingPlan,
      scheduleEvents,
      // Live edits compare against the store Project this session follows,
      // not the audition projection it plays (an A/B "before correction"
      // audition bypasses one clip's pitch correction in projectSnapshot).
      scheduleProject: audition?.project ?? persistedProject,
      topologyBaseline: audition?.project ?? persistedProject,
      noteSources: scheduleNoteSources,
      planTail: loop ? null : planTail,
      plannedTail: { tailSeconds: 0, postLimiterTailSeconds: 0 },
      firedVoices: [],
      everAudibleTrackIds,
      everAudibleEdgeIds,
      positionTimer: null,

      ...(loop ? {} : { beginNaturalDrain }),
      isReady: () =>
        !disposed &&
        scheduler.isRunning &&
        engine.audioContext === context &&
        String(context.state) === 'running',
      dispose: disposeResources,
    };
    session = runtimeSession;

    unsubscribeContext = engine.subscribeStateChange((contextState) => {
      // Ignore notifications from a replacement context after this generation
      // has lost ownership of the engine.
      if (engine.audioContext === context && contextState !== 'running') {
        handlers.onInterrupted();
      }
    });

    const endBeat = synchronizedIntent?.cycle
      ? synchronizedRecordingCycleEndBeat(synchronizedIntent.cycle)
      : synchronizedIntent?.punch
        ? synchronizedIntent.punch.playbackEndBeat
      : loop
        ? Infinity
        : lengthBeats;
    if (synchronizedIntent && synchronizedClock) {
      assertSynchronizedIntentCurrent(
        synchronizedIntent,
        context,
        contextGeneration,
        isCurrent,
      );
      if (context.currentTime >= anchorTime) {
        throw synchronizedError('start-deadline-missed');
      }
    }
    for (const [id, source] of frozenSources) {
      if (stillFrozen(id)) source.start(anchorTime, tempo.beatToSeconds(startBeat));
      else stopFrozen(id, source);
    }
    function handoffFrozen() {
      const released = new Set<string>();
      for (const [id, source] of frozenSources) {
        if (stillFrozen(id)) continue;
        stopFrozen(id, source);
        released.add(id);
      }
      // The scheduler has already advanced past these pending onsets.
      if (released.size && scheduler.isRunning) {
        const latest = useStore.getState();
        if (latest.transport.playbackRequestId !== requestId || latest.project.id !== project.id) return;
        if (hasScheduleContentChanged(runtimeSession.scheduleProject, latest.project)) {
          try {
            applyRuntimeScheduleContentEdit(runtimeSession, latest.project, engine.now(), released);
          } catch (error) {
            if (error instanceof ScheduleEventLimitError) latest.interruptPlayback(requestId, 'audio-resource-limit');
            else handlers.onInterrupted();
          }
          return;
        }
        const pending = runtimeSession.frozenDue.filter(event =>
          event.time >= engine.now() && released.has((event.payload as SchedulePayload).trackId));
        if (pending.length) fireEvents(runtimeSession, pending);
      }
    }
    const unsubscribe = audition ? () => {} : trackFreezeStore.subscribe(handoffFrozen);
    const unsubscribeAutomation = audition ? () => {} : useStore.subscribe((next, previous) => {
      if (next.transport.playbackRequestId !== requestId || !scheduler.isRunning) return;
      const before = previous.automationRecording;
      const after = next.automationRecording;
      const changed = next.project !== previous.project && next.automationRecordingCommitRequestId === requestId;
      if (!changed && before.suspendedGroups === after.suspendedGroups) return;
      try {
        const lanes = planningLanes(next.project);
        for (const lane of lanes) {
          const { target } = lane;
          const group = automationParameterGroup(target);
          if (!group || !activeRead(next.project, lane)) continue;
          const toggled = before.suspendedGroups.includes(group) !== after.suspendedGroups.includes(group);
          if (!toggled && (!changed || previous.project.automationLanes.includes(lane)
            || before.overrideValues[target.trackId + ':' + target.type] !== undefined)) continue;
          resume(target);
        }
        if (after.suspendedGroups.includes('filter')) handoffFrozen();
      } catch {
        handlers.onInterrupted();
      }
    });
    const unsubscribeCc = midiCcState.subscribe(numbers => {
      if (disposed || !scheduler.isRunning || engine.audioContext !== context ||
        (!audition && useStore.getState().transport.playbackRequestId !== requestId)) return;
      const current = runtimeSession.topologyBaseline;
      const now = Math.max(anchorTime, engine.now());
      const from = timeToBeat(now,transportTempo,startBeat,anchorTime);
      const until = Math.max(runtimeSession.horizon,timeToBeat(now+LOOKAHEAD_S,transportTempo,startBeat,anchorTime));
      runtimeSession.spend=writeBudget(65536);
      try {
        for(const {target,routes} of automationResolver(current).layers.values()){
          if(!routes.some(r=>r.source.type==='midi-cc' && numbers.has(r.source.ccNumber)))continue;
          const group=automationParameterGroup(target);
          if(group && suspendedGroups().includes(group)) continue;
          const output=effectiveMasterTrackId(current)===target.trackId;
          if(output ? runtimeMasterAutomation.isAutomationOverridden(now) && target.type==='track-volume'
            : graphs.get(target.trackId)?.isAutomationOverridden(target.type,now)) continue;
          if(target.type==='track-filter-cutoff'){
            for(const voice of runtimeSession.firedVoices)if(voice.trackId===target.trackId&&voice.detune&&voice.endTime>now)
              voice.detune.cancelScheduledValues(now);
          } else {
            const heard=resolveAudioRoutingMix(current,routingPlan).audibleChannelIds.has(target.trackId);
            const write=mixWriter(graphs,runtimeMasterAutomation,target,output,heard);
            if(!write)continue;
            // A zero-duration manual return cancels both halves of wet/dry.
            runtimeSession.spend(target.type==='track-insert-param' && (target.param==='wet'||target.param==='mix') ? 2 : 1);
            write(automationResolver(current).valueAt(target,loop?automationLoopPosition(from,loop).beat:from,midiCcState.snapshot()),now,0);
          }
          scheduleAutomationForWindow(runtimeSession,from,loop?until:Math.min(lengthBeats,until),target);
        }
      } catch { handlers.onInterrupted(); }
    });
    unsubscribeFreeze = () => { unsubscribe(); unsubscribeAutomation(); unsubscribeCc(); };
    if (audition?.dynamic) {
      const dynamic = audition.dynamic;
      let gates = 0;
      dynamic.attach({
        anchorBeat: startBeat, anchorTime, tempo,
        now: () => engine.now(), frontier: () => scheduler.scheduledThroughBeat,
        acquire: (projection, signal) => acquireRuntimeProjectAudioBuffersForGeneration(
          projection, context, () => isCurrent() && !signal.aborted, auditionGeneration, signal, () => auditionGeneration,
        ),
        group(track, lease): LaunchGroup {
          const graph = graphs.get(track.id);
          const drum = track.type === 'drum';
          if (!graph || (!drum && staticNodes + gates >= MAX_ROUTING_GRAPH_NODES)) throw new Error('出力の上限に達しました。');
          const gate = drum ? undefined : context.createGain();
          const managers: Pick<RuntimeSession, 'synths' | 'drums'> = { synths: new Map(), drums: new Map() };
          let audio: AudioClipVoiceManager | undefined;
          let voiceEndTime = -Infinity;
          let closed = false;
          if (gate) gates++;
          const dispose = () => {
            if (closed) return;
            closed = true;
            if (gate) gates--;
            for (const manager of [...managers.synths.values(), ...managers.drums.values(), audio]) {
              try { manager?.dispose(); } catch { /* output interrupted */ }
            }
            try { gate?.disconnect(); } catch { /* output interrupted */ }
          };
          try {
            gate?.connect(graph.input);
            const input = gate ?? graph.input;
            if (track.type === 'instrument') managers.synths.set(track.id,
              instrumentVoiceManager(context, input, track, dynamic.project, (lease ?? audioBuffers).source));
            if (drum) managers.drums.set(track.id,
              new DrumVoiceManager(context, input, sharedDrumNoise ??= createNoiseBuffer(context)));
            if (track.type === 'audio') audio = new AudioClipVoiceManager(context, input);
          } catch (e) { dispose(); throw e; }
          return {
            dispose,
            get voiceEndTime() { return managers.drums.get(track.id)?.voiceEndTime ?? voiceEndTime; },
            cut: time => gate?.gain.setValueAtTime(0, time),
            fire(events, plans) {
              voiceEndTime = Math.max(voiceEndTime, fireEvents(runtimeSession, events, managers));
              const onsets = events.map(e => ({ trackId: track.id, time: e.time }));
              for (const plan of plans) {
                const buffer = lease?.bufferForPlan(plan);
                const time = beatToTime(plan.startBeat, tempo, startBeat, anchorTime);
                if (!buffer || !audio?.schedule(plan, buffer, time)) throw new Error('音声素材を確認してください。');
                voiceEndTime = Math.max(voiceEndTime, time + plan.durationSeconds);
                onsets.push({ trackId: track.id, time });
              }
              if (sidechains.size && onsets.length) scheduleSidechains(graphs, sidechains, onsets);
            },
          };
        },
      });
    }
    startupAnchorTime = anchorTime;
    try {
      scheduler.startIndexedAt(scheduleIndex, tempo, startBeat, endBeat, anchorTime);
    } finally {
      startupAnchorTime = null;
    }
    if (!scheduler.isRunning || String(context.state) !== 'running' || !isCurrent()) {
      throw new CancelledPlaybackRequest();
    }
    if (audition) {
      runtimeSession.positionTimer = setInterval(() => {
        if (isCurrent() && scheduler.isRunning) audition.onPosition(scheduler.currentBeat());
      }, POSITION_TICK_MS);
      return runtimeSession;
    }
    const override = (method: 'beginAutomationOverride' | 'updateAutomationOverride') =>
      (target: AutomationTarget, value: number) => {
        if (isEffectiveMasterVolumeTarget(project, target)) {
          runtimeMasterAutomation[method](value, engine.now());
          return;
        }
        const graph = graphs.get(target.trackId);
        if (!graph) throw new CancelledPlaybackRequest();
        graph[method](target.type, value, engine.now(), startupRoutingMix.audibleChannelIds.has(target.trackId));
      };
    function readReference(target: AutomationTarget, beat: number) {
      const current = runtimeSession.topologyBaseline;
      const lane = automationLaneForTarget(planningLanes(current), target);
      if (lane && isAutomationReadEnabled(current.automationReadState,lane,suspendedGroups()) &&
          automationResolver(current).layers.has(automationTargetKey(target))) {
        return automationResolver(current).valueAt(target,beat,midiCcState.snapshot());
      }
      if (!lane?.points.length || !isAutomationReadEnabled(current.automationReadState, lane, suspendedGroups())) return null;
      return automationValueAt(lane, base(target), beat, automationCurveSteps(lane.points, tempoChangeBeats.length));
    }
    function base(target: AutomationTarget) {
      const current = runtimeSession.topologyBaseline;
      return automationBaseValue(current.tracks.find(t => t.id === target.trackId)!, target, current.audioRouting);
    }
    function resume(target: AutomationTarget, release?: number) {
      const now = engine.now();
      const right = loop?.endBeat ?? lengthBeats;
      const duration = release === undefined ? 0.01 : Math.max(0,
        tempo.beatToSeconds(automationTouchReturnBeat(project, release, right)) - tempo.beatToSeconds(release));
      const end = now + duration;
      const start = timeToBeat(end, transportTempo, startBeat, anchorTime);
      const beat = loop ? automationLoopPosition(start, loop).beat : start;
      const value = readReference(target, beat) ?? base(target);
      const current = runtimeSession.topologyBaseline;
      if (target.type === 'track-filter-cutoff') {
        const lane = cutoffLanes.get(target.trackId);
        if (!lane) return;
        for (const voice of runtimeSession.firedVoices) {
          if (!voice.detune || voice.trackId !== target.trackId || voice.endTime <= now) continue;
          rampFromCurrent(voice.detune, value * 1200, now, duration);
          if (!suspendedGroups().includes('filter')) scheduleFilterCutoff(voice.detune, lane, start, end,
            hasComposedCutoff(current,target.trackId)?Math.min(voice.endTime,end+LOOKAHEAD_S):voice.endTime,
            transportTempo, lengthBeats, loop, tempoChangeBeats,current,midiCcState.snapshot(),runtimeSession.spend);
        }
        return;
      }
      const heard = resolveAudioRoutingMix(current, routingPlan).audibleChannelIds.has(target.trackId);
      const write = mixWriter(graphs, runtimeMasterAutomation, target, effectiveMasterTrackId(current) === target.trackId, heard);
      if (!write) return;
      write(value, now, duration);
      scheduleAutomationForWindow(runtimeSession, start, timeToBeat(end + LOOKAHEAD_S,
        transportTempo, startBeat, anchorTime), target);
    }
    const automationGraphBridge = {
      readReference,
      beginOverride: override('beginAutomationOverride'),
      updateOverride: override('updateAutomationOverride'),
      releaseTouchOverride: resume,
      resumeOverride: (target: AutomationTarget) => resume(target),
    };
    if (!useStore.getState().attachAutomationPlaybackRuntime(
      requestId,
      () => scheduler.currentUnwrappedBeat(),
      automationGraphBridge,
    )) {
      throw new CancelledPlaybackRequest();
    }
    automationRuntimeAttached = true;
    if (synchronizedIntent && synchronizedClock) {
      await waitForSynchronizedAnchor(
        synchronizedIntent,
        context,
        contextGeneration,
        anchorTime,
        isCurrent,
      );
      resolveSynchronizedIntent(synchronizedIntent, synchronizedClock);
    }
    startPositionLoop(runtimeSession);
    return runtimeSession;
  } catch (error) {
    disposeResources();
    throw error;
  }
}

/** Schedule interval sources, including clips already active at a resumed window. */
function scheduleAudioForWindow(
  session: RuntimeSession,
  windowStartBeat: number,
  windowEndBeat: number,
  due: readonly DueEvent[],
): void {
  const plans = planAudioClipPlaybackWindow(session.projectSnapshot, {
    windowStartBeat,
    windowEndBeat,
    tempo: session.tempo,
    transportLoop: session.loop,
    index: session.audioClipIndex,
  });
  const configs = session.sidechains;
  const onsets = configs.size ? due.map(event => ({
    trackId: (event.payload as SchedulePayload).trackId, time: event.time,
  })) : [];
  for (const plan of plans) {
    const voice = session.audioVoices.get(plan.trackId);
    const buffer = session.audioBuffers.bufferForPlan(plan);
    if (!voice) {
      throw new AudioAssetPlaybackError(
        'asset-unavailable',
        plan.assetId,
        'The Audio Clip track output is unavailable.',
      );
    }
    if (!buffer) {
      throw new AudioAssetPlaybackError(
        'asset-missing',
        plan.assetId,
        'A preflighted Audio Clip buffer is unavailable.',
      );
    }
    const time = beatToTime(plan.startBeat, session.transportTempo, session.anchorBeat, session.anchorTime);
    if (voice.schedule(plan, buffer, time) && configs.size) {
      onsets.push({ trackId: plan.trackId, time });
    }
  }
  if (onsets.length) scheduleSidechains(session.graphs, configs, onsets);
}

/** Schedule a batch of due events and return the latest source stop time. */
function fireEvents(session: RuntimeSession, due: DueEvent[],
  managers: Pick<RuntimeSession, 'synths' | 'drums'> = session): number {
  const now = getAudioEngine().now();
  let synthEndTime = -Infinity;
  session.firedVoices = session.firedVoices.filter((voice) => voice.endTime >= now);
  if (session.frozenDue?.length) {
    session.frozenDue = session.frozenDue.filter(event =>
      event.time >= now && session.frozenSources.has((event.payload as SchedulePayload).trackId));
  }
  for (const event of due) {
    const payload = event.payload as SchedulePayload;
    if (session.frozenSources?.has(payload.trackId)) {
      session.frozenDue.push(event);
      continue;
    }
    const source = payload.kind === 'note' ? noteSourceOf(session.noteSources, payload) : null;
    const key = scheduleEventKey(payload, event.beat, source);
    if (payload.kind === 'note') {
      const synth = managers.synths.get(payload.trackId);
      if (!synth) continue;
      const { transportTempo, anchorBeat, anchorTime, loop, tempoChangeBeats } = session;
      const cutoff = session.cutoffLanes.get(payload.trackId);
      // Use the scheduled beat directly so the audio clock cannot round relative times.
      const { durationSeconds, velocity, options } = noteVoice(payload, beats => loop
        ? mappedBeatDurationSeconds(transportTempo, event.beat, beats)
        : beatDurationSeconds(session.musicalTime, event.beat, beats));
      let endTime = event.time + durationSeconds;
      let voiceDetune: AudioParam | undefined;
      const handle = synth.noteOn(
        payload.pitch,
        event.time,
        durationSeconds,
        velocity,
        options,
        cutoff ? (detune, stopTime) => {
          voiceDetune = detune;
          endTime = stopTime;
          if (session.isAudition || !suspendedGroups().includes('filter')) scheduleFilterCutoff(
            detune, cutoff, timeToBeat(event.time, transportTempo, anchorBeat, anchorTime), event.time, hasComposedCutoff(session.topologyBaseline,payload.trackId)
              ? Math.min(stopTime,beatToTime(session.horizon,transportTempo,anchorBeat,anchorTime)) : stopTime, transportTempo,
            session.projectSnapshot.lengthBeats, loop, tempoChangeBeats,session.topologyBaseline,midiCcState.snapshot(),session.spend,
          );
        } : undefined,
      );
      if (handle) synthEndTime = Math.max(synthEndTime, handle.stopAt);
      session.firedVoices.push({
        key,
        sourceKey: noteIdentity(payload, event.beat, noteSourceOf(session.noteSources, payload)),
        kind: 'note',
        trackId: payload.trackId,
        time: event.time,
        get endTime() { return handle?.stopAt ?? endTime; },
        detune: voiceDetune,
        handle: handle ?? null,
      });
    } else {
      const { anchorBeat, anchorTime, transportTempo } = session;
      let choke: { tick: number } | { stopTime: number } | undefined;
      if (session.loop || managers !== session) {
        // Loop passes can resolve drum probability differently. Choke only
        // when a closed hat actually sounds, including across the loop edge.
        if (session.projectSnapshot.hiHatChoke
          && (payload.lane === 'closedHat' || payload.lane === 'openHat')) {
          choke = { tick: beatTick(timeToBeat(event.time, transportTempo, anchorBeat, anchorTime)) };
        }
      } else if (payload.chokedAtBeat !== undefined) {
        choke = {
          stopTime: beatToTime(payload.chokedAtBeat, transportTempo, anchorBeat, anchorTime),
        };
      }
      managers.drums.get(payload.trackId)?.trigger(payload.lane, event.time, payload.velocity, payload.voiceSeed, choke);
      session.firedVoices.push({
        key,
        sourceKey: key,
        kind: 'drum',
        trackId: payload.trackId,
        time: event.time,
        endTime: event.time,
        handle: null,
      });
    }
  }
  return synthEndTime;
}

/** Stable identity of one schedule event: what sounds, where, at which source beat. */
function scheduleEventKey(
  payload: SchedulePayload,
  sourceBeat: number,
  source: NoteSource | null,
): string {
  return payload.kind === 'note'
    ? JSON.stringify([
      'n', payload.trackId, source?.clipId ?? null, source?.noteId ?? null, source?.takeId, payload.preset,
      payload.pitch, payload.velocity, payload.durationBeats, sourceBeat,
      payload.performance?.durationBeats, payload.performance?.velocity,
      payload.performance?.attackScale, payload.performance?.releaseScale,
      payload.performance?.expression?.pitchBendCents, payload.performance?.expression?.timbre,
      payload.performance?.expression?.pressure, payload.midiExpression?.expression,
      payload.midiExpression?.modulation, payload.midiExpression?.pitchBendCents,
      payload.midiExpression?.pitchBendCurve?.map(pt => [pt.offsetBeats, pt.cents]),
    ])
    : JSON.stringify(['d', payload, sourceBeat]);
}

/**
 * Which source note a sounding voice plays: track, placement (clip) id, source
 * note id (the Chord Track event id for a realized chord note), pitch and
 * source onset beat, encoded without ambiguity. Velocity and length are left
 * out, so a voice whose note only got softer, shorter or longer (also through
 * a swing cut) is kept. Loop passes share it; duplicates differ by note id and
 * linked placements by clip id.
 */
export function noteIdentity(
  payload: NoteScheduleEvent,
  sourceBeat: number,
  source: NoteSource,
): string {
  return JSON.stringify([payload.trackId, source.clipId, source.noteId, payload.pitch, sourceBeat, ...(source.takeId ? [source.takeId] : [])]);
}

/** Where a note payload came from: a clip note, or a Chord Track event (clipId null). */
type NoteSource = Readonly<{ clipId: string | null; noteId: string; folderId?: string; takeId?: string; onset?: number }>;

/** Source per note payload object; scheduling keeps payload identity. */
type NoteSourceIndex = WeakMap<NoteScheduleEvent, NoteSource>;

/**
 * Stand-in for a payload that was not indexed. buildLiveSchedule asserts in
 * development that this never happens; the sentinel can collide only with
 * another unindexed payload, never with a real clip note or chord.
 */
const UNINDEXED_NOTE: NoteSource = Object.freeze({ clipId: null, noteId: '\u0000unindexed' });

function noteSourceOf(sources: NoteSourceIndex, payload: NoteScheduleEvent): NoteSource {
  return sources.get(payload) ?? UNINDEXED_NOTE;
}

/**
 * buildScheduleEvents plus the source of every note event, taken from its
 * onClipNote / onChordNote report. The payloads stay exactly as export and the
 * pinned schedule goldens see them; the sources live only in this index.
 */
export function buildLiveSchedule(
  project: Project,
): { events: ScheduledEvent[]; sources: NoteSourceIndex } {
  const sources: NoteSourceIndex = new WeakMap();
  const events = buildScheduleEvents(project, {
    onTakeNote: (payload, source) => sources.set(payload, { ...source, clipId: source.folderId }),
    onClipNote: (payload, source) => sources.set(payload, { clipId: source.clipId, noteId: source.noteId }),
    onChordNote: (payload, source) => sources.set(payload, { clipId: null, noteId: source.chordId }),
  });
  if (import.meta.env.DEV) {
    for (const event of events) {
      const payload = event.payload as SchedulePayload;
      if (payload.kind === 'note' && !sources.has(payload)) {
        throw new Error('buildLiveSchedule: a note event was not reported by onClipNote / onChordNote.');
      }
    }
  }
  return { events, sources };
}

/**
 * Project fields that buildScheduleEvents reads besides the tracks. Only the
 * Chord Track can change live: swing, choke, length, tempo and meter are
 * playback topology and stop the session first; they are listed so this check
 * stays correct on its own.
 */
const SCHEDULE_PROJECT_FIELDS = [
  'chordTrack',
  'swing',
  'hiHatChoke',
  'lengthBeats',
  'tempoMap',
  'timeSignature',
  'timeSignatureMap',
] as const satisfies ReadonlyArray<keyof Project>;

/**
 * Whether an edit may change what buildScheduleEvents produces. During
 * playback that means clip contents (notes, drum steps) or the Chord Track.
 * `updatedAt`, names, colours and mixer values are ignored, so a rename or a
 * fader drag never rebuilds the schedule.
 */
export function hasScheduleContentChanged(previous: Project, next: Project): boolean {
  if (previous === next) return false;
  if (SCHEDULE_PROJECT_FIELDS.some((key) => previous[key] !== next[key] && JSON.stringify(previous[key]) !== JSON.stringify(next[key]))) return true;
  if (previous.tracks.length !== next.tracks.length) return true;
  if (compContentChanged(previous, next) || usedArticulationsChanged(previous, next)) return true;
  return next.tracks.some((track, index) => {
    const prior = previous.tracks[index];
    return !prior
      || prior.id !== track.id
      || prior.type !== track.type
      || prior.role !== track.role
      || prior.instrument?.preset !== track.instrument?.preset
      || !samePlaybackClips(prior.clips, track.clips);
  });
}

/**
 * What a commit that keeps the running session is accepted to change: live
 * mix scalars (ordinary mixer edits and Read-mode scalar commits, also for
 * targets that have a lane), or additionally the automation lanes and read
 * state (an automation punch-out, whose pass keeps its frozen snapshot).
 */
type KeptSessionChange = 'mix' | 'automation';

/**
 * Whether a kept-session commit changed playback topology beyond its kind.
 * The accepted fields are copied from the baseline before the standard
 * topology check, so a clip move or tempo change still counts even when it
 * arrives on a read-scalar commit (a transaction rollback).
 */
export function keptSessionTopologyChanged(
  baseline: Project,
  next: Project,
  accepted: KeptSessionChange,
): boolean {
  const baselineTracks = new Map(baseline.tracks.map((track) => [track.id, track]));
  const normalized: Project = {
    ...next,
    tracks: next.tracks.map((track) => {
      const prior = baselineTracks.get(track.id);
      return prior
        ? {
          ...track,
          volume: prior.volume,
          pan: prior.pan,
          mute: prior.mute,
          solo: prior.solo,
        }
        : track;
    }),
    ...(accepted === 'automation'
      ? {
        automationLanes: baseline.automationLanes,
        automationReadState: baseline.automationReadState,
      }
      : {}),
  };
  return hasPlaybackTopologyChanged(baseline, normalized);
}

/**
 * Apply a note-content edit to a running session without restarting it.
 *
 * The events are rebuilt with the same buildScheduleEvents used at startup
 * and swapped into the scheduler, so later windows and loop passes play the
 * edit. Events already handed to the lookahead (onset in the future) are
 * diffed by key and onset time: removed or changed ones are cancelled and
 * new ones fired. A sounding note whose event no longer exists gets the
 * synth's short release. Unchanged voices are left alone.
 */
export function applyRuntimeScheduleContentEdit(
  session: RuntimeSession,
  project: Project,
  now: number,
  released?: ReadonlySet<string>,
): void {
  const { events, sources } = buildLiveSchedule(project);
  const index = createScheduleEventIndex(events, session.loop);
  if (session.loop) {
    const density = preflightLoopScheduleDensity(
      index,
      RUNTIME_SCHEDULE_DENSITY_WINDOW_BEATS,
      MAX_RUNTIME_EVENTS_PER_DENSITY_WINDOW,
    );
    if (!density.ok) {
      throw new ScheduleEventLimitError(
        density.limit,
        density.observed,
        'density',
        density.windowStartBeat,
      );
    }
  }
  const previousEvents = session.scheduleEvents;
  // Remember the tail the outgoing schedule needed before it is replaced.
  if (session.planTail) {
    session.plannedTail = maxPlannedTail(session.plannedTail, session.planTail(previousEvents));
  }
  session.scheduler.replaceEventIndex(index);
  session.scheduleEvents = events;
  session.scheduleProject = project;
  session.noteSources = sources;

  const { anchorBeat, anchorTime } = session;
  const playheadBeat = now < anchorTime
    ? anchorBeat
    : timeToBeat(now, session.transportTempo, anchorBeat, anchorTime);
  const frontierBeat = session.scheduler.scheduledThroughBeat;
  const due = frontierBeat > playheadBeat
    ? nextIndexedEventsInWindow(index, playheadBeat, frontierBeat, session.tempo, anchorBeat, anchorTime)
    : [];

  const live = session.firedVoices.filter((voice) => voice.endTime >= now);
  // Drum hits (and the choke stops computed when they fired) have no cancel
  // handle. They are not diffed inside the already-scheduled window, so a
  // drum edit is heard only after the frontier: no double hits, no orphan
  // choke cut-offs.
  const pending = new Map<string, FiredVoice[]>();
  for (const voice of live) {
    if (voice.time < now || voice.kind !== 'note') continue;
    const slot = `${voice.key}@${voice.time}`;
    const list = pending.get(slot);
    if (list) list.push(voice);
    else pending.set(slot, [voice]);
  }
  const added: DueEvent[] = [];
  for (const event of due) {
    const payload = event.payload as SchedulePayload;
    if (payload.kind !== 'note') {
      if (released?.has(payload.trackId)) added.push(event);
      continue;
    }
    if (session.frozenSources?.has(payload.trackId)) continue;
    const slot = `${scheduleEventKey(payload, event.beat, noteSourceOf(sources, payload))}@${event.time}`;
    if (!pending.get(slot)?.pop()) added.push(event);
  }

  const cancelled = new Set<FiredVoice>();
  for (const list of pending.values()) for (const voice of list) cancelled.add(voice);
  // A sounding voice is released only when the edited schedule no longer
  // contains its note identity anywhere: the note was deleted, moved, or its
  // pitch changed. A velocity- or length-only edit keeps it. Every loop pass
  // of a deleted note is released, and of duplicate notes only the deleted
  // one stops, because each has its own note id.
  const identities = new Set<string>();
  for (const event of events) {
    const payload = event.payload as SchedulePayload;
    if (payload.kind === 'note') identities.add(noteIdentity(payload, event.beat, noteSourceOf(sources, payload)));
  }
  for (const voice of live) {
    if (voice.time >= now || !voice.handle || voice.kind !== 'note') continue;
    if (!identities.has(voice.sourceKey)) cancelled.add(voice);
  }
  for (const voice of cancelled) {
    if (voice.handle && 'release' in voice.handle) voice.handle.release(now);
    else if (voice.handle) {
      const synth = session.synths.get(voice.trackId);
      if (synth && 'releaseVoice' in synth) synth.releaseVoice(voice.handle, now);
    }
  }
  session.firedVoices = live.filter((voice) => !cancelled.has(voice));
  if (added.length > 0) fireEvents(session, added);
}

function suspendedGroups() {
  return useStore.getState().automationRecording.suspendedGroups;
}

function hasComposedCutoff(p:Project,trackId:string){
  return planningLanes(p)!==p.automationLanes &&
    automationResolver(p).layers.has(automationTargetKey({type:'track-filter-cutoff',trackId}));
}
function scheduleAutomationForWindow(session: RuntimeSession, startBeat: number, endBeat: number, only?: AutomationTarget) {
  const project = session.topologyBaseline;
  const { loop, tempoChangeBeats, transportTempo, anchorBeat, anchorTime } = session;
  const cc=midiCcState.snapshot();
  if ((!only || only.type==='track-filter-cutoff') && (session.isAudition || !suspendedGroups().includes('filter'))) {
    const from=beatToTime(startBeat,transportTempo,anchorBeat,anchorTime);
    const until=beatToTime(endBeat,transportTempo,anchorBeat,anchorTime);
    for(const voice of session.firedVoices){
      if(!voice.detune||voice.endTime<=from||voice.time>=until||(only&&only.trackId!==voice.trackId))continue;
      const lane=session.cutoffLanes.get(voice.trackId);
      if(!lane||!hasComposedCutoff(project,voice.trackId))continue;
      const time=Math.max(from,voice.time);
      scheduleFilterCutoff(voice.detune,lane,timeToBeat(time,transportTempo,anchorBeat,anchorTime),time,
        Math.min(voice.endTime,until),transportTempo,project.lengthBeats,loop,tempoChangeBeats,project,cc,session.spend);
    }
  }
  scheduleMixWindow(project, session.graphs, session.masterAutomation,
    resolveAudioRoutingMix(project, session.routingPlan).audibleChannelIds, {
      cc, spend:session.spend, startBeat, endBeat, loop, tempoChangeBeats, sourceTempo: session.tempo, transportTempo, anchorBeat, anchorTime,
      includeEnd: !loop && endBeat >= project.lengthBeats,
    }, only, false, session.isAudition ? [] : suspendedGroups());
}

function scheduleMetronomeForWindow(
  session: RuntimeSession,
  windowStartBeat: number,
  windowEndBeat: number,
  context: AudioContext,
  master: GainNode,
): void {
  if (windowEndBeat <= windowStartBeat) return;
  const scheduleStartBeat = Math.max(windowStartBeat, session.metronomeBeatFrontier);
  const horizonBeat = Math.max(windowEndBeat, session.metronomeBeatFrontier);
  const clicks = metronomeMapEvents(
    session.musicalTime,
    scheduleStartBeat,
    horizonBeat,
    session.loop,
  );
  for (const click of clicks) {
    const time = beatToTime(
      click.beat,
      session.transportTempo,
      session.anchorBeat,
      session.anchorTime,
    );
    let scheduled: ScheduledMetronomeClick | null = null;
    scheduled = scheduleMetronomeClick(context, master, time, click.accent, () => {
      if (scheduled) session.metronomeClicks.delete(scheduled);
    });
    session.metronomeClicks.add(scheduled);
  }
  session.metronomeBeatFrontier = horizonBeat;
}

function startPositionLoop(session: RuntimeSession): void {
  if (session.positionTimer != null) clearInterval(session.positionTimer);
  session.positionTimer = setInterval(() => {
    const {
      transport,
      updatePlaybackPosition,
      advanceAutomationRecordingCycle,
    } = useStore.getState();
    if (
      transport.phase !== 'playing' ||
      transport.playbackRequestId !== session.requestId ||
      !session.scheduler.isRunning
    ) {
      return;
    }
    const beat = session.scheduler.currentBeat();
    if (Number.isFinite(beat) && beat >= 0) {
      if (session.loop) advanceAutomationRecordingCycle(session.requestId);
      updatePlaybackPosition(session.requestId, beat);
    }
  }, POSITION_TICK_MS);
}
