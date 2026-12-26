import { findChordTrack, realizeChordPitches, type ChordEvent, type Project } from '@cts/project-model';
import { parseChord } from '@cts/theory-engine';
import * as livePreview from './livePreview';

export const MIN_STEP_MS = 450;
export const MAX_STEP_MS = 1200;
export const MAX_AUDITION_CHORDS = 8;
/** 発音は AudioContext の起動を待ってから始まるので、その分の余裕。 */
const PREVIEW_START_MARGIN_MS = 100;

export function progressionStepMs(bpm: number): number {
  const safeBpm = Number.isFinite(bpm) && bpm > 0 ? bpm : 120;
  // Two beats per chord: fast enough to audition a 4-bar template in ~3–4s.
  const raw = Math.round((60_000 / safeBpm) * 2);
  return Math.min(MAX_STEP_MS, Math.max(MIN_STEP_MS, raw));
}

export function buildPreviewChords(
  symbols: readonly string[],
  key = 'C',
): ChordEvent[] {
  return symbols
    .map((symbol) => symbol.trim())
    .filter((symbol) => symbol.length > 0)
    .slice(0, MAX_AUDITION_CHORDS)
    .map((symbol, index) => {
      let root = symbol;
      let quality = 'major';
      let notes: number[] = [];
      try {
        const parsed = parseChord(symbol, key);
        root = parsed.root;
        quality = parsed.quality;
        notes = [...parsed.pitchClasses];
      } catch {
        // Keep fallbacks for unparseable symbols.
      }
      return {
        id: `preview-chord-${index}`,
        symbol,
        root,
        quality,
        notes,
        startBeat: index * 4,
        durationBeats: 4,
      };
    });
}

export type ProgressionPreviewDeps = {
  playChord: (project: Project, chord: ChordEvent) => boolean | Promise<void>;
  stopAudio: () => void;
  setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer: (handle: ReturnType<typeof setTimeout>) => void;
};

const defaultDeps: ProgressionPreviewDeps = {
  playChord: (project, chord) => {
    const sampler = findChordTrack(project)?.sampler;
    if (!sampler) return livePreview.previewChord(project, chord);
    if (!livePreview.canPreview()) return false;
    const pitches = realizeChordPitches(chord);
    return pitches.length > 0 && livePreview.previewSampler(project, sampler, pitches, livePreview.CHORD_PREVIEW_SECONDS, true);
  },
  stopAudio: () => {
    if (typeof livePreview.stopPreview === 'function') {
      livePreview.stopPreview();
    }
  },
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (handle) => clearTimeout(handle),
};

export type ProgressionPreviewListener = (activeId: string | null) => void;

export class ProgressionPreviewController {
  private generation = 0;
  private activeId: string | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** 発音を要求したあと、まだ stopAudio() を呼んでいない(初期化待ちの発音が残りうる)。 */
  private audioPending = false;
  private readonly listeners = new Set<ProgressionPreviewListener>();

  constructor(private readonly deps: ProgressionPreviewDeps = defaultDeps) {}

  getActiveId(): string | null {
    return this.activeId;
  }

  isPlaying(id?: string): boolean {
    if (id === undefined) return this.activeId !== null;
    return this.activeId === id;
  }

  subscribe(listener: ProgressionPreviewListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener(this.activeId);
    }
  }

  private clearPendingTimer(): void {
    if (this.timer !== null) {
      this.deps.clearTimer(this.timer);
      this.timer = null;
    }
  }

  private cancelAudio(): void {
    this.audioPending = false;
    this.deps.stopAudio();
  }

  start(id: string, project: Project, symbols: readonly string[]): boolean {
    this.stop();
    const chords = buildPreviewChords(symbols, project.key);
    const first = chords[0];
    if (!first) return false;

    const play = (chord: ChordEvent) => this.deps.playChord(project, chord);
    const played = play(first);
    if (!played) return false;

    this.audioPending = true;
    this.activeId = id;
    this.emit();

    const generation = ++this.generation;
    const afterStart = (result: boolean | Promise<void>, index: number) => {
      if (typeof result === 'boolean') scheduleNext(index);
      else void result.then(() => {
        if (this.activeId === id && generation === this.generation) scheduleNext(index);
      }, () => { if (generation === this.generation) this.stop(); });
    };
    const stepMs = progressionStepMs(project.bpm);
    const scheduleNext = (nextIndex: number) => {
      const chord = chords[nextIndex];
      // 最後のコードは残響が消えるまで待つ。それまでは stop() で止められる状態を保つ。
      const delayMs = chord
        ? stepMs
        : livePreview.MAX_PREVIEW_SECONDS * 1000 + PREVIEW_START_MARGIN_MS;
      this.timer = this.deps.setTimer(() => {
        this.timer = null;
        if (this.activeId !== id) return;
        if (!chord) {
          // 音声初期化が未解決のまま満了しても、resolve 後に鳴らないようにする。
          this.activeId = null;
          this.cancelAudio();
          this.emit();
          return;
        }
        const ok = play(chord);
        if (!ok) {
          // 直前のコードがまだ鳴っているので、音も止める。
          this.stop();
          return;
        }
        afterStart(ok, nextIndex + 1);
      }, delayMs);
    };

    afterStart(played, 1);
    return true;
  }

  stop(): void {
    const wasActive = this.activeId !== null || this.timer !== null;
    this.clearPendingTimer();
    this.activeId = null;
    if (wasActive || this.audioPending) {
      this.cancelAudio();
    }
    if (wasActive) this.emit();
  }
}

const sharedController = new ProgressionPreviewController();

export function previewChordProgression(
  templateId: string,
  project: Project,
  symbols: readonly string[],
): boolean {
  return sharedController.start(templateId, project, symbols);
}

export function stopProgressionPreview(): void {
  sharedController.stop();
}

export function isProgressionPreviewing(templateId?: string): boolean {
  return sharedController.isPlaying(templateId);
}

export function getActiveProgressionPreviewId(): string | null {
  return sharedController.getActiveId();
}

export function subscribeProgressionPreview(
  listener: ProgressionPreviewListener,
): () => void {
  return sharedController.subscribe(listener);
}
