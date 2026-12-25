// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProject, createMidiClip, createNoteEvent } from '@cts/project-model';
import { projectToVocalMidi } from '@cts/midi-io';
import { ExportMenuContent } from '../src/features/export/ExportMenuContent';
import { loadExportHistory } from '../src/features/export/exportHistory';
import { useStore } from '../src/state/store';

const download = vi.hoisted(() => vi.fn<(blob: Blob, name: string) => void>());
const runtime = vi.hoisted(() => ({ kind: 'web' as 'web' | 'native' }));
vi.mock('../src/platform/runtime', async (original) => {
  const actual = await original<typeof import('../src/platform/runtime')>();
  return {
    ...actual,
    studioRuntime: { ...actual.studioRuntime, get kind() { return runtime.kind; } },
  };
});
vi.mock('../src/features/export/download', async (original) => ({
  ...(await original<typeof import('../src/features/export/download')>()),
  downloadBlob: download,
}));

const midi = () => screen.getByRole('button', { name: '歌声用 MIDI (.mid)' });
const xml = () => screen.getByRole('button', { name: '歌声用 MusicXML (.musicxml)' });
const initial = useStore.getState();

afterEach(() => {
  cleanup();
  useStore.setState(initial);
  localStorage.clear();
  download.mockClear();
  runtime.kind = 'web';
});

function setup(selection: 'selected' | 'fallback' | 'none' = 'selected', busy = false) {
  const project = createEmptyProject();
  const tracks = project.tracks.filter((t) => t.type === 'instrument');
  const track = selection === 'selected' ? tracks.at(-1)! : tracks[0]!;
  const clip = createMidiClip(track.id, 0, 4);
  clip.notes = [createNoteEvent(60, 0, 1, 90), createNoteEvent(62, 1, 1, 90)];
  track.clips = [clip];
  if (selection === 'none') project.tracks = project.tracks.filter((t) => t.type !== 'instrument');
  const selectedTrackId = selection === 'selected' ? track.id : project.tracks.find((t) => t.type !== 'instrument')!.id;
  useStore.setState({ project, editor: { ...initial.editor, selectedTrackId } });
  const beginOperation = vi.fn(() => true);
  const finishOperation = vi.fn();
  render(<ExportMenuContent onDone={vi.fn()} activeOperation={busy ? 'wav-export' : null}
    beginOperation={beginOperation} finishOperation={finishOperation} />);
  return { beginOperation, finishOperation, project, track };
}

function read(blob: Blob): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

describe('vocal synth exports', () => {
  it.each(['selected', 'fallback'] as const)('exports the %s instrument with local lyrics', async (selection) => {
    const { project, track, finishOperation } = setup(selection);
    fireEvent.change(screen.getByLabelText('歌詞（スペース区切り・省略可）'), { target: { value: 'ら　り' } });
    fireEvent.click(midi());
    fireEvent.click(xml());
    const [[mid, midName], [score, xmlName]] = [download.mock.calls[0]!, download.mock.calls[1]!];
    expect(midName).toMatch(/\.mid$/);
    expect(xmlName).toMatch(/\.musicxml$/);
    expect(new Uint8Array(await read(mid))).toEqual(projectToVocalMidi(project, track.id, { lyrics: ['ら', 'り'] }));
    expect(new TextDecoder().decode(await read(score))).toContain('<text>り</text>');
    expect(finishOperation).toHaveBeenCalledTimes(2);
    expect(loadExportHistory().map((entry) => entry.kind)).toEqual(['musicxml', 'midi']);
  });

  it('respects a rejected lock and releases an acquired lock on failure', () => {
    const { beginOperation, finishOperation } = setup();
    beginOperation.mockReturnValue(false);
    fireEvent.click(midi());
    fireEvent.click(xml());
    expect(download).not.toHaveBeenCalled();
    expect(finishOperation).not.toHaveBeenCalled();
    beginOperation.mockReturnValue(true);
    download.mockImplementationOnce(() => { throw new Error('download failed'); });
    fireEvent.click(xml());
    expect(finishOperation).toHaveBeenCalledWith('musicxml-export');
    expect(loadExportHistory()).toEqual([]);
  });

  it('disables vocal MusicXML on desktop and leaves vocal MIDI available', () => {
    runtime.kind = 'native';
    const { beginOperation, finishOperation } = setup();
    expect(xml().hasAttribute('disabled')).toBe(true);
    expect(midi().hasAttribute('disabled')).toBe(false);
    expect(screen.getByText('デスクトップ版の MusicXML 保存は準備中です。歌声用 MIDI (.mid) をご利用ください。')).toBeTruthy();
    fireEvent.click(xml());
    expect(download).not.toHaveBeenCalled();
    expect(beginOperation).not.toHaveBeenCalled();
    expect(finishOperation).not.toHaveBeenCalled();
    expect(loadExportHistory()).toEqual([]);
  });

  it.each(['busy', 'none'] as const)('disables both buttons (%s)', (reason) => {
    setup(reason === 'busy' ? 'selected' : 'none', reason === 'busy');
    expect(midi().hasAttribute('disabled')).toBe(true);
    expect(xml().hasAttribute('disabled')).toBe(true);
    if (reason === 'none') expect(screen.getByText('楽器トラックを追加してください。')).toBeTruthy();
  });
});
