// Loop-range WAV export (P53). The synth and track graph are replaced by
// recorders so the test can assert absolute scheduling times and the trim.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertScheduleEventBudget,
  createDefaultProject,
  createEmptyProject,
  createInstrumentTrack,
  createMidiClip,
  createNoteEvent,
  preflightScheduleEventBudget,
  resolveExportRange,
  ScheduleEventLimitError,
  WAV_SCHEDULE_EVENT_BUDGET,
  type Project,
} from '@cts/project-model';

const recorded = vi.hoisted(() => ({
  notes: [] as Array<{
    pitch: number;
    time: number;
    duration: number;
    detune?: (param: unknown, stopTime: number) => void;
  }>,
  automation: [] as Array<{ trackId: string; type: string; value: number; time: number }>,
}));

vi.mock('../src/audio/synth', () => ({
  SynthVoiceManager: class {
    noteOn(
      pitch: number,
      time: number,
      duration: number,
      _velocity: unknown,
      _options: unknown,
      detune?: (param: unknown, stopTime: number) => void,
    ): void {
      recorded.notes.push({ pitch, time, duration, ...(detune ? { detune } : {}) });
    }
    dispose(): void {}
  },
}));

vi.mock('../src/audio/drums', () => ({
  createNoiseBuffer: () => ({}),
  DrumVoiceManager: class {
    trigger(): void {}
    dispose(): void {}
  },
}));

vi.mock('../src/audio/graph', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/audio/graph')>();
  return {
    ...actual,
    buildTrackGraphs: (
      _ctx: unknown,
      _destination: unknown,
      project: Project,
    ) => new Map(project.tracks.map((track) => [track.id, {
      input: {},
      scheduleAutomation: (type: string, value: number, time: number) => {
        recorded.automation.push({ trackId: track.id, type, value, time });
      },
      dispose: () => undefined,
    }])),
  };
});

vi.mock('../src/audio/m4aEncoder', async (original) => ({
  ...(await original<typeof import('../src/audio/m4aEncoder')>()),
  encodePcmToM4a: vi.fn<typeof import('../src/audio/m4aEncoder').encodePcmToM4a>(),
}));

import { encodePcmToM4a } from '../src/audio/m4aEncoder';
import { buildScheduleEvents } from '../src/audio/events';
import { getReservedHeavyAudioResourceBytes } from '../src/audio/audioResourceReservation';
import { buildWavScheduleEvents, encodeWav, renderProjectToM4a, renderProjectToWav } from '../src/audio/wav';
import { sha256Hex } from '../src/audio/audioAssetResolver';

const RATE = 44_100;

function installContext(frames: () => number, sample: (index: number) => number = (index) => index / 1_000_000) {
  const node = () => ({
    gain: { value: 1, setValueAtTime: vi.fn(), cancelScheduledValues: vi.fn(), linearRampToValueAtTime: vi.fn() },
    threshold: { value: 0 }, knee: { value: 0 }, ratio: { value: 0 }, attack: { value: 0 }, release: { value: 0 },
    connect: vi.fn(),
    disconnect: vi.fn(),
  });
  const contextArgs: number[][] = [];
  const context = {
    destination: {},
    createGain: vi.fn(node),
    createDynamicsCompressor: vi.fn(node),
    startRendering: vi.fn(async () => {
      const length = frames();
      // Sample value = frame index, so a trim is visible in the encoded bytes.
      const channel = Float32Array.from({ length }, (_, index) => sample(index));
      return {
        numberOfChannels: 2,
        sampleRate: RATE,
        length,
        getChannelData: () => channel,
      } as unknown as AudioBuffer;
    }),
  };
  vi.stubGlobal('OfflineAudioContext', vi.fn(function OfflineAudioContext(
    ...args: number[]
  ) {
    contextArgs.push(args);
    return context;
  }));
  return { context, contextArgs };
}

