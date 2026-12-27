import { beatToTime } from './scheduler';
import { rampFromCurrent, scheduleAudioParam } from './mixState';
import type { MasterAutomationGraph } from './masterAutomationGraph';
import { automationTargetKey, effectiveMasterTrackId, isPlaybackTarget } from '@cts/project-model';
// Per-track audio routing graph and mute/solo resolution.
//
// Each non-master track gets: fader -> VCA -> inserts -> ducking -> pan -> meter -> routes.
// The master bus + soft limiter live on the AudioEngine. Mute/solo is resolved
// by the pure `computeAudibleTracks` so the rule ("any solo => only solos; mute
// always wins") is unit-testable without any audio nodes, then applied to the
// live gain nodes.

import { activeSidechains, applySidechainRamps, compileSidechainGainRamps, type SidechainConfig } from './sidechain';
import {
  compileAudioRouting,
  type AutomationTarget,
  type CompiledAudioRoutingPlan,
  type EffectConfig,
  type Project,
  type Track,
} from '@cts/project-model';
import {
  buildEffectChain,
  effectChainNodeCount,
  effectConfigSignature,
  type BuiltEffectChain, type InsertLanes,
} from './effects';
import {
  applyAudioParam,
  clampPan,
  clampVolume,
  resolveTrackMix, resolveVcaByTrack,
  type MixUpdateMode,
} from './mixState';
import {
  automationResolver, planningLanes, insertLanes, masterControls, activeRead, automationBaseValue, isV14ReadTarget, scheduleAutomationWindow,
  type AutomationParamWriter, type AutomationScheduleWindow, type V14ReadTarget,
  automationLaneForTrack,
  isAutomationReadEnabled,
} from './automation';

export { clampPan, clampVolume } from './mixState';

export const AUTOMATION_MANUAL_SMOOTHING_SECONDS = 0.010;

export type MeterLevel = {
  /** Highest absolute sample in the analyser window, where 1.0 is 0 dBFS. */
  peak: number;
  /** Root mean square level in the analyser window, where 1.0 is 0 dBFS. */
  rms: number;
  /** True once the analyser window reaches or exceeds 0 dBFS. */
  clipping: boolean;
};

const SILENT_METER: MeterLevel = { peak: 0, rms: 0, clipping: false };
const METER_FFT_SIZE = 1024;
const meterAnalysers = new Map<string, AnalyserNode>();
const meterBuffers = new WeakMap<AnalyserNode, Float32Array<ArrayBuffer>>();
let masterMeter:
  | {
      trackId: string;
      source: AudioNode;
      analyser: AnalyserNode;
      sink: GainNode | null;
    }
  | null = null;

function clearMasterMeter(disconnectSource = true): void {
  const current = masterMeter;
  if (!current) return;
  masterMeter = null;
  meterAnalysers.delete(current.trackId);
  if (disconnectSource) {
    try {
      current.source.disconnect(current.analyser);
    } catch {
      // already disconnected
    }
  }
  try {
    current.analyser.disconnect();
  } catch {
    // already disconnected
  }
  try {
    current.sink?.disconnect();
  } catch {
    // already disconnected
  }
}

/**
 * Release the live master meter only when the caller still owns its source.
 * Offline graphs never install meters, so exporting cannot disturb this state.
 */
export function disposeMasterMeter(
  source: AudioNode,
  options: Readonly<{ disconnectSource?: boolean }> = {},
): void {
  if (masterMeter?.source !== source) return;
  clearMasterMeter(options.disconnectSource ?? true);
}

function createMeterAnalyser(ctx: BaseAudioContext): AnalyserNode | null {
  const maybeContext = ctx as BaseAudioContext & {
    createAnalyser?: BaseAudioContext['createAnalyser'];
  };
  if (typeof maybeContext.createAnalyser !== 'function') return null;

  try {
    const analyser = maybeContext.createAnalyser();
    analyser.fftSize = METER_FFT_SIZE;
    analyser.smoothingTimeConstant = 0.35;
    return analyser;
  } catch {
    return null;
  }
}

function installMasterMeter(ctx: BaseAudioContext, source: AudioNode, trackId: string | null): void {
  if (trackId === null) {
    clearMasterMeter();
    return;
  }

  if (masterMeter?.source === source) {
    if (masterMeter.trackId !== trackId) {
      meterAnalysers.delete(masterMeter.trackId);
      masterMeter.trackId = trackId;
    }
    meterAnalysers.set(trackId, masterMeter.analyser);
    return;
  }

  clearMasterMeter();

  const analyser = createMeterAnalyser(ctx);
  if (!analyser) {
    masterMeter = null;
    return;
  }

  let sink: GainNode | null = null;
  try {
    sink = ctx.createGain();
    sink.gain.value = 0;
    source.connect(analyser);
    analyser.connect(sink);
    sink.connect(ctx.destination);
  } catch {
    try {
      source.connect(analyser);
    } catch {
      masterMeter = null;
      return;
    }
    sink = null;
  }

  masterMeter = { trackId, source, analyser, sink };
  meterAnalysers.set(trackId, analyser);
}

/** Read a lightweight peak/RMS snapshot for a track or master meter. */
export function readMeterLevel(trackId: string): MeterLevel {
  const analyser = meterAnalysers.get(trackId);
  if (!analyser) return SILENT_METER;

  try {
    let buffer = meterBuffers.get(analyser);
    if (!buffer || buffer.length !== analyser.fftSize) {
      buffer = new Float32Array(analyser.fftSize) as Float32Array<ArrayBuffer>;
      meterBuffers.set(analyser, buffer);
    }
    analyser.getFloatTimeDomainData(buffer);

    let peak = 0;
    let sumSquares = 0;
    for (let i = 0; i < buffer.length; i += 1) {
      const sample = Math.abs(buffer[i] ?? 0);
      if (sample > peak) peak = sample;
      sumSquares += sample * sample;
    }

    return {
      peak,
      rms: Math.sqrt(sumSquares / buffer.length),
      clipping: peak >= 1,
    };
  } catch {
    return SILENT_METER;
  }
}

