import { describe, expect, it } from 'vitest';
import {
  addAutomationPoint,
  addChordEvent,
  addSection,
  addTempoMapEvent,
  addTimeSignatureMapEvent,
  appendAudioTrackClip,
  beatToSecondsAt,
  compileMusicalTime,
  createAudioTrackClip,
  createDefaultProject,
  createDrumClip,
  createMidiClip,
  deleteSection,
  duplicateClip,
  duplicateSection,
  encodeProjectJson,
  evaluateAutomationCurve,
  flattenSectionChainToProject,
  groupAudioClipsIntoTakeFolder,
  MAX_PROJECT_LENGTH_BARS,
  moveSection,
  sectionBeatRange,
  setProjectLengthBars,
  tempoBpmAtBeat,
  validateProject,
  type Clock,
  type Project,
} from '../src/index';

const fixedClock: Clock = () => new Date('2026-11-30T10:00:00.000Z');

describe('section edits with tempo ramps', () => {
  it.each([
    ['duplicate', (p: Project) => duplicateSection(p, 'tail', fixedClock)],
    ['move', (p: Project) => moveSection(p, 'tail', 1, fixedClock)],
    ['delete', (p: Project) => deleteSection(p, 'tail', fixedClock)],
  ] as const)('keeps an equal-BPM ramp start when editors %s a later section', (_, edit) => {
    let project = createDefaultProject({ lengthBars: 8, bpm: 120 });
    project = { ...project, sections: [], chordTrack: [] };
    project = addSection(project, {
      id: 'tail', name: 'Tail', type: 'verse', startBar: 3, lengthBars: 1,
    }, fixedClock);
    project = addSection(project, {
      id: 'neighbor', name: 'Neighbor', type: 'chorus', startBar: 4, lengthBars: 1,
    }, fixedClock);
    project.tempoMap = [
      { id: 'start', beat: 0, bpm: 120 },
      { id: 'ramp', beat: 4, bpm: 120, curve: 'linear' },
      { id: 'end', beat: 8, bpm: 180 },
    ];

    const result = edit(project);
    expect(result.ok).toBe(true);
    expect(result.project.tempoMap).toEqual(project.tempoMap);
  });

  it('samples both ends of a duplicated slice inside a ramp', () => {
    let project = createDefaultProject({ lengthBars: 8, bpm: 60 });
    project = { ...project, sections: [], chordTrack: [] };
    project = addSection(project, {
      id: 'slice', name: 'Slice', type: 'verse', startBar: 1, lengthBars: 1,
    }, fixedClock);
    project.tempoMap = [
      { id: 'start', beat: 0, bpm: 60, curve: 'linear' },
      { id: 'end', beat: 12, bpm: 180 },
      { id: 'terminal', beat: project.lengthBeats, bpm: 180, curve: 'linear' },
    ];

    const result = duplicateSection(project, 'slice', fixedClock);
    expect(result.ok).toBe(true);
    expect(result.project.tempoMap).toContainEqual(expect.objectContaining({
      beat: 8, bpm: 100, curve: 'linear',
    }));
    expect(result.project.tempoMap.at(-1)).toEqual({
      id: 'terminal', beat: result.project.lengthBeats, bpm: 180, curve: 'linear',
    });
    const time = compileMusicalTime(result.project);
    expect(tempoBpmAtBeat(time, 6)).toBeCloseTo(120, 10);
    expect(tempoBpmAtBeat(time, 10)).toBeCloseTo(120, 10);
    expect(tempoBpmAtBeat(time, 12)).toBeCloseTo(140, 10);
    const original = compileMusicalTime(project);
    expect(beatToSecondsAt(time, 12) - beatToSecondsAt(time, 8)).toBeCloseTo(
      beatToSecondsAt(original, 8) - beatToSecondsAt(original, 4), 10,
    );
  });
});

