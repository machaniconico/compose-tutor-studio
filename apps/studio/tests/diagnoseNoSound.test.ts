import { describe, expect, it } from 'vitest';
import {
  createEmptyProject, CURRENT_SCHEMA_VERSION, MAX_RUNTIME_EVENTS_PER_DENSITY_WINDOW,
  type AudioRouting,
  type AutomationLane,
  type Project,
  type Track,
} from '@cts/project-model';
import {
  buildNoSoundInput,
  diagnoseNoSound,
  type NoSoundDiagnosisInput,
  type NoSoundIssueId,
  type NoSoundTrackInput,
} from '../src/features/transport/diagnoseNoSound';

const track = (id: string, patch: Partial<NoSoundTrackInput> = {}): NoSoundTrackInput => ({
  id,
  name: id,
  muted: false,
  solo: false,
  gain: 0.8,
  noteCount: 4,
  ...patch,
});

const input = (patch: Partial<NoSoundDiagnosisInput> = {}): NoSoundDiagnosisInput => ({
  masterTrackId: 'master',
  masterGain: 1,
  selectedTrackId: 'a',
  hasChordTrack: true,
  tracks: [track('a'), track('b')],
  ...patch,
});

const item = (value: NoSoundDiagnosisInput, id: NoSoundIssueId) =>
  diagnoseNoSound(value).items.find((candidate) => candidate.id === id);

describe('diagnoseNoSound', () => {
  it('reports nothing blocking for an audible project, ending with the device check', () => {
    const result = diagnoseNoSound(input());
    expect(result.hasBlockingIssue).toBe(false);
    expect(result.items.at(-1)).toMatchObject({ id: 'osOrDeviceOutputCheck', status: 'info' });
    expect(result.items.at(-1)!.fixAction).toBeUndefined();
  });

  it.each([0, 0.005, Number.NaN])('flags master gain %s and offers a reset', (masterGain) => {
    expect(item(input({ masterGain }), 'masterVolumeMutedOrZero')).toMatchObject({
      status: 'error',
      fixAction: { type: 'resetMasterVolume', trackId: 'master', targetGain: 1 },
    });
  });

  it('warns when the only solo is an empty track, or another track is being edited', () => {
    const empty = input({
      selectedTrackId: 'b',
      tracks: [track('a'), track('b', { solo: true, noteCount: 0 })],
    });
    expect(item(empty, 'soloIsolatingEmptyTrack')).toMatchObject({
      status: 'warn',
      fixAction: { type: 'clearAllSolo', trackIds: ['b'] },
    });
    const elsewhere = input({ tracks: [track('a'), track('b', { solo: true })] });
    expect(item(elsewhere, 'soloIsolatingEmptyTrack')!.status).toBe('warn');
    const own = input({ tracks: [track('a', { solo: true }), track('b')] });
    expect(item(own, 'soloIsolatingEmptyTrack')!.status).toBe('ok');
    const bus = input({
      selectedTrackId: 'bus',
      tracks: [
        track('a', { outputBusId: 'bus' }),
        track('bus', { solo: true, noteCount: 0, isBus: true }),
      ],
    });
    expect(item(bus, 'soloIsolatingEmptyTrack')!.status).toBe('ok');
  });

  it.each([
    ['volume 0', { gain: 0 }],
    ['no notes', { noteCount: 0 }],
  ])('blocks when the only solo cannot sound (%s), with nothing selected', (_label, patch) => {
    const value = input({
      selectedTrackId: null,
      tracks: [track('a'), track('b', { solo: true, ...patch })],
    });
    expect(diagnoseNoSound(value).hasBlockingIssue).toBe(true);
    expect(item(value, 'soloIsolatingEmptyTrack')).toMatchObject({
      status: 'warn',
      fixAction: { type: 'clearAllSolo', trackIds: ['b'] },
    });
  });

  const soloBus = (source: Partial<NoSoundTrackInput>, bus: Partial<NoSoundTrackInput> = {}) =>
    input({
      selectedTrackId: 'bus',
      tracks: [
        track('a', source),
        track('bus', { solo: true, noteCount: 0, isBus: true, ...bus }),
      ],
    });

  it.each([
    ['nothing routed to it', soloBus({})],
    ['a muted source', soloBus({ outputBusId: 'bus', muted: true })],
    ['a source at volume 0', soloBus({ sendBusIds: ['bus'], gain: 0 })],
    ['an empty source', soloBus({ outputBusId: 'bus', noteCount: 0 })],
    ['a bus at volume 0', soloBus({ outputBusId: 'bus' }, { gain: 0 })],
  ])('blocks a soloed bus with %s', (_label, value) => {
    expect(diagnoseNoSound(value).hasBlockingIssue).toBe(true);
    expect(item(value, 'soloIsolatingEmptyTrack')).toMatchObject({
      status: 'warn',
      fixAction: { type: 'clearAllSolo', trackIds: ['bus'] },
    });
  });

  it('accepts a soloed bus fed by a send, directly or through another bus', () => {
    expect(item(soloBus({ sendBusIds: ['bus'] }), 'soloIsolatingEmptyTrack')!.status).toBe('ok');
    const nested = input({
      selectedTrackId: null,
      tracks: [
        track('a', { outputBusId: 'inner' }),
        track('inner', { noteCount: 0, isBus: true, outputBusId: 'bus' }),
        track('bus', { solo: true, noteCount: 0, isBus: true }),
      ],
    });
    expect(item(nested, 'soloIsolatingEmptyTrack')!.status).toBe('ok');
  });

  it('treats mute as stronger than solo, like the audio engine', () => {
    const value = input({ tracks: [track('a', { muted: true, solo: true }), track('b')] });
    expect(item(value, 'soloIsolatingEmptyTrack')!.status).toBe('ok');
    expect(item(value, 'selectedTrackMuted')).toMatchObject({
      status: 'warn',
      fixAction: { type: 'unmuteSelectedTrack', trackId: 'a' },
    });
  });

  it('separates "every sounding track is silent" from "only the selected one is"', () => {
    const all = input({
      tracks: [
        track('a', { muted: true }),
        track('b', { gain: 0 }),
        track('empty', { noteCount: 0 }),
      ],
    });
    expect(item(all, 'allAudibleTracksMuted')).toMatchObject({
      status: 'error',
      fixAction: { type: 'unmuteTracks', trackIds: ['a', 'b'] },
    });
    expect(item(all, 'selectedTrackMuted')).toBeUndefined();

    const one = input({ tracks: [track('a', { muted: true }), track('b')] });
    expect(item(one, 'allAudibleTracksMuted')!.status).toBe('ok');
    expect(item(one, 'selectedTrackMuted')!.status).toBe('warn');
  });

  it('warns for a project with no content until a note exists', () => {
    const none = input({ tracks: [track('a', { noteCount: 0 })] });
    expect(item(none, 'noNotesOrClipsInProject')).toMatchObject({
      status: 'warn',
      fixAction: { type: 'insertStarterChordProgression' },
    });
    const one = input({ tracks: [track('a', { noteCount: 1 })] });
    expect(item(one, 'noNotesOrClipsInProject')!.status).toBe('ok');
  });

  it.each([
    ['no tracks at all', []],
    ['no chord track', [track('a', { noteCount: 0 })]],
  ])('does not offer starter chords with %s', (_label, tracks) => {
    const value = input({ tracks, hasChordTrack: false });
    const none = item(value, 'noNotesOrClipsInProject')!;
    expect(none.status).toBe('warn');
    expect(none.detailJa).toContain('トラックを追加');
    expect(none.fixAction).toBeUndefined();
    expect(none.fixLabelJa).toBeUndefined();
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY])(
    'treats a non-finite track volume (%s) as silent and offers to restore it',
    (gain) => {
      const value = input({ tracks: [track('a', { gain }), track('empty', { noteCount: 0 })] });
      expect(item(value, 'allAudibleTracksMuted')).toMatchObject({
        status: 'error',
        fixAction: { type: 'unmuteTracks', trackIds: ['a'], restoreGain: 1 },
      });
    },
  );

  it('reports a broken routing as an error item', () => {
    const result = diagnoseNoSound(input({ routingError: '出力先のバスがありません' }));
    expect(result.hasBlockingIssue).toBe(true);
    expect(result.items.find((candidate) => candidate.id === 'invalidAudioRouting'))
      .toMatchObject({ status: 'error' });
    expect(item(input(), 'invalidAudioRouting')).toBeUndefined();
  });
});