export type MasterSpectrumSnapshot = Readonly<{
  fftDb: Float32Array;
  timeDomainSamples: Float32Array;
  sampleRate: number;
}>;

/** 計測できないときに返す無音の定数(アロケーションなし)。 */
export const SILENT_SPECTRUM: MasterSpectrumSnapshot = {
  fftDb: new Float32Array(128).fill(-100),
  timeDomainSamples: new Float32Array(256),
  sampleRate: 48_000,
};

/**
 * Read one frame for the spectrum meter from the live master analyser.
 * Returns SILENT_SPECTRUM when the graph is missing or the context is not running.
 */
export function readMasterSpectrumSnapshot(): MasterSpectrumSnapshot {
  const analyser = masterMeter?.analyser;
  if (!analyser || analyser.context.state !== 'running') return SILENT_SPECTRUM;
  try {
    const fftDb = new Float32Array(analyser.frequencyBinCount);
    const timeDomainSamples = new Float32Array(analyser.fftSize);
    analyser.getFloatFrequencyData(fftDb);
    analyser.getFloatTimeDomainData(timeDomainSamples);
    return { fftDb, timeDomainSamples, sampleRate: analyser.context.sampleRate };
  } catch {
    return SILENT_SPECTRUM;
  }
}

/**
 * Resolve which tracks are audible given mute/solo flags.
 *
 * Rules:
 *  - If at least one track is soloed, only soloed tracks are audible.
 *  - A muted track is never audible (mute overrides solo).
 *  - The master track is not a sound source and is excluded.
 *
 * Pure: returns a Set of audible track ids. Unit tested.
 */
export function computeAudibleTracks(tracks: readonly Track[], vca?: ReturnType<typeof resolveVcaByTrack>): Set<string> {
  const soundTracks = tracks.filter((t) => t.type !== 'master');
  const anySolo = soundTracks.some((t) => t.solo && !t.mute && !vca?.get(t.id)?.mute);
  const audible = new Set<string>();
  for (const t of soundTracks) {
    if (t.mute || vca?.get(t.id)?.mute) continue;
    if (anySolo && !t.solo) continue;
    audible.add(t.id);
  }
  return audible;
}

/** Conservative ceiling for persistent channel, effect, meter, and route nodes. */
export const MAX_ROUTING_GRAPH_NODES = 4_096;

export class AudioRoutingGraphError extends Error {
  readonly code: 'invalid-routing' | 'graph-node-limit';

  constructor(
    code: 'invalid-routing' | 'graph-node-limit',
    message: string,
    readonly observedNodes: number | null = null,
  ) {
    super(message);
    this.name = 'AudioRoutingGraphError';
    this.code = code;
  }
}

type CompiledRoutingEdge = CompiledAudioRoutingPlan['edges'][number];

/** Stable runtime identity for a persisted output/send edge. */
export function audioRoutingEdgeKey(edge: CompiledRoutingEdge): string {
  return edge.kind === 'output'
    ? `output:${edge.sourceTrackId}`
    : `send:${edge.sendId}`;
}

/** Deterministic topology signature shared by live/offline parity tests. */
export function audioRoutingTopologySignature(plan: CompiledAudioRoutingPlan): string {
  return plan.edges.map((edge) => {
    const destination = edge.destination.type === 'master'
      ? 'master'
      : `bus:${edge.destination.trackId}`;
    return edge.kind === 'output'
      ? `output:${edge.sourceTrackId}>${destination}`
      : `send:${edge.sendId}:${edge.sourceTrackId}:${edge.position}>${destination}`;
  }).join('|');
}

/** Count every static node before constructing any per-channel AudioNode. */
export function estimateRoutingGraphNodeCount(
  project: Project,
  plan: CompiledAudioRoutingPlan,
  metering: 'live' | 'disabled',
): number {
  const channels = project.tracks.filter((track) => track.type !== 'master');
  const ducks = activeSidechains(project);
  const masterMeterNodes = metering === 'live'
    && project.tracks.some((track) => track.type === 'master')
    ? 2
    : 0;
  const { pan, effects } = masterControls(project);
  const automatedSends = automatedSendIds(project);
  return Number(pan) + effectChainNodeCount(effects) + masterMeterNodes + channels.reduce(
    (count, track) => count + 4 + Number(ducks.has(track.id)) + (metering === 'live' ? 1 : 0)
      + effectChainNodeCount(track.effects),
    plan.edges.length + (metering === 'live' ? plan.edges.filter((edge) =>
      edge.kind === 'send' && automatedSends.has(edge.sendId)).length : 0),
  );
}

export function assertRoutingGraphNodeBudget(
  project: Project,
  plan: CompiledAudioRoutingPlan,
  metering: 'live' | 'disabled',
): number {
  const observed = estimateRoutingGraphNodeCount(project, plan, metering);
  if (!Number.isSafeInteger(observed) || observed > MAX_ROUTING_GRAPH_NODES) {
    throw new AudioRoutingGraphError(
      'graph-node-limit',
      `Audio routing requires more than ${MAX_ROUTING_GRAPH_NODES} static nodes.`,
      Number.isSafeInteger(observed) ? observed : Number.MAX_SAFE_INTEGER,
    );
  }
  return observed;
}