/** 120 bpm = 0.5 s per beat, 8 bars. */
function songProject(): Project {
  const project = createDefaultProject({ bpm: 120, lengthBars: 8 });
  const lead = createInstrumentTrack('Lead');
  const clip = createMidiClip(lead.id, 0, 32);
  if (clip.type !== 'midi') throw new Error('midi clip expected');
  clip.notes = [
    createNoteEvent(60, 0, 2, 100), // before the range
    createNoteEvent(62, 3, 4, 100), // starts before the range, sounds inside it
    createNoteEvent(64, 8, 1, 100), // inside the range
    createNoteEvent(65, 15, 4, 100), // starts inside, crosses the range end
    createNoteEvent(67, 16, 1, 100), // starts exactly at the range end
    createNoteEvent(69, 20, 1, 100), // after the range
  ];
  lead.clips = [clip];
  project.tracks.push(lead);
  project.automationLanes = [{
    id: 'lane-volume',
    bypassed: false,
    target: { type: 'track-volume', trackId: lead.id },
    points: [
      { id: 'a', beat: 0, value: 0.2, interpolation: 'hold' },
      { id: 'b', beat: 10, value: 0.9, interpolation: 'hold' },
    ],
  }];
  project.audioRouting = {
    outputs: project.tracks
      .filter((track) => track.type !== 'master')
      .map((track) => ({ sourceTrackId: track.id, destination: { type: 'master' as const } })),
    sends: [],
  };
  return project;
}

const rangeOf = (startBeat: number, endBeat: number) => {
  const resolved = resolveExportRange({ enabled: true, startBeat, endBeat }, 32);
  if (!resolved.ok) throw new Error(resolved.message);
  return resolved.range;
};
const range = rangeOf(4, 16); // 2 s .. 8 s

afterEach(() => {
  vi.unstubAllGlobals();
  recorded.notes.length = 0;
  recorded.automation.length = 0;
});

