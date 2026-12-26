import { createEmptyProject } from '@cts/project-model';
import { createProjectMusicalTime } from '../src/audio/musicalTime';
import { automationBaseValue, automationLaneForTarget, scheduleAutomationWindow } from '../src/audio/automation';
import {
  beatToSecondsAt,
  compileMusicalTime,
  MAX_AUTOMATION_POINTS_PER_LANE,
  type AutomationLane,
} from '@cts/project-model';
import { describe, expect, it } from 'vitest';
import {
  automationCommandsInWindow,
  automationCurveSteps,
  automationValueAt,
  isAutomationReadEnabled,
} from '../src/audio/automation';

const lane: AutomationLane = {
  id: 'automation-volume',
  bypassed: false,
  target: { type: 'track-volume', trackId: 'track-1' },
  points: [
    { id: 'point-1', beat: 2, value: 0.5, interpolation: 'linear' },
    { id: 'point-2', beat: 4, value: 1.5, interpolation: 'hold' },
    { id: 'point-3', beat: 6, value: 0.25, interpolation: 'hold' },
  ],
};

const linearLane: AutomationLane = {
  id: 'automation-linear',
  bypassed: false,
  target: { type: 'track-volume', trackId: 'track-1' },
  points: [
    { id: 'linear-start', beat: 0, value: 0, interpolation: 'linear' },
    { id: 'linear-end', beat: 8, value: 1, interpolation: 'hold' },
  ],
};

type TimedCommand = Readonly<{
  time: number;
  value: number;
  interpolation: 'hold' | 'linear';
}>;

function valueAtTime(commands: readonly TimedCommand[], time: number): number {
  let previous = commands[0];
  if (!previous) throw new Error('at least one command is required');
  for (const command of commands.slice(1)) {
    if (time < command.time) {
      if (command.interpolation !== 'linear' || command.time === previous.time) {
        return previous.value;
      }
      const progress = (time - previous.time) / (command.time - previous.time);
      return previous.value + (command.value - previous.value) * progress;
    }
    previous = command;
  }
  return previous.value;
}

