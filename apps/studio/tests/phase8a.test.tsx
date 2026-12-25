// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createAudioTrackClip, type AudioClip, type Project, type ReadyAudioAsset } from '@cts/project-model';
import { getAudioAssetPlaybackCache } from '../src/audio/audioAssetResolver';
import { buildQuantizedWarpMarkers } from '../src/audio/audioIntelligence';
import { encodeWav } from '../src/audio/wav';
import { AudioWarpPitchEditor } from '../src/features/arranger/AudioWarpPitchEditor';
import { MixerStrip } from '../src/features/mixer/MixerStrip';
import { createDefaultProject } from '../src/state/defaultProject';
import { useStore } from '../src/state/store';
import { addStudioTempoMapEvent } from '../src/state/tempoMapActions';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useStore.setState({ projectOperationBusy: false, audioRecordingOperationId: null });
});

it('switches Free to eighth notes and back with one undo per selection', () => {
  const project = createDefaultProject();
  const track = project.tracks.find((item) => item.type !== 'master')!;
  const delay = { id: 'echo', type: 'delay' as const, enabled: true, params: { delayTime: 0.7 } };
  useStore.setState({
    project: { ...project, id: useStore.getState().project.id,
      tracks: project.tracks.map((item) => item === track
        ? { ...track, effects: [delay, { ...delay, id: 'echo-2' }] }
        : item) },
    past: [], future: [],
  });
  render(<MixerStrip />);
  const select = screen.getByRole('combobox', { name: `${track.name} ディレイ 1 テンポ同期` }) as HTMLSelectElement;
  const secondSelect = screen.getByRole('combobox', { name: `${track.name} ディレイ 2 テンポ同期` }) as HTMLSelectElement;
  const slider = screen.getByLabelText(`${track.name} ディレイ 1 遅れ`) as HTMLInputElement;
  expect(select.value).toBe('0');
  expect(slider.disabled).toBe(false);
  fireEvent.change(select, { target: { value: '3' } });
  expect(select.selectedOptions[0]?.textContent).toBe('1/8');
  expect(secondSelect.value).toBe('0');
  expect(screen.getByText(/1\/8（250 ms）/)).toBeDefined();
  expect(slider.disabled).toBe(true);
  expect(useStore.getState().past).toHaveLength(1);
  fireEvent.change(select, { target: { value: '0' } });
  expect(slider.disabled).toBe(false);
  expect(slider.value).toBe('0.7');
  act(() => useStore.getState().undo());
  expect(select.value).toBe('3');
  expect(slider.disabled).toBe(true);
  act(() => useStore.getState().undo());
  expect(select.value).toBe('0');
});

function fixture(silent = false, frames = 96000, options: {
  startBeat?: number;
  tempoMap?: Project['tempoMap'];
  onsetSeconds?: readonly number[];
} = {}) {
  const { startBeat = 0, onsetSeconds } = options;
  const offset = 24000;
  const right = new Float32Array(frames + offset);
  right[4800] = 1; // Outside the selected window.
  if (onsetSeconds) {
    for (const seconds of onsetSeconds) right[offset + Math.round(seconds * 48000)] = 1;
  } else if (!silent) {
    for (let i = offset + 14400; i < right.length; i += 28800) right[i] = 1;
  }
  const bytes = new Uint8Array(encodeWav([new Float32Array(right.length), right], 48000));
  const asset: ReadyAudioAsset = {
    id: 'rhythm', availability: 'ready', checksumSha256: 'e'.repeat(64),
    originalName: 'rhythm.wav', mediaType: 'audio/wav', byteLength: bytes.length,
    sampleRate: 48000, channelCount: 2, frameCount: right.length,
  };
  const initial = createDefaultProject();
  const created = createAudioTrackClip({
    ...initial, tempoMap: options.tempoMap ?? initial.tempoMap,
  }, asset, { startBeat, sourceStartFrame: offset, sourceFrameCount: frames });
  if (!created.ok) throw new Error(created.error.code);
  const clip = created.project.tracks.flatMap((track) => track.clips)
    .find((item): item is AudioClip => item.type === 'audio' && item.id === created.clipId)!;
  const project = { ...created.project, id: useStore.getState().project.id };
  useStore.setState({ project, past: [], future: [],
    editor: { ...useStore.getState().editor, selectedClipId: clip.id } });
  const prepared = { assets: [{ asset, bytes }], estimatedDecodedBytes: 0 };
  const read = vi.spyOn(getAudioAssetPlaybackCache(), 'preflight').mockResolvedValue(prepared);
  const props = { project, clip, asset, disabledReason: null };
  const view = render(<AudioWarpPitchEditor {...props} />);
  fireEvent.click(screen.getByText('音声を整える'));
  return { props, view, read, prepared };
}

