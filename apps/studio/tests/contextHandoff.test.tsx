// @vitest-environment jsdom
// UX-06: コードレーン × インスペクター × アシスタントの文脈連携。
import { Profiler, useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChordEvent, Project } from '@cts/project-model';

const llm = vi.hoisted(() => ({
  status: vi.fn(async () => ({ clis: {}, envKeys: {} })),
  send: vi.fn(),
}));
vi.mock('../src/features/assistant/llmCoachClient', () => ({
  fetchLlmProxyStatus: llm.status,
  sendLlmCoachRequest: llm.send,
}));

import { AssistantPanel } from '../src/features/assistant/AssistantPanel';
import { ChordLane } from '../src/features/chordTrack/ChordLane';
import { InspectorPanel, type RightTab } from '../src/features/inspector/InspectorPanel';
import { buildCoachQuestion } from '../src/features/inspector/coachQuestion';
import { ChordToneDots } from '../src/features/pianoRoll/ChordToneDots';
import { PianoRoll } from '../src/features/pianoRoll/PianoRoll';
import {
  __resetTimelineScrollSyncForTest,
  notifyTimelineScroll,
  registerTimelineScrollPeer,
} from '../src/features/timelineScrollSync';
import {
  clearAssistantHandoff,
  consumeAssistantHandoff,
  dispatchAssistantHandoff,
  peekAssistantHandoff,
} from '../src/state/assistantHandoff';
import { findNextEmptyChordBar, insertSuggestedNextChord } from '../src/state/editorActions';
import { useStore } from '../src/state/store';
import { __resetBridgeForTest, getBridgeSnapshot } from '../src/state/tutorialBridge';
import { installLocalStorage } from './localStorageStub';

const initialState = useStore.getState();

function chord(id: string, symbol: string, startBeat: number, durationBeats = 4): ChordEvent {
  return { id, symbol, startBeat, durationBeats, root: symbol, quality: 'major', notes: [] };
}

function project(chords: ChordEvent[], lengthBars = 4): Project {
  // 起動時のプロジェクトは Chords / Melody / Bass / Drums がそろっている。
  const base = structuredClone(initialState.project);
  const lengthBeats = lengthBars * 4;
  return {
    ...base,
    key: 'C',
    scale: 'major',
    lengthBars,
    lengthBeats,
    chordTrack: chords,
    tracks: base.tracks.map((track) => ({
      ...track,
      // 縮めた曲からはみ出すノートやセクションは検証で拒否されるので空にする。
      clips: track.clips.map((clip) => ({
        ...clip,
        lengthBeats,
        ...(clip.notes ? { notes: [] } : {}),
        ...(clip.drumEvents ? { drumEvents: [] } : {}),
      })),
    })),
    sections: [],
  };
}

function activate(chords: ChordEvent[], selectedChordId: string | null = null, lengthBars = 4) {
  useStore.setState({
    project: project(chords, lengthBars),
    editor: { ...initialState.editor, selectedChordId, selectedNoteIds: [], zoomX: 1 },
    transport: { ...initialState.transport, phase: 'stopped', positionBeat: 0 },
    midiRecordingActive: false,
  });
}

const toasts = () => getBridgeSnapshot().toasts;

beforeEach(() => {
  installLocalStorage();
  __resetBridgeForTest();
  __resetTimelineScrollSyncForTest();
  clearAssistantHandoff();
  llm.status.mockClear();
  llm.send.mockClear();
});

afterEach(() => {
  cleanup();
  useStore.setState({ midiRecordingActive: false });
});