describe('track automation planning', () => {
  it.each([
    [true, false, false, true],
    [true, false, true, false],
    [true, true, false, false],
    [true, true, true, false],
    [false, false, false, false],
    [false, false, true, false],
    [false, true, false, false],
    [false, true, true, false],
  ])(
    'resolves global=%s trackDisabled=%s laneBypassed=%s to %s',
    (globalEnabled, trackDisabled, laneBypassed, expected) => {
      expect(isAutomationReadEnabled(
        {
          globalEnabled,
          disabledTrackIds: trackDisabled ? [lane.target.trackId] : [],
        },
        { ...lane, bypassed: laneBypassed },
      )).toBe(expected);
    },
  );

  it('keeps the stored curve editable but schedules nothing while bypassed', () => {
    const bypassed = { ...linearLane, bypassed: true };

    expect(automationValueAt(bypassed, 0.8, 4)).toBe(0.5);
    expect(automationCommandsInWindow(
      bypassed,
      0.8,
      0,
      8,
      null,
      true,
      [4],
    )).toEqual([]);
    expect(automationCommandsInWindow(
      bypassed,
      0.8,
      4,
      12,
      { startBeat: 4, endBeat: 8 },
      false,
      [6],
    )).toEqual([]);

    expect(automationCommandsInWindow(
      { ...bypassed, bypassed: false },
      0.8,
      0,
      8,
      null,
      true,
      [4],
    )).toEqual(automationCommandsInWindow(
      linearLane,
      0.8,
      0,
      8,
      null,
      true,
      [4],
    ));
  });

  it('uses the Track scalar before the first point and interpolates after it', () => {
    expect(automationValueAt(lane, 0.8, 1)).toBe(0.8);
    expect(automationValueAt(lane, 0.8, 2)).toBe(0.5);
    expect(automationValueAt(lane, 0.8, 3)).toBe(1);
    expect(automationValueAt(lane, 0.8, 5)).toBe(1.5);
  });

  it('continues a linear segment sample-accurately across lookahead windows', () => {
    expect(automationCommandsInWindow(lane, 0.8, 2.5, 3.5)).toEqual([
      { beat: 2.5, value: 0.75, interpolation: 'hold' },
      { beat: 3.5, value: 1.25, interpolation: 'linear' },
    ]);
  });

  it('uses the preceding point to choose the transition into a point', () => {
    expect(automationCommandsInWindow(lane, 0.8, 1, 5)).toEqual([
      { beat: 1, value: 0.8, interpolation: 'hold' },
      { beat: 2, value: 0.5, interpolation: 'hold' },
      { beat: 4, value: 1.5, interpolation: 'linear' },
    ]);
  });

  it('repeats and resets the lane at each loop boundary', () => {
    expect(automationCommandsInWindow(
      lane,
      0.8,
      4,
      12,
      { startBeat: 4, endBeat: 8 },
    )).toEqual([
      { beat: 4, value: 1.5, interpolation: 'hold' },
      { beat: 6, value: 0.25, interpolation: 'hold' },
      { beat: 8, value: 1.5, interpolation: 'hold' },
      { beat: 10, value: 0.25, interpolation: 'hold' },
    ]);
  });

  it('includes a hold point at the project end when scheduling the release tail', () => {
    const endingLane: AutomationLane = {
      ...lane,
      points: [
        { id: 'end', beat: 8, value: 0, interpolation: 'hold' },
      ],
    };

    expect(automationCommandsInWindow(
      endingLane,
      0.8,
      0,
      8,
      null,
      true,
    )).toEqual([
      { beat: 0, value: 0.8, interpolation: 'hold' },
      { beat: 8, value: 0, interpolation: 'hold' },
    ]);
    expect(automationCommandsInWindow(endingLane, 0.8, 0, 8)).toEqual([
      { beat: 0, value: 0.8, interpolation: 'hold' },
    ]);
  });

  it('splits beat-linear ramps at tempo changes for whole-song rendering', () => {
    expect(automationCommandsInWindow(
      linearLane,
      0.8,
      0,
      8,
      null,
      true,
      [4],
    )).toEqual([
      { beat: 0, value: 0, interpolation: 'hold' },
      { beat: 4, value: 0.5, interpolation: 'linear' },
      { beat: 8, value: 1, interpolation: 'linear' },
    ]);
  });

  it('does not add tempo commands to fixed-tempo or hold segments', () => {
    expect(automationCommandsInWindow(linearLane, 0.8, 0, 8, null, true)).toEqual([
      { beat: 0, value: 0, interpolation: 'hold' },
      { beat: 8, value: 1, interpolation: 'linear' },
    ]);

    const holdLane: AutomationLane = {
      ...linearLane,
      points: linearLane.points.map((point) => ({
        ...point,
        interpolation: 'hold',
      })),
    };
    expect(automationCommandsInWindow(
      holdLane,
      0.8,
      0,
      8,
      null,
      true,
      [4],
    )).toEqual([
      { beat: 0, value: 0, interpolation: 'hold' },
      { beat: 8, value: 1, interpolation: 'hold' },
    ]);
  });

  it('orders tempo changes and deduplicates a lane point at a window endpoint', () => {
    const pointAtTempoChange: AutomationLane = {
      ...linearLane,
      points: [
        linearLane.points[0]!,
        { id: 'linear-middle', beat: 4, value: 0.5, interpolation: 'linear' },
        linearLane.points[1]!,
      ],
    };

    expect(automationCommandsInWindow(
      pointAtTempoChange,
      0.8,
      0,
      4,
      null,
      false,
      [4, 2, 4],
    )).toEqual([
      { beat: 0, value: 0, interpolation: 'hold' },
      { beat: 2, value: 0.25, interpolation: 'linear' },
      { beat: 4, value: 0.5, interpolation: 'linear' },
    ]);
  });

  it('repeats tempo splits and preserves the ordered reset at a loop boundary', () => {
    const loopLane: AutomationLane = {
      ...linearLane,
      points: [
        { id: 'loop-start', beat: 4, value: 0, interpolation: 'linear' },
        { id: 'loop-end', beat: 8, value: 1, interpolation: 'hold' },
      ],
    };

    expect(automationCommandsInWindow(
      loopLane,
      0.8,
      4,
      12,
      { startBeat: 4, endBeat: 8 },
      false,
      [6],
    )).toEqual([
      { beat: 4, value: 0, interpolation: 'hold' },
      { beat: 6, value: 0.5, interpolation: 'linear' },
      { beat: 8, value: 1, interpolation: 'linear' },
      { beat: 8, value: 0, interpolation: 'hold' },
      { beat: 10, value: 0.5, interpolation: 'linear' },
      { beat: 12, value: 1, interpolation: 'linear' },
    ]);
  });

  it('keeps lookahead and whole-song AudioParam curves equal across variable tempo', () => {
    const musicalTime = compileMusicalTime({
      lengthBeats: 8,
      tempoMap: [
        { id: 'tempo-fast', beat: 0, bpm: 120 },
        { id: 'tempo-slow', beat: 4, bpm: 60 },
      ],
      timeSignatureMap: [
        { id: 'signature', beat: 0, numerator: 4, denominator: 4 },
      ],
    });
    const toTimed = (commands: ReturnType<typeof automationCommandsInWindow>) =>
      commands.map((command): TimedCommand => ({
        time: beatToSecondsAt(musicalTime, command.beat),
        value: command.value,
        interpolation: command.interpolation,
      }));
    const offline = toTimed(automationCommandsInWindow(
      linearLane,
      0.8,
      0,
      8,
      null,
      true,
      [4],
    ));
    const live = toTimed([
      ...automationCommandsInWindow(linearLane, 0.8, 0, 3, null, false, [4]),
      ...automationCommandsInWindow(linearLane, 0.8, 3, 5, null, false, [4]),
      ...automationCommandsInWindow(linearLane, 0.8, 5, 8, null, true, [4]),
    ]);

    expect(offline).toEqual([
      { time: 0, value: 0, interpolation: 'hold' },
      { time: 2, value: 0.5, interpolation: 'linear' },
      { time: 6, value: 1, interpolation: 'linear' },
    ]);
    for (const beat of [0, 1, 3, 4, 5, 7, 8]) {
      const time = beatToSecondsAt(musicalTime, beat);
      expect(valueAtTime(live, time)).toBeCloseTo(valueAtTime(offline, time), 10);
      expect(valueAtTime(offline, time)).toBeCloseTo(beat / 8, 10);
    }
  });
});

