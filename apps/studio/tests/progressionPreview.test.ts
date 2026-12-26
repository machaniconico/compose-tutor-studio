import { describe, expect, it, vi } from 'vitest';
import { createEmptyProject } from '@cts/project-model';
import {
  MAX_AUDITION_CHORDS,
  MAX_STEP_MS,
  MIN_STEP_MS,
  ProgressionPreviewController,
  buildPreviewChords,
  progressionStepMs,
} from '../src/audio/progressionPreview';
import { CHORD_PREVIEW_SECONDS, LivePreview, type PreviewTarget } from '../src/audio/livePreview';
import {
  buildStarterProject,
  getStarterTemplate,
} from '../src/features/onboarding/starterTemplates';
import { realizeChordPitches } from '@cts/project-model';

function fakeAudio() {
  const param = () => ({
    value: 0,
    setValueAtTime: vi.fn(),
    linearRampToValueAtTime: vi.fn(),
    cancelScheduledValues: vi.fn(),
  });
  const node = () => ({ connect: vi.fn(), disconnect: vi.fn() });
  const oscillators: Array<{ stop: ReturnType<typeof vi.fn> }> = [];
  const context = {
    currentTime: 0,
    createOscillator: () => {
      const osc = {
        ...node(),
        type: 'sine',
        frequency: param(),
        detune: param(),
        start: vi.fn(),
        stop: vi.fn(),
        onended: null,
      };
      oscillators.push(osc);
      return osc;
    },
    createGain: () => ({ ...node(), gain: param() }),
    createBiquadFilter: () => ({ ...node(), type: 'lowpass', frequency: param(), Q: param() }),
  };
  const target = { context, master: node() } as unknown as PreviewTarget;
  return { context, oscillators, target };
}

describe('progressionPreview helpers', () => {
  it('computes clamped chord audition step duration from bpm', () => {
    expect(progressionStepMs(120)).toBe(1000);
    expect(progressionStepMs(300)).toBe(MIN_STEP_MS);
    expect(progressionStepMs(40)).toBe(MAX_STEP_MS);
    expect(progressionStepMs(Number.NaN)).toBe(1000);
  });

  it('builds ephemeral preview chords with pitch classes capped at MAX_AUDITION_CHORDS', () => {
    const many = Array.from({ length: 12 }, (_, i) => (i % 2 === 0 ? 'C' : 'G'));
    const chords = buildPreviewChords(['', '  ', ...many], 'C');
    expect(chords).toHaveLength(MAX_AUDITION_CHORDS);
    expect(chords[0]?.symbol).toBe('C');
    expect(chords[0]?.notes).toEqual([0, 4, 7]);
    expect(chords[0]?.startBeat).toBe(0);
    expect(chords[1]?.symbol).toBe('G');
    expect(chords[1]?.startBeat).toBe(4);
  });
});

