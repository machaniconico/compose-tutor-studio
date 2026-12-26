import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AutomationLane, Project } from '@cts/project-model';
import { installLocalStorage } from './localStorageStub';

let useStore: typeof import('../src/state/store')['useStore'];
let automationActions: typeof import('../src/state/automationActions');

beforeAll(async () => {
  installLocalStorage();
  ({ useStore } = await import('../src/state/store'));
  automationActions = await import('../src/state/automationActions');
});

beforeEach(async () => {
  await useStore.getState().flushPendingSave();
  installLocalStorage();
  useStore.setState({ projectOperationBusy: false });
  expect(await useStore.getState().createNewProject('オートメーション検証')).toBe(true);
});

function firstEditableTrackId(): string {
  const track = useStore.getState().project.tracks.find(
    (candidate) => candidate.type !== 'master',
  );
  if (!track) throw new Error('editable track fixture missing');
  return track.id;
}

function volumeLane(): AutomationLane {
  const lane = useStore.getState().project.automationLanes.find(
    (candidate) => candidate.target.type === 'track-volume',
  );
  if (!lane) throw new Error('volume lane fixture missing');
  return lane;
}

function addVolumePoint(beat = 2, value = 0.75) {
  return automationActions.addStudioAutomationPoint(
    { type: 'track-volume', trackId: firstEditableTrackId() },
    { beat, value, interpolation: 'linear' },
  );
}

function startPlayback(): number {
  useStore.getState().play();
  const requestId = useStore.getState().transport.playbackRequestId;
  useStore.getState().confirmPlaybackStarted(requestId);
  return requestId;
}

function expectMutationStateUnchanged(
  before: ReturnType<typeof useStore.getState>,
): void {
  const after = useStore.getState();
  expect(after.project).toBe(before.project);
  expect(after.past).toBe(before.past);
  expect(after.future).toBe(before.future);
  expect(after.saveState).toBe(before.saveState);
  expect(after.transport).toBe(before.transport);
}

function expectProjectRestoredAfterUndo(expected: Project): void {
  const restored = useStore.getState().project;
  expect(restored.automationLanes).toBe(expected.automationLanes);
  expect({ ...restored, updatedAt: expected.updatedAt }).toEqual(expected);
}

