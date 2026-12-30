// 「音が出ない」ときのセルフ診断。React に依存しない純粋関数。
// 判定はオーディオエンジンの実挙動(audio/graph.ts・audio/mixState.ts)に合わせる:
//  - ミュートはソロより強い。ミュート中のトラックのソロは、ソロとして数えない。
//  - マスターの mute / solo は音に影響しない(音量だけが効く)。
//  - コードトラックの和音は、専用の楽器トラックから鳴る。
//  - 経路(出力・センド・バス)とソロの伝わり方は、エンジンと同じ compileAudioRouting と
//    resolveAudioRoutingMix の結果から「Master に届く音量」を計算して判定する。

import {
  compileAudioRouting,
  findChordTrack,
  realizeChordTrack,
  type AutomationLane,
  type CompiledAudioRoutingPlan,
  type Project,
} from '@cts/project-model';
import { isAutomationReadEnabled } from '../../audio/automation';
import { countCompTrackSound } from '../../audio/compTrackSound';
import { audioRoutingEdgeKey, resolveAudioRoutingMix } from '../../audio/graph';
import { clampVolume, resolveMasterMix } from '../../audio/mixState';

/** この値より小さい音量は無音とみなす。 */
const SILENT_GAIN = 0.01;

/** 無音とみなす音量か。NaN / Infinity などの壊れた値は、エンジン(clampVolume)と同じく無音扱い。 */
function isSilentGain(value: number): boolean {
  return !Number.isFinite(value) || value < SILENT_GAIN;
}

export type NoSoundIssueId =
  | 'invalidAudioRouting'
  | 'masterVolumeMutedOrZero'
  | 'soloIsolatingEmptyTrack'
  | 'allAudibleTracksMuted'
  | 'selectedTrackMuted'
  | 'routeBusMutedOrZero'
  | 'volumeAutomationSilent'
  | 'noNotesOrClipsInProject'
  | 'osOrDeviceOutputCheck';

export type NoSoundFixAction =
  | Readonly<{ type: 'resetMasterVolume'; trackId: string; targetGain: number }>
  | Readonly<{ type: 'unmuteTracks'; trackIds: readonly string[]; restoreGain: number }>
  | Readonly<{ type: 'clearAllSolo'; trackIds: readonly string[] }>
  | Readonly<{ type: 'disableSilentVolumeAutomation'; laneIds: readonly string[] }>
  | Readonly<{ type: 'unmuteSelectedTrack'; trackId: string; restoreGain: number }>
  | Readonly<{ type: 'insertStarterChordProgression' }>;

export type NoSoundCheckItem = Readonly<{
  id: NoSoundIssueId;
  status: 'error' | 'warn' | 'ok' | 'info';
  titleJa: string;
  detailJa: string;
  fixLabelJa?: string;
  fixAction?: NoSoundFixAction;
}>;

export type NoSoundTrackInput = Readonly<{
  id: string;
  name: string;
  muted: boolean;
  solo: boolean;
  gain: number;
  /** 鳴る中身の数(ノート・ドラムの打点・オーディオクリップ・コードの和音)。 */
  noteCount: number;
  /** バスは自分のノートを持たず、送られてきた音を鳴らす。 */
  isBus?: boolean;
  /** 主出力の行き先がバスのときの、そのバスの id。 */
  outputBusId?: string;
  /** 有効で、量が 0 より大きいセンドの行き先バス。 */
  sendBusIds?: readonly string[];
  /**
   * エンジンと同じ計算で求めた、Master までの届き方。省略時は上の項目だけで推定する。
   * reachesMaster が false のときだけ、各原因の欄が意味を持つ。
   */
  route?: NoSoundRouteInput;
}>;

export type NoSoundRouteInput = Readonly<{
  /** 今の設定で、このトラックの音が Master に聞こえる大きさで届くか。 */
  reachesMaster: boolean;
  /** 自分のミュート / 音量 0 を直さないと届かない。 */
  blockedBySelf: boolean;
  /** ソロを解除しないと届かない。 */
  blockedBySolo: boolean;
  /** 直さないと届かない、経路上のミュート / 音量 0 のバス。 */
  silentBusIds: readonly string[];
}>;

