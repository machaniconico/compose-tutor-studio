// @vitest-environment jsdom

import { MAX_EVENTS_PER_CLIP } from '@cts/project-model';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_HUMMING_TRANSCRIPTION_SECONDS,
  transcribeHummingToMelodyResult,
} from '../src/audio/hummingTranscription';
import type { MicrophonePcmCapture } from '../src/audio/microphoneCapture';
import { HummingMelodyAssistant } from '../src/features/hummingToMelody/HummingMelodyAssistant';
import { hummingDraftToMelodyNotes } from '../src/features/hummingToMelody/hummingCandidateEditing';
import { createDefaultProject } from '../src/state/defaultProject';
import { useStore } from '../src/state/store';

vi.mock('../src/features/hummingToMelody/HummingRecordingDialog', () => ({
  HummingRecordingDialog: ({ onCaptured, onClose }: { onCaptured: typeof deliverCapture; onClose: () => void }) => {
    deliverCapture = (capture) => {
      onClose();
      onCaptured(capture);
    };
    return null;
  },
}));

vi.mock(import('../src/features/hummingToMelody/hummingCandidateEditing'), async (original) => {
  const actual = await original();
  return { ...actual, hummingDraftToMelodyNotes: vi.fn(actual.hummingDraftToMelodyNotes) };
});

const SAMPLE_RATE = 8_000;
const NO_MELODY = 'はっきりした単音のメロディを見つけられませんでした。伴奏を入れず、一定の声量で録音してください。';
let deliverCapture: (capture: MicrophonePcmCapture) => void;

function capture(samples: Float32Array): MicrophonePcmCapture {
  return {
    numberOfChannels: 1,
    sampleRate: SAMPLE_RATE,
    length: samples.length,
    durationSeconds: samples.length / SAMPLE_RATE,
    stopReason: 'manual',
    contextGeneration: 0,
    firstContextFrame: 0,
    endContextFrameExclusive: samples.length,
    inputLatencySeconds: null,
    getChannelData: () => samples,
  };
}

function sineMix(...pitches: number[]): Float32Array {
  const frequencies = pitches.map((pitch) => 440 * 2 ** ((pitch - 69) / 12));
  return Float32Array.from({ length: SAMPLE_RATE }, (_, frame) =>
    frequencies.reduce((sample, hz) =>
      sample + 0.25 * Math.sin(2 * Math.PI * hz * frame / SAMPLE_RATE), 0));
}

function whiteNoise(seed = 7351): Float32Array {
  return Float32Array.from({ length: SAMPLE_RATE }, () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32 - 0.5;
  });
}

async function analyzeCapture(source: MicrophonePcmCapture): Promise<void> {
  render(createElement(HummingMelodyAssistant));
  fireEvent.click(screen.getByRole('button', { name: /^マイクで鼻歌を録音$/ }));
  await act(async () => deliverCapture(source));
}

function snapshotStore() {
  const { project, past, future, saveState } = useStore.getState();
  return { project, past, future, revision: saveState.revision, content: JSON.stringify(project) };
}

function expectUnchanged(before: ReturnType<typeof snapshotStore>): void {
  const after = snapshotStore();
  expect(after.project).toBe(before.project);
  expect(after.content).toBe(before.content);
  expect(after.past).toBe(before.past);
  expect(after.future).toBe(before.future);
  expect(after.revision).toBe(before.revision);
}

beforeEach(() => {
  const project = createDefaultProject('鼻歌の検証');
  useStore.setState({ project, past: [structuredClone(project)], future: [structuredClone(project)] });
});

afterEach(() => {
  cleanup();
  vi.mocked(hummingDraftToMelodyNotes).mockClear();
});

