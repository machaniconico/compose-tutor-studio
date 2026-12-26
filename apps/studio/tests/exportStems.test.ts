import { type Project } from '@cts/project-model';
import { describe, expect, it, vi } from 'vitest';
import { createDefaultProject } from '../src/state/defaultProject';
import {
  analyzeStemReconstruction,
  assertStemZipFits,
  buildStemZip,
  MAX_STEM_ZIP_BYTES,
  stemZipArchiveBytes,
  planStemZip,
  sanitizeStemName,
  StemExportError,
  stemFileNames,
  stemTracks,
  stemZipFileName,
  wavFileByteLength,
} from '../src/features/export/exportStems';
import { planBusTrackWavRender, planSelectedTrackWavRender, planWavRender } from '../src/audio/wav';
import { zipStore } from '../src/features/export/zipStore';

const base = createDefaultProject();
const withTracks = (patch: (track: Project['tracks'][number]) => Partial<Project['tracks'][number]>): Project => ({
  ...base,
  tracks: base.tracks.map((track) => ({ ...track, ...patch(track) })),
});

describe('stem file names', () => {
  it.each([
    ['../../etc/passwd', '.._.._etc_passwd'.replace(/^\.+/, '')],
    ['a/b\\c', 'a_b_c'],
    ['CON', '_CON'],
    ['nul.txt', '_nul.txt'],
    ['LPT1', '_LPT1'],
    ['Lead. . ', 'Lead'],
    ['..', 'track'],
    ['   ', 'track'],
    ['', 'track'],
    ['a\u0000b\u0007c‮d', 'a_b_c_d'],
    ['lone\uD800x', 'lone_x'],
    ['q:w*e?r"t<y>u|i', 'q_w_e_r_t_y_u_i'],
  ])('sanitizes %j', (input, expected) => {
    const result = sanitizeStemName(input);
    expect(result).toBe(expected);
    expect(result).not.toMatch(/[\\/:*?"<>|\u0000-\u001f]/);
    expect(result).not.toBe('..');
    expect(result).not.toMatch(/[. ]$/);
  });

  it('keeps Japanese, emoji pairs and joiners, and limits the length', () => {
    expect(sanitizeStemName('メロディ🙂')).toBe('メロディ🙂');
    expect(sanitizeStemName('👨‍👩‍👧')).toBe('👨‍👩‍👧');
    const long = sanitizeStemName('あ'.repeat(500));
    expect(Array.from(long)).toHaveLength(64);
  });

  it('numbers by order and de-duplicates case-insensitively', () => {
    expect(stemFileNames(['Melody', 'melody', 'MELODY', 'Bass'])).toEqual([
      '01_Melody.wav',
      '02_melody (2).wav',
      '03_MELODY (3).wav',
      '04_Bass.wav',
    ]);
    const many = stemFileNames(Array.from({ length: 100 }, () => 'x'));
    expect(many[0]).toBe('001_x.wav');
    expect(new Set(many.map((name) => name.toLowerCase())).size).toBe(100);
    expect(stemFileNames([])).toEqual([]);
  });

  it('names the archive from the project title', () => {
    expect(stemZipFileName('My/Song')).toBe('My_Song - stems.zip');
  });
});

describe('stem selection and planning', () => {
  it('skips master, bus, muted and non-soloed tracks', () => {
    const muted = withTracks((t) => (t.name === 'Bass' ? { mute: true } : {}));
    expect(stemTracks(muted).map((t) => t.name)).toEqual(['Chords', 'Melody', 'Drums']);
    const soloed = withTracks((t) => (t.name === 'Drums' ? { solo: true } : {}));
    expect(stemTracks(soloed).map((t) => t.name)).toEqual(['Drums']);
  });

  it('refuses when nothing is audible', () => {
    const project = withTracks((t) => ({ mute: t.type !== 'master' }));
    expect(() => planStemZip(project, {})).toThrow(StemExportError);
  });

  it('gives every stem the same exact length and matching byte size', () => {
    for (const format of [{}, { sampleRate: 48000, bitDepth: 24, dither: false }] as const) {
      const plan = planStemZip(base, format);
      expect(plan.files).toHaveLength(4);
      expect(new Set(plan.files.map((f) => f.byteLength)).size).toBe(1);
      expect(plan.files[0]!.byteLength).toBe(
        wavFileByteLength(plan.frames, format.bitDepth ?? 16),
      );
      expect(plan.files.map((f) => f.name.slice(0, 3))).toEqual(['01_', '02_', '03_', '04_']);
    }
  });

  it('pads a plan to minFrames without shrinking it', () => {
    const track = base.tracks[0]!;
    const plain = planSelectedTrackWavRender(base, track.id);
    expect(planSelectedTrackWavRender(base, track.id, {}, plain.frames + 1000).frames)
      .toBe(plain.frames + 1000);
    expect(planSelectedTrackWavRender(base, track.id, {}, 1).frames).toBe(plain.frames);
  });
});

describe('stem ZIP bytes', () => {
  it('is deterministic and uses STORE with UTF-8 names', async () => {
    const files = [
      { name: '01_メロディ.wav', byteLength: 8 },
      { name: '02_Bass.wav', byteLength: 8 },
    ];
    const make = async () => zipStore(files, async (_f, i) => new Uint8Array(8).fill(i + 1).buffer);
    const first = await (await make()).arrayBuffer();
    const second = await (await make()).arrayBuffer();
    expect(new Uint8Array(first)).toEqual(new Uint8Array(second));
    const view = new DataView(first);
    expect(view.getUint32(0, true)).toBe(0x04034b50);
    expect(view.getUint16(6, true) & (1 << 11)).toBe(1 << 11);
    expect(view.getUint16(8, true)).toBe(0); // STORE
    expect(view.getUint16(12, true)).toBe(0x21); // fixed DOS date
  });
});

// Routing fixtures: Chords -> Bus -> Master, Bass -> Master, Melody -> Master + send to Return.
function routed(patch: Record<string, Partial<Project['tracks'][number]>> = {}): Project {
  const [chords, bass, melody, drums] = base.tracks;
  const master = base.tracks.find((t) => t.type === 'master')!;
  const mk = (id: string, name: string) => ({
    ...master, id, name, type: 'bus' as const, role: 'general' as const,
  });
  const bus = mk('bus', 'Bus');
  const ret = mk('ret', 'Return');
  const tracks = [chords!, bass!, melody!, drums!, bus, ret, master].map((t) => ({
    ...t, ...(patch[t.name] ?? {}),
  }));
  return {
    ...base,
    tracks,
    audioRouting: {
      outputs: [
        { sourceTrackId: chords!.id, destination: { type: 'bus', trackId: 'bus' } },
        { sourceTrackId: bass!.id, destination: { type: 'master' } },
        { sourceTrackId: melody!.id, destination: { type: 'master' } },
        { sourceTrackId: drums!.id, destination: { type: 'master' } },
        { sourceTrackId: 'bus', destination: { type: 'master' } },
        { sourceTrackId: 'ret', destination: { type: 'master' } },
      ],
      sends: [{
        id: 's1', sourceTrackId: melody!.id, targetBusId: 'ret',
        position: 'post-fader', gain: 1, enabled: true,
      }],
    },
  };
}
const names = (project: Project) => stemTracks(project).map((t) => t.name);

describe('stem reconstruction', () => {
  const compressor = { id: 'comp', type: 'compressor' as const, enabled: true, params: {} };
  const sidechain = (project: Project, targetTrackId: string) => ({
    id: 'duck', sourceTrackId: project.tracks[1]!.id, targetTrackId,
    enabled: true, amount: 0.5, attackSeconds: 0.01, releaseSeconds: 0.1,
  });

  it('expects a linear sum through linear buses and with an optional Master reference', () => {
    const analysis = analyzeStemReconstruction(routed(), { includeMaster: true });
    expect(analysis).toMatchObject({ linearSumExpected: true, reasons: [] });
    expect(analysis.notes).toEqual([
      expect.stringContaining('聴き比べ'),
      expect.stringContaining('リミッター'),
    ]);
  });

  it('warns about double-counting only when a Bus is actually included', () => {
    const options = { includeBuses: true };
    expect(analyzeStemReconstruction(routed(), options)).toMatchObject({
      linearSumExpected: false, reasons: ['bus-overlap'], notes: expect.arrayContaining([expect.stringContaining('二重')]),
    });
    expect(analyzeStemReconstruction(base, options).linearSumExpected).toBe(true);
    expect(analyzeStemReconstruction(routed({ Bus: { mute: true }, Return: { mute: true } }), options)
      .linearSumExpected).toBe(true);
  });

  it.each(['source', 'bus'])('warns about ducking on an audible %s', (target) => {
    const project = routed({ Bass: { mute: true } });
    project.sidechains = [sidechain(project, target === 'source' ? project.tracks[0]!.id : 'bus')];
    expect(analyzeStemReconstruction(project)).toMatchObject({ linearSumExpected: false, reasons: ['sidechain'] });
  });

  it.each(['disabled', 'zero amount', 'muted target', 'blocked target', 'missing trigger'])(
    'ignores ducking with %s', (condition) => {
      const project = routed(condition === 'muted target' ? { Chords: { mute: true } }
        : condition === 'blocked target' ? { Bus: { mute: true } } : {});
      const route = sidechain(project, project.tracks[0]!.id);
      if (condition === 'disabled') route.enabled = false;
      if (condition === 'zero amount') route.amount = 0;
      if (condition === 'missing trigger') route.sourceTrackId = 'missing';
      project.sidechains = [route];
      expect(analyzeStemReconstruction(project)).toMatchObject({ linearSumExpected: true, reasons: [] });
    },
  );

  it.each([
    ['Bus', 'bus-compressor'],
    ['Return', 'bus-compressor'],
    ['Master', 'master-compressor'],
  ])('warns about an active compressor on %s', (name, reason) => {
    expect(analyzeStemReconstruction(routed({ [name]: { effects: [compressor] } })))
      .toMatchObject({ linearSumExpected: false, reasons: [reason] });
  });

  it('collects multiple independent cautions', () => {
    const project = routed({ Bus: { effects: [compressor] }, Master: { effects: [{ ...compressor, id: 'master-comp' }] } });
    project.sidechains = [sidechain(project, 'bus')];
    expect(analyzeStemReconstruction(project, { includeBuses: true }).reasons)
      .toEqual(['bus-overlap', 'sidechain', 'bus-compressor', 'master-compressor']);
  });

  it('ignores disabled effects, source inserts, and buses outside active paths', () => {
    const project = routed({
      Chords: { effects: [{ ...compressor, id: 'source-comp' }] },
      Bus: { effects: [{ ...compressor, id: 'bus-comp' }], mute: true },
      Return: { effects: [{ ...compressor, id: 'return-comp' }] },
      Master: { effects: [{ ...compressor, enabled: false }] },
    });
    project.audioRouting.sends[0]!.gain = 0;
    expect(analyzeStemReconstruction(project, { includeBuses: true }))
      .toMatchObject({ linearSumExpected: true, reasons: [] });
  });

  it('excludes paths closed by solo from warnings', () => {
    const project = routed({ Bass: { solo: true }, Bus: { effects: [compressor] } });
    project.sidechains = [sidechain(project, project.tracks[0]!.id)];
    expect(analyzeStemReconstruction(project, { includeBuses: true }))
      .toMatchObject({ linearSumExpected: true, reasons: [], notes: [] });
  });

  it.each([Number.NaN, Infinity, -0.1, 2.1])('rejects invalid Master volume %s', (volume) => {
    expect(analyzeStemReconstruction(routed({ Master: { volume } })))
      .toMatchObject({ linearSumExpected: false, reasons: ['invalid-master-volume'] });
  });

  it('reports when no sources can be exported or the routing is invalid', () => {
    expect(analyzeStemReconstruction(withTracks(() => ({ mute: true }))))
      .toMatchObject({ linearSumExpected: false, reasons: ['no-source-stems'] });
    const project = routed();
    project.audioRouting.outputs[0]!.destination = { type: 'bus', trackId: 'missing' };
    expect(analyzeStemReconstruction(project)).toMatchObject({ linearSumExpected: false, reasons: ['invalid-routing'] });
  });
});

describe('stem audibility follows the mixer routing', () => {
  it('keeps every source when nothing is soloed or muted', () => {
    expect(names(routed())).toEqual(['Chords', 'Bass', 'Melody', 'Drums']);
  });
  it('a soloed Bus keeps the sources routed into it', () => {
    expect(names(routed({ Bus: { solo: true } }))).toEqual(['Chords']);
  });
  it('a track soloed inside a Bus leaves the Bus siblings out', () => {
    expect(names(routed({ Chords: { solo: true } }))).toEqual(['Chords']);
  });
  it('a muted Bus silences the sources that only feed it', () => {
    expect(names(routed({ Bus: { mute: true } }))).toEqual(['Bass', 'Melody', 'Drums']);
  });
  it('a soloed source keeps itself even when it also sends to a Return', () => {
    expect(names(routed({ Melody: { solo: true } }))).toEqual(['Melody']);
  });
  it('a soloed Return keeps the source that sends to it', () => {
    expect(names(routed({ Return: { solo: true } }))).toEqual(['Melody']);
  });
  it('a muted source is skipped', () => {
    expect(names(routed({ Bass: { mute: true } }))).toEqual(['Chords', 'Melody', 'Drums']);
  });
});

describe('optional Bus and Master stems', () => {
  it('keeps the exact source-only plan when options are omitted or false', () => {
    const project = routed();
    const plan = planStemZip(project, {});
    expect(plan.files.map((file) => file.name)).toEqual([
      '01_Chords.wav', '02_Bass.wav', '03_Melody.wav', '04_Drums.wav',
    ]);
    expect(planStemZip(project, {}, { includeBuses: false, includeMaster: false })).toEqual(plan);
  });

  it('includes fed Buses through nested outputs and excludes muted, empty and blocked Buses', () => {
    const original = routed();
    const bus = original.tracks.find((track) => track.id === 'bus')!;
    const project: Project = {
      ...original,
      tracks: [...original.tracks, { ...bus, id: 'empty' }, { ...bus, id: 'muted', mute: true }],
      audioRouting: {
        outputs: [
          ...original.audioRouting.outputs.map((output) => output.sourceTrackId === 'bus'
            ? { ...output, destination: { type: 'bus' as const, trackId: 'ret' } }
            : output.sourceTrackId === original.tracks[1]!.id
              ? { ...output, destination: { type: 'bus' as const, trackId: 'muted' } }
              : output),
          { sourceTrackId: 'empty', destination: { type: 'master' } },
          { sourceTrackId: 'muted', destination: { type: 'master' } },
        ],
        sends: original.audioRouting.sends.map((send) => ({ ...send, gain: 0 })),
      },
    };
    const options = { includeBuses: true };
    expect(planStemZip(project, {}, options).files.map((file) => file.trackId)).toEqual([
      original.tracks[0]!.id, original.tracks[2]!.id, original.tracks[3]!.id, 'bus', 'ret',
    ]);
    const blocked = {
      ...project, tracks: project.tracks.map((track) =>
        track.id === 'ret' ? { ...track, mute: true } : track),
    };
    expect(stemTracks(blocked, options).map((track) => track.name)).toEqual(['Melody', 'Drums']);
  });

  it('plans the Bus from its active upstream sources with the requested WAV range and format', () => {
    const delay = {
      id: 'bus-delay', type: 'delay' as const, enabled: true,
      params: { delayTime: 0.5, feedback: 0.8, mix: 1 },
    };
    const active = routed({ Bus: { effects: [delay] } });
    const mutedSource = routed({ Chords: { mute: true }, Bus: { effects: [delay] } });
    const options = {
      sampleRate: 48000, bitDepth: 24,
      range: { startBeat: 1, endBeat: 4, startTick: 480, endTick: 1920 },
    } as const;
    const plan = planBusTrackWavRender(active, 'bus', options);
    expect(plan).toMatchObject({ sampleRate: 48000, bitDepth: 24, lengthBeats: 4 });
    expect(plan.frames).toBeGreaterThan(planBusTrackWavRender(mutedSource, 'bus', options).frames);
    expect(planBusTrackWavRender(active, 'bus', { ...options, minFrames: plan.frames + 1 }).frames)
      .toBe(plan.frames + 1);
  });

  it.each([false, true])('sizes a trimmed loop with optional buses and master (%s)', (includeBuses) => {
    const project = routed();
    const extras = { includeBuses, includeMaster: true };
    const format = { sampleRate: 48000, bitDepth: 24 } as const;
    const range = { startBeat: 1, endBeat: 4, startTick: 480, endTick: 1920 };
    const plan = planStemZip(project, format, { ...extras, range });
    expect(plan.frames).toBeLessThan(planStemZip(project, format, extras).frames);
    expect(plan.files).toHaveLength(includeBuses ? 7 : 5);
    const fromStart = planStemZip(project, format, {
      ...extras, range: { ...range, startBeat: 0, startTick: 0 },
    });
    expect(plan.frames).toBe(fromStart.frames - Math.round(48000 * 60 / project.bpm));
    expect(plan.files.every((file) => file.byteLength === wavFileByteLength(plan.frames, 24))).toBe(true);
  });

  it('aligns a Master-only addition and reserves its file name', () => {
    const project = routed({ Chords: { name: 'Master' } });
    const format = { sampleRate: 48000, bitDepth: 24 } as const;
    const sources = planStemZip(project, format);
    const plan = planStemZip(project, format, { includeMaster: true });
    expect(plan.frames).toBe(Math.max(
      sources.frames,
      planWavRender(project, undefined, undefined, undefined, format).frames,
    ));
    expect(plan.files.map((file) => file.name)).toEqual([
      '00_Master.wav', ...sources.files.map((file) => file.name),
    ]);
    expect(plan.files.every((file) => file.byteLength === wavFileByteLength(plan.frames, 24))).toBe(true);
  });

  it('writes both optional types in order with one render lease and no normalization', async () => {
    const project = routed();
    const options = { includeMaster: true, includeBuses: true };
    const plan = planStemZip(project, {}, options);
    const rendered: Array<string | null> = [];
    const onProgress = vi.fn();
    let leased = false;
    const acquire = (id: string | null, renderOptions: unknown) => {
      expect(leased).toBe(false);
      expect(renderOptions).toMatchObject({ minFrames: plan.frames, normalize: false });
      leased = true;
      rendered.push(id);
      return {
        blob: new Blob([new Uint8Array(wavFileByteLength(plan.frames, 16))]),
        release: () => { leased = false; },
      };
    };
    vi.resetModules();
    vi.doMock('../src/audio/wav', async (original) => ({
      ...(await original<typeof import('../src/audio/wav')>()),
      renderProjectToWav: (_p: Project, renderOptions: unknown) => acquire(null, renderOptions),
      renderBusTrackToWav: (_p: Project, id: string, renderOptions: unknown) => {
        expect(['bus', 'ret']).toContain(id);
        return acquire(id, renderOptions);
      },
      renderSelectedTrackToWav: (_p: Project, id: string, renderOptions: unknown) => {
        expect(['bus', 'ret']).not.toContain(id);
        expect(renderOptions).toMatchObject({ respectMixRouting: true });
        return acquire(id, renderOptions);
      },
    }));
    try {
      const exporter = await import('../src/features/export/exportStems');
      const archive = await exporter.buildStemZip(project, {}, onProgress, options);
      const view = new DataView(await archive.arrayBuffer());
      const decoder = new TextDecoder();
      let offset = 0;
      for (const file of plan.files) {
        expect(view.getUint32(offset, true)).toBe(0x04034b50);
        expect(view.getUint32(offset + 18, true)).toBe(file.byteLength);
        const nameBytes = view.getUint16(offset + 26, true);
        expect(decoder.decode(new Uint8Array(view.buffer, offset + 30, nameBytes))).toBe(file.name);
        offset += 30 + nameBytes + file.byteLength;
      }
      expect(rendered).toEqual([null, ...project.tracks.filter((t) => t.type !== 'master').map((t) => t.id)]);
      expect(onProgress.mock.calls).toEqual(plan.files.map((_, index) => [index + 1, plan.files.length]));
      expect(leased).toBe(false);
    } finally {
      vi.doUnmock('../src/audio/wav');
    }
  });
});

describe('exact archive size preflight', () => {
  const longNames = Array.from({ length: 63 }, (_, i) =>
    `${String(i + 1).padStart(2, '0')}_${'x'.repeat(64)}.wav`);
  it('counts local headers, names twice, central entries and the EOCD', () => {
    const nameBytes = (n: string) => new TextEncoder().encode(n).length;
    const wav = 1000;
    const expected = longNames.reduce((sum, n) => sum + 30 + nameBytes(n) + wav + 46 + nameBytes(n), 22);
    expect(stemZipArchiveBytes(longNames, wav)).toBe(expected);
  });
  it('accepts exactly the cap and refuses one byte more', () => {
    const overhead = stemZipArchiveBytes(longNames, 0);
    const wav = Math.floor((MAX_STEM_ZIP_BYTES - overhead) / longNames.length);
    const total = stemZipArchiveBytes(longNames, wav);
    expect(total).toBeLessThanOrEqual(MAX_STEM_ZIP_BYTES);
    expect(() => assertStemZipFits(longNames, wav)).not.toThrow();
    expect(() => assertStemZipFits(longNames, wav + 1)).toThrow(StemExportError);
    expect(() => assertStemZipFits(longNames, Math.floor(MAX_STEM_ZIP_BYTES / 63))).toThrow(StemExportError);
  });
});

describe('entry name byte cap', () => {
  const bytes = (s: string) => new TextEncoder().encode(s).length;
  it('caps emoji names at 200 UTF-8 bytes on a code point boundary', () => {
    const [name] = stemFileNames(['🙂'.repeat(64)]);
    expect(bytes(name!)).toBeLessThanOrEqual(200);
    expect(name!.startsWith('01_')).toBe(true);
    expect(name!.endsWith('.wav')).toBe(true);
    expect(() => new TextDecoder('utf-8', { fatal: true }).decode(new TextEncoder().encode(name!))).not.toThrow();
    expect(new TextDecoder("utf-8", { fatal: true }).decode(new TextEncoder().encode(name!))).toBe(name);
  });
  it('caps CJK names and keeps them distinct after de-duplication', () => {
    const out = stemFileNames(['あ'.repeat(64), 'あ'.repeat(64)]);
    for (const n of out) expect(bytes(n)).toBeLessThanOrEqual(200 + 4);
    expect(new Set(out).size).toBe(2);
    expect(bytes(out[0]!)).toBeLessThanOrEqual(200);
  });
});

describe('common stem length', () => {
  it('renders every stem to the longest planned length, tails included', async () => {
    const [chords, bass] = base.tracks;
    const tail = {
      id: 'fx', type: 'delay' as const, enabled: true,
      params: { delayTime: 1, feedback: 0.8, mix: 1 },
    };
    const project: Project = {
      ...base,
      tracks: base.tracks.map((t) => (t.id === chords!.id
        ? { ...t, effects: [tail], clips: [{ id: 'c', trackId: t.id, type: 'midi' as const, startBeat: 0, lengthBeats: 4, loop: false,
          notes: [{ id: 'n', pitch: 60, startBeat: 3.5, durationBeats: 0.5, velocity: 100 }] }] }
        : t)),
    };
    const own = (id: string) => planSelectedTrackWavRender(project, id).frames;
    expect(own(chords!.id)).toBeGreaterThan(own(bass!.id));
    const plan = planStemZip(project, {});
    expect(plan.frames).toBe(Math.max(...stemTracks(project).map((t) => own(t.id))));
    const seen: Array<number | undefined> = [];
    vi.resetModules();
    vi.doMock('../src/audio/wav', async (orig) => ({
      ...(await orig<typeof import('../src/audio/wav')>()),
      renderSelectedTrackToWav: async (_p: Project, _id: string, o: { minFrames?: number }) => {
        seen.push(o.minFrames);
        const blob = new Blob([new Uint8Array(wavFileByteLength(plan.frames, 16))]);
        return { blob, released: false, release: () => undefined };
      },
    }));
    const mod = await import('../src/features/export/exportStems');
    await mod.buildStemZip(project, {});
    vi.doUnmock('../src/audio/wav');
    expect(seen).toEqual(stemTracks(project).map(() => plan.frames));
    expect(buildStemZip).toBeTypeOf('function');
  });
});
