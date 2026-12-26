// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { compileMusicalTime, createAudioTrackClip, type AudioClip, type ReadyAudioAsset } from '@cts/project-model';
import { getAudioAssetPlaybackCache, type AudioAssetBufferLease } from '../src/audio/audioAssetResolver';
import { MAX_HEAVY_AUDIO_RESOURCE_BYTES, reserveHeavyAudioResources } from '../src/audio/audioResourceReservation';
import { getAudioEngine } from '../src/audio/engine';
import { SamplerVoiceManager } from '../src/audio/sampler';
import { AudioClipEditor } from '../src/features/arranger/AudioClipEditor';
import { createDefaultProject } from '../src/state/defaultProject';
import { useStore, type AudioAssetRuntimeIssue } from '../src/state/store';

const initial = useStore.getState();
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useStore.setState(initial);
});

function setup(issue: AudioAssetRuntimeIssue | null = null) {
  const asset: ReadyAudioAsset = {
    id: 'sample', availability: 'ready', checksumSha256: 'a'.repeat(64),
    originalName: 'sample.wav', mediaType: 'audio/wav', byteLength: 192044,
    sampleRate: 48000, channelCount: 1, frameCount: 96000,
  };
  const result = createAudioTrackClip(createDefaultProject(), asset, {
    startBeat: 0, sourceStartFrame: 12000, sourceFrameCount: 48000,
  });
  if (!result.ok) throw new Error(result.error.code);
  const project = { ...result.project, id: initial.project.id };
  const clip = project.tracks.flatMap(track => track.clips)
    .find((item): item is AudioClip => item.type === 'audio')!;
  useStore.setState({ project, editor: { ...initial.editor, selectedClipId: clip.id } });

  vi.stubGlobal('AudioContext', class {});
  const rates = vi.fn();
  const ramp = vi.fn();
  const source = () => ({
    playbackRate: { setValueAtTime: rates }, connect: vi.fn(), disconnect: vi.fn(),
    start: vi.fn(), stop: vi.fn(), loop: false, loopStart: 0, loopEnd: 0,
  });
  const createBufferSource = vi.fn(source);
  const context = {
    currentTime: 2, sampleRate: 44100, createBufferSource,
    createGain: () => ({ connect: vi.fn(), disconnect: vi.fn(),
      gain: { setValueAtTime: vi.fn(), linearRampToValueAtTime: ramp } }),
  } as unknown as AudioContext;
  const ensure = vi.spyOn(getAudioEngine(), 'ensureContext').mockResolvedValue({
    context, master: {} as GainNode, contextGeneration: 1,
  });
  const cache = getAudioAssetPlaybackCache();
  vi.spyOn(cache, 'preflight').mockResolvedValue({
    assets: [{ asset, bytes: new Uint8Array() }], estimatedDecodedBytes: 0,
  });
  const lease = {
    buffersByAssetId: new Map([[asset.id, { duration: 2 } as AudioBuffer]]), release: vi.fn(),
  };
  const decode = vi.spyOn(cache, 'acquireDecoded').mockResolvedValue(lease);
  const dispose = vi.spyOn(SamplerVoiceManager.prototype, 'dispose');
  const props = { asset, clip, issue, trackId: clip.trackId, trackName: 'Audio',
    musicalTime: compileMusicalTime(project) };
  const view = render(<AudioClipEditor {...props} />);
  const summary = screen.getByText('クロマチックサンプラーで試奏');
  fireEvent.click(summary);
  const panel = within(summary.closest('details')!);
  const key = (name: string) => panel.getByRole('button', { name });
  const press = async (name = 'C4') => act(async () => { fireEvent.click(key(name)); });
  return { panel, key, press, rates, ramp, createBufferSource, ensure, decode, lease, dispose, view, props };
}

it('plays the trimmed source at C4 and keyboard-activated C5 with one decode', async () => {
  const { key, press, rates, createBufferSource, decode } = setup();
  await press();
  key('C5').focus();
  await userEvent.setup().keyboard('{Enter}');
  expect(rates.mock.calls).toEqual([[1, 2], [2, 2]]);
  expect(createBufferSource.mock.results[0]!.value.start).toHaveBeenCalledWith(2, 0.25, 1);
  expect(decode).toHaveBeenCalledTimes(1);
});

it('returns the PCM reservation to the ledger while preview playback is active', async () => {
  const { press, createBufferSource, lease } = setup();
  await press();
  expect(createBufferSource).toHaveBeenCalledOnce();
  expect(lease.release).not.toHaveBeenCalled();

  expect(() => {
    const reservation = reserveHeavyAudioResources(MAX_HEAVY_AUDIO_RESOURCE_BYTES);
    reservation.release();
  }).not.toThrow();
});

