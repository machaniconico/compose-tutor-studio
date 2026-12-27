import {
  createMidiClip,
  createTrack,
  decodeProjectJson,
  deserializeProject,
  MAX_EVENTS_PER_CLIP,
  MAX_PROJECT_STRING_LENGTH,
  serializeProject,
  type Project,
  type Track,
} from '@cts/project-model';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildScheduleEvents } from '../src/audio/events';
import { buildWavScheduleEvents } from '../src/audio/wav';
import { installLocalStorage } from './localStorageStub';

let useStore: typeof import('../src/state/store')['useStore'];
let commands: typeof import('../src/state/trackActions');

beforeAll(async () => {
  installLocalStorage();
  ({ useStore } = await import('../src/state/store'));
  commands = await import('../src/state/trackActions');
});

beforeEach(async () => {
  await useStore.getState().flushPendingSave();
  installLocalStorage();
  expect(await useStore.getState().createNewProject('トラック管理の検証')).toBe(true);
});

function instrument(project: Project, name: string): Track {
  const track = createTrack(name, 'instrument', { type: 'synth', preset: 'basic' });
  track.clips.push(createMidiClip(track.id, 0, project.lengthBeats));
  return track;
}

function appendInstruments(project: Project, tracks: Track[]): Project {
  return {
    ...project,
    tracks: [...project.tracks.slice(0, -1), ...tracks, ...project.tracks.slice(-1)],
    audioRouting: {
      ...project.audioRouting,
      outputs: [
        ...project.audioRouting.outputs,
        ...tracks.map((track) => ({ sourceTrackId: track.id, destination: { type: 'master' as const } })),
      ],
    },
  };
}

function expectStoreUnchanged(before: ReturnType<typeof useStore.getState>, json: string): void {
  const after = useStore.getState();
  expect(after.project).toBe(before.project);
  expect(serializeProject(after.project)).toBe(json);
  expect(after.past).toBe(before.past);
  expect(after.future).toBe(before.future);
  expect(after.saveState.revision).toBe(before.saveState.revision);
}

