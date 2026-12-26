import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import {
  effectiveMasterTrackId,
  type Track,
} from '@cts/project-model';
import { useStore, type EditorView } from '../../state/store';
import { renameStudioTrack, trackCommandErrorMessage } from '../../state/trackActions';
import { pushToast } from '../../state/tutorialBridgeStore';
import { useAutomationGesture } from '../automation/useAutomationGesture';
import { DeferredFeature } from '../common/DeferredFeature';
import { Dialog } from '../common/Dialog';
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
import { trackSilenceLabel, projectSilenceReasons } from './trackAudibility';
import './trackAudibility.css';

const loadAddTrackDialog = () =>
  import('./AddTrackDialog').then((module) => ({ default: module.AddTrackDialog }));

// 楽器・ドラムの編集画面を開いているときだけ、選んだトラックに合わせて切り替える。
const TRACK_FOLLOW_VIEWS: readonly EditorView[] = ['pianoRoll', 'drums', 'comping'];

function resolveFollowView(
  track: Track,
  currentView: EditorView,
): 'pianoRoll' | 'drums' | null {
  if (!TRACK_FOLLOW_VIEWS.includes(currentView)) return null;
  const next = track.type === 'instrument' ? 'pianoRoll' : track.type === 'drum' ? 'drums' : null;
  return next === currentView ? null : next;
}

/** Left column listing tracks with volume plus sound-track mute/solo controls. */
export function TrackList() {
  const [addOpen, setAddOpen] = useState(false);
  const closeAddDialog = () => setAddOpen(false);
  const [renamingTrackId, setRenamingTrackId] = useState<string | null>(null);
  const project = useStore((s) => s.project);
  const tracks = project.tracks;
  const silenceFor = projectSilenceReasons(project);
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
  // seq を key にして、同じ文言が続いても読み上げ直されるようにする。
  const [followNotice, setFollowNotice] = useState({ seq: 0, text: '' });

  // store.selectTrack は内部処理からも呼ばれるため、追従はユーザー操作のここだけで行う。
  const selectTrackAndClip = (target: Track) => {
    const { editor, setActiveView } = useStore.getState();
    selectTrack(target.id);
    selectClip(target.clips[0]?.id ?? null);
    const nextView = resolveFollowView(target, editor.activeView);
    if (nextView) setActiveView(nextView);
    const viewLabel = nextView === 'drums' ? 'ドラム' : 'ピアノロール';
    setFollowNotice(({ seq }) => ({
      seq: seq + 1,
      text: nextView ? `${target.name} に合わせて${viewLabel}へ切り替えました。` : '',
    }));
  };

  return (
    <nav className="track-list" aria-label="トラック一覧">
      <header className="track-list__header" data-lesson-target="track-list">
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
          const silenceReason = silenceFor(track);
          const silenceLabel = trackSilenceLabel(silenceReason);
          const assetStatus = track.type === 'audio'
            ? audioTrackAssetSummary(track, audioAssets, audioAssetIssues)
            : null;
          const isRenaming = renamingTrackId === track.id;
          const selectThisTrack = () => selectTrackAndClip(track);
          const onSelectKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
            if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
            if (event.key === 'F2') {
              if (track.type === 'master') return;
              event.preventDefault();
              setRenamingTrackId(track.id);
              return;
            }
            const index = tracks.indexOf(track);
            const targetIndex =
              event.key === 'ArrowUp' ? index - 1
                : event.key === 'ArrowDown' ? index + 1
                  : event.key === 'Home' ? 0
                    : event.key === 'End' ? tracks.length - 1
                      : null;
            if (targetIndex === null) return;
            event.preventDefault();
            event.stopPropagation();
            const target = tracks[targetIndex];
            if (!target || target.id === track.id) return;
            selectTrackAndClip(target);
            // 移動先が改名中(拒否された入力が開いたまま)なら、ボタンが無いので改名欄へ移す。
            if (renamingTrackId === target.id) focusTrackRenameInput(target.id);
            else focusTrackSelectionControl(target.id);
          };
          return (
            <li
              key={track.id}
              className={`track-row${isSelected ? ' is-selected' : ''}${silenceReason ? ' is-silenced' : ''}`}
              data-silence={silenceReason ?? undefined}
            >
              {isRenaming && track.type !== 'master' ? (
                <InlineTrackRename
                  track={track}
                  controlName={controlName}
                  onDone={(restoreFocus) => {
                    setRenamingTrackId(null);
                    if (restoreFocus) focusTrackSelectionControl(track.id);
                  }}
                />
              ) : (
                <button
                  id={trackSelectionControlId(track.id)}
                  type="button"
                  className="track-row__select"
                  aria-label={`${controlName} トラックを選択`}
                  aria-pressed={isSelected}
                  onClick={selectThisTrack}
                  onKeyDown={onSelectKeyDown}
                  onDoubleClick={track.type === 'master' ? undefined : () => setRenamingTrackId(track.id)}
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
              )}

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
      <span className="visually-hidden" role="status" aria-live="polite" aria-atomic="true">
        <span key={followNotice.seq}>{followNotice.text}</span>
      </span>
      {addOpen ? (
        <DeferredFeature
          load={loadAddTrackDialog}
          componentProps={{ onClose: closeAddDialog, onCreated: focusTrackSelectionControl }}
          loadingLabel="トラック追加画面を読み込んでいます…"
          errorLabel="トラック追加画面を読み込めませんでした。"
          wrapFallback={(content) => (
            <Dialog title="トラックを追加" onClose={closeAddDialog}>
              {content}
            </Dialog>
          )}
        />
      ) : null}
    </nav>
  );
}