function makeTwoSectionProject(): Project {
  let p = createDefaultProject({ title: 'Section Test', bpm: 120, lengthBars: 8 });
  // Ensure clean sections: A [0..4), B [4..8)
  p = { ...p, sections: [], chordTrack: [] };
  p = addSection(p, { id: 'sec-a', name: 'Aメロ', type: 'verse', startBar: 0, lengthBars: 4 }, fixedClock);
  p = addSection(p, { id: 'sec-b', name: 'サビ', type: 'chorus', startBar: 4, lengthBars: 4 }, fixedClock);
  p = addChordEvent(
    p,
    { id: 'ch-1', startBeat: 0, durationBeats: 8, symbol: 'C', root: 'C', quality: 'maj', notes: [0, 4, 7] },
    fixedClock,
  );
  p = addChordEvent(
    p,
    { id: 'ch-2', startBeat: 16, durationBeats: 8, symbol: 'G', root: 'G', quality: 'maj', notes: [7, 11, 2] },
    fixedClock,
  );

  // Place deterministic clips on first instrument track and drum track
  const instTrack = p.tracks.find((t) => t.type === 'instrument')!;
  const drumTrack = p.tracks.find((t) => t.type === 'drum')!;
  const clipA = {
    ...createMidiClip(instTrack.id, 0, 16),
    id: 'clip-a',
    notes: [{ id: 'n-a1', pitch: 60, startBeat: 0, durationBeats: 2, velocity: 100 }],
  };
  const clipB = {
    ...createMidiClip(instTrack.id, 16, 16),
    id: 'clip-b',
    notes: [{ id: 'n-b1', pitch: 67, startBeat: 4, durationBeats: 2, velocity: 90 }],
  };
  const drumA = {
    ...createDrumClip(drumTrack.id, 0, 16),
    id: 'drum-a',
    drumEvents: [{ id: 'd-a1', lane: 'kick' as const, stepIndex: 0, velocity: 100 }],
  };
  const drumB = {
    ...createDrumClip(drumTrack.id, 16, 16),
    id: 'drum-b',
    drumEvents: [{ id: 'd-b1', lane: 'snare' as const, stepIndex: 4, velocity: 110 }],
  };

  p = {
    ...p,
    tracks: p.tracks.map((t) => {
      if (t.id === instTrack.id) return { ...t, clips: [clipA, clipB] };
      if (t.id === drumTrack.id) return { ...t, clips: [drumA, drumB] };
      return { ...t, clips: [] };
    }),
  };
  expect(validateProject(p).errors).toEqual([]);
  return p;
}

describe('section edits with insert automation in v14', () => {
  function insertProject() {
    const project = makeTwoSectionProject();
    const track = project.tracks.find(t => t.type === 'instrument')!;
    track.effects = [
      { id: 'filter', type: 'filter', enabled: true, params: { cutoff: 2000 } },
      { id: 'compressor', type: 'compressor', enabled: true, params: { threshold: -18 } },
    ];
    project.automationLanes = ([['filter', 'cutoff'], ['compressor', 'threshold']] as const)
      .map(([effectId, param]) => ({
        id: `lane-${param}`,
        target: { type: 'track-insert-param', trackId: track.id, effectId, param },
        bypassed: false,
        points: [{ id: `point-${param}`, beat: 8, value: 0.5, interpolation: 'hold' }],
      }));
    expect(validateProject(project).errors).toEqual([]);
    return project;
  }

  it.each([
    ['duplicate', (p: Project) => duplicateSection(p, 'sec-a', fixedClock)],
    ['move', (p: Project) => moveSection(p, 'sec-a', 1, fixedClock)],
  ] as const)('keeps insert lanes valid after %s', (_, edit) => {
    const result = edit(insertProject());
    expect(result.ok).toBe(true);
    expect(validateProject(result.project).errors).toEqual([]);
    expect(encodeProjectJson(result.project).ok).toBe(true);
  });

  it('clamps insert values before the first point when repeating a section', () => {
    const result = flattenSectionChainToProject(insertProject(), [
      { id: 'repeat', sectionId: 'sec-a', repeats: 2 },
    ]);
    expect(result).not.toBeNull();
    expect(result!.automationLanes.map(lane => lane.points.find(p => p.beat === 16)?.value))
      .toEqual([1, 0]);
    expect(validateProject(result!).errors).toEqual([]);
    expect(encodeProjectJson(result!).ok).toBe(true);
  });
});