describe('Batch 3 track management verification gate', () => {
  it.each(['add', 'duplicate'] as const)('%s accepts track 128 and atomically refuses track 129', (kind) => {
    const state = useStore.getState();
    const tracks = Array.from({ length: 127 - state.project.tracks.length }, (_, index) =>
      instrument(state.project, `Extra ${index + 1}`));
    const source = tracks[0]!;
    expect(state.applyProjectChange((project) => appendInstruments(project, tracks))).toBe(true);
    const before = useStore.getState();
    expect(before.project.tracks).toHaveLength(127);

    const command = () => kind === 'add'
      ? commands.addStudioTrack({ kind: 'instrument', name: 'New instrument' })
      : commands.duplicateStudioTrack(source.id);
    const accepted = command();
    expect(accepted).toMatchObject({ ok: true, changed: true });

    const atLimit = useStore.getState();
    expect(atLimit.project.tracks).toHaveLength(128);
    expect(atLimit.past).toEqual([...before.past, before.project]);
    const json = serializeProject(atLimit.project);

    expect(command()).toEqual({ ok: false, code: 'track-limit' });
    expectStoreUnchanged(atLimit, json);
  });

  it.each(['string', 'events'] as const)('rejects only the invalid %s candidate at the codec and store', (kind) => {
    const before = useStore.getState();
    const json = serializeProject(before.project);
    expect(decodeProjectJson(json)).toMatchObject({ ok: true, sourceSchemaVersion: 14, migrated: false });

    const candidate = structuredClone(before.project);
    const issue = kind === 'string'
      ? { path: 'title', message: `string exceeds ${MAX_PROJECT_STRING_LENGTH} characters` }
      : { path: 'tracks[0].clips[0].notes', message: `notes must contain at most ${MAX_EVENTS_PER_CLIP} items` };
    if (kind === 'string') {
      candidate.title = 'あ'.repeat(MAX_PROJECT_STRING_LENGTH + 1);
    } else {
      candidate.tracks[0]!.clips[0]!.notes = Array.from({ length: MAX_EVENTS_PER_CLIP + 1 }, (_, index) => ({
        id: `candidate-note-${index}`,
        pitch: 60,
        startBeat: 0,
        durationBeats: 1,
        velocity: 80,
      }));
    }

    expect(decodeProjectJson(JSON.stringify(candidate))).toMatchObject({
      ok: false,
      error: { code: 'invalid-project', issues: [expect.objectContaining(issue)] },
    });
    expect(before.applyProjectChange(() => candidate)).toBe(false);
    expectStoreUnchanged(before, json);
  });

  it.each([
    { command: 'add', stops: true, run: () => commands.addStudioTrack({ kind: 'instrument', name: 'New instrument' }) },
    { command: 'duplicate', stops: true, run: (id: string) => commands.duplicateStudioTrack(id) },
    { command: 'reorder', stops: true, run: (id: string) => commands.moveStudioTrack(id, 'up') },
    { command: 'delete', stops: true, run: (id: string) => commands.deleteStudioTrack(id) },
    { command: 'rename', stops: false, run: (id: string) => commands.renameStudioTrack(id, 'Renamed instrument') },
    { command: 'change preset', stops: true, run: (id: string) => commands.setStudioTrackPreset(id, 'brightLead') },
  ])('$command reports playbackStopped=$stops for an active generation', ({ stops, run }) => {
    const track = instrument(useStore.getState().project, 'Editable instrument');
    expect(useStore.getState().applyProjectChange((project) => appendInstruments(project, [track]))).toBe(true);
    const state = useStore.getState();
    state.setPosition(6.25);
    state.play();
    state.confirmPlaybackStarted(useStore.getState().transport.playbackRequestId);
    const active = useStore.getState().transport;
    expect(active).toMatchObject({ phase: 'playing', isPlaying: true, positionBeat: 6.25 });

    expect(run(track.id)).toMatchObject({ ok: true, changed: true, playbackStopped: stops });
    const { transport, past } = useStore.getState();
    expect(past).toHaveLength(state.past.length + 1);
    if (stops) {
      expect(transport).toMatchObject({
        phase: 'stopped',
        isPlaying: false,
        playbackRequestId: active.playbackRequestId + 1,
        positionBeat: 6.25,
      });
    } else {
      expect(transport).toBe(active);
    }
  });

  it.each(['softPad', 'brightPluck', 'warmBass', 'brightLead'])(
    'keeps %s in the live and WAV schedules, project file and one-step Undo',
    (preset) => {
      const { project } = useStore.getState();
      const track = instrument(project, 'Solo');
      track.clips[0]!.notes = [{ id: 'fixture-note', pitch: 60, startBeat: 1, durationBeats: 1, velocity: 90 }];
      expect(useStore.getState().applyProjectChange(() => appendInstruments(project, [track]))).toBe(true);
      const before = useStore.getState();

      expect(commands.setStudioTrackPreset(track.id, preset)).toMatchObject({ ok: true, changed: true });
      const adopted = useStore.getState();
      expect(adopted.past).toEqual([...before.past, before.project]);
      const restored = deserializeProject(serializeProject(adopted.project));
      expect(restored).toEqual(adopted.project);
      const expectedEvents = [{
        beat: 1, payload: { kind: 'note', trackId: track.id, preset, pitch: 60, durationBeats: 1, velocity: 90 },
      }];
      for (const snapshot of [adopted.project, restored]) {
        expect(buildScheduleEvents(snapshot)).toEqual(expectedEvents);
        expect(buildWavScheduleEvents(snapshot)).toEqual(expectedEvents);
      }

      adopted.undo();
      const undone = useStore.getState();
      expect(undone.past).toEqual(before.past);
      expect(undone.project).toEqual({ ...before.project, updatedAt: undone.project.updatedAt });
    },
  );
});
