import { MemoryProjectRepository } from '@cts/project-persistence';
import { describe, expect, it } from 'vitest';
import { PPQ, type Project } from '@cts/project-model';
import { pasteNotesIntoProject, stepInsertNoteInProject } from '../src/state/noteEditActions';
import { startMidiRecording } from '../src/state/midiRecording';
import { createStudioStore } from '../src/state/store';
import { clock, makeProject, melodyClip, off, on, options, runTake, ticksOf } from './acceptance/p42-helpers';

// 120 bpm: 1 s = 2 beats = 960 ticks. The existing note makes the repeat period 2 beats (960 ticks).
function loopProject(loop: boolean, withNote = true): Project {
  const project = makeProject({ notes: withNote ? [{ pitch: 60, startBeat: 0, durationBeats: 2 }] : [] });
  melodyClip(project).loop = loop;
  return project;
}

const events = [
  on(65, 0.25), off(65, 0.5), // 0.5 .. 1 beat: inside the period
  on(62, 0.5), // 1 .. 3 beats: crosses the period end
  on(64, 1.0), off(64, 1.25), // starts at 2 beats: at the period end
  off(62, 1.5),
];

describe('recording into a looping clip keeps its repeat period', () => {
  it('drops notes at or past the period and shortens notes that cross it', () => {
    const project = loopProject(true);
    const result = runTake(project, options(project), events, 1.5);
    expect(ticksOf(melodyClip(result.project))).toEqual([
      { pitch: 60, startTick: 0, durTick: 960 },
      { pitch: 65, startTick: 240, durTick: 240 },
      { pitch: 62, startTick: 480, durTick: 480 },
    ]);
    expect(result.droppedByReason).toEqual({ 'beyond-loop': 1 });
    expect(result.loopNotice).toContain('繰り返しの長さ(2 拍)を超えた音は入れませんでした');
    expect(result.loopNotice).toContain('先に『繰り返す』を切ってから録音してください');
  });

  it('keeps today\'s behaviour for a non-looping clip', () => {
    const project = loopProject(false);
    const result = runTake(project, options(project), events, 1.5);
    expect(ticksOf(melodyClip(result.project)).map((note) => note.pitch)).toEqual([60, 65, 62, 64]);
    expect(result.droppedCount).toBe(0);
    expect(result.loopNotice).toBeNull();
  });

  it('keeps today\'s behaviour for an empty looping clip', () => {
    const project = loopProject(true, false);
    const result = runTake(project, options(project), events, 1.5);
    expect(ticksOf(melodyClip(result.project)).map((note) => note.pitch)).toEqual([65, 62, 64]);
    expect(result.loopNotice).toBeNull();
  });

  it('shows no notice when every note fits the period', () => {
    const project = loopProject(true);
    const result = runTake(project, options(project), [on(65, 0.25), off(65, 0.5)], 1);
    expect(result.droppedCount).toBe(0);
    expect(result.loopNotice).toBeNull();
  });

  it('commits the trimmed take as one Undo step', async () => {
    const store = createStudioStore(new MemoryProjectRepository(clock));
    expect(await store.getState().replaceProject(loopProject(true))).toBe(true);
    const before = store.getState().project;
    const started = store.getState().startMidiRecording(options(before));
    expect(started.ok).toBe(true);
    for (const event of events) store.getState().feedMidiRecording(event);
    const stopped = store.getState().stopMidiRecording({ timeSec: 1.5 });
    expect(stopped?.ok).toBe(true);
    expect(ticksOf(melodyClip(store.getState().project)).length).toBe(3);
    store.getState().undo();
    expect(melodyClip(store.getState().project).notes).toEqual(melodyClip(before).notes);
  });
});

describe('pencil (addNote) on a looping clip', () => {
  async function storeWith(project: Project) {
    const store = createStudioStore(new MemoryProjectRepository(clock));
    expect(await store.getState().replaceProject(project)).toBe(true);
    return store;
  }
  const note = (startBeat: number, durationBeats: number) => ({ pitch: 64, startBeat, durationBeats, velocity: 90 });

  it('refuses a note that would extend the period, and allows one inside it', async () => {
    const store = await storeWith(loopProject(true));
    const clipId = melodyClip(store.getState().project).id;
    store.getState().addNote(clipId, note(1.5, 1));
    store.getState().addNote(clipId, note(3, 1));
    expect(melodyClip(store.getState().project).notes).toHaveLength(1);
    store.getState().addNote(clipId, note(1, 1));
    expect(melodyClip(store.getState().project).notes).toHaveLength(2);
  });

  it('adds past the end of a non-looping or empty looping clip as before', async () => {
    for (const project of [loopProject(false), loopProject(true, false)]) {
      const store = await storeWith(project);
      const clipId = melodyClip(store.getState().project).id;
      store.getState().addNote(clipId, note(3, 1));
      expect(melodyClip(store.getState().project).notes?.some((item) => item.startBeat === 3)).toBe(true);
    }
  });
});

