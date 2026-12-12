import { describe, expect, it } from 'vitest';
import {
  createEmptyProject,
  createMidiClip,
  createTrack,
  upsertMidiControlPoint,
} from '@cts/project-model';
import { parseMidiFile, projectToMidi } from '../src/index.js';

describe('SMF MIDI CC64 / CC1 / CC11 / Pitch Bend roundtrip', () => {
  it('exports and re-imports sustain, modulation, expression, and pitchBend points', () => {
    const base = createEmptyProject({ clock: () => new Date('2026-01-01T00:00:00.000Z') });
    const track = createTrack('Piano', 'instrument');
    const clip = createMidiClip(track.id, 0, 4);
    clip.notes = [{ id: 'n1', pitch: 60, startBeat: 0, durationBeats: 2, velocity: 100 }];
    track.clips.push(clip);
    let project = {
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
    project = upsertMidiControlPoint(project, track.id, clip.id, {
      id: 'cp-sus-on',
      control: 'sustain',
      beat: 0,
      value: 1,
    });
    project = upsertMidiControlPoint(project, track.id, clip.id, {
      id: 'cp-sus-off',
      control: 'sustain',
      beat: 3,
      value: 0,
    });
    project = upsertMidiControlPoint(project, track.id, clip.id, {
      id: 'cp-mod',
      control: 'modulation',
      beat: 1,
      value: 0.5,
    });
    project = upsertMidiControlPoint(project, track.id, clip.id, {
      id: 'cp-expr',
      control: 'expression',
      beat: 1.5,
      value: 0.75,
    });
    project = upsertMidiControlPoint(project, track.id, clip.id, {
      id: 'cp-pb',
      control: 'pitchBend',
      beat: 2,
      value: -0.5,
    });

    const bytes = projectToMidi(project);
    const parsed = parseMidiFile(bytes);
    const instrumentTrack = parsed.tracks.find((t) => t.notes.length > 0);
    expect(instrumentTrack).toBeDefined();
    const events = instrumentTrack?.controlEvents ?? [];
    expect(events).toHaveLength(5);

    const byControl = new Map(events.map((e) => [`${e.control}@${e.beat}`, e.value]));
    expect(byControl.get('sustain@0')).toBeCloseTo(1, 2);
    expect(byControl.get('sustain@3')).toBeCloseTo(0, 2);
    expect(byControl.get('modulation@1')).toBeCloseTo(0.5, 1);
    expect(byControl.get('expression@1.5')).toBeCloseTo(0.75, 1);
    expect(byControl.get('pitchBend@2')).toBeCloseTo(-0.5, 2);
  });
});
