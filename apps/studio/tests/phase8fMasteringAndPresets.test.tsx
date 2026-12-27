// @vitest-environment jsdom
import { createTrackSampler, type ReadyAudioAsset, type TrackType } from '@cts/project-model';
import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHANNEL_PRESETS } from '../src/audio/channelPresets';
import { AudioEngine } from '../src/audio/engine';
import * as graph from '../src/audio/graph';
import * as livePreview from '../src/audio/livePreview';
import {
  createMasteringMeterState,
  evaluateMasteringTarget,
  MASTERING_TARGETS,
  updateMasteringMeter,
} from '../src/audio/metering';
import { MixerStrip } from '../src/features/mixer/MixerStrip';
import { SpectrumMeterPanel } from '../src/features/mixer/SpectrumMeterPanel';
import { filterPresetCatalog, PRESET_CATALOG } from '../src/features/presets/presetCatalog';
import { TrackInspector } from '../src/features/tracklist/TrackInspector';
import { STUDIO_SYNTH_PRESETS } from '../src/features/tracklist/trackPresentation';
import { createDefaultProject } from '../src/state/defaultProject';
import { installLocalStorage } from './localStorageStub';
import { installSerialLocks } from './startEmptyProject';
import { useStore } from '../src/state/store';

const initial = useStore.getState();
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useStore.setState({ audioRecordingOperationId: null, midiRecordingActive: false });
});

const sine = Array.from({ length: 256 }, (_, i) => 0.5 * Math.sin(2 * Math.PI * i / 32));
const lufs = (power: number) => 10 * Math.log10(power) - 0.691;