describe('diagnoseNoSound with the engine routing (compileAudioRouting + resolveAudioRoutingMix)', () => {
  const routedTrack = (id: string, patch: Partial<Track> = {}): Track => ({
    id,
    name: id,
    type: 'instrument',
    role: 'general',
    clips: [],
    volume: 0.8,
    pan: 0,
    mute: false,
    solo: false,
    effects: [],
    ...patch,
  });
  const withNotes = (id: string, patch: Partial<Track> = {}): Track => routedTrack(id, {
    clips: [{
      id: `${id}-clip`,
      trackId: id,
      type: 'midi',
      startBeat: 0,
      lengthBeats: 4,
      loop: false,
      notes: [{ id: `${id}-n1`, pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100 }],
    }],
    ...patch,
  });
  const routedProject = (tracks: Track[], audioRouting: AudioRouting): Project => ({
    id: 'no-sound-routing',
    schemaVersion: CURRENT_SCHEMA_VERSION,
    vcaGroups: [], sidechains: [], trackFreezes: [], trackVersions: [], modulationRoutes: [], midiTakeFolders: [], expressionMaps: [], liveLoopGrid: { scenes: [], cells: [], defaultLaunchQuantize: 'bar' },
    swing: 0,
    hiHatChoke: false,
    title: 'No sound routing',
    bpm: 120,
    timeSignature: [4, 4],
    key: 'C',
    scale: 'major',
    lengthBars: 1,
    lengthBeats: 4,
    tempoMap: [{ id: 'tempo-0', beat: 0, bpm: 120 }],
    timeSignatureMap: [{ id: 'meter-0', beat: 0, numerator: 4, denominator: 4 }],
    audioAssets: [],
    audioTakeFolders: [],
    automationLanes: [],
    automationReadState: { globalEnabled: true, disabledTrackIds: [] },
    audioRouting,
    tracks: [...tracks, routedTrack('master', { type: 'master', volume: 1 })],
    chordTrack: [],
    sections: [],
    createdAt: 'now',
    updatedAt: 'now',
  });
  const diagnose = (project: Project, selectedTrackId: string | null) =>
    diagnoseNoSound(buildNoSoundInput(project, selectedTrackId));
  const find = (result: ReturnType<typeof diagnoseNoSound>, id: NoSoundIssueId) =>
    result.items.find((candidate) => candidate.id === id);

  // 楽器 → バス → Master(バスへは主出力でつなぐ)。
  const instToBus = (inst: Partial<Track>, bus: Partial<Track>) => routedProject(
    [withNotes('inst', inst), routedTrack('bus', { type: 'bus', ...bus })],
    {
      outputs: [
        { sourceTrackId: 'inst', destination: { type: 'bus', trackId: 'bus' } },
        { sourceTrackId: 'bus', destination: { type: 'master' } },
      ],
      sends: [],
    },
  );

  it.each([
    ['muted', { mute: true }],
    ['at volume 0', { volume: 0 }],
  ] satisfies Array<[string, Partial<Track>]>)(
    'blocks a soloed instrument whose output Bus is %s, and offers to restore that Bus',
    (_label, busPatch) => {
      const result = diagnose(instToBus({ solo: true }, busPatch), 'inst');
      expect(result.hasBlockingIssue).toBe(true);
      expect(find(result, 'routeBusMutedOrZero')).toMatchObject({
        status: 'warn',
        fixAction: { type: 'unmuteTracks', trackIds: ['bus'], restoreGain: 1 },
      });
      // 原因はバスだけ。ソロや自分のミュートのせいにはしない。
      expect(find(result, 'soloIsolatingEmptyTrack')!.status).toBe('ok');
      expect(find(result, 'selectedTrackMuted')).toBeUndefined();
    },
  );

  it('does not blame solo for a selected instrument feeding a soloed Bus that reaches Master', () => {
    const result = diagnose(instToBus({}, { solo: true }), 'inst');
    expect(find(result, 'soloIsolatingEmptyTrack')!.status).toBe('ok');
    expect(find(result, 'routeBusMutedOrZero')).toBeUndefined();
    expect(result.hasBlockingIssue).toBe(false);
  });

  it('accepts a volume-0 instrument heard through a pre-fader send into a soloed Bus', () => {
    const project = routedProject(
      [withNotes('inst', { volume: 0 }), routedTrack('bus', { type: 'bus', solo: true })],
      {
        outputs: [
          { sourceTrackId: 'inst', destination: { type: 'master' } },
          { sourceTrackId: 'bus', destination: { type: 'master' } },
        ],
        sends: [{
          id: 'inst-wet',
          sourceTrackId: 'inst',
          targetBusId: 'bus',
          position: 'pre-fader',
          gain: 0.75,
          enabled: true,
        }],
      },
    );
    const result = diagnose(project, 'inst');
    expect(result.hasBlockingIssue).toBe(false);
    expect(find(result, 'soloIsolatingEmptyTrack')!.status).toBe('ok');
    expect(find(result, 'allAudibleTracksMuted')!.status).toBe('ok');
    expect(find(result, 'selectedTrackMuted')).toBeUndefined();

    // 同じ経路でも post-fader なら音量 0 で届かない。そのときは自分の音量を案内する。
    const postFader = routedProject(project.tracks.filter((track) => track.type !== 'master'), {
      ...project.audioRouting,
      sends: [{ ...project.audioRouting.sends[0]!, position: 'post-fader' }],
    });
    const blocked = diagnose(postFader, 'inst');
    expect(blocked.hasBlockingIssue).toBe(true);
    expect(find(blocked, 'soloIsolatingEmptyTrack')!.status).toBe('ok');
    expect(find(blocked, 'allAudibleTracksMuted')!.status).toBe('error');
  });

  it('still warns when another track is soloed and the selected one cannot reach Master', () => {
    const project = routedProject(
      [withNotes('a'), withNotes('b', { solo: true })],
      {
        outputs: [
          { sourceTrackId: 'a', destination: { type: 'master' } },
          { sourceTrackId: 'b', destination: { type: 'master' } },
        ],
        sends: [],
      },
    );
    const result = diagnose(project, 'a');
    expect(find(result, 'soloIsolatingEmptyTrack')).toMatchObject({
      status: 'warn',
      fixAction: { type: 'clearAllSolo', trackIds: ['b'] },
    });
    expect(find(diagnose(project, 'b'), 'soloIsolatingEmptyTrack')!.status).toBe('ok');
  });

  // 音量 0 の楽器(出力は Master)+ pre-fader センド → ミュート済みバス。どちらの経路も塞がっている。
  const parallelBlocked = (extra: Track[] = []) => routedProject(
    [withNotes('inst', { volume: 0 }), routedTrack('bus', { type: 'bus', mute: true }), ...extra],
    {
      outputs: [
        { sourceTrackId: 'inst', destination: { type: 'master' } },
        { sourceTrackId: 'bus', destination: { type: 'master' } },
        ...extra.map((track) => ({
          sourceTrackId: track.id,
          destination: { type: 'master' as const },
        })),
      ],
      sends: [{
        id: 'inst-wet',
        sourceTrackId: 'inst',
        targetBusId: 'bus',
        position: 'pre-fader',
        gain: 0.75,
        enabled: true,
      }],
    },
  );

  it('blocks a volume-0 instrument whose pre-fader send goes to a muted Bus, offering both fixes', () => {
    const result = diagnose(parallelBlocked(), 'inst');
    expect(result.hasBlockingIssue).toBe(true);
    expect(find(result, 'allAudibleTracksMuted')).toMatchObject({
      status: 'error',
      fixAction: {
        type: 'unmuteTracks',
        trackIds: expect.arrayContaining(['inst']),
        restoreGain: 1,
      },
    });
    expect(find(result, 'routeBusMutedOrZero')).toMatchObject({
      status: 'warn',
      fixAction: { type: 'unmuteTracks', trackIds: ['bus'], restoreGain: 1 },
    });
  });

  it('keeps the volume and Bus causes when another soloed track also hides the instrument', () => {
    const result = diagnose(parallelBlocked([withNotes('other', { solo: true })]), 'inst');
    expect(result.hasBlockingIssue).toBe(true);
    expect(find(result, 'soloIsolatingEmptyTrack')!.status).toBe('warn');
    // ソロを解除しても音量 0 とミュート済みバスで鳴らないので、両方の原因も残す。
    expect(find(result, 'selectedTrackMuted')).toMatchObject({
      status: 'warn',
      fixAction: { type: 'unmuteSelectedTrack', trackId: 'inst' },
    });
    expect(find(result, 'routeBusMutedOrZero')).toMatchObject({
      status: 'warn',
      fixAction: { type: 'unmuteTracks', trackIds: ['bus'] },
    });
  });

  it('reports the muted Bus of the only sounding track even when an empty track is selected', () => {
    const project = routedProject(
      [
        withNotes('inst'),
        routedTrack('bus', { type: 'bus', mute: true }),
        routedTrack('empty', { name: '空のトラック' }),
      ],
      {
        outputs: [
          { sourceTrackId: 'inst', destination: { type: 'bus', trackId: 'bus' } },
          { sourceTrackId: 'bus', destination: { type: 'master' } },
          { sourceTrackId: 'empty', destination: { type: 'master' } },
        ],
        sends: [],
      },
    );
    const result = diagnose(project, 'empty');
    expect(result.hasBlockingIssue).toBe(true);
    const bus = find(result, 'routeBusMutedOrZero');
    expect(bus).toMatchObject({
      status: 'warn',
      detailJa: '音はこのバスを通って全体（マスター）へ届くため、聞こえません。',
      fixAction: { type: 'unmuteTracks', trackIds: ['bus'], restoreGain: 1 },
    });
    expect(bus!.detailJa).not.toContain('空のトラック');
  });

  // 指摘 1: ソロ × バスの並列遮断。楽器の主出力は Master、pre-fader センドはソロ付きのバスへ。
  // ソロで主出力が消え、バス(音量 0 / ミュート)でセンド側も消える。どちらを直しても鳴る。
  it.each([
    ['a soloed Bus at volume 0', { volume: 0, solo: true }, []],
    ['a muted soloed Bus and another soloed track', { mute: true, solo: true }, [withNotes('other', { solo: true })]],
  ] satisfies Array<[string, Partial<Track>, Track[]]>)(
    'reports both solo and the Bus when either fix alone would make the instrument heard (%s)',
    (_label, busPatch, extra) => {
      const project = routedProject(
        [withNotes('inst'), routedTrack('bus', { type: 'bus', ...busPatch }), ...extra],
        {
          outputs: [
            { sourceTrackId: 'inst', destination: { type: 'master' } },
            { sourceTrackId: 'bus', destination: { type: 'master' } },
            ...extra.map((track) => ({
              sourceTrackId: track.id,
              destination: { type: 'master' as const },
            })),
          ],
          sends: [{
            id: 'inst-wet',
            sourceTrackId: 'inst',
            targetBusId: 'bus',
            position: 'pre-fader',
            gain: 0.75,
            enabled: true,
          }],
        },
      );
      const route = buildNoSoundInput(project, 'inst').tracks.find((t) => t.id === 'inst')!.route;
      expect(route).toMatchObject({
        reachesMaster: false,
        blockedBySelf: false,
        blockedBySolo: true,
        silentBusIds: ['bus'],
      });
      const result = diagnose(project, 'inst');
      expect(result.hasBlockingIssue).toBe(true);
      expect(find(result, 'soloIsolatingEmptyTrack')!.status).toBe('warn');
      expect(find(result, 'routeBusMutedOrZero')).toMatchObject({
        status: 'warn',
        fixAction: { type: 'unmuteTracks', trackIds: ['bus'] },
      });
    },
  );

  // 指摘 2: 選択中の空トラックはミュート済みバス B へ、唯一の音源はミュート済みバス A へ。
  it('reports the song-wide muted Bus together with the selected track\'s muted Bus', () => {
    const project = routedProject(
      [
        withNotes('inst'),
        routedTrack('busA', { type: 'bus', mute: true }),
        routedTrack('empty', { name: '空のトラック' }),
        routedTrack('busB', { type: 'bus', mute: true }),
      ],
      {
        outputs: [
          { sourceTrackId: 'inst', destination: { type: 'bus', trackId: 'busA' } },
          { sourceTrackId: 'busA', destination: { type: 'master' } },
          { sourceTrackId: 'empty', destination: { type: 'bus', trackId: 'busB' } },
          { sourceTrackId: 'busB', destination: { type: 'master' } },
        ],
        sends: [],
      },
    );
    const result = diagnose(project, 'empty');
    expect(result.hasBlockingIssue).toBe(true);
    const bus = find(result, 'routeBusMutedOrZero');
    expect(bus).toMatchObject({
      status: 'warn',
      detailJa: '音はこのバスを通って全体（マスター）へ届くため、聞こえません。',
      fixAction: { type: 'unmuteTracks', restoreGain: 1 },
    });
    const ids = bus!.fixAction?.type === 'unmuteTracks' ? bus!.fixAction.trackIds : [];
    expect([...ids].sort()).toEqual(['busA', 'busB']);
  });

  // 指摘 3: 楽器 0.05 × バス 0.1 = 0.005。どちらも単独では「音量 0」ではないが、合わせると届かない。
  it('offers both the quiet instrument and the quiet Bus when their combined gain is silent', () => {
    const result = diagnose(instToBus({ volume: 0.05 }, { volume: 0.1 }), 'inst');
    expect(result.hasBlockingIssue).toBe(true);
    expect(find(result, 'allAudibleTracksMuted')).toMatchObject({
      status: 'error',
      fixAction: { type: 'unmuteTracks', trackIds: expect.arrayContaining(['inst']) },
    });
    expect(find(result, 'routeBusMutedOrZero')).toMatchObject({
      status: 'warn',
      fixAction: { type: 'unmuteTracks', trackIds: ['bus'], restoreGain: 1 },
    });
  });

  // 指摘 4: 出力先が存在しないバス。エンジンは鳴らせないので、エラーとして知らせる。
  it('reports an error item when the routing cannot be compiled', () => {
    const project = routedProject([withNotes('inst')], {
      outputs: [{ sourceTrackId: 'inst', destination: { type: 'bus', trackId: 'ghost' } }],
      sends: [],
    });
    const built = buildNoSoundInput(project, 'inst');
    expect(typeof built.routingError).toBe('string');
    const result = diagnoseNoSound(built);
    expect(result.hasBlockingIssue).toBe(true);
    expect(find(result, 'invalidAudioRouting')).toMatchObject({ status: 'error' });
  });

  // 指摘 5: 音量 NaN の唯一の楽器は、修復対象に必ず入る。
  it('includes a NaN-volume instrument in the unmute fix', () => {
    const project = routedProject([withNotes('inst', { volume: Number.NaN })], {
      outputs: [{ sourceTrackId: 'inst', destination: { type: 'master' } }],
      sends: [],
    });
    const result = diagnose(project, 'inst');
    expect(result.hasBlockingIssue).toBe(true);
    expect(find(result, 'allAudibleTracksMuted')).toMatchObject({
      status: 'error',
      fixAction: { type: 'unmuteTracks', trackIds: ['inst'], restoreGain: 1 },
    });
  });

  // Astra 2 次 指摘 3: 楽器 0.05 × マスター 0.1 = 0.005。マスター単体は鳴る音量でも、掛けると届かない。
  it('blocks a quiet instrument under a quiet Master, and the fix makes it audible', () => {
    const quiet = (instVolume: number) => {
      const project = routedProject([withNotes('inst', { volume: instVolume })], {
        outputs: [{ sourceTrackId: 'inst', destination: { type: 'master' } }],
        sends: [],
      });
      return {
        ...project,
        tracks: project.tracks.map((t) => (t.type === 'master' ? { ...t, volume: 0.1 } : t)),
      };
    };
    const result = diagnose(quiet(0.05), 'inst');
    expect(result.hasBlockingIssue).toBe(true);
    // マスターは単体では鳴る音量なので、マスターの項目は OK のまま。
    expect(find(result, 'masterVolumeMutedOrZero')).toMatchObject({ status: 'ok' });
    expect(find(result, 'allAudibleTracksMuted')).toMatchObject({
      status: 'error',
      fixAction: { type: 'unmuteTracks', trackIds: ['inst'], restoreGain: 1 },
    });
    // 修復(楽器を標準音量に戻す)後は 1 × 0.1 = 0.1 で届く。
    expect(diagnose(quiet(1), 'inst').hasBlockingIssue).toBe(false);
  });

  it('keeps blaming only the Master when the Master itself is silent', () => {
    const project = routedProject([withNotes('inst', { volume: 0.05 })], {
      outputs: [{ sourceTrackId: 'inst', destination: { type: 'master' } }],
      sends: [],
    });
    const result = diagnose({
      ...project,
      tracks: project.tracks.map((t) => (t.type === 'master' ? { ...t, volume: 0 } : t)),
    }, 'inst');
    expect(find(result, 'masterVolumeMutedOrZero')).toMatchObject({ status: 'error' });
    expect(find(result, 'allAudibleTracksMuted')).toMatchObject({ status: 'ok' });
  });
});