export function requireCompiledRouting(project: Project): CompiledAudioRoutingPlan {
  const compiled = compileAudioRouting(project);
  if (compiled.ok) return compiled.plan;
  const first = compiled.errors[0];
  const detail = first ? ` ${first.path}: ${first.message}` : '';
  throw new AudioRoutingGraphError(
    'invalid-routing',
    `Audio routing is invalid.${detail}`,
  );
}

export type ResolvedAudioRoutingMix = Readonly<{
  audibleChannelIds: ReadonlySet<string>;
  activeEdgeIds: ReadonlySet<string>;
  edgeGains: ReadonlyMap<string, number>;
}>;

function automatedSendIds(project: Project): ReadonlySet<string> {
  return new Set(planningLanes(project).flatMap((lane) =>
    lane.target.type === 'track-send-level' && activeRead(project, lane) ? [lane.target.sendId] : []));
}

export function resolveRoutingSendLevels(project: Project) {
  const opens = new Set<string>();
  for (const lane of planningLanes(project)) {
    if (lane.target.type === 'track-send-level' && activeRead(project, lane)
      && lane.points.some(p => p.value > 0)) opens.add(lane.target.sendId);
  }
  return new Map(project.audioRouting.sends.map(send => {
    const gain = clampVolume(send.gain);
    return [send.id, { gain, canOpen: send.enabled && (gain > 0 || opens.has(send.id)) }];
  }));
}

/**
 * Resolve channel gates separately from route gates.
 *
 * In solo mode, upstream edges which reach a solo and downstream edges which
 * leave a solo are opened. An unrelated dry output from an upstream source is
 * therefore not leaked merely because another send from that source reaches a
 * soloed Bus. Muted channels block traversal and always remain silent.
 */
export function resolveAudioRoutingMix(
  project: Project,
  plan: CompiledAudioRoutingPlan,
): ResolvedAudioRoutingMix {
  const tracks = new Map(project.tracks.map((track) => [track.id, track]));
  const vca = resolveVcaByTrack(project.vcaGroups);
  const muted = (track: Track) => track.mute || vca.get(track.id)?.mute;
  const sends = resolveRoutingSendLevels(project);
  const activeStructuralEdges = plan.edges.filter((edge) => {
    if (edge.kind === 'output') return true;
    const send = sends.get(edge.sendId);
    return send?.canOpen;
  });
  const outgoing = new Map<string, CompiledRoutingEdge[]>();
  const incoming = new Map<string, CompiledRoutingEdge[]>();
  for (const edge of activeStructuralEdges) {
    const sourceEdges = outgoing.get(edge.sourceTrackId) ?? [];
    sourceEdges.push(edge);
    outgoing.set(edge.sourceTrackId, sourceEdges);
    if (edge.destination.type === 'bus') {
      const targetEdges = incoming.get(edge.destination.trackId) ?? [];
      targetEdges.push(edge);
      incoming.set(edge.destination.trackId, targetEdges);
    }
  }

  const solos = project.tracks.filter(
    (track) => track.type !== 'master' && track.solo && !muted(track),
  );
  const audibleChannelIds = new Set<string>();
  const allowedEdgeIds = new Set<string>();

  if (solos.length === 0) {
    for (const track of project.tracks) {
      if (track.type !== 'master' && !muted(track)) audibleChannelIds.add(track.id);
    }
    for (const edge of activeStructuralEdges) {
      if (audibleChannelIds.has(edge.sourceTrackId)) {
        allowedEdgeIds.add(audioRoutingEdgeKey(edge));
      }
    }
  } else {
    // Keep the two traversals independent: upstream branches must never
    // enable a parallel downstream dry output.
    const visit = (startTrackId: string, upstream: boolean) => {
      const adjacent = upstream ? incoming : outgoing;
      const pending = [startTrackId];
      const visited = new Set<string>();
      while (pending.length > 0) {
        const trackId = pending.pop()!;
        if (visited.has(trackId)) continue;
        visited.add(trackId);
        const track = tracks.get(trackId);
        if (!track || track.type === 'master' || muted(track)) continue;
        audibleChannelIds.add(trackId);
        for (const edge of adjacent.get(trackId) ?? []) {
          if (upstream) {
            const source = tracks.get(edge.sourceTrackId);
            if (!source || source.type === 'master' || muted(source)) continue;
            pending.push(edge.sourceTrackId);
          } else if (edge.destination.type === 'bus') pending.push(edge.destination.trackId);
          allowedEdgeIds.add(audioRoutingEdgeKey(edge));
        }
      }
    };
    for (const solo of solos) {
      visit(solo.id, true);
      visit(solo.id, false);
    }
  }

  const edgeGains = new Map<string, number>();
  const activeEdgeIds = new Set<string>();
  for (const edge of plan.edges) {
    const key = audioRoutingEdgeKey(edge);
    const allowed = allowedEdgeIds.has(key) && (edge.kind === 'output'
      || (edge.destination.type === 'bus' && audibleChannelIds.has(edge.destination.trackId)));
    if (allowed) activeEdgeIds.add(key);
    edgeGains.set(key, !allowed ? 0 : edge.kind === 'output' ? 1 : sends.get(edge.sendId)!.gain);
  }
  return { audibleChannelIds, activeEdgeIds, edgeGains };
}

type OwnedRouteEdge = Readonly<{
  tap: AudioNode;
  gain: GainNode;
  gate: GainNode | null;
  automated: boolean;
}>;