describe('mastering measurements', () => {
  it('measures steady sine loudness, sample peak and crest factor and can reset', () => {
    const empty = createMasteringMeterState();
    const measured = updateMasteringMeter(empty, sine, 500);
    expect(measured.shortTermLufs).toBeCloseTo(lufs(0.125));
    expect(measured.integratedLufs).toBeCloseTo(lufs(0.125));
    expect(measured.peakHoldDb).toBeCloseTo(-6.0206);
    expect(measured.crestFactorDb).toBeCloseTo(3.0103);

    const quiet = updateMasteringMeter(measured, [0.125], 500);
    expect(quiet.peakHoldDb).toBe(measured.peakHoldDb);
    expect(quiet.crestFactorDb).toBeCloseTo(0);
    expect(empty.peakHoldDb).toBeNull();
    const reset = createMasteringMeterState();
    expect(reset).toEqual(empty);
    expect(updateMasteringMeter(reset, [0.125], 500).peakHoldDb).toBeCloseTo(-18.0618);
  });

  it('weights the last three seconds including partial frames and gates silence from Integrated', () => {
    let meter = updateMasteringMeter(createMasteringMeterState(), [0.5], 2_000);
    meter = updateMasteringMeter(meter, [0.25], 500);
    meter = updateMasteringMeter(meter, [0], 1_000);
    expect(meter.shortTermLufs).toBeCloseTo(lufs((1_500 * 0.25 + 500 * 0.0625) / 3_000));
    expect(meter.integratedLufs).toBeCloseTo(lufs((2_000 * 0.25 + 500 * 0.0625) / 2_500));
    expect(meter.crestFactorDb).toBeNull();
    const silent = updateMasteringMeter(meter, [0], 3_000);
    expect(silent.shortTermLufs).toBeNull();
    expect(silent.integratedLufs).toBe(meter.integratedLufs);
    const barelyAudible = updateMasteringMeter(createMasteringMeterState(), [0.0001], 500);
    expect(barelyAudible.shortTermLufs).toBeCloseTo(-80.691);
    expect(barelyAudible.integratedLufs).toBeNull();
  });

  it('bounds short-term history and safely ignores invalid samples and durations', () => {
    const empty = createMasteringMeterState();
    for (const duration of [0, -1, NaN, Infinity]) {
      expect(updateMasteringMeter(empty, sine, duration)).toBe(empty);
    }
    expect(updateMasteringMeter(empty, [], 60)).toBe(empty);
    expect(updateMasteringMeter(empty, [NaN, Infinity, -Infinity], 60)).toBe(empty);
    let meter = updateMasteringMeter(empty, [NaN, 0.5, Infinity, -Infinity], 10);
    expect(meter.integratedLufs).toBeCloseTo(lufs(0.25));
    for (let i = 0; i < 500; i += 1) meter = updateMasteringMeter(meter, [0.5], 10);
    expect(meter.window.length).toBeLessThanOrEqual(64);
    expect(meter.window.reduce((ms, frame) => ms + frame.durationMs, 0)).toBe(3_000);
    expect(meter.shortTermLufs).toBeCloseTo(lufs(0.25));

    // Fast frames must not smear a past signal over most of the window when compacted.
    for (let i = 0; i < 310; i += 1) meter = updateMasteringMeter(meter, [0], 10);
    expect(meter.shortTermLufs).toBeNull();
    expect(meter.integratedLufs).toBeCloseTo(lufs(0.25));
  });

  it('expires a 10 ms signal after exactly three seconds of 10 ms silence', () => {
    let meter = updateMasteringMeter(createMasteringMeterState(), [0.5], 10);
    for (let i = 0; i < 299; i += 1) meter = updateMasteringMeter(meter, [0], 10);
    expect(meter.shortTermLufs).toBeCloseTo(lufs(10 * 0.25 / 3_000));
    meter = updateMasteringMeter(meter, [0], 10);
    expect(meter.shortTermLufs).toBeNull();
  });

  it('expires compressed 8 ms signals after exactly three seconds of silence', () => {
    let meter = createMasteringMeterState();
    for (let i = 0; i < 320; i += 1) {
      meter = updateMasteringMeter(meter, [i % 2 ? 0.5 : 0.2], 8);
    }
    for (let i = 0; i < 375; i += 1) meter = updateMasteringMeter(meter, [0], 8);
    expect(meter.shortTermLufs).toBeNull();
    expect(Number.isFinite(meter.integratedLufs)).toBe(true);
  });

  it('keeps changing 10 ms frames distinct and caps denser history', () => {
    let meter = createMasteringMeterState();
    for (let i = 0; i < 300; i += 1) {
      meter = updateMasteringMeter(meter, [i % 2 ? 0.5 : 0], 10);
    }
    expect(meter.window).toHaveLength(300);
    for (let i = 0; i < 3_000; i += 1) {
      meter = updateMasteringMeter(meter, [i % 2 ? 0.5 : 0], 1);
    }
    expect(meter.window.length).toBeLessThanOrEqual(320);
    expect(meter.window.reduce((ms, frame) => ms + frame.durationMs, 0)).toBe(3_000);
    expect(meter.shortTermLufs).toBeCloseTo(lufs(0.125));
  });

  it('compares all targets and prioritizes the peak warning', () => {
    expect(MASTERING_TARGETS).toEqual({
      streaming: { label: '配信向け', lufs: -14, peakDbTp: -1 },
      club: { label: 'クラブ・ダンス', lufs: -9, peakDbTp: -1 },
      broadcast: { label: '放送・映像', lufs: -23, peakDbTp: -1 },
    });
    const reading = { integratedLufs: -12.5, peakHoldDb: -1 };
    expect(evaluateMasteringTarget(reading, 'streaming')).toMatchObject({
      deltaLufs: 1.5, peakExceeded: false, advice: expect.stringContaining('適正'),
    });
    expect(evaluateMasteringTarget(reading, 'club')).toMatchObject({
      deltaLufs: -3.5, advice: expect.stringContaining('小さめ'),
    });
    expect(evaluateMasteringTarget(reading, 'broadcast')).toMatchObject({
      deltaLufs: 10.5, advice: expect.stringContaining('大きめ'),
    });
    expect(evaluateMasteringTarget({ ...reading, peakHoldDb: -0.5 }, 'club')).toMatchObject({
      peakExceeded: true, advice: expect.stringContaining('音割れ'),
    });
    expect(evaluateMasteringTarget(createMasteringMeterState(), 'streaming')).toMatchObject({
      deltaLufs: null, peakExceeded: false, advice: expect.stringContaining('曲を再生'),
    });
  });
});

