// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProject, resolveExportRange } from '@cts/project-model';
import { ExportMenuContent } from '../src/features/export/ExportMenuContent';
import { loadExportHistory } from '../src/features/export/exportHistory';
import { useStore } from '../src/state/store';
import { clearToastsForTest, getBridgeSnapshot } from '../src/state/tutorialBridgeStore';

const { runtime, probe, renderM4a, download } = vi.hoisted(() => ({
  runtime: { kind: 'web' as 'web' | 'native' },
  probe: vi.fn<typeof import('../src/audio/m4aEncoder').isM4aExportSupported>(),
  renderM4a: vi.fn<typeof import('../src/audio/wav').renderProjectToM4a>(),
  download: vi.fn<typeof import('../src/features/export/download').downloadBlobAndWaitForHandoff>(),
}));

vi.mock('../src/platform/runtime', async (original) => {
  const actual = await original<typeof import('../src/platform/runtime')>();
  return { ...actual, studioRuntime: { ...actual.studioRuntime, get kind() { return runtime.kind; } } };
});
vi.mock('../src/audio/m4aEncoder', async (original) => ({
  ...(await original<typeof import('../src/audio/m4aEncoder')>()),
  isM4aExportSupported: probe,
}));
vi.mock('../src/audio/wav', async (original) => ({
  ...(await original<typeof import('../src/audio/wav')>()),
  renderProjectToM4a: renderM4a,
}));
vi.mock('../src/features/export/download', async (original) => ({
  ...(await original<typeof import('../src/features/export/download')>()),
  downloadBlobAndWaitForHandoff: download,
}));

const initial = useStore.getState();
const m4a = () => screen.getByRole<HTMLButtonElement>('button', { name: 'M4A (AAC)' });
const wav = () => screen.getByRole<HTMLButtonElement>('button', { name: 'WAVエクスポート' });

beforeEach(() => {
  probe.mockReset().mockResolvedValue(true);
  renderM4a.mockReset();
  download.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  useStore.setState(initial);
  clearToastsForTest();
  localStorage.clear();
  runtime.kind = 'web';
});

function setup() {
  const project = createEmptyProject();
  project.title = 'My Song';
  useStore.setState({
    project,
    transport: { ...initial.transport, loopEnabled: true, loopStartBeat: 4, loopEndBeat: 8 },
  });
  const beginOperation = vi.fn(() => true);
  const finishOperation = vi.fn();
  render(<ExportMenuContent onDone={vi.fn()} activeOperation={null}
    beginOperation={beginOperation} finishOperation={finishOperation} />);
  return { project, beginOperation, finishOperation };
}

describe('M4A export menu', () => {
  it('checks AAC at the selected rate and keeps the button disabled while checking', async () => {
    probe.mockResolvedValueOnce(false);
    setup();
    expect(m4a().disabled).toBe(true);
    expect(screen.getByText('M4A を書き出せるか確認しています。')).toBeTruthy();
    await screen.findByText(/このブラウザでは.*WAV をお使いください/);
    expect(m4a().disabled).toBe(true);
    expect(wav().disabled).toBe(false);
    fireEvent.change(screen.getByLabelText('サンプルレート'), { target: { value: '48000' } });
    expect(m4a().disabled).toBe(true);
    await waitFor(() => expect(m4a().disabled).toBe(false));
    expect(probe.mock.calls).toEqual([[44100], [48000]]);
  });

  it('shows a WAV fallback on desktop without probing or encoding', () => {
    runtime.kind = 'native';
    const { beginOperation } = setup();
    const reason = screen.getByText(/デスクトップ版では.*WAV をお使いください/);
    expect(m4a().getAttribute('aria-describedby')).toBe(reason.id);
    expect(m4a().disabled).toBe(true);
    expect(wav().disabled).toBe(false);
    fireEvent.click(m4a());
    expect(probe).not.toHaveBeenCalled();
    expect(beginOperation).not.toHaveBeenCalled();
  });

  it('downloads the normalized loop and records it after the handoff', async () => {
    const blob = new Blob(['m4a'], { type: 'audio/mp4' });
    const release = vi.fn();
    let finishDownload!: () => void;
    download.mockImplementation(() => new Promise<void>((resolve) => { finishDownload = resolve; }));
    renderM4a.mockResolvedValue({ blob, release, released: false });
    const { project, beginOperation, finishOperation } = setup();
    localStorage.setItem('cts.exportHistory', JSON.stringify([
      { kind: 'wav', fileName: 'old.wav', projectId: project.id, exportedAt: '2020-01-01T00:00:00.000Z' },
    ]));
    await waitFor(() => expect(m4a().disabled).toBe(false));
    fireEvent.change(screen.getByLabelText('書き出す範囲'), { target: { value: 'loop' } });
    fireEvent.click(screen.getByRole('checkbox', { name: /音量をそろえる/ }));
    fireEvent.click(m4a());
    const range = resolveExportRange({ enabled: true, startBeat: 4, endBeat: 8 }, project.lengthBeats);
    if (!range.ok) throw new Error(range.message);
    expect(beginOperation).toHaveBeenCalledWith('m4a-export');
    expect(renderM4a).toHaveBeenCalledWith(project, {
      sampleRate: 44100, range: range.range, measureLoudness: true, normalize: true,
    });
    await waitFor(() => expect(download).toHaveBeenCalledWith(blob, 'My_Song.m4a'));
    expect(release).not.toHaveBeenCalled();
    expect(loadExportHistory().map(({ kind }) => kind)).toEqual(['wav']);
    finishDownload();
    await waitFor(() => expect(finishOperation).toHaveBeenCalledWith('m4a-export'));
    expect(release).toHaveBeenCalledOnce();
    expect(await screen.findByText('[M4A (AAC)] My_Song.m4a')).toBeTruthy();
    expect(loadExportHistory()).toMatchObject([
      { kind: 'm4a', projectId: project.id, fileName: 'My_Song.m4a', sampleRate: 44100, range: 'loop', normalize: true },
      { kind: 'wav', fileName: 'old.wav' },
    ]);
    expect(getBridgeSnapshot().toasts.at(-1)).toMatchObject({ kind: 'success', message: 'M4Aファイルを書き出しました。' });
  });

  it('releases a failed download and leaves history empty', async () => {
    const release = vi.fn();
    renderM4a.mockResolvedValue({ blob: new Blob(), release, released: false });
    download.mockRejectedValueOnce(new Error('Download failed'));
    const { finishOperation } = setup();
    await waitFor(() => expect(m4a().disabled).toBe(false));
    fireEvent.click(m4a());
    await waitFor(() => expect(finishOperation).toHaveBeenCalledWith('m4a-export'));
    expect(release).toHaveBeenCalledOnce();
    expect(loadExportHistory()).toEqual([]);
    expect(getBridgeSnapshot().toasts.at(-1)).toMatchObject({ kind: 'error', message: expect.stringContaining('WAV') });
  });
});
