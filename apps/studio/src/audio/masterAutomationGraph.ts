import type { Project } from '@cts/project-model';
import { masterControls } from './automation';
import { buildEffectChain, type BuiltEffectChain } from './effects';
import type { V14ReadTarget, AutomationParamWriter } from './automation';
import { rampFromCurrent, scheduleAudioParam } from './mixState';
import {
  applyAudioParam,
  clampVolume,
  type MixUpdateMode,
} from './mixState';
import { AUTOMATION_MANUAL_SMOOTHING_SECONDS } from './graph';

type AutomationOverride = Readonly<{
  generation: number;
  until: number;
}>;

/**
 * Owns the persisted Master fader and its live automation schedule.
 *
 * The application-wide AudioEngine gain is intentionally kept out of this
 * controller: it remains an output/calibration stage while each playback
 * session gets an independently disposable Master fader.
 */
export class MasterAutomationGraph {
  private automationOverride: AutomationOverride | null = null;
  private automationOverrideGeneration = 0;

  constructor(
    private readonly ctx: BaseAudioContext,
    private readonly fader: GainNode,
    private readonly pan?: AudioParam,
  ) {}

  private chain?: BuiltEffectChain;
  input(project: Project, sink: AudioNode, onError: () => void) {
    const { effects, lanes } = masterControls(project);
    this.chain = buildEffectChain(this.ctx, effects, project.bpm, lanes, onError);
    this.chain.output?.connect(sink);
    return this.chain.input ?? sink;
  }

  schedulePan(value: number, when: number, interpolation: 'hold' | 'linear' | number) {
    if (this.pan) scheduleAudioParam(this.pan, value, when, interpolation);
  }

  automationWriter(target: V14ReadTarget): AutomationParamWriter | null {
    if (target.type === 'track-insert-param') return this.chain?.automationWriter(target.effectId, target.param) ?? null;
    return target.type === 'master-pan' && this.pan ? this.schedulePan.bind(this) : null;
  }

  /** Apply the persisted Master scalar unless a manual gesture owns it. */
  applyScalar(
    value: number,
    when: number,
    mode: MixUpdateMode,
  ): boolean {
    this.retireExpiredOverride(this.ctx.currentTime);
    if (this.automationOverride !== null) return false;
    applyAudioParam(this.fader.gain, clampVolume(value), when, mode);
    return true;
  }

  /** Append one sample-accurate volume command to the Master fader. */
  scheduleAutomation(
    value: number,
    when: number,
    interpolation: 'hold' | 'linear' | number,
  ): void {
    if (typeof interpolation === 'number') this.automationOverride = null;
    this.retireExpiredOverride(this.ctx.currentTime);
    const activeOverride = this.automationOverride;
    if (activeOverride !== null) {
      if (when <= activeOverride.until) return;
    }

    const safeValue = clampVolume(value);
    scheduleAudioParam(this.fader.gain, safeValue, when, interpolation);

  }

  /** Cancel lookahead commands and give a manual gesture ownership. */
  beginAutomationOverride(value: number, when: number): number {
    const generation = this.nextAutomationOverrideGeneration();
    this.automationOverride = { generation, until: Number.POSITIVE_INFINITY };
    this.smoothAutomationOverride(value, when);
    return generation;
  }

  /** Update a manually owned value while retaining its scheduling fence. */
  updateAutomationOverride(value: number, when: number): number {
    if (this.automationOverride === null) {
      return this.beginAutomationOverride(value, when);
    }
    this.smoothAutomationOverride(value, when);
    return this.automationOverride.generation;
  }

  /**
   * Return to the frozen playback curve and resume later lookahead commands.
   * A generation token prevents a stale pointer-up from releasing a newer drag.
   */
  releaseAutomationOverride(
    frozenValue: number,
    when: number,
    returnSeconds: number,
    expectedGeneration?: number,
  ): boolean {
    const active = this.automationOverride;
    if (
      active === null
      || (
        expectedGeneration !== undefined
        && active.generation !== expectedGeneration
      )
    ) {
      return false;
    }

    const duration = Number.isFinite(returnSeconds)
      ? Math.max(0, returnSeconds)
      : 0;
    const endTime = when + duration;
    this.automationOverride = {
      generation: active.generation,
      until: endTime,
    };
    const safeValue = clampVolume(frozenValue);
    rampFromCurrent(this.fader.gain, safeValue, when, duration);
    return true;
  }

  /** True while a gesture or its return ramp owns the fader. */
  isAutomationOverridden(when = this.ctx.currentTime): boolean {
    this.retireExpiredOverride(when);
    return this.automationOverride !== null;
  }

  /** Release session-owned gesture state during teardown. */
  dispose(): void {
    this.chain?.dispose();
    this.automationOverride = null;
  }

  private smoothAutomationOverride(value: number, when: number): void {
    const safeValue = clampVolume(value);
    rampFromCurrent(this.fader.gain, safeValue, when, AUTOMATION_MANUAL_SMOOTHING_SECONDS);
  }

  private nextAutomationOverrideGeneration(): number {
    this.automationOverrideGeneration =
      this.automationOverrideGeneration === Number.MAX_SAFE_INTEGER
        ? 1
        : this.automationOverrideGeneration + 1;
    return this.automationOverrideGeneration;
  }

  private retireExpiredOverride(now: number): void {
    const active = this.automationOverride;
    if (active !== null && Number.isFinite(now) && now > active.until) {
      this.automationOverride = null;
    }
  }
}

export type SessionMasterGraph = Readonly<{
  /** Natural-drain/final-tail stage. */
  output: GainNode;
  meterSource: AudioNode;
  /** Persisted Project Master fader. */
  master: GainNode;
  /** Application-wide output/calibration stage. */
  engineMaster: GainNode;
  automation: MasterAutomationGraph;
  dispose: () => void;
}>;

/**
 * Build an isolated playback Master topology:
 * session output -> Project Master fader -> engine output/calibration stage.
 */
export function buildSessionMasterGraph(
  ctx: BaseAudioContext,
  engineMaster: GainNode,
  projectMasterGain: number,
  when: number,
  pan = false,
): SessionMasterGraph {
  let output: GainNode | null = null;
  let master: GainNode | null = null;
  let automation: MasterAutomationGraph | null = null;
  let panner: StereoPannerNode | null = null;
  function disconnect() {
    try { output?.disconnect(master!); } catch { /* partial connection */ }
    try { master?.disconnect(panner ?? engineMaster); } catch { /* partial connection */ }
    try { panner?.disconnect(engineMaster); } catch { /* partial connection */ }
  }

  try {
    output = ctx.createGain();
    master = ctx.createGain();
    output.gain.value = 1;
    master.gain.value = 1;
    output.connect(master);
    panner = connectMasterPan(ctx, master, engineMaster, pan);
    automation = new MasterAutomationGraph(ctx, master, panner?.pan);
    applyAudioParam(engineMaster.gain, 1, when, 'immediate');
    automation.applyScalar(projectMasterGain, when, 'immediate');
  } catch (error) {
    automation?.dispose();
    disconnect();
    throw error;
  }

  let disposed = false;
  return {
    output, master, meterSource: panner ?? master,
    engineMaster,
    automation,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      automation?.dispose();
      disconnect();
    },
  };
}

export function connectMasterPan(ctx: BaseAudioContext, fader: GainNode, sink: AudioNode, enabled: boolean) {
  const pan = enabled ? ctx.createStereoPanner() : null;
  try {
    pan?.connect(sink);
    fader.connect(pan ?? sink);
    return pan;
  } catch (error) {
    try { pan?.disconnect(); } catch { /* partial connection */ }
    throw error;
  }
}