let audioSeq = 0;
function addReadyAudio(project: Project, startBeat: number, lengthBeats: number): { project: Project; clipId: string; trackId: string } {
  audioSeq += 1;
  const sampleRate = 48_000;
  // At 120 BPM, 1 beat = 0.5s = 24,000 frames
  const frameCount = Math.round(lengthBeats * 24_000);
  const res = createAudioTrackClip(
    project,
    {
      id: `asset-test-${audioSeq}`,
      availability: 'ready',
      checksumSha256: String(audioSeq).padStart(64, 'a'),
      originalName: `vocal-${audioSeq}.wav`,
      mediaType: 'audio/wav',
      byteLength: frameCount * 4,
      sampleRate,
      channelCount: 2,
      frameCount,
    },
    {
      trackName: `Vocal ${audioSeq}`,
      startBeat,
    },
    fixedClock,
  );
  if (!res.ok) throw new Error(res.error.message);
  return { project: res.project, clipId: res.clipId, trackId: res.trackId };
}

function addReadyAudioTakeFolder(
  project: Project,
  startBeat: number,
  lengthBeats: number,
): Project {
  const first = addReadyAudio(project, startBeat, lengthBeats);
  audioSeq += 1;
  const frameCount = Math.round(lengthBeats * 24_000);
  const second = appendAudioTrackClip(
    first.project,
    first.trackId,
    {
      id: `asset-test-${audioSeq}`,
      availability: 'ready',
      checksumSha256: String(audioSeq).padStart(64, 'b'),
      originalName: `vocal-take-${audioSeq}.wav`,
      mediaType: 'audio/wav',
      byteLength: frameCount * 4,
      sampleRate: 48_000,
      channelCount: 2,
      frameCount,
    },
    { startBeat },
    fixedClock,
  );
  if (!second.ok) throw new Error(second.error.message);
  const grouped = groupAudioClipsIntoTakeFolder(
    second.project,
    [first.clipId, second.clipId],
  );
  if (!grouped.ok) throw new Error(grouped.error.message);
  return grouped.project;
}

describe('sectionBeatRange', () => {
  it('returns beat range under single and mixed time signatures', () => {
    let p = makeTwoSectionProject();
    expect(sectionBeatRange(p, 'sec-a')).toEqual({ startBeat: 0, endBeat: 16 });
    expect(sectionBeatRange(p, 'sec-b')).toEqual({ startBeat: 16, endBeat: 32 });
    expect(sectionBeatRange(p, 'missing')).toBeNull();

    // Trim bar 4..8 clips to 12 beats and shorten to 7 bars (28 beats), then switch beat 16 to 3/4 -> 8 bars
    p = {
      ...p,
      tracks: p.tracks.map((t) => ({
        ...t,
        clips: t.clips.map((c) => (c.startBeat === 16 ? { ...c, lengthBeats: 12 } : c)),
      })),
    };
    const shrunk = setProjectLengthBars(p, 7);
    expect(shrunk.ok).toBe(true);
    if (!shrunk.ok) return;
    const ts = addTimeSignatureMapEvent(shrunk.project, { beat: 16, numerator: 3, denominator: 4 });
    expect(ts.ok).toBe(true);
    if (!ts.ok) return;
    p = ts.project;
    // Restore sec-b lengthBars to 4 (it was trimmed to 3 by setProjectLengthBars(7))
    p = { ...p, sections: p.sections.map((s) => (s.id === 'sec-b' ? { ...s, lengthBars: 4 } : s)) };
    expect(sectionBeatRange(p, 'sec-a')).toEqual({ startBeat: 0, endBeat: 16 });
    expect(sectionBeatRange(p, 'sec-b')).toEqual({ startBeat: 16, endBeat: 28 });
  });
});