export type NoSoundDiagnosisInput = Readonly<{
  masterTrackId: string | null;
  masterGain: number;
  selectedTrackId: string | null;
  /** コードの和音を鳴らせるトラックがあるか。 */
  hasChordTrack: boolean;
  /** マスター以外のトラック。 */
  tracks: readonly NoSoundTrackInput[];
  /**
   * 再生に使われる音量オートメーション(track-volume)のうち、再生区間全体が無音のレーン。
   * 音量オートメーションは 0..2 の倍率(1 = 標準)で、トラックの音量そのものを置き換える。
   */
  silentVolumeAutomationLanes?: readonly Readonly<{ laneId: string; trackId: string }>[];
  /** 経路(出力・センド)が壊れていてエンジンが組み立てられないときの理由。 */
  routingError?: string;
}>;

export type NoSoundDiagnosisResult = Readonly<{
  hasBlockingIssue: boolean;
  items: readonly NoSoundCheckItem[];
}>;

/**
 * trackId の入口から Master までの合計ゲイン(マスター音量は含めない)。
 * エンジンの信号の流れ: 入口 → 鳴る/鳴らない(audibleChannelIds) → pre-fader の取り出し口
 * → フェーダー(volume) → post-fader の取り出し口(出力・post-fader センド)。
 * 各経路のゲインは resolveAudioRoutingMix の edgeGains をそのまま使う。
 */
function gainToMaster(
  project: Project,
  plan: CompiledAudioRoutingPlan,
  trackId: string,
): number {
  const mix = resolveAudioRoutingMix(project, plan);
  const tracks = new Map(project.tracks.map((track) => [track.id, track]));
  const memo = new Map<string, number>();
  const reach = (id: string): number => {
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    const track = tracks.get(id);
    let total = 0;
    if (track && track.type !== 'master' && mix.audibleChannelIds.has(id)) {
      for (const edge of plan.edges) {
        if (edge.sourceTrackId !== id) continue;
        const edgeGain = mix.edgeGains.get(audioRoutingEdgeKey(edge)) ?? 0;
        if (edgeGain <= 0) continue;
        const tap = edge.kind === 'send' && edge.position === 'pre-fader'
          ? 1
          : clampVolume(track.volume);
        const downstream = edge.destination.type === 'master'
          ? 1
          : reach(edge.destination.trackId);
        total += tap * edgeGain * downstream;
      }
    }
    memo.set(id, total);
    return total;
  };
  return reach(trackId);
}

type RouteFix = Readonly<{ self: boolean; solo: boolean; buses: boolean }>;
const ROUTE_AXES = ['self', 'solo', 'buses'] as const;

