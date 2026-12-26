// @vitest-environment jsdom
// WAV 書き出しのイベントは、保存まで成功した時だけ、使った形式つきで 1 回出る(移植 P60)。
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppEvent } from '@cts/tutorial-engine';
import { installLocalStorage } from './localStorageStub';
import { subscribeAppEvents } from '../src/state/appEvents';
import { createTrack } from '@cts/project-model';

const mocks = vi.hoisted(() => ({
  render: vi.fn(async () => ({ lease: true })),
  save: vi.fn(async () => ({ status: 'saved' }) as { status: string }),
  buildStemZip: vi.fn(async () => new Blob()),
  download: vi.fn(async () => undefined),
}));

vi.mock('../src/audio/wav', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/audio/wav')>()),
  renderProjectToWav: mocks.render,
}));
vi.mock('../src/features/export/wavExport', () => ({ saveWavRenderLease: mocks.save }));
vi.mock('../src/features/export/exportStems', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/features/export/exportStems')>()),
  buildStemZip: mocks.buildStemZip,
}));
vi.mock('../src/features/export/download', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/features/export/download')>()),
  downloadBlobAndWaitForHandoff: mocks.download,
}));

let useStore: typeof import('../src/state/store')['useStore'];
let ExportMenuContent: typeof import('../src/features/export/ExportMenuContent')['ExportMenuContent'];

// jsdom has no Web Locks; give the repository a serial in-process lock.
function installSerialLocks(): void {
  let tail: Promise<unknown> = Promise.resolve();
  const locks = {
    request<T>(_name: string, _options: unknown, callback: () => Promise<T> | T): Promise<T> {
      const run = tail.then(() => callback());
      tail = run.catch(() => undefined);
      return run;
    },
  };
  Object.defineProperty(navigator, 'locks', { value: locks, configurable: true });
}

beforeAll(async () => {
  installSerialLocks();
  installLocalStorage();
  ({ useStore } = await import('../src/state/store'));
  ({ ExportMenuContent } = await import('../src/features/export/ExportMenuContent'));
});

beforeEach(async () => {
  await useStore.getState().flushPendingSave();
  installLocalStorage();
  useStore.setState({ projectOperationBusy: false, audioRecordingOperationId: null });
  expect(await useStore.getState().createNewProject('書き出し')).toBe(true);
  mocks.render.mockClear();
  mocks.save.mockClear();
  mocks.save.mockResolvedValue({ status: 'saved' });
  mocks.buildStemZip.mockClear();
  mocks.download.mockClear();
});

afterEach(() => cleanup());

function renderExportMenu() {
  return render(
    <ExportMenuContent
      onDone={() => undefined}
      activeOperation={null}
      beginOperation={() => true}
      finishOperation={() => undefined}
    />,
  );
}

async function exportWithBitDepth24(): Promise<AppEvent[]> {
  const user = userEvent.setup();
  const seen: AppEvent[] = [];
  const unsubscribe = subscribeAppEvents((event) => seen.push(event));
  try {
    renderExportMenu();
    await user.selectOptions(screen.getByLabelText('ビット数'), '24');
    await user.click(screen.getByRole('button', { name: 'WAVエクスポート' }));
    await vi.waitFor(() => expect(mocks.save).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
  } finally {
    unsubscribe();
  }
  return seen.filter((event) => event.type === 'export.wav');
}

describe('export.wav event', () => {
  it('fires once with the sample rate and bit depth that were rendered', async () => {
    const events = await exportWithBitDepth24();
    expect(events).toHaveLength(1);
    expect(events[0]!.payload).toEqual({ format: 'wav', sampleRate: 44100, bitDepth: 24 });
    expect(mocks.render).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ bitDepth: 24 }));
  });

  it('does not fire when saving is cancelled', async () => {
    mocks.save.mockResolvedValue({ status: 'cancelled' });
    expect(await exportWithBitDepth24()).toHaveLength(0);
  });
});

