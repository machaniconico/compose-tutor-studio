import { useState } from 'react';
import {
  effectiveMasterTrackId,
  type Track,
} from '@cts/project-model';
import { useStore } from '../../state/store';
import { useAutomationGesture } from '../automation/useAutomationGesture';
import { AddTrackDialog } from './AddTrackDialog';
import { PcKeyboardPlayer } from '../input/PcKeyboardPlayer';
import { MidiKeyboardControl } from './MidiKeyboardControl';
import { audioTrackAssetSummary } from '../audioTrack/audioAssetPresentation';
import {
  TRACK_ADD_CONTROL_ID,
  TRACK_TYPE_BADGE,
  TRACK_TYPE_LABEL,
  accessibleTrackName,
  focusTrackSelectionControl,
  trackSelectionControlId,
} from './trackPresentation';
import { trackSilenceLabel, trackSilenceReason } from './trackAudibility';
import './trackAudibility.css';

/** Left column listing tracks with volume plus sound-track mute/solo controls. */
export function TrackList() {
  const [addOpen, setAddOpen] = useState(false);
  const project = useStore((s) => s.project);
  const tracks = project.tracks;
  const audioAssets = project.audioAssets;
  const audioAssetIssues = useStore((s) => s.audioAssetIssues);
  const selectedTrackId = useStore((s) => s.editor.selectedTrackId);
  const selectTrack = useStore((s) => s.selectTrack);
  const selectClip = useStore((s) => s.selectClip);
  const armedAudioTrackId = useStore((s) => s.armedAudioTrackId);
  const setAudioTrackArmed = useStore((s) => s.setAudioTrackArmed);
  const recordingControlsBusy = useStore(
    (s) => s.projectOperationBusy || s.audioRecordingOperationId !== null,
  );
  const masterTrackId = effectiveMasterTrackId(project);

  return (
    <nav className="track-list" aria-label="トラック一覧">
      <header className="track-list__header">
        <h2>トラック</h2>
        <PcKeyboardPlayer />
        <MidiKeyboardControl />
        <button
          id={TRACK_ADD_CONTROL_ID}
          type="button"
          className="track-list__add"
          onClick={() => setAddOpen(true)}
        >
          ＋ 追加
        </button>
      </header>
      <ol className="track-list__items">
        {tracks.map((track) => {
          const isSelected = track.id === selectedTrackId;
          const controlName = accessibleTrackName(tracks, track);
          const silenceReason = trackSilenceReason(tracks, track);
          const silenceLabel = trackSilenceLabel(silenceReason);
          const assetStatus = track.type === 'audio'
            ? audioTrackAssetSummary(track, audioAssets, audioAssetIssues)
            : null;
          const selectThisTrack = () => {
            selectTrack(track.id);
            const firstClip = track.clips[0];
            selectClip(firstClip ? firstClip.id : null);
          };
          return (
            <li
              key={track.id}
              className={`track-row${isSelected ? ' is-selected' : ''}${silenceReason ? ' is-silenced' : ''}`}
              data-silence={silenceReason ?? undefined}
            >
              <button
                id={trackSelectionControlId(track.id)}
                type="button"
                className="track-row__select"
                aria-label={`${controlName} トラックを選択`}
                aria-pressed={isSelected}
                onClick={selectThisTrack}
              >
                <span
                  className="track-row__swatch"
                  style={{ background: track.color ?? 'var(--accent)' }}
                  aria-hidden="true"
                />
                <span>
                  <span className="track-row__name">{track.name}</span>
                  <span className="track-row__type">
                    <span className="badge">{TRACK_TYPE_BADGE[track.type]}</span>{' '}
                    {TRACK_TYPE_LABEL[track.type]}
                  </span>
                  {silenceLabel ? (
                    <span className={`track-silence-badge is-${silenceReason}`}>
                      {silenceLabel}
                    </span>
                  ) : null}
                  {track.type === 'audio' ? (
                    <span
                      className={`track-row__asset${assetStatus?.problem ? ' is-problem' : ''}`}
                      title={assetStatus?.statusLabel}
                    >
                      {assetStatus?.label ?? '音声クリップなし'}
                    </span>
                  ) : null}
                </span>
              </button>

              <TrackMixControls
                track={track}
                accessibleName={controlName}
                armed={armedAudioTrackId === track.id}
                recordingControlsBusy={recordingControlsBusy}
                setAudioTrackArmed={setAudioTrackArmed}
                masterVolumeAutomationSupported={track.id === masterTrackId}
              />
            </li>
          );
        })}
      </ol>
      {addOpen ? (
        <AddTrackDialog
          onClose={() => setAddOpen(false)}
          onCreated={focusTrackSelectionControl}
        />
      ) : null}
    </nav>
  );
}

