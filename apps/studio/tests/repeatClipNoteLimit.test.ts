import {
  midiClipNaturalPatternLength,
  validateProject,
  type NoteEvent,
  type Project,
} from '@cts/project-model';
import { MemoryProjectRepository } from '@cts/project-persistence';
import { describe, expect, it } from 'vitest';
import { buildScheduleEvents, type SchedulePayload } from '../src/audio/events';
import type { ScheduledEvent } from '../src/audio/scheduler';
import { createStudioStore } from '../src/state/store';
import { noteExceedsRepeatLimitReason, repeatPatternLimitBeats } from '../src/state/repeatClipLimit';
import { clock, makeProject, melodyClip, off, on, options, runTake } from './acceptance/p42-helpers';

function eventKey(event: ScheduledEvent): string {
  const payload = event.payload as SchedulePayload;
  if (payload.kind === 'note') {
    return JSON.stringify([
      event.beat,
      'note',
      payload.trackId,
      payload.preset,
      payload.pitch,
      payload.durationBeats,
      payload.velocity,
    ]);
  }
  return JSON.stringify([event.beat, payload]);
}

function multiset(events: readonly ScheduledEvent[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const event of events) {
    const key = eventKey(event);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function scheduleExcludingNoteIds(project: Project, excludedNoteIds: ReadonlySet<string>): Map<string, number> {
  const sources = new Map<object, { clipId: string; noteId: string }>();
  const events = buildScheduleEvents(project, {
    onClipNote: (payload, source) => sources.set(payload, source),
  });
  const kept = events.filter((event) => {
    const source = sources.get(event.payload as object);
    return !source || !excludedNoteIds.has(source.noteId);
  });
  return multiset(kept);
}

function makeLoopingProject(opts?: { loopOnOwner?: boolean; loopOnAlias?: boolean; notes?: NoteEvent[] }): Project {
  const project = makeProject({ clipLengthBeats: 8 });
  const clip = melodyClip(project);
  clip.loop = opts?.loopOnOwner ?? true;
  clip.notes = opts?.notes ?? [
    { id: 'n1', pitch: 60, startBeat: 0, durationBeats: 1, velocity: 90 },
    { id: 'n2', pitch: 64, startBeat: 3, durationBeats: 1, velocity: 90 },
  ];
  if (opts?.loopOnAlias) {
    const melody = project.tracks.find((t) => t.name === 'Melody')!;
    melody.clips.push({
      ...clip,
      id: 'clip-alias',
      startBeat: 8,
      lengthBeats: 8,
      loop: true,
      aliasOf: clip.id,
      notes: undefined,
    });
  }
  return project;
}

describe('repeat clip note limit (item 10)', () => {
  describe('MIDI recording over a looping clip', () => {
    it('keeps natural pattern length, accepts in-range notes, and refuses notes sticking out past repeat length', () => {
      const project = makeLoopingProject();
      const beforeEvents = multiset(buildScheduleEvents(project));
      expect(midiClipNaturalPatternLength(melodyClip(project).notes ?? [])).toBe(4);

      // bpm=120 => 1 beat = 0.5 sec
      // - pitch 67: beat 1.0..2.0 (0.5s..1.0s) -> inside 4-beat period (accepted)
      // - pitch 69: beat 3.5..4.5 (1.75s..2.25s) -> sticks out past 4 beats (refused, NOT truncated)
      // - pitch 71: beat 4.5..5.5 (2.25s..2.75s) -> starts past 4 beats (refused)
      const result = runTake(
        project,
        options(project),
        [
          on(67, 0.5), off(67, 1.0),
          on(69, 1.75), off(69, 2.25),
          on(71, 2.25), off(71, 2.75),
        ],
        3.0,
      );

      expect(validateProject(result.project).ok).toBe(true);
      expect(result.changed).toBe(true);
      expect(result.recordedNoteIds).toHaveLength(1);
      expect(result.droppedByReason).toEqual({ 'beyond-loop-period': 2 });

      const afterClip = melodyClip(result.project);
      expect(midiClipNaturalPatternLength(afterClip.notes ?? [])).toBe(4);
      expect(afterClip.notes?.map((n) => n.pitch)).toEqual([60, 64, 67]);

      // R2: buildScheduleEvents before and after must match apart from the added note(s)
      const addedIds = new Set(result.recordedNoteIds);
      expect(scheduleExcludingNoteIds(result.project, addedIds)).toEqual(beforeEvents);
    });

    it('enforces the same repeat limit when only a linked alias has loop enabled', () => {
      const project = makeLoopingProject({ loopOnOwner: false, loopOnAlias: true });
      const beforeEvents = multiset(buildScheduleEvents(project));

      const result = runTake(
        project,
        options(project),
        [
          on(67, 0.5), off(67, 1.0),
          on(71, 2.0), off(71, 2.5),
        ],
        3.0,
      );

      expect(result.changed).toBe(true);
      expect(result.recordedNoteIds).toHaveLength(1);
      expect(result.droppedByReason).toEqual({ 'beyond-loop-period': 1 });
      expect(midiClipNaturalPatternLength(melodyClip(result.project).notes ?? [])).toBe(4);
      expect(scheduleExcludingNoteIds(result.project, new Set(result.recordedNoteIds))).toEqual(beforeEvents);
    });

    it('allows recording up to clip length when loop is off', () => {
      const project = makeLoopingProject({ loopOnOwner: false, loopOnAlias: false });
      const result = runTake(
        project,
        options(project),
        [on(71, 2.5), off(71, 3.0)],
        3.5,
      );

      expect(result.changed).toBe(true);
      expect(result.droppedCount).toBe(0);
      expect(midiClipNaturalPatternLength(melodyClip(result.project).notes ?? [])).toBe(6);
    });

    it('allows recording into an empty looping clip (no existing repeat length yet)', () => {
      const project = makeLoopingProject({ loopOnOwner: true, notes: [] });
      const result = runTake(
        project,
        options(project),
        [on(60, 0), off(60, 0.5)],
        1.0,
      );

      expect(result.changed).toBe(true);
      expect(result.droppedCount).toBe(0);
      expect(melodyClip(result.project).notes).toHaveLength(1);
    });

    it('refuses replace-mode recording that removes the final anchor note and changes repeat length', () => {
      const project = makeLoopingProject();
      const repository = new MemoryProjectRepository(clock);
      const store = createStudioStore(repository);
      store.setState({ project });

      const started = store.getState().startMidiRecording({
        ...options(project),
        mode: 'replace',
      });
      expect(started.ok).toBe(true);
      // Record only beat 0..1, stopping at beat 4.5 (2.25s) so replace range wipes beat 3..4 note
      store.getState().feedMidiRecording(on(62, 0));
      store.getState().feedMidiRecording(off(62, 0.5));
      const stopped = store.getState().stopMidiRecording({ timeSec: 2.25 });

      expect(stopped).toMatchObject({
        ok: false,
        code: 'loop-period-changed',
        message: expect.stringMatching(/繰り返/),
      });
      // Project remains unchanged
      expect(melodyClip(store.getState().project).notes?.map((n) => n.id)).toEqual(['n1', 'n2']);
    });
  });

  describe('pencil tool / store.addNote on a looping clip', () => {
    it('refuses notes sticking out past repeat length with beginner-friendly Japanese reason', async () => {
      const project = makeLoopingProject();
      const clipId = melodyClip(project).id;
      const repository = new MemoryProjectRepository(clock);
      const store = createStudioStore(repository);
      expect(await store.getState().replaceProject(project)).toBe(true);

      expect(repeatPatternLimitBeats(store.getState().project, clipId)).toBe(4);

      const reasonStartPast = noteExceedsRepeatLimitReason(store.getState().project, clipId, 4, 1);
      expect(reasonStartPast).toMatch(/繰り返/);

      const reasonEndPast = noteExceedsRepeatLimitReason(store.getState().project, clipId, 3.5, 1);
      expect(reasonEndPast).toMatch(/繰り返/);

      // store.addNote must also guard and leave project unchanged
      store.getState().addNote(clipId, { pitch: 72, startBeat: 4, durationBeats: 1, velocity: 90 });
      store.getState().addNote(clipId, { pitch: 72, startBeat: 3.5, durationBeats: 1, velocity: 90 });
      expect(melodyClip(store.getState().project).notes).toHaveLength(2);
    });

    it('accepts notes within the repeat length and preserves buildScheduleEvents for existing notes', async () => {
      const project = makeLoopingProject();
      const clipId = melodyClip(project).id;
      const beforeEvents = multiset(buildScheduleEvents(project));
      const repository = new MemoryProjectRepository(clock);
      const store = createStudioStore(repository);
      expect(await store.getState().replaceProject(project)).toBe(true);

      expect(noteExceedsRepeatLimitReason(store.getState().project, clipId, 1, 1)).toBeNull();
      store.getState().addNote(clipId, { id: 'added-note', pitch: 67, startBeat: 1, durationBeats: 1, velocity: 90 });

      const afterProject = store.getState().project;
      expect(melodyClip(afterProject).notes?.map((n) => n.id)).toContain('added-note');
      expect(midiClipNaturalPatternLength(melodyClip(afterProject).notes ?? [])).toBe(4);
      expect(scheduleExcludingNoteIds(afterProject, new Set(['added-note']))).toEqual(beforeEvents);
    });
  });
});