describe('diagnoseNoSound without routing: Master gain is part of the heard volume', () => {
  it('treats 0.05 × Master 0.1 as silent and offers the track fix', () => {
    const value = input({ masterGain: 0.1, tracks: [track('a', { gain: 0.05 })] });
    expect(diagnoseNoSound(value).hasBlockingIssue).toBe(true);
    expect(item(value, 'allAudibleTracksMuted')).toMatchObject({
      status: 'error',
      fixAction: { type: 'unmuteTracks', trackIds: ['a'], restoreGain: 1 },
    });
    expect(diagnoseNoSound(input({ masterGain: 0.1, tracks: [track('a', { gain: 1 })] }))
      .hasBlockingIssue).toBe(false);
  });
});

describe('diagnoseNoSound: track-volume automation that is silent over the whole lane', () => {
  const point = (index: number, value: number) => ({
    id: `p${index}`, beat: index, value, interpolation: 'hold' as const,
  });
  const lane = (
    id: string,
    trackId: string,
    values: number[],
    patch: Partial<AutomationLane> = {},
  ): AutomationLane => ({
    id,
    bypassed: false,
    target: { type: 'track-volume', trackId },
    points: values.map((value, index) => point(index, value)),
    ...patch,
  });
  const base = (id: string, patch: Partial<Track> = {}): Track => ({
    id, name: id, type: 'instrument', role: 'general', clips: [], volume: 0.8, pan: 0,
    mute: false, solo: false, effects: [], ...patch,
  });
  const inst = (id: string): Track => base(id, {
    clips: [{
      id: `${id}-clip`, trackId: id, type: 'midi', startBeat: 0, lengthBeats: 4, loop: false,
      notes: [{ id: `${id}-n`, pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100 }],
    }],
  });
  const project = (
    lanes: AutomationLane[],
    readState: Project['automationReadState'] = { globalEnabled: true, disabledTrackIds: [] },
  ): Project => ({
    id: 'auto-silent',
    schemaVersion: CURRENT_SCHEMA_VERSION,
    vcaGroups: [], sidechains: [], trackFreezes: [], trackVersions: [], modulationRoutes: [], midiTakeFolders: [], expressionMaps: [], liveLoopGrid: { scenes: [], cells: [], defaultLaunchQuantize: 'bar' },
    swing: 0,
    hiHatChoke: false,
    title: 'Automation silent',
    bpm: 120,
    timeSignature: [4, 4],
    key: 'C',
    scale: 'major',
    lengthBars: 1,
    lengthBeats: 4,
    tempoMap: [{ id: 'tempo-0', beat: 0, bpm: 120 }],
    timeSignatureMap: [{ id: 'meter-0', beat: 0, numerator: 4, denominator: 4 }],
    audioAssets: [],
    audioTakeFolders: [],
    automationLanes: lanes,
    automationReadState: readState,
    audioRouting: {
      outputs: [{ sourceTrackId: 'inst', destination: { type: 'master' } }],
      sends: [],
    },
    tracks: [inst('inst'), base('master', { type: 'master', volume: 1 })],
    chordTrack: [],
    sections: [],
    createdAt: 'now',
    updatedAt: 'now',
  });
  const found = (value: Project) => diagnoseNoSound(buildNoSoundInput(value, 'inst')).items
    .find((candidate) => candidate.id === 'volumeAutomationSilent');

  it.each([
    ['an instrument', 'inst'],
    ['the master', 'master'],
  ])('flags an always-zero enabled lane on %s and offers to disable that lane', (_label, trackId) => {
    const result = found(project([lane('lane-1', trackId, [0, 0.005, 0])]));
    expect(result).toMatchObject({
      status: 'error',
      fixAction: { type: 'disableSilentVolumeAutomation', laneIds: ['lane-1'] },
    });
    expect(result!.titleJa).toContain('0');
  });

  it('treats a lane with only non-finite values as silent', () => {
    expect(found(project([lane('lane-1', 'inst', [Number.NaN, Number.NEGATIVE_INFINITY])])))
      .toMatchObject({ fixAction: { laneIds: ['lane-1'] } });
  });

  it('does not flag a lane that is only zero for part of the song (max >= 0.01)', () => {
    expect(found(project([lane('lane-1', 'inst', [0, 0.01, 0])]))).toBeUndefined();
    expect(found(project([lane('lane-1', 'master', [0, 0.8, 0])]))).toBeUndefined();
  });

  it('ignores a hold step at the end of playback but counts a ramp to that point', () => {
    const held = lane('lane-1', 'inst', [0, 0, 0, 0, 1]);
    expect(found(project([held]))).toMatchObject({
      status: 'error',
      fixAction: { laneIds: ['lane-1'] },
    });

    const ramp = {
      ...held,
      points: held.points.map((p) => p.beat === 3 ? { ...p, interpolation: 'linear' as const } : p),
    };
    expect(found(project([ramp]))).toBeUndefined();
  });

  it('does not flag a bypassed lane, a lane gated off by Read, or a project without automation', () => {
    expect(found(project([lane('lane-1', 'inst', [0, 0], { bypassed: true })]))).toBeUndefined();
    expect(found(project([lane('lane-1', 'inst', [0, 0])], { globalEnabled: false, disabledTrackIds: [] })))
      .toBeUndefined();
    expect(found(project([lane('lane-1', 'inst', [0, 0])], { globalEnabled: true, disabledTrackIds: ['inst'] })))
      .toBeUndefined();
    expect(found(project([]))).toBeUndefined();
  });

  it('ignores pan lanes, empty lanes, and a silent lane on a track that makes no sound', () => {
    const pan = lane('pan', 'inst', [0, 0], { target: { type: 'track-pan', trackId: 'inst' } });
    expect(found(project([pan]))).toBeUndefined();
    expect(found(project([lane('empty', 'inst', [])]))).toBeUndefined();
    const withEmptyTrack = project([lane('lane-1', 'idle', [0])]);
    expect(found({
      ...withEmptyTrack,
      tracks: [...withEmptyTrack.tracks, base('idle')],
    })).toBeUndefined();
  });

  it('does not flag a lane whose first point comes after beat 0 while the track volume sounds', () => {
    // 最初の 2 拍は基準音量(0.8)で鳴るので、全区間無音ではない。
    const late = lane('lane-1', 'inst', [], {
      points: [{ id: 'p2', beat: 2, value: 0, interpolation: 'hold' }],
    });
    expect(found(project([late]))).toBeUndefined();
    // 基準音量そのものが無音なら、最初のポイントより前も無音のまま。
    const quiet = project([late]);
    expect(found({
      ...quiet,
      tracks: quiet.tracks.map((t) => (t.id === 'inst' ? { ...t, volume: 0 } : t)),
    })).toMatchObject({ fixAction: { laneIds: ['lane-1'] } });
  });

  it('does not flag a silent lane when a pre-fader send still reaches the Master', () => {
    const value = project([lane('lane-1', 'inst', [0, 0])]);
    const withSend: Project = {
      ...value,
      tracks: [...value.tracks, base('bus', { type: 'bus', volume: 1 })],
      audioRouting: {
        outputs: [
          { sourceTrackId: 'inst', destination: { type: 'master' } },
          { sourceTrackId: 'bus', destination: { type: 'master' } },
        ],
        sends: [{
          id: 'inst-pre', sourceTrackId: 'inst', targetBusId: 'bus',
          position: 'pre-fader', gain: 1, enabled: true,
        }],
      },
    };
    expect(found(withSend)).toBeUndefined();
    // post-fader や無効なセンドは音量 0 の影響を受けるので、従来どおり無音と判定する。
    const sendWith = (patch: Partial<AudioRouting['sends'][number]>): Project => ({
      ...withSend,
      audioRouting: {
        ...withSend.audioRouting,
        sends: [{ ...withSend.audioRouting.sends[0]!, ...patch }],
      },
    });
    expect(found(sendWith({ position: 'post-fader' }))).toMatchObject({ status: 'error' });
    expect(found(sendWith({ enabled: false }))).toMatchObject({ status: 'error' });
  });

  it('hears a pre-fader send through a Bus raised from zero by volume automation', () => {
    const busLane = lane('bus-volume', 'bus', [], {
      points: [{ ...point(0, 1), id: 'bus-p0' }, { ...point(1, 1), id: 'bus-p1' }],
    });
    const value = project([lane('lane-1', 'inst', [0, 0]), busLane]);
    const throughBus: Project = {
      ...value,
      tracks: [
        ...value.tracks.map((track) => track.id === 'inst' ? { ...track, volume: 0 } : track),
        base('bus', { type: 'bus', volume: 0 }),
      ],
      audioRouting: {
        outputs: [
          ...value.audioRouting.outputs,
          { sourceTrackId: 'bus', destination: { type: 'master' } },
        ],
        sends: [{
          id: 'inst-pre', sourceTrackId: 'inst', targetBusId: 'bus',
          position: 'pre-fader', gain: 1, enabled: true,
        }],
      },
    };
    expect(found(throughBus)).toBeUndefined();
    expect(diagnoseNoSound(buildNoSoundInput(throughBus, 'inst')).hasBlockingIssue).toBe(false);

    expect(found({
      ...throughBus,
      automationReadState: { globalEnabled: true, disabledTrackIds: ['bus'] },
    })).toMatchObject({ fixAction: { laneIds: ['lane-1'] } });
  });

  it('lists every silent lane in one repair and makes the project blocking', () => {
    const value = project([lane('lane-a', 'inst', [0]), lane('lane-b', 'master', [0])]);
    expect(found(value)).toMatchObject({ fixAction: { laneIds: ['lane-a', 'lane-b'] } });
    expect(diagnoseNoSound(buildNoSoundInput(value, 'inst')).hasBlockingIssue).toBe(true);
  });
});

