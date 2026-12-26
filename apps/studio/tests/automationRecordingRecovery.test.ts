import { describe, expect, it, vi } from 'vitest';
import type { AutomationRecordingGraphBridge } from '../src/audio/automationRecording';
import { MemoryProjectRepository } from '@cts/project-persistence';
import { createStudioStore } from '../src/state/store';

function graphBridge(): AutomationRecordingGraphBridge {
  return {
    beginOverride: vi.fn(),
    updateOverride: vi.fn(),
    releaseTouchOverride: vi.fn(),
    resumeOverride: vi.fn(),
  };
}

describe('automation recording recovery', () => {
  it('falls Write back to Touch inside the successful pass transaction', () => {
    const store = createStudioStore(new MemoryProjectRepository());
    const track = store
      .getState()
      .project.tracks.find((candidate) => candidate.type !== 'master');
    if (!track) throw new Error('non-Master Track fixture missing');

    expect(store.getState().setTrackAutomationMode(track.id, 'write')).toBe(true);
    store.getState().play();
    const requestId = store.getState().transport.playbackRequestId;
    let beat = 1;
    expect(store.getState().attachAutomationPlaybackRuntime(
      requestId,
      () => beat,
      graphBridge(),
    )).toBe(true);
    store.getState().confirmPlaybackStarted(requestId);

    beat = 2;
    store.getState().stop();

    expect(store.getState().project.automationLanes).toHaveLength(2);
    expect(store.getState().automationRecording).toMatchObject({
      passActive: false,
      trackModes: { [track.id]: 'touch' },
    });
  });

  it('can discard a rejected pass and stop without publishing partial points', () => {
    const store = createStudioStore(new MemoryProjectRepository());
    const track = store
      .getState()
      .project.tracks.find((candidate) => candidate.type !== 'master');
    if (!track) throw new Error('non-Master Track fixture missing');

    expect(store.getState().setTrackAutomationMode(track.id, 'write')).toBe(true);
    store.getState().play();
    const requestId = store.getState().transport.playbackRequestId;
    let beat = 1;
    expect(store.getState().attachAutomationPlaybackRuntime(
      requestId,
      () => beat,
      graphBridge(),
    )).toBe(true);
    store.getState().confirmPlaybackStarted(requestId);
    const projectBefore = store.getState().project;
    const pastBefore = store.getState().past;
    const revisionBefore = store.getState().saveState.revision;

    beat = 2;
    store.setState({ projectOperationBusy: true });
    store.getState().stop();
    expect(store.getState().automationRecording).toMatchObject({
      passActive: true,
      status: { code: 'commit-rejected' },
    });
    expect(store.getState().transport.phase).toBe('playing');

    expect(store.getState().cancelAutomationRecording()).toBe(true);
    store.getState().stop();

    expect(store.getState().automationRecording).toMatchObject({
      passActive: false,
      ownership: null,
      status: null,
      trackModes: { [track.id]: 'touch' },
    });
    expect(store.getState().transport.phase).toBe('stopped');
    expect(store.getState().project).toBe(projectBefore);
    expect(store.getState().project.automationLanes).toEqual([]);
    expect(store.getState().past).toBe(pastBefore);
    expect(store.getState().saveState.revision).toBe(revisionBefore);
  });
});


it('rejects a stale source at wrap before saving and retries at the original boundary', () => {
  const store = createStudioStore(new MemoryProjectRepository());
  const state = store.getState;
  const trackId = state().project.tracks[0]!.id;
  const target = { type: 'track-volume', trackId } as const;
  state().setLoopRange(1, 4);
  state().setTrackAutomationMode(trackId, 'touch');
  state().play();
  const request = state().transport.playbackRequestId;
  let beat = 2;
  state().attachAutomationPlaybackRuntime(request, () => beat, graphBridge());
  state().confirmPlaybackStarted(request);
  state().beginAutomationGesture(target, 0.4);
  const before = state();
  const title = before.project.title;
  before.project.title = title + '!';
  beat = 4;
  expect(state().advanceAutomationRecordingCycle(request)).toBe(false);
  expect(state().automationRecording.status?.code).toBe('stale-project');
  expect(state().saveState).toBe(before.saveState);
  expect(state().past).toBe(before.past);
  before.project.title = title;
  beat = 9;
  state().stop();
  expect(state().project.automationLanes[0]?.points.at(-1)?.beat).toBe(4);
  expect(state().saveState.revision).toBe(before.saveState.revision + 1);
});