describe('ProgressionPreviewController', () => {
  it('plays each chord sequentially and clears active state after the last step', () => {
    vi.useFakeTimers();
    try {
      const project = { ...createEmptyProject(), bpm: 120 };
      const played: string[] = [];
      const stopAudio = vi.fn();
      const states: Array<string | null> = [];
      const controller = new ProgressionPreviewController({
        playChord: (_p, chord) => {
          played.push(chord.symbol);
          return true;
        },
        stopAudio,
        setTimer: (fn, ms) => setTimeout(fn, ms),
        clearTimer: (h) => clearTimeout(h),
      });
      controller.subscribe((id) => states.push(id));

      expect(controller.start('I-V-vi-IV', project, ['C', 'G', 'Am', 'F'])).toBe(true);
      expect(played).toEqual(['C']);
      expect(controller.isPlaying('I-V-vi-IV')).toBe(true);

      vi.advanceTimersByTime(1000);
      expect(played).toEqual(['C', 'G']);

      vi.advanceTimersByTime(1000);
      expect(played).toEqual(['C', 'G', 'Am']);

      vi.advanceTimersByTime(1000);
      expect(played).toEqual(['C', 'G', 'Am', 'F']);
      expect(controller.isPlaying('I-V-vi-IV')).toBe(true);

      // 最後のコードの残響が消えるまで(2.1 秒)は止められる状態のまま。
      vi.advanceTimersByTime(2099);
      expect(controller.isPlaying('I-V-vi-IV')).toBe(true);
      vi.advanceTimersByTime(1);
      expect(controller.isPlaying()).toBe(false);
      expect(controller.getActiveId()).toBeNull();
      expect(states).toEqual(['I-V-vi-IV', null]);
      // 満了時に、初期化待ちの発音を止めるため 1 回だけ cancel する。
      expect(stopAudio).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops cleanly mid-progression and cancels pending timers', () => {
    vi.useFakeTimers();
    try {
      const project = { ...createEmptyProject(), bpm: 120 };
      const played: string[] = [];
      const stopAudio = vi.fn();
      const controller = new ProgressionPreviewController({
        playChord: (_p, chord) => {
          played.push(chord.symbol);
          return true;
        },
        stopAudio,
        setTimer: (fn, ms) => setTimeout(fn, ms),
        clearTimer: (h) => clearTimeout(h),
      });

      controller.start('canon', project, ['C', 'G', 'Am', 'Em']);
      expect(played).toEqual(['C']);
      controller.stop();
      expect(controller.isPlaying()).toBe(false);
      expect(stopAudio).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(5000);
      expect(played).toEqual(['C']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels previous template when a new template audition starts', () => {
    vi.useFakeTimers();
    try {
      const project = { ...createEmptyProject(), bpm: 120 };
      const played: string[] = [];
      const stopAudio = vi.fn();
      const controller = new ProgressionPreviewController({
        playChord: (_p, chord) => {
          played.push(chord.symbol);
          return true;
        },
        stopAudio,
        setTimer: (fn, ms) => setTimeout(fn, ms),
        clearTimer: (h) => clearTimeout(h),
      });

      controller.start('first', project, ['C', 'G']);
      controller.start('second', project, ['Dm', 'G7']);
      expect(stopAudio).toHaveBeenCalledTimes(1);
      expect(controller.getActiveId()).toBe('second');

      vi.advanceTimersByTime(1000);
      expect(played).toEqual(['C', 'Dm', 'G7']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('still stops the sounding tail of Game Jingle 3646ms after start', async () => {
    vi.useFakeTimers();
    try {
      const spec = getStarterTemplate('game-jingle');
      const { context, oscillators, target } = fakeAudio();
      const live = new LivePreview(async () => target);
      const stopAudio = vi.fn(() => live.cancel());
      const controller = new ProgressionPreviewController({
        playChord: (_p, chord) => {
          void live.play(undefined, realizeChordPitches(chord), CHORD_PREVIEW_SECONDS, true);
          return true;
        },
        stopAudio,
        setTimer: (fn, ms) => setTimeout(fn, ms),
        clearTimer: (h) => clearTimeout(h),
      });
      const advance = async (ms: number) => {
        for (let i = 0; i < ms; i += 1) {
          context.currentTime += 0.001;
          await vi.advanceTimersByTimeAsync(1);
        }
      };

      controller.start('starter:game-jingle', buildStarterProject(spec), spec.symbols);
      const step = progressionStepMs(spec.bpm);
      await advance(step * (spec.symbols.length - 1) - 1);
      const beforeLast = oscillators.length;
      await advance(3646 - (step * (spec.symbols.length - 1) - 1));
      const lastChord = oscillators.slice(beforeLast);
      expect(lastChord.length).toBeGreaterThan(0);
      for (const osc of lastChord) expect(osc.stop).toHaveBeenCalledTimes(1);

      controller.stop();

      expect(stopAudio).toHaveBeenCalledTimes(1);
      // 予約済みの停止が、今すぐの短いリリースに置き換わる。
      for (const osc of lastChord) {
        expect(osc.stop).toHaveBeenCalledTimes(2);
        expect(osc.stop.mock.lastCall?.[0]).toBeLessThan(context.currentTime + 0.2);
      }
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('audio init still pending when the audition ends', () => {
    function pendingAudio() {
      const audio = fakeAudio();
      let release: (() => void) | null = null;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const live = new LivePreview(async () => {
        await gate;
        return audio.target;
      });
      const stopAudio = vi.fn(() => live.cancel());
      const spec = getStarterTemplate('game-jingle');
      const controller = new ProgressionPreviewController({
        playChord: (_p, chord) => {
          void live.play(undefined, realizeChordPitches(chord), CHORD_PREVIEW_SECONDS, true);
          return true;
        },
        stopAudio,
        setTimer: (fn, ms) => setTimeout(fn, ms),
        clearTimer: (h) => clearTimeout(h),
      });
      controller.start('starter:game-jingle', buildStarterProject(spec), spec.symbols);
      return { audio, controller, stopAudio, resolveAudio: () => release?.() };
    }

    it('stop() after the end timer fired still cancels the pending start', async () => {
      vi.useFakeTimers();
      try {
        const { audio, controller, stopAudio, resolveAudio } = pendingAudio();
        await vi.advanceTimersByTimeAsync(4900);
        expect(controller.isPlaying()).toBe(false);
        controller.stop();
        expect(stopAudio).toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(100);
        resolveAudio();
        await vi.advanceTimersByTimeAsync(0);
        expect(audio.oscillators.length).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('natural expiry without stop() still suppresses a late audio init', async () => {
      vi.useFakeTimers();
      try {
        const { audio, controller, resolveAudio } = pendingAudio();
        await vi.advanceTimersByTimeAsync(4900);
        expect(controller.isPlaying()).toBe(false);
        resolveAudio();
        await vi.advanceTimersByTimeAsync(100);
        expect(audio.oscillators.length).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('silences the previous chord when the next one is refused', () => {
    vi.useFakeTimers();
    try {
      const stopAudio = vi.fn();
      let allowed = true;
      const controller = new ProgressionPreviewController({
        playChord: () => allowed,
        stopAudio,
        setTimer: (fn, ms) => setTimeout(fn, ms),
        clearTimer: (h) => clearTimeout(h),
      });
      controller.start('t', { ...createEmptyProject(), bpm: 120 }, ['C', 'G']);
      allowed = false;
      vi.advanceTimersByTime(1000);
      expect(stopAudio).toHaveBeenCalledTimes(1);
      expect(controller.isPlaying()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not start when audio preview is refused or symbols are empty', () => {
    const project = createEmptyProject();
    const stopAudio = vi.fn();
    const refused = new ProgressionPreviewController({
      playChord: () => false,
      stopAudio,
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (h) => clearTimeout(h),
    });
    expect(refused.start('t1', project, ['C', 'G'])).toBe(false);
    expect(refused.isPlaying()).toBe(false);
    expect(refused.start('t2', project, [])).toBe(false);
  });
});

it('refuses sampler progression preview while recording', async () => {
  const { useStore } = await import('../src/state/store');
  const { createDefaultProject } = await import('../src/state/defaultProject');
  const { createTrackSampler, findChordTrack } = await import('@cts/project-model');
  const project = createDefaultProject();
  const asset = { id: 'a', availability: 'ready' as const, originalName: 'a.wav', mediaType: 'audio/wav' as const,
    sampleRate: 48000, frameCount: 48000, channelCount: 1, byteLength: 96044, checksumSha256: 'a'.repeat(64) };
  project.audioAssets = [asset];
  findChordTrack(project)!.sampler = createTrackSampler(asset);
  const controller = new ProgressionPreviewController();
  const { audioRecordingOperationId } = useStore.getState();
  try {
    useStore.setState({ audioRecordingOperationId: 1 });
    expect(controller.start('test', project, ['C', 'G'])).toBe(false);
    expect(controller.getActiveId()).toBeNull();
  } finally {
    controller.stop();
    useStore.setState({ audioRecordingOperationId });
  }
});
