/**
 * Chunked long-duration PCM16 streaming recorder (up to 10 minutes / 600s)
 * and Quick Punch / Auto Input Monitoring state machine.
 */

export const MAX_STREAMING_RECORDING_SECONDS = 600;
export type InputMonitoringMode = 'off' | 'auto' | 'always';

/** Determine whether live input monitoring should be audible right now. */
export function shouldMonitorInput(
  mode: InputMonitoringMode,
  isArmed: boolean,
  isPlaying: boolean,
  isRecording: boolean,
): boolean {
  if (!isArmed || mode === 'off') return false;
  if (mode === 'always') return true;
  // Auto monitoring: audible while stopped (rehearsing) or actively recording/punched-in,
  // muted during playback so existing takes are heard cleanly.
  return !isPlaying || isRecording;
}

/**
 * Memory-bounded PCM16 chunk accumulator that converts Float32 capture blocks
 * straight to Int16 chunks (halving RAM vs Float32) up to 10 minutes.
 */
export class ChunkedPcm16Recorder {
  private readonly chunks: Int16Array[] = [];
  private totalFrames = 0;
  private readonly maxFrames: number;
  private finalized = false;

  constructor(
    readonly sampleRate: number = 48_000,
    maxSeconds: number = MAX_STREAMING_RECORDING_SECONDS,
  ) {
    this.maxFrames = Math.max(1, Math.floor(sampleRate * Math.min(MAX_STREAMING_RECORDING_SECONDS, maxSeconds)));
  }

  get recordedFrames(): number {
    return this.totalFrames;
  }

  get recordedSeconds(): number {
    return this.totalFrames / this.sampleRate;
  }

  appendFloat32(block: Float32Array): { acceptedFrames: number; limitReached: boolean } {
    if (this.finalized || block.length === 0) {
      return { acceptedFrames: 0, limitReached: this.totalFrames >= this.maxFrames };
    }
    const remaining = this.maxFrames - this.totalFrames;
    if (remaining <= 0) return { acceptedFrames: 0, limitReached: true };

    const count = Math.min(block.length, remaining);
    const pcm16 = new Int16Array(count);
    for (let i = 0; i < count; i += 1) {
      const s = Math.max(-1, Math.min(1, block[i] ?? 0));
      pcm16[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
    }
    this.chunks.push(pcm16);
    this.totalFrames += count;
    return { acceptedFrames: count, limitReached: this.totalFrames >= this.maxFrames };
  }

  finalize(): Int16Array {
    this.finalized = true;
    const merged = new Int16Array(this.totalFrames);
    let offset = 0;
    for (const chunk of this.chunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    this.chunks.length = 0;
    return merged;
  }

  abort(): void {
    this.finalized = true;
    this.chunks.length = 0;
    this.totalFrames = 0;
  }
}

export type QuickPunchSpan = Readonly<{
  punchInBeat: number;
  punchOutBeat: number;
}>;

/** Runtime Quick Punch state machine for on-the-fly punch-in/out during playback. */
export class QuickPunchController {
  private activePunchInBeat: number | null = null;
  private readonly completedSpans: QuickPunchSpan[] = [];

  get isPunchedIn(): boolean {
    return this.activePunchInBeat !== null;
  }

  get spans(): readonly QuickPunchSpan[] {
    return this.completedSpans;
  }

  punchIn(currentBeat: number): boolean {
    if (this.activePunchInBeat !== null || !Number.isFinite(currentBeat) || currentBeat < 0) {
      return false;
    }
    this.activePunchInBeat = currentBeat;
    return true;
  }

  punchOut(currentBeat: number): QuickPunchSpan | null {
    if (this.activePunchInBeat === null || !Number.isFinite(currentBeat)) return null;
    const start = this.activePunchInBeat;
    this.activePunchInBeat = null;
    if (currentBeat <= start) return null;
    const span: QuickPunchSpan = { punchInBeat: start, punchOutBeat: currentBeat };
    this.completedSpans.push(span);
    return span;
  }

  reset(): void {
    this.activePunchInBeat = null;
    this.completedSpans.length = 0;
  }
}
