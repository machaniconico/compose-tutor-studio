// Stem ZIP export packs source WAVs and optional Bus/Master WAVs into a
// deterministic STORE-only archive.
//
// Decisions (see docs/02 and docs/05):
// - A stem exists for every Instrument/Drum/Audio Track that is audible in the
//   mix, using the mixer's own routing-aware mute/solo resolution
//   (`resolveAudioRoutingMix`): a soloed Bus keeps the sources feeding it, a
//   muted Bus silences sources that only feed it.
// - Every stem is rendered to the same length: the longest planned render
//   (tails included) over all stems. Each stem keeps its own tail naturally
//   instead of being padded with silence, so stems line up in another DAW.
//   P51 loudness normalize is deliberately NOT applied: stems keep their
//   relative levels.
// - Memory: one stem render at a time (one Float32 offline buffer alive at
//   once); only the encoded WAV bytes accumulate in the ZIP.
import { canTriggerSidechain, compileAudioRouting, type Project, type Track } from '@cts/project-model';
import {
  planBusTrackWavRender,
  planSelectedTrackWavRender,
  planWavRender,
  renderBusTrackToWav,
  renderProjectToWav,
  renderSelectedTrackToWav,
  RENDER_CHANNELS,
  type WavFormatOptions,
  type WavRenderRange,
} from '../../audio/wav';
import { audioRoutingEdgeKey, resolveAudioRoutingMix } from '../../audio/graph';
import { safeFileStem } from './download';
import { assertZipStoreFits, zipStore } from './zipStore';

/** Both runtimes refuse above this total (native IPC clones the body once). */
export const MAX_STEM_ZIP_BYTES = 1024 * 1024 * 1024;
const MAX_STEM_NAME_CODE_POINTS = 64;
/** Whole entry name (`NN_name.wav`) limit; Linux file names stop at 255 bytes. */
const MAX_ENTRY_NAME_BYTES = 200;
const utf8 = new TextEncoder();
const WAV_HEADER_BYTES = 44;

export class StemExportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StemExportError';
  }
}

const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$/i;