describe('shaped automation', () => {
  function shaped(curve: number): AutomationLane {
    return {
      ...linearLane,
      points: [{ ...linearLane.points[0]!, curve }, linearLane.points[1]!],
    };
  }

  it.each([1, -1])('uses the same source samples for live windows and WAV at curve %s', curve => {
    const source = shaped(curve);
    const window = (start: number, end: number) =>
      automationCommandsInWindow(source, 0, start, end, null, end === 8, [4, 4, 3.25]);
    const offline = window(0, 8);
    const steps = automationCurveSteps(source.points, 3);
    const t = 2.1 / 8;
    expect(automationValueAt(source, 0, 2.1)).toBeCloseTo(curve > 0 ? 1 - (1 - t) ** 4 : t ** 4, 10);
    expect(automationValueAt(source, 0, 4)).toBe(curve > 0 ? 15 / 16 : 1 / 16);
    expect(offline.length).toBeGreaterThan(8);
    expect(offline.some(command => command.beat === 3.25)).toBe(true);
    for (const [index, command] of offline.entries()) {
      expect(command.value).toBeCloseTo(automationValueAt(source, 0, command.beat, steps), 10);
      if (index > 0) {
        expect(command.beat).toBeGreaterThan(offline[index - 1]!.beat);
        expect(command.interpolation).toBe('linear');
      }
    }
    const live = [...window(0, 3), ...window(3, 5).slice(1), ...window(5, 8).slice(1)];
    expect(live).toEqual(offline);
    const partial = window(2.1, 2.9);
    expect(partial.map(command => command.beat)).toEqual([2.1, 2.5, 2.9]);
    expect(partial[0]!.value).toBeCloseTo(automationValueAt(source, 0, 2.1, steps), 10);
  });

  it('finishes the shaped ramp before a loop reset without duplicate times', () => {
    const commands = automationCommandsInWindow(
      shaped(1), 0, 0, 12, { startBeat: 0, endBeat: 8 }, false, [4, 8],
    );
    const reset = commands.findIndex(command => command.beat === 8);
    expect(commands[reset]).toMatchObject({ interpolation: 'hold', value: 0 });
    expect(commands[reset - 1]).toMatchObject({ interpolation: 'linear', value: 1 });
    expect(commands.every((command, i) => i === 0 || command.beat > commands[i - 1]!.beat)).toBe(true);
  });

  it.each([
    { pointCount: 10_001, dense: false, expected: 15 / 16 },
    { pointCount: MAX_AUTOMATION_POINTS_PER_LANE - 4, dense: true, expected: 0.5 },
  ])('matches live and WAV with $pointCount points (dense curves: $dense)', ({
    pointCount, dense, expected,
  }) => {
    const source: AutomationLane = {
      ...linearLane,
      points: Array.from({ length: pointCount }, (_, beat) => ({
        id: `dense-${beat}`,
        beat,
        value: beat % 2,
        interpolation: 'linear',
        ...(beat === 0 || dense ? { curve: 1 } : {}),
      })),
    };
    const offline = automationCommandsInWindow(source, 0, 0, pointCount - 1, null, true)
      .map(({ beat, ...command }) => ({ ...command, time: beat }));
    const live = automationCommandsInWindow(source, 0, 0.5, 1);

    expect(live[0]?.value).toBeCloseTo(expected, 10);
    expect(live[0]?.value).toBeCloseTo(valueAtTime(offline, 0.5), 10);
    expect(automationValueAt(source, 0, 0.5)).toBeCloseTo(expected, 10);
    expect(offline.filter(command => command.time > 0 && command.time < 1))
      .toHaveLength(dense ? 0 : 15);
    const partial = automationCommandsInWindow(source, 0, 0.53, 0.79);
    expect(partial[0]?.value).toBeCloseTo(valueAtTime(offline, 0.53), 10);
    expect(partial.at(-1)?.value).toBeCloseTo(valueAtTime(offline, 0.79), 10);
  });

  it('leaves straight and held command streams unchanged', () => {
    expect(automationCommandsInWindow(shaped(0), 0, 1, 7, null, false, [4]))
      .toEqual(automationCommandsInWindow(linearLane, 0, 1, 7, null, false, [4]));
    const held = { ...lane, points: lane.points.map(p => p.interpolation === 'hold' ? { ...p, curve: 1 } : p) };
    expect(automationCommandsInWindow(held, 0, 0, 8))
      .toEqual(automationCommandsInWindow(lane, 0, 0, 8));
  });
});

