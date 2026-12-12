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

  const exportNotes = (notes: Array<[pitch: number, startBeat: number, durationBeats: number]>) => {
    const project = createEmptyProject({ clock: () => new Date('2026-01-01T00:00:00.000Z') });
    const track = project.tracks.find((t) => t.type === 'instrument')!;
    const clip = createMidiClip(track.id, 0, 16);
    clip.notes = notes.map(([pitch, startBeat, durationBeats], i) => ({
      id: `n${i}`, pitch, startBeat, durationBeats, velocity: 100,
    }));
    track.clips = [clip];
    const doc = new DOMParser().parseFromString(
      exportProjectToMusicXml(project, track.id), 'application/xml',
    );
    expect(doc.querySelector('parsererror')).toBeNull();
    return Array.from(doc.querySelectorAll('measure'), (measure) => {
      let position = 0;
      let previousStart = 0;
      const sounding: string[] = [];
      for (const element of Array.from(measure.children)) {
        if (element.tagName !== 'note' && element.tagName !== 'backup') continue;
        const duration = Number(element.querySelector('duration')!.textContent);
        if (element.tagName === 'backup') {
          position -= duration;
          continue;
        }
        const start = element.querySelector('chord') ? previousStart : position;
        if (!element.querySelector('chord')) {
          previousStart = position;
          position += duration;
        }
        if (element.querySelector('rest')) continue;
        const ties = Array.from(element.querySelectorAll(':scope > tie'), (t) => t.getAttribute('type'));
        const tied = Array.from(element.querySelectorAll('notations > tied'), (t) => t.getAttribute('type'));
        expect(tied).toEqual(ties);
        sounding.push(`${element.querySelector('step')!.textContent}@${start}+${duration} ${ties.join(',')}`.trim());
      }
      expect(position).toBe(16);
      return sounding.sort();
    });
  };

  it('splits a note that crosses a barline into tied notes in both measures', () => {
    const measures = exportNotes([[60, 3, 2]]);
    expect(measures[0]).toEqual(['C@12+4 start']);
    expect(measures[1]).toEqual(['C@0+4 stop']);
  });

  it('ties a long note through every measure it covers', () => {
    const measures = exportNotes([[60, 2, 8]]);
    expect(measures.slice(0, 3)).toEqual([['C@8+8 start'], ['C@0+16 stop,start'], ['C@0+8 stop']]);
  });

  it('keeps the timing of notes that overlap a tied continuation', () => {
    const measures = exportNotes([[60, 3, 3], [64, 4.5, 1], [67, 4, 2]]);
    expect(measures[1]).toEqual(['C@0+8 stop', 'E@2+4', 'G@0+8']);
  });

  it('does not leave a dangling tie at the end of the song', () => {
    const measures = exportNotes([[60, 31, 4]]);
    expect(measures).toHaveLength(8);
    expect(measures[7]).toEqual(['C@12+4']);
  });
});
