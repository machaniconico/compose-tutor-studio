import type { StructureDecoder } from './project-codec';
import type { DrumLane, Project, Track, NoteExpression, NoteEvent, LiveLoopCell, MidiTake } from './types';
import { MIDI_CONTROL_TYPES } from './midi-control';
import { validVersionText, MAX_EVENTS_PER_CLIP, MAX_MIDI_CONTROL_POINTS_PER_CLIP } from './validation';
import { MIN_EVENT_DURATION_BEATS } from './limits';

type Reader<T = unknown> = (value: unknown, path: string) => T;
type Fields = Record<string, Reader>;
type Result<F extends Fields> = { [K in keyof F]: ReturnType<F[K]> };

// Only read own data descriptors. A getter must never run, even on rejected input.
function dataObject(value: unknown, array: boolean): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value) !== array) return false;
  const proto = Object.getPrototypeOf(value);
  if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) return false;
  const keys = Reflect.ownKeys(value);
  if (Array.isArray(value) && keys.length !== value.length + 1) return false;
  return keys.every((key, i) => typeof key === 'string'
    && (!Array.isArray(value) || key === (i === value.length ? 'length' : String(i)))
    && Object.hasOwn(Object.getOwnPropertyDescriptor(value, key)!, 'value'));
}

export function performanceReaders(d: StructureDecoder, lanes: readonly DrumLane[]) {
  function object<R extends Fields, O extends Fields = Record<never, never>>(required: R, optional?: O, order?: Fields):
    Reader<Result<R> & Partial<Result<O>>> {
    const fields = order ?? { ...required, ...optional };
    return (value, path) => {
      if (!dataObject(value, false)) {
        d.issue(path, 'invalid-type', 'Expected a plain data object.');
        value = {};
      }
      const record = value as Record<string, unknown>;
      for (const key of Object.getOwnPropertyNames(record)) {
        if (!Object.hasOwn(fields, key)) d.issue(path + '.' + key, 'unknown-key', 'Unknown property.');
      }
      const result: Record<string, unknown> = {};
      for (const [key, read] of Object.entries(fields)) {
        const field = path + '.' + key;
        if (Object.hasOwn(required, key) || Object.hasOwn(record, key)) {
          result[key] = read(d.required(record, key, field), field);
        }
      }
      return result as Result<R> & Partial<Result<O>>;
    };
  }
  function list<T>(read: Reader<T>, max: number, min = 0): Reader<T[]> {
    return (value, path) => {
      if (!Array.isArray(value) || value.length > max || value.length < min) {
        d.issue(path, Array.isArray(value) ? 'out-of-range' : 'invalid-type', `Expected an array of ${min} to ${max} items.`);
        return [];
      }
      if (!dataObject(value, true)) {
        d.issue(path, 'invalid-type', 'Expected a dense array of data.');
        return [];
      }
      return d.array(value, path, read);
    };
  }
  const text: Reader<string> = (value, path) => {
    const s = d.string(value, path);
    if (!validVersionText(s) || /[\u0000-\u001f\u007f-\u009f]/u.test(s)) {
      d.issue(path, 'out-of-range', 'Use nonempty text without control characters.');
    }
    return s;
  };
  const range = (low: number, high: number, integer = false): Reader<number> => (value, path) => {
    const n = d.number(value, path);
    if (Object.is(n, -0) || n < low || n > high || (integer && !Number.isSafeInteger(n))) {
      d.issue(path, 'out-of-range', `Expected ${integer ? 'an integer' : 'a number'} from ${low} to ${high}.`);
    }
    return n;
  };
  const unit = range(0, 1);
  const expression: Reader<NoteExpression> = object({}, { pitchBendCents: range(-4800, 4800), timbre: unit, pressure: unit });
  const extensions = { expression, articulationId: text };
  const midi = range(0, 127, true);
  const scale = range(0.125, 4);
  const length = range(MIN_EVENT_DURATION_BEATS, 8192);
  const beat = range(0, 8192);
  const velocity = range(1, 127, true);
  const frame = range(0, Number.MAX_SAFE_INTEGER, true);
  const note: Reader<NoteEvent> = object({ id: text, pitch: midi, startBeat: beat, durationBeats: length, velocity }, extensions);
  const hit = object({
    id: text, lane: (v, p) => d.member(v, lanes, p), beat, velocity,
  }, { probability: unit });
  const point = object({
    id: text, control: (v, p) => d.member(v, MIDI_CONTROL_TYPES, p), beat, value: range(-1, 1),
  });
  const notes = list(note, MAX_EVENTS_PER_CLIP);
  const drumEvents = list(hit, MAX_EVENTS_PER_CLIP);
  const controlEvents = list(point, MAX_MIDI_CONTROL_POINTS_PER_CLIP);
  const quantize = (v: unknown, p: string) => d.member(v, ['none','beat','half-bar','bar','two-bars'], p);
  const named = { id: text, name: text };
  const articulation = object({ ...named, shortName: text }, {
    keyswitchPitch: midi, ccNumber: midi, ccValue: midi, velocityOffset: range(-126, 126, true),
    gateRatio: scale, attackScale: scale, releaseScale: scale,
  });
  const map = object({ ...named, trackId: text, articulations: list(articulation, 128) });
  const segment = object({ id: text, takeId: text, offsetBeats: beat, lengthBeats: length });
  const scene = object({ ...named, launchQuantize: quantize }, { color: text });
  const cellBase = { id: text, trackId: text, sceneId: text, loop: d.boolean.bind(d), lengthBeats: length };
  const override = { launchQuantize: quantize };
  const instrumentTake = object({ ...named, notes }, { controlEvents });
  const drumTake = object({ ...named, drumEvents });
  const instrumentCell = object({ ...cellBase, notes }, { ...override, controlEvents },
    { ...cellBase, ...override, notes, controlEvents });
  const drumCell = object({ ...cellBase, drumEvents }, override, { ...cellBase, ...override, drumEvents });
  const audio = { audioAssetId: text, sourceStartFrame: frame,
    sourceFrameCount: frame, fadeInFrames: frame, fadeOutFrames: frame, gainDb: range(-96, 24) };
  const audioCell = object({ ...cellBase, ...audio }, override, { ...cellBase, ...override, ...audio });
  function roots(record: Record<string, unknown>, tracks: Track[]): Pick<Project, 'midiTakeFolders' | 'expressionMaps' | 'liveLoopGrid'> {
    const owners = new Map(tracks.map(t => [t.id, t.type]));
    function owner(value: unknown) {
      return value && typeof value === 'object' ? owners.get(Object.getOwnPropertyDescriptor(value, 'trackId')?.value) : undefined;
    }
    const folder = (v: unknown, path: string) => object({
      id: text, trackId: text, startBeat: range(0, Number.MAX_VALUE), lengthBeats: length,
      takes: list<MidiTake>(owner(v) === 'drum' ? drumTake : instrumentTake, 128, 2),
      compSegments: list(segment, 4096, 1),
    })(v, path);
    const cell: Reader<LiveLoopCell> = (v, path) => {
      const kind = owner(v);
      return (kind === 'audio' ? audioCell : kind === 'drum' ? drumCell : instrumentCell)(v, path);
    };
    const grid = object({ scenes: list(scene, 64), cells: list(cell, 512), defaultLaunchQuantize: quantize });
    const read = <T>(key: string, reader: Reader<T>) => reader(d.required(record, key, key), key);
    return {
      midiTakeFolders: read('midiTakeFolders', list(folder, 1024)),
      expressionMaps: read('expressionMaps', list(map, 128)),
      liveLoopGrid: read('liveLoopGrid', grid),
    };
  }
  return { extensions, roots };
}