/** 届かない原因を、エンジンでの「直したらどうなるか」の比較で特定する。 */
function resolveRoute(
  project: Project,
  plan: CompiledAudioRoutingPlan,
  trackId: string,
  masterGain: number,
): NoSoundRouteInput {
  // マスターの音量も掛けた、実際に聞こえる大きさで判定する(楽器 0.05 × マスター 0.1 など)。
  // マスター自体が無音のときはマスターの項目で知らせるので、ここでは掛けない。
  const masterFactor = isSilentGain(masterGain) ? 1 : masterGain;
  const heard = (target: Project) => gainToMaster(target, plan, trackId) * masterFactor;
  if (!isSilentGain(heard(project))) {
    return { reachesMaster: true, blockedBySelf: false, blockedBySolo: false, silentBusIds: [] };
  }
  const tracks = new Map(project.tracks.map((track) => [track.id, track]));
  const sends = new Map(project.audioRouting.sends.map((send) => [send.id, send]));
  // つながっている(出力、または有効で量のあるセンド)先のバスを、Master までたどる。
  const pathBusIds = new Set<string>();
  const pending = [trackId];
  for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
    for (const edge of plan.edges) {
      if (edge.sourceTrackId !== id || edge.destination.type !== 'bus') continue;
      if (edge.kind === 'send') {
        const send = sends.get(edge.sendId);
        if (send?.enabled !== true || !(clampVolume(send.gain) > 0)) continue;
      }
      const busId = edge.destination.trackId;
      if (pathBusIds.has(busId)) continue;
      pathBusIds.add(busId);
      pending.push(busId);
    }
  }
  const isSilentTrack = (id: string) => {
    const track = tracks.get(id);
    return track !== undefined && (track.mute || isSilentGain(clampVolume(track.volume)));
  };
  // 標準音量(1)より下げてあるバス。1 つずつは聞こえる音量でも、重なると無音になりうる。
  const isLoweredTrack = (id: string) => {
    const track = tracks.get(id);
    return track !== undefined && (track.mute || clampVolume(track.volume) < 1);
  };

  const fixed = (fix: RouteFix, busIds: readonly string[]): Project => ({
    ...project,
    tracks: project.tracks.map((track) => {
      const restore = (fix.self && track.id === trackId)
        || (fix.buses && busIds.includes(track.id));
      return {
        ...track,
        solo: fix.solo ? false : track.solo,
        mute: restore ? false : track.mute,
        volume: restore && !(clampVolume(track.volume) >= 1) ? 1 : track.volume,
      };
    }),
  });
  const reachesWithBuses = (fix: RouteFix, busIds: readonly string[]) =>
    !isSilentGain(heard(fixed(fix, busIds)));
  const all: RouteFix = { self: true, solo: true, buses: true };
  // まずミュート / 音量 0 のバスだけで考える。そうしたバスがない、またはそれだけでは
  // 足りないときは、下げてあるバスまで候補を広げる(楽器 0.05 × バス 0.1 のような重なり)。
  const strictBusIds = [...pathBusIds].filter(isSilentTrack);
  const silentBusIds = strictBusIds.length > 0 && reachesWithBuses(all, strictBusIds)
    ? strictBusIds
    : [...pathBusIds].filter(isLoweredTrack);
  const reachesWith = (fix: RouteFix) => reachesWithBuses(fix, silentBusIds);

  const self = tracks.get(trackId);
  if (!reachesWith(all)) {
    // 直しても届かない(想定外)。見えている状態をそのまま原因として伝える。
    return {
      reachesMaster: false,
      blockedBySelf: isSilentTrack(trackId),
      blockedBySolo: self !== undefined && !self.mute
        && !resolveAudioRoutingMix(project, plan).audibleChannelIds.has(trackId),
      silentBusIds,
    };
  }
  // 全部直せば届く。1 つだけ直さずにおいて届かなくなるものが、必ず直すべき原因。
  const necessary: RouteFix = {
    self: !reachesWith({ ...all, self: false }),
    solo: !reachesWith({ ...all, solo: false }),
    buses: !reachesWith({ ...all, buses: false }),
  };
  let causes = necessary;
  if (!reachesWith(necessary)) {
    // 並列の経路が別々の原因で塞がれていると、必ず直すべき原因だけでは届かない。
    // そのときは 8 通りの直し方を全部試し、「それを直すと届くようになる」組がある原因を
    // すべて候補として返す(3 つの原因を同じ扱いにする)。
    const combos: RouteFix[] = [];
    for (let mask = 0; mask < 8; mask += 1) {
      combos.push({ self: (mask & 1) !== 0, solo: (mask & 2) !== 0, buses: (mask & 4) !== 0 });
    }
    const pivotal = (axis: (typeof ROUTE_AXES)[number]) => combos.some((combo) =>
      !combo[axis] && !reachesWith(combo) && reachesWith({ ...combo, [axis]: true }));
    causes = { self: pivotal('self'), solo: pivotal('solo'), buses: pivotal('buses') };
  }
  return {
    reachesMaster: false,
    blockedBySelf: causes.self,
    blockedBySolo: causes.solo,
    silentBusIds: causes.buses ? silentBusIds : [],
  };
}

