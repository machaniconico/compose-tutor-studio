import {
  addTimeSignatureMapEvent, createDefaultProject, createMidiClip, setProjectLengthBars, validateProject, type Project,
} from '@cts/project-model';
import { checkRequires, getLessonById } from '@cts/tutorial-engine';
import { assert, describe, expect, it } from 'vitest';
import { repairLessonProject, withStepDemo } from '../src/state/tutorialEdits';

function getStep(lessonId: string, stepId: string) {
  const step = getLessonById(lessonId)?.steps.find(candidate => candidate.id === stepId);
  assert(step?.demo, `Missing demo for ${stepId}`);
  return { ...step, demo: step.demo };
}

function bassProject(timeSignature: [number, number] = [4, 4], lengthBars = 4): Project {
  const project = createDefaultProject({ lengthBars, timeSignature });
  return {
    ...project,
    tracks: project.tracks.map(track => track.type === 'instrument'
      ? { ...track, name: 'Bass', role: 'learning.bass' }
      : track),
  };
}

describe('repairLessonProject and withStepDemo', () => {
  it('extends a four-bar 3/4 project to fit the 16-beat bass demo', () => {
    const project = bassProject([3, 4]);
    const { requires, demo } = getStep('compose-3', 'compose-3-s2');
    const check = checkRequires(requires, project);
    expect(check).toMatchObject({
      ok: false,
      issues: [{ fixKind: 'extendBars', message: '今の曲は4小節です。6小節まで伸ばしましょう。' }],
    });

    const repaired = repairLessonProject(project, check.issues);
    assert(repaired);
    expect(repaired).toMatchObject({ lengthBars: 6, lengthBeats: 18 });
    expect(checkRequires(requires, repaired).ok).toBe(true);

    const updated = withStepDemo(repaired, demo);
    const clips = updated?.tracks.find(track => track.role === 'learning.bass')?.clips;
    expect(clips).toHaveLength(1);
    expect(clips?.[0]?.lengthBeats).toBe(16);
    expect(clips?.[0]?.notes).toHaveLength(4);
  });

  it('reuses a 16-beat drum clip after the song grows from four to eight bars', () => {
    const original = createDefaultProject({ lengthBars: 4 });
    const originalClip = original.tracks.find(track => track.type === 'drum')!.clips[0]!;
    const extended = setProjectLengthBars(original, 8);
    assert(extended.ok);
    expect(extended.project.lengthBeats).toBe(32);

    const { demo } = getStep('compose-2', 'compose-2-s1');
    const updated = withStepDemo(extended.project, demo);
    const clips = updated?.tracks.find(track => track.type === 'drum')?.clips;
    expect(clips).toHaveLength(1);
    expect(clips?.[0]).toMatchObject({ id: originalClip.id, startBeat: 0, lengthBeats: 16 });
    expect(clips?.[0]?.drumEvents?.map(event => event.stepIndex)).toEqual([0, 8]);
  });

  it('fits the kick demo into one bar of 2/4', () => {
    const project = createDefaultProject({ lengthBars: 1, timeSignature: [2, 4] });
    const { demo } = getStep('compose-2', 'compose-2-s1');
    const updated = withStepDemo(project, demo);

    expect(updated).not.toBeNull();
    assert(updated);
    const clip = updated.tracks.find(track => track.type === 'drum')?.clips[0];
    expect(clip?.lengthBeats).toBe(2);
    expect(clip?.drumEvents?.map(event => event.stepIndex)).toEqual([0, 8]);
    expect(validateProject(updated)).toMatchObject({ ok: true });
  });

  it.each([
    { stepsPerBar: 16, expectedLength: 3.375, expectedSteps: [0, 8] },
    { stepsPerBar: 12, expectedLength: 3.5, expectedSteps: [0, 6] },
  ])('extends a short 6/4 drum clip with $stepsPerBar steps per bar', ({ stepsPerBar, expectedLength, expectedSteps }) => {
    const original = createDefaultProject({ lengthBars: 1, timeSignature: [6, 4] });
    const drums = original.tracks.find(track => track.type === 'drum');
    const originalClip = drums?.clips[0];
    assert(originalClip);
    const project = {
      ...original,
      tracks: original.tracks.map(track => track === drums
        ? { ...track, clips: [{ ...originalClip, lengthBeats: 2.5, stepsPerBar }] }
        : track),
    };
    const { demo } = getStep('compose-2', 'compose-2-s1');
    const updated = withStepDemo(project, demo);

    assert(updated);
    const clip = updated.tracks.find(track => track.type === 'drum')?.clips[0];
    expect(clip).toMatchObject({ id: originalClip.id, startBeat: 0, lengthBeats: expectedLength, stepsPerBar });
    expect(clip?.drumEvents?.map(event => event.stepIndex)).toEqual(expectedSteps);
    expect(validateProject(updated)).toMatchObject({ ok: true });
  });

  it('applies note, chord and drum demos across a change from 3/4 to 4/4', () => {
    const project = bassProject([3, 4], 5);
    const tracks = project.tracks.map(track => track.type === 'drum'
      ? { ...track, clips: [{ ...track.clips[0]!, stepsPerBar: 12, lengthBeats: 3 }] }
      : track);
    const changed = addTimeSignatureMapEvent({ ...project, tracks }, { beat: 3, numerator: 4, denominator: 4 });
    assert(changed.ok);
    const notes = withStepDemo(changed.project, getStep('compose-3', 'compose-3-s1').demo);
    assert(notes);
    expect(validateProject(notes)).toMatchObject({ ok: true });
    expect(notes.tracks.find(track => track.role === 'learning.bass')?.clips[0]?.notes)
      .toMatchObject([{ startBeat: 0, durationBeats: 4 }]);

    const chords = withStepDemo(notes, getStep('compose-1', 'compose-1-s2').demo);
    assert(chords);
    expect(validateProject(chords)).toMatchObject({ ok: true });
    expect(chords.chordTrack.map(({ startBeat, durationBeats }) => [startBeat, durationBeats]))
      .toEqual([[0, 3], [3, 4], [7, 4], [11, 4]]);

    const { demo } = getStep('compose-2', 'compose-2-s1');
    assert(demo.kind === 'drumPattern');
    const drums = withStepDemo(chords, {
      ...demo,
      steps: [
        ...demo.steps,
        { lane: 'kick', stepIndex: 30 },
        { lane: 'kick', stepIndex: 31 },
        { lane: 'snare', stepIndex: 31 },
      ],
    });
    assert(drums);
    expect(validateProject(drums)).toMatchObject({ ok: true });
    const clip = drums.tracks.find(track => track.type === 'drum')?.clips[0];
    expect(clip?.lengthBeats).toBe(7);
    expect(clip?.drumEvents?.map(({ lane, stepIndex }) => [lane, stepIndex]))
      .toEqual([['kick', 0], ['kick', 6], ['kick', 23], ['snare', 23]]);
  });

  it('rejects an empty drum demo or a step at the end of the song', () => {
    const project = createDefaultProject({ lengthBars: 1, timeSignature: [2, 4] });
    const { demo } = getStep('compose-2', 'compose-2-s1');
    assert(demo.kind === 'drumPattern');

    expect(withStepDemo(project, { ...demo, steps: [] })).toBeNull();
    expect(withStepDemo(project, { ...demo, steps: [...demo.steps, { lane: 'kick', stepIndex: 16 }] })).toBeNull();
  });

  it.each([-1, 0.5, NaN, Infinity])('rejects an invalid drum step index of %s', stepIndex => {
    const project = createDefaultProject({ lengthBars: 1 });
    const { demo } = getStep('compose-2', 'compose-2-s1');
    assert(demo.kind === 'drumPattern');

    expect(withStepDemo(project, { ...demo, steps: [...demo.steps, { lane: 'kick', stepIndex }] })).toBeNull();
  });
});