describe('Batch 2 humming rejection gate', () => {
  it.each([
    ['silence', () => new Float32Array(SAMPLE_RATE), NO_MELODY],
    ['white noise', whiteNoise, NO_MELODY],
    [
      'a C4/E4/G4 chord',
      () => sineMix(60, 64, 67),
      '同時に鳴っている音が見つかりました。伴奏を入れず、一人で鼻歌を録音してください。',
    ],
  ])('rejects %s before showing an adoptable preview', async (_name, samples, message) => {
    const before = snapshotStore();

    await analyzeCapture(capture(samples()));

    expect((await screen.findByRole('alert')).textContent).toBe(message);
    expect(screen.queryByRole('region', { name: '鼻歌の解析結果' })).toBeNull();
    expectUnchanged(before);
  });

  it.each([
    { pitches: [60, 64, 67, 64, 60] },
    { pitches: [60, 62, 64, 65, 67] },
  ])('accepts phase-continuous 100 ms legato notes $pitches', async ({ pitches }) => {
    let phase = 0;
    const samples = new Float32Array(pitches.length * 800);
    pitches.forEach((midi, index) => {
      const step = 2 * Math.PI * 440 * 2 ** ((midi - 69) / 12) / SAMPLE_RATE;
      for (let frame = 0; frame < 800; frame += 1) {
        samples[index * 800 + frame] = 0.25 * Math.sin(phase);
        phase += step;
      }
    });

    const result = await transcribeHummingToMelodyResult(capture(samples));

    expect(result.notes.map((note) => note.midi)).toEqual(pitches);
  });

  it('rejects a 120 ms C4/E4/G4 chord', async () => {
    const result = await transcribeHummingToMelodyResult(capture(sineMix(60, 64, 67).slice(0, 960)))
      .catch((error: unknown) => {
        expect(error).toMatchObject({ code: 'multiple-pitches' });
        return { notes: [] };
      });

    expect(result.notes).toHaveLength(0);
  });

  it('rejects a 120 ms C4/C-sharp4 dyad', async () => {
    await expect(transcribeHummingToMelodyResult(capture(sineMix(60, 61).slice(0, 960))))
      .rejects.toMatchObject({ code: 'multiple-pitches' });
  });

  it.each([
    ['C4 and G4', [60, 67]],
    ['C4 and C-sharp4', [60, 61]],
    ['C4 and E4', [60, 64]],
    ['C4, E-flat4 and G4', [60, 63, 67]],
  ] as const)('detects simultaneous %s as multiple pitches', async (_name, pitches) => {
    await expect(transcribeHummingToMelodyResult(capture(sineMix(...pitches)))).rejects.toMatchObject({
      code: 'multiple-pitches',
    });
  });

  it.each([
    ['a weak 110 Hz fundamental', [0.01, 0.3, 0.3]],
    ['a missing 110 Hz fundamental and only the fourth through sixth harmonics', [0, 0, 0, 0.3, 0.3, 0.3]],
  ] as const)('accepts a harmonic series with %s', async (_name, amplitudes) => {
    const samples = Float32Array.from({ length: SAMPLE_RATE }, (_, frame) =>
      amplitudes.reduce<number>((sample, amplitude, index) =>
        sample + amplitude * Math.sin(2 * Math.PI * 110 * (index + 1) * frame / SAMPLE_RATE), 0));

    const result = await transcribeHummingToMelodyResult(capture(samples));

    expect(result.notes.map((note) => note.midi)).toEqual([45]);
  });

  it.each([110, 220, 330, 440, 523.25, 660])('keeps vibrato at %s Hz as one note', async (hz) => {
    const midi = Math.round(69 + 12 * Math.log2(hz / 440));
    for (const depth of [0.2, 0.3, 0.4, 0.5, 0.6, 0.7]) {
      for (const rate of [5, 6, 7]) {
        let phase = 0;
        const samples = Float32Array.from({ length: SAMPLE_RATE }, (_, frame) => {
          const offset = depth * Math.sin(2 * Math.PI * rate * frame / SAMPLE_RATE);
          phase += 2 * Math.PI * hz * 2 ** (offset / 12) / SAMPLE_RATE;
          return 0.25 * Math.sin(phase);
        });
        const result = await transcribeHummingToMelodyResult(capture(samples), { yieldControl: async () => {} });
        expect(result.notes.map((note) => note.midi), `depth ${depth}, rate ${rate}`).toEqual([midi]);
        expect(result.notes[0]?.durationSeconds).toBeGreaterThan(0.95);
      }
    }
  });

  const seeds = [7351, ...Array.from({ length: 20 }, (_, index) => index + 1)];
  it.each(seeds)('finds no pitch in four-stage low-pass filtered white noise with seed %i', async (seed) => {
    let samples = whiteNoise(seed);
    for (let stage = 0; stage < 4; stage += 1) {
      let filtered = 0;
      samples = samples.map((sample) => {
        filtered += (sample - filtered) / 10;
        return filtered;
      });
    }

    const result = await transcribeHummingToMelodyResult(capture(samples));

    expect(result.notes).toHaveLength(0);
    expect(result.pitchFrames.every((frame) => frame.midi === null)).toBe(true);
  });

  it('refuses an oversized note list at adoption without changing the clip or history', async () => {
    const before = snapshotStore();
    await analyzeCapture(capture(sineMix(69)));
    const adopt = await screen.findByRole('button', { name: /^メロディクリップへ反映$/ });
    expect((adopt as HTMLButtonElement).disabled).toBe(false);

    // Inject a corrupt projection at adoption. The draft editor itself caps previews at 512 notes.
    const notes = Array.from({ length: MAX_EVENTS_PER_CLIP + 1 }, (_, index) => ({
      startSeconds: index / 100,
      durationSeconds: 0.01,
      midi: 69,
      confidence: 1,
    }));
    vi.mocked(hummingDraftToMelodyNotes).mockReturnValueOnce(notes);
    fireEvent.click(adopt);

    expect(screen.getByRole('alert').textContent).toBe(
      '音符の数が多すぎて反映できません。短い鼻歌に分けてから、もう一度お試しください。',
    );
    expectUnchanged(before);
  });

  it('rejects one sample beyond the transcription limit before reading PCM and explains the UI limit', async () => {
    const source = capture(new Float32Array(MAX_HUMMING_TRANSCRIPTION_SECONDS * SAMPLE_RATE + 1));
    const getChannelData = vi.fn(source.getChannelData);
    const before = snapshotStore();

    await expect(transcribeHummingToMelodyResult({ ...source, getChannelData })).rejects.toMatchObject({
      code: 'duration-limit-exceeded',
    });
    await analyzeCapture({ ...source, getChannelData });

    expect(screen.getByRole('alert').textContent).toBe(
      '鼻歌は60秒以内にしてください。短く区切ると音程を判定しやすくなります。',
    );
    expect(screen.queryByRole('region', { name: '鼻歌の解析結果' })).toBeNull();
    expect(getChannelData).not.toHaveBeenCalled();
    expectUnchanged(before);
  });
});