describe('loop-range WAV export', () => {
  it.each([false, true])('schedules only the requested prefix of a 128-beat MIDI loop (resolved=%s)', (resolved) => {
    const project = createDefaultProject({ lengthBars: 32 });
    project.hiHatChoke = resolved;
    const lead = createInstrumentTrack('Short pattern');
    const clip = createMidiClip(lead.id, 0, 128);
    clip.loop = true;
    clip.notes = [createNoteEvent(60, 0, 1 / 256, 100)];
    lead.clips = [clip];
    project.tracks.push(lead);
    const range = rangeOf(0, 4);

    const events = buildWavScheduleEvents({ ...project, lengthBeats: range.endBeat }, 128, range);

    expect(events).toHaveLength(1_024);
    expect(events.at(-1)!.beat).toBeLessThan(range.endBeat);
  });

  it('uses the first out-of-range loop occurrence to cut a swung note', () => {
    const project = songProject();
    project.lengthBars = 32;
    project.lengthBeats = 128;
    project.swing = 60;
    const lead = project.tracks.find(track => track.name === 'Lead')!;
    lead.clips[0]!.notes = [createNoteEvent(60, 0.75, 0.25, 100)];
    const loop = createMidiClip(lead.id, 1, 127);
    loop.loop = true;
    loop.notes = [createNoteEvent(60, 0, 1 / 256, 100)];
    lead.clips.push(loop);
    const range = rangeOf(0, 1);

    expect(buildWavScheduleEvents({ ...project, lengthBeats: range.endBeat }, 128, range))
      .toMatchObject([{ beat: 0.9, payload: { pitch: 60, durationBeats: 0.1 } }]);
  });

  it('schedules at absolute times, keeps notes sounding at the start, drops later onsets', async () => {
    installContext(() => 100);
    const lease = await renderProjectToWav(songProject(), { range });
    lease.release();

    expect(recorded.notes.map((note) => [note.pitch, note.time])).toEqual([
      [60, 0],
      [62, 1.5],
      [64, 4],
      [65, 7.5],
    ]);
    // The note crossing the range end keeps its full length (full-song release rule).
    expect(recorded.notes.find((note) => note.pitch === 65)?.duration).toBeCloseTo(2, 6);
  });

  it('evaluates automation at absolute times over the whole prefix', async () => {
    installContext(() => 100);
    const lease = await renderProjectToWav(songProject(), { range });
    lease.release();
    const volume = recorded.automation.filter((command) => command.type === 'track-volume');
    expect(volume.map((command) => [command.value, command.time])).toEqual([
      [0.2, 0],
      [0.9, 5],
    ]);
  });

  it.each([1, 1.125])('keeps the full-song swing overlap cut with a range ending at beat %s', async (endBeat) => {
    const project = songProject();
    project.swing = 30;
    const clip = project.tracks.find((track) => track.name === 'Lead')!.clips[0]!;
    if (clip.type !== 'midi') throw new Error('midi clip expected');
    clip.notes = [createNoteEvent(60, 0.75, 0.375, 100), createNoteEvent(60, 1.125, 1, 100)];
    installContext(() => 100);

    (await renderProjectToWav(project)).release();
    expect(recorded.notes).toHaveLength(2);
    const duration = recorded.notes[0]!.duration;
    expect(duration).toBeCloseTo(0.3 * 0.5);

    recorded.notes.length = 0;
    // Density after the range end must not make this export fail.
    clip.notes.push(...Array.from({ length: 257 }, () => createNoteEvent(61, 2, 0.25, 100)));
    expect(() => buildWavScheduleEvents(project)).toThrow(ScheduleEventLimitError);
    (await renderProjectToWav(project, { range: rangeOf(0, endBeat) })).release();
    expect(recorded.notes).toHaveLength(1);
    expect(recorded.notes[0]!.duration).toBe(duration);
  });

  it.each([false, true])('excludes comp notes at the range end from the WAV budget (resolved=%s)', async (resolved) => {
    const project = songProject();
    project.hiHatChoke = resolved;
    const lead = project.tracks.find((track) => track.name === 'Lead')!;
    lead.clips[0]!.notes = [createNoteEvent(60, 0, 1, 100)];
    project.midiTakeFolders = [{
      id: 'outside-range', trackId: lead.id, startBeat: 2, lengthBeats: 2,
      takes: [{ id: 'take', name: 'Take', notes: Array.from({ length: 10_000 }, (_, index) => ({
        id: `outside-note-${index}`, startBeat: 0, durationBeats: 0.25, pitch: 62, velocity: 100,
      })) }],
      compSegments: [{ id: 'segment', takeId: 'take', offsetBeats: 0, lengthBeats: 2 }],
    }];
    expect(() => buildWavScheduleEvents(project)).toThrow(expect.objectContaining({
      reason: 'total', limit: 10_000, observed: 10_001,
    }));

    installContext(() => 100);
    (await renderProjectToWav(project, { range: rangeOf(0, 2) })).release();
    expect(recorded.notes.map(({ pitch }) => pitch)).toEqual([60]);
  });

  it('S5 discards 20,001 drum hits swung beyond their clip ends in a ranged WAV schedule', () => {
    const project = createEmptyProject({ lengthBars: 1, timeSignature: [4, 4] });
    project.lengthBeats = 1;
    project.swing = 0;
    project.hiHatChoke = false;
    const track = project.tracks.find(track => track.type === 'drum')!;
    const clip = track.clips[0]!;
    clip.lengthBeats = 0.3;
    clip.stepsPerBar = 16;
    clip.drumGroove = { seed: 1, swing: 1, probability: 1, humanizeVelocity: 0 };
    const hit = { id: 'extra-hit', lane: 'kick' as const, stepIndex: 1, velocity: 100 };
    clip.drumEvents = Array.from({ length: 20_000 }, (_, i) => ({ ...hit, id: `hit-${i}` }));
    track.clips.push({ ...clip, id: 'second-clip', drumEvents: [hit] });
    const exportRange = { endTick: 480 };

    expect(preflightScheduleEventBudget(project, { ...WAV_SCHEDULE_EVENT_BUDGET, exportRange }))
      .toEqual({ ok: true, eventCount: 0, limit: 10_000 });
    expect(buildScheduleEvents(project, { exportRange, songEndBeat: 8 }).length).toBe(0);
    expect(buildWavScheduleEvents(project, 8, exportRange)).toEqual([]);

    expect(() => buildScheduleEvents(project)).toThrow(expect.objectContaining({
      reason: 'total', limit: 20_000, observed: 20_001,
    }));
    expect(() => buildWavScheduleEvents(project)).toThrow(expect.objectContaining({
      reason: 'total', limit: 10_000, observed: 20_001,
    }));

    for (const drumClip of track.clips) drumClip.lengthBeats = 0.4;
    expect(() => buildScheduleEvents(project, { exportRange, songEndBeat: 8 })).toThrow(expect.objectContaining({
      reason: 'total', limit: 20_000, observed: 20_001,
    }));
    expect(() => buildWavScheduleEvents(project, 8, exportRange)).toThrow(expect.objectContaining({
      reason: 'total', limit: 10_000, observed: 10_001,
    }));
  });

  it.each([false, true])('ignores comp notes rounding to the exclusive range end (resolved=%s)', async (resolved) => {
    const project = songProject();
    project.hiHatChoke = resolved;
    const lead = project.tracks.find((track) => track.name === 'Lead')!;
    lead.clips = [];
    project.midiTakeFolders = [{
      id: 'range-edge', trackId: lead.id, startBeat: 0, lengthBeats: 8,
      takes: [{ id: 'take', name: 'Take', notes: [
        createNoteEvent(60, 3.998, 0.25, 100),
        ...Array.from({ length: 257 }, () => createNoteEvent(61, 3.9995, 0.25, 100)),
      ] }],
      compSegments: [{ id: 'segment', takeId: 'take', offsetBeats: 0, lengthBeats: 8 }],
    }];
    expect(() => buildWavScheduleEvents(project)).toThrow(ScheduleEventLimitError);

    installContext(() => 100);
    (await renderProjectToWav(project, { range: rangeOf(0, 4) })).release();
    expect(recorded.notes.map(({ pitch }) => pitch)).toEqual([60]);
  });

  it('excludes automatically voiced chords at the exclusive end of a legacy WAV range', async () => {
    const project = createEmptyProject({ bpm: 120, lengthBars: 1 });
    project.hiHatChoke = false;
    const melody = project.tracks.find(track => track.name === 'Melody')!;
    project.midiTakeFolders = [{
      id: 'dense-comp', trackId: melody.id, startBeat: 0, lengthBeats: 4,
      takes: [{ id: 'take', name: 'Take', notes: Array.from({ length: 256 }, () =>
        createNoteEvent(60, 0.75, 0.125, 100)) }],
      compSegments: [{ id: 'segment', takeId: 'take', offsetBeats: 0, lengthBeats: 4 }],
    }];
    project.chordTrack = [{
      id: 'range-end-chord', startBeat: 1, durationBeats: 1,
      symbol: 'C', root: 'C', quality: 'major', notes: [],
    }];
    const range = rangeOf(0, 1);
    expect(() => buildWavScheduleEvents(project)).toThrow(expect.objectContaining({
      reason: 'density', limit: 256, observed: 257,
    }));

    installContext(() => 100);
    (await renderProjectToWav(project, { range })).release();
    expect(recorded.notes).toHaveLength(256);
    expect(assertScheduleEventBudget(project, { ...WAV_SCHEDULE_EVENT_BUDGET, exportRange: range, limit: 256 }))
      .toBe(256);
  });

  it('does not expand other pitches across 4096 out-of-range comp segments', async () => {
    const project = songProject();
    project.swing = 60;
    const lead = project.tracks.find((track) => track.name === 'Lead')!;
    lead.clips[0]!.notes = [createNoteEvent(60, 0, 24, 100)];
    const notes = Array.from({ length: 20_000 }, (_, i) => ({
      id: 'irrelevant-' + i, pitch: 61, startBeat: 0, durationBeats: 16, velocity: 100,
    }));
    const onExpansion = vi.fn(() => { throw new Error('expanded an unrelated pitch'); });
    for (const note of notes) {
      Object.defineProperty(note, 'expression', { enumerable: true, get: onExpansion });
    }
    project.midiTakeFolders = [{
      id: 'dense-folder', trackId: lead.id, startBeat: 4, lengthBeats: 16,
      takes: [{ id: 'a', name: 'A', notes }, { id: 'b', name: 'B', notes: [] }],
      compSegments: Array.from({ length: 4096 }, (_, i) => ({
        id: 'segment-' + i, takeId: i % 2 === 0 ? 'a' : 'b',
        offsetBeats: i / 256, lengthBeats: 1 / 256,
      })),
    }];

    installContext(() => 100);
    (await renderProjectToWav(project, { range: rangeOf(0, 4) })).release();
    expect(onExpansion).toHaveBeenCalledTimes(0);
    expect(recorded.notes).toMatchObject([{ pitch: 60, duration: 12 }]);
  });

  it('skips 4096 out-of-range comp segments over a 20000-note take', () => {
    const project = songProject();
    project.swing = 60;
    const lead = project.tracks.find((track) => track.name === 'Lead')!;
    lead.clips[0]!.notes = [
      createNoteEvent(60, 1.75, 0.375, 100),
      createNoteEvent(60, 2.1875, 0.25, 100),
    ];
    const segmentLength = 0.25;
    const lengthBeats = 4096 * segmentLength;
    project.lengthBeats = 4 + lengthBeats;
    const notes = Array.from({ length: 20_000 }, (_, i) => ({
      id: 'dense-note-' + i, pitch: 60, startBeat: 0, durationBeats: lengthBeats, velocity: 100,
    }));
    // Fail immediately if the old path starts materializing millions of notes.
    Object.defineProperty(notes[0]!, 'expression', {
      enumerable: true,
      get() { throw new Error('expanded a note in an unreachable comp segment'); },
    });
    const otherPitch = createNoteEvent(61, 0, 0.25, 100);
    Object.defineProperty(otherPitch, 'expression', {
      enumerable: true,
      get() { throw new Error('expanded an unrelated pitch in a matching take'); },
    });
    project.midiTakeFolders = [{
      // This comp note is a closer successor than the ordinary clip note.
      id: 'nearby-folder', trackId: lead.id, startBeat: 2.125, lengthBeats: 1,
      takes: [{ id: 'nearby-take', name: 'Nearby', notes: [otherPitch, createNoteEvent(60, 0, 0.25, 100)] }],
      compSegments: [{ id: 'nearby-segment', takeId: 'nearby-take', offsetBeats: 0, lengthBeats: 1 }],
    }, {
      id: 'dense-folder', trackId: lead.id, startBeat: 4, lengthBeats,
      takes: [{ id: 'a', name: 'A', notes }, { id: 'b', name: 'B', notes: [] }],
      compSegments: Array.from({ length: 4096 }, (_, i) => ({
        id: 'segment-' + i, takeId: i % 2 === 0 ? 'a' : 'b',
        offsetBeats: i * segmentLength, lengthBeats: segmentLength,
      })),
    }];
    const range = rangeOf(0, 2);
    const events = buildWavScheduleEvents({ ...project, lengthBeats: range.endBeat }, project.lengthBeats, range);
    expect(events).toMatchObject([{ beat: 1.9, payload: { pitch: 60, durationBeats: 0.225 } }]);
  });

  it('evaluates cutoff detune at absolute times for a note that began before the range', async () => {
    const project = songProject();
    const lead = project.tracks.find((track) => track.name === 'Lead')!;
    project.automationLanes.push({
      id: 'lane-cutoff',
      bypassed: false,
      target: { type: 'track-filter-cutoff', trackId: lead.id },
      points: [
        { id: 'c1', beat: 0, value: 0, interpolation: 'hold' },
        { id: 'c2', beat: 5, value: 0.5, interpolation: 'hold' },
      ],
    });
    installContext(() => 100);
    const lease = await renderProjectToWav(project, { range });
    lease.release();

    const note = recorded.notes.find((candidate) => candidate.pitch === 62)!;
    const commands: Array<[number, number]> = [];
    note.detune!(
      {
        setValueAtTime: (value: number, time: number) => commands.push([value, time]),
        linearRampToValueAtTime: (value: number, time: number) => commands.push([value, time]),
      },
      note.time + note.duration,
    );
    // Beat 5 is 2.5 s after song start, not 0.5 s after the range start.
    expect(commands.some(([, time]) => Math.abs(time - 2.5) < 1e-9)).toBe(true);
  });

  it('sizes the render to the range end plus the tail and trims the start frame', async () => {
    const { contextArgs } = installContext(() => 8 * RATE + 1_000);
    const lease = await renderProjectToWav(songProject(), { range });
    const bytes = new Uint8Array(await lease.blob.arrayBuffer());
    lease.release();

    const [, frames] = contextArgs[0]!;
    expect(frames).toBeGreaterThan(8 * RATE);
    // 2 s start: 88_200 frames removed; the first kept sample is frame 88_200.
    const view = new DataView(bytes.buffer);
    expect((bytes.byteLength - 44) / 4).toBe(8 * RATE + 1_000 - 2 * RATE);
    // The first 5 ms (221 frames) fade in from silence; after that the render is untouched.
    expect(view.getInt16(44, true)).toBe(0);
    expect(view.getInt16(44 + 221 * 4, true)).toBe(Math.round(((88_200 + 221) / 1_000_000) * 0x7fff));
  });

  it('fades in 5 ms after the trim so a nonzero start sample does not click', async () => {
    installContext(() => 8 * RATE, () => 0.5);
    const lease = await renderProjectToWav(songProject(), { range });
    const view = new DataView(await lease.blob.arrayBuffer());
    lease.release();
    const fadeFrames = Math.round(0.005 * RATE);
    expect(view.getInt16(44, true)).toBe(0);
    // Linear ramp: halfway through the fade the sample is about half of 0.5.
    const mid = view.getInt16(44 + Math.floor(fadeFrames / 2) * 4, true);
    expect(Math.abs(mid - 0.25 * 0x7fff)).toBeLessThan(0.02 * 0x7fff);
    expect(view.getInt16(44 + fadeFrames * 4, true)).toBe(Math.round(0.5 * 0x7fff));
  });

  it('does not fade when the range starts at tick 0', async () => {
    installContext(() => 8 * RATE, () => 0.5);
    const lease = await renderProjectToWav(songProject(), { range: rangeOf(0, 16) });
    const view = new DataView(await lease.blob.arrayBuffer());
    lease.release();
    expect(view.getInt16(44, true)).toBe(Math.round(0.5 * 0x7fff));
  });

  it('decides the exclusive end by the same rounded tick as MIDI', async () => {
    const project = songProject();
    const lead = project.tracks.find((track) => track.name === 'Lead')!;
    const clip = lead.clips[0]!;
    if (clip.type !== 'midi') throw new Error('midi clip expected');
    // 3.9995 beats rounds to tick 1920 = the exclusive end of [3, 4).
    clip.notes = [createNoteEvent(72, 3.9995, 1, 100), createNoteEvent(73, 3.99, 1, 100)];
    installContext(() => 100);
    const lease = await renderProjectToWav(project, { range: rangeOf(3, 4) });
    lease.release();
    expect(recorded.notes.map((note) => note.pitch)).toEqual([73]);
  });

  it('keeps full-song bytes identical to the unranged render', async () => {
    installContext(() => 3_000);
    const full = await renderProjectToWav(songProject());
    const fullBytes = new Uint8Array(await full.blob.arrayBuffer());
    full.release();
    const channel = Float32Array.from({ length: 3_000 }, (_, index) => index / 1_000_000);
    expect(await sha256Hex(fullBytes)).toBe(
      await sha256Hex(new Uint8Array(encodeWav([channel, channel], RATE))),
    );
  });
});

