// @vitest-environment jsdom
import { PassThrough } from 'node:stream';
import type { ReactNode } from 'react';
import { renderToPipeableStream } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ChordEvent, NoteEvent } from '@cts/project-model';
import { suggestNextChords } from '@cts/theory-engine';
import { InspectorPanel } from '../src/features/inspector/InspectorPanel';
import { useStore } from '../src/state/store';
import {
  __resetBridgeForTest,
  startLesson,
} from '../src/state/tutorialBridge';
import { installLocalStorage } from './localStorageStub';

const previewMock = vi.hoisted(() => ({ previewChord: vi.fn(() => true) }));
vi.mock('../src/audio/livePreview', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/audio/livePreview')>()),
  previewChord: previewMock.previewChord,
}));

beforeEach(() => {
  installLocalStorage();
  __resetBridgeForTest();
});

function renderAfterSuspense(node: ReactNode): Promise<string> {
  return new Promise((resolve, reject) => {
    let html = '';
    const destination = new PassThrough();
    destination.setEncoding('utf8');
    destination.on('data', (chunk: string) => {
      html += chunk;
    });
    destination.on('end', () => resolve(html));
    destination.on('error', reject);

    const stream = renderToPipeableStream(node, {
      onAllReady: () => stream.pipe(destination),
      onError: reject,
    });
  });
}

describe('InspectorPanel controlled tabs', () => {
  it('renders an active lesson after the deferred tutorial panel is ready', async () => {
    startLesson('basic-1');

    const html = await renderAfterSuspense(
      <InspectorPanel activeTab="tutorial" onTabChange={() => undefined} />,
    );

    expect(html).toMatch(/id="right-tab-tutorial"[^>]*aria-selected="true"/);
    expect(html).toContain('aria-labelledby="right-tab-tutorial"');
    expect(html).toContain('音名と半音・全音');
    expect(html).toContain('ピアノロールに音を置いてみよう');
  });

  it('does not reveal a running lesson while another controlled tab is selected', async () => {
    startLesson('basic-1');

    const html = await renderAfterSuspense(
      <InspectorPanel activeTab="inspector" onTabChange={() => undefined} />,
    );

    expect(html).toMatch(/id="right-tab-inspector"[^>]*aria-selected="true"/);
    expect(html).not.toContain('ピアノロールに音を置いてみよう');
  });
});

const initialState = useStore.getState();

/** Restore the starter project in C major with an empty chord track. */
function resetToEmptyChordProject(): void {
  useStore.setState({
    project: { ...initialState.project, key: 'C', scale: 'major', chordTrack: [] },
    editor: initialState.editor,
  });
}

function note(id: string, pitch: number, velocity: number): NoteEvent {
  return { id, pitch, velocity, startBeat: 0, durationBeats: 1 };
}

/** Put `notes` into the first MIDI clip and select `selectedIds` there. */
function selectNotes(notes: NoteEvent[], selectedIds = notes.map((n) => n.id)): void {
  useStore.setState((s) => {
    const project = structuredClone(s.project);
    const clip = project.tracks.flatMap((t) => t.clips).find((c) => c.type === 'midi');
    if (!clip) throw new Error('MIDI クリップがありません');
    clip.notes = notes;
    return {
      project,
      editor: {
        ...s.editor,
        selectedChordId: null,
        selectedClipId: clip.id,
        selectedNoteIds: selectedIds,
      },
    };
  });
}

function renderInspector() {
  return render(<InspectorPanel activeTab="inspector" onTabChange={() => undefined} />);
}

/** Text of the value cell next to a `.kv` label. */
function valueOf(label: string): string | null | undefined {
  return screen.getByText(label, { selector: '.kv > span' }).nextElementSibling?.textContent;
}