it('counts selected sounding MIDI, excluding CC-only, dropped and probability-zero hits', () => {
  const p = createEmptyProject();
  const trackId = p.tracks[1]!.id;
  const first = {id:'a',name:'A',notes:[{id:'n',pitch:60,startBeat:0.25,durationBeats:0.01,velocity:80}]};
  const segment = {id:'s',takeId:'b',offsetBeats:0,lengthBeats:0.3};
  p.midiTakeFolders.push({id:'f',trackId,startBeat:0,lengthBeats:0.3,takes:[first,
    {id:'b',name:'B',notes:[],controlEvents:[{id:'cc',control:'expression',beat:0,value:1}]}],compSegments:[segment]});
  const count = (id:string) => buildNoSoundInput(p,id).tracks.find(t=>t.id===id)!.noteCount;
  expect(count(trackId)).toBe(0);
  segment.takeId = 'a';
  expect(count(trackId)).toBe(1);
  p.swing = 60;
  expect(count(trackId)).toBe(0);
  const drum = p.tracks[3]!.id;
  const hit = {id:'hit',beat:0,velocity:80,lane:'kick' as const,probability:0};
  p.midiTakeFolders.push({id:'d',trackId:drum,startBeat:0,lengthBeats:1,
    takes:[{id:'x',name:'X',drumEvents:[hit]},{id:'y',name:'Y',drumEvents:[]}],
    compSegments:[{id:'ds',takeId:'x',offsetBeats:0,lengthBeats:1}]});
  expect(count(drum)).toBe(0);
  hit.probability = 0.01;
  expect(count(drum)).toBe(1);
});

