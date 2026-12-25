import { useEffect, useId, useRef, useState } from 'react';
import {
  compileMusicalTime,
  MIN_AUDIO_WARP_SEGMENT_SECONDS,
  setAudioClipWarp,
  type AudioClip,
  type AudioWarp,
  type Project,
  type ReadyAudioAsset,
} from '@cts/project-model';
import {
  buildQuantizedWarpMarkers,
  canQuantizeAudioDuration,
  detectAudioTransients,
  estimateAudioBpm,
  type TempoEstimate,
} from '../../audio/audioIntelligence';
import { MAX_AUDIO_CLIP_ANALYSIS_SECONDS } from '../../audio/audioClipAnalysis';
import { analyzeRhythmWindow } from '../../audio/audioRhythmAnalysis';
import { useStore } from '../../state/store';

type Props = {
  project: Project;
  clip: AudioClip;
  asset: ReadyAudioAsset;
  activationId: string;
  warp: AudioWarp;
  disabled: boolean;
  onCommit: (warp: AudioWarp, message: string) => boolean;
};

// The model's pure mutation validates the complete candidate, including tempo-map
// boundaries and stretch limits. Only the editor's onCommit writes to the store.
function validateAudioWarp(project: Project, clip: AudioClip, warp: AudioWarp): boolean {
  return setAudioClipWarp(project, clip.id, warp).ok;
}

export function AudioRhythmControls({
  project, clip, asset, activationId, warp, disabled, onCommit,
}: Props) {
  const gridId = useId();
  const [grid, setGrid] = useState(8);
  const [strength, setStrength] = useState(80);
  const [estimate, setEstimate] = useState<TempoEstimate | null>(null);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const request = useRef<AbortController | null>(null);

  useEffect(() => {
    setEstimate(null);
    setError('');
  }, [project, clip, asset, activationId]);

  useEffect(() => {
    setPending(false);
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [project, clip, asset, activationId, disabled]);

  const canEdit = () => {
    const state = useStore.getState();
    return !disabled && state.project === project && state.saveState.activationId === activationId
      && !state.projectOperationBusy && !state.isProjectTransactionOpen()
      && state.audioRecordingOperationId === null && !state.midiRecordingActive
      && !state.automationRecording.passActive;
  };

  const run = async (mode: 'tempo' | 'quantize') => {
    if (request.current) return;
    if (!canEdit()) {
      setError('録音や編集中の操作を終えてから解析してください。');
      return;
    }
    setError('');
    if (mode === 'tempo') setEstimate(null);
    const duration = clip.sourceFrameCount / asset.sampleRate;
    if (duration <= MIN_AUDIO_WARP_SEGMENT_SECONDS * 2 || (mode === 'tempo' && duration < 1)) {
      setError('クリップが短すぎます。もう少し長い範囲を選んでください。');
      return;
    }
    if (duration > MAX_AUDIO_CLIP_ANALYSIS_SECONDS) {
      setError('解析するクリップを60秒以内に短くしてください。');
      return;
    }
    const tempo = mode === 'quantize'
      ? compileMusicalTime(project).tempoSegments.find((segment) =>
        segment.curve === 'step' && segment.startBeat <= clip.startBeat
        && clip.startBeat + clip.lengthBeats <= segment.endBeat)
      : undefined;
    if (mode === 'quantize' && !tempo) {
      setError('このクリップの範囲にテンポ変化が含まれるため、リズム自動補正は使えません。テンポが一定の区間でお試しください。');
      return;
    }
    if (tempo && !canQuantizeAudioDuration(duration, tempo.bpm, clip.lengthBeats)) {
      setError('クリップの長さと現在のテンポが一致していないため自動補正できません。クリップを取り込んだときのテンポに戻してからお試しください。');
      return;
    }

    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    const selected = useStore.getState().editor.selectedClipId;
    const current = () => request.current === controller && canEdit()
      && useStore.getState().editor.selectedClipId === selected;
    try {
      const result = await analyzeRhythmWindow(project, clip, asset, controller.signal,
        (mono, rate) => mode === 'tempo'
          ? estimateAudioBpm(mono, rate)
          : detectAudioTransients(mono, rate));
      if (!current()) return;
      if (!result) {
        setError('テンポを推定できませんでした。一定のリズムが続く範囲を選んでください。');
      } else if (!Array.isArray(result)) {
        setEstimate(result);
      } else if (tempo) {
        const markers = buildQuantizedWarpMarkers({
          transientFrames: result.map((frame) => frame + clip.sourceStartFrame),
          sourceStartFrame: clip.sourceStartFrame,
          sourceFrameCount: clip.sourceFrameCount,
          sampleRate: asset.sampleRate,
          bpm: tempo.bpm,
          clipLengthBeats: clip.lengthBeats,
          clipStartBeat: clip.startBeat,
          gridBeats: 4 / grid,
          strength: strength / 100,
        });
        const next = { ...warp, timingEnabled: true, markers };
        if (markers.length <= 2) {
          setError('補正できる音の立ち上がりが見つかりません。拍がはっきりした範囲を選んでください。');
        } else if (!validateAudioWarp(project, clip, next)) {
          setError('音の間隔を安全に補正できません。強さを下げてください。');
        } else {
          onCommit(next, 'リズムに合わせてタイミングを補正しました。');
        }
      }
    } catch {
      if (current()) setError('音声を解析できませんでした。素材を確認してもう一度お試しください。');
    } finally {
      if (request.current === controller) {
        request.current = null;
        setPending(false);
      }
    }
  };

  const locked = disabled || pending;
  return (
    <>
      <div className="audio-warp-editor__toolbar" role="group" aria-label="リズム補正">
        <label htmlFor={gridId}>グリッド</label>
        <select id={gridId} value={grid} disabled={locked}
          onChange={(event) => setGrid(Number(event.target.value))}>
          {[4, 8, 16].map((value) => <option key={value} value={value}>1/{value}</option>)}
        </select>
        <label>
          補正の強さ {strength}%
          <input type="range" min={0} max={100} value={strength} disabled={locked}
            aria-valuetext={strength + '%'}
            onChange={(event) => setStrength(Number(event.target.value))} />
        </label>
        <button type="button" disabled={locked || strength === 0} onClick={() => void run('quantize')}>
          リズムに自動補正
        </button>
      </div>
      {warp.markers.length > 2 && <p>自動補正すると現在のタイミング点を置き換えます。</p>}
      <div className="audio-warp-editor__toolbar" role="group" aria-label="テンポ推定">
        <button type="button" disabled={locked} onClick={() => void run('tempo')}>テンポを推定</button>
        <span role="status">
          {pending ? '解析中…' : estimate &&
            `推定 ${estimate.bpm} BPM（信頼度 ${Math.round(estimate.confidence * 100)}%）`}
        </span>
        {estimate && (
          <button type="button" disabled={locked || estimate.bpm === project.bpm}
            onClick={() => {
              if (!canEdit()) {
                setError('録音や編集中の操作を終えてから適用してください。');
                return;
              }
              useStore.getState().setBpm(estimate.bpm);
              if (useStore.getState().project.bpm !== estimate.bpm) {
                setError('テンポを適用できませんでした。音声の伸縮範囲を確認してください。');
              }
            }}>
            曲のテンポに適用
          </button>
        )}
      </div>
      {error && <p role="alert">{error}</p>}
    </>
  );
}