type AutomationTargetOverride = Readonly<{
  generation: number;
  /** Infinity while manually held; finite while returning to the frozen curve. */
  until: number;
}>;

/** Live/offline node chain for one source or Bus channel. */
export class TrackGraph {
  readonly trackId: string;
  readonly input: GainNode;
  private readonly ctx: BaseAudioContext;
  private readonly audibilityGate: GainNode | null;
  private ducking: GainNode | null = null;
  private envelope = { onset: -1, gain: 1 };
  private readonly fader: GainNode;
  private readonly panner: StereoPannerNode;
  private output: AudioNode;
  private readonly vcaGain: GainNode | null;
  private readonly meter: AnalyserNode | null;
  automationWriter(target: V14ReadTarget): AutomationParamWriter | null {
    if (target.trackId !== this.trackId) return null;
    if (target.type === 'track-insert-param') return this.effectChain?.automationWriter(target.effectId, target.param) ?? null;
    if (target.type === 'track-send-level') {
      const key = 'send:' + target.sendId;
      const edge = this.routeEdges.get(key);
      if (edge?.automated) return (v, t, i) => scheduleAudioParam(edge.gain.gain, clampVolume(v), t, i);
    }
    return null;
  }

  private readonly routeEdges = new Map<string, OwnedRouteEdge>();
  private readonly automationOverrides = new Map<
    AutomationTarget['type'],
    AutomationTargetOverride
  >();
  private automationOverrideGeneration = 0;
  private effectChain: BuiltEffectChain | null = null;
  private effectSignature: string | null = null;