describe('findNextEmptyChordBar', () => {
  it('returns the first free bar after the selected chord, skipping occupied ones', () => {
    const chords = [chord('a', 'C', 0), chord('b', 'F', 4)];
    expect(findNextEmptyChordBar(project(chords), 'a')).toEqual({
      bar: 2, startBeat: 8, durationBeats: 4, needsExtendProject: false,
    });
  });

  it('starts at the next bar when the selected chord ends inside a bar', () => {
    const slot = findNextEmptyChordBar(project([chord('a', 'C', 0, 6)]), 'a');
    expect(slot?.bar).toBe(2);
  });

  it('treats a partially covered bar as occupied', () => {
    const chords = [chord('a', 'C', 0), chord('b', 'F', 7, 1)];
    expect(findNextEmptyChordBar(project(chords), 'a')?.bar).toBe(2);
  });

  it('wraps to the beginning when nothing is free after the selection', () => {
    const chords = [chord('a', 'C', 4), chord('b', 'F', 8), chord('c', 'G', 12)];
    expect(findNextEmptyChordBar(project(chords), 'c')?.bar).toBe(0);
  });

  it('extends the song only when every bar is filled', () => {
    const chords = [0, 4, 8, 12].map((beat, i) => chord(`c${i}`, 'C', beat));
    expect(findNextEmptyChordBar(project(chords), 'c0')).toEqual({
      bar: 4, startBeat: 16, durationBeats: 4, needsExtendProject: true,
    });
  });

  it('follows time signature changes', () => {
    const base = project([chord('a', 'C', 0, 3), chord('b', 'F', 3, 3)]);
    const variable: Project = {
      ...base,
      timeSignature: [3, 4],
      lengthBeats: 16,
      timeSignatureMap: [
        { id: 's1', beat: 0, numerator: 3, denominator: 4 },
        { id: 's2', beat: 6, numerator: 5, denominator: 4 },
      ],
    };
    expect(findNextEmptyChordBar(variable, 'a')).toMatchObject({
      bar: 2, startBeat: 6, durationBeats: 5,
    });
  });
});

describe('insertSuggestedNextChord', () => {
  it('writes the chord into the free bar and returns its id', () => {
    activate([chord('a', 'C', 0)], 'a');
    const id = insertSuggestedNextChord('G', 'a');
    const added = useStore.getState().project.chordTrack.find((c) => c.id === id);
    expect(added).toMatchObject({ symbol: 'G', startBeat: 4, durationBeats: 4 });
  });

  it('returns null and changes nothing when the store rejects the edit', () => {
    activate([chord('a', 'C', 0)], 'a');
    useStore.setState({ midiRecordingActive: true });
    const before = useStore.getState().project;
    expect(insertSuggestedNextChord('G', 'a')).toBeNull();
    expect(useStore.getState().project).toBe(before);
  });
});