function TrackMixControls(props: Readonly<{
  track: Track;
  accessibleName: string;
  armed: boolean;
  recordingControlsBusy: boolean;
  setAudioTrackArmed: (trackId: string) => boolean;
  masterVolumeAutomationSupported: boolean;
}>) {
  const {
    track,
    accessibleName,
    armed,
    recordingControlsBusy,
    setAudioTrackArmed,
    masterVolumeAutomationSupported,
  } = props;
  const setTrackVolume = useStore((state) => state.setTrackVolume);
  const setTrackPan = useStore((state) => state.setTrackPan);
  const toggleMute = useStore((state) => state.toggleMute);
  const toggleSolo = useStore((state) => state.toggleSolo);
  const isMaster = track.type === 'master';
  const volumeGesture = useAutomationGesture({
    trackId: track.id,
    targetType: 'track-volume',
    scalarValue: track.volume,
    followReadAutomation: isMaster && masterVolumeAutomationSupported,
    setScalar: (value) => setTrackVolume(track.id, value),
  });
  const panGesture = useAutomationGesture({
    trackId: track.id,
    targetType: 'track-pan',
    scalarValue: track.pan,
    setScalar: (value) => setTrackPan(track.id, value),
  });
  const {
    displayValue: displayedVolume,
    ...volumeGestureProps
  } = volumeGesture;
  const {
    displayValue: displayedPan,
    ...panGestureProps
  } = panGesture;
  const automationDescriptionId =
    `track-list-automation-${encodeURIComponent(track.id)}`;

  return (
    <div className="track-row__controls">
      <input
        type="range"
        min={0}
        max={2}
        step={0.01}
        value={displayedVolume}
        aria-label={`${accessibleName} 音量`}
        aria-describedby={automationDescriptionId}
        {...volumeGestureProps}
      />
      {!isMaster ? (
        <input
          type="range"
          min={-1}
          max={1}
          step={0.01}
          value={displayedPan}
          aria-label={`${accessibleName} パン`}
          aria-describedby={automationDescriptionId}
          {...panGestureProps}
        />
      ) : null}
      <span id={automationDescriptionId} className="visually-hidden">
        {accessibleName}、トラックID {track.id}。
        {isMaster
          ? masterVolumeAutomationSupported
            ? 'Master出力音量。Touch、Latch、Writeの記録中はキーボードで調整できます。ドラッグするには再生を止めてください。'
            : 'この追加Masterの音量はオートメーション記録に対応していません。'
          : 'Touch、Latch、Writeの記録中はキーボードで調整できます。ドラッグするには再生を止めてください。'}
      </span>
      {track.type === 'audio' ? (
        <button
          type="button"
          className={`mini-btn mini-btn--record${armed ? ' is-active' : ''}`}
          aria-pressed={armed}
          aria-label={`${accessibleName} 録音待機`}
          disabled={recordingControlsBusy}
          onClick={() => setAudioTrackArmed(track.id)}
          title={armed ? '録音待機を解除' : 'このトラックを録音先にする'}
        >
          R
        </button>
      ) : null}
      {!isMaster ? (
        <>
          <button
            type="button"
            className={`mini-btn${track.mute ? ' is-active' : ''}`}
            aria-pressed={track.mute}
            aria-label={`${accessibleName} ミュート`}
            onClick={() => toggleMute(track.id)}
            title="ミュート"
          >
            M
          </button>
          <button
            type="button"
            className={`mini-btn${track.solo ? ' is-active' : ''}`}
            aria-pressed={track.solo}
            aria-label={`${accessibleName} ソロ`}
            onClick={() => toggleSolo(track.id)}
            title="ソロ"
          >
            S
          </button>
        </>
      ) : null}
    </div>
  );
}
