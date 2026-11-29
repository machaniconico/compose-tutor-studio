import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PPQ, validateProject, type Project } from '@cts/project-model';
import { buildScheduleEvents, type SchedulePayload } from '../src/audio/events';
import type { ScheduledEvent } from '../src/audio/scheduler';
import { installLocalStorage } from './localStorageStub';

let useStore: typeof import('../src/state/store')['useStore'];
let capture: typeof import('../src/state/retrospectiveCapture');

beforeAll(async () => {
  Object.defineProperty(navigator, 'locks', {
    value: { request: async (_n: string, _o: unknown, cb: () => unknown) => cb() },
    configurable: true,
  });
  installLocalStorage();
  ({ useStore } = await import('../src/state/store'));
  capture = await import('../src/state/retrospectiveCapture');
});

beforeEach(async () => {
  installLocalStorage();
  useStore.setState({ projectOperationBusy: false, audioRecordingOperationId: null, midiRecordingActive: false });
  expect(await useStore.getState().createNewProject('今の演奏')).toBe(true);
  capture.clearRecentPerformance();
});

afterEach(async () => {
  capture.clearRecentPerformance();
  await useStore.getState().flushPendingSave();
});

function melodyClip(project: Project = useStore.getState().project) {
  return project.tracks.find((track) => track.name === 'Melody')!.clips[0]!;
}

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

describe('retrospectiveCapture (item 16)', () => {
  it('extracts the latest phrase separated by silence gap and converts timing with project tempo', () => {
    const project = useStore.getState().project; // default 120 BPM => 500ms = 1 beat = 480 ticks
    expect(project.bpm).toBe(120);

    // Older warm-up phrase at t=1000..1500ms, followed by 5s silence (>= PHRASE_GAP_MS)
    capture.recordRecentNoteOn('pc:KeyA', 60, 80, 1000);
    capture.recordRecentNoteOff('pc:KeyA', 1500);

    // Latest phrase at t=6500..7500ms: two 1-beat notes
    capture.recordRecentNoteOn('pc:KeyS', 62, 95, 6500);
    capture.recordRecentNoteOff('pc:KeyS', 7000);
    capture.recordRecentNoteOn('midi:in1:0:64', 64, 110, 7000);
    capture.recordRecentNoteOff('midi:in1:0:64', 7500);

    const extracted = capture.extractRecentPhraseNotes(
      capture.useRecentPerformance.getState().events,
      project,
      0,
      8000,
    );

    expect(extracted).toEqual([
      { pitch: 62, velocity: 95, offsetTicks: 0, durationTicks: PPQ },
      { pitch: 64, velocity: 110, offsetTicks: PPQ, durationTicks: PPQ },
    ]);
  });

  it('trims internal same-pitch overlap cleanly when a key is retriggered', () => {
    const project = useStore.getState().project;
    capture.recordRecentNoteOn('pc:KeyA', 60, 90, 1000);
    capture.recordRecentNoteOn('midi:in1:0:60', 60, 105, 1250); // 0.5 beat later, while pc:KeyA is still held
    capture.recordRecentNoteOff('pc:KeyA', 1500);
    capture.recordRecentNoteOff('midi:in1:0:60', 1750);

    const extracted = capture.extractRecentPhraseNotes(
      capture.useRecentPerformance.getState().events,
      project,
      0,
      2000,
    );

    expect(extracted).toEqual([
      { pitch: 60, velocity: 90, offsetTicks: 0, durationTicks: PPQ / 2 },
      { pitch: 60, velocity: 105, offsetTicks: PPQ / 2, durationTicks: PPQ },
    ]);
  });

  it('captures recent performance into the selected clip in 1 Undo step and preserves existing schedule', () => {
    const clip = melodyClip();
    const beforeProject = useStore.getState().project;
    const beforeEvents = multiset(buildScheduleEvents(beforeProject));

    // Place playhead at beat 4 (inside clip [0, 32))
    useStore.setState((state) => ({ transport: { ...state.transport, positionBeat: 4 } }));

    capture.recordRecentNoteOn('pc:KeyA', 60, 90, 10_000);
    capture.recordRecentNoteOff('pc:KeyA', 10_500);
    capture.recordRecentNoteOn('pc:KeyD', 64, 90, 10_500);
    capture.recordRecentNoteOff('pc:KeyD', 11_000);

    const result = capture.captureRecentPerformance(clip.id, 11_200);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.changed).toBe(true);
    expect(result.noteIds).toHaveLength(2);
    expect(result.message).toContain('2 個');

    const afterProject = useStore.getState().project;
    expect(validateProject(afterProject).ok).toBe(true);
    expect(scheduleExcludingNoteIds(afterProject, new Set(result.noteIds))).toEqual(beforeEvents);

    const added = (melodyClip(afterProject).notes ?? []).filter((n) => result.noteIds.includes(n.id));
    expect(added.map((n) => ({ pitch: n.pitch, startBeat: n.startBeat, durationBeats: n.durationBeats }))).toEqual([
      { pitch: 60, startBeat: 4, durationBeats: 1 },
      { pitch: 64, startBeat: 5, durationBeats: 1 },
    ]);

    // Buffer cleared after successful capture
    expect(capture.useRecentPerformance.getState().hasNotes).toBe(false);

    // 1 Undo removes all captured notes at once
    useStore.getState().undo();
    expect(melodyClip().notes ?? []).toEqual(melodyClip(beforeProject).notes ?? []);
  });

  it('refuses cleanly when buffer is empty, when recording is active, or when phrase exceeds clip end (keeping buffer intact on refusal)', () => {
    const clip = melodyClip();

    // Empty buffer
    const empty = capture.captureRecentPerformance(clip.id, 5000);
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.reason).toMatch(/拾える演奏がありません/);

    // Record a 2-beat phrase
    capture.recordRecentNoteOn('pc:KeyA', 60, 90, 10_000);
    capture.recordRecentNoteOff('pc:KeyA', 11_000);

    // Refused during MIDI recording (buffer preserved)
    useStore.setState({ midiRecordingActive: true });
    const duringRec = capture.captureRecentPerformance(clip.id, 11_500);
    expect(duringRec.ok).toBe(false);
    if (!duringRec.ok) expect(duringRec.reason).toMatch(/録音中/);
    expect(capture.useRecentPerformance.getState().hasNotes).toBe(true);
    useStore.setState({ midiRecordingActive: false });

    // Refused when playhead is 1 beat before clip end and phrase is 2 beats long (buffer preserved)
    useStore.setState((state) => ({
      transport: { ...state.transport, positionBeat: clip.startBeat + clip.lengthBeats - 1 },
    }));
    const pastEnd = capture.captureRecentPerformance(clip.id, 11_500);
    expect(pastEnd.ok).toBe(false);
    expect(capture.useRecentPerformance.getState().hasNotes).toBe(true);

    // Move playhead back inside range -> retry succeeds!
    useStore.setState((state) => ({ transport: { ...state.transport, positionBeat: 0 } }));
    const retry = capture.captureRecentPerformance(clip.id, 11_500);
    expect(retry.ok).toBe(true);
  });

  it('never writes recent performance history to localStorage or project JSON', () => {
    const beforeStorageLength = globalThis.localStorage.length;
    capture.recordRecentNoteOn('pc:KeyA', 60, 90, 1000);
    capture.recordRecentNoteOff('pc:KeyA', 1500);
    expect(globalThis.localStorage.length).toBe(beforeStorageLength);
    expect(JSON.stringify(useStore.getState().project)).not.toContain('pc:KeyA');
  });
});
