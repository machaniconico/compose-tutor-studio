// Export menu in the top bar: MIDI / WAV / project-file export, and project-file
// import. Surfaces progress + errors as toasts and emits export app events.

import { useEffect, useId, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from 'react';
import { exportProjectToMusicXml } from './exportMusicXml';
import { MidiExportError, parseVocalLyrics, projectToMidi, projectToVocalMidi } from '@cts/midi-io';
import {
  DEFAULT_MAX_PROJECT_JSON_BYTES,
  ScheduleEventLimitError,
  type ExportRange,
  type Project,
  resolveExportRange,
  serializeProject,
} from '@cts/project-model';
import { useStore } from '../../state/store';
import { uid } from '../../state/ids';
import { publishAppEvent } from '../../state/appEvents';
import { pushToast } from '../../state/tutorialBridgeStore';
import {
  renderProjectToWav,
  renderProjectToM4a,
  renderSelectedTrackToWav,
  WavRenderLimitError,
  DEFAULT_WAV_FORMAT,
  type WavFormatOptions,
  type WavRenderLevels,
} from '../../audio/wav';
import { isM4aExportSupported } from '../../audio/m4aEncoder';
import { AudioAssetPlaybackError } from '../../audio/audioAssetResolver';
import { AudioClipPlanLimitError } from '../../audio/audioClipPlanner';
import { AudioWarpDspError } from '../../audio/audioWarpDsp';
import { AudioWarpPlanError } from '../../audio/audioWarpPlan';
import {
  downloadBlob,
  downloadBlobAndWaitForHandoff,
  safeFileStem,
} from './download';
import { ZipStoreLimitError } from './zipStore';
import { saveWavRenderLease } from './wavExport';
import {
  analyzeStemReconstruction,
  buildStemZip,
  StemExportError,
  stemZipFileName,
  type StemExportOptions,
} from './exportStems';
import {
  selectedTrackWavAvailability,
  selectedTrackWavFileName,
} from './trackWavExport';
import { cloneProjectForImport } from './projectImport';
import {
  exportPortableProjectBundle,
  importPortableProjectBundle,
} from './portableProjectBundle';
import {
  MAX_PORTABLE_PROJECT_BUNDLE_BYTES,
  PORTABLE_PROJECT_BUNDLE_EXTENSION,
  PORTABLE_PROJECT_BUNDLE_MIME_TYPE,
  PortableProjectBundleError,
} from '@cts/project-bundle';
import {
  reservePortableProjectBundleResources,
} from './portableProjectBundleReservation';
import {
  portableProjectBundleFailureMessage,
} from './portableProjectBundleErrors';
import { studioRuntime } from '../../platform/runtime';
import {
  NativeFileGatewayError,
  nativeFileGateway,
} from '../../platform/nativeFileGateway';
import type { ExportOperation } from './ExportMenu';
import { Wave5ImportDialog } from './Wave5ImportDialog';
import { planProjectJsonImport, type ProjectJsonImportInput, type Wave5ConversionOffer } from './wave5Import';
import {
  countExportChecklistWarnings,
  evaluateExportChecklist,
} from './exportChecklist';
import {
  clearExportHistory,
  formatExportKindJa,
  formatExportRelativeTimeJa,
  formatWavExportSettingsJa,
  getExportKindIcon,
  loadExportHistory,
  recordExportHistory,
  type ExportHistoryEntry,
} from './exportHistory';

export type ExportMenuContentProps = {
  onDone: () => void;
  activeOperation: ExportOperation | null;
  beginOperation: (operation: ExportOperation) => boolean;
  finishOperation: (operation: ExportOperation) => void;
  renderMenu?: (content: ReactNode) => ReactNode;
  conversionOffer?: Wave5ConversionOffer | null;
  setConversionOffer?: (offer: Wave5ConversionOffer | null) => void;
};

export function midiExportFailureMessage(error: unknown): string {
  if (error instanceof MidiExportError) {
    if (error.code === 'overlapping-note') {
      return '同じ音程のノートが重なっているためMIDIを書き出せません。重なりを短くするか、1つのノートにまとめてください。';
    }
    if (error.code === 'event-limit-exceeded') {
      return 'MIDIに書き出すノートが多すぎます。ノート、ループ、または連動コピーを減らしてください。';
    }
  }
  return 'MIDIの書き出しに失敗しました。';
}

export function wavExportFailureMessage(error: unknown): string {
  if (error instanceof ScheduleEventLimitError || error instanceof AudioClipPlanLimitError) {
    return '再生イベントが多すぎてWAVを書き出せません。ノート、ドラム、オーディオクリップ、または連動コピーを減らしてください。';
  }
  if (error instanceof WavRenderLimitError) {
    return 'WAV書き出しは5分以内の曲に対応しています。曲を短くしてください。';
  }
  if (error instanceof AudioAssetPlaybackError) {
    if (error.code === 'asset-missing') {
      return '保存済みの音声素材が見つからないためWAVを書き出せません。素材を保存した端末のアプリデータを確認してください。';
    }
    if (error.code === 'asset-changed') {
      return '保存済みの音声素材が変更または破損しているためWAVを書き出せません。';
    }
    if (error.code === 'resolver-unavailable' || error.code === 'asset-unavailable') {
      return '音声素材の保存領域へアクセスできないためWAVを書き出せません。端末の空き容量やアクセス権を確認してください。';
    }
    if (error.code === 'decode-failed') {
      return '保存済みの音声素材を読み取れないためWAVを書き出せません。';
    }
    if (error.code === 'resource-limit') {
      return '音声素材がWAV書き出し時のメモリ上限を超えています。使用する素材の数または長さを減らしてください。';
    }
  }
  if (error instanceof AudioWarpPlanError || error instanceof AudioWarpDspError) {
    if (error.code === 'resource-limit') {
      return 'Elastic Audioの処理がWAV書き出し時のメモリ上限を超えています。編集するクリップの数または長さを減らしてください。';
    }
    if (error.code === 'cancelled') {
      return 'Elastic Audioの処理を中止したため、WAVは書き出されませんでした。';
    }
    return 'Elastic Audioの編集を音にできないためWAVを書き出せません。タイミング点やピッチ補正範囲を確認してください。元の音声素材は変更されていません。';
  }
  return 'WAVの書き出しに失敗しました。';
}

/** Beginner-facing summary of a render's loudness (and of the gain, when normalized). */
export function wavLevelsMessage(levels: WavRenderLevels): string {
  if (!Number.isFinite(levels.loudness)) {
    return levels.normalized
      ? '短すぎる・静かすぎるため測れず、音量はそろえていません。'
      : '短すぎる・静かすぎるため、音の大きさ(ラウドネス)を測れませんでした。';
  }
  const rounded = Math.round(levels.loudness);
  if (!levels.normalized) {
    return `音の大きさ: 約 ${rounded} LUFS。配信サービスはだいたい −14 LUFS に合わせます。`;
  }
  // The "after" value is measured on the normalized samples, never original + gain.
  const after = Math.round(levels.outputLoudness);
  const gain = levels.appliedGainDb.toFixed(1);
  const base = `音の大きさ: 約 ${rounded} LUFS から約 ${after} LUFS にそろえました(音量 ${levels.appliedGainDb >= 0 ? '+' : ''}${gain} dB)。`;
  return levels.limitedByPeak
    ? `${base} 音割れを防ぐため上げすぎず、目標の −14 LUFS より小さい音になっています。`
    : base;
}

/** Last render's loudness line. Its setter is handed to the parent through a ref (no parent state). */
function WavLevelsStatus({
  publishRef,
}: {
  publishRef: MutableRefObject<((message: string | null) => void) | null>;
}) {
  const [message, setMessage] = useState<string | null>(null);
  useEffect(() => {
    publishRef.current = setMessage;
    return () => {
      publishRef.current = null;
    };
  }, [publishRef]);
  return message ? <p className="export-menu__hint" role="status">{message}</p> : null;
}

const WAV_PRESETS = [
  { label: 'SNS・共有用', sampleRate: 44100, bitDepth: 16, normalize: true },
  { label: '制作・仕上げ用', sampleRate: 48000, bitDepth: 24, normalize: false },
] as const;

/** Sample rate and loudness settings also apply to the M4A mix. */
function WavFormatControls({
  format,
  setFormat,
  normalize,
  setNormalize,
  disabled,
}: {
  format: Required<WavFormatOptions>;
  setFormat: (format: Required<WavFormatOptions>) => void;
  normalize: boolean;
  setNormalize: (normalize: boolean) => void;
  disabled: boolean;
}) {
  const update = (patch: Partial<Required<WavFormatOptions>>) => setFormat({ ...format, ...patch });
  return (
    <>
      <div className="export-menu__row" role="group" aria-label="WAVプリセット">
        {WAV_PRESETS.map((preset) => (
          <button
            key={preset.label}
            type="button"
            aria-pressed={format.sampleRate === preset.sampleRate
              && format.bitDepth === preset.bitDepth && normalize === preset.normalize}
            disabled={disabled}
            onClick={() => {
              update({ sampleRate: preset.sampleRate, bitDepth: preset.bitDepth });
              setNormalize(preset.normalize);
            }}
          >
            {preset.label}
          </button>
        ))}
      </div>
      <div className="export-menu__row export-menu__wav-format">
        <label>
          サンプルレート
          <select
            value={format.sampleRate}
            disabled={disabled}
            onChange={(e) => update({ sampleRate: Number(e.target.value) === 48000 ? 48000 : 44100 })}
          >
            <option value={44100}>44.1 kHz</option>
            <option value={48000}>48 kHz</option>
          </select>
        </label>
        <label>
          ビット数
          <select
            value={format.bitDepth}
            disabled={disabled}
            onChange={(e) => update({ bitDepth: Number(e.target.value) === 24 ? 24 : 16 })}
          >
            <option value={16}>16 bit</option>
            <option value={24}>24 bit</option>
          </select>
        </label>
        <label title="16bitに丸める時の量子化ノイズをならします。24bitでは使いません。">
          <input
            type="checkbox"
            checked={format.dither && format.bitDepth === 16}
            disabled={disabled || format.bitDepth !== 16}
            onChange={(e) => update({ dither: e.target.checked })}
          />
          ディザ
        </label>
        <label title="曲全体に同じ音量調整をかけて、約 −14 LUFS にそろえます。音割れを防ぐため上げすぎることはなく、その場合は目標より小さい音になります。">
          <input
            type="checkbox"
            checked={normalize}
            disabled={disabled}
            onChange={(e) => setNormalize(e.target.checked)}
          />
          音量をそろえる(−14 LUFS)
        </label>
      </div>
    </>
  );
}

type ExportRangeScope = 'song' | 'loop';

/** 「全体」か「ループ範囲だけ」か。ループが無い時は選べず、理由を表示する。 */
function ExportRangeControl({
  scopeRef,
  publishScopeRef,
  unavailableReason,
  disabled,
}: {
  scopeRef: MutableRefObject<ExportRangeScope>;
  publishScopeRef: MutableRefObject<((scope: ExportRangeScope) => void) | null>;
  unavailableReason: string | null;
  disabled: boolean;
}) {
  const [scope, setScope] = useState(scopeRef.current);
  const onChange = (next: ExportRangeScope) => {
    scopeRef.current = next;
    setScope(next);
    publishScopeRef.current?.(next);
  };
  return (
    <div className="export-menu__row export-menu__range">
      <label>
        書き出す範囲
        <select
          value={unavailableReason ? 'song' : scope}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value === 'loop' ? 'loop' : 'song')}
        >
          <option value="song">曲全体</option>
          <option value="loop" disabled={unavailableReason !== null}>ループ範囲だけ</option>
        </select>
      </label>
      {unavailableReason ? (
        <span className="export-menu__hint" role="note">{unavailableReason}</span>
      ) : null}
    </div>
  );
}