describe('export menu sharing controls', () => {
  it('updates the reconstruction guidance when Bus files are toggled', async () => {
    const user = userEvent.setup();
    const project = useStore.getState().project;
    const bus = createTrack('Bus', 'bus');
    useStore.setState({ project: {
      ...project,
      tracks: [...project.tracks, bus],
      audioRouting: {
        ...project.audioRouting,
        outputs: [
          ...project.audioRouting.outputs.slice(1),
          { sourceTrackId: project.audioRouting.outputs[0]!.sourceTrackId, destination: { type: 'bus', trackId: bus.id } },
          { sourceTrackId: bus.id, destination: { type: 'master' } },
        ],
      },
    } });
    renderExportMenu();

    const guidance = screen.getByRole('status');
    const buses = screen.getByRole('checkbox', { name: 'Bus トラックを含める' });
    expect(guidance.textContent).toContain('元のミックスを再現できます');
    expect(guidance.textContent).toContain('リミッター');
    await user.click(buses);
    expect(guidance.textContent).toContain('違って聞こえる');
    expect(guidance.textContent).toContain('二重に鳴らないよう');
    await user.keyboard('[Space]');
    expect(guidance.textContent).toContain('元のミックスを再現できます');
    expect(guidance.textContent).not.toContain('二重に鳴らないよう');
  });

  it('shows the compressor caution independently of the Bus option', () => {
    const project = useStore.getState().project;
    useStore.setState({ project: {
      ...project,
      tracks: project.tracks.map((track) => track.type === 'master'
        ? { ...track, effects: [{ id: 'compressor', type: 'compressor', enabled: true, params: {} }] }
        : track),
    } });
    renderExportMenu();
    const guidance = screen.getByRole('status');
    expect(guidance.textContent).toContain('違って聞こえる');
    expect(guidance.textContent).toContain('Master のコンプレッサー');
  });

  it('applies both presets to the controls and subsequent WAV exports', async () => {
    const user = userEvent.setup();
    renderExportMenu();
    const exportWav = screen.getByRole('button', { name: 'WAVエクスポート' });
    const normalizeInput = screen.getByRole('checkbox', { name: /音量をそろえる/ }) as HTMLInputElement;
    for (const [label, sampleRate, bitDepth, normalize] of [
      ['SNS・共有用', 44100, 16, true],
      ['制作・仕上げ用', 48000, 24, false],
    ] as const) {
      const preset = screen.getByRole('button', { name: label });
      await user.click(preset);
      expect(preset.getAttribute('aria-pressed')).toBe('true');
      expect((screen.getByLabelText('サンプルレート') as HTMLSelectElement).value).toBe(String(sampleRate));
      expect((screen.getByLabelText('ビット数') as HTMLSelectElement).value).toBe(String(bitDepth));
      expect(normalizeInput.checked).toBe(normalize);
      await user.click(exportWav);
      expect(mocks.render).toHaveBeenLastCalledWith(
        expect.anything(), expect.objectContaining({ sampleRate, bitDepth, normalize }),
      );
    }
  });

  it('passes the independently opt-in Stem ZIP options to the exporter', async () => {
    const user = userEvent.setup();
    renderExportMenu();
    const buses = screen.getByRole('checkbox', { name: 'Bus トラックを含める' }) as HTMLInputElement;
    const master = screen.getByRole('checkbox', { name: 'Master ミックスを含める' }) as HTMLInputElement;
    const exportZip = screen.getByRole('button', { name: 'ステムZIP' });
    expect([buses.checked, master.checked]).toEqual([false, false]);
    await user.click(exportZip);
    expect(mocks.buildStemZip).toHaveBeenLastCalledWith(
      expect.anything(), expect.anything(), { includeBuses: false, includeMaster: false },
    );
    await user.click(buses);
    expect(master.checked).toBe(false);
    await user.click(master);
    await user.click(exportZip);
    expect(mocks.buildStemZip).toHaveBeenLastCalledWith(
      expect.anything(), expect.anything(), { includeBuses: true, includeMaster: true },
    );
  });

  it('applies the selected loop to the stem ZIP', async () => {
    const user = userEvent.setup();
    expect(useStore.getState().setLoopRange(1, 4)).toBe(true);
    renderExportMenu();
    await user.selectOptions(screen.getByLabelText('書き出す範囲'), 'loop');
    await user.click(screen.getByRole('button', { name: 'ステムZIP' }));
    expect(mocks.buildStemZip).toHaveBeenCalledWith(
      expect.anything(), expect.anything(),
      expect.objectContaining({ range: expect.objectContaining({ startBeat: 1, endBeat: 4 }) }),
    );
  });

  it('warns about sharing a partial loop only while it is selected', async () => {
    const user = userEvent.setup();
    expect(useStore.getState().setLoopRange(0, 4)).toBe(true);
    renderExportMenu();
    await user.click(screen.getByText('書き出し前チェック', { selector: 'summary span' }));
    const scope = screen.getByRole('combobox', { name: '書き出す範囲' });
    const warning = /MIDIとWAVはループ範囲だけを書き出します/;
    expect(screen.queryByText(warning)).toBeNull();
    await user.selectOptions(scope, 'loop');
    expect(screen.getByText(warning)).toBeTruthy();
    await user.selectOptions(scope, 'song');
    expect(screen.queryByText(warning)).toBeNull();
  });
});
