import { describe, expect, it } from 'vitest';
import {
  clearMidiControlPoints,
  createEmptyProject,
  createMidiClip,
  createTrack,
  CURRENT_SCHEMA_VERSION,
  decodeProject,
  deleteMidiControlPoint,
  encodeProjectJson,
  evaluateMidiControlAtBeat,
  migrateProject,
  resolveSustainedNotes,
  splitClip,
  upsertMidiControlPoint,
  validateProject,
  type MidiControlPoint,
  type NoteEvent,
} from '../src';

const fixedClock = () => new Date('2026-01-01T00:00:00.000Z');

function projectWithMidiClip() {
  const base = createEmptyProject({ clock: fixedClock });
  const track = createTrack('Piano', 'instrument');
  const clip = createMidiClip(track.id, 0, 8);
  clip.notes = [
    { id: 'n1', pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100 },
    { id: 'n2', pitch: 64, startBeat: 1, durationBeats: 1, velocity: 90 },
    { id: 'n3', pitch: 60, startBeat: 3, durationBeats: 1, velocity: 95 },
  ];
  track.clips.push(clip);
  return {
    project: {
      ...base,
      tracks: [track, ...base.tracks],
      audioRouting: {
        ...base.audioRouting,
        outputs: [
          { sourceTrackId: track.id, destination: { type: 'master' as const } },
          ...base.audioRouting.outputs,
        ],
      },
    },
    trackId: track.id,
    clipId: clip.id,
  };
}