type StemExtras = Required<Pick<StemExportOptions, 'includeBuses' | 'includeMaster'>>;

function StemZipControls({
  project,
  optionsRef,
  disabled,
}: {
  project: Project;
  optionsRef: MutableRefObject<StemExtras>;
  disabled: boolean;
}) {
  const [options, setOptions] = useState(optionsRef.current);
  const { summary, notes } = useMemo(() => analyzeStemReconstruction(project, options), [project, options]);
  const update = (key: keyof StemExtras, checked: boolean) => {
    const next = { ...options, [key]: checked };
    optionsRef.current = next;
    setOptions(next);
  };
  return (
    <>
      <div className="export-menu__row export-menu__wav-format" role="group" aria-label="ステムZIPの追加ファイル">
        <label>
          <input
            type="checkbox"
            checked={options.includeBuses}
            disabled={disabled}
            onChange={(e) => update('includeBuses', e.target.checked)}
          />
          Bus トラックを含める
        </label>
        <label>
          <input
            type="checkbox"
            checked={options.includeMaster}
            disabled={disabled}
            onChange={(e) => update('includeMaster', e.target.checked)}
          />
          Master ミックスを含める
        </label>
      </div>
      <div className="export-menu__group" role="status">
        <p className="export-menu__hint">{summary}</p>
        {notes.map((note) => <p className="export-menu__hint" key={note}>{note}</p>)}
      </div>
    </>
  );
}