/** 再生区間 [0, lengthBeats) での音量の上限。 */
function peakPlaybackGain(lane: AutomationLane, baseVolume: number, lengthBeats: number): number {
  // 最初の点より前は、エンジンと同じく基準音量で鳴る。
  const firstPoint = lane.points.find((point) => Number.isFinite(point.beat));
  let peak = !firstPoint || firstPoint.beat > 0 ? clampVolume(baseVolume) : 0;
  let previous: AutomationLane['points'][number] | undefined;
  for (const point of lane.points) {
    if (!Number.isFinite(point.beat)) continue;
    if (point.beat >= lengthBeats) {
      // 曲末の点へのランプは曲中にも現れる。hold の切り替えは再生終了後に起こる。
      if (previous && previous.interpolation !== 'hold'
        && Number.isFinite(previous.value) && Number.isFinite(point.value)) {
        const progress = (lengthBeats - previous.beat) / (point.beat - previous.beat);
        const endGain = previous.value * (1 - progress) + point.value * progress;
        peak = Math.max(peak, endGain);
      }
      break;
    }
    if (Number.isFinite(point.value)) peak = Math.max(peak, point.value);
    previous = point;
  }
  return clampVolume(peak);
}

/** 保存されている曲を診断の入力にする。 */
export function buildNoSoundInput(
  project: Project,
  selectedTrackId: string | null,
): NoSoundDiagnosisInput {
  const master = resolveMasterMix(project.tracks);
  const compCounts = countCompTrackSound(project);
  const chords = realizeChordTrack(project, (_, track) => compCounts.has(track.id));
  const compiled = compileAudioRouting(project);
  const trackById = new Map(project.tracks.map((track) => [track.id, track]));
  const masterFactor = isSilentGain(master.gain) ? 1 : master.gain;
  // Read が有効な音量レーンだけ、再生時の音量を求める。
  const volumeLanes = project.automationLanes.filter((lane) => lane.target.type === 'track-volume'
    && lane.points.length > 0
    && isAutomationReadEnabled(project.automationReadState, lane));
  const peakByTrackId = new Map(volumeLanes.map((lane) => {
    const { trackId } = lane.target;
    return [trackId, peakPlaybackGain(lane, trackById.get(trackId)?.volume ?? 0, project.lengthBeats)];
  }));
  // 通常の経路診断は基準音量も考慮する。オートメーションで音が届く経路も拾う。
  const routeProject: Project = {
    ...project,
    tracks: project.tracks.map((track) => {
      const peak = peakByTrackId.get(track.id);
      return peak !== undefined && peak > clampVolume(track.volume) ? { ...track, volume: peak } : track;
    }),
  };
  // 音量オートメーションはフェーダー(volume)を置き換える。音量 0 にしても有効な
  // プリフェーダーセンド経由で Master に届くなら、このレーンのせいで無音にはならない。
  const reachesWithoutFader = (trackId: string) => {
    const track = trackById.get(trackId);
    if (!compiled.ok || track === undefined || track.type === 'master') return false;
    const faderDown: Project = {
      ...project,
      tracks: project.tracks.map((candidate) => ({
        ...candidate,
        volume: candidate.id === trackId ? 0 : peakByTrackId.get(candidate.id) ?? candidate.volume,
      })),
    };
    return !isSilentGain(gainToMaster(faderDown, compiled.plan, trackId) * masterFactor);
  };
  const silentVolumeAutomationLanes = volumeLanes
    .filter((lane) => isSilentGain(peakByTrackId.get(lane.target.trackId) ?? 0)
      && !reachesWithoutFader(lane.target.trackId))
    .map((lane) => ({ laneId: lane.id, trackId: lane.target.trackId }));
  return {
    masterTrackId: master.trackId,
    silentVolumeAutomationLanes,
    masterGain: master.gain,
    selectedTrackId,
    hasChordTrack: findChordTrack(project) !== null,
    ...(compiled.ok ? {} : {
      routingError: compiled.errors.map((error) => error.message).join('\n') || 'invalid routing',
    }),
    tracks: project.tracks
      .filter((track) => track.type !== 'master')
      .map((track) => {
        const scheduledCount = compCounts.get(track.id);
        let noteCount = scheduledCount ?? (chords?.track.id === track.id ? chords.notes.length : 0);
        for (const clip of track.clips) {
          if (clip.type === 'audio') noteCount += 1;
          else if (scheduledCount === undefined) noteCount += (clip.notes?.length ?? 0) + (clip.drumEvents?.length ?? 0);
        }
        noteCount += project.audioTakeFolders.filter((folder) => folder.trackId === track.id).length;
        const output = project.audioRouting.outputs
          .find((route) => route.sourceTrackId === track.id)?.destination;
        return {
          id: track.id,
          name: track.name,
          muted: track.mute,
          solo: track.solo,
          gain: track.volume,
          noteCount,
          isBus: track.type === 'bus',
          outputBusId: output?.type === 'bus' ? output.trackId : undefined,
          sendBusIds: project.audioRouting.sends
            .filter((send) => send.sourceTrackId === track.id && send.enabled && send.gain > 0)
            .map((send) => send.targetBusId),
          // 経路が壊れている曲はエンジンも鳴らせないので、従来の推定にまかせる。
          ...(compiled.ok
            ? { route: resolveRoute(routeProject, compiled.plan, track.id, master.gain) }
            : {}),
        };
      }),
  };
}