it('diagnoses silence when a resolved comp replaces the only ordinary drum hit with probability zero', () => {
  const project = createEmptyProject();
  project.hiHatChoke = true;
  const drum = project.tracks.find((track) => track.type === 'drum')!;
  drum.clips[0]!.drumEvents = [{ id: 'ordinary-kick', stepIndex: 0, lane: 'kick', velocity: 80 }];
  const hit = { id: 'comp-kick', beat: 0, lane: 'kick' as const, velocity: 80, probability: 0 };
  project.midiTakeFolders.push({
    id: 'drum-folder', trackId: drum.id, startBeat: 0, lengthBeats: 4,
    takes: [
      { id: 'silent-take', name: 'Silent', drumEvents: [hit] },
      { id: 'empty-take', name: 'Empty', drumEvents: [] },
    ],
    compSegments: [{ id: 'selection', takeId: 'silent-take', offsetBeats: 0, lengthBeats: 4 }],
  });

  const input = buildNoSoundInput(project, drum.id);
  expect(input.tracks.find((track) => track.id === drum.id)?.noteCount).toBe(0);
  expect(diagnoseNoSound(input).items).toContainEqual(expect.objectContaining({
    id: 'noNotesOrClipsInProject', status: 'warn',
  }));
  project.hiHatChoke = false;
  expect(buildNoSoundInput(project, drum.id).tracks.find((track) => track.id === drum.id)?.noteCount).toBe(1);
});