/** Safe file-name part for one Track name. Never empty, no separators, no `..`. */
export function sanitizeStemName(name: string): string {
  const cleaned = Array.from(name.normalize('NFC'), (character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return (
      codePoint <= 0x1f ||
      (codePoint >= 0x7f && codePoint <= 0x9f) ||
      (codePoint >= 0xd800 && codePoint <= 0xdfff) ||
      /[\\/:*?"<>|]/.test(character) ||
      (/^\p{Cf}$/u.test(character) && codePoint !== 0x200d)
    )
      ? '_'
      : character;
  }).join('');
  const trimEnds = (value: string) => value.replace(/^[.\s]+/u, '').replace(/[.\s]+$/u, '');
  let base = trimEnds(cleaned.replace(/\s+/gu, ' '));
  base = trimEnds(Array.from(base).slice(0, MAX_STEM_NAME_CODE_POINTS).join(''));
  if (base === '') base = 'track';
  // Windows treats `CON.anything` as the device, so test the part before the first dot.
  return WINDOWS_RESERVED.test(base.split('.')[0]!.trimEnd()) ? `_${base}` : base;
}

/** `01_Melody.wav`, numbered by Track order; repeated names get ` (2)`, ` (3)`. */
export function stemFileNames(trackNames: readonly string[]): string[] {
  const width = Math.max(2, String(trackNames.length).length);
  const used = new Set<string>();
  return trackNames.map((trackName, index) => {
    const prefix = `${String(index + 1).padStart(width, '0')}_`;
    // Cap before de-duplication, on a code point boundary (never inside a surrogate pair).
    const budget = MAX_ENTRY_NAME_BYTES - utf8.encode(`${prefix}.wav`).length;
    let base = '';
    for (const character of sanitizeStemName(trackName)) {
      if (utf8.encode(base + character).length > budget) break;
      base += character;
    }
    base = base.replace(/[.\s]+$/u, '') || 'track';
    let name = base;
    for (let n = 2; used.has(name.toLowerCase()); n += 1) name = `${base} (${n})`;
    used.add(name.toLowerCase());
    return `${prefix}${name}.wav`;
  });
}

export function stemZipFileName(projectName: string): string {
  return `${safeFileStem(projectName)} - stems.zip`;
}

export type StemExportOptions = Readonly<{
  includeBuses?: boolean;
  includeMaster?: boolean;
  range?: WavRenderRange;
}>;

/** Source Tracks and fed Buses on active paths to Master. */
function resolveStemTracks(project: Project) {
  const compiled = compileAudioRouting(project);
  if (!compiled.ok) return null;
  const mix = resolveAudioRoutingMix(project, compiled.plan);
  const outgoing = new Map<string, typeof compiled.plan.edges[number][]>();
  for (const edge of compiled.plan.edges) {
    if (!mix.activeEdgeIds.has(audioRoutingEdgeKey(edge))) continue;
    if (edge.destination.type === 'bus' && !mix.audibleChannelIds.has(edge.destination.trackId)) {
      continue;
    }
    const edges = outgoing.get(edge.sourceTrackId) ?? [];
    edges.push(edge);
    outgoing.set(edge.sourceTrackId, edges);
  }
  const reachesMaster = new Set<string>();
  for (const trackId of [...compiled.plan.topologicalTrackIds].reverse()) {
    if (outgoing.get(trackId)?.some(({ destination }) =>
      destination.type === 'master' || reachesMaster.has(destination.trackId),
    )) reachesMaster.add(trackId);
  }
  const sources = project.tracks.filter(
    (track) =>
      (track.type === 'instrument' || track.type === 'drum' || track.type === 'audio') &&
      mix.audibleChannelIds.has(track.id) &&
      reachesMaster.has(track.id),
  );
  const fedChannels = new Set(sources.map((track) => track.id));
  for (const trackId of compiled.plan.topologicalTrackIds) {
    if (!fedChannels.has(trackId)) continue;
    for (const { destination } of outgoing.get(trackId) ?? []) {
      if (destination.type === 'bus' && reachesMaster.has(destination.trackId)) {
        fedChannels.add(destination.trackId);
      }
    }
  }
  const tracks = project.tracks.filter((track) => fedChannels.has(track.id));
  return { sources, tracks, fedChannels };
}

const INVALID_ROUTING_MESSAGE = '音の送り先に問題があるため、ステムを書き出せません。';

export function stemTracks(project: Project, options: StemExportOptions = {}): Track[] {
  const scope = resolveStemTracks(project);
  if (!scope) throw new StemExportError(INVALID_ROUTING_MESSAGE);
  return options.includeBuses ? scope.tracks : scope.sources;
}

const reconstructionNotes = {
  'bus-overlap': 'Bus の WAV には、そこに送ったトラックの音も入っています。同じ音が二重に鳴らないよう、元のトラックか Bus のどちらか一方を使ってください。',
  sidechain: '別のトラックに合わせて音量を下げる設定（サイドチェイン）により、個別に書き出すと音量の下がり方が変わることがあります。',
  'bus-compressor': 'Bus のコンプレッサーは、1 トラックだけを鳴らすときと複数の音が重なるときで、音量の抑え方が変わることがあります。',
  'master-compressor': 'Master のコンプレッサーは、1 トラックだけを鳴らすときと複数の音が重なるときで、音量の抑え方が変わることがあります。',
  'master-limiter-headroom': '音が重なって大きくなると、Master のリミッターが音量を抑え、足し合わせた音と元のミックスに差が出ることがあります。',
  'invalid-master-volume': 'Master の音量設定を確認してください。',
  'invalid-routing': INVALID_ROUTING_MESSAGE,
  'no-source-stems': 'ミュートやソロの設定を確認してください。',
};

export type StemReconstructionReason = keyof typeof reconstructionNotes;

export function analyzeStemReconstruction(
  project: Project,
  options: StemExportOptions = {},
): { linearSumExpected: boolean; reasons: StemReconstructionReason[]; summary: string; notes: string[] } {
  const scope = resolveStemTracks(project);
  if (!scope) {
    return { linearSumExpected: false, reasons: ['invalid-routing'], summary: INVALID_ROUTING_MESSAGE, notes: [] };
  }
  if (scope.sources.length === 0) {
    return {
      linearSumExpected: false,
      reasons: ['no-source-stems'],
      summary: '足し合わせに使えるトラックがありません。',
      notes: [reconstructionNotes['no-source-stems']],
    };
  }

  const reasons: StemReconstructionReason[] = [];
  const buses = scope.tracks.filter((track) => track.type === 'bus');
  const master = project.tracks.find((track) => track.type === 'master');
  const hasCompressor = (track: Track) => track.effects.some((effect) => effect.enabled && effect.type === 'compressor');
  if (options.includeBuses && buses.length > 0) reasons.push('bus-overlap');

  const triggerIds = new Set(project.tracks.filter(canTriggerSidechain).map((track) => track.id));
  // Trigger events can duck an audible target even when the trigger track is muted.
  if (project.sidechains.some((route) => route.enabled && route.amount > 0
    && scope.fedChannels.has(route.targetTrackId) && triggerIds.has(route.sourceTrackId))) {
    reasons.push('sidechain');
  }
  if (buses.some(hasCompressor)) reasons.push('bus-compressor');
  if (master && hasCompressor(master)) reasons.push('master-compressor');
  if (master && (!Number.isFinite(master.volume) || master.volume < 0 || master.volume > 2)) {
    reasons.push('invalid-master-volume');
  }

  const linearSumExpected = reasons.length === 0;
  const notes = reasons.map((reason) => reconstructionNotes[reason]);
  if (options.includeMaster) notes.push('Master の WAV は完成したミックスです。聴き比べに使えます。');
  if (scope.sources.length > 1) notes.push(reconstructionNotes['master-limiter-headroom']);
  return {
    linearSumExpected,
    reasons,
    summary: linearSumExpected
      ? '各トラックの WAV を同じ位置に重ね、音量を変えずに再生すると、元のミックスを再現できます。'
      : 'WAV をそのまま足すと、元のミックスと違って聞こえることがあります。',
    notes,
  };
}

/** Exact STORE archive size: local entries, central directory and end record. */
export function stemZipArchiveBytes(names: readonly string[], wavBytes: number): number {
  let size = 22;
  for (const name of names) {
    const nameBytes = utf8.encode(name).length;
    size += 30 + nameBytes + wavBytes + 46 + nameBytes;
  }
  return size;
}

export function assertStemZipFits(names: readonly string[], wavBytes: number): void {
  if (stemZipArchiveBytes(names, wavBytes) > MAX_STEM_ZIP_BYTES) {
    throw new StemExportError(
      'ステムZIPの合計サイズが上限（1GB）を超えます。トラック数を減らすか、曲を短くしてください。',
    );
  }
}

export function wavFileByteLength(frames: number, bitDepth: 16 | 24): number {
  return WAV_HEADER_BYTES + frames * RENDER_CHANNELS * (bitDepth / 8);
}

export type StemZipPlan = Readonly<{
  files: ReadonlyArray<Readonly<{ name: string; byteLength: number; trackId: string | null }>>;
  frames: number;
}>;

/** Size every stem and refuse oversized exports before any audio is rendered. */
export function planStemZip(
  project: Project,
  format: WavFormatOptions,
  options: StemExportOptions = {},
): StemZipPlan {
  return prepareStemZip(project, format, options).plan;
}

function prepareStemZip(project: Project, format: WavFormatOptions, options: StemExportOptions = {}) {
  const tracks = stemTracks(project, options);
  if (tracks.length === 0 && !options.includeMaster) {
    throw new StemExportError('書き出せるトラックがありません。ミュートやソロの設定を確認してください。');
  }
  const renderOptions = { ...format, ...(options.range ? { range: options.range } : {}), respectMixRouting: true };
  const plans = tracks.map((track) => track.type === 'bus'
    ? planBusTrackWavRender(project, track.id, renderOptions)
    : planSelectedTrackWavRender(project, track.id, renderOptions));
  if (options.includeMaster) {
    plans.push(planWavRender(project, undefined, undefined, undefined, renderOptions));
  }
  // Pad before trimming, but reserve only the encoded frames in the ZIP.
  const minFrames = Math.max(...plans.map((plan) => plan.frames));
  const frames = Math.max(...plans.map((plan) => plan.outputFrames));
  const names = stemFileNames(tracks.map((track) => track.name));
  const bitDepth = format.bitDepth ?? 16;
  const byteLength = wavFileByteLength(frames, bitDepth);
  const files: Array<StemZipPlan['files'][number]> = tracks.map((track, index) => ({
    name: names[index]!,
    byteLength,
    trackId: track.id,
  }));
  if (options.includeMaster) files.unshift({ name: '00_Master.wav', byteLength, trackId: null });
  assertStemZipFits(files.map((file) => file.name), byteLength);
  assertZipStoreFits(files);
  return { plan: { files, frames }, renderOptions: { ...renderOptions, minFrames, normalize: false } };
}

/** Render and pack stems sequentially; each lease is released before the next render. */
export async function buildStemZip(
  project: Project,
  format: WavFormatOptions,
  progressOrOptions?: ((current: number, total: number) => void) | StemExportOptions,
  options = typeof progressOrOptions === 'function' ? {} : progressOrOptions,
): Promise<Blob> {
  const { plan: { files }, renderOptions } = prepareStemZip(project, format, options);
  const busIds = new Set(project.tracks.filter((track) => track.type === 'bus').map((track) => track.id));
  return zipStore(files, async (_file, index) => {
    if (typeof progressOrOptions === 'function') progressOrOptions(index + 1, files.length);
    // Let the dialog paint before the next offline graph is built.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const { trackId } = files[index]!;
    const lease = trackId === null
      ? await renderProjectToWav(project, renderOptions)
      : busIds.has(trackId)
        ? await renderBusTrackToWav(project, trackId, renderOptions)
        : await renderSelectedTrackToWav(project, trackId, renderOptions);
    try {
      return await lease.blob.arrayBuffer();
    } finally {
      lease.release();
    }
  });
}
