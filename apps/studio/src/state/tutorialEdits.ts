import {
  addTrack, barToBeatAt, compileDrumStepProjector, compileMusicalTime, createDrumClip, createMidiClip,
  projectDrumStep, setProjectLengthBars, type LearningTrackRole, type Project, type Track,
} from '@cts/project-model';
import {
  checkRequires, requiredBarsForBeats, resolvePredicateTracks, type PrerequisiteIssue, type StepDemo,
} from '@cts/tutorial-engine';
import { buildChordEvent } from './editorActions';
import { uid } from './ids';

const trackNames: Record<LearningTrackRole, string> = {
  'learning.melody': 'Melody',
  'learning.bass': 'Bass',
  'learning.chords': 'Chords',
};

export function demoTrack(project: Project, role: LearningTrackRole) {
  return resolvePredicateTracks(project, { trackRole: role, trackName: trackNames[role] })
    .find(track => track.type === 'instrument');
}

function replaceTrack(project: Project, track: Track): Project {
  return { ...project, tracks: project.tracks.map(t => t.id === track.id ? track : t) };
}

export function repairLessonProject(project: Project, issues: PrerequisiteIssue[]): Project | null {
  let next = project;
  for (const { requirement } of issues) {
    if (requirement.type !== 'minBars' && requirement.type !== 'minBeats') continue;
    const targetBars = requirement.type === 'minBars'
      ? requirement.bars
      : requiredBarsForBeats(next, requirement.beats);
    if (targetBars <= next.lengthBars) continue;
    const extended = setProjectLengthBars(next, targetBars);
    if (!extended.ok) return null;
    next = extended.project;
  }
  for (const { requirement } of issues) {
    if (checkRequires([requirement], next).ok) continue;
    if (requirement.type === 'hasTrackRole') {
      const { role, trackName } = requirement;
      const added = addTrack(next, 'instrument', { name: trackName ?? trackNames[role] });
      if (!added.ok) return null;
      const track = added.project.tracks.find(t => t.id === added.trackId)!;
      next = replaceTrack(added.project, { ...track, role });
    } else if (requirement.type === 'hasDrumClip') {
      const drums = next.tracks.find(t => t.type === 'drum');
      if (drums) {
        const clip = createDrumClip(drums.id, 0, next.lengthBeats);
        next = replaceTrack(next, { ...drums, clips: [...drums.clips, clip] });
      } else {
        const added = addTrack(next, 'drum');
        if (!added.ok) return null;
        next = added.project;
      }
    } else return null;
  }
  return next;
}

export function withStepDemo(project: Project, demo: StepDemo): Project | null {
  if (demo.kind === 'chords') {
    const time = compileMusicalTime(project);
    const end = barToBeatAt(time, demo.symbols.length);
    if (!end || end > project.lengthBeats) return null;
    const chords = demo.symbols.map((symbol, i) => {
      const start = barToBeatAt(time, i);
      return buildChordEvent(project, symbol, start, barToBeatAt(time, i + 1) - start);
    });
    return { ...project, chordTrack: [...chords, ...project.chordTrack.filter(c => c.startBeat >= end)] };
  }

  if (demo.kind === 'drumPattern' && !demo.steps.length) return null;
  const track = demo.kind === 'notes'
    ? demoTrack(project, demo.trackRole)
    : project.tracks.find(t => t.type === 'drum');
  if (!track) return null;
  const type = demo.kind === 'notes' ? 'midi' : 'drum';
  const existing = track.clips.find(c => c.type === type && c.startBeat === 0 &&
    !c.loop && !c.aliasOf && !track.clips.some(other => other.aliasOf === c.id));
  let length: number;
  const drumSteps: Extract<StepDemo, { kind: 'drumPattern' }>['steps'] = [];
  if (demo.kind === 'notes') {
    length = Math.max(...demo.notes.map(n => n.startBeat + n.durationBeats));
  } else {
    const stepsPerBar = existing?.stepsPerBar ?? 16;
    const seen = new Set<string>();
    let maxStep = 0;
    for (const step of demo.steps) {
      const { stepIndex } = step;
      if (!Number.isSafeInteger(stepIndex) || stepIndex < 0) return null;
      if (stepsPerBar === 16) {
        drumSteps.push(step);
        maxStep = Math.max(maxStep, stepIndex);
        continue;
      }
      const bar = Math.floor(stepIndex / 16);
      const barEnd = (bar + 1) * stepsPerBar - 1;
      const scaled = Math.min(barEnd, Math.round((stepIndex * stepsPerBar) / 16));
      if (!Number.isSafeInteger(scaled)) return null;
      const key = `${step.lane}:${scaled}`;
      if (seen.has(key)) continue;
      seen.add(key);
      drumSteps.push({ ...step, stepIndex: scaled });
      maxStep = Math.max(maxStep, scaled);
    }
    const projector = compileDrumStepProjector(stepsPerBar, 0, compileMusicalTime(project));
    length = projectDrumStep(projector, maxStep + 1).beat;
  }
  if (length > project.lengthBeats) return null;
  if ((!existing || existing.lengthBeats < length) && track.clips.some(other =>
    other !== existing && other.startBeat < length && other.startBeat + other.lengthBeats > 0)) return null;

  let clip;
  if (existing) {
    clip = { ...existing, lengthBeats: Math.max(existing.lengthBeats, length) };
  } else {
    const clipEnd = track.clips.reduce((end, other) => other.startBeat >= length
      ? Math.min(end, other.startBeat)
      : end, project.lengthBeats);
    const createClip = type === 'midi' ? createMidiClip : createDrumClip;
    clip = createClip(track.id, 0, clipEnd);
  }
  if (demo.kind === 'notes') {
    const notes = clip.notes ?? [];
    const added = demo.notes.filter(n => !notes.some(old => old.startBeat === n.startBeat && old.pitch === n.pitch));
    if (!added.length) return null;
    clip.notes = [...notes, ...added.map(n => ({ ...n, id: uid('note'), velocity: 100 }))]
      .sort((a, b) => a.startBeat - b.startBeat);
  } else {
    const events = clip.drumEvents ?? [];
    const added = drumSteps.filter(s => !events.some(old => old.stepIndex === s.stepIndex && old.lane === s.lane));
    if (!added.length) return null;
    clip.drumEvents = [...events, ...added.map(s => ({ ...s, id: uid('drum'), velocity: 100 }))];
  }
  return replaceTrack(project, {
    ...track,
    clips: existing ? track.clips.map(c => c === existing ? clip : c) : [...track.clips, clip],
  });
}