it.each([false, true])('counts comp notes independently of another track’s dense clip (linked=%s)', linked => {
  const project = createEmptyProject();
  const target = project.tracks[1]!;
  const dense = project.tracks[2]!;
  const selected = { id: 'selected', pitch: 60, startBeat: 0, durationBeats: 1, velocity: 80 };
  if (linked) {
    const source = target.clips[0]!;
    source.startBeat = 4;
    source.lengthBeats = 4;
    source.notes = [{ ...selected, id: 'source-note' }];
    target.clips.push({ ...source, id: 'linked-clip', startBeat: 8, aliasOf: source.id, notes: undefined });
  } else {
    target.clips = [];
  }
  dense.clips[0]!.notes = Array.from({ length: MAX_RUNTIME_EVENTS_PER_DENSITY_WINDOW + 1 },
    (_, index) => ({ ...selected, id: `dense-${index}` }));
  project.midiTakeFolders.push({
    id: 'target-folder', trackId: target.id, startBeat: 0, lengthBeats: 4,
    takes: [{ id: 'take', name: 'Take', notes: [selected] }],
    compSegments: [{ id: 'segment', takeId: 'take', offsetBeats: 0, lengthBeats: 4 }],
  });

  const input = buildNoSoundInput(project, target.id);
  expect(input.tracks.find((track) => track.id === target.id)?.noteCount).toBe(linked ? 3 : 1);
});