describe('InspectorPanel note selection', () => {
  beforeEach(resetToEmptyChordProject);
  afterEach(() => cleanup());

  it('keeps the single note inspector when one note is selected', () => {
    selectNotes([note('a', 60, 96), note('b', 67, 40)], ['a']);
    renderInspector();

    expect(screen.getByText('C4', { selector: '.chord-headline' })).toBeTruthy();
    expect(valueOf('強さ')).toBe('96');
    expect(valueOf('スケール')).toBe('内（自然な音）');
    expect(screen.queryByText(/音を選択中/)).toBeNull();
  });

  it('shows one pitch and one velocity when all selected notes match', () => {
    selectNotes([note('a', 60, 96), note('b', 60, 96)]);
    renderInspector();

    expect(screen.getByText('2 音を選択中')).toBeTruthy();
    expect(valueOf('音域')).toBe('C4（同音高）');
    expect(valueOf('強さ')).toBe('96');
    expect(valueOf('スケール')).toBe('2 / 2 音がスケール内');
    expect(screen.queryByText(/外れた音は/)).toBeNull();
  });

  it('marks mixed velocity and counts out-of-scale notes with a neutral hint', () => {
    // Selection order is deliberately not pitch order.
    selectNotes([note('a', 67, 110), note('b', 60, 60), note('c', 66, 90)]);
    renderInspector();

    expect(screen.getByText('3 音を選択中')).toBeTruthy();
    expect(valueOf('音域')).toBe('C4 〜 G4');
    expect(valueOf('強さ')).toBe('60 〜 110（混在）');
    expect(valueOf('スケール')).toBe('2 / 3 音がスケール内');
    expect(screen.getByText('外れた音は経過音や色付けとして使えます')).toBeTruthy();
  });

  it('ignores selected ids that are not in the selected clip', () => {
    selectNotes([note('a', 60, 96), note('b', 67, 96)], ['a', 'missing']);
    renderInspector();

    expect(screen.getByText('C4', { selector: '.chord-headline' })).toBeTruthy();
    expect(screen.queryByText(/音を選択中/)).toBeNull();
  });
});

describe('InspectorPanel next chord candidates', () => {
  const chord: ChordEvent = {
    id: 'c1', symbol: 'C', startBeat: 0, durationBeats: 4, root: 'C', quality: 'major', notes: [0, 4, 7],
  };
  const [first, second] = suggestNextChords({ key: 'C', scale: 'major', currentProgression: ['C'] });
  if (!first || !second) throw new Error('次コード候補が 2 件必要です');

  beforeEach(() => {
    previewMock.previewChord.mockClear();
    resetToEmptyChordProject();
    useStore.setState((s) => ({
      project: { ...s.project, chordTrack: [chord] },
      editor: { ...s.editor, selectedChordId: chord.id },
    }));
  });
  afterEach(() => cleanup());

  const reason = () => document.querySelector('.inspector-next__reason')?.textContent;

  it('switches the reason to the focused or hovered candidate', () => {
    expect(first.reason).not.toBe(second.reason);
    renderInspector();
    expect(reason()).toBe(first.reason);

    fireEvent.focus(screen.getByRole('button', { name: `${second.symbol} を試聴` }));
    expect(reason()).toBe(second.reason);

    fireEvent.focus(screen.getByRole('button', { name: `${first.symbol} を第2小節に追加` }));
    expect(reason()).toBe(first.reason);

    fireEvent.mouseEnter(
      screen.getByRole('button', { name: `${second.symbol} を第2小節に追加` }),
    );
    expect(reason()).toBe(second.reason);
  });

  it('auditions a candidate without changing the project', () => {
    renderInspector();
    const before = useStore.getState().project;

    fireEvent.click(screen.getByRole('button', { name: `${second.symbol} を試聴` }));

    expect(previewMock.previewChord).toHaveBeenCalledTimes(1);
    expect(previewMock.previewChord).toHaveBeenCalledWith(
      before,
      expect.objectContaining({ symbol: second.symbol }),
    );
    expect(useStore.getState().project).toBe(before);
  });

  it('adds the candidate to the next empty bar from the chord button', () => {
    renderInspector();

    fireEvent.click(screen.getByRole('button', { name: `${second.symbol} を第2小節に追加` }));

    expect(useStore.getState().project.chordTrack.map((c) => c.symbol)).toEqual(['C', second.symbol]);
    expect(previewMock.previewChord).not.toHaveBeenCalled();
  });
});
