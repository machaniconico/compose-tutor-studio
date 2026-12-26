// @vitest-environment jsdom
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { createEmptyProject, MAX_PROJECT_LENGTH_BARS, type Project } from '@cts/project-model';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SectionChainEditor } from '../src/features/arranger/SectionChainEditor';
import { useStore } from '../src/state/store';

const audio = vi.hoisted(() => ({
  position: null as ((beat: number) => void) | null,
  stop: null as (() => void) | null,
  projectAtStop: null as Project | null,
  start: vi.fn(),
}));

vi.mock('../src/audio/playback', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/audio/playback')>();
  return {
    ...actual,
    startRuntimeAudition: audio.start,
    stopRuntimeAudition: () => audio.stop?.(),
  };
});

function setup(lengthBars = 2) {
  const project = createEmptyProject({ lengthBars, timeSignature: [4, 4] });
  project.id = useStore.getState().project.id;
  project.sections = [
    { id: 'a', name: 'Aメロ', type: 'verse', startBar: 0, lengthBars: lengthBars - 1 },
    { id: 'b', name: 'サビ', type: 'chorus', startBar: lengthBars - 1, lengthBars: 1 },
  ];
  useStore.setState({ project, projectOperationBusy: false, audioRecordingOperationId: null });
  return { project, ...render(<SectionChainEditor sections={project.sections} />) };
}

const add = () => fireEvent.click(screen.getByRole('button', { name: '再生順に追加' }));
const startButton = () => screen.getByRole<HTMLButtonElement>('button', { name: 'この順番で試聴' });
const stopButton = () => screen.getByRole('button', { name: '試聴を停止' });

beforeEach(() => {
  audio.projectAtStop = null;
  audio.start.mockReset().mockImplementation(
    (_project: Project, onPosition: (beat: number) => void, onStop: () => void) => {
      audio.position = onPosition;
      audio.stop = () => {
        audio.projectAtStop = useStore.getState().project;
        audio.position = null;
        audio.stop = null;
        onStop();
      };
      return audio.stop;
    },
  );
});

describe('SectionChainEditor audition', () => {
  it('adds steps, announces their repeats, stops, and stops again before expanding', () => {
    const { project } = setup();
    expect(startButton().disabled).toBe(true);
    expect(screen.getByText('試聴するセクションを再生順に追加してください。')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('追加するセクション'), { target: { value: 'b' } });
    add();
    const first = screen.getByRole('group', { name: '1番目' });
    fireEvent.change(within(first).getByLabelText('繰り返し'), { target: { value: '2' } });
    fireEvent.change(screen.getByLabelText('追加するセクション'), { target: { value: 'a' } });
    add();
    const second = screen.getByRole('group', { name: '2番目' });
    fireEvent.click(startButton());

    act(() => audio.position!(0));
    expect(first.getAttribute('aria-current')).toBe('step');
    const status = screen.getByText('試聴中：1番目「サビ」の 1回目');
    expect(status.getAttribute('aria-live')).toBe('polite');
    act(() => audio.position!(4));
    expect(status.textContent).toBe('試聴中：1番目「サビ」の 2回目');
    act(() => audio.position!(8));
    expect(status.textContent).toBe('試聴中：2番目「Aメロ」の 1回目');
    expect(second.getAttribute('aria-current')).toBe('step');
    expect(first.hasAttribute('aria-current')).toBe(false);

    fireEvent.click(stopButton());
    expect(second.hasAttribute('aria-current')).toBe(false);
    expect(useStore.getState().project).toBe(project);
    fireEvent.click(startButton());
    fireEvent.click(screen.getByRole('button', { name: 'この順番で曲を展開' }));
    expect(audio.stop).toBeNull();
    expect(audio.projectAtStop).toBe(project);
    expect(useStore.getState().project.sections.map(section => section.name)).toEqual(['サビ', 'サビ (2)', 'Aメロ']);
    expect(startButton().disabled).toBe(true);
  });

  it('stops when a repeat changes and when the editor unmounts', () => {
    const { unmount, project } = setup();
    add();
    fireEvent.click(startButton());
    fireEvent.change(screen.getByLabelText('繰り返し'), { target: { value: '2' } });
    expect(audio.stop).toBeNull();
    expect(startButton().disabled).toBe(false);
    fireEvent.click(startButton());
    unmount();
    expect(audio.stop).toBeNull();
    expect(audio.projectAtStop).toBe(project);
  });

  it('shows why audition is unavailable', () => {
    setup(MAX_PROJECT_LENGTH_BARS);
    add();
    fireEvent.change(screen.getByLabelText('繰り返し'), { target: { value: '2' } });
    expect(startButton().disabled).toBe(true);
    expect(screen.getByText(`再生順を ${MAX_PROJECT_LENGTH_BARS} 小節までに減らしてください。`)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('繰り返し'), { target: { value: '1' } });
    act(() => useStore.setState({ projectOperationBusy: true }));
    expect(startButton().disabled).toBe(true);
    expect(screen.getByText('ほかの操作が終わってから試聴してください。')).toBeTruthy();
    act(() => useStore.setState({ projectOperationBusy: false, audioRecordingOperationId: 1 }));
    expect(startButton().disabled).toBe(true);
    expect(screen.getByText('録音を止めてから試聴してください。')).toBeTruthy();
    expect(audio.start).not.toHaveBeenCalled();
  });
});
