import type { AudioAsset, ReadyAudioAsset } from '@cts/project-model';
import { getAudioAssetBytesResolver } from '../audio/audioAssetResolver';
import { parseCanonicalPcm16 } from '../audio/canonicalPcm16';
import {
  VOCAL_CUT_PRESETS,
  VocalCutError,
  renderVocalCutToWav,
  type StereoAnalysis,
  type VocalCutPresetId,
} from '../audio/vocalCut';
import {
  importStudioAudioTrack,
  studioAudioActionErrorMessage,
  type ImportStudioAudioTrackInput,
  type ImportStudioAudioTrackResult,
} from './audioTrackActions';
import type { AudioAssetRuntimeIssue } from './store';

export type VocalCutTrackActionResult =
  | Readonly<{
      ok: true;
      trackId: string;
      trackName: string;
      analysis?: StereoAnalysis;
    }>
  | Readonly<{
      ok: false;
      message: string;
    }>;

export type VocalCutTrackDisabledInput = Readonly<{
  projectOperationBusy: boolean;
  recordingActive: boolean;
  asset: AudioAsset | null;
  issue: AudioAssetRuntimeIssue | null;
}>;

/** Return a plain-Japanese reason if this audio clip cannot run vocal reduction. */
export function vocalCutTrackDisabledReason(
  input: VocalCutTrackDisabledInput,
): string | null {
  if (input.projectOperationBusy) {
    return 'プロジェクト処理中のため、ボーカル軽減を実行できません。';
  }
  if (input.recordingActive) {
    return '録音中のため、ボーカル軽減を実行できません。';
  }
  if (input.issue === 'changed') {
    return '音声素材が変更または破損しているため、ボーカル軽減できません。';
  }
  if (input.issue === 'unavailable') {
    return '端末内の音声素材へアクセスできないため、ボーカル軽減できません。';
  }
  if (input.issue === 'missing' || !input.asset || input.asset.availability !== 'ready') {
    return '音声素材が見つからないため、ボーカル軽減できません。';
  }
  if (input.asset.channelCount !== 2) {
    return 'モノラル音源のためボーカル軽減できません。ステレオ音源のトラックで使えます。';
  }
  return null;
}

/** Build a readable derived Audio Track name without exceeding safe length. */
export function vocalCutDerivedTrackName(
  sourceName: string,
  presetId: VocalCutPresetId,
): string {
  const base = sourceName.trim() || 'オーディオ';
  const presetLabel = VOCAL_CUT_PRESETS[presetId].label;
  const suffix = `（ボーカル軽減・${presetLabel}）`;
  const maxBase = Math.max(8, 48 - suffix.length);
  const clipped = base.length > maxBase ? `${base.slice(0, maxBase - 1)}…` : base;
  return `${clipped}${suffix}`;
}

function vocalCutErrorMessage(error: unknown): string {
  if (error instanceof VocalCutError) {
    switch (error.code) {
      case 'stereo-required':
        return 'モノラル音源のためボーカル軽減できません。ステレオ音源が必要です。';
      case 'near-mono':
        return '左右の広がりがほとんどない音源のため、伴奏ごと消えてしまう恐れがあり実行できませんでした。';
      case 'duration-limit-exceeded':
        return '5分を超える長い音源はボーカル軽減できません。短い範囲でお試しください。';
      case 'resource-limit-exceeded':
        return '音源が大きすぎるため、メモリ上限によりボーカル軽減できませんでした。';
      case 'cancelled':
        return 'ボーカル軽減を中止しました。';
      default:
        return '音声素材の解析に失敗したため、ボーカル軽減できませんでした。';
    }
  }
  return 'ボーカル軽減トラックの作成に失敗しました。音声素材の状態を確認してください。';
}

