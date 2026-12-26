import type { AudioRouting, Track, VcaGroup } from '@cts/project-model';
import { effectConfigSignature } from './effects';

export const MIX_RAMP_SECONDS = 0.01;

export type MixUpdateMode = 'immediate' | 'smoothed';

export type MasterMix = Readonly<{
  trackId: string | null;
  gain: number;
}>;

export type ResolvedTrackMix = Readonly<{
  gain: number;
  pan: number;
}>;

export function resolveVcaByTrack(groups: readonly VcaGroup[]): ReadonlyMap<string, VcaGroup> {
  const map = new Map<string, VcaGroup>();
  for (const group of groups) for (const id of group.memberTrackIds) map.set(id, group);
  return map;
}

/** Whether an existing live graph needs a mixer/effect update. */
export function hasLiveMixChanged(
  current: readonly Track[],
  next: readonly Track[],
  currentGroups?: readonly VcaGroup[],
  nextGroups?: readonly VcaGroup[],
): boolean {
  if (currentGroups !== nextGroups) {
    const before = resolveVcaByTrack(currentGroups ?? []);
    const after = resolveVcaByTrack(nextGroups ?? []);
    for (const { id } of next) {
      const a = before.get(id), b = after.get(id);
      if ((a?.gain ?? 1) !== (b?.gain ?? 1) || !!a?.mute !== !!b?.mute) return true;
    }
  }
  if (current === next) return false;
  return hasLiveTrackMixScalarChanged(current, next) ||
    current.some((track, index) => track.mute !== next[index]?.mute || track.solo !== next[index]?.solo);
}

/** Mixer changes that rewrite faders, panners or insert chains. */
export function hasLiveTrackMixScalarChanged(current: readonly Track[], next: readonly Track[]): boolean {
  if (current === next) return false;
  if (current.length !== next.length) return true;
  return current.some((track, index) => {
    const candidate = next[index];
    return (
      candidate === undefined ||
      track.id !== candidate.id ||
      track.volume !== candidate.volume ||
      track.pan !== candidate.pan ||
      effectConfigSignature(track.effects) !== effectConfigSignature(candidate.effects)
    );
  });
}

/** Whether an existing compiled graph needs only send-gain gate updates. */
export function hasLiveRoutingMixChanged(
  current: AudioRouting,
  next: AudioRouting,
): boolean {
  if (current === next) return false;
  if (current.sends.length !== next.sends.length) return true;
  return current.sends.some((send, index) => {
    const candidate = next.sends[index];
    return (
      candidate === undefined ||
      send.id !== candidate.id ||
      send.gain !== candidate.gain ||
      send.enabled !== candidate.enabled
    );
  });
}

/** Clamp a linear gain into the project-model range, failing silent on corruption. */
export function clampVolume(volume: unknown): number {
  if (typeof volume !== 'number' || !Number.isFinite(volume)) return 0;
  return Math.min(2, Math.max(0, volume));
}

/** Clamp a stereo pan into the project-model range, centring corrupt values. */
export function clampPan(pan: unknown): number {
  if (typeof pan !== 'number' || !Number.isFinite(pan)) return 0;
  return Math.min(1, Math.max(-1, pan));
}

/**
 * Resolve the one supported master control. Master mute/solo/pan remain
 * reserved and intentionally do not change legacy projects' sound.
 */
export function resolveMasterMix(tracks: readonly Track[]): MasterMix {
  const master = tracks.find((track) => track.type === 'master');
  return master
    ? { trackId: master.id, gain: clampVolume(master.volume) }
    : { trackId: null, gain: 1 };
}

export function resolveTrackMix(track: Track, audible: boolean): ResolvedTrackMix {
  return {
    gain: audible ? clampVolume(track.volume) : 0,
    pan: clampPan(track.pan),
  };
}

/**
 * Apply a mix value immediately during graph construction/offline rendering,
 * or with a short ramp for an already-audible live graph.
 */
export function applyAudioParam(
  param: AudioParam,
  value: number,
  when: number,
  mode: MixUpdateMode,
): void {
  const safeWhen = Number.isFinite(when) && when >= 0 ? when : 0;
  const candidate = param as AudioParam & {
    cancelAndHoldAtTime?: (cancelTime: number) => AudioParam;
    cancelScheduledValues?: (cancelTime: number) => AudioParam;
    setTargetAtTime?: (target: number, startTime: number, timeConstant: number) => AudioParam;
    setValueAtTime?: (value: number, startTime: number) => AudioParam;
  };

  if (mode === 'smoothed' && typeof candidate.setTargetAtTime === 'function') {
    try {
      if (typeof candidate.cancelAndHoldAtTime === 'function') {
        candidate.cancelAndHoldAtTime(safeWhen);
      } else {
        candidate.cancelScheduledValues?.(safeWhen);
      }
    } catch {
      // Some WebViews reject cancellation at a stale clock edge. A new target
      // is still safer than dropping the user's mixer update.
    }
    candidate.setTargetAtTime(value, safeWhen, MIX_RAMP_SECONDS);
    return;
  }

  try {
    candidate.cancelScheduledValues?.(safeWhen);
  } catch {
    // The immediate assignment below remains authoritative for new graphs.
  }
  scheduleAudioParam(param, value, safeWhen, 'hold');
}

export function applyMasterMix(
  master: GainNode,
  tracks: readonly Track[],
  when: number,
  mode: MixUpdateMode,
): MasterMix {
  const mix = resolveMasterMix(tracks);
  applyAudioParam(master.gain, mix.gain, when, mode);
  return mix;
}

export function scheduleAudioParam(param: AudioParam, value: number, when: number, interpolation: 'hold' | 'linear' | number): void {
  // A duration replaces queued commands with a ramp from the current value.
  if (typeof interpolation === 'number') return rampFromCurrent(param, value, when, interpolation);
  if (interpolation === 'linear' && typeof param.linearRampToValueAtTime === 'function') {
    param.linearRampToValueAtTime(value, when);
  } else if (typeof param.setValueAtTime === 'function') param.setValueAtTime(value, when);
  else param.value = value;
}

export function rampFromCurrent(param: AudioParam, value: number, when: number, duration: number) {
  if (typeof param.cancelAndHoldAtTime === 'function') param.cancelAndHoldAtTime(when);
  else {
    param.cancelScheduledValues?.(when);
    param.setValueAtTime?.(param.value, when);
  }
  scheduleAudioParam(param, value, when + duration, duration > 0 ? 'linear' : 'hold');
}