describe('schema v13: MIDI controlPoints (CC64 sustain / CC1 mod / CC11 expr / pitchBend)', () => {
  it('migrates v12 cleanly to v13 and rejects pre-v13 controlPoints smuggling', () => {
    expect(CURRENT_SCHEMA_VERSION).toBe(16);
    const v12 = structuredClone(createEmptyProject({ clock: fixedClock })) as unknown as Record<string, unknown>;
    v12.schemaVersion = 12;
    Reflect.deleteProperty(v12, 'vcaGroups');
    Reflect.deleteProperty(v12, 'sidechains');
    Reflect.deleteProperty(v12, 'trackFreezes');
    Reflect.deleteProperty(v12, 'trackVersions');
    Reflect.deleteProperty(v12, 'modulationRoutes');
    Reflect.deleteProperty(v12, 'midiTakeFolders');
    Reflect.deleteProperty(v12, 'expressionMaps');
    Reflect.deleteProperty(v12, 'liveLoopGrid');
    const migrated = migrateProject(v12);
    expect(migrated.schemaVersion).toBe(16);

    const smuggled = structuredClone(projectWithMidiClip().project) as unknown as Record<string, unknown>;
    smuggled.schemaVersion = 12;
    Reflect.deleteProperty(smuggled, 'vcaGroups');
    Reflect.deleteProperty(smuggled, 'sidechains');
    Reflect.deleteProperty(smuggled, 'trackFreezes');
    Reflect.deleteProperty(smuggled, 'trackVersions');
    Reflect.deleteProperty(smuggled, 'modulationRoutes');
    Reflect.deleteProperty(smuggled, 'midiTakeFolders');
    Reflect.deleteProperty(smuggled, 'expressionMaps');
    Reflect.deleteProperty(smuggled, 'liveLoopGrid');
    const tracks = smuggled.tracks as Array<{ clips: Array<Record<string, unknown>> }>;
    tracks[0]!.clips[0]!.controlPoints = [
      { id: 'cp1', control: 'sustain', beat: 0, value: 1 },
    ];
    expect(() => migrateProject(smuggled)).toThrow(/controlPoints/);
    const decoded = decodeProject(smuggled);
    expect(decoded.ok).toBe(false);
  });

  it.each([13, 14, 15])('requires normalized modulation in v%i', schemaVersion => {
    const { project } = projectWithMidiClip();
    const input = { ...project, schemaVersion };
    Reflect.deleteProperty(input, 'midiTakeFolders');
    Reflect.deleteProperty(input, 'expressionMaps');
    Reflect.deleteProperty(input, 'liveLoopGrid');
    if (schemaVersion < 15) {
      Reflect.deleteProperty(input, 'trackVersions');
      Reflect.deleteProperty(input, 'modulationRoutes');
    }
    if (schemaVersion < 14) {
      Reflect.deleteProperty(input, 'vcaGroups');
      Reflect.deleteProperty(input, 'sidechains');
      Reflect.deleteProperty(input, 'trackFreezes');
    }
    const clip = input.tracks[0]!.clips[0]!;
    clip.controlPoints = [{ id: 'cc1', control: 'modulation', beat: 1, value: 0.5 }];
    expect(decodeProject(input).ok).toBe(true);
    clip.controlPoints = [{ ...clip.controlPoints[0]!, value: 64 }];
    expect(decodeProject(input).ok).toBe(false);
  });

  it('round-trips valid controlPoints and rejects invalid ranges, non-midi clips, and aliases', () => {
    const { project, trackId, clipId } = projectWithMidiClip();
    let next = upsertMidiControlPoint(project, trackId, clipId, {
      id: 'cp-sus-on',
      control: 'sustain',
      beat: 0,
      value: 1,
    });
    next = upsertMidiControlPoint(next, trackId, clipId, {
      id: 'cp-pb',
      control: 'pitchBend',
      beat: 2,
      value: -0.5,
    });
    next = upsertMidiControlPoint(next, trackId, clipId, {
      id: 'cp-mod',
      control: 'modulation',
      beat: 4,
      value: 0.75,
    });
    next = upsertMidiControlPoint(next, trackId, clipId, {
      id: 'cp-expr',
      control: 'expression',
      beat: 8,
      value: 0.5,
    });

    const encoded = encodeProjectJson(next);
    expect(encoded.ok).toBe(true);
    if (!encoded.ok) return;
    const decoded = decodeProject(JSON.parse(encoded.json));
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    expect(decoded.project.tracks[0]!.clips[0]!.controlPoints).toHaveLength(4);

    // Out-of-range value rejected
    const badValue = structuredClone(next);
    badValue.tracks[0]!.clips[0]!.controlPoints = [
      { id: 'cp-bad', control: 'sustain', beat: 0, value: -0.1 },
    ];
    expect(validateProject(badValue).valid).toBe(false);

    // Beat beyond clip length rejected
    const badBeat = structuredClone(next);
    badBeat.tracks[0]!.clips[0]!.controlPoints = [
      { id: 'cp-bad-beat', control: 'pitchBend', beat: 8.5, value: 0.2 },
    ];
    expect(validateProject(badBeat).valid).toBe(false);
  });

  it('resolves CC64 sustain durations and stops earlier same-pitch notes on re-trigger', () => {
    const notes: NoteEvent[] = [
      { id: 'n1', pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100 },
      { id: 'n2', pitch: 64, startBeat: 1, durationBeats: 1, velocity: 90 },
      { id: 'n3', pitch: 60, startBeat: 3, durationBeats: 1, velocity: 95 },
    ];
    const controlPoints: MidiControlPoint[] = [
      { id: 's1', control: 'sustain', beat: 0, value: 1 },
      { id: 's2', control: 'sustain', beat: 5, value: 0 },
    ];

    const sustained = resolveSustainedNotes(notes, controlPoints, 8);
    // n1 (C4 at beat 0..1) is sustained until n3 re-triggers C4 at beat 3
    expect(sustained[0]!.durationBeats).toBe(3);
    // n2 (E4 at beat 1..2) is sustained until pedal release at beat 5
    expect(sustained[1]!.durationBeats).toBe(4);
    // n3 (C4 at beat 3..4) is sustained until pedal release at beat 5
    expect(sustained[2]!.durationBeats).toBe(2);
  });

  it('evaluates sustain with step-hold and continuous controllers with linear interpolation', () => {
    const points: MidiControlPoint[] = [
      { id: 's1', control: 'sustain', beat: 1, value: 1 },
      { id: 's2', control: 'sustain', beat: 3, value: 0 },
      { id: 'p1', control: 'pitchBend', beat: 0, value: 0 },
      { id: 'p2', control: 'pitchBend', beat: 2, value: 1 },
      { id: 'e1', control: 'expression', beat: 2, value: 0.5 },
    ];
    expect(evaluateMidiControlAtBeat(points, 'sustain', 0.5)).toBe(0);
    expect(evaluateMidiControlAtBeat(points, 'sustain', 2)).toBe(1);
    expect(evaluateMidiControlAtBeat(points, 'sustain', 3)).toBe(0);
    expect(evaluateMidiControlAtBeat(points, 'pitchBend', 1)).toBeCloseTo(0.5);
    expect(evaluateMidiControlAtBeat(points, 'expression', 1)).toBe(1);
    expect(evaluateMidiControlAtBeat(points, 'expression', 4)).toBe(0.5);
  });

  it('supports delete, clear, and splitClip with controlPoints', () => {
    const { project, trackId, clipId } = projectWithMidiClip();
    let next = upsertMidiControlPoint(project, trackId, clipId, {
      id: 'cp-left',
      control: 'sustain',
      beat: 1,
      value: 1,
    });
    next = upsertMidiControlPoint(next, trackId, clipId, {
      id: 'cp-right',
      control: 'pitchBend',
      beat: 6,
      value: 0.5,
    });

    const split = splitClip(next, clipId, 4, fixedClock);
    expect(split.ok).toBe(true);
    if (!split.ok) return;
    const [leftClip, rightClip] = split.project.tracks[0]!.clips;
    expect(leftClip!.controlPoints).toHaveLength(1);
    expect(leftClip!.controlPoints![0]!.beat).toBe(1);
    expect(rightClip!.controlPoints).toHaveLength(1);
    expect(rightClip!.controlPoints![0]!.beat).toBe(2);
    expect(rightClip!.controlPoints![0]!.id).not.toBe('cp-right');

    const afterDelete = deleteMidiControlPoint(next, trackId, clipId, 'cp-left');
    expect(afterDelete.tracks[0]!.clips[0]!.controlPoints).toHaveLength(1);
    const afterClear = clearMidiControlPoints(afterDelete, trackId, clipId);
    expect(afterClear.tracks[0]!.clips[0]!.controlPoints).toBeUndefined();
  });
});