it('uses the selected grid and strength on absolute source frames and commits once', async () => {
  const { props } = fixture();
  const strength = screen.getByLabelText(/補正の強さ/) as HTMLInputElement;
  expect(strength.value).toBe('80');
  fireEvent.change(screen.getByLabelText('グリッド'), { target: { value: '16' } });
  fireEvent.change(strength, { target: { value: '50' } });
  fireEvent.click(screen.getByText('リズムに自動補正'));
  await screen.findByText(/リズムに合わせてタイミングを補正しました/);
  const state = useStore.getState();
  expect(state.past).toHaveLength(1);
  const edited = state.project.tracks.flatMap((t) => t.clips).find((c) => c.id === props.clip.id);
  expect(edited?.audioWarp?.markers[1]).toEqual({ sourceFrame: 38400, targetBeatOffset: 0.55 });
  act(() => useStore.getState().undo());
  expect(useStore.getState().project.tracks).toEqual(props.project.tracks);
});

it('refuses automatic correction after changing an eight-beat clip from 120 to 100 BPM', () => {
  const { props, view, read } = fixture(false, 192000, { onsetSeconds: [1, 2, 3] });
  expect(props.project.bpm).toBe(120);
  expect(props.clip.lengthBeats).toBe(8);
  act(() => useStore.getState().setBpm(100));
  const { project, past } = useStore.getState();
  expect(project.bpm).toBe(100);
  expect(past).toHaveLength(1);
  view.rerender(<AudioWarpPitchEditor {...props} project={project} />);

  fireEvent.change(screen.getByLabelText('グリッド'), { target: { value: '8' } });
  fireEvent.change(screen.getByLabelText(/補正の強さ/), { target: { value: '100' } });
  fireEvent.click(screen.getByText('リズムに自動補正'));

  expect(screen.getByRole('alert').textContent)
    .toContain('クリップの長さと現在のテンポが一致していないため自動補正できません');
  expect(useStore.getState().project).toBe(project);
  expect(useStore.getState().past).toBe(past);
  expect(read).not.toHaveBeenCalled();
});

function expectTempoChangeRejection(read: ReturnType<typeof fixture>['read']) {
  const { project, past } = useStore.getState();
  fireEvent.click(screen.getByText('リズムに自動補正'));
  expect(screen.getByRole('alert').textContent)
    .toBe('このクリップの範囲にテンポ変化が含まれるため、リズム自動補正は使えません。テンポが一定の区間でお試しください。');
  expect(useStore.getState().project).toBe(project);
  expect(useStore.getState().past).toBe(past);
  expect(read).not.toHaveBeenCalled();
}

it('rejects a tempo step added after importing an eight-beat clip at 120 BPM', () => {
  const { props, view, read } = fixture(false, 192000);
  expect(props.project.bpm).toBe(120);
  expect(props.clip.lengthBeats).toBe(8);
  act(() => {
    expect(addStudioTempoMapEvent({ beat: 4, bpm: 200 }).ok).toBe(true);
  });
  const { project, past } = useStore.getState();
  expect(past).toHaveLength(1);
  view.rerender(<AudioWarpPitchEditor {...props} project={project} />);
  expectTempoChangeRejection(read);
});

it('reports the tempo step instead of a duration mismatch when imported across it', () => {
  const { props, read } = fixture(false, 192000, {
    tempoMap: [{ id: 'slow', beat: 0, bpm: 120 }, { id: 'fast', beat: 4, bpm: 200 }],
  });
  expect(props.clip.lengthBeats).toBeCloseTo(10.667, 3);
  expectTempoChangeRejection(read);
});

it('rejects a clip entirely inside a linear ramp that starts before the clip', () => {
  const { props, read } = fixture(false, 96000, {
    startBeat: 2,
    tempoMap: [{ id: 'slow', beat: 0, bpm: 120, curve: 'linear' }, { id: 'fast', beat: 12, bpm: 200 }],
  });
  expect(props.clip.startBeat + props.clip.lengthBeats).toBeLessThan(12);
  expectTempoChangeRejection(read);
});