describe('mastering meter UI', () => {
  it('preserves the existing meter and shows measurements, target advice and reset', () => {
    const fftDb = new Float32Array(1024).fill(-72);
    const panel = (samples: ArrayLike<number>) => (
      <StrictMode>
        <SpectrumMeterPanel fftDb={fftDb} timeDomainSamples={samples} deltaMs={500} />
      </StrictMode>
    );
    const view = render(panel(sine));
    expect(screen.getByTestId('meter-lufs').textContent).toContain('LUFS');
    expect(screen.getByTestId('meter-peak').textContent).toContain('dBTP');
    expect(within(screen.getByRole('list', { name: '周波数帯域バランス' })).getAllByRole('listitem')).toHaveLength(7);
    expect(screen.getByTestId('meter-short-term').textContent).toBe('-9.7 LUFS');
    expect(screen.getByTestId('meter-integrated').textContent).toBe('-9.7 LUFS');
    expect(screen.getByTestId('meter-peak-hold').textContent).toBe('-6.0 dBFS');
    expect(screen.getByTestId('meter-crest-factor').textContent).toBe('3.0 dB');
    expect(screen.getByText('画面表示中の抜き取り計測による概算です。ピークの比較にはサンプル値を使います。')).toBeTruthy();

    const target = screen.getByRole('combobox', { name: '目標ラウドネス基準' });
    fireEvent.change(target, { target: { value: 'club' } });
    expect(screen.getByText(/適正な音量/)).toBeTruthy();
    fireEvent.change(target, { target: { value: 'broadcast' } });
    expect(screen.getByText(/目標より音が大きめ/)).toBeTruthy();

    view.rerender(panel([0.125]));
    expect(screen.getByTestId('meter-integrated').textContent).toBe('-12.2 LUFS');
    fireEvent.click(screen.getByRole('button', { name: '計測をリセット' }));
    for (const id of ['short-term', 'integrated', 'peak-hold', 'crest-factor']) {
      expect(screen.getByTestId(`meter-${id}`).textContent).toBe('未計測');
    }
    expect((target as HTMLSelectElement).value).toBe('broadcast');
    view.rerender(panel(new Float32Array(sine)));
    expect(screen.getByTestId('meter-integrated').textContent).toBe('-9.7 LUFS');
  });

  it('keeps measurements across meter toggles and resets on project activation', async () => {
    let nextFrame: FrameRequestCallback | undefined;
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      nextFrame = callback;
      return 1;
    });
    vi.stubGlobal('cancelAnimationFrame', () => { nextFrame = undefined; });
    vi.spyOn(graph, 'readMasterSpectrumSnapshot').mockReturnValue({
      ...graph.SILENT_SPECTRUM,
      timeDomainSamples: new Float32Array(sine),
    });
    useStore.setState({ transport: { ...initial.transport, phase: 'playing' } });
    render(<MixerStrip />);
    const toggle = screen.getByRole('button', { name: '周波数メーター' });
    fireEvent.click(toggle);
    await screen.findByTestId('meter-integrated');
    expect(nextFrame).toBeTypeOf('function');
    act(() => nextFrame?.(60));
    expect(screen.getByTestId('meter-integrated').textContent).toBe('-9.7 LUFS');
    fireEvent.click(toggle);
    expect(screen.queryByRole('region', { name: 'マスタリングメーター' })).toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByTestId('meter-integrated').textContent).toBe('-9.7 LUFS');
    act(() => useStore.setState({
      saveState: { ...initial.saveState, activationId: 'new-activation' },
      transport: initial.transport,
    }));
    expect((await screen.findByTestId('meter-integrated')).textContent).toBe('未計測');
    cleanup();
    useStore.setState({ saveState: initial.saveState, editor: initial.editor });
  });
});

