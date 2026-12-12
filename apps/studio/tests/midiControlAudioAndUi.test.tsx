// @vitest-environment jsdom
import { describe, expect, it, beforeEach } from 'vitest';
import { render, fireEvent } from '@testing-library/react';
import {
  createEmptyProject,
  createMidiClip,
  createTrack,
  upsertMidiControlPoint,
} from '@cts/project-model';
import {
  buildScheduleEvents,
  PITCH_BEND_RANGE_CENTS,
  type NoteScheduleEvent,
  type SchedulePayload,
} from '../src/audio/events';
import { parseMidiControlMessages } from '../src/platform/webMidi';
import {
  clearClipMidiControlLane,
  commitMidiControlPoint,
  removeMidiControlPoint,
} from '../src/state/midiControlActions';
import { useStore } from '../src/state/store';
import { ControllerLane } from '../src/features/pianoRoll/ControllerLane';

function makeProject() {
  const base = createEmptyProject({ clock: () => new Date('2026-01-01T00:00:00.000Z') });
  const track = createTrack('Lead', 'instrument');
  const clip = createMidiClip(track.id, 0, 8);
  clip.notes = [
    { id: 'n1', pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100 },
    { id: 'n2', pitch: 64, startBeat: 2, durationBeats: 2, velocity: 90 },
  ];
  track.clips.push(clip);
  const project = {
    ...base,
    tracks: [track, ...base.tracks],
    audioRouting: {
      ...base.audioRouting,
      outputs: [
        { sourceTrackId: track.id, destination: { type: 'master' as const } },
        ...base.audioRouting.outputs,
      ],
    },
  };
  return { project, trackId: track.id, clipId: clip.id };
}

describe('Phase 1A: MIDI CC64/CC1/CC11/PitchBend audio, Web MIDI, store & ControllerLane', () => {
  beforeEach(async () => {
    const { project } = makeProject();
    await useStore.getState().replaceProject(project);
  });

  it('buildScheduleEvents applies CC64 sustain extension and attaches pitchBend/modulation/expression', () => {
    const { project, trackId, clipId } = makeProject();
    let next = upsertMidiControlPoint(project, trackId, clipId, {
      id: 'cp-s1',
      control: 'sustain',
      beat: 0,
      value: 1,
    });
    next = upsertMidiControlPoint(next, trackId, clipId, {
      id: 'cp-s2',
      control: 'sustain',
      beat: 3,
      value: 0,
    });
    next = upsertMidiControlPoint(next, trackId, clipId, {
      id: 'cp-pb1',
      control: 'pitchBend',
      beat: 0,
      value: 0.5,
    });
    next = upsertMidiControlPoint(next, trackId, clipId, {
      id: 'cp-pb2',
      control: 'pitchBend',
      beat: 1,
      value: -0.5,
    });
    next = upsertMidiControlPoint(next, trackId, clipId, {
      id: 'cp-mod',
      control: 'modulation',
      beat: 0,
      value: 0.6,
    });
    next = upsertMidiControlPoint(next, trackId, clipId, {
      id: 'cp-expr',
      control: 'expression',
      beat: 0,
      value: 0.5,
    });

    const events = buildScheduleEvents(next).filter(
      (e) => (e.payload as SchedulePayload).kind === 'note',
    );
    expect(events).toHaveLength(2);
    const first = events[0]!.payload as NoteScheduleEvent;
    expect(first.durationBeats).toBe(3); // sustained from beat 0 to pedal release at beat 3
    expect(first.midiExpression?.pitchBendCents).toBeCloseTo(0.5 * PITCH_BEND_RANGE_CENTS);
    expect(first.midiExpression?.pitchBendCurve).toEqual([
      { offsetBeats: 1, cents: -0.5 * PITCH_BEND_RANGE_CENTS },
    ]);
    expect(first.midiExpression?.modulation).toBeCloseTo(0.6);
    expect(first.midiExpression?.expression).toBeCloseTo(0.5);
  });

  it('parseMidiControlMessages decodes CC64, CC1, CC11, and Pitch Bend packets', () => {
    expect(parseMidiControlMessages(new Uint8Array([0xb0, 64, 127]))).toEqual([
      { type: 'control', channel: 0, control: 'sustain', value: 1 },
    ]);
    expect(parseMidiControlMessages(new Uint8Array([0xb2, 1, 64]))).toEqual([
      { type: 'control', channel: 2, control: 'modulation', value: 64 / 127 },
    ]);
    expect(parseMidiControlMessages(new Uint8Array([0xb0, 11, 100]))).toEqual([
      { type: 'control', channel: 0, control: 'expression', value: 100 / 127 },
    ]);
    const bendUp = parseMidiControlMessages(new Uint8Array([0xe0, 0x7f, 0x7f]));
    expect(bendUp[0]?.control).toBe('pitchBend');
    expect(bendUp[0]?.value).toBeCloseTo(1, 3);
  });

  it('commits, removes, clears, and undoes control points through store actions and ControllerLane UI', () => {
    const clipId = useStore.getState().project.tracks[0]!.clips[0]!.id;
    expect(commitMidiControlPoint(clipId, 'sustain', 1, 1)).toBe(true);
    const afterAdd = useStore.getState().project.tracks[0]!.clips[0]!.controlPoints ?? [];
    expect(afterAdd).toHaveLength(1);
    expect(afterAdd[0]!.control).toBe('sustain');

    const { getByRole, getByText } = render(
      <ControllerLane
        clipId={clipId}
        clipLengthBeats={8}
        control="sustain"
        points={afterAdd}
        ppb={40}
        snapBeats={0.5}
        width={320}
        height={64}
      />,
    );

    expect(getByRole('region', { name: /ペダル \(CC64\)/ })).toBeTruthy();
    fireEvent.click(getByText('クリア'));
    expect(useStore.getState().project.tracks[0]!.clips[0]!.controlPoints).toBeUndefined();

    // Undo restores the cleared point in 1 step
    useStore.getState().undo();
    const restored = useStore.getState().project.tracks[0]!.clips[0]!.controlPoints ?? [];
    expect(restored).toHaveLength(1);
    expect(removeMidiControlPoint(clipId, restored[0]!.id)).toBe(true);
    expect(useStore.getState().project.tracks[0]!.clips[0]!.controlPoints).toBeUndefined();
    expect(clearClipMidiControlLane(clipId, 'sustain')).toBe(false);
  });
});