export function diagnoseNoSound(input: NoSoundDiagnosisInput): NoSoundDiagnosisResult {
  const { tracks, selectedTrackId } = input;
  const items: NoSoundCheckItem[] = [];
  // 経路の情報(route)が全トラックにあれば、エンジンと同じ判定を使う。
  const routed = tracks.length > 0 && tracks.every((track) => track.route !== undefined);
  // マスターが鳴る音量のときは、トラックの音量にマスターの音量を掛けて判定する。
  // マスター自体が無音のときはマスターの項目だけで知らせる(全トラックを無音扱いにしない)。
  const masterFactor = isSilentGain(input.masterGain) ? 1 : input.masterGain;
  const isSilentTrackGain = (gain: number) => isSilentGain(gain * masterFactor);
  const isSilent = (track: NoSoundTrackInput) => (routed && track.route
    ? !track.route.reachesMaster && track.route.blockedBySelf
    : track.muted || isSilentTrackGain(track.gain));
  const sources = tracks.filter((track) => track.noteCount > 0);
  const selected = tracks.find((track) => track.id === selectedTrackId);

  // 0. 経路が壊れていると、エンジンは曲を鳴らせない。
  if (input.routingError !== undefined) {
    items.push({
      id: 'invalidAudioRouting',
      status: 'error',
      titleJa: '音の通り道（出力・センド）の設定がこわれています',
      detailJa: 'つながっている先のバスが見つからないなどの理由で、曲を鳴らせません。ミキサーで各トラックの出力先とセンドを確認してください。',
    });
  }

  // 1. マスター音量
  if (isSilentGain(input.masterGain) && input.masterTrackId !== null) {
    items.push({
      id: 'masterVolumeMutedOrZero',
      status: 'error',
      titleJa: '全体の音量（マスター）が 0 になっています',
      detailJa: 'ミキサーの「マスター」が下がっているため、何も聞こえません。',
      fixLabelJa: 'マスター音量を標準に戻す',
      fixAction: { type: 'resetMasterVolume', trackId: input.masterTrackId, targetGain: 1 },
    });
  } else {
    items.push({
      id: 'masterVolumeMutedOrZero',
      status: 'ok',
      titleJa: '全体の音量（マスター）',
      detailJa: '音が出る大きさです。',
    });
  }

  // 2. ソロ: ミュートしていないソロだけが効く。
  // バスは、鳴る送り元がつながっているときだけ鳴る(バス経由のバスもたどる)。
  const canSound = (track: NoSoundTrackInput, visited = new Set<string>()): boolean => {
    if (isSilent(track) || visited.has(track.id)) return false;
    visited.add(track.id);
    if (!track.isBus) return track.noteCount > 0;
    return tracks.some((source) =>
      (source.outputBusId === track.id || source.sendBusIds?.includes(track.id) === true)
      && canSound(source, visited));
  };
  const soloed = tracks.filter((track) => track.solo && !track.muted);
  // 経路あり: どの音も Master に届かず、その原因にソロがあるときだけ「ソロのせいで無音」。
  const soloHasSound = routed
    ? sources.some((track) => track.route?.reachesMaster === true)
      || !sources.some((track) => track.route?.blockedBySolo === true)
    : soloed.some((track) => canSound(track));
  const selectedOutsideSolo = selected !== undefined && !selected.isBus && soloed.length > 0
    && (routed ? selected.route?.blockedBySolo === true : !selected.solo);
  if (soloed.length > 0 && (!soloHasSound || selectedOutsideSolo)) {
    items.push({
      id: 'soloIsolatingEmptyTrack',
      status: 'warn',
      titleJa: '別のトラックがソロ（S）になっています',
      detailJa: `ソロ中: ${soloed.map((track) => track.name).join('、')}。ほかのトラックは鳴りません。`,
      fixLabelJa: 'すべてのソロを解除',
      fixAction: {
        type: 'clearAllSolo',
        trackIds: tracks.filter((track) => track.solo).map((track) => track.id),
      },
    });
  } else {
    items.push({
      id: 'soloIsolatingEmptyTrack',
      status: 'ok',
      titleJa: 'ソロ（S）',
      detailJa: 'ソロのせいで消えている音はありません。',
    });
  }

  // 3. ミュート(音量 0 も同じ扱い)
  if (sources.length > 0 && sources.every(isSilent)) {
    items.push({
      id: 'allAudibleTracksMuted',
      status: 'error',
      titleJa: '音のあるトラックが、すべてミュートか音量 0 です',
      detailJa: 'ミュート（M）と音量を確認してください。',
      fixLabelJa: 'すべてのミュートを解除',
      fixAction: {
        type: 'unmuteTracks',
        trackIds: tracks
          .filter((track) => track.muted || (track.noteCount > 0
            && (isSilentTrackGain(track.gain) || track.route?.blockedBySelf === true)))
          .map((track) => track.id),
        restoreGain: 1,
      },
    });
  } else {
    items.push({
      id: 'allAudibleTracksMuted',
      status: 'ok',
      titleJa: 'トラックのミュート',
      detailJa: '鳴らせるトラックがあります。',
    });
    if (selected && isSilent(selected)) {
      items.push({
        id: 'selectedTrackMuted',
        status: 'warn',
        titleJa: `選択中の「${selected.name}」はミュートか音量 0 です`,
        detailJa: 'このトラックの音は聞こえません。',
        fixLabelJa: '選択トラックのミュートを解除',
        fixAction: { type: 'unmuteSelectedTrack', trackId: selected.id, restoreGain: 1 },
      });
    }
  }

  // 3b. 通り道のバス(経路ありのときだけ判定できる)
  if (routed) {
    // 選択中のトラックの通り道のバスに加えて、音のあるトラックがどれも届かないなら、
    // それらの通り道のバスもまとめて知らせる。曲全体のバスを含むときは、選択中の
    // トラックの名前は出さない(選択中が空トラックのことがあるため)。
    const selectedBusIds = selected?.route?.silentBusIds ?? [];
    const songWideBusIds = sources.length > 0
      && sources.every((track) => track.route?.reachesMaster === false)
      ? sources.flatMap((track) => track.route?.silentBusIds ?? [])
      : [];
    const silentBusIds = [...new Set([...selectedBusIds, ...songWideBusIds])];
    const fromSelected = selected !== undefined && selectedBusIds.length > 0
      && silentBusIds.every((id) => selectedBusIds.includes(id));
    if (silentBusIds.length > 0) {
      const busNames = silentBusIds
        .map((id) => `「${tracks.find((track) => track.id === id)?.name ?? id}」`)
        .join('、');
      items.push({
        id: 'routeBusMutedOrZero',
        status: 'warn',
        titleJa: `音の通り道のバス${busNames}がミュートか音量 0 です`,
        detailJa: fromSelected
          ? `「${selected.name}」の音はこのバスを通って全体（マスター）へ届くため、聞こえません。`
          : '音はこのバスを通って全体（マスター）へ届くため、聞こえません。',
        fixLabelJa: 'バスのミュートを解除',
        fixAction: { type: 'unmuteTracks', trackIds: silentBusIds, restoreGain: 1 },
      });
    }
  }

  // 3c. 音量オートメーションが全区間 0(トラックの音量を直しても、再生中は 0 のまま)
  const sourceIds = new Set(sources.map((track) => track.id));
  // 音のあるトラックからバスをたどって、鳴らす経路に入っているバスも対象にする。
  for (const id of sourceIds) {
    const from = tracks.find((track) => track.id === id);
    for (const busId of [from?.outputBusId, ...(from?.sendBusIds ?? [])]) {
      if (busId !== undefined && !sourceIds.has(busId)) {
        sourceIds.add(busId);
      }
    }
  }
  const silentLanes = (input.silentVolumeAutomationLanes ?? []).filter((lane) =>
    lane.trackId === input.masterTrackId || sourceIds.has(lane.trackId));
  if (silentLanes.length > 0) {
    const silentTrackIds = new Set(silentLanes.map((lane) => lane.trackId));
    const names = [...silentTrackIds]
      .map((id) => `「${tracks.find((track) => track.id === id)?.name ?? '全体（マスター）'}」`)
      .join('、');
    // マスター、または音のあるトラックがすべて対象なら、曲全体が無音になる。
    const songWide = silentTrackIds.has(input.masterTrackId ?? '')
      || (sources.length > 0 && sources.every((track) => silentTrackIds.has(track.id)));
    items.push({
      id: 'volumeAutomationSilent',
      status: songWide ? 'error' : 'warn',
      titleJa: '音量オートメーションがずっと 0 になっていて音が出ません',
      detailJa: `${names}の音量オートメーションが、曲のどこでも 0 です。再生中はミキサーの音量ではなく、この線の高さで鳴ります。`,
      fixLabelJa: '音量オートメーションをオフにする',
      fixAction: { type: 'disableSilentVolumeAutomation', laneIds: silentLanes.map((lane) => lane.laneId) },
    });
  }

  // 4. 鳴らす中身があるか
  if (sources.length === 0) {
    items.push({
      id: 'noNotesOrClipsInProject',
      status: 'warn',
      titleJa: 'まだ音（ノートやクリップ）が置かれていません',
      ...(input.hasChordTrack
        ? {
            detailJa: 'ピアノロールやドラム、コードトラックに音を置くと鳴らせます。',
            fixLabelJa: '定番コード進行を置く',
            fixAction: { type: 'insertStarterChordProgression' },
          }
        : {
            detailJa: 'コードを鳴らすトラックがありません。トラックを追加して、音を置くと鳴らせます。',
          }),
    });
  } else {
    items.push({
      id: 'noNotesOrClipsInProject',
      status: 'ok',
      titleJa: '曲の中の音',
      detailJa: 'ノートやクリップが置かれています。',
    });
  }

  // 5. アプリからは調べられない項目
  items.push({
    id: 'osOrDeviceOutputCheck',
    status: 'info',
    titleJa: 'PC本体の音量・出力先（イヤホン/オーディオ機器）を確認',
    detailJa: 'ブラウザのタブの消音や、OS のサウンド出力先もご確認ください。',
  });

  return {
    hasBlockingIssue: items.some((item) => item.status === 'error' || item.status === 'warn'),
    items,
  };
}