describe('duplicateSection', () => {
  it('duplicates clips, chords, and sections and shifts later content', () => {
    const p = makeTwoSectionProject();
    const res = duplicateSection(p, 'sec-a', fixedClock);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.project.lengthBars).toBe(12);
    expect(res.project.lengthBeats).toBe(48);
    expect(res.project.sections.map((s) => [s.name, s.startBar, s.lengthBars])).toEqual([
      ['Aメロ', 0, 4],
      ['Aメロ', 4, 4],
      ['サビ', 8, 4],
    ]);

    const inst = res.project.tracks.find((t) => t.type === 'instrument')!;
    expect(inst.clips.map((c) => [c.startBeat, c.notes?.[0]?.pitch]).sort((a, b) => Number(a[0]) - Number(b[0]))).toEqual([
      [0, 60],
      [16, 60],
      [32, 67],
    ]);

    expect(res.project.chordTrack.map((c) => [c.symbol, c.startBeat])).toEqual([
      ['C', 0],
      ['C', 16],
      ['G', 32],
    ]);
    expect(validateProject(res.project).errors).toEqual([]);
    expect(encodeProjectJson(res.project).ok).toBe(true);
  });

  it('splits boundary-crossing MIDI clips and chords before duplicating', () => {
    let p = makeTwoSectionProject();
    const inst = p.tracks.find((t) => t.type === 'instrument')!;
    // One clip spanning bars 0..8 with notes in both halves (none crossing beat 16)
    p = {
      ...p,
      tracks: p.tracks.map((t) =>
        t.id === inst.id
          ? {
              ...t,
              clips: [
                {
                  ...createMidiClip(inst.id, 0, 32),
                  id: 'clip-span',
                  notes: [
                    { id: 'n1', pitch: 60, startBeat: 2, durationBeats: 2, velocity: 100 },
                    { id: 'n2', pitch: 64, startBeat: 18, durationBeats: 2, velocity: 100 },
                  ],
                },
              ],
            }
          : t,
      ),
      chordTrack: [
        { id: 'ch-span', startBeat: 8, durationBeats: 16, symbol: 'F', root: 'F', quality: 'maj', notes: [5, 9, 0] },
      ],
    };

    const res = duplicateSection(p, 'sec-a', fixedClock);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const updatedInst = res.project.tracks.find((t) => t.id === inst.id)!;
    const sortedClips = [...updatedInst.clips].sort((a, b) => a.startBeat - b.startBeat);
    expect(sortedClips.map((c) => [c.startBeat, c.lengthBeats])).toEqual([
      [0, 16],
      [16, 16],
      [32, 16],
    ]);
    expect(res.project.chordTrack.map((c) => [c.startBeat, c.durationBeats])).toEqual([
      [8, 8],
      [24, 8],
      [32, 8],
    ]);
  });

  it('preserves the interior of a curve split by section duplication', () => {
    const project = makeTwoSectionProject();
    const trackId = project.tracks.find((t) => t.type === 'instrument')!.id;
    const target = { type: 'track-volume' as const, trackId };
    const first = addAutomationPoint(project, {
      target, beat: 0, value: 0, interpolation: 'linear', curve: -1,
    });
    if (!first.ok) throw new Error('first point');
    const last = addAutomationPoint(first.project, {
      target, beat: 32, value: 1, interpolation: 'hold',
    });
    if (!last.ok) throw new Error('last point');
    const result = duplicateSection(last.project, 'sec-a', fixedClock);
    if (!result.ok) throw new Error('duplicate');
    const { points } = result.project.automationLanes[0]!;
    const nextIndex = points.findIndex(point => point.beat > 40);
    const before = points[nextIndex - 1]!;
    const after = points[nextIndex]!;
    const value = evaluateAutomationCurve(
      before.value, after.value, (40 - before.beat) / (after.beat - before.beat), before.curve,
    );
    expect(Math.abs(value - evaluateAutomationCurve(0, 1, 24 / 32, -1))).toBeLessThan(0.01);
    expect(points).toEqual(expect.arrayContaining([
      expect.objectContaining({ beat: 0, value: 0 }),
      expect.objectContaining({ beat: 16, value: 0 }),
      expect.objectContaining({ beat: 32, value: 0.0625 }),
      expect.objectContaining({ beat: 48, value: 1 }),
    ]));
    expect(points.every(point => point.curve === undefined)).toBe(true);
  });

  it('samples a copied slice inside a curve and retains a later intact curve', () => {
    const project = makeTwoSectionProject();
    const trackId = project.tracks.find(track => track.type === 'instrument')!.id;
    const result = duplicateSection({
      ...project,
      sections: [{ ...project.sections[0]!, startBar: 2, lengthBars: 2 }],
      automationLanes: [{
        id: 'shaped-lane',
        target: { type: 'track-volume', trackId },
        bypassed: false,
        points: [
          { id: 'curve-start', beat: 0, value: 0, interpolation: 'linear', curve: 1 },
          { id: 'intact-start', beat: 24, value: 1, interpolation: 'linear', curve: -1 },
          { id: 'curve-end', beat: 32, value: 0, interpolation: 'hold' },
        ],
      }],
    }, 'sec-a', fixedClock);

    expect(result.ok).toBe(true);
    const { points } = result.project.automationLanes[0]!;
    const middle = 20.1;
    const nextIndex = points.findIndex(point => point.beat > middle);
    const before = points[nextIndex - 1]!;
    const after = points[nextIndex]!;
    const ratio = (middle - before.beat) / (after.beat - before.beat);
    expect(before.curve).toBeUndefined();
    expect(evaluateAutomationCurve(before.value, after.value, ratio)).toBeCloseTo(
      evaluateAutomationCurve(0, 1, (middle - 8) / 24, 1), 3,
    );
    expect(points.find(point => point.id === 'intact-start')).toMatchObject({ beat: 32, curve: -1 });
  });

  it('shifts tempoMap, timeSignatureMap, and automationLanes cleanly', () => {
    let p = makeTwoSectionProject();
    const tRes = addTempoMapEvent(p, { beat: 8, bpm: 140 });
    expect(tRes.ok).toBe(true);
    if (!tRes.ok) return;
    p = tRes.project;

    const tRes2 = addTempoMapEvent(p, { beat: 16, bpm: 100 });
    expect(tRes2.ok).toBe(true);
    if (!tRes2.ok) return;
    p = tRes2.project;

    const inst = p.tracks.find((t) => t.type === 'instrument')!;
    const a1 = addAutomationPoint(p, { target: { type: 'track-volume', trackId: inst.id }, beat: 0, value: 0.5, interpolation: 'linear' });
    if (!a1.ok) throw new Error('a1');
    const a2 = addAutomationPoint(a1.project, { target: { type: 'track-volume', trackId: inst.id }, beat: 16, value: 1.0, interpolation: 'hold' });
    if (!a2.ok) throw new Error('a2');
    const a3 = addAutomationPoint(a2.project, { target: { type: 'track-volume', trackId: inst.id }, beat: 24, value: 0.25, interpolation: 'hold' });
    if (!a3.ok) throw new Error('a3');
    p = a3.project;

    const res = duplicateSection(p, 'sec-a', fixedClock);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    // Tempo map: [0:120, 8:140] duplicated to [16:120, 24:140], then [32:100]
    expect(res.project.tempoMap.map((e) => [e.beat, e.bpm])).toEqual([
      [0, 120],
      [8, 140],
      [16, 120],
      [24, 140],
      [32, 100],
    ]);

    const lane = res.project.automationLanes.find((l) => l.target.trackId === inst.id)!;
    expect(lane.points.map((pt) => [pt.beat, pt.value])).toEqual([
      [0, 0.5],
      [16, 0.5],
      [32, 1.0],
      [40, 0.25],
    ]);
  });

  it('duplicates audio clips and audio take folders inside the section', () => {
    let p = makeTwoSectionProject();
    const audio1 = addReadyAudio(p, 0, 8);
    p = audio1.project;
    // Also create a take folder inside sec-a at beats [8..12)
    p = addReadyAudioTakeFolder(p, 8, 4);

    const res = duplicateSection(p, 'sec-a', fixedClock);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const audioTrack = res.project.tracks.find((t) => t.id === audio1.trackId)!;
    expect(audioTrack.clips.map((c) => c.startBeat).sort((a, b) => a - b)).toEqual([0, 16]);
    expect(res.project.audioTakeFolders.map((f) => f.startBeat).sort((a, b) => a - b)).toEqual([8, 24]);
    // Ensure cloned take folder has distinct IDs and valid take references
    const [f1, f2] = res.project.audioTakeFolders;
    expect(f1!.id).not.toBe(f2!.id);
    expect(f2!.compSegments[0]!.takeId).toBe(f2!.takes[0]!.id);
    expect(validateProject(res.project).errors).toEqual([]);
  });

  it('refuses when song would exceed MAX_PROJECT_LENGTH_BARS', () => {
    let p = makeTwoSectionProject();
    const grown = setProjectLengthBars(p, MAX_PROJECT_LENGTH_BARS);
    expect(grown.ok).toBe(true);
    if (!grown.ok) return;
    p = grown.project;

    const res = duplicateSection(p, 'sec-a', fixedClock);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe('songTooLong');
    expect(res.project).toBe(p);
  });

  it('refuses when a looping clip or take folder crosses a section boundary', () => {
    let p = makeTwoSectionProject();
    const inst = p.tracks.find((t) => t.type === 'instrument')!;
    p = {
      ...p,
      tracks: p.tracks.map((t) =>
        t.id === inst.id
          ? {
              ...t,
              clips: [
                {
                  ...createMidiClip(inst.id, 8, 16),
                  id: 'clip-loop',
                  loop: true,
                  notes: [{ id: 'nl1', pitch: 60, startBeat: 0, durationBeats: 2, velocity: 100 }],
                },
              ],
            }
          : t,
      ),
    };
    const loopRes = duplicateSection(p, 'sec-a', fixedClock);
    expect(loopRes.ok).toBe(false);
    if (!loopRes.ok) expect(loopRes.code).toBe('loopingClip');

    // Now test crossing take folder
    const p2 = addReadyAudioTakeFolder(makeTwoSectionProject(), 12, 8); // crosses beat 16
    const folderRes = duplicateSection(p2, 'sec-a', fixedClock);
    expect(folderRes.ok).toBe(false);
    if (!folderRes.ok) expect(folderRes.code).toBe('crossingTakeFolder');
  });
});