it('applies root, loop bounds and envelope in seconds, then stops all voices', async () => {
  const { panel, press, createBufferSource, rates, ramp, dispose, lease } = setup();
  fireEvent.change(panel.getByLabelText('基準音'), { target: { value: '72' } });
  fireEvent.click(panel.getByLabelText('ループ再生'));
  fireEvent.change(panel.getByLabelText(/アタック/), { target: { value: '100' } });
  fireEvent.change(panel.getByLabelText(/リリース/), { target: { value: '500' } });
  await press();
  const voice = createBufferSource.mock.results[0]!.value;
  expect(voice).toMatchObject({ loop: true, loopStart: 0.25, loopEnd: 1.25 });
  expect(rates).toHaveBeenCalledWith(0.5, 2);
  expect(ramp).toHaveBeenCalledWith(expect.any(Number), 2.1);
  expect(ramp).toHaveBeenCalledWith(0, 2.95);
  await press('音を止める');
  expect(voice.stop).toHaveBeenLastCalledWith(2);
  expect(voice.disconnect).toHaveBeenCalledOnce();
  expect(dispose).toHaveBeenCalledOnce();
  expect(lease.release).toHaveBeenCalledOnce();
});

for (const change of ['clip', 'unmount', 'activation', 'project'] as const) {
  for (const pending of [true, false]) {
    it(`releases ${pending ? 'late decode' : 'active voices'} on ${change}`, async () => {
      const { view, props, press, decode, lease, dispose, createBufferSource } = setup();
      let resolve!: (lease: AudioAssetBufferLease) => void;
      if (pending) decode.mockReturnValueOnce(new Promise(done => { resolve = done; }));
      await press();
      expect(decode).toHaveBeenCalledOnce();
      act(() => {
        if (change === 'unmount') view.unmount();
        if (change === 'clip') view.rerender(<AudioClipEditor {...props} clip={{ ...props.clip, id: 'other' }} />);
        if (change === 'activation') useStore.setState({ saveState: { ...initial.saveState, activationId: 'next' } });
        if (change === 'project') useStore.setState({ project: createDefaultProject() });
      });
      if (pending) await act(async () => { resolve(lease); });
      expect(createBufferSource).toHaveBeenCalledTimes(pending ? 0 : 1);
      expect(dispose).toHaveBeenCalledTimes(pending ? 0 : 1);
      expect(lease.release).toHaveBeenCalledOnce();
    });
  }
}

it.each(['missing', 'changed', 'unavailable'] as const)('disables preview for %s audio', issue => {
  const { panel, key, ensure } = setup(issue);
  expect(panel.getByRole('status').textContent).toContain('音声素材');
  expect(key('C4').matches(':disabled')).toBe(true);
  fireEvent.click(key('C4'));
  expect(ensure).not.toHaveBeenCalled();
});

it('disables controls during recording and project operations', () => {
  const { panel, key } = setup();
  act(() => useStore.setState({ audioRecordingOperationId: 1 }));
  expect(panel.getByRole('status').textContent).toContain('録音中');
  expect(key('C4').matches(':disabled')).toBe(true);
  act(() => useStore.setState({ audioRecordingOperationId: null, projectOperationBusy: true }));
  expect(panel.getByRole('status').textContent).toContain('プロジェクト');
  expect(panel.getByLabelText('基準音').matches(':disabled')).toBe(true);
  expect(key('C5').matches(':disabled')).toBe(true);
});

it('explains when Web Audio is unavailable', () => {
  const { view, props, panel, key } = setup();
  vi.stubGlobal('AudioContext', undefined);
  view.rerender(<AudioClipEditor {...props} />);
  expect(panel.getByRole('status').textContent).toContain('対応していません');
  expect(key('C4').matches(':disabled')).toBe(true);
});