/** Export/import controls loaded only after their dialog opens. */
export function ExportMenuContent({
  onDone,
  activeOperation,
  beginOperation,
  finishOperation,
  renderMenu = (content) => content,
  conversionOffer,
  setConversionOffer,
}: ExportMenuContentProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const portableFileInputRef = useRef<HTMLInputElement | null>(null);

  const [wavFormat, setWavFormat] = useState<Required<WavFormatOptions>>({ ...DEFAULT_WAV_FORMAT });
  const [normalize, setNormalize] = useState(false);
  const [m4aSupport, setM4aSupport] = useState<{ sampleRate: number; supported: boolean }>();
  const m4aHintId = useId();
  const stemOptionsRef = useRef({ includeBuses: false, includeMaster: false });
  const publishLevelsRef = useRef<((message: string | null) => void) | null>(null);

  const project = useStore((s) => s.project);
  const loopEnabled = useStore((s) => s.transport.loopEnabled);
  const loopStartBeat = useStore((s) => s.transport.loopStartBeat);
  const loopEndBeat = useStore((s) => s.transport.loopEndBeat);
  const rangeScopeRef = useRef<ExportRangeScope>('song');
  const publishRangeScopeRef = useRef<((scope: ExportRangeScope) => void) | null>(null);
  const loopRange = resolveExportRange(
    { enabled: loopEnabled, startBeat: loopStartBeat, endBeat: loopEndBeat },
    project.lengthBeats,
  );
  // The option only applies while a usable loop exists; otherwise export the whole song.
  const currentRange = () =>
    rangeScopeRef.current === 'loop' && loopRange.ok ? loopRange.range : undefined;
  const selectedTrackId = useStore((s) => s.editor.selectedTrackId);
  const replaceProject = useStore((s) => s.replaceProject);

  const stem = safeFileStem(project.title);
  const isNative = studioRuntime.kind === 'native';
  const { sampleRate } = wavFormat;
  useEffect(() => {
    if (isNative) return;
    let current = true;
    void isM4aExportSupported(sampleRate).then((supported) => {
      if (current) setM4aSupport({ sampleRate, supported });
    });
    return () => { current = false; };
  }, [isNative, sampleRate]);
  const m4aSupported = m4aSupport?.sampleRate === sampleRate ? m4aSupport.supported : undefined;
  const m4aHint = isNative
    ? 'デスクトップ版では M4A を書き出せません。WAV をお使いください。'
    : m4aSupported === undefined
      ? 'M4A を書き出せるか確認しています。'
      : m4aSupported ? null : 'このブラウザでは現在の設定で M4A を書き出せません。WAV をお使いください。';

  const operationBusy = activeOperation !== null;
  const renderingMix = activeOperation === 'wav-export';
  const renderingM4a = activeOperation === 'm4a-export';
  const renderingTrack = activeOperation === 'track-wav-export';
  const renderingStems = activeOperation === 'stem-zip-export';
  const selectedWav = selectedTrackWavAvailability(project, selectedTrackId);
  const publishHistoryRef = useRef<((entries: ExportHistoryEntry[]) => void) | null>(null);
  const pushExportHistory = (entries: ExportHistoryEntry[]) => {
    publishHistoryRef.current?.(entries);
  };

  const lyricsId = 'export-vocal-lyrics-input';
  const lyricsRef = useRef<HTMLInputElement>(null);
  const instruments = project.tracks.filter((t) => t.type === 'instrument');
  const vocalTrack = instruments.find((t) => t.id === selectedTrackId) ?? instruments[0];
  const vocalOptions = () => ({ lyrics: parseVocalLyrics(lyricsRef.current?.value ?? '') });

  const exportVocalXml = () => {
    const operation = 'musicxml-export';
    if (isNative || !vocalTrack || !beginOperation(operation)) return;
    try {
      const xml = exportProjectToMusicXml(project, vocalTrack.id, vocalOptions());
      const fileName = `${stem}-vocal.musicxml`;
      downloadBlob(new Blob([xml], { type: 'application/vnd.recordare.musicxml+xml' }), fileName);
      pushExportHistory(recordExportHistory({ kind: 'musicxml', fileName, projectId: project.id }));
      pushToast('MusicXML（楽譜ファイル）を書き出しました。', 'success');
    } catch {
      pushToast('MusicXMLを書き出せませんでした。もう一度お試しください。', 'error');
    } finally {
      finishOperation(operation);
    }
  };

  const exportMidi = async (vocal = false) => {
    if (vocal && !vocalTrack) return;
    const operation = 'midi-export' satisfies ExportOperation;
    if (!beginOperation(operation)) return;
    try {
      const exportRange = currentRange();
      const bytes = vocal && vocalTrack
        ? projectToVocalMidi(project, vocalTrack.id, vocalOptions())
        : projectToMidi(project, exportRange ? { range: exportRange } : undefined);
      const fileName = vocal ? `${stem}-vocal.mid` : `${stem}.mid`;
      if (isNative) {
        const result = await nativeFileGateway.exportMidi(bytes, fileName);
        if (result.status === 'cancelled') return;
      } else {
        // Copy into a fresh ArrayBuffer so the Blob owns a plain ArrayBuffer.
        const buffer = bytes.slice().buffer;
        downloadBlob(new Blob([buffer], { type: 'audio/midi' }), fileName);
      }
      publishAppEvent({ type: 'export.midi', payload: { format: 'midi' } });
      pushExportHistory(recordExportHistory({ kind: 'midi', fileName, projectId: project.id }));
      pushToast('MIDIファイルを書き出しました。', 'success');
    } catch (error) {
      pushToast(midiExportFailureMessage(error), 'error');
    } finally {
      finishOperation(operation);
    }
  };

  const exportWav = async () => {
    const operation = 'wav-export' satisfies ExportOperation;
    if (!beginOperation(operation)) return;
    try {
      const format = { ...wavFormat };
      const exportRange = currentRange();
      const rendered = await renderProjectToWav(project, {
        ...format,
        ...(exportRange ? { range: exportRange } : {}),
        measureLoudness: true,
        normalize,
      });
      const fileName = `${stem}.wav`;
      const levelsText = rendered.levels ? wavLevelsMessage(rendered.levels) : null;
      const result = await saveWavRenderLease(rendered, fileName, {
        runtime: isNative ? 'native' : 'web',
        exportNative: (bytes, suggestedFileName) =>
          nativeFileGateway.exportWav(bytes, suggestedFileName),
        downloadWeb: downloadBlobAndWaitForHandoff,
      });
      if (result.status === 'cancelled') return;
      publishAppEvent({
        type: 'export.wav',
        payload: { format: 'wav', sampleRate: format.sampleRate, bitDepth: format.bitDepth },
      });
      publishLevelsRef.current?.(levelsText);
      pushExportHistory(
        recordExportHistory({
          kind: 'wav',
          fileName,
          projectId: project.id,
          sampleRate: format.sampleRate,
          bitDepth: format.bitDepth,
          dither: format.dither,
          range: exportRange ? 'loop' : 'full',
          normalize,
          stems: false,
        }),
      );
      pushToast(levelsText ? `WAVファイルを書き出しました。${levelsText}` : 'WAVファイルを書き出しました。', 'success');
    } catch (error) {
      pushToast(wavExportFailureMessage(error), 'error');
    } finally {
      finishOperation(operation);
    }
  };

  const exportM4a = async () => {
    const operation = 'm4a-export' satisfies ExportOperation;
    if (m4aHint || !beginOperation(operation)) return;
    try {
      const exportRange = currentRange();
      const rendered = await renderProjectToM4a(project, {
        sampleRate,
        ...(exportRange ? { range: exportRange } : {}),
        measureLoudness: true,
        normalize,
      });
      const fileName = `${stem}.m4a`;
      try {
        await downloadBlobAndWaitForHandoff(rendered.blob, fileName);
      } finally {
        rendered.release();
      }
      const levelsText = rendered.levels ? wavLevelsMessage(rendered.levels) : null;
      publishLevelsRef.current?.(levelsText);
      pushExportHistory(recordExportHistory({
        kind: 'm4a', fileName, projectId: project.id, sampleRate, normalize,
        range: exportRange ? 'loop' : 'full',
      }));
      pushToast(`M4Aファイルを書き出しました。${levelsText ?? ''}`, 'success');
    } catch {
      pushToast('M4Aを書き出せませんでした。もう一度試すか、WAV をお使いください。', 'error');
    } finally {
      finishOperation(operation);
    }
  };

  const exportSelectedTrackWav = async () => {
    if (!selectedWav.enabled || !selectedWav.track) return;
    const operation = 'track-wav-export' satisfies ExportOperation;
    if (!beginOperation(operation)) return;
    try {
      const format = { ...wavFormat };
      const exportRange = currentRange();
      const rendered = await renderSelectedTrackToWav(project, selectedWav.track.id, {
        ...format,
        ...(exportRange ? { range: exportRange } : {}),
        measureLoudness: true,
        normalize,
      });
      const fileName = selectedTrackWavFileName(project.title, selectedWav.track.name);
      const levelsText = rendered.levels ? wavLevelsMessage(rendered.levels) : null;
      const result = await saveWavRenderLease(rendered, fileName, {
        runtime: isNative ? 'native' : 'web',
        exportNative: (bytes, suggestedFileName) =>
          nativeFileGateway.exportWav(bytes, suggestedFileName),
        downloadWeb: downloadBlobAndWaitForHandoff,
      });
      if (result.status === 'cancelled') return;
      publishAppEvent({
        type: 'export.wav',
        payload: { format: 'wav', sampleRate: format.sampleRate, bitDepth: format.bitDepth },
      });
      publishLevelsRef.current?.(levelsText);
      pushExportHistory(
        recordExportHistory({
          kind: 'wav',
          fileName,
          projectId: project.id,
          sampleRate: format.sampleRate,
          bitDepth: format.bitDepth,
          dither: format.dither,
          range: exportRange ? 'loop' : 'full',
          normalize,
          stems: false,
        }),
      );
      pushToast(
        `「${selectedWav.track.name}」をWAVファイルに書き出しました。${levelsText ?? ''}`,
        'success',
      );
    } catch (error) {
      pushToast(wavExportFailureMessage(error), 'error');
    } finally {
      finishOperation(operation);
    }
  };

  const exportStemZip = async () => {
    const operation = 'stem-zip-export' satisfies ExportOperation;
    if (!beginOperation(operation)) return;
    try {
      const exportRange = currentRange();
      const zip = await buildStemZip(project, { ...wavFormat }, {
        ...stemOptionsRef.current,
        ...(exportRange ? { range: exportRange } : {}),
      });
      const fileName = stemZipFileName(project.title);
      if (isNative) {
        const result = await nativeFileGateway.exportZip(
          new Uint8Array(await zip.arrayBuffer()),
          fileName,
        );
        if (result.status === 'cancelled') return;
      } else {
        await downloadBlobAndWaitForHandoff(zip, fileName);
      }
      pushExportHistory(
        recordExportHistory({
          kind: 'wav',
          fileName,
          projectId: project.id,
          sampleRate: wavFormat.sampleRate,
          bitDepth: wavFormat.bitDepth,
          dither: wavFormat.dither,
          range: exportRange ? 'loop' : 'full',
          normalize: false,
          stems: true,
        }),
      );
      pushToast('ステムをZIPファイルに書き出しました。', 'success');
    } catch (error) {
      pushToast(
        error instanceof StemExportError || error instanceof ZipStoreLimitError
          ? error.message
          : wavExportFailureMessage(error),
        'error',
      );
    } finally {
      finishOperation(operation);
    }
  };

  const exportProjectFile = async () => {
    const operation = 'project-export' satisfies ExportOperation;
    if (!beginOperation(operation)) return;
    try {
      const json = serializeProject(project);
      const fileName = `${stem}.ctsproj.json`;
      if (isNative) {
        const result = await nativeFileGateway.exportProject(
          new TextEncoder().encode(json),
          fileName,
        );
        if (result.status === 'cancelled') return;
      } else {
        downloadBlob(new Blob([json], { type: 'application/json' }), fileName);
      }
      pushExportHistory(recordExportHistory({ kind: 'project', fileName, projectId: project.id }));
      pushToast('プロジェクトを書き出しました。', 'success');
    } catch {
      pushToast('プロジェクトの書き出しに失敗しました。', 'error');
    } finally {
      finishOperation(operation);
    }
  };

  const adoptProject = async (decoded: Project) => {
    const importedProject = cloneProjectForImport(decoded, uid('project'));
    if (!(await replaceProject(importedProject, { requireAudioAssets: true }))) {
      pushToast('現在のプロジェクトを保存できないため、読み込みを中止しました。', 'error');
      return;
    }
    onDone();
    const saveFailed = useStore.getState().saveState.phase === 'error';
    pushToast(
      saveFailed
        ? 'プロジェクトをコピーとして読み込みましたが、まだ端末に保存できていません。'
        : 'プロジェクトをコピーとして読み込みました。',
      saveFailed ? 'error' : 'success',
    );
  };

  const importProjectJson = async (input: ProjectJsonImportInput) => {
    const plan = planProjectJsonImport(input);
    if (plan.kind === 'error') pushToast(plan.message, 'error');
    else if (plan.kind === 'offer-conversion') setConversionOffer?.(plan);
    else await adoptProject(plan.project);
  };

  const openConvertedProject = async (converted: Project) => {
    const operation = 'project-import' satisfies ExportOperation;
    if (!beginOperation(operation)) return;
    try {
      await adoptProject(converted);
    } catch {
      pushToast('プロジェクトの読み込みに失敗しました。', 'error');
    } finally {
      setConversionOffer?.(null);
      finishOperation(operation);
    }
  };

  const onImportFile = async (file: File) => {
    if (file.size > DEFAULT_MAX_PROJECT_JSON_BYTES) {
      pushToast('プロジェクトファイルが大きすぎます（上限16MB）。', 'error');
      return;
    }
    const operation = 'project-import' satisfies ExportOperation;
    if (!beginOperation(operation)) return;
    try {
      await importProjectJson(await file.text());
    } catch {
      pushToast('プロジェクトの読み込みに失敗しました。', 'error');
    } finally {
      finishOperation(operation);
    }
  };

  const openNativeProjectFile = async () => {
    const operation = 'project-import' satisfies ExportOperation;
    if (!beginOperation(operation)) return;
    try {
      const result = await nativeFileGateway.openProject();
      if (result.status === 'cancelled') return;
      const { bytes, legacyWave5 } = result;
      await importProjectJson({ bytes, ...(legacyWave5 ? { legacyWave5 } : {}) });
    } catch (error) {
      pushToast(
        error instanceof NativeFileGatewayError && error.code === 'file-too-large'
          ? 'プロジェクトファイルが大きすぎます（上限16MB）。'
          : error instanceof NativeFileGatewayError &&
              (error.code === 'legacy-wave5-format' ||
                error.code === 'invalid-file' ||
                error.code === 'invalid-envelope' ||
                error.code === 'invalid-filename')
            ? 'プロジェクトファイルを安全に検証できませんでした。'
            : 'プロジェクトの読み込みに失敗しました。',
        'error',
      );
    } finally {
      finishOperation(operation);
    }
  };

  const exportPortableProjectFile = async () => {
    const operation = 'portable-project-export' satisfies ExportOperation;
    if (!beginOperation(operation)) return;
    let reservation: ReturnType<typeof reservePortableProjectBundleResources> | undefined;
    try {
      reservation = reservePortableProjectBundleResources();
      const bytes = await exportPortableProjectBundle(project, studioRuntime.audioAssets, {
        reservation,
      });
      if (isNative) {
        const result = await nativeFileGateway.exportProjectBundle(
          bytes,
          `${stem}${PORTABLE_PROJECT_BUNDLE_EXTENSION}`,
          reservation,
        );
        if (result.status === 'cancelled') return;
      } else {
        await downloadBlobAndWaitForHandoff(
          new Blob([bytes], { type: PORTABLE_PROJECT_BUNDLE_MIME_TYPE }),
          `${stem}${PORTABLE_PROJECT_BUNDLE_EXTENSION}`,
        );
      }
      pushExportHistory(
        recordExportHistory({
          kind: 'portable',
          fileName: `${stem}${PORTABLE_PROJECT_BUNDLE_EXTENSION}`,
          projectId: project.id,
        }),
      );
      pushToast('音声込みポータブルプロジェクトを書き出しました。', 'success');
    } catch (error) {
      const message = portableProjectBundleFailureMessage(error, 'export');
      if (message !== null) pushToast(message, 'error');
    } finally {
      reservation?.release();
      finishOperation(operation);
    }
  };

  const adoptPortableProject = async (
    input: Uint8Array,
    reservation: ReturnType<typeof reservePortableProjectBundleResources>,
    expectedProject: typeof project,
  ): Promise<void> => {
    if (useStore.getState().project !== expectedProject) {
      throw new PortableProjectBundleError('adoption-failed');
    }
    const replaced = await importPortableProjectBundle(input, {
      createProjectId: () => uid('project'),
      replaceProject: (importedProject) => {
        const state = useStore.getState();
        if (state.project !== expectedProject) return Promise.resolve(false);
        return replaceProject(importedProject, { requireAudioAssets: true });
      },
      reservation,
    });
    if (!replaced) throw new PortableProjectBundleError('adoption-failed');
    onDone();
    const saveFailed = useStore.getState().saveState.phase === 'error';
    pushToast(
      saveFailed
        ? '音声込みプロジェクトを読み込みましたが、まだ端末に保存できていません。'
        : '音声込みプロジェクトをコピーとして読み込みました。',
      saveFailed ? 'error' : 'success',
    );
  };

  const onImportPortableFile = async (file: File) => {
    const fileSize = file.size;
    if (fileSize > MAX_PORTABLE_PROJECT_BUNDLE_BYTES) {
      pushToast('ポータブルプロジェクトが大きすぎます（上限128MB）。', 'error');
      return;
    }
    const operation = 'portable-project-import' satisfies ExportOperation;
    if (!beginOperation(operation)) return;
    let reservation: ReturnType<typeof reservePortableProjectBundleResources> | undefined;
    try {
      reservation = reservePortableProjectBundleResources(fileSize);
      const input = new Uint8Array(await file.arrayBuffer());
      await adoptPortableProject(input, reservation, project);
    } catch (error) {
      const message = portableProjectBundleFailureMessage(error, 'import');
      if (message !== null) pushToast(message, 'error');
    } finally {
      reservation?.release();
      finishOperation(operation);
    }
  };

  const importPortableProjectFromNative = async () => {
    const operation = 'portable-project-import' satisfies ExportOperation;
    if (!beginOperation(operation)) return;
    let reservation: ReturnType<typeof reservePortableProjectBundleResources> | undefined;
    try {
      reservation = reservePortableProjectBundleResources();
      const result = await nativeFileGateway.openProjectBundle(reservation);
      if (result.status === 'cancelled') return;
      await adoptPortableProject(result.bytes, reservation, project);
    } catch (error) {
      const message = portableProjectBundleFailureMessage(error, 'import');
      if (message !== null) pushToast(message, 'error');
    } finally {
      reservation?.release();
      finishOperation(operation);
    }
  };

  if (conversionOffer) {
    return (
      <Wave5ImportDialog
        plan={conversionOffer}
        onOpen={(converted) => void openConvertedProject(converted)}
        onCancel={() => setConversionOffer?.(null)}
      />
    );
  }

  return renderMenu(
    <div className="export-menu">
            <section className="export-menu__group">
              <p className="panel-section__title">音源として書き出す</p>
              <div className="export-menu__row">
                <button
                  type="button"
                  onClick={() => void exportMidi()}
                  disabled={operationBusy}
                >
                  MIDIエクスポート
                </button>
                <button
                  type="button"
                  onClick={() => void exportWav()}
                  disabled={operationBusy}
                >
                  {renderingMix ? '書き出し中…' : 'WAVエクスポート'}
                </button>
                <button
                  type="button"
                  onClick={() => void exportM4a()}
                  disabled={operationBusy || m4aHint !== null}
                  aria-describedby={m4aHint ? m4aHintId : undefined}
                >
                  {renderingM4a ? 'M4Aを書き出し中…' : 'M4A (AAC)'}
                </button>
                <button
                  type="button"
                  onClick={() => void exportSelectedTrackWav()}
                  disabled={operationBusy || !selectedWav.enabled}
                  title={selectedWav.reason ?? undefined}
                >
                  {renderingTrack ? '選択トラックを書き出し中…' : '選択トラックをWAV'}
                </button>
                <button
                  type="button"
                  onClick={() => void exportStemZip()}
                  disabled={operationBusy}
                  title="選んだ範囲で鳴っているトラックを1つずつWAVにして、ZIPにまとめます。"
                >
                  {renderingStems ? 'ステムを書き出し中…' : 'ステムZIP'}
                </button>
              </div>
              {m4aHint ? <p className="export-menu__hint" id={m4aHintId} aria-live="polite">{m4aHint}</p> : null}
              <StemZipControls project={project} optionsRef={stemOptionsRef} disabled={operationBusy} />
              <ExportRangeControl
                scopeRef={rangeScopeRef}
                publishScopeRef={publishRangeScopeRef}
                unavailableReason={loopRange.ok ? null : loopRange.message}
                disabled={operationBusy}
              />
              <WavFormatControls
                format={wavFormat}
                setFormat={setWavFormat}
                normalize={normalize}
                setNormalize={setNormalize}
                disabled={operationBusy}
              />
              <WavLevelsStatus publishRef={publishLevelsRef} />
              <p className="export-menu__hint">
                {project.midiTakeFolders.length > 0 && <>テイクの仕上がりをMIDIに入れるには、先に通常のクリップに戻してください。<br /></>}
                MIDIは他のアプリで編集でき、WAVはそのまま再生・共有できます。
              </p>
              <p className="export-menu__hint">
                選択中: {selectedWav.track?.name ?? 'なし'}。楽器・ドラム・オーディオに対応します。
                保存済みのミュート／ソロは無視し、下流Bus、センド、エフェクト、オートメーション込みで書き出します。
                選択トラックの個別WAVを加算しても元のミックスを再現するものではありません。
                {selectedWav.reason ? ` ${selectedWav.reason}` : ''}
              </p>
              <p className="export-menu__hint">
                ステムZIPにも「書き出す範囲」の選択が適用されます。ミキサーで鳴らないトラックは省き、音量をそろえる設定は使わず、全ファイルを同じ長さにそろえます。
              </p>
            </section>

            <section className="export-menu__group">
              <p className="panel-section__title">外部歌声合成ソフト用（標準規格）</p>
              <p className="export-menu__hint">
                {vocalTrack ? `対象（全曲）: ${vocalTrack.name}` : '楽器トラックを追加してください。'}
              </p>
              <div className="export-menu__row">
                <label htmlFor={lyricsId}>歌詞（スペース区切り・省略可）</label>
                <input id={lyricsId} ref={lyricsRef} type="text" placeholder="ら ら ら"
                  disabled={operationBusy || !vocalTrack} />
              </div>
              <div className="export-menu__row">
                <button type="button" disabled={operationBusy || !vocalTrack}
                  onClick={() => void exportMidi(true)}>
                  歌声用 MIDI (.mid)
                </button>
                <button type="button" disabled={isNative || operationBusy || !vocalTrack}
                  aria-describedby={isNative ? 'export-vocal-xml-unavailable' : undefined} onClick={exportVocalXml}>
                  歌声用 MusicXML (.musicxml)
                </button>
              </div>
              {isNative && (
                <p id="export-vocal-xml-unavailable" className="export-menu__hint">
                  デスクトップ版の MusicXML 保存は準備中です。歌声用 MIDI (.mid) をご利用ください。
                </p>
              )}
              <p className="export-menu__hint">
                標準規格（SMF / MusicXML）で書き出します。お手持ちの外部歌声合成ソフトで書き出したボーカル WAV は、オーディオトラックから取り込めます。
              </p>
            </section>

            <section className="export-menu__group">
              <p className="panel-section__title">編集情報のみ (.ctsproj.json)</p>
              <div className="export-menu__row">
                <button
                  type="button"
                  onClick={() => void exportProjectFile()}
                  disabled={operationBusy}
                >
                  プロジェクト書き出し
                </button>
                <button
                  type="button"
                  disabled={operationBusy}
                  onClick={() => {
                    if (isNative) void openNativeProjectFile();
                    else fileInputRef.current?.click();
                  }}
                >
                  プロジェクト読み込み
                </button>
              </div>
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,application/json"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void onImportFile(file);
                  e.target.value = '';
                }}
              />
              <p className="export-menu__hint">
                .ctsproj.jsonには編集情報だけを書き出し、Audio Trackの音声本体は含みません。同じ端末の素材保存領域がある場合に、別のコピーとして読み込んで編集できます。
              </p>
            </section>

            <section className="export-menu__group">
                <p className="panel-section__title">
                  音声込みポータブル ({PORTABLE_PROJECT_BUNDLE_EXTENSION})
                </p>
                <div className="export-menu__row">
                  <button
                    type="button"
                    onClick={() => void exportPortableProjectFile()}
                    disabled={operationBusy}
                  >
                    音声込みポータブルを書き出し
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (isNative) void importPortableProjectFromNative();
                      else portableFileInputRef.current?.click();
                    }}
                    disabled={operationBusy}
                  >
                    音声込みポータブルを読み込み
                  </button>
                </div>
                {!isNative ? (
                  <input
                    ref={portableFileInputRef}
                    type="file"
                    accept={`${PORTABLE_PROJECT_BUNDLE_EXTENSION},${PORTABLE_PROJECT_BUNDLE_MIME_TYPE}`}
                    style={{ display: 'none' }}
                    onChange={(event) => {
                      const file = event.target.files?.[0];
                      if (file) void onImportPortableFile(file);
                      event.target.value = '';
                    }}
                  />
                ) : null}
                <p className="export-menu__hint">
                  Audio Trackの音声本体も含め、1つのファイルとして別のブラウザーへ持ち運べます。上限は128MBです。
                </p>
                <p className="export-menu__hint">
                  録音・読み込んだ元の音声素材を含みます。第三者へ渡すと素材も共有されるため、自作音源または共有の許諾がある音源だけを含めてください。アプリが自動で外部送信することはありません。
                </p>
              </section>

            <ExportChecklistSection
              project={project}
              loopRange={loopRange.ok ? loopRange.range : undefined}
              initialScope={rangeScopeRef.current}
              publishScopeRef={publishRangeScopeRef}
            />
            <ExportHistorySection publishRef={publishHistoryRef} />
    </div>
  );
}