describe('InspectorPanel context handoff', () => {
  const renderInspector = (onTabChange: (tab: RightTab) => void = () => undefined) =>
    render(<InspectorPanel activeTab="inspector" onTabChange={onTabChange} />);
  const nextButton = () =>
    document.querySelector<HTMLButtonElement>('.inspector-next__btn') as HTMLButtonElement;

  it('shows the target bar and builds the progression bar by bar, keeping focus', () => {
    activate([chord('a', 'C', 0)], 'a');
    renderInspector();
    expect(screen.getByText('追加先: 第2小節')).toBeTruthy();

    fireEvent.click(nextButton());
    expect(screen.getByText('追加先: 第3小節')).toBeTruthy();
    expect(document.activeElement).toBe(nextButton());

    fireEvent.click(nextButton());
    const state = useStore.getState();
    expect(state.project.chordTrack.map((c) => c.startBeat)).toEqual([0, 4, 8]);
    expect(state.editor.selectedChordId).toBe(state.project.chordTrack[2]?.id);
  });

  it('reports a rejected add with an error toast', () => {
    activate([chord('a', 'C', 0)], 'a');
    renderInspector();
    useStore.setState({ midiRecordingActive: true });
    fireEvent.click(nextButton());
    expect(useStore.getState().project.chordTrack).toHaveLength(1);
    expect(toasts().map((t) => t.kind)).toEqual(['error']);
  });

  it('hands the accompaniment request over and switches to the assistant', () => {
    activate([chord('a', 'C', 0)], 'a');
    const onTabChange = vi.fn();
    renderInspector(onTabChange);
    fireEvent.click(screen.getByRole('button', { name: 'この進行でおまかせ伴奏を作る →' }));
    expect(onTabChange).toHaveBeenCalledWith('assistant');
    expect(peekAssistantHandoff()?.kind).toBe('auto-accompaniment');
  });

  it('hands over a question with the key, progression and chord', () => {
    activate([chord('a', 'C', 0), chord('b', 'G', 4)], 'b');
    renderInspector();
    fireEvent.click(screen.getByRole('button', { name: 'なぜこの響きになるかコーチに聞く →' }));
    const intent = consumeAssistantHandoff('llm-coach');
    expect(intent?.question).toContain('キーC メジャー');
    expect(intent?.question).toContain('C → G');
    expect(intent?.question).toContain('G（V）');
    expect(llm.send).not.toHaveBeenCalled();
  });

  it('includes selected notes and trims long progressions around the chord', () => {
    const chords = Array.from({ length: 40 }, (_, i) => chord(`c${i}`, i === 30 ? 'G' : 'C', i * 4));
    const question = buildCoachQuestion(project(chords, 40), chords[30] as ChordEvent, 'V', [60, 64]);
    expect(question).toContain('選択中のノート: C4 E4');
    expect(question).toContain('「… → ');
    expect(question.split(' → ').length).toBeLessThanOrEqual(18);
    expect(question).toContain('G（V）');
  });

  it('drops an unconsumed request when another tab is opened', () => {
    activate([chord('a', 'C', 0)], 'a');
    const view = render(<InspectorPanel activeTab="assistant" onTabChange={() => undefined} />);
    act(() => dispatchAssistantHandoff({ kind: 'llm-coach', question: 'q', timestamp: 1 }));
    clearAssistantHandoff();
    act(() => dispatchAssistantHandoff({ kind: 'auto-accompaniment', timestamp: 2 }));
    view.rerender(<InspectorPanel activeTab="tutorial" onTabChange={() => undefined} />);
    expect(peekAssistantHandoff()).toBeNull();
  });

  it('delivers the request to the lazily loaded assistant', async () => {
    activate([chord('a', 'C', 0)], 'a');
    function Host() {
      const [tab, setTab] = useState<RightTab>('inspector');
      return <InspectorPanel activeTab={tab} onTabChange={setTab} />;
    }
    render(<Host />);
    fireEvent.click(screen.getByRole('button', { name: 'なぜこの響きになるかコーチに聞く →' }));
    const textarea = await screen.findByRole<HTMLTextAreaElement>(
      'textbox', { name: 'コーチへの質問' }, { timeout: 10_000 },
    );
    await waitFor(() => expect(textarea.value).toContain('なぜこの響きになる'));
    expect(document.activeElement).toBe(textarea);
    expect(peekAssistantHandoff()).toBeNull();
  });
});

describe('AssistantPanel receiving a handoff', () => {
  it('opens the coach with a draft, without consent or sending', async () => {
    activate([chord('a', 'C', 0)]);
    dispatchAssistantHandoff({ kind: 'llm-coach', question: '下書きの質問', timestamp: 1 });
    render(<AssistantPanel />);

    const details = document.querySelector<HTMLDetailsElement>('.llm-coach');
    expect(details?.open).toBe(true);
    const textarea = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'コーチへの質問' });
    expect(textarea.value).toBe('下書きの質問');
    expect(document.activeElement).toBe(textarea);
    expect(document.querySelector('.llm-coach__reply')).toBeNull();
    await waitFor(() => expect(llm.status).toHaveBeenCalled());

    fireEvent.change(screen.getByRole('combobox', { name: 'LLMプロバイダ' }), {
      target: { value: 'openai' },
    });
    expect(screen.getByRole<HTMLInputElement>('checkbox', { name: /同意する/ }).checked).toBe(false);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'AI コーチに相談する' }).disabled).toBe(true);
    expect(llm.send).not.toHaveBeenCalled();
  });

  it('withdraws consent already given when a new question arrives', () => {
    activate([chord('a', 'C', 0)]);
    render(<AssistantPanel />);
    fireEvent.change(screen.getByRole('combobox', { name: 'LLMプロバイダ', hidden: true }), {
      target: { value: 'openai' },
    });
    const consent = () =>
      screen.getByRole<HTMLInputElement>('checkbox', { name: /同意する/, hidden: true });
    fireEvent.click(consent());
    expect(consent().checked).toBe(true);

    act(() => dispatchAssistantHandoff({ kind: 'llm-coach', question: '次の質問', timestamp: 2 }));
    expect(consent().checked).toBe(false);
    expect(llm.send).not.toHaveBeenCalled();
  });

  it('highlights the accompaniment section without generating anything', () => {
    activate([chord('a', 'C', 0)]);
    const before = useStore.getState().project;
    dispatchAssistantHandoff({ kind: 'auto-accompaniment', timestamp: 1 });
    render(<AssistantPanel />);

    const target = document.querySelector('[data-quick-target="auto-accompaniment"]');
    expect(target?.classList.contains('is-quick-highlighted')).toBe(true);
    expect(target?.contains(document.activeElement)).toBe(true);
    expect(useStore.getState().project).toBe(before);
    expect(peekAssistantHandoff()).toBeNull();
  });

  it.each([
    'ベースを自動生成する',
    '定番進行（I–V–vi–IV）を置く',
  ])('does not report success when the store rejects "%s"', (label) => {
    activate(label.startsWith('ベース') ? [chord('a', 'C', 0)] : []);
    render(<AssistantPanel />);
    useStore.setState({ midiRecordingActive: true });
    fireEvent.click(screen.getByRole('button', { name: label }));
    expect(toasts().map((t) => t.kind)).toEqual(['error']);
  });

  it('generates bass from the coach action', () => {
    activate([chord('a', 'C', 0)]);
    render(<AssistantPanel />);
    fireEvent.click(screen.getByRole('button', { name: 'ベースを自動生成する' }));
    expect(toasts().map((t) => t.kind)).toEqual(['success']);
  });
});

