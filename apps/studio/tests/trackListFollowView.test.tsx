// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { TrackList } from '../src/features/tracklist/TrackList';
import { trackSelectionControlId } from '../src/features/tracklist/trackPresentation';
import { useStore, type EditorView } from '../src/state/store';

const trackOfType = (type: string) =>
  useStore.getState().project.tracks.find((t) => t.type === type)!;
const select = (type: string) =>
  fireEvent.click(document.getElementById(trackSelectionControlId(trackOfType(type).id))!);
const view = () => useStore.getState().editor.activeView;
const notice = () => screen.getByRole('status').textContent;

beforeEach(() => {
  useStore.getState().setActiveView('pianoRoll');
});

describe('TrackList editor follow', () => {
  it('follows the track type between piano roll and drums and announces it', () => {
    render(<TrackList />);
    select('drum');
    expect(view()).toBe('drums');
    expect(notice()).toBe(`${trackOfType('drum').name} に合わせてドラムへ切り替えました。`);
    select('instrument');
    expect(view()).toBe('pianoRoll');
    expect(notice()).toContain('ピアノロールへ切り替えました');
    select('instrument');
    expect(notice()).toBe('');
  });

  it('leaves take editing for instrument tracks but keeps it for the master', () => {
    render(<TrackList />);
    useStore.getState().setActiveView('comping');
    select('master');
    expect(view()).toBe('comping');
    select('instrument');
    expect(view()).toBe('pianoRoll');
  });

  it.each<EditorView>(['arranger', 'automation', 'tempoMap'])('keeps %s open', (current) => {
    useStore.getState().setActiveView(current);
    render(<TrackList />);
    for (const type of ['drum', 'instrument', 'master']) {
      select(type);
      expect(view()).toBe(current);
    }
    expect(notice()).toBe('');
  });

  it('follows arrow-key selection too', () => {
    render(<TrackList />);
    const tracks = useStore.getState().project.tracks;
    const drumIndex = tracks.findIndex((t) => t.type === 'drum');
    const previous = tracks[drumIndex - 1] ?? tracks[drumIndex + 1]!;
    const key = drumIndex > 0 ? 'ArrowDown' : 'ArrowUp';
    fireEvent.keyDown(document.getElementById(trackSelectionControlId(previous.id))!, { key });
    expect(view()).toBe('drums');
  });

  it('does not follow programmatic selection', () => {
    render(<TrackList />);
    useStore.getState().selectTrack(trackOfType('drum').id);
    expect(view()).toBe('pianoRoll');
  });
});