describe('local preset catalog', () => {
  it('includes each canonical synth and FX preset and filters labels, descriptions, IDs and categories', () => {
    const synths = filterPresetCatalog(PRESET_CATALOG, { kind: 'synth' });
    const fx = filterPresetCatalog(PRESET_CATALOG, { kind: 'fx' });
    expect(synths.map(({ id }) => id)).toEqual(STUDIO_SYNTH_PRESETS.map(({ name }) => name));
    expect(synths).toHaveLength(14);
    expect(fx.map(({ id }) => id)).toEqual(CHANNEL_PRESETS.map(({ id }) => id));
    expect(fx).toHaveLength(7);
    const search = (query: string) => filterPresetCatalog(PRESET_CATALOG, { query }).map(({ id }) => id);
    expect(search('  あたたかいベース  ')).toEqual(['warmBass']);
    expect(search('トランペット')).toEqual(['p22:brassLike']);
    expect(search('  P22:PIANOLIKE  ')).toEqual(['p22:pianoLike']);
    expect(search('  TIGHT-BASS  ')).toEqual(['tight-bass']);
    expect(search('  ')).toHaveLength(21);
    expect(filterPresetCatalog(PRESET_CATALOG, { query: 'bass', category: 'bass' }).map(({ id }) => id))
      .toEqual(['warmBass', 'p22:deepSubBass']);
    expect(filterPresetCatalog(PRESET_CATALOG, { category: 'keys', kind: 'fx' })).toEqual([]);
  });

  it.each(['ﾋﾟｱﾉ', 'ピアノ'.normalize('NFD')])('finds the piano preset with the query %s', (query) => {
    expect(filterPresetCatalog(PRESET_CATALOG, { query }).map(({ id }) => id))
      .toEqual(['p22:pianoLike']);
  });
});

function openBrowser(type: TrackType = 'instrument') {
  const { project, editor } = useStore.getState();
  const track = project.tracks.find((item) => item.type === type)!;
  useStore.setState({ editor: { ...editor, selectedTrackId: track.id } });
  render(<TrackInspector />);
  const trigger = screen.getByRole('button', { name: 'プリセットブラウザ' });
  expect(trigger.getAttribute('aria-expanded')).toBe('false');
  expect(screen.queryByRole('searchbox', { name: 'プリセットを検索' })).toBeNull();
  fireEvent.click(trigger);
  const browser = within(screen.getByRole('region', { name: 'プリセットブラウザ' }));
  const search = browser.getByRole('searchbox', { name: 'プリセットを検索' });
  const currentTrack = () => useStore.getState().project.tracks.find(({ id }) => id === track.id)!;
  return { browser, search, trigger, currentTrack };
}