describe('ChordToneDots', () => {
  const rows = Array.from({ length: 12 }, (_, i) => 71 - i);
  const dots = () =>
    Array.from(document.querySelectorAll('.piano-key__chord-dot'), (dot) => ({
      midi: Number(dot.getAttribute('data-midi')),
      root: dot.classList.contains('is-root'),
      hidden: dot.getAttribute('aria-hidden'),
    }));

  it('marks the root and chord tones of the selected chord', () => {
    activate([chord('a', 'G', 0)], 'a');
    render(<ChordToneDots rows={rows} rowHeight={20} />);
    expect(dots()).toEqual([
      { midi: 71, root: false, hidden: 'true' },
      { midi: 67, root: true, hidden: 'true' },
      { midi: 62, root: false, hidden: 'true' },
    ]);
  });

  it('prefers the playing chord and re-renders only when the chord changes', () => {
    activate([chord('a', 'C', 0), chord('b', 'F', 4)], 'b');
    const onRender = vi.fn();
    render(
      <Profiler id="dots" onRender={onRender}>
        <ChordToneDots rows={rows} rowHeight={20} />
      </Profiler>,
    );
    const at = (positionBeat: number) =>
      act(() => useStore.setState((s) => ({
        transport: { ...s.transport, phase: 'playing', positionBeat },
      })));
    const rootMidi = () => dots().find((dot) => dot.root)?.midi;

    at(0);
    expect(rootMidi()).toBe(60);
    const rendered = onRender.mock.calls.length;
    at(1);
    at(2.5);
    at(3.9);
    expect(onRender.mock.calls.length).toBe(rendered);
    at(4);
    expect(rootMidi()).toBe(65);
  });

  it('shows nothing while playing over a bar without a chord, even with one selected', () => {
    activate([chord('a', 'C', 0)], 'a');
    useStore.setState((s) => ({
      transport: { ...s.transport, phase: 'playing', positionBeat: 4 },
    }));
    render(<ChordToneDots rows={rows} rowHeight={20} />);
    expect(dots()).toEqual([]);
  });

  it('shows nothing without an active chord', () => {
    activate([chord('a', 'C', 0)]);
    render(<ChordToneDots rows={rows} rowHeight={20} />);
    expect(dots()).toEqual([]);
  });
});