it('snaps an offset clip onset to the absolute quarter-note grid', async () => {
  const { props } = fixture(false, 96000, { startBeat: 0.5, onsetSeconds: [1.02] });
  const gridBeats = 1;
  fireEvent.change(screen.getByLabelText('グリッド'), { target: { value: '4' } });
  fireEvent.change(screen.getByLabelText(/補正の強さ/), { target: { value: '100' } });
  fireEvent.click(screen.getByText('リズムに自動補正'));

  await screen.findByText(/リズムに合わせてタイミングを補正しました/);
  const { project, past } = useStore.getState();
  const edited = project.tracks.flatMap((track) => track.clips).find((clip) => clip.id === props.clip.id);
  const marker = edited?.audioWarp?.markers[1];
  expect(marker).toEqual({ sourceFrame: 72960, targetBeatOffset: 2.5 });
  const absoluteBeat = props.clip.startBeat + marker!.targetBeatOffset;
  expect(absoluteBeat).toBe(3);
  expect(absoluteBeat % gridBeats).toBe(0);
  expect(past).toHaveLength(1);
});

it.each([26880, 165120])('skips a snap at frame %i that would over-stretch an edge segment', (frame) => {
  expect(buildQuantizedWarpMarkers({
    transientFrames: [frame],
    sourceStartFrame: 0,
    sourceFrameCount: 192000,
    sampleRate: 48000,
    bpm: 120,
    clipLengthBeats: 8,
    gridBeats: 2,
    strength: 1,
  })).toEqual([
    { sourceFrame: 0, targetBeatOffset: 0 },
    { sourceFrame: 192000, targetBeatOffset: 8 },
  ]);
});

it.each([[96000, '立ち上がり'], [2400, '短すぎます']] as const)(
  'leaves unusable windows untouched (%i frames)', async (frames, message) => {
    fixture(true, frames);
    fireEvent.click(screen.getByText('リズムに自動補正'));
    expect((await screen.findByRole('alert')).textContent).toContain(message);
    expect(useStore.getState().past).toHaveLength(0);
  },
);

it('estimates BPM locally, refuses conflicting edits, then applies with one undo', async () => {
  fixture();
  fireEvent.click(screen.getByText('テンポを推定'));
  await screen.findByText(/推定 100 BPM（信頼度 \d+%）/);
  const apply = screen.getByText('曲のテンポに適用');
  const token = {};
  expect(useStore.getState().beginProjectTransaction(token)).toBe(true);
  fireEvent.click(apply);
  useStore.getState().cancelProjectTransaction(token);
  useStore.setState({ projectOperationBusy: true });
  fireEvent.click(apply);
  useStore.setState({ projectOperationBusy: false, audioRecordingOperationId: 1 });
  fireEvent.click(apply);
  expect(useStore.getState().past).toHaveLength(0);
  useStore.setState({ audioRecordingOperationId: null });
  fireEvent.click(apply);
  expect(useStore.getState().project.bpm).toBe(100);
  expect(useStore.getState().past).toHaveLength(1);
  act(() => useStore.getState().undo());
  expect(useStore.getState().project.bpm).toBe(120);
});

it.each(['clip', 'project', 'unmount'])('discards pending analysis on %s change', async (change) => {
  const { props, view, read, prepared } = fixture();
  let finish!: () => void;
  read.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(prepared); }));
  fireEvent.click(screen.getByText('リズムに自動補正'));
  if (change === 'clip') {
    view.rerender(<AudioWarpPitchEditor {...props} clip={{ ...props.clip, id: 'other' }} />);
  } else if (change === 'project') {
    useStore.setState({ project: { ...props.project } });
  } else view.unmount();
  await act(async () => { finish(); });
  expect(useStore.getState().past).toHaveLength(0);
  expect(screen.queryByText(/リズムに合わせてタイミングを補正しました/)).toBeNull();
});

it('discards a tempo estimate if the project is reactivated during the read', async () => {
  const { read, prepared } = fixture();
  let finish!: () => void;
  read.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(prepared); }));
  fireEvent.click(screen.getByText('テンポを推定'));
  const { saveState } = useStore.getState();
  useStore.setState({ saveState: { ...saveState, activationId: 'reactivated' } });
  await act(async () => { finish(); });
  expect(screen.queryByText('曲のテンポに適用')).toBeNull();
  expect(useStore.getState().past).toHaveLength(0);
  useStore.setState({ saveState });
});