describe('shared export range rule', () => {
  const enabled = (startBeat: number, endBeat: number) => ({ enabled: true, startBeat, endBeat });

  it('rounds to whole ticks and clamps to the song length', () => {
    const result = resolveExportRange(enabled(1.0004, 99), 32);
    expect(result).toMatchObject({ ok: true, range: { startTick: 480, endTick: 15360 } });
  });

  it('is unavailable when the loop is off or empty', () => {
    expect(resolveExportRange({ enabled: false, startBeat: 0, endBeat: 8 }, 32)).toMatchObject({ ok: false, reason: 'unset' });
    expect(resolveExportRange(enabled(4, 4), 32)).toMatchObject({ ok: false, reason: 'empty' });
    expect(resolveExportRange(enabled(40, 50), 32)).toMatchObject({ ok: false, reason: 'empty' });
    expect(resolveExportRange(enabled(Number.NaN, 8), 32)).toMatchObject({ ok: false, reason: 'empty' });
    expect(resolveExportRange(enabled(1.0001, 1.0002), 32)).toMatchObject({ ok: false, reason: 'empty' });
  });
});

describe('loop-range M4A render', () => {
  it('passes trimmed, normalized Float32 PCM to AAC while holding the shared reservation', async () => {
    const originalBytes = getReservedHeavyAudioResourceBytes();
    const tailFrames = 1000;
    const pcmFrames = 8 * RATE + tailFrames;
    installContext(() => pcmFrames, (i) => 0.03 * Math.sin(2 * Math.PI * 1000 * i / RATE));
    const blob = new Blob(['aac'], { type: 'audio/mp4' });
    vi.mocked(encodePcmToM4a).mockImplementationOnce(async (left, right, rate) => {
      expect(getReservedHeavyAudioResourceBytes()).toBeGreaterThan(originalBytes);
      expect([left.length, right.length, rate]).toEqual([6 * RATE + tailFrames, 6 * RATE + tailFrames, RATE]);
      expect(Math.abs(left[0]!)).toBe(0);
      expect(Math.max(...left.subarray(1000, 1200))).toBeGreaterThan(0.03);
      return blob;
    });
    const lease = await renderProjectToM4a(songProject(), { range, normalize: true });
    try {
      expect(lease.blob).toBe(blob);
      expect(lease.levels?.outputLoudness).toBeCloseTo(-14, 1);
      expect(getReservedHeavyAudioResourceBytes()).toBeGreaterThan(originalBytes);
    } finally {
      lease.release();
    }
    expect(getReservedHeavyAudioResourceBytes()).toBe(originalBytes);
  });

  it('releases the shared reservation if AAC encoding rejects', async () => {
    const originalBytes = getReservedHeavyAudioResourceBytes();
    installContext(() => 1024);
    const error = new Error('AAC failed');
    vi.mocked(encodePcmToM4a).mockRejectedValueOnce(error);
    await expect(renderProjectToM4a(songProject())).rejects.toBe(error);
    expect(getReservedHeavyAudioResourceBytes()).toBe(originalBytes);
  });
});