describe('moveSection', () => {
  it('swaps adjacent sections along with clips, chords, and tempoMap', () => {
    let p = makeTwoSectionProject();
    const tRes = addTempoMapEvent(p, { beat: 16, bpm: 150 });
    if (!tRes.ok) throw new Error('tempo');
    p = tRes.project;

    const res = moveSection(p, 'sec-a', 1, fixedClock);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.project.sections.map((s) => [s.id, s.startBar, s.lengthBars])).toEqual([
      ['sec-a', 4, 4],
      ['sec-b', 0, 4],
    ]);
    const inst = res.project.tracks.find((t) => t.type === 'instrument')!;
    expect(inst.clips.map((c) => [c.id, c.startBeat])).toEqual([
      ['clip-a', 16],
      ['clip-b', 0],
    ]);
    expect(res.project.chordTrack.map((c) => [c.symbol, c.startBeat])).toEqual([
      ['G', 0],
      ['C', 16],
    ]);
    // Beat 0 now has B's 150 BPM, beat 16 has A's 120 BPM
    expect(res.project.bpm).toBe(150);
    expect(res.project.tempoMap.map((e) => [e.beat, e.bpm])).toEqual([
      [0, 150],
      [16, 120],
    ]);
    expect(validateProject(res.project).errors).toEqual([]);
  });

  it('swaps sections with different time signatures and updates project.timeSignature', () => {
    let p = makeTwoSectionProject();
    // Clip B and drum B start at beat 16 with length 12 (fits 4 bars of 3/4)
    p = {
      ...p,
      tracks: p.tracks.map((t) => ({
        ...t,
        clips: t.clips.map((c) => (c.startBeat === 16 ? { ...c, lengthBeats: 12 } : c)),
      })),
    };
    const shrunk = setProjectLengthBars(p, 7);
    expect(shrunk.ok).toBe(true);
    if (!shrunk.ok) return;
    // sec-a [0..4) in 4/4 (16 beats), sec-b [4..8) in 3/4 (12 beats)
    const ts = addTimeSignatureMapEvent(shrunk.project, { beat: 16, numerator: 3, denominator: 4 });
    expect(ts.ok).toBe(true);
    if (!ts.ok) return;
    p = { ...ts.project, sections: ts.project.sections.map((s) => (s.id === 'sec-b' ? { ...s, lengthBars: 4 } : s)) };

    const res = moveSection(p, 'sec-b', -1, fixedClock);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.project.timeSignature).toEqual([3, 4]);
    expect(res.project.timeSignatureMap.map((e) => [e.beat, e.numerator, e.denominator])).toEqual([
      [0, 3, 4],
      [12, 4, 4],
    ]);
    expect(validateProject(res.project).errors).toEqual([]);
  });

  it('refuses noNeighbor and overlappingSections', () => {
    const p = makeTwoSectionProject();
    const noLeft = moveSection(p, 'sec-a', -1, fixedClock);
    expect(noLeft.ok).toBe(false);
    if (!noLeft.ok) expect(noLeft.code).toBe('noNeighbor');

    const noRight = moveSection(p, 'sec-b', 1, fixedClock);
    expect(noRight.ok).toBe(false);
    if (!noRight.ok) expect(noRight.code).toBe('noNeighbor');

    const overlapped: Project = {
      ...p,
      sections: [
        { id: 'sec-a', name: 'A', type: 'verse', startBar: 0, lengthBars: 5 },
        { id: 'sec-b', name: 'B', type: 'chorus', startBar: 4, lengthBars: 4 },
      ],
    };
    const overlapRes = moveSection(overlapped, 'sec-a', 1, fixedClock);
    expect(overlapRes.ok).toBe(false);
    if (!overlapRes.ok) expect(overlapRes.code).toBe('overlappingSections');
  });

  it('swaps non-adjacent sections of unequal length and preserves the gap between them', () => {
    let p = makeTwoSectionProject();
    // sec-a: bars 0..2 (beats 0..8), gap: bars 2..4 (beats 8..16), sec-b: bars 4..8 (beats 16..32)
    const inst = p.tracks.find((t) => t.type === 'instrument')!;
    p = {
      ...p,
      sections: [
        { id: 'sec-a', name: 'Intro', type: 'intro', startBar: 0, lengthBars: 2 },
        { id: 'sec-b', name: 'Chorus', type: 'chorus', startBar: 4, lengthBars: 4 },
      ],
      tracks: p.tracks.map((t) =>
        t.id === inst.id
          ? {
              ...t,
              clips: [
                { ...createMidiClip(inst.id, 0, 8), id: 'clip-a', notes: [{ id: 'na', pitch: 60, startBeat: 0, durationBeats: 2, velocity: 100 }] },
                { ...createMidiClip(inst.id, 8, 8), id: 'clip-gap', notes: [{ id: 'ng', pitch: 62, startBeat: 0, durationBeats: 2, velocity: 100 }] },
                { ...createMidiClip(inst.id, 16, 16), id: 'clip-b', notes: [{ id: 'nb', pitch: 67, startBeat: 0, durationBeats: 2, velocity: 100 }] },
              ],
            }
          : { ...t, clips: [] },
      ),
      chordTrack: [],
    };
    const res = moveSection(p, 'sec-a', 1, fixedClock);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.project.sections.map((s) => [s.id, s.startBar, s.lengthBars])).toEqual([
      ['sec-a', 6, 2],
      ['sec-b', 0, 4],
    ]);
    const updatedInst = res.project.tracks.find((t) => t.id === inst.id)!;
    expect(updatedInst.clips.map((c) => [c.id, c.startBeat]).sort((a, b) => Number(a[1]) - Number(b[1]))).toEqual([
      ['clip-b', 0],
      ['clip-gap', 16],
      ['clip-a', 24],
    ]);
    expect(validateProject(res.project).errors).toEqual([]);
  });
});