function ExportChecklistSection({
  project,
  loopRange,
  initialScope,
  publishScopeRef,
}: {
  project: Project;
  loopRange: ExportRange | undefined;
  initialScope: ExportRangeScope;
  publishScopeRef: MutableRefObject<((scope: ExportRangeScope) => void) | null>;
}) {
  const [scope, setScope] = useState(initialScope);
  useEffect(() => {
    publishScopeRef.current = setScope;
    return () => {
      publishScopeRef.current = null;
    };
  }, [publishScopeRef]);
  const range = scope === 'loop' ? loopRange : undefined;
  const checklistItems = useMemo(
    () => evaluateExportChecklist(project, range ? { range } : undefined),
    [project, range],
  );
  const warningCount = useMemo(
    () => countExportChecklistWarnings(checklistItems),
    [checklistItems],
  );
  return (
    <section className="export-menu__group" aria-label="書き出し前チェック">
      <details className="export-checklist-panel">
        <summary className="export-checklist-panel__summary">
          <span>書き出し前チェック</span>
          <span className={`export-checklist__badge${warningCount > 0 ? ' is-warning' : ''}`}>
            {warningCount > 0 ? `注意 ${warningCount}件` : 'すべてOK'}
          </span>
        </summary>
        <ul className="export-checklist__list">
          {checklistItems.map((item) => (
            <li
              key={item.id}
              className={`export-checklist__item${item.level === 'warning' ? ' export-checklist__item--warning' : ''}`}
            >
              <span
                className={`export-checklist__badge${item.level === 'warning' ? ' is-warning' : ''}`}
              >
                {item.level === 'warning' ? '注意' : 'OK'}
              </span>
              <div className="export-checklist__text">
                <p className="export-checklist__title">{item.title}</p>
                <p className="export-checklist__advice">{item.advice}</p>
              </div>
            </li>
          ))}
        </ul>
      </details>
    </section>
  );
}