describe('studio automation commands', () => {
  it('adds and clears a lane as one undoable saved project change each', () => {
    const before = useStore.getState();
    const added = addVolumePoint();

    expect(added).toMatchObject({
      ok: true,
      changed: true,
      trackId: firstEditableTrackId(),
      playbackStopped: false,
    });
    if (!added.ok || added.pointId === undefined) {
      throw new Error('automation point was not added');
    }
    expect(volumeLane()).toMatchObject({
      id: added.laneId,
      target: { type: 'track-volume', trackId: firstEditableTrackId() },
      points: [{
        id: added.pointId,
        beat: 2,
        value: 0.75,
        interpolation: 'linear',
      }],
    });
    expect(useStore.getState().past).toHaveLength(before.past.length + 1);
    expect(useStore.getState().saveState.revision).toBe(
      before.saveState.revision + 1,
    );

    useStore.getState().undo();
    expect(useStore.getState().project.automationLanes).toEqual([]);
    useStore.getState().redo();
    expect(volumeLane().id).toBe(added.laneId);

    const beforeClear = useStore.getState();
    expect(automationActions.clearStudioAutomationLane(added.laneId)).toMatchObject({
      ok: true,
      changed: true,
    });
    expect(useStore.getState().project.automationLanes).toEqual([]);
    expect(useStore.getState().past).toHaveLength(beforeClear.past.length + 1);
    expect(useStore.getState().saveState.revision).toBe(
      beforeClear.saveState.revision + 1,
    );
  });

  it('keeps a semantic no-op out of history and the save revision', () => {
    const added = addVolumePoint();
    if (!added.ok || added.pointId === undefined) {
      throw new Error('automation point fixture missing');
    }
    const before = useStore.getState();

    expect(automationActions.updateStudioAutomationPoint(
      added.laneId,
      added.pointId,
      { beat: 2, value: 0.75, interpolation: 'linear' },
    )).toMatchObject({
      ok: true,
      changed: false,
      playbackStopped: false,
    });
    expectMutationStateUnchanged(before);
  });

  it('bypasses and restores a lane atomically while preserving every point', () => {
    const added = addVolumePoint();
    if (!added.ok || added.pointId === undefined) {
      throw new Error('automation point fixture missing');
    }
    const beforeBypass = useStore.getState();
    const runtimeStop = vi.fn();
    const requestId = startPlayback();

    expect(automationActions.setStudioAutomationLaneBypassed(
      added.laneId,
      true,
      { stopRuntimePlaybackAudio: runtimeStop },
    )).toMatchObject({
      ok: true,
      changed: true,
      laneId: added.laneId,
      playbackStopped: true,
    });
    expect(volumeLane()).toMatchObject({
      id: added.laneId,
      bypassed: true,
      points: [{
        id: added.pointId,
        beat: 2,
        value: 0.75,
        interpolation: 'linear',
      }],
    });
    expect(runtimeStop).toHaveBeenCalledOnce();
    expect(useStore.getState().transport).toMatchObject({
      phase: 'stopped',
      playbackRequestId: requestId + 1,
    });
    expect(useStore.getState().past).toHaveLength(beforeBypass.past.length + 1);
    expect(useStore.getState().saveState.revision).toBe(
      beforeBypass.saveState.revision + 1,
    );

    useStore.getState().undo();
    expect(volumeLane().bypassed).toBe(false);
    expect(volumeLane().points).toEqual(beforeBypass.project.automationLanes[0]?.points);
    useStore.getState().redo();
    expect(volumeLane().bypassed).toBe(true);
  });

  it('does not stop runtime audio for a bypass no-op or rejected lane', () => {
    const added = addVolumePoint();
    if (!added.ok) throw new Error('automation lane fixture missing');
    const runtimeStop = vi.fn();
    const beforeNoOp = useStore.getState();

    expect(automationActions.setStudioAutomationLaneBypassed(
      added.laneId,
      false,
      { stopRuntimePlaybackAudio: runtimeStop },
    )).toMatchObject({
      ok: true,
      changed: false,
      playbackStopped: false,
    });
    expectMutationStateUnchanged(beforeNoOp);
    expect(runtimeStop).not.toHaveBeenCalled();

    expect(automationActions.setStudioAutomationLaneBypassed(
      'missing-lane',
      true,
      { stopRuntimePlaybackAudio: runtimeStop },
    )).toEqual({ ok: false, code: 'lane-not-found' });
    expectMutationStateUnchanged(beforeNoOp);
    expect(runtimeStop).not.toHaveBeenCalled();
  });

  it('records one update change and one Undo restores its exact prior content', () => {
    const added = addVolumePoint();
    if (!added.ok || added.pointId === undefined) {
      throw new Error('automation point fixture missing');
    }
    const beforeUpdate = useStore.getState();

    expect(automationActions.updateStudioAutomationPoint(
      added.laneId,
      added.pointId,
      { beat: 3, value: 1.25, interpolation: 'hold' },
    )).toMatchObject({
      ok: true,
      changed: true,
      laneId: added.laneId,
      pointId: added.pointId,
    });
    const afterUpdate = useStore.getState();
    expect(afterUpdate.past).toHaveLength(beforeUpdate.past.length + 1);
    expect(afterUpdate.past.at(-1)).toBe(beforeUpdate.project);
    expect(afterUpdate.saveState.revision).toBe(beforeUpdate.saveState.revision + 1);
    expect(volumeLane().points).toEqual([{
      id: added.pointId,
      beat: 3,
      value: 1.25,
      interpolation: 'hold',
    }]);

    useStore.getState().undo();
    expectProjectRestoredAfterUndo(beforeUpdate.project);
  });

  it('records one removal change and one Undo restores its exact prior content', () => {
    const first = addVolumePoint();
    const second = addVolumePoint(4, 1);
    if (
      !first.ok
      || first.pointId === undefined
      || !second.ok
      || second.pointId === undefined
    ) {
      throw new Error('automation point fixtures missing');
    }
    const beforeRemove = useStore.getState();

    expect(automationActions.removeStudioAutomationPoint(
      second.laneId,
      second.pointId,
    )).toMatchObject({
      ok: true,
      changed: true,
      laneId: second.laneId,
      pointId: second.pointId,
    });
    const afterRemove = useStore.getState();
    expect(afterRemove.past).toHaveLength(beforeRemove.past.length + 1);
    expect(afterRemove.past.at(-1)).toBe(beforeRemove.project);
    expect(afterRemove.saveState.revision).toBe(beforeRemove.saveState.revision + 1);
    expect(volumeLane().points.map((point) => point.id)).toEqual([first.pointId]);

    useStore.getState().undo();
    expectProjectRestoredAfterUndo(beforeRemove.project);
  });

  it('stops active playback once when an automation snapshot changes', () => {
    const requestId = startPlayback();
    const added = addVolumePoint();

    expect(added).toMatchObject({
      ok: true,
      changed: true,
      playbackStopped: true,
    });
    expect(useStore.getState().transport).toMatchObject({
      phase: 'stopped',
      playbackRequestId: requestId + 1,
    });
  });

  it('rejects collisions and Master pan without touching state', () => {
    const added = addVolumePoint();
    if (!added.ok || added.pointId === undefined) {
      throw new Error('automation point fixture missing');
    }
    const second = addVolumePoint(4, 1);
    if (!second.ok || second.pointId === undefined) {
      throw new Error('second point fixture missing');
    }
    const beforeCollision = useStore.getState();

    expect(automationActions.updateStudioAutomationPoint(
      second.laneId,
      second.pointId,
      { beat: 2 },
    )).toEqual({ ok: false, code: 'point-beat-conflict' });
    expectMutationStateUnchanged(beforeCollision);

    const master = useStore.getState().project.tracks.find(
      (track) => track.type === 'master',
    );
    if (!master) throw new Error('Master fixture missing');
    const beforeMaster = useStore.getState();
    expect(automationActions.addStudioAutomationPoint(
      { type: 'track-pan', trackId: master.id },
      { beat: 1, value: 0, interpolation: 'hold' },
    )).toEqual({ ok: false, code: 'master-protected' });
    expectMutationStateUnchanged(beforeMaster);
  });

  it('edits effective Master output volume and its Read gate atomically', () => {
    const master = useStore.getState().project.tracks.find(
      (track) => track.type === 'master',
    );
    if (!master) throw new Error('Master fixture missing');

    const added = automationActions.addStudioAutomationPoint(
      { type: 'track-volume', trackId: master.id },
      { beat: 1, value: 0.8, interpolation: 'linear' },
    );
    expect(added).toMatchObject({
      ok: true,
      changed: true,
      trackId: master.id,
    });
    expect(useStore.getState().project.automationLanes).toEqual([
      expect.objectContaining({
        target: { type: 'track-volume', trackId: master.id },
      }),
    ]);

    expect(automationActions.setStudioTrackAutomationReadEnabled(
      master.id,
      false,
    )).toEqual({
      ok: true,
      changed: true,
      trackId: master.id,
      playbackStopped: false,
    });
    expect(
      useStore.getState().project.automationReadState.disabledTrackIds,
    ).toEqual([master.id]);
  });

  it('does not overwrite a project change that wins the snapshot race', () => {
    const before = useStore.getState();
    const originalApplyProjectChange = before.applyProjectChange;
    useStore.setState({
      applyProjectChange: () => {
        expect(originalApplyProjectChange((project) => ({
          ...project,
          title: '先に反映された変更',
        }))).toBe(true);
        return false;
      },
    });

    try {
      expect(addVolumePoint()).toEqual({ ok: false, code: 'commit-rejected' });
      expect(useStore.getState().project.title).toBe('先に反映された変更');
      expect(useStore.getState().project.automationLanes).toEqual([]);
      expect(useStore.getState().past).toHaveLength(before.past.length + 1);
      expect(useStore.getState().saveState.revision).toBe(
        before.saveState.revision + 1,
      );
    } finally {
      useStore.setState({ applyProjectChange: originalApplyProjectChange });
    }
  });

  it('fails compare-and-swap adoption while a project operation is busy', () => {
    const before = useStore.getState();
    useStore.setState({ projectOperationBusy: true });
    try {
      expect(addVolumePoint()).toEqual({ ok: false, code: 'commit-rejected' });
      expect(useStore.getState().project).toBe(before.project);
      expect(useStore.getState().past).toHaveLength(before.past.length);
      expect(useStore.getState().saveState.revision).toBe(before.saveState.revision);
    } finally {
      useStore.setState({ projectOperationBusy: false });
    }
  });

  it('commits Global and Track Read as one CAS/Undo/save and leaves runtime stop to the bridge', () => {
    const trackId = firstEditableTrackId();
    const beforeTrack = useStore.getState();
    const requestId = startPlayback();

    expect(automationActions.setStudioTrackAutomationReadEnabled(
      trackId,
      false,
    )).toEqual({
      ok: true,
      changed: true,
      trackId,
      playbackStopped: true,
    });
    const afterTrack = useStore.getState();
    expect(afterTrack.project.automationReadState.disabledTrackIds).toEqual([trackId]);
    expect(afterTrack.past).toHaveLength(beforeTrack.past.length + 1);
    expect(afterTrack.saveState.revision).toBe(beforeTrack.saveState.revision + 1);
    expect(afterTrack.transport).toMatchObject({
      phase: 'stopped',
      playbackRequestId: requestId + 1,
    });

    const beforeGlobal = useStore.getState();
    expect(automationActions.setStudioGlobalAutomationReadEnabled(false)).toEqual({
      ok: true,
      changed: true,
      playbackStopped: false,
    });
    expect(useStore.getState().project.automationReadState).toEqual({
      globalEnabled: false,
      disabledTrackIds: [trackId],
    });
    expect(useStore.getState().past).toHaveLength(beforeGlobal.past.length + 1);
    expect(useStore.getState().saveState.revision).toBe(
      beforeGlobal.saveState.revision + 1,
    );
    useStore.getState().undo();
    expect(useStore.getState().project.automationReadState.globalEnabled).toBe(true);
  });

  it('rejects a Read CAS that loses the snapshot race without reporting success or stopping audio', () => {
    const trackId = firstEditableTrackId();
    const before = useStore.getState();
    const originalApplyProjectChange = before.applyProjectChange;
    startPlayback();
    const playing = useStore.getState();

    useStore.setState({
      applyProjectChange: (adoptReadChange) => {
        expect(originalApplyProjectChange((project) => ({
          ...project,
          title: '先に反映された変更',
        }))).toBe(true);
        return originalApplyProjectChange(adoptReadChange);
      },
    });

    try {
      expect(automationActions.setStudioTrackAutomationReadEnabled(
        trackId,
        false,
      )).toEqual({ ok: false, code: 'commit-rejected' });
      const after = useStore.getState();
      expect(after.project.title).toBe('先に反映された変更');
      expect(after.project.automationReadState.disabledTrackIds).toEqual([]);
      expect(after.past).toHaveLength(playing.past.length + 1);
      expect(after.saveState.revision).toBe(playing.saveState.revision + 1);
      expect(after.transport).toBe(playing.transport);
    } finally {
      useStore.setState({ applyProjectChange: originalApplyProjectChange });
    }
  });

  it('keeps Read no-ops and missing/secondary-Master/busy requests atomic', () => {
    const initial = useStore.getState();
    expect(automationActions.setStudioGlobalAutomationReadEnabled(true)).toEqual({
      ok: true,
      changed: false,
      playbackStopped: false,
    });
    expectMutationStateUnchanged(initial);

    expect(automationActions.setStudioTrackAutomationReadEnabled(
      'missing',
      false,
    )).toEqual({ ok: false, code: 'track-not-found' });
    const master = initial.project.tracks.find((track) => track.type === 'master')!;
    const secondaryMaster = {
      ...structuredClone(master),
      id: 'secondary-master-read',
      name: 'Secondary Master',
    };
    useStore.setState({
      project: {
        ...initial.project,
        tracks: [...initial.project.tracks, secondaryMaster],
      },
    });
    const beforeSecondaryMaster = useStore.getState();
    expect(automationActions.setStudioTrackAutomationReadEnabled(
      secondaryMaster.id,
      false,
    )).toEqual({ ok: false, code: 'master-protected' });
    expectMutationStateUnchanged(beforeSecondaryMaster);

    useStore.setState({ projectOperationBusy: true });
    try {
      expect(automationActions.setStudioGlobalAutomationReadEnabled(false)).toEqual({
        ok: false,
        code: 'commit-rejected',
      });
      expect(useStore.getState().project).toBe(beforeSecondaryMaster.project);
    } finally {
      useStore.setState({ projectOperationBusy: false });
    }
  });

  it('maps every common correction into plain actionable Japanese', () => {
    expect(
      automationActions.studioAutomationErrorMessage('point-beat-conflict'),
    ).toContain('同じ位置');
    expect(
      automationActions.studioAutomationErrorMessage('invalid-value'),
    ).toContain('音量は0〜200%');
    expect(
      automationActions.studioAutomationErrorMessage('master-protected'),
    ).toContain('先頭のMaster');
    expect(
      automationActions.studioAutomationErrorMessage('commit-rejected'),
    ).toContain('最新の状態');
  });
});