describe('deleteSection', () => {
  it('deletes section content, shifts later content forward, and shrinks song length', () => {
    const p = makeTwoSectionProject();
    const res = deleteSection(p, 'sec-a', fixedClock);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.project.lengthBars).toBe(4);
    expect(res.project.lengthBeats).toBe(16);
    expect(res.project.sections.map((s) => [s.id, s.startBar, s.lengthBars])).toEqual([
      ['sec-b', 0, 4],
    ]);
    const inst = res.project.tracks.find((t) => t.type === 'instrument')!;
    expect(inst.clips.map((c) => [c.id, c.startBeat])).toEqual([['clip-b', 0]]);
    expect(res.project.chordTrack.map((c) => [c.symbol, c.startBeat])).toEqual([['G', 0]]);
    expect(validateProject(res.project).errors).toEqual([]);
  });

  it('unlinks surviving aliases when their link source is inside the deleted section', () => {
    let p = makeTwoSectionProject();
    // Replace clip-b with a linked copy of clip-a
    const inst = p.tracks.find((t) => t.type === 'instrument')!;
    p = {
      ...p,
      tracks: p.tracks.map((t) =>
        t.id === inst.id ? { ...t, clips: t.clips.filter((c) => c.id !== 'clip-b') } : t,
      ),
    };
    const linked = duplicateClip(p, 'clip-a', { linked: true, startBeat: 16 }, fixedClock);
    expect(linked.ok).toBe(true);
    if (!linked.ok) return;
    p = linked.project;

    const res = deleteSection(p, 'sec-a', fixedClock);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const updatedInst = res.project.tracks.find((t) => t.id === inst.id)!;
    expect(updatedInst.clips).toHaveLength(1);
    const survivor = updatedInst.clips[0]!;
    expect(survivor.startBeat).toBe(0);
    expect(survivor.aliasOf).toBeUndefined();
    expect(survivor.notes?.map((n) => n.pitch)).toEqual([60]);
    expect(validateProject(res.project).errors).toEqual([]);
  });

  it('prunes unreferenced audioAssets when deleting audio clips in the section', () => {
    let p = makeTwoSectionProject();
    const audio = addReadyAudio(p, 0, 8);
    p = audio.project;
    expect(p.audioAssets).toHaveLength(1);

    const res = deleteSection(p, 'sec-a', fixedClock);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.project.audioAssets).toHaveLength(0);
    expect(validateProject(res.project).errors).toEqual([]);
  });

  it('handles deleting a section that covers the entire song by leaving a valid 1-bar song', () => {
    let p = makeTwoSectionProject();
    p = {
      ...p,
      sections: [{ id: 'sec-all', name: 'All', type: 'verse', startBar: 0, lengthBars: 8 }],
    };
    const res = deleteSection(p, 'sec-all', fixedClock);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.project.lengthBars).toBe(1);
    expect(res.project.lengthBeats).toBe(4);
    expect(res.project.sections).toEqual([]);
    expect(res.project.tracks.every((t) => t.clips.length === 0)).toBe(true);
    expect(validateProject(res.project).errors).toEqual([]);
  });
});