  constructor(
    ctx: BaseAudioContext,
    destination: AudioNode | null,
    track: Track,
    metering: 'live' | 'disabled',
    bpm = 120,
    private readonly lanes?: InsertLanes,
    private readonly onError?: () => void,
  ) {
    this.ctx = ctx;
    this.trackId = track.id;
    const routed = destination === null;
    let audibilityGate: GainNode | null = null;
    let fader: GainNode | null = null;
    let panner: StereoPannerNode | null = null;
    let vcaGain: GainNode | null = null;
    let meter: AnalyserNode | null = null;
    try {
      if (routed) audibilityGate = ctx.createGain();
      fader = ctx.createGain();
      panner = ctx.createStereoPanner();
      if (routed) vcaGain = ctx.createGain();
      meter = metering === 'live' ? createMeterAnalyser(ctx) : null;
      // Fail silent until buildTrackGraphs applies the resolved initial mix.
      if (audibilityGate) audibilityGate.gain.value = 0;
      fader.gain.value = 0;
      panner.pan.value = clampPan(track.pan);
      if (audibilityGate) audibilityGate.connect(fader);
      if (vcaGain) fader.connect(vcaGain);
      if (meter) {
        try {
          panner.connect(meter);
          if (destination) meter.connect(destination);
          meterAnalysers.set(this.trackId, meter);
        } catch {
          try { panner.disconnect(meter); } catch { /* no connection */ }
          meter = null;
        }
      }
      if (!meter && destination) panner.connect(destination);
    } catch (error) {
      for (const node of [audibilityGate, fader, panner, meter, vcaGain]) {
        try { node?.disconnect(); } catch { /* never connected */ }
      }
      if (meter && meterAnalysers.get(this.trackId) === meter) {
        meterAnalysers.delete(this.trackId);
      }
      throw error;
    }
    this.audibilityGate = audibilityGate;
    this.fader = fader;
    this.panner = panner;
    this.vcaGain = vcaGain;
    this.output = meter ?? panner;
    this.meter = meter;
    // Routed voices enter the audibility gate. Legacy/direct construction keeps
    // the historical public input=fader shape used by isolated effect tests.
    this.input = audibilityGate ?? fader;
    try {
      this.updateEffects(track.effects, bpm);
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  /** Apply volume/pan/mute/solo state to the live nodes. */
  apply(
    track: Track,
    audible: boolean,
    when: number,
    mode: MixUpdateMode,
  ): void {
    const mix = resolveTrackMix(track, !!this.audibilityGate || audible);
    this.applyAudibility(audible, when, mode);
    applyAudioParam(this.fader.gain, mix.gain, when, mode);
    applyAudioParam(this.panner.pan, mix.pan, when, mode);
  }

  applyVcaGain(gain: number, when: number, mode: MixUpdateMode): void {
    if (this.vcaGain) applyAudioParam(this.vcaGain.gain, gain, when, mode);
  }

  private get insertFeed() {
    return this.vcaGain ?? this.fader;
  }

  /** Update only the routed channel gate, preserving fader/pan automation. */
  applyAudibility(
    audible: boolean,
    when: number,
    mode: MixUpdateMode,
  ): void {
    if (!this.audibilityGate) return;
    applyAudioParam(this.audibilityGate.gain, audible ? 1 : 0, when, mode);
  }

  /**
   * Apply one scalar without rebuilding effects, routing, or the other
   * parameter. Returns false while a manual automation override owns it.
   */
  applyScalar(
    target: AutomationTarget['type'],
    track: Track,
    audible: boolean,
    when: number,
    mode: MixUpdateMode,
  ): boolean {
    if (track.id !== this.trackId || this.automationOverrides.has(target)) {
      return false;
    }
    const value = target === 'track-volume' ? track.volume : track.pan;
    applyAudioParam(this.automationParam(target), this.safeAutomationValue(target, value, audible), when, mode);
    return true;
  }

  /**
   * Gate one owned Auto Punch window without mutating persisted mix state.
   *
   * Web Audio automation is evaluated on the render clock, so the half-open
   * [punchInTime, punchOutTime) interval remains sample-accurate even when the
   * scheduler lookahead wakes late. Direct/legacy graphs have no independent
   * audibility gate and deliberately remain unchanged.
   */
  schedulePunchAudibility(
    punchInTime: number,
    punchOutTime: number,
    restoreAudible: boolean,
  ): void {
    if (
      !Number.isFinite(punchInTime)
      || !Number.isFinite(punchOutTime)
      || punchInTime < 0
      || punchOutTime <= punchInTime
    ) {
      throw new RangeError('Auto Punch requires a positive finite AudioContext time window.');
    }
    if (!this.audibilityGate) return;
    const gain = this.audibilityGate.gain as AudioParam & {
      setValueAtTime?: (value: number, startTime: number) => AudioParam;
    };
    if (typeof gain.setValueAtTime !== 'function') {
      throw new Error('Auto Punch requires sample-accurate audibility automation.');
    }
    gain.setValueAtTime(0, punchInTime);
    gain.setValueAtTime(restoreAudible ? 1 : 0, punchOutTime);
  }

  /** Append one sample-accurate volume or pan automation command. */
  scheduleAutomation(
    target: AutomationTarget['type'],
    value: number,
    when: number,
    interpolation: 'hold' | 'linear' | number,
    audible: boolean,
  ): void {
    if (typeof interpolation === 'number') this.automationOverrides.delete(target);
    const activeOverride = this.automationOverrides.get(target);
    if (activeOverride) {
      if (when <= activeOverride.until) return;
      this.automationOverrides.delete(target);
    }
    scheduleAudioParam(this.automationParam(target), this.safeAutomationValue(target, value, audible), when, interpolation);
  }

  /**
   * Cancel already-scheduled lookahead and take manual ownership of one target.
   * The fader/panner remains independent from the audibility gate, so mute,
   * solo, and route decisions are unchanged by the override.
   */
  beginAutomationOverride(
    target: AutomationTarget['type'],
    value: number,
    when: number,
    audible = true,
  ): number {
    const generation = this.nextAutomationOverrideGeneration();
    this.automationOverrides.set(target, { generation, until: Infinity });
    this.smoothAutomationOverride(target, value, when, audible);
    return generation;
  }

  /** Update a manually owned value without releasing its scheduling fence. */
  updateAutomationOverride(
    target: AutomationTarget['type'],
    value: number,
    when: number,
    audible = true,
  ): number {
    if (!this.automationOverrides.has(target)) {
      return this.beginAutomationOverride(target, value, when, audible);
    }
    this.smoothAutomationOverride(target, value, when, audible);
    return this.automationOverrides.get(target)!.generation;
  }

  /**
   * Return to a value from the frozen playback curve. Commands at or before the
   * return endpoint remain fenced; the next later lookahead command resumes the
   * curve and retires this exact override generation.
   */
  releaseAutomationOverride(
    target: AutomationTarget['type'],
    frozenValue: number,
    when: number,
    returnSeconds: number,
    audible = true,
    expectedGeneration?: number,
  ): boolean {
    const active = this.automationOverrides.get(target);
    if (!active || (
      expectedGeneration !== undefined
      && active.generation !== expectedGeneration
    )) {
      return false;
    }
    const duration = Number.isFinite(returnSeconds)
      ? Math.max(0, returnSeconds)
      : 0;
    const endTime = when + duration;
    this.automationOverrides.set(target, {
      generation: active.generation,
      until: endTime,
    });
    const param = this.automationParam(target);
    const safeValue = this.safeAutomationValue(target, frozenValue, audible);
    rampFromCurrent(param, safeValue, when, duration);
    return true;
  }

  /** True while manual ownership or its ordered return ramp fences lookahead. */
  isAutomationOverridden(
    target: AutomationTarget['type'],
    when = this.ctx.currentTime,
  ): boolean {
    const active = this.automationOverrides.get(target);
    return active !== undefined && when <= active.until;
  }

  private automationParam(target: AutomationTarget['type']): AudioParam {
    return target === 'track-volume' ? this.fader.gain : this.panner.pan;
  }

  private safeAutomationValue(
    target: AutomationTarget['type'],
    value: number,
    audible: boolean,
  ): number {
    return target === 'track-volume'
      ? (this.audibilityGate ? clampVolume(value) : (audible ? clampVolume(value) : 0))
      : clampPan(value);
  }

  private smoothAutomationOverride(
    target: AutomationTarget['type'],
    value: number,
    when: number,
    audible: boolean,
  ): void {
    const param = this.automationParam(target);
    const safeValue = this.safeAutomationValue(target, value, audible);
    rampFromCurrent(param, safeValue, when, AUTOMATION_MANUAL_SMOOTHING_SECONDS);
  }

  private nextAutomationOverrideGeneration(): number {
    this.automationOverrideGeneration =
      this.automationOverrideGeneration === Number.MAX_SAFE_INTEGER
        ? 1
        : this.automationOverrideGeneration + 1;
    return this.automationOverrideGeneration;
  }

  /** Rebuild the insert effect nodes when the track's effect list changes. */
  updateEffects(configs: readonly EffectConfig[], bpm = 120): void {
    const nextSignature = effectConfigSignature(configs, bpm);
    if (nextSignature === this.effectSignature) return;

    // Build first so allocation failures leave the currently audible chain
    // untouched. Only replace ownership after every new connection succeeds.
    const nextChain = buildEffectChain(this.ctx, configs, bpm, this.lanes, this.onError);
    const previousChain = this.effectChain;
    try {
      this.insertFeed.disconnect();
      this.connectEffectChain(nextChain);
    } catch (error) {
      nextChain.dispose();
      try {
        this.insertFeed.disconnect();
        if (previousChain) this.connectEffectChain(previousChain);
      } catch {
        // Preserve the new-chain failure. The caller will surface it and a full
        // session rebuild remains available on the next play request.
      }
      throw error;
    }

    previousChain?.dispose();
    this.effectChain = nextChain;
    this.effectSignature = nextSignature;
  }

  private connectEffectChain(chain: BuiltEffectChain): void {
    if (chain.isBypassed || chain.input === null || chain.output === null) {
      this.insertFeed.connect(this.ducking ?? this.panner);
      return;
    }
    this.insertFeed.connect(chain.input);
    chain.output.connect(this.ducking ?? this.panner);
  }

  setDucking(enabled: boolean) {
    if (!!this.ducking === enabled) return;
    const tail = this.effectChain?.output ?? this.insertFeed;
    if (this.ducking) {
      tail.disconnect(this.ducking);
      this.ducking.disconnect();
      this.ducking = null;
      this.envelope.onset = -1;
      tail.connect(this.panner);
    } else {
      this.ducking = this.ctx.createGain();
      this.ducking.gain.value = 1;
      this.ducking.connect(this.panner);
      tail.disconnect(this.panner);
      tail.connect(this.ducking);
    }
  }

  duck(config: SidechainConfig, times: number[]) {
    const param = this.ducking?.gain;
    if (!param) return;
    const ramps = compileSidechainGainRamps(times, config, this.envelope);
    if (ramps[0]?.kind === 'linear') param.cancelScheduledValues(ramps[0].timeSeconds);
    applySidechainRamps(param, ramps);
  }

  /** Allocate and connect one independently gated main/send edge. */
  connectRouteEdge(
    key: string,
    position: 'pre-fader' | 'post-fader',
    destination: AudioNode,
    automationBase?: number,
    live = false,
  ): void {
    if (!this.audibilityGate || !this.vcaGain) {
      throw new Error('TrackGraph: direct graphs cannot own routing edges.');
    }
    if (this.routeEdges.has(key)) {
      throw new Error(`TrackGraph: duplicate routing edge ${key}.`);
    }
    let tap = position === 'pre-fader' ? this.audibilityGate : this.output;
    const gain = this.ctx.createGain();
    gain.gain.value = automationBase ?? 0;
    let gate: GainNode | null = null;
    try {
      // Live automation runs even behind a closed route. Offline renders use
      // a frozen mix and can keep the original single-node automation path.
      if (live && automationBase !== undefined) {
        gate = this.ctx.createGain();
        gate.gain.value = 0;
      }
      try {
        tap.connect(gain);
      } catch (error) {
        if (tap !== this.meter) throw error;
        // Some WebViews can read an analyser but cannot use it inline.
        // Existing edges retain their own tap for disposal.
        tap = this.output = this.panner;
        tap.connect(gain);
      }
      gain.connect(gate ?? destination);
      gate?.connect(destination);
      this.routeEdges.set(key, { tap, gain, gate, automated: automationBase !== undefined });
    } catch (error) {
      try { tap.disconnect(gain); } catch { /* builder rollback follows */ }
      try { gain.disconnect(); } catch { /* never connected */ }
      try { gate?.disconnect(); } catch { /* never connected */ }
      throw error;
    }
  }

  applyRouteEdge(
    key: string,
    gain: number,
    when: number,
    mode: MixUpdateMode,
    audible: boolean,
  ): void {
    const edge = this.routeEdges.get(key);
    if (!edge) return;
    if (edge.gate) {
      applyAudioParam(edge.gate.gain, audible ? 1 : 0, when, mode);
    } else if (!edge.automated || mode === 'immediate') {
      applyAudioParam(edge.gain.gain, clampVolume(gain), when, mode);
    }
  }

  /** Disconnect from the graph. */
  dispose(): void {
    this.automationOverrides.clear();
    for (const edge of this.routeEdges.values()) {
      try { edge.tap.disconnect(edge.gain); } catch { /* already disconnected */ }
      try { edge.gain.disconnect(); } catch { /* already disconnected */ }
      try { edge.gate?.disconnect(); } catch { /* already disconnected */ }
    }
    this.routeEdges.clear();
    try { this.audibilityGate?.disconnect(); } catch { /* already disconnected */ }
    try { this.ducking?.disconnect(); } catch { /* already disconnected */ }
    try { this.fader.disconnect(); } catch { /* already disconnected */ }
    this.effectChain?.dispose();
    try { this.panner.disconnect(); } catch { /* already disconnected */ }
    if (this.meter) {
      try {
        this.meter.disconnect();
      } catch {
        // already disconnected
      }
      if (meterAnalysers.get(this.trackId) === this.meter) {
        meterAnalysers.delete(this.trackId);
      }
    }
    try { this.vcaGain?.disconnect(); } catch { /* already disconnected */ }
  }
}

/**
 * Build a TrackGraph for every sound track (non-master) and apply the initial
 * mute/solo state. Returns a map keyed by track id.
 */
export function buildTrackGraphs(
  ctx: BaseAudioContext,
  master: AudioNode,
  source: readonly Track[] | Project,
  when: number,
  metering: 'live' | 'disabled',
  suppliedPlan?: CompiledAudioRoutingPlan,
  suppliedMix?: ResolvedAudioRoutingMix,
  masterMeterSource: AudioNode = master,
  onError?: () => void,
): Map<string, TrackGraph> {
  const legacyTracks = Array.isArray(source) ? source : null;
  const project = legacyTracks ? null : source as Project;
  const tracks: readonly Track[] = legacyTracks ?? project?.tracks ?? [];
  const plan = project ? (suppliedPlan ?? requireCompiledRouting(project)) : null;
  if (project && plan) assertRoutingGraphNodeBudget(project, plan, metering);
  const graphs = new Map<string, TrackGraph>();
  const legacyAudible = project ? null : computeAudibleTracks(tracks);
  const routingMix = project && plan
    ? (suppliedMix ?? resolveAudioRoutingMix(project, plan))
    : null;
  if (metering === 'live') {
    installMasterMeter(
      ctx,
      masterMeterSource,
      tracks.find((track) => track.type === 'master')?.id ?? null,
    );
  }
  try {
    for (const track of tracks) {
      if (track.type === 'master') continue;
      const graph = new TrackGraph(ctx, project ? null : master, track, metering, project?.bpm,
        project && (metering === 'live' || routingMix?.audibleChannelIds.has(track.id)) ? insertLanes(project, track) : undefined, onError);
      graphs.set(track.id, graph);
    }
    if (project && plan && routingMix) {
      const automatedSends = automatedSendIds(project);
      const sends = new Map(project.audioRouting.sends.map((send) => [send.id, send]));
      const groups = resolveVcaByTrack(project.vcaGroups);
      for (const edge of plan.edges) {
        const sourceGraph = graphs.get(edge.sourceTrackId);
        if (!sourceGraph) throw new AudioRoutingGraphError(
          'invalid-routing',
          `Audio routing source is unavailable: ${edge.sourceTrackId}`,
        );
        const destinationTrackId = edge.destination.type === 'bus'
          ? edge.destination.trackId
          : null;
        const destination = destinationTrackId === null
          ? master
          : graphs.get(destinationTrackId)?.input;
        if (!destination) throw new AudioRoutingGraphError(
          'invalid-routing',
          `Audio routing destination is unavailable: ${destinationTrackId ?? 'master'}`,
        );
        const key = audioRoutingEdgeKey(edge);
        const automationBase = edge.kind === 'send' && automatedSends.has(edge.sendId)
          && (metering === 'live' || routingMix.activeEdgeIds.has(key))
          ? clampVolume(sends.get(edge.sendId)?.gain)
          : undefined;
        sourceGraph.connectRouteEdge(
          key,
          edge.kind === 'send' ? edge.position : 'post-fader',
          destination,
          automationBase,
          metering === 'live',
        );
      }
      for (const track of tracks) {
        const graph = graphs.get(track.id);
        if (!graph) continue;
        graph.applyVcaGain(groups.get(track.id)?.gain ?? 1, when, 'immediate');
        graph.apply(track, routingMix.audibleChannelIds.has(track.id), when, 'immediate');
      }
      applyEdges(graphs, plan, routingMix, when, 'immediate');
    } else if (legacyAudible) {
      for (const track of tracks) {
        graphs.get(track.id)?.apply(
          track,
          legacyAudible.has(track.id),
          when,
          'immediate',
        );
      }
    }
    return graphs;
  } catch (error) {
    for (const graph of graphs.values()) graph.dispose();
    graphs.clear();
    if (metering === 'live') disposeMasterMeter(masterMeterSource);
    throw error;
  }
}

/** Apply current mute/solo/volume/pan state to existing graphs. */
export function applyMixState(
  graphs: Map<string, TrackGraph>,
  source: readonly Track[] | Project,
  when: number,
  suppliedPlan?: CompiledAudioRoutingPlan,
  mode: 'full' | 'vca' = 'full',
  suppliedMix?: ResolvedAudioRoutingMix,
): void {
  const legacyTracks = Array.isArray(source) ? source : null;
  const project = legacyTracks ? null : source as Project;
  const tracks: readonly Track[] = legacyTracks ?? project?.tracks ?? [];
  const plan = project ? (suppliedPlan ?? requireCompiledRouting(project)) : null;
  // Effect edits can rebuild insert chains while a session is running. Recheck
  // the same static-node ceiling used at startup before touching any live node,
  // so a newly adopted effect cannot bypass the allocation preflight.
  if (project && plan && mode === 'full') assertRoutingGraphNodeBudget(project, plan, 'live');
  const audible = project && plan
    ? suppliedMix ?? resolveAudioRoutingMix(project, plan)
    : null;
  const groups = resolveVcaByTrack(project?.vcaGroups ?? []);
  const legacyAudible = audible ? null : computeAudibleTracks(tracks);
  for (const track of tracks) {
    const graph = graphs.get(track.id);
    if (!graph) continue;
    graph.applyVcaGain(groups.get(track.id)?.gain ?? 1, when, 'smoothed');
    if (mode === 'vca') {
      graph.applyAudibility(!!audible?.audibleChannelIds.has(track.id), when, 'smoothed');
      continue;
    }
    graph.updateEffects(track.effects, project?.bpm);
    graph.apply(
      track,
      audible?.audibleChannelIds.has(track.id) ?? legacyAudible?.has(track.id) ?? false,
      when,
      'smoothed',
    );
  }
  if (audible && plan) applyEdges(graphs, plan, audible, when, 'smoothed');
}

/**
 * Apply only Read Track scalars that are not currently owned by an enabled
 * automation lane. This preserves every unrelated graph and manual override.
 */
export function applyReadScalarMixState(
  graphs: Map<string, TrackGraph>,
  project: Project,
  targets: readonly AutomationTarget[],
  when: number,
  suppliedPlan?: CompiledAudioRoutingPlan,
  suspended?: Parameters<typeof isAutomationReadEnabled>[2],
): boolean {
  const plan = suppliedPlan ?? requireCompiledRouting(project);
  const audible = resolveAudioRoutingMix(project, plan).audibleChannelIds;
  const updates: Array<Readonly<{
    target: AutomationTarget;
    track: Track;
    graph: TrackGraph;
  }>> = [];
  for (const target of targets) {
    if (!isPlaybackTarget(target)) continue;
    const track = project.tracks.find((candidate) =>
      candidate.id === target.trackId && candidate.type !== 'master');
    const graph = graphs.get(target.trackId);
    if (!track || !graph) {
      throw new Error(`Missing live Track graph for ${target.trackId}.`);
    }
    const lane = automationLaneForTrack(
      planningLanes(project),
      target.trackId,
      target.type,
    );
    if (lane && isAutomationReadEnabled(project.automationReadState, lane, suspended)) {
      // The Track scalar is the lane's value before its first point (and on a
      // later loop pass). The accepted session still owns the old Project
      // snapshot, so preserving it would silently play the stale base value.
      // Stop and rebuild from the committed Project instead of partially
      // cancelling a scheduled automation window here.
      return false;
    }
    updates.push({ target, track, graph });
  }
  for (const { target, track, graph } of updates) {
    if (!graph.applyScalar(
      target.type,
      track,
      audible.has(track.id),
      when,
      'smoothed',
    )) {
      throw new Error(`Automation override owns ${target.trackId}:${target.type}.`);
    }
  }
  return true;
}

/** Apply send enable/gain and route-aware solo gates without touching automation. */
export function applyRoutingMixState(
  graphs: Map<string, TrackGraph>,
  project: Project,
  when: number,
  suppliedPlan?: CompiledAudioRoutingPlan,
  suppliedMix?: ResolvedAudioRoutingMix,
): void {
  const plan = suppliedPlan ?? requireCompiledRouting(project);
  const mix = suppliedMix ?? resolveAudioRoutingMix(project, plan);
  for (const track of project.tracks) {
    graphs.get(track.id)?.applyAudibility(
      mix.audibleChannelIds.has(track.id),
      when,
      'smoothed',
    );
  }
  applyEdges(graphs, plan, mix, when, 'smoothed');
}

function applyEdges(graphs: Map<string, TrackGraph>, plan: CompiledAudioRoutingPlan,
  mix: ResolvedAudioRoutingMix, when: number, mode: MixUpdateMode) {
  for (const edge of plan.edges) {
    const key = audioRoutingEdgeKey(edge);
    graphs.get(edge.sourceTrackId)?.applyRouteEdge(
      key,
      mix.edgeGains.get(key) ?? 0, when, mode, mix.activeEdgeIds.has(key),
    );
  }
}

export function configureSidechains(
  graphs: ReadonlyMap<string, TrackGraph>,
  configs: ReadonlyMap<string, SidechainConfig>,
) {
  for (const [id, graph] of graphs) graph.setDucking(configs.has(id));
}

export function scheduleSidechains(
  graphs: ReadonlyMap<string, TrackGraph>,
  configs: ReadonlyMap<string, SidechainConfig>,
  onsets: readonly { trackId: string; time: number }[],
) {
  for (const [id, config] of configs) {
    const times = onsets.filter(o => o.trackId === config.sourceTrackId).map(o => o.time);
    if (times.length) graphs.get(id)?.duck(config, times);
  }
}

/** Shared live lookahead, gesture return and one-pass offline dispatch. */
export function scheduleMixWindow(project: Project, graphs: Map<string, TrackGraph>, master: MasterAutomationGraph,
  audible: ReadonlySet<string>, window: AutomationScheduleWindow, only?: AutomationTarget, offline = false,
  suspended?: Parameters<typeof isAutomationReadEnabled>[2]) {
  const masterId = effectiveMasterTrackId(project);
  const tracks = new Map(project.tracks.map(t => [t.id, t]));
  for (const lane of planningLanes(project)) {
    const { target } = lane;
    if (target.type === 'track-filter-cutoff' || !isAutomationReadEnabled(project.automationReadState, lane, suspended)
      || (only && automationTargetKey(only) !== automationTargetKey(target))) continue;
    const track = tracks.get(target.trackId);
    if (!track) continue;
    if (offline && track.id !== masterId && !audible.has(track.id)) continue;
    if (isV14ReadTarget(target) && !lane.points.length) continue;
    const write = mixWriter(graphs, master, target, track.id === masterId, audible.has(track.id));
    if (!write) continue;
    const count = target.type === 'track-insert-param' && (target.param === 'mix' || target.param === 'wet') ? 2 : 1;
    const emit = (value:number,time:number,kind:'linear'|'hold') => {
      window.spend?.(count);
      write(value,time,kind);
    };
    if (planningLanes(project) !== project.automationLanes) {
      for (const c of automationResolver(project).stream(target,window,window.cc)) {
        emit(c.value,beatToTime(c.beat,window.transportTempo,window.anchorBeat,window.anchorTime),c.interpolation);
      }
    } else scheduleAutomationWindow(lane, automationBaseValue(track, target, project.audioRouting), window, emit);
  }
}

export function mixWriter(graphs: Map<string, TrackGraph>, master: MasterAutomationGraph,
  target: AutomationTarget, output: boolean, heard: boolean): AutomationParamWriter | null {
  const graph = graphs.get(target.trackId);
  if (!output && !graph) return null;
  if (isV14ReadTarget(target)) return (output ? master : graph!).automationWriter(target);
  return output ? master.scheduleAutomation.bind(master)
    : (v, t, i) => graph!.scheduleAutomation(target.type, v, t, i, heard);
}
