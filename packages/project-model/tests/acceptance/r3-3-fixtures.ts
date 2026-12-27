import { readFileSync } from 'node:fs';

// Mutable wire values include deliberately malformed inputs and fields beyond the current Project type.
export type Wire = any;

export const INST = 'track-inst-a';
export const DRUM = 'track-drum';
export const AUDIO = 'track-audio';
export const BUS = 'track-bus';
export const MASTER = 'track-master';

export const ROOT_KEYS = [
  'id', 'schemaVersion', 'swing', 'hiHatChoke', 'title', 'bpm', 'timeSignature', 'key', 'scale',
  'lengthBars', 'lengthBeats', 'tempoMap', 'timeSignatureMap', 'audioAssets', 'audioTakeFolders',
  'automationLanes', 'automationReadState', 'audioRouting', 'vcaGroups', 'sidechains',
  'trackFreezes', 'trackVersions', 'modulationRoutes', 'tracks', 'chordTrack', 'sections',
  'createdAt', 'updatedAt',
] as const;

export function fixtureText(path: string): string {
  return readFileSync(new URL(`../fixtures/${path}`, import.meta.url), 'utf8').trimEnd();
}

export const fixture = (path: string): Wire => JSON.parse(fixtureText(path));
export const track = (p: Wire, id: string): Wire => p.tracks.find((t: Wire) => t.id === id);
export const volume = (trackId = INST) => ({ type: 'track-volume', trackId });
export const sendTarget = { type: 'track-send-level', trackId: INST, sendId: 'send-1' };
export const insert = (trackId: string, effectId: string, param: string) =>
  ({ type: 'track-insert-param', trackId, effectId, param });
export const point = (id: string, beat = 0, value = 1, interpolation = 'linear') =>
  ({ id, beat, value, interpolation });
export const region = (id: string, target = volume(), points: Wire[] = [point(`${id}-p`)]) =>
  ({ id, bypassed: false, target, points });
export const lfo = () =>
  ({ type: 'lfo', waveform: 'sine', rateHz: 1, depth: 0.5, bipolar: true, phase: 1, enabled: true });
export const syncLfo = () =>
  ({ type: 'lfo', waveform: 'randomHold', tempoSyncDivision: '1/64', depth: 0, bipolar: false, phase: 0, enabled: false });
export const midiCc = () =>
  ({ type: 'midi-cc', ccNumber: 1, channel: 'any', min: 0, max: 1, depth: 1, enabled: true });
export const route = (id: string, source: Wire = lfo(), target = volume()) => ({ id, source, target });
export const versions = (trackId: string, id: string, clips: Wire[] = []) =>
  ({ trackId, activeVersionId: id, versions: [{ id, name: id, clips }] });

export const note = (id: string) =>
  ({ id, pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100 });
export const midiClip = (id: string, trackId = INST) =>
  ({ id, trackId, type: 'midi', startBeat: 0, lengthBeats: 4, loop: false, notes: [] as Wire[] });
export const alias = (id: string, source: Wire) => ({
  id, trackId: source.trackId, type: source.type, startBeat: source.startBeat,
  lengthBeats: source.lengthBeats, loop: source.loop, aliasOf: source.id,
});

export const sampler = (audioAssetId: string, frames = 48000) => ({
  audioAssetId, rootNote: 60, gain: 0.9, trimStartFrame: 0, trimEndFrame: frames,
  loop: { enabled: false, startFrame: 0, endFrame: frames },
  envelope: { attack: 0.01, decay: 0.12, sustain: 0.75, release: 0.16 },
});

export function richV14(): Wire {
  const p = fixture('r3-2/base-v14.json');
  const lead = track(p, INST);
  lead.sampler = sampler('asset-1');
  lead.clips[0].controlPoints = [{ id: 'legacy-cc', control: 'modulation', beat: 1, value: 0.5 }];
  lead.clips.push({ ...alias('legacy-alias', lead.clips[0]), startBeat: 8 });
  track(p, AUDIO).clips[0].audioWarp = {
    algorithm: 'wsola-v1', formantMode: 'preserve', timingEnabled: true, pitchEnabled: false,
    markers: [{ sourceFrame: 0, targetBeatOffset: 0 }, { sourceFrame: 48000, targetBeatOffset: 2 }],
    pitchRegions: [],
  };
  p.vcaGroups = [{ id: 'legacy-vca', name: 'Band', gain: 1, mute: false, memberTrackIds: [INST, DRUM] }];
  p.sidechains = [{
    id: 'legacy-sidechain', targetTrackId: INST, sourceTrackId: DRUM,
    enabled: true, amount: 0.5, attackSeconds: 0.01, releaseSeconds: 0.2,
  }];
  p.trackFreezes = [{ trackId: DRUM, contentKeySha256: '0'.repeat(64) }];
  p.automationReadState.disabledTrackIds = ['track-inst-b'];
  p.automationLanes[0].points[0].curve = 0.5;
  return p;
}

