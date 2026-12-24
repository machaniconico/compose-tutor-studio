// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createMidiClip, setProjectLengthBars, type Project } from '@cts/project-model';
import { afterEach, assert, describe, expect, it } from 'vitest';
import { AssistantPanel } from '../src/features/assistant/AssistantPanel';
import { analyzeProjectForCoaching } from '../src/state/coach';
import { createDefaultProject } from '../src/state/defaultProject';
import { useStore } from '../src/state/store';

function noteProject() {
  const base = createDefaultProject();
  const project: Project = { ...structuredClone(base), chordTrack: [], sections: [] };
  const track = project.tracks.find(candidate => candidate.name === 'Melody')!;
  track.name = 'My lead';
  track.clips = [createMidiClip(track.id, 0, 4), createMidiClip(track.id, 4, 4)];
  const clip = track.clips[1]!;
  clip.notes = [
    { id: 'note-a', pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100 },
    { id: 'note-b', pitch: 64, startBeat: 1, durationBeats: 1, velocity: 100 },
  ];
  return { base, project, track, clip };
}

afterEach(cleanup);

describe('beginner coach suggestions', () => {
  it('opens the piano roll on the populated clip of a renamed track', () => {
    const { project, track, clip } = noteProject();
    const { editor } = useStore.getState();
    useStore.setState({
      project,
      editor: { ...editor, activeView: 'arranger', selectedNoteIds: ['old-note'] },
    });
    render(<AssistantPanel />);
    fireEvent.click(screen.getByRole('button', { name: 'コードを調べるクリップを開く' }));
    expect(useStore.getState().editor).toMatchObject({
      activeView: 'pianoRoll',
      selectedTrackId: track.id,
      selectedClipId: clip.id,
      selectedNoteIds: [],
    });
  });

  it('suggests chord detection only with an empty chord track and two notes on one instrument track', () => {
    const { base, project, track, clip } = noteProject();
    const suggestsDetection = (candidate: typeof project) =>
      analyzeProjectForCoaching(candidate).some(suggestion => suggestion.id === 'prog-detect');
    expect(suggestsDetection(project)).toBe(true);
    expect(suggestsDetection({ ...project, chordTrack: base.chordTrack })).toBe(false);

    const [first, second] = clip.notes!;
    clip.notes = [first!];
    expect(suggestsDetection(project)).toBe(false);
    track.clips[0]!.notes = [second!];
    expect(suggestsDetection(project)).toBe(true);
  });

  it('suggests sections for an unsectioned song of at least eight bars with chords or notes', () => {
    const { base, project } = noteProject();
    const sectionsSuggestion = (candidate: typeof project) =>
      analyzeProjectForCoaching(candidate).find(suggestion => suggestion.id === 'arr-sections');
    for (const candidate of [project, { ...base, sections: [] }]) {
      expect(sectionsSuggestion(candidate)).toMatchObject({
        detail: expect.stringContaining('イントロ・Aメロ・サビ'),
        action: { kind: 'switch-view', view: 'arranger' },
        lessonLink: { lessonId: 'compose-5' },
      });
    }
    expect(sectionsSuggestion({ ...base, chordTrack: [], sections: [] })).toBeUndefined();
    const short = setProjectLengthBars(project, 7);
    assert(short.ok);
    expect(sectionsSuggestion(short.project)).toBeUndefined();
  });
});