it('trims in one undo, stops playback at the current position and respects busy state', () => {
  addVolumePoint();
  addVolumePoint(4, 1.99);
  const { target } = volumeLane();
  useStore.getState().setPosition(3.5);
  const requestId = startPlayback();
  const before = useStore.getState();
  expect(automationActions.trimStudioAutomationLane(target, 0)).toMatchObject({
    ok: true, changed: false, playbackStopped: false,
  });
  expectMutationStateUnchanged(before);
  expect(automationActions.trimStudioAutomationLane(target, 0.05)).toMatchObject({
    ok: true, changed: true, playbackStopped: true,
  });
  expect(volumeLane().points.map(p => p.value)).toEqual([0.8, 2]);
  expect(useStore.getState().past).toHaveLength(before.past.length + 1);
  expect(useStore.getState().transport).toMatchObject({
    phase: 'stopped', positionBeat: 3.5, playbackRequestId: requestId + 1,
  });
  useStore.getState().undo();
  expectProjectRestoredAfterUndo(before.project);
  useStore.setState({ projectOperationBusy: true });
  const busy = useStore.getState();
  expect(automationActions.trimStudioAutomationLane(target, 0.05))
    .toEqual({ ok: false, code: 'commit-rejected' });
  expectMutationStateUnchanged(busy);
  useStore.setState({ projectOperationBusy: false });
});