/** Independent §2 migration expectation. Existing nested keys are kept in fixture order. */
export function expectedV15(legacy: Wire): Wire {
  const values = { ...legacy, schemaVersion: 15, trackVersions: [], modulationRoutes: [] };
  return Object.fromEntries(ROOT_KEYS.filter(key => Object.hasOwn(values, key)).map(key => [key, values[key]]));
}

export const baseV15 = (): Wire => expectedV15(fixture('r3-2/base-v14.json'));

export function meaningfulV15(legacy: Wire = fixture('r3-2/base-v14.json')): Wire {
  const p = expectedV15(legacy);
  const lead = track(p, INST);
  if (lead.clips.length === 0) lead.clips.push(midiClip('work'));
  lead.clips[0].automationLanes = [
    region('z-work-volume', volume(), [
      { ...point('z-first', 0, 0.25, 'hold'), curve: 0 },
      { ...point('a-last', lead.clips[0].lengthBeats, 1), curve: 1 },
    ]),
    region('a-work-send', sendTarget, []),
  ];
  const saved = { ...midiClip('z-saved-clip'), notes: [{ ...note('snapshot-note'), pitch: 84 }],
    automationLanes: [region('saved-region')] };
  const set = versions(INST, 'z-saved', [saved, { ...midiClip('a-saved-clip'), automationLanes: [] }]);
  set.versions.push({ id: 'a-empty', name: 'Empty', clips: [] });
  const audioClip = track(p, AUDIO).clips[0] ?? track(baseV15(), AUDIO).clips[0];
  p.trackVersions = [set, versions(AUDIO, 'audio-version', [{ ...audioClip, id: 'snapshot-audio', audioAssetId: 'snapshot-asset' }])];
  p.modulationRoutes = [route('z-hz'), route('m-sync', syncLfo(), sendTarget), route('a-cc', midiCc(), insert(INST, 'fx-1', 'cutoff'))];
  p.audioAssets.push({ ...p.audioAssets[0], id: 'snapshot-asset' });
  return p;
}

export function snapshotAudio(p: Wire): Wire {
  return p.trackVersions.find((set: Wire) => set.trackId === AUDIO).versions[0].clips[0];
}

export function retainedFixture(): Wire {
  const p = meaningfulV15();
  p.audioAssets = [{
    ...p.audioAssets[0], id: 'snapshot-asset',
  }];
  track(p, AUDIO).clips = [];
  return p;
}

export function totalItemsProject(): Wire {
  const p = baseV15();
  // 1 + 1 tempo/meter, 1 asset, 2 lanes + 3 points, 5 outputs + 1 send, 6 tracks,
  // 3 clips + 1 note + 1 hit, 3 effects + 9 params, 6 v15 items, 2 chords.
  const chord = { id: 'budget-chord-z', startBeat: 0, durationBeats: 4,
    symbol: 'C', root: 'C', quality: 'major', notes: Array<number>(100_000).fill(60) };
  p.chordTrack = [chord, { ...chord, id: 'budget-chord-a', startBeat: 4, notes: Array<number>(99_955).fill(60) }];
  p.trackVersions = [versions(INST, 'budget-version', [
    { ...midiClip('budget-snapshot'), automationLanes: [region('budget-region')] },
  ])];
  p.modulationRoutes = [route('budget-route')];
  return p;
}

export function resolvedStoredProject(drum = false): Wire {
  const p = baseV15();
  track(p, INST).clips = [];
  track(p, DRUM).clips = [];
  const owner = drum ? DRUM : INST;
  const source = drum
    ? { ...midiClip('saved-source', owner), type: 'drum', notes: undefined, stepsPerBar: 16,
        drumEvents: Array.from({ length: 200 }, (_, i) => ({ id: `saved-hit-${i}`, lane: 'kick', stepIndex: i % 16, velocity: 100 })) }
    : { ...midiClip('saved-source', owner), notes: Array.from({ length: 200 }, (_, i) => note(`saved-note-${i}`)) };
  if (drum) delete source.notes;
  const set = versions(owner, 'dense-version', [source, ...Array.from({ length: 999 }, (_, i) => alias(`saved-alias-${i}`, source))]);
  set.versions.push({ id: 'empty-version', name: 'Empty', clips: [] });
  p.trackVersions = [set];
  return p;
}