describe('preset browser in the track inspector', () => {
  beforeAll(() => {
    installSerialLocks();
    installLocalStorage();
  });

  beforeEach(async () => {
    expect(await useStore.getState().replaceProject(createDefaultProject())).toBe(true);
  });

  it('searches and filters, applies a synth preset in one Undo, and restores focus on Escape', async () => {
    const { browser, search, trigger, currentTrack } = openBrowser();
    expect(document.activeElement).toBe(search);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const original = currentTrack().instrument;
    const history = useStore.getState().past.length;
    const select = screen.getByRole<HTMLSelectElement>('combobox', { name: `${currentTrack().name} 音色` });

    fireEvent.change(search, { target: { value: '  P22:PIANOLIKE  ' } });
    expect(browser.getAllByRole('listitem')).toHaveLength(1);
    fireEvent.click(browser.getByRole('button', { name: 'ベース' }));
    expect(browser.getByRole('status').textContent).toContain('一致するプリセットがありません');
    fireEvent.click(browser.getByRole('button', { name: '鍵盤' }));
    const apply = browser.getByRole('button', { name: 'ピアノ風を適用' });
    apply.focus();
    const user = userEvent.setup();
    await user.keyboard('{Enter}');
    expect(browser.getByRole('status').textContent).toContain('適用しました');
    expect(currentTrack().instrument?.preset).toBe('p22:pianoLike');
    expect(select.value).toBe('p22:pianoLike');
    expect(useStore.getState().past).toHaveLength(history + 1);
    act(() => useStore.getState().undo());
    expect(currentTrack().instrument).toEqual(original);
    expect(useStore.getState().past).toHaveLength(history);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('searchbox', { name: 'プリセットを検索' })).toBeNull();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);
  });

  it('applies an FX preset to a non-instrument track and keeps one Undo and the same effects on reapply', () => {
    const { browser, search, currentTrack } = openBrowser('drum');
    expect(browser.getByRole('button', { name: 'ピアノ風を適用' }).matches(':disabled')).toBe(true);
    const history = useStore.getState().past.length;
    const original = currentTrack().effects;
    fireEvent.click(browser.getByRole('button', { name: '音づくり FX' }));
    expect(browser.getAllByRole('listitem')).toHaveLength(7);
    fireEvent.change(search, { target: { value: 'punchy-drums' } });
    const apply = browser.getByRole('button', { name: 'すっきりドラムを適用' });
    fireEvent.click(apply);
    expect(browser.getByRole('status').textContent).toContain('適用しました');
    expect(currentTrack().effects.map(({ type }) => type)).toEqual(['eq', 'compressor']);
    expect(useStore.getState().past).toHaveLength(history + 1);
    const effectIds = currentTrack().effects.map(({ id }) => id);
    fireEvent.click(apply);
    expect(browser.getByRole('status').textContent).toBe('「すっきりドラム」は適用済みです。');
    expect(useStore.getState().past).toHaveLength(history + 1);
    expect(currentTrack().effects.map(({ id }) => id)).toEqual(effectIds);
    act(() => useStore.getState().undo());
    expect(currentTrack().effects).toEqual(original);
    expect(useStore.getState().past).toHaveLength(history);
  });

  it('blocks preset edits during audio or MIDI recording and open transactions', () => {
    vi.stubGlobal('AudioContext', class {});
    const { browser } = openBrowser();
    const synth = browser.getByRole('button', { name: 'ピアノ風を適用' });
    const fx = browser.getByRole('button', { name: '温かい鍵盤を適用' });
    const preview = browser.getByRole('button', { name: 'ピアノ風を試聴 (C4)' });
    act(() => useStore.setState({ audioRecordingOperationId: 1 }));
    expect(browser.getByText(/録音中はプリセットを適用できません/)).toBeTruthy();
    expect([synth, fx, preview].every((button) => button.matches(':disabled'))).toBe(true);
    act(() => useStore.setState({ audioRecordingOperationId: null, midiRecordingActive: true }));
    expect([synth, fx, preview].every((button) => button.matches(':disabled'))).toBe(true);
    act(() => useStore.setState({ midiRecordingActive: false }));

    const token = {};
    act(() => { expect(useStore.getState().beginProjectTransaction(token)).toBe(true); });
    try {
      expect(browser.getByText(/編集中の操作を終えると/)).toBeTruthy();
      expect(synth.matches(':disabled')).toBe(true);
      expect(fx.matches(':disabled')).toBe(true);
    } finally {
      act(() => { useStore.getState().cancelProjectTransaction(token); });
    }
    expect(synth.matches(':disabled')).toBe(false);
    expect(fx.matches(':disabled')).toBe(false);
  });

  it('explains that master tracks cannot apply FX presets', () => {
    const { browser } = openBrowser('master');
    expect(browser.getByText(/マスタートラックには音づくり FX を適用できません/)).toBeTruthy();
    expect(browser.getByRole('button', { name: '温かい鍵盤を適用' }).matches(':disabled')).toBe(true);
  });

  it('keeps FX available on an instrument using the sampler while disabling synth edits', () => {
    const { project } = useStore.getState();
    const asset: ReadyAudioAsset = {
      id: 'sampler-test', availability: 'ready', checksumSha256: 'a'.repeat(64),
      originalName: 'tone.wav', mediaType: 'audio/wav', byteLength: 96044,
      sampleRate: 48000, channelCount: 1, frameCount: 48000,
    };
    useStore.setState({ project: {
      ...project,
      audioAssets: [asset],
      tracks: project.tracks.map((track) => track.type === 'instrument'
        ? { ...track, sampler: createTrackSampler(asset) }
        : track),
    } });
    const { browser } = openBrowser();
    expect(browser.getByText(/サンプラー使用中のトラックには内蔵音色を適用できません/)).toBeTruthy();
    expect(browser.getByRole('button', { name: 'ピアノ風を適用' }).matches(':disabled')).toBe(true);
    expect(browser.getByRole('button', { name: '温かい鍵盤を適用' }).matches(':disabled')).toBe(false);
  });

  it('auditions the selected synth at C4, reports a preview failure, and does not edit the project', () => {
    vi.stubGlobal('AudioContext', class {});
    const preview = vi.spyOn(livePreview, 'previewNote').mockImplementation(() => { throw new Error('audio'); });
    const { browser } = openBrowser();
    const project = useStore.getState().project;
    fireEvent.click(browser.getByRole('button', { name: 'ピアノ風を試聴 (C4)' }));
    expect(preview).toHaveBeenCalledWith({ type: 'synth', preset: 'p22:pianoLike' }, 60);
    expect(browser.getByRole('status').textContent).toContain('試聴できませんでした');
    expect(useStore.getState().project).toBe(project);
  });

  it('reports an asynchronous audio initialization failure when auditioning a preset', async () => {
    vi.stubGlobal('AudioContext', class {});
    const ensureContext = vi.spyOn(AudioEngine.prototype, 'ensureContext').mockRejectedValue(new Error('audio'));
    const { browser } = openBrowser();
    fireEvent.click(browser.getByRole('button', { name: 'ピアノ風を試聴 (C4)' }));
    expect(ensureContext).toHaveBeenCalledTimes(1);
    expect(await browser.findByText('音色を試聴できませんでした。')).toBe(browser.getByRole('status'));
  });

  it('clears the previous audition failure when a retry succeeds', async () => {
    vi.stubGlobal('AudioContext', class {});
    const preview = vi.spyOn(livePreview, 'previewNote')
      .mockRejectedValueOnce(new Error('audio'))
      .mockResolvedValueOnce(undefined);
    const { browser } = openBrowser();
    const audition = browser.getByRole('button', { name: 'ピアノ風を試聴 (C4)' });
    const status = browser.getByRole('status');
    fireEvent.click(audition);
    expect(await browser.findByText('音色を試聴できませんでした。')).toBe(status);

    await act(async () => { fireEvent.click(audition); });
    expect(preview).toHaveBeenCalledTimes(2);
    expect(status.textContent).toBe(`${PRESET_CATALOG.length} 件のプリセット`);
  });

  it('handles an asynchronous preview rejection after the popover unmounts without warnings', async () => {
    vi.stubGlobal('AudioContext', class {});
    let rejectPreview!: (error: Error) => void;
    const pendingPreview = new Promise<void>((_, reject) => { rejectPreview = reject; });
    const preview = vi.spyOn(livePreview, 'previewNote').mockReturnValue(pendingPreview);
    const consoleError = vi.spyOn(console, 'error');
    const consoleWarn = vi.spyOn(console, 'warn');
    const { browser, trigger } = openBrowser();
    fireEvent.click(browser.getByRole('button', { name: 'ピアノ風を試聴 (C4)' }));
    expect(preview).toHaveBeenCalledTimes(1);
    fireEvent.click(trigger);
    expect(screen.queryByRole('region', { name: 'プリセットブラウザ' })).toBeNull();

    await act(async () => { rejectPreview(new Error('audio')); });
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });
});