describe('note demo clip placement', () => {
  const { demo } = getStep('compose-3', 'compose-3-s1');

  function fixture() {
    const project = bassProject();
    const bass = project.tracks.find(track => track.role === 'learning.bass')!;
    const shortClip = { ...bass.clips[0]!, lengthBeats: 2 };
    const withClips = (...clips: typeof bass.clips): Project => ({
      ...project,
      tracks: project.tracks.map(track => track === bass ? { ...bass, clips } : track),
    });
    return { bass, shortClip, withClips };
  }

  it('extends the existing two-beat clip up to a following clip at the demo boundary', () => {
    const { bass, shortClip, withClips } = fixture();
    const following = createMidiClip(bass.id, 4, 2);
    const updated = withStepDemo(withClips(shortClip, following), demo);
    const clips = updated?.tracks.find(track => track.id === bass.id)?.clips;

    expect(clips).toHaveLength(2);
    expect(clips?.[0]).toMatchObject({ id: shortClip.id, startBeat: 0, lengthBeats: 4 });
    expect(clips?.[0]?.notes).toHaveLength(1);
    expect(clips?.[1]).toBe(following);
    expect(shortClip.lengthBeats).toBe(2);
  });

  it('rejects the demo when another clip at beat two blocks the extension', () => {
    const { bass, shortClip, withClips } = fixture();
    const blocker = createMidiClip(bass.id, 2, 2);

    expect(withStepDemo(withClips(shortClip, blocker), demo)).toBeNull();
    expect(shortClip.lengthBeats).toBe(2);
  });

  it('rejects a looped clip at beat zero', () => {
    const { shortClip, withClips } = fixture();
    expect(withStepDemo(withClips({ ...shortClip, loop: true }), demo)).toBeNull();
  });

  it('rejects a linked clip at beat zero and a source with a linked copy', () => {
    const { shortClip, withClips } = fixture();
    const source = { ...shortClip, startBeat: 8 };
    const linked = { ...shortClip, id: 'linked-clip', startBeat: 0, aliasOf: source.id };

    expect(withStepDemo(withClips(linked, source), demo)).toBeNull();
    expect(withStepDemo(withClips(shortClip, { ...linked, startBeat: 8 }), demo)).toBeNull();
  });

  it('creates a new clip only up to the next clip start', () => {
    const { bass, withClips } = fixture();
    const following = createMidiClip(bass.id, 6, 2);
    const updated = withStepDemo(withClips(following), demo);
    const clips = updated?.tracks.find(track => track.id === bass.id)?.clips;

    expect(clips).toHaveLength(2);
    expect(clips?.[0]).toBe(following);
    expect(clips?.[1]).toMatchObject({ startBeat: 0, lengthBeats: 6 });
  });
});