function ExportHistorySection({
  publishRef,
}: {
  publishRef: MutableRefObject<((entries: ExportHistoryEntry[]) => void) | null>;
}) {
  const [entries, setEntries] = useState<ExportHistoryEntry[]>(() => loadExportHistory());
  useEffect(() => {
    publishRef.current = setEntries;
    return () => {
      publishRef.current = null;
    };
  }, [publishRef]);
  const handleClear = () => {
    if (clearExportHistory()) setEntries([]);
  };
  return (
    <section className="export-menu__group" aria-label="最近の書き出し履歴">
      <div className="export-history__header">
        <p className="panel-section__title">最近の書き出し履歴</p>
        {entries.length > 0 ? (
          <button type="button" className="export-history__clear" onClick={handleClear}>
            履歴を消す
          </button>
        ) : null}
      </div>
      {entries.length === 0 ? (
        <p className="export-menu__hint">
          まだ書き出し履歴はありません。書き出すとここに記録されます（この端末内のみ）。
        </p>
      ) : (
        <ul className="export-history__list">
          {entries.slice(0, 10).map((entry, idx) => (
            <li
              key={`${entry.exportedAt}-${entry.fileName}-${idx}`}
              className="export-history__item"
            >
              <span className="export-history__icon" aria-hidden="true">
                {getExportKindIcon(entry.kind)}
              </span>
              <div className="export-history__body">
                <span className="export-history__name">
                  [{formatExportKindJa(entry.kind)}] {entry.fileName}
                </span>
                {entry.kind === 'wav' ? (
                  <span className="export-history__meta">
                    {formatWavExportSettingsJa(entry)}
                  </span>
                ) : null}
              </div>
              <span className="export-history__time">
                {formatExportRelativeTimeJa(entry.exportedAt)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
