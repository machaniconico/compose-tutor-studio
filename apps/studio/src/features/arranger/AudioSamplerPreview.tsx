import { useId, useLayoutEffect, useRef, useState } from 'react';
import type { AudioClip, Project, ReadyAudioAsset } from '@cts/project-model';
import { getAudioEngine } from '../../audio/engine';
import { shouldRefreshAudioAssetIssuesAfterFailure } from '../../audio/playback';
import { prepareSamplerPreview } from '../../audio/samplerPreview';
import { DEFAULT_ENVELOPE } from '../../audio/synth';
import { midiNoteName } from '../../state/music';
import { useStore } from '../../state/store';

type Props = {
  project: Project;
  clip: AudioClip;
  asset: ReadyAudioAsset | null;
  activationId: string;
  assetProblem: string | null;
};

type Session = {
  controller: AbortController;
  context?: AudioContext;
  voices?: ReturnType<typeof prepareSamplerPreview>;
};

function recording(state: ReturnType<typeof useStore.getState>) {
  return state.audioRecordingOperationId !== null || state.midiRecordingActive
    || state.automationRecording.passActive;
}

export function AudioSamplerPreview({ project, clip, asset, activationId, assetProblem }: Props) {
  const id = useId();
  const [rootPitch, setRootPitch] = useState(60);
  const [loop, setLoop] = useState(false);
  const [attack, setAttack] = useState(DEFAULT_ENVELOPE.attack * 1000);
  const [release, setRelease] = useState(DEFAULT_ENVELOPE.release * 1000);
  const [error, setError] = useState('');
  const busy = useStore(state => state.projectOperationBusy);
  const isRecording = useStore(recording);
  const reason = assetProblem
    ?? (!asset ? '音声素材が見つかりません。'
      : busy ? 'プロジェクトの処理が終わるまで試奏できません。'
      : isRecording ? '録音中は試奏できません。'
      : typeof AudioContext !== 'function' ? 'この環境では音声の試奏に対応していません。'
      : null);

  const session = useRef<Session | null>(null);
  function stop() {
    session.current?.controller.abort();
    session.current = null;
  }

  useLayoutEffect(() => {
    setError('');
    return stop;
  }, [project, activationId, clip, asset, reason, rootPitch, loop, attack, release]);

  async function play(midi: number) {
    if (reason || !asset) return;
    session.current ??= { controller: new AbortController() };
    const current = session.current;
    const { signal } = current.controller;
    function stale() {
      const state = useStore.getState();
      if (signal.aborted) return true;
      const invalid = state.project !== project || state.saveState.activationId !== activationId
        || state.editor.selectedClipId !== clip.id || state.projectOperationBusy || recording(state)
        || !!state.audioAssetIssues[clip.audioAssetId];
      if (invalid) stop();
      return invalid;
    }
    setError('');
    try {
      const { context, master } = await getAudioEngine().ensureContext();
      if (stale()) return;
      if (current.context && current.context !== context) {
        stop();
        return;
      }
      current.context = context;
      current.voices ??= prepareSamplerPreview(project, asset, context, master, {
        rootPitch, loop,
        trimStartSeconds: clip.sourceStartFrame / asset.sampleRate,
        trimEndSeconds: (clip.sourceStartFrame + clip.sourceFrameCount) / asset.sampleRate,
        envelope: { attack: attack / 1000, release: release / 1000 },
      }, signal);
      const manager = await current.voices;
      if (stale()) return;
      if (!manager.noteOn(midi, context.currentTime, 0.45, 100)) {
        setError('試奏できる長さの範囲を選んでください。');
      }
    } catch (cause) {
      if (stale()) return;
      stop();
      if (shouldRefreshAudioAssetIssuesAfterFailure(cause)) void useStore.getState().refreshAudioAssetIssues();
      setError('音を再生できません。音声素材と音声出力を確認してください。');
    }
  }

  return (
    <details className="audio-sampler" onToggle={event => { if (!event.currentTarget.open) stop(); }}>
      <summary>クロマチックサンプラーで試奏</summary>
      <p className="arranger__timing-hint">
        基準音で元の高さが鳴ります。ループ再生では、音が消えるまで選択範囲を繰り返します。
      </p>
      <fieldset disabled={!!reason}>
        <div>
          <label htmlFor={id}>基準音</label>
          <select id={id} value={rootPitch} onChange={event => setRootPitch(Number(event.target.value))}>
            {[48, 60, 72].map(note => <option key={note} value={note}>{midiNoteName(note)}</option>)}
          </select>
          <input id={id + '-loop'} type="checkbox" checked={loop} onChange={event => setLoop(event.target.checked)} />
          <label htmlFor={id + '-loop'}>ループ再生</label>
        </div>
        <div>
          <label htmlFor={id + '-attack'}>アタック（{attack} ms）</label>
          <input id={id + '-attack'} type="range" min={5} max={500} value={attack}
            onChange={event => setAttack(Number(event.target.value))} />
        </div>
        <div>
          <label htmlFor={id + '-release'}>リリース（{release} ms）</label>
          <input id={id + '-release'} type="range" min={30} max={1000} value={release}
            onChange={event => setRelease(Number(event.target.value))} />
        </div>
        <div role="group" aria-label="試奏鍵盤">
          {Array.from({ length: 13 }, (_, index) => 60 + index).map(note => (
            <button type="button" key={note} onClick={() => void play(note)}>{midiNoteName(note)}</button>
          ))}
          <button type="button" onClick={stop}>音を止める</button>
        </div>
      </fieldset>
      {(reason || error) && <p role="status">{reason || error}</p>}
    </details>
  );
}
