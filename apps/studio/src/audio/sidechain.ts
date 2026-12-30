import { buildScheduleEvents, type SchedulePayload } from './events';
import { playbackClips } from './playbackClips';
import {
  activeSidechains, canReachAnyScheduleWindow, compHasNotes, effectiveOnsetBeat, realizeChordTrack, ScheduleEventLimitError,
  type Project,
} from '@cts/project-model';

export { activeSidechains } from '@cts/project-model';

export function hasActiveSidechainChanged(current: Project, next: Project): boolean {
  if (current.sidechains === next.sidechains) return false;
  const a = activeSidechains(current), b = activeSidechains(next);
  if (a.size !== b.size) return true;
  for (const [id, route] of a) {
    const other = b.get(id);
    if (!other || route.sourceTrackId !== other.sourceTrackId || route.amount !== other.amount ||
        route.attackSeconds !== other.attackSeconds || route.releaseSeconds !== other.releaseSeconds) return true;
  }
  return false;
}

export function triggerContentChanged(a: Project, b: Project): boolean {
  if (a.tracks === b.tracks && a.chordTrack === b.chordTrack && a.midiTakeFolders === b.midiTakeFolders) return false;
  const sources = new Set(a.sidechains.filter(r => r.enabled).map(r => r.sourceTrackId));
  if (!sources.size) return false;
  if (a.midiTakeFolders !== b.midiTakeFolders) {
    try {
      return scheduledTriggerSignature(a, sources) !== scheduledTriggerSignature(b, sources);
    } catch (error) {
      if (error instanceof ScheduleEventLimitError) return false; // The live budget handler owns this failure.
      throw error;
    }
  }
  const triggers = (clips: Project['tracks'][number]['clips']) => JSON.stringify(playbackClips(clips).map(clip =>
    clip.type === 'midi' ? { ...clip, notes: clip.notes?.map(({ expression: _expr, articulationId: _id, ...note }) => note) } : clip));
  for (const track of a.tracks) {
    if (!sources.has(track.id)) continue;
    const clips = b.tracks.find(t => t.id === track.id)?.clips;
    if (!clips || (clips !== track.clips && triggers(clips) !== triggers(track.clips))) return true;
  }
  const chords = (p: Project) => {
    const realized = realizeChordTrack(p, compHasNotes);
    return realized && sources.has(realized.track.id) ? realized.notes : null;
  };
  return JSON.stringify(chords(a)) !== JSON.stringify(chords(b));
}

function scheduledTriggerSignature(project: Project, sources: ReadonlySet<string>): string {
  const triggers = new Set<string>();
  for (const event of buildScheduleEvents(project)) {
    const payload = event.payload as SchedulePayload;
    if (!sources.has(payload.trackId)) continue;
    if (payload.kind === 'note') {
      triggers.add(JSON.stringify([payload.trackId, event.beat]));
    } else if (payload.probability > 0 && canReachAnyScheduleWindow(event)) {
      // Probability is sampled per transport pass. Keep the inputs to that
      // decision even for hits that are silent on the first pass.
      triggers.add(JSON.stringify([
        payload.trackId, effectiveOnsetBeat(event), payload.probability, payload.seed,
        payload.clipId, payload.eventId, payload.lane, payload.sourceStepIndex, payload.authoredBeat ?? event.beat,
      ]));
    }
  }
  return JSON.stringify([...triggers].sort());
}

export type DuckState = { onset: number; gain: number };

/**
 * Deterministic side-chain ducking envelope planner.
 * Shared between live AudioContext and OfflineAudioContext WAV export so
 * kick-to-bass / vocal-to-pad ducking renders identically everywhere.
 */

export type SidechainConfig = Readonly<{
  sourceTrackId: string;
  /** Ducking intensity in 0..1 (maps to 0..-24 dB gain reduction). */
  amount: number;
  /** Attack time in seconds (0.002..0.05). */
  attackSeconds: number;
  /** Release time in seconds (0.03..0.6). */
  releaseSeconds: number;
}>;

export type SidechainGainRamp = Readonly<{
  timeSeconds: number;
  gain: number;
  kind: 'set' | 'linear';
}>;

const MAX_DUCK_DB = 24;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

export { hasSidechainCycle } from '@cts/project-model';

/**
 * Compile trigger onset times (seconds) into monotonic AudioParam gain ramps
 * for a dedicated side-chain ducking GainNode.
 */
export function compileSidechainGainRamps(
  triggerTimesSeconds: readonly number[],
  config: SidechainConfig,
  state: DuckState = { onset: -1, gain: 1 },
): SidechainGainRamp[] {
  const amount = clamp(config.amount, 0, 1);
  if (amount <= 1e-4 || triggerTimesSeconds.length === 0) return [];

  const attack = clamp(config.attackSeconds, 0.002, 0.05);
  const release = clamp(config.releaseSeconds, 0.03, 0.6);
  const duckLinear = Math.pow(10, (-amount * MAX_DUCK_DB) / 20);
  const sorted = [...triggerTimesSeconds]
    .filter((t) => Number.isFinite(t) && t >= 0)
    .sort((a, b) => a - b);

  const ramps: SidechainGainRamp[] = [];
  for (const start of sorted) {
    const elapsed = start - state.onset;
    if (start <= state.onset + 1e-4) continue;
    let gain = 1;
    if (state.onset >= 0 && elapsed < attack + release) {
      // Replace only the future suffix. A linear endpoint keeps the prior
      // ramp intact even when its original endpoint was in an earlier batch.
      while (ramps.length && ramps[ramps.length - 1]!.timeSeconds >= start) ramps.pop();
      if (elapsed <= attack) {
        gain = state.gain + (duckLinear - state.gain) * elapsed / attack;
      } else {
        gain = duckLinear + (1 - duckLinear) * (elapsed - attack) / release;
        // End the shortened release just before retrigger, on the original
        // line. Never rewind half a long release into a previous window.
        const lead = Math.min(1e-4, (elapsed - attack) / 2);
        ramps.push({
          timeSeconds: start - lead,
          gain: gain - (1 - duckLinear) * lead / release,
          kind: 'linear',
        });
      }
      ramps.push({ timeSeconds: start, gain, kind: 'linear' });
    } else {
      ramps.push({ timeSeconds: start, gain, kind: 'set' });
    }
    state.onset = start;
    state.gain = gain;
    ramps.push({ timeSeconds: start + attack, gain: duckLinear, kind: 'linear' });
    ramps.push({ timeSeconds: start + attack + release, gain: 1, kind: 'linear' });
  }
  return ramps;
}

/** Schedule compiled side-chain ramps onto a Web Audio GainNode's gain param. */
export function applySidechainRamps(
  param: AudioParam,
  ramps: readonly SidechainGainRamp[],
  timeOffsetSeconds = 0,
): void {
  for (const ramp of ramps) {
    const at = Math.max(0, ramp.timeSeconds + timeOffsetSeconds);
    if (ramp.kind === 'set') {
      param.setValueAtTime(ramp.gain, at);
    } else {
      param.linearRampToValueAtTime(ramp.gain, at);
    }
  }
}