function trackRenameInputId(trackId: string): string {
  return `track-rename-input:${trackId}`;
}

function focusTrackRenameInput(trackId: string): void {
  if (typeof document === 'undefined' || typeof setTimeout === 'undefined') return;
  setTimeout(() => {
    document.getElementById(trackRenameInputId(trackId))?.focus({ preventScroll: true });
  }, 0);
}

/** Inline name editor: the draft stays local, and only Enter or blur commits (once). */
function InlineTrackRename(props: Readonly<{
  track: Track;
  controlName: string;
  onDone: (restoreFocus: boolean) => void;
}>) {
  const { track, controlName, onDone } = props;
  const [draft, setDraft] = useState(track.name);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const settledRef = useRef(false);
  const errorId = `track-rename-error-${encodeURIComponent(track.id)}`;

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const commit = (restoreFocus: boolean): void => {
    if (settledRef.current) return;
    const name = draft.trim();
    if (name === '' || name === track.name) {
      settledRef.current = true;
      onDone(restoreFocus);
      return;
    }
    const result = renameStudioTrack(track.id, name);
    if (!result.ok) {
      setError(trackCommandErrorMessage(result.code));
      return;
    }
    settledRef.current = true;
    if (result.changed) {
      pushToast(`トラック名を「${result.trackName}」へ変更しました。`, 'success');
    }
    onDone(restoreFocus);
  };

  const cancel = (): void => {
    if (settledRef.current) return;
    settledRef.current = true;
    onDone(true);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    // Keep Space, arrows and other shortcuts of parent panels from firing while typing.
    event.stopPropagation();
    if (
      event.nativeEvent.isComposing ||
      event.key === 'Process' ||
      event.keyCode === 229 ||
      event.nativeEvent.keyCode === 229
    ) {
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      commit(true);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      cancel();
    }
  };

  return (
    <div className="track-row__select track-row__rename">
      <span
        className="track-row__swatch"
        style={{ background: track.color ?? 'var(--accent)' }}
        aria-hidden="true"
      />
      <span>
        <input
          ref={inputRef}
          id={trackRenameInputId(track.id)}
          type="text"
          value={draft}
          autoComplete="off"
          aria-label={`${controlName} のトラック名を変更`}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          onChange={(event) => {
            setDraft(event.target.value);
            setError(null);
          }}
          onKeyDown={onKeyDown}
          onKeyUp={(event) => event.stopPropagation()}
          onBlur={() => commit(false)}
        />
        {error ? (
          <span id={errorId} className="track-row__rename-error" role="alert">
            {error}
          </span>
        ) : null}
      </span>
    </div>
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
        title="ダブルクリックで既定の音量へ戻す"
        onDoubleClick={() => setTrackVolume(track.id, isMaster ? 1 : 0.8)}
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
          title="ダブルクリックで中央へ戻す"
          onDoubleClick={() => setTrackPan(track.id, 0)}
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
            className={`mini-btn${track.mute ? ' is-active is-mute' : ''}`}
            aria-pressed={track.mute}
            aria-label={`${accessibleName} ミュート`}
            onClick={() => toggleMute(track.id)}
            title="ミュート"
          >
            M
          </button>
          <button
            type="button"
            className={`mini-btn${track.solo ? ' is-active is-solo' : ''}`}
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