it('interrupts once per Master pan point, curve, trim and bypass change', () => {
  const trackId = useStore.getState().project.tracks.find(t => t.type === 'master')!.id;
  const target = { type: 'master-pan', trackId } as const;
  const before = useStore.getState();
  expect(automationActions.addStudioAutomationPoint(target, { value: 2, beat: 0, interpolation: 'hold' }).ok).toBe(false);
  expectMutationStateUnchanged(before);
  startPlayback();
  const added = automationActions.addStudioAutomationPoint(target, { value: -0.5, beat: 0, interpolation: 'linear' });
  if (!added.ok) throw new Error(added.code);
  expect(added.playbackStopped).toBe(true);
  for (const edit of [
    () => automationActions.updateStudioAutomationPoint(added.laneId, added.pointId!, { curve: 0.3 }),
    () => automationActions.trimStudioAutomationLane(target, 0.05),
    () => automationActions.setStudioAutomationLaneBypassed(added.laneId, true),
  ]) {
    startPlayback();
    const count = useStore.getState().past.length;
    expect(edit()).toMatchObject({ ok: true, changed: true, playbackStopped: true });
    expect(useStore.getState().past.length).toBe(count + 1);
  }
});

it('fills once, rejects a competing transaction or automation pass and never punches out', () => {
  const before = useStore.getState();
  const trackId = firstEditableTrackId();
  const fill = () => automationActions.fillStudioAutomationLane({
    target: { trackId, type: 'track-pan' }, startBeat: 1.5, endBeat: 3.25, value: 0.45,
  });
  const token = {};
  expect(before.beginProjectTransaction(token)).toBe(true);
  expect(fill()).toEqual({ ok: false, code: 'commit-rejected' });
  before.cancelProjectTransaction(token);
  expect(fill()).toMatchObject({ ok: true, changed: true });
  const changed = useStore.getState();
  expect(changed.saveState.revision).toBe(before.saveState.revision + 1);
  expect(changed.past).toEqual([before.project]);
  expect(fill()).toMatchObject({ changed: false });
  expectMutationStateUnchanged(changed);
  changed.undo();
  expectProjectRestoredAfterUndo(before.project);
  changed.setTrackAutomationMode(trackId, 'write');
  const request = startPlayback();
  const graph = { beginOverride: vi.fn(), updateOverride: vi.fn(), releaseTouchOverride: vi.fn(), resumeOverride: vi.fn() };
  expect(changed.attachAutomationPlaybackRuntime(request, () => 1, graph)).toBe(true);
  const recording = useStore.getState();
  expect(fill()).toEqual({ ok: false, code: 'commit-rejected' });
  expectMutationStateUnchanged(recording);
  expect(useStore.getState().automationRecording.passActive).toBe(true);
  changed.stop();
});
