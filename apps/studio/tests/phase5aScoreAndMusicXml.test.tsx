// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { render, fireEvent } from '@testing-library/react';
import { createEmptyProject, createMidiClip } from '@cts/project-model';
import { exportProjectToMusicXml } from '../src/features/export/exportMusicXml';
import { ScoreView } from '../src/features/score/ScoreView';

describe('Phase 5A: Score View & MusicXML 3.1 export', () => {
  it('exports valid MusicXML 3.1 with XML-escaped titles, pitches, chords, and rests, and renders ScoreView', () => {
    const project = createEmptyProject({ clock: () => new Date('2026-01-01T00:00:00.000Z') });
    project.title = 'Rock & Roll <Demo>';
    const track = project.tracks.find((t) => t.type === 'instrument')!;
    const clip = createMidiClip(track.id, 0, 8);
    clip.notes = [
      { id: 'n1', pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100 }, // C4
      { id: 'n2', pitch: 64, startBeat: 0, durationBeats: 1, velocity: 90 },  // E4 chord
      { id: 'n3', pitch: 66, startBeat: 2, durationBeats: 2, velocity: 95 },  // F#4 after rest
    ];
    track.clips.push(clip);

    const xml = exportProjectToMusicXml(project, track.id);
    expect(xml).toContain('<score-partwise version="3.1">');
    expect(xml).toContain('Rock &amp; Roll &lt;Demo&gt;');
    expect(xml).toContain('<step>C</step><octave>4</octave>');
    expect(xml).toContain('<chord/><pitch><step>E</step><octave>4</octave>');
    expect(xml).toContain('<step>F</step><alter>1</alter><octave>4</octave>');
    expect(xml).toContain('<rest/>');

    const onExport = vi.fn();
    const { getByRole, getByText } = render(
      <ScoreView project={project} trackId={track.id} onExportMusicXml={onExport} />,
    );
    expect(getByRole('region', { name: '五線譜ビュー' })).toBeTruthy();
    fireEvent.click(getByText('MusicXML 書き出し'));
    expect(onExport).toHaveBeenCalledTimes(1);
  });
});