describe('timeline scroll sync', () => {
  /** ブラウザと同じく可動域へ丸める要素。 */
  function scroller(max = 10_000) {
    let left = 0;
    let writes = 0;
    return {
      get scrollLeft() { return left; },
      set scrollLeft(value: number) { writes += 1; left = Math.min(max, Math.max(0, value)); },
      get writes() { return writes; },
    };
  }

  it('aligns by song beat across different origins without ping-pong', () => {
    const lane = scroller();
    const roll = scroller();
    registerTimelineScrollPeer('lane', { element: lane, pxPerBeat: 28 });
    registerTimelineScrollPeer('roll', { element: roll, pxPerBeat: 28, originBeat: 8 });

    lane.scrollLeft = 16 * 28;
    notifyTimelineScroll('lane');
    expect(roll.scrollLeft).toBe(8 * 28);

    const writes = lane.writes;
    notifyTimelineScroll('roll'); // 反響
    expect(lane.writes).toBe(writes);
  });

  it('does not pull the lane back when a clamped peer only scrolls vertically', () => {
    const lane = scroller();
    const roll = scroller(100);
    registerTimelineScrollPeer('lane', { element: lane, pxPerBeat: 28 });
    registerTimelineScrollPeer('roll', { element: roll, pxPerBeat: 28 });
    lane.scrollLeft = 900;
    notifyTimelineScroll('lane');
    expect(roll.scrollLeft).toBe(100);
    notifyTimelineScroll('roll');
    expect(lane.scrollLeft).toBe(900);
  });

  it('ignores differences of 1px or less and adopts the position on register', () => {
    const lane = scroller();
    registerTimelineScrollPeer('lane', { element: lane, pxPerBeat: 28 });
    lane.scrollLeft = 1;
    notifyTimelineScroll('lane');
    const early = scroller();
    registerTimelineScrollPeer('early', { element: early, pxPerBeat: 28 });
    expect(early.writes).toBe(0);

    lane.scrollLeft = 280;
    notifyTimelineScroll('lane');
    const zoomed = scroller();
    registerTimelineScrollPeer('zoomed', { element: zoomed, pxPerBeat: 56 });
    expect(zoomed.scrollLeft).toBe(560);
  });
});

describe('ChordLane scroll on selection', () => {
  it('slides just enough to show the selected chord and syncs the other view', () => {
    activate([chord('a', 'C', 0), chord('b', 'G', 28)], null, 8);
    render(<ChordLane />);
    const scroll = document.querySelector<HTMLDivElement>('.chord-lane__scroll') as HTMLDivElement;
    let left = 0;
    Object.defineProperty(scroll, 'clientWidth', { configurable: true, value: 300 });
    Object.defineProperty(scroll, 'scrollLeft', {
      configurable: true,
      get: () => left,
      set: (value: number) => { left = value; },
    });
    const roll = { scrollLeft: 0 };
    registerTimelineScrollPeer('piano-roll', { element: roll, pxPerBeat: 28 });

    act(() => useStore.getState().selectChord('b'));
    expect(left).toBe(32 * 28 - 300);
    expect(roll.scrollLeft).toBe(left);

    act(() => useStore.getState().selectChord('a'));
    expect(left).toBe(0);
    expect(roll.scrollLeft).toBe(0);
  });
});

describe('PianoRoll wiring', () => {
  it('draws the dots on the keyboard and syncs scrolling from the clip start', () => {
    activate([chord('a', 'C', 0)], 'a', 8);
    const state = useStore.getState();
    const track = state.project.tracks.find((t) => t.clips.some((c) => c.type === 'midi'));
    const clip = track?.clips.find((c) => c.type === 'midi');
    if (!track || !clip) throw new Error('MIDI クリップが必要です');
    useStore.setState({
      project: {
        ...state.project,
        tracks: state.project.tracks.map((t) => ({
          ...t,
          clips: t.clips.map((c) => (c.id === clip.id ? { ...c, startBeat: 8, lengthBeats: 8 } : c)),
        })),
      },
      editor: { ...state.editor, selectedTrackId: track.id, selectedClipId: clip.id },
    });
    const lane = { scrollLeft: 0 };
    registerTimelineScrollPeer('chord-lane', { element: lane, pxPerBeat: 28 });
    render(<PianoRoll />);

    expect(document.querySelector('.pr__keyboard .piano-key__chord-dot.is-root')).toBeTruthy();

    const scroll = document.querySelector<HTMLDivElement>('.pr__scroll') as HTMLDivElement;
    let left = 0;
    Object.defineProperty(scroll, 'scrollLeft', {
      configurable: true,
      get: () => left,
      set: (value: number) => { left = value; },
    });
    left = 56;
    fireEvent.scroll(scroll);
    expect(lane.scrollLeft).toBe(8 * 28 + 56);
  });
});