it.each(['reselect', 'project', 'recording', 'hide', 'escape'] as const)('6E-6 Inspector cancels loading on %s', async cause => {
  const { TrackInspector } = await import('../src/features/tracklist/TrackInspector');
  const { installPreviewLifecycle } = await import('../src/audio/livePreview');
  const { view, props, lease, decode, createBufferSource } = setup();
  view.unmount();
  const project = useStore.getState().project;
  const selectedTrackId = project.tracks.find(t => t.type === 'instrument')!.id;
  const editor = { ...initial.editor, selectedTrackId };
  const second = { ...props.asset, id: 'other', originalName: 'other.wav', frameCount: 1000 };
  useStore.setState({ editor, project: { ...project, audioAssets: [] } });
  const dispose = installPreviewLifecycle();
  try {
    render(<TrackInspector />);
    expect(screen.getByText(/素材がありません/)).toBeTruthy();
    act(() => useStore.setState({ project: { ...project, audioAssets: [props.asset, second] } }));
    const select = screen.getByLabelText('音声素材');
    const user = userEvent.setup();
    await user.selectOptions(select, props.asset.id);
    const count = useStore.getState().past.length;
    let finish!: (value: AudioAssetBufferLease) => void;
    decode.mockReturnValueOnce(new Promise(done => { finish = done; }));
    await user.click(screen.getByRole('button', { name: '試聴' }));
    expect(screen.getByText(/音を読み込んでいます/)).toBeTruthy();
    expect(decode).toHaveBeenCalledOnce();
    if (cause === 'escape') {
      const button = screen.getByRole('button', { name: '試聴' });
      expect(document.activeElement).toBe(button);
      expect(button.matches(':disabled')).toBe(false);
      expect(button.getAttribute('aria-disabled')).toBe('true');
      await user.keyboard('{Enter}');
      await user.click(button);
      expect(decode).toHaveBeenCalledOnce();
      await user.keyboard('{Escape}');
      expect(document.activeElement).toBe(select);
      expect(screen.queryByText(/音を読み込んでいます/)).toBeNull();
    } else if (cause === 'reselect') {
      await user.selectOptions(select, 'other');
      await user.click(screen.getByText('詳細設定'));
      expect((screen.getByLabelText('終了フレーム') as HTMLInputElement).value).toBe('1000');
    } else if (cause === 'project') act(() => useStore.setState({ project: createDefaultProject() }));
    else if (cause === 'recording') act(() => useStore.setState({ audioRecordingOperationId: 1 }));
    else fireEvent(document, new Event('visibilitychange'));
    await act(async () => finish(lease));
    expect(lease.release).toHaveBeenCalledOnce();
    expect(createBufferSource).not.toHaveBeenCalled();
    expect(useStore.getState().past.length).toBe(count);
  } finally { dispose(); }
});

it('6E-6 associates failures, supports retry and restores the draft with Escape', async () => {
  const { TrackInspector } = await import('../src/features/tracklist/TrackInspector');
  const { view, props, decode } = setup();
  view.unmount();
  const project = useStore.getState().project;
  const selectedTrackId = project.tracks.find(t => t.type === 'instrument')!.id;
  useStore.setState({ editor: { ...initial.editor, selectedTrackId }, audioAssetIssues: { sample: 'missing' } });
  render(<TrackInspector />);
  const select = screen.getByLabelText('音声素材');
  const user = userEvent.setup();
  await user.selectOptions(select, props.asset.id);
  expect(select.getAttribute('aria-describedby')).toBe(screen.getByRole('alert').id);
  const preview = screen.getByRole('button', { name: '試聴' });
  expect(preview.matches(':disabled')).toBe(true);
  act(() => useStore.setState({ audioAssetIssues: {} }));
  decode.mockRejectedValueOnce(new Error('decode'));
  await user.click(preview);
  expect(screen.getByRole('alert').textContent).toContain('音を読み込めません');
  await user.selectOptions(select, '');
  await user.selectOptions(select, props.asset.id);
  expect(screen.queryByRole('alert')).toBeNull();
  await user.keyboard('{Escape}');
  expect(document.activeElement).toBe(select);
  expect((select as HTMLSelectElement).value).toBe('');
});

it('6E keeps the final trim range when typing digits and enabling repeat after apply', async () => {
  const { TrackInspector } = await import('../src/features/tracklist/TrackInspector');
  const { view, props } = setup();
  view.unmount();
  const project = { ...createDefaultProject(), id: initial.project.id };
  const selectedTrackId = project.tracks.find(t => t.type === 'instrument')!.id;
  project.audioAssets = [{ ...props.asset, frameCount: 48000, byteLength: 96044 }];
  useStore.setState({ project, editor: { ...initial.editor, selectedTrackId } });
  render(<TrackInspector />);
  const user = userEvent.setup();
  await user.selectOptions(screen.getByLabelText('音声素材'), props.asset.id);
  await user.click(screen.getByText('詳細設定'));
  expect(screen.getByText(/余韻を長くすると、ノートが終わったあとも音が残ります/)).toBeTruthy();
  const end = screen.getByLabelText('終了フレーム');
  await user.clear(end);
  await user.type(end, '24000');
  await user.click(screen.getByRole('button', { name: '適用' }));
  expect(useStore.getState().project.tracks.find(t => t.id === selectedTrackId)?.sampler)
    .toMatchObject({ trimEndFrame: 24000, loop: { enabled: false, endFrame: 24000 } });
  await user.click(screen.getByLabelText('鍵盤を押す間くり返す'));
  expect((screen.getByLabelText('くり返しの終了') as HTMLInputElement).value).toBe('24000');
});
