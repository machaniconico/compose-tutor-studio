// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';
import { ChordLane } from '../src/features/chordTrack/ChordLane';
import { PianoRoll } from '../src/features/pianoRoll/PianoRoll';
import { useStore } from '../src/state/store';
import { startEmptyProject } from './startEmptyProject';

beforeEach(startEmptyProject);

const chords = () => useStore.getState().project.chordTrack;
const starter = () => screen.queryByRole('button', { name: '定番コード進行を置く' });

describe('ChordLane empty state', () => {
  it('places a progression that one undo removes', () => {
    render(<ChordLane />);
    fireEvent.click(starter()!);
    expect(chords().length).toBeGreaterThan(0);
    expect(starter()).toBeNull();
    act(() => useStore.getState().undo());
    expect(chords()).toHaveLength(0);
    expect(starter()).not.toBeNull();
  });

  it('adds the first chord and opens its editor', () => {
    render(<ChordLane />);
    fireEvent.click(screen.getByRole('button', { name: '最初のコードを選ぶ' }));
    expect(chords()).toHaveLength(1);
    expect(chords()[0]!.startBeat).toBe(0);
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('hides the buttons while recording', () => {
    render(<ChordLane />);
    act(() => useStore.setState({ midiRecordingActive: true }));
    expect(starter()).toBeNull();
    expect(screen.queryByRole('button', { name: '最初のコードを選ぶ' })).toBeNull();
    act(() => useStore.setState({ midiRecordingActive: false }));
  });
});

describe('PianoRoll empty guide', () => {
  const openEmptyClip = () => {
    const track = useStore.getState().project.tracks.find((t) => t.type === 'instrument')!;
    const clip = track.clips.find((candidate) => candidate.type === 'midi')!;
    useStore.getState().selectTrack(track.id);
    useStore.getState().selectClip(clip.id);
    expect(clip.notes ?? []).toHaveLength(0);
    return clip.id;
  };
  const guide = () => document.querySelector('.pr-empty-guide');

  it('is view-only and leaves once a note or a recording starts', () => {
    const clipId = openEmptyClip();
    render(<PianoRoll />);
    expect(guide()).not.toBeNull();
    expect(guide()!.querySelector('button, a, input, [tabindex]')).toBeNull();

    const css = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '../src/features/common/emptyState.css'),
      'utf8',
    );
    expect(css).toMatch(/\.pr-empty-guide,\s*\.pr-empty-guide \* \{\s*pointer-events: none;/);

    act(() => useStore.setState({ midiRecordingActive: true }));
    expect(guide()).toBeNull();
    act(() => useStore.setState({ midiRecordingActive: false }));
    expect(guide()).not.toBeNull();

    act(() =>
      useStore.getState().addNote(clipId, {
        pitch: 60,
        startBeat: 0,
        durationBeats: 1,
        velocity: 90,
      }),
    );
    expect(guide()).toBeNull();
  });
});
