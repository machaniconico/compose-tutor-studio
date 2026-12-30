import { expect, it, vi } from 'vitest';
import { MidiMpeInput } from '../src/platform/midiMpeInput';

it('M2 isolates devices, channels, poly keys and stale completions', () => {
  const mpe = new MidiMpeInput();
  mpe.zone = 'lower';
  const update = vi.fn();
  const send = (channel: number, value: number) => mpe.receive('a', { channel, type: 'pressure', value }, update);
  send(1, 0);
  mpe.receive('a', { channel: 1, type: 'polyPressure', pitch: 60, value: 1 }, update);
  const first = mpe.press('a', 1, 60, 'first')!;
  expect(first.initial).toEqual({ pressure: 0 });
  expect(mpe.press('a', 1, 60, 'repeat')).toBeUndefined();
  mpe.press('a', 1, 61, 'second');
  mpe.press('b', 1, 60, 'other');
  mpe.press('a', 2, 60, 'third');
  mpe.receive('a', { channel: 1, type: 'polyPressure', pitch: 60, value: 1 }, update);
  send(1, .5);
  expect(update.mock.calls).toEqual([['first',{ pressure: 1 }],['first',{ pressure: .5 }],['second',{ pressure: .5 }]]);
  mpe.release('a',1,60);
  expect(mpe.press('a',1,60,'new')!.initial).toEqual({ pressure: .5 });
  first.ended();
  mpe.release('a',1,61);
  send(1,1);
  expect(update).toHaveBeenLastCalledWith('new',{ pressure: 1 });
  mpe.release('a',1,60);
  expect(mpe.press('a',1,60,'again')!.initial).toEqual({});
  const release = vi.fn();
  mpe.clear(release,'a');
  expect(release.mock.calls).toEqual([['third'],['again']]);
  mpe.clear(release);
  expect(release).toHaveBeenLastCalledWith('other');
});

it('M2 clears pitch bend on Note Off after the preview has ended', () => {
  const mpe = new MidiMpeInput();
  mpe.zone = 'lower';
  const update = vi.fn();
  const first = mpe.press('a', 1, 60, 'first')!;
  expect(first.ended()).toBe(true);

  mpe.receive('a', { channel: 1, type: 'pitchBendCents', value: 4800 }, update);
  expect(update).not.toHaveBeenCalled();
  mpe.release('a', 1, 60);

  const next = mpe.press('a', 1, 60, 'next')!;
  expect(next.initial?.pitchBendCents).toBeUndefined();
});

it('only the single selected zone accepts expression', () => {
  const mpe = new MidiMpeInput();
  for (const zone of ['off','upper','lower'] as const) {
    mpe.zone = zone;
    for (const channel of [0,1,14,15]) {
      mpe.receive('d',{ channel, type:'timbre', value: 1 }, vi.fn());
      const member = zone === 'lower' ? channel > 0 : zone === 'upper' && channel < 15;
      expect(mpe.press('d',channel,60,'id')!.initial).toEqual(member ? { timbre: 1 } : undefined);
    }
    mpe.clear(vi.fn());
  }
});
