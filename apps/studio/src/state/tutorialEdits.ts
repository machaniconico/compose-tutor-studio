import {
  addTrack, barToBeatAt, compileMusicalTime, createDrumClip, createMidiClip,
  setProjectLengthBars, type LearningTrackRole, type Project, type Track,
} from '@cts/project-model';
import {
  checkRequires, resolvePredicateTracks, type PrerequisiteIssue, type StepDemo,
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
    if (requirement.type === 'minBars' && requirement.bars > next.lengthBars) {
      const extended = setProjectLengthBars(next, requirement.bars);
      if (!extended.ok) return null;
      next = extended.project;
    }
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

  // Leave linked, looped and offset material alone. Add a separate clip if needed.
  const track = demo.kind === 'notes'
    ? demoTrack(project, demo.trackRole)
    : project.tracks.find(t => t.type === 'drum');
  if (!track) return null;
  const type = demo.kind === 'notes' ? 'midi' : 'drum';
  const length = demo.kind === 'notes'
    ? Math.max(...demo.notes.map(n => n.startBeat + n.durationBeats))
    : project.lengthBeats;
  if (length > project.lengthBeats) return null;
  const existing = track.clips.find(c => c.type === type && c.startBeat === 0 &&
    c.lengthBeats >= length && !c.loop && !c.aliasOf && !track.clips.some(other => other.aliasOf === c.id));
  const clip = { ...(existing ?? (type === 'midi' ? createMidiClip : createDrumClip)(track.id, 0, project.lengthBeats)) };
  if (demo.kind === 'notes') {
    const notes = clip.notes ?? [];
    const added = demo.notes.filter(n => !notes.some(old => old.startBeat === n.startBeat && old.pitch === n.pitch));
    if (!added.length) return null;
    clip.notes = [...notes, ...added.map(n => ({ ...n, id: uid('note'), velocity: 100 }))]
      .sort((a, b) => a.startBeat - b.startBeat);
  } else {
    const events = clip.drumEvents ?? [];
    const added = demo.steps.filter(s => !events.some(old => old.stepIndex === s.stepIndex && old.lane === s.lane));
    if (!added.length) return null;
    clip.drumEvents = [...events, ...added.map(s => ({ ...s, id: uid('drum'), velocity: 100 }))];
  }
  return replaceTrack(project, {
    ...track,
    clips: existing ? track.clips.map(c => c === existing ? clip : c) : [...track.clips, clip],
  });
}
