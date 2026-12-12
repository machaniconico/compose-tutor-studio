// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MixerStrip } from '../src/features/mixer/MixerStrip';
import { readMasterSpectrumSnapshot, SILENT_SPECTRUM } from '../src/audio/graph';
import { useStore } from '../src/state/store';

const toggle = () => screen.getByRole('button', { name: '周波数メーター' });
const panel = () => screen.queryByRole('region', { name: 'スペクトラム・ラウドネスメーター' });

beforeEach(() => {
  useStore.getState().setSpectrumOpen(false);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('MixerStrip spectrum meter', () => {
  it('returns the silent snapshot without an audio graph', () => {
    expect(readMasterSpectrumSnapshot()).toBe(SILENT_SPECTRUM);
  });

  it('lazy-mounts a silent meter while stopped and can be closed', async () => {
    render(<MixerStrip />);
    expect(panel()).toBeNull();
    expect(toggle().getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(toggle());
    expect(toggle().getAttribute('aria-pressed')).toBe('true');
    expect(await screen.findByTestId('meter-lufs')).toBeTruthy();
    expect(screen.getByTestId('meter-lufs').textContent).toContain('— LUFS');
    expect(screen.getByTestId('meter-peak').textContent).toContain('— dBTP');

    fireEvent.click(toggle());
    expect(panel()).toBeNull();
  });

  it('opens the collapsed mixer together with the meter', async () => {
    render(<MixerStrip />);
    fireEvent.click(screen.getByRole('button', { name: 'ミキサーをたたむ' }));
    fireEvent.click(toggle());
    expect(screen.getByRole('button', { name: 'ミキサーをたたむ' })).toBeTruthy();
    expect(await screen.findByTestId('meter-lufs')).toBeTruthy();
  });

  it('expands on request even when the compact viewport starts collapsed', () => {
    vi.stubGlobal('matchMedia', () => ({
      matches: true,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
    render(<MixerStrip />);
    expect(screen.getByRole('button', { name: 'ミキサーを開く' })).toBeTruthy();
    act(() => useStore.getState().requestExpandMixer());
    expect(screen.getByRole('button', { name: 'ミキサーをたたむ' })).toBeTruthy();
  });
});