it.each(['step', 'linear'] as const)('matches one-shot ramps across irregular cuts and seek under %s tempo', curve => {
  const { tempo } = createProjectMusicalTime({
    lengthBeats: 8,
    tempoMap: [{ id: 'a', beat: 0, bpm: 60, curve }, { id: 'b', beat: 3.2, bpm: 180 }],
    timeSignatureMap: [{ id: 's', beat: 0, numerator: 4, denominator: 4 }],
  });
  for (const shape of [0, 0.8]) {
    const l: AutomationLane = {
      ...linearLane, target: { type: 'master-pan', trackId: 'm' },
      points: linearLane.points.map(p => ({ ...p, curve: shape }))
    };
    function run(cuts: number[]) {
      const commands: TimedCommand[] = [];
      cuts.slice(1).forEach((endBeat, i) => scheduleAutomationWindow(l, 0, {
        startBeat: cuts[i]!, endBeat, includeEnd: endBeat === 8, loop: null, tempoChangeBeats: [3.2],
        sourceTempo: tempo, transportTempo: tempo, anchorTime: 0, anchorBeat: 0,
      }, (value, time, interpolation) => commands.push({ value, time, interpolation })));
      return commands;
    }
    const full = run([0, 8]);
    const split = run([0, 0.27, 1.9, 3.17, 3.2, 6.35, 8]);
    for (const c of [...split, ...run([1.25, 8])]) expect(c.value).toBeCloseTo(valueAtTime(full, c.time), 10);
    expect(split.at(-1)?.value).toBe(1);
    const wrap = automationCommandsInWindow(l, 0, 1, 4, { startBeat: 1, endBeat: 4 }, false, [3.2], tempo);
    expect(wrap.at(-1)?.beat).toBeLessThan(4);
    expect(wrap.at(-1)?.beat).toBeCloseTo(4, 6);
  }
});

