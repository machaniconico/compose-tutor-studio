// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDefaultProject, createMidiClip } from '@cts/project-model';
import { LessonRunner } from '../src/features/tutorial/LessonRunner';
import { useStore } from '../src/state/store';
import {
  __resetBridgeForTest,
  handleAppEvent,
  startLesson,
} from '../src/state/tutorialBridge';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  __resetBridgeForTest();
});

describe('LessonRunner 3-stage predicate feedback', () => {
  it('renders needs_work, close, and success feedback live for project-predicate steps', () => {
    let p = createDefaultProject({ title: 'Lesson Feedback', bpm: 120, lengthBars: 4 });
    const melodyTrack =
      p.tracks.find((t) => t.name === 'Melody') ?? p.tracks.find((t) => t.type === 'instrument')!;
    p = {
      ...p,
      tracks: p.tracks.map((t) =>
        t.id === melodyTrack.id
          ? { ...t, name: 'Melody', clips: [{ ...createMidiClip(t.id, 0, 16), id: 'm1', notes: [] }] }
          : { ...t, clips: [] },
      ),
    };
    useStore.setState({ project: p });

    startLesson('basic-1', { restart: true });
    handleAppEvent(
      {
        type: 'note.added',
        payload: {
          pitch: 60,
          startBeat: 0,
          durationBeats: 1,
          inScale: true,
          trackId: melodyTrack.id,
          trackName: 'Melody',
        },
      },
      p,
    );

    act(() => {
      root.render(<LessonRunner />);
    });

    // 0 notes -> needs_work ("これから")
    expect(container.textContent).toContain('いまの状態: これから');
    expect(container.querySelector('.lesson-runner__feedback.is-needs_work')).not.toBeNull();

    // 1 note -> close ("もう少し")
    const p1 = {
      ...p,
      tracks: p.tracks.map((t) =>
        t.id === melodyTrack.id
          ? {
              ...t,
              clips: [
                {
                  ...createMidiClip(t.id, 0, 16),
                  id: 'm1',
                  notes: [{ id: 'n1', pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100 }],
                },
              ],
            }
          : t,
      ),
    };
    act(() => {
      useStore.setState({ project: p1 });
    });
    expect(container.textContent).toContain('いまの状態: もう少し');
    expect(container.querySelector('.lesson-runner__feedback.is-close')).not.toBeNull();

    // 2 notes -> success ("達成")
    const p2 = {
      ...p,
      tracks: p.tracks.map((t) =>
        t.id === melodyTrack.id
          ? {
              ...t,
              clips: [
                {
                  ...createMidiClip(t.id, 0, 16),
                  id: 'm1',
                  notes: [
                    { id: 'n1', pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100 },
                    { id: 'n2', pitch: 62, startBeat: 1, durationBeats: 1, velocity: 100 },
                  ],
                },
              ],
            }
          : t,
      ),
    };
    act(() => {
      useStore.setState({ project: p2 });
    });
    expect(container.textContent).toContain('いまの状態: 達成');
    expect(container.querySelector('.lesson-runner__feedback.is-success')).not.toBeNull();
  });
});