describe('step input and paste on a looping clip', () => {
  const board = { originTicks: 0, notes: [{ pitch: 62, offsetTicks: 0, durationTicks: PPQ, velocity: 80 }] };
  let ids = 0;
  const nextId = () => `lp${(ids += 1)}`;

  it('step input refuses a note past the period with a reason, and allows one inside', () => {
    const project = loopProject(true);
    const id = melodyClip(project).id;
    const past = stepInsertNoteInProject(project, id, 62, 3 * PPQ, PPQ);
    expect(past.ok).toBe(false);
    expect(past.ok ? '' : past.reason).toContain('ループの長さが変わる');
    expect(stepInsertNoteInProject(project, id, 62, PPQ, PPQ).ok).toBe(true);
  });

  it('paste refuses notes past the period and allows ones inside', () => {
    const project = loopProject(true);
    const id = melodyClip(project).id;
    expect(pasteNotesIntoProject(project, id, board, 3 * PPQ, nextId).ok).toBe(false);
    expect(pasteNotesIntoProject(project, id, board, PPQ, nextId).ok).toBe(true);
  });

  it('non-looping clips accept both past the end of their notes', () => {
    const project = loopProject(false);
    const id = melodyClip(project).id;
    expect(stepInsertNoteInProject(project, id, 62, 3 * PPQ, PPQ).ok).toBe(true);
    expect(pasteNotesIntoProject(project, id, board, 3 * PPQ, nextId).ok).toBe(true);
  });
});

describe('loop period edge cases', () => {
  async function storeWith(project: Project) {
    const store = createStudioStore(new MemoryProjectRepository(clock));
    expect(await store.getState().replaceProject(project)).toBe(true);
    return store;
  }

  it('refuses Replace mode at start on a looping clip with notes, and still allows Overdub', () => {
    const project = loopProject(true);
    const refused = startMidiRecording(project, options(project, { mode: 'replace' }));
    expect(refused.ok).toBe(false);
    expect(refused.ok ? '' : refused.message).toContain('音を重ねる');
    expect(startMidiRecording(project, options(project, { mode: 'overdub' })).ok).toBe(true);
    const plain = loopProject(false);
    expect(startMidiRecording(plain, options(plain, { mode: 'replace' })).ok).toBe(true);
    const empty = loopProject(true, false);
    expect(startMidiRecording(empty, options(empty, { mode: 'replace' })).ok).toBe(true);
  });

  it('shows the notice in the always-mounted notice slot when the take ends after stop(true)', async () => {
    const store = await storeWith(loopProject(true));
    expect(store.getState().startMidiRecording(options(store.getState().project)).ok).toBe(true);
    for (const event of events) store.getState().feedMidiRecording(event);
    store.getState().stop(true);
    expect(store.getState().finalizeMidiRecording()).toBe(true);
    expect(store.getState().persistenceNotice?.message).toContain('繰り返しの長さ(2 拍)を超えた音は入れませんでした');
  });

  it('notifies when clip-end trimming would have cut the same note (clip length = period)', () => {
    const project = makeProject({ clipLengthBeats: 2, notes: [{ pitch: 60, startBeat: 0, durationBeats: 2 }] });
    melodyClip(project).loop = true;
    const result = runTake(project, options(project), [on(62, 0.5), off(62, 1.5)], 1.5);
    expect(result.loopNotice).toContain('繰り返しの長さ(2 拍)');
  });

  it('drops a note that is shorter than one tick after all trimming', () => {
    const period = 1 + 0.75 / 480;
    const project = makeProject({ clipLengthBeats: period, notes: [{ pitch: 60, startBeat: 0, durationBeats: period }] });
    melodyClip(project).loop = true;
    const result = runTake(project, options(project), [on(62, 0.5), off(62, 1.0)], 1.0);
    expect(melodyClip(result.project).notes).toHaveLength(1);
    expect(result.droppedByReason).toEqual({ 'zero-length': 1 });
    expect(result.loopNotice).not.toBeNull();
  });

  it('never lets float rounding grow the period', async () => {
    const period = 1.9999999999999998;
    const project = makeProject({ notes: [{ pitch: 60, startBeat: 0, durationBeats: period }] });
    melodyClip(project).loop = true;
    const take = runTake(project, options(project), [on(62, 0.5), off(62, 1.0)], 1.0);
    for (const note of melodyClip(take.project).notes ?? []) expect(note.startBeat + note.durationBeats).toBeLessThanOrEqual(period);
    const store = await storeWith(project);
    const clipId = melodyClip(store.getState().project).id;
    store.getState().addNote(clipId, { pitch: 64, startBeat: 1, durationBeats: 1, velocity: 90 });
    expect(melodyClip(store.getState().project).notes).toHaveLength(1);
  });
});