it('resolves saved bases, complete identities and all Read gates for v14 lanes', () => {
  const p = createEmptyProject();
  const track = p.tracks[0]!;
  const master = p.tracks.find(t => t.type === 'master')!;
  master.pan = 0.7;
  track.effects = ['a', 'b'].map(id => ({ id, type: 'filter', enabled: true, params: {} }));
  p.audioRouting.sends = ['a', 'b'].map(id => ({
    id, sourceTrackId: track.id, targetBusId: 'bus-' + id, position: 'pre-fader', gain: 1.75, enabled: true,
  }));
  for (const id of ['a', 'b']) {
    const target = { type: 'track-insert-param', trackId: track.id, effectId: id, param: 'cutoff' } as const;
    const send = { type: 'track-send-level', trackId: track.id, sendId: id } as const;
    p.automationLanes.push({ ...linearLane, target, id }, { ...linearLane, target: send, id: 'send-' + id });
    expect(automationLaneForTarget(p.automationLanes, target)?.id).toBe(id);
    expect(automationLaneForTarget(p.automationLanes, send)?.id).toBe('send-' + id);
    expect(automationBaseValue(track, target)).toBe(0.7);
    expect(automationBaseValue(track, send, p.audioRouting)).toBe(1.75);
  }
  const target = { type: 'master-pan', trackId: master.id } as const;
  expect(automationBaseValue(master, target)).toBe(0);
  for (const item of [...p.automationLanes, { ...linearLane, target }]) {
    expect(isAutomationReadEnabled(p.automationReadState, item)).toBe(true);
    expect(isAutomationReadEnabled({ globalEnabled: false, disabledTrackIds: [] }, item)).toBe(false);
    expect(isAutomationReadEnabled({ globalEnabled: true, disabledTrackIds: [item.target.trackId] }, item)).toBe(false);
    expect(isAutomationReadEnabled(p.automationReadState, { ...item, bypassed: true })).toBe(false);
  }
  expect(isAutomationReadEnabled(p.automationReadState, { ...linearLane, target: { type: 'tempo', trackId: master.id } })).toBe(false);
});

it('limits live suspension to its group, preserving persisted eligibility for offline use', () => {
  const state = createEmptyProject().automationReadState;
  const targets: AutomationLane['target'][] = [
    lane.target, { type: 'master-pan', trackId: 'm' }, { type: 'track-filter-cutoff', trackId: 'i' },
    { type: 'track-send-level', trackId: 'i', sendId: 's' },
    { type: 'track-insert-param', trackId: 'i', effectId: 'fx', param: 'cutoff' },
  ];
  for (const [index, group] of (['volume', 'pan', 'filter', 'send', 'insert'] as const).entries()) {
    for (const [i, target] of targets.entries()) {
      expect(isAutomationReadEnabled(state, { ...lane, target }, new Set([group]))).toBe(index !== i);
      expect(isAutomationReadEnabled(state, { ...lane, target })).toBe(true);
    }
  }
});