/** Add an already-rendered vocal-cut WAV blob directly into the project as a new Audio Track. */
export async function addVocalCutBlobAsAudioTrack(
  input: Readonly<{
    blob: Blob;
    fileName: string;
    trackName: string;
    startBeat?: number;
    signal?: AbortSignal;
  }>,
  importTrack: (
    args: ImportStudioAudioTrackInput,
  ) => Promise<ImportStudioAudioTrackResult> = importStudioAudioTrack,
): Promise<VocalCutTrackActionResult> {
  const result = await importTrack({
    blob: input.blob,
    byteLength: input.blob.size,
    fileName: input.fileName,
    trackName: input.trackName,
    ...(input.startBeat !== undefined ? { startBeat: input.startBeat } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
  });
  if (!result.ok) {
    return {
      ok: false,
      message: studioAudioActionErrorMessage(result.code),
    };
  }
  return {
    ok: true,
    trackId: result.trackId,
    trackName: input.trackName,
  };
}

export type CreateVocalCutTrackFromClipInput = Readonly<{
  asset: ReadyAudioAsset;
  trackName: string;
  startBeat: number;
  presetId: VocalCutPresetId;
  signal?: AbortSignal;
}>;

export type CreateVocalCutTrackFromClipDeps = Readonly<{
  resolveBytes?: (asset: ReadyAudioAsset, signal?: AbortSignal) => Promise<Uint8Array>;
  importTrack?: (args: ImportStudioAudioTrackInput) => Promise<ImportStudioAudioTrackResult>;
}>;

/**
 * Non-destructively render a vocal-reduced stereo WAV from an existing Audio Track's
 * canonical PCM16 asset and add it as a new Audio Track aligned to the same bar position.
 */
export async function createVocalCutAudioTrackFromClip(
  input: CreateVocalCutTrackFromClipInput,
  deps: CreateVocalCutTrackFromClipDeps = {},
): Promise<VocalCutTrackActionResult> {
  if (input.asset.channelCount !== 2) {
    return {
      ok: false,
      message: 'モノラル音源のためボーカル軽減できません。ステレオ音源のトラックで使えます。',
    };
  }

  const resolveBytes =
    deps.resolveBytes ??
    ((asset: ReadyAudioAsset, signal?: AbortSignal) => {
      const resolver = getAudioAssetBytesResolver();
      if (!resolver) {
        return Promise.reject(new Error('Audio asset resolver unavailable'));
      }
      return resolver.resolve(asset, signal);
    });

  try {
    const bytes = await resolveBytes(input.asset, input.signal);
    const decoded = parseCanonicalPcm16(bytes, {
      sampleRate: input.asset.sampleRate,
      channelCount: input.asset.channelCount,
      frameCount: input.asset.frameCount,
    });
    const rendered = await renderVocalCutToWav(
      {
        numberOfChannels: decoded.channelCount,
        length: decoded.frameCount,
        sampleRate: decoded.sampleRate,
        getChannelData: (index: number) => {
          const channel = decoded.channels[index];
          if (!channel) throw new VocalCutError('invalid-audio');
          return channel;
        },
      },
      VOCAL_CUT_PRESETS[input.presetId],
      {
        sourceBytes: bytes.byteLength,
        ...(input.signal ? { signal: input.signal } : {}),
      },
    );

    const derivedTrackName = vocalCutDerivedTrackName(input.trackName, input.presetId);
    const baseStem = input.asset.originalName.replace(/\.[^.]+$/, '') || 'audio';
    const added = await addVocalCutBlobAsAudioTrack(
      {
        blob: rendered.blob,
        fileName: `${baseStem}_vocal_cut.wav`,
        trackName: derivedTrackName,
        startBeat: input.startBeat,
        ...(input.signal ? { signal: input.signal } : {}),
      },
      deps.importTrack,
    );
    if (!added.ok) return added;
    return {
      ...added,
      analysis: rendered.analysis,
    };
  } catch (error) {
    return {
      ok: false,
      message: vocalCutErrorMessage(error),
    };
  }
}
