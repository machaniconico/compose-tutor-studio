// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import {
  compileSidechainGainRamps,
  hasSidechainCycle,
} from '../src/audio/sidechain';
import {
  aggregateSpectrumBands,
  measureRealtimeMeter,
} from '../src/audio/metering';
import { SpectrumMeterPanel } from '../src/features/mixer/SpectrumMeterPanel';

describe('Phase 2B: Side-chain ducking & real-time Spectrum/LUFS metering', () => {
  it('rejects self-reference and indirect side-chain cycles', () => {
    const edges = new Map<string, string>([
      ['bass', 'kick'],
      ['pad', 'bass'],
    ]);
    expect(hasSidechainCycle(edges, 'kick', 'kick')).toBe(true);
    expect(hasSidechainCycle(edges, 'kick', 'pad')).toBe(true);
    expect(hasSidechainCycle(edges, 'lead', 'kick')).toBe(false);
  });

  it('compiles deterministic ducking ramps that clamp release before the next trigger', () => {
    const ramps = compileSidechainGainRamps([0, 0.25], {
      sourceTrackId: 'kick',
      amount: 0.5, // -12 dB -> ~0.2512
      attackSeconds: 0.01,
      releaseSeconds: 0.4,
    });
    expect(ramps).toHaveLength(6);
    expect(ramps[1]!.gain).toBeCloseTo(Math.pow(10, -12 / 20), 4);
    // First release must complete before the second trigger at 0.25s
    expect(ramps[2]!.timeSeconds).toBeLessThan(0.25);
    expect(ramps[5]!.gain).toBe(1);
  });

  it('aggregates FFT dB into 7 musical bands and measures peak/LUFS/clipping', () => {
    const fft = new Float32Array(1024).fill(-72);
    fft[5] = -6; // ~117 Hz (低域)
    const bands = aggregateSpectrumBands(fft, 48_000);
    expect(bands).toHaveLength(7);
    expect(bands[1]!.label).toBe('低域');
    expect(bands[1]!.level).toBeGreaterThan(0.8);

    const loud = new Float32Array(256).fill(1.0);
    const reading = measureRealtimeMeter(loud);
    expect(reading.clipping).toBe(true);
    expect(reading.peakDb).toBeCloseTo(0, 4);

    const { getByTestId, getByRole } = render(
      <SpectrumMeterPanel fftDb={fft} timeDomainSamples={loud} sampleRate={48_000} />,
    );
    expect(getByRole('region', { name: 'スペクトラム・ラウドネスメーター' })).toBeTruthy();
    expect(getByTestId('meter-peak').textContent).toContain('音割れ注意');
  });
});

it('preserves interpolated attack and release across batches and coalesces close hits', () => {
  const config = { sourceTrackId:'s', amount:1, attackSeconds:.02, releaseSeconds:.2 };
  const dip = 10 ** (-24/20);
  const all = compileSidechainGainRamps([.125,.005,0,.00505],config);
  const state = {onset:-1,gain:1};
  let split: typeof all = [];
  for (const batch of [[0],[.005],[.00505,.125]]) {
    const ramps = compileSidechainGainRamps(batch, config, state);
    if (ramps.length) split = [...split.filter(r=>r.timeSeconds<ramps[0]!.timeSeconds),...ramps];
  }
  expect(split).toEqual(all);
  expect(all.find(r=>r.timeSeconds===.005)?.gain).toBeCloseTo(1+(dip-1)*.25,8);
  expect(all.find(r=>r.timeSeconds===.125)?.gain).toBeCloseTo((1+dip)/2,8);
  expect(all.some(r=>r.timeSeconds===.00505)).toBe(false);
});
