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

/** Validate that targetTrackId cannot side-chain from itself or form a cycle. */
export function hasSidechainCycle(
  edges: ReadonlyMap<string, string>,
  targetTrackId: string,
  sourceTrackId: string,
): boolean {
  if (targetTrackId === sourceTrackId) return true;
  const visited = new Set<string>([targetTrackId]);
  let cursor: string | undefined = sourceTrackId;
  while (cursor !== undefined) {
    if (visited.has(cursor)) return true;
    visited.add(cursor);
    cursor = edges.get(cursor);
  }
  return false;
}

/**
 * Compile trigger onset times (seconds) into monotonic AudioParam gain ramps
 * for a dedicated side-chain ducking GainNode.
 */
export function compileSidechainGainRamps(
  triggerTimesSeconds: readonly number[],
  config: SidechainConfig,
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
  let lastTime = -1;
  for (let i = 0; i < sorted.length; i += 1) {
    const start = sorted[i]!;
    if (start <= lastTime + 1e-4) continue;
    const nextStart = sorted[i + 1];
    const dipAt = start + attack;
    const rawReleaseEnd = dipAt + release;
    const releaseEnd = nextStart !== undefined && nextStart < rawReleaseEnd
      ? Math.max(dipAt + 1e-4, nextStart - 1e-4)
      : rawReleaseEnd;

    ramps.push({ timeSeconds: start, gain: 1, kind: 'set' });
    ramps.push({ timeSeconds: dipAt, gain: duckLinear, kind: 'linear' });
    ramps.push({ timeSeconds: releaseEnd, gain: 1, kind: 'linear' });
    lastTime = start;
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
