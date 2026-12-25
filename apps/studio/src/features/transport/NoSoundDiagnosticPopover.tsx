import { useMemo, useState, type MouseEvent } from 'react';
import { automationValueRange, findChordTrack } from '@cts/project-model';
import { applyProgressionTemplate } from '../../state/editorActions';
import { resolveMasterMix } from '../../audio/mixState';
import { useStore } from '../../state/store';
import { pushToast } from '../../state/tutorialBridgeStore';
import { isTemplateAuditionBlocked } from '../common/templateAuditionGuard';
import {
  buildNoSoundInput,
  diagnoseNoSound,
  type NoSoundCheckItem,
  type NoSoundFixAction,
} from './diagnoseNoSound';
import { TransportPopover } from './TransportPopover';
import './noSoundDiagnostic.css';

const STATUS_LABEL: Record<NoSoundCheckItem['status'], string> = {
  error: '要対応',
  warn: '注意',
  ok: 'OK',
  info: '確認',
};

/** 修復を曲へ反映する。反映できなければ false。 */
function applyNoSoundFix(action: NoSoundFixAction): boolean {
  const state = useStore.getState();
  if (isTemplateAuditionBlocked(state) || state.projectOperationBusy) return false;

  // 壊れた音量(NaN / ±Infinity)のトラックが他にもあると、保存時の検証で弾かれる。
  // どの修復でも、同じ曲の壊れた音量はまとめて標準(1)に戻す。
  const hasBrokenVolume = state.project.tracks.some((track) => !Number.isFinite(track.volume));
  if (action.type === 'resetMasterVolume' && !hasBrokenVolume) {
    // 音量はミキサーと同じ入り口を通す(オートメーションの扱いをそろえる)。
    state.setTrackVolume(action.trackId, action.targetGain);
    return useStore.getState().project.tracks
      .find((track) => track.id === action.trackId)?.volume === action.targetGain;
  }
  if (action.type === 'insertStarterChordProgression') {
    // 置き換え操作なので、空のときだけ実行する。鳴らすトラックが無ければ置かない。
    if (state.project.chordTrack.length > 0 || !findChordTrack(state.project)) return false;
    return applyProgressionTemplate('I-V-vi-IV');
  }

  // まとめて 1 回の変更にする(「元に戻す」1 回で戻る)。
  return state.applyProjectChange((project) => {
    if (action.type === 'disableSilentVolumeAutomation') {
      // レーンの点は消さず、再生で読まれないようにオフ(バイパス)にするだけ。
      // ただし壊れた値が残ると保存時の検証で弾かれるので、ここでまとめて直す:
      // 他トラックの壊れた音量は標準(1)へ、位置が壊れた点は外し、値が壊れた点は範囲内へ。
      return {
        ...project,
        tracks: project.tracks.map((track) =>
          Number.isFinite(track.volume) ? track : { ...track, volume: 1 }),
        automationLanes: project.automationLanes.map((lane) => {
          const [minValue, maxValue] = automationValueRange(lane.target.type);
          const safeValue = Math.min(maxValue, Math.max(minValue, 0));
          const broken = lane.points.some((point) =>
            !Number.isFinite(point.beat) || !Number.isFinite(point.value)
            || point.value < minValue || point.value > maxValue);
          const points = broken
            ? lane.points
              .filter((point) => Number.isFinite(point.beat))
              .map((point) => {
                const value = Number.isFinite(point.value)
                  ? Math.min(maxValue, Math.max(minValue, point.value))
                  : safeValue;
                return value === point.value ? point : { ...point, value };
              })
            : lane.points;
          return action.laneIds.includes(lane.id)
            ? { ...lane, points, bypassed: true }
            : broken ? { ...lane, points } : lane;
        }),
      };
    }
    const masterGain = resolveMasterMix(project.tracks).gain;
    // マスターが鳴る音量のときは、ミュート解除後も 音量 × マスター が無音なら標準に戻す。
    const masterFactor = Number.isFinite(masterGain) && masterGain >= 0.01 ? masterGain : 1;
    return {
      ...project,
      tracks: project.tracks.map((track) => {
        const sanitized = Number.isFinite(track.volume) ? track : { ...track, volume: 1 };
        if (action.type === 'clearAllSolo') {
          return action.trackIds.includes(track.id) ? { ...sanitized, solo: false } : sanitized;
        }
        if (action.type === 'resetMasterVolume') {
          return track.id === action.trackId ? { ...sanitized, volume: action.targetGain } : sanitized;
        }
        const targeted = action.type === 'unmuteTracks'
          ? action.trackIds.includes(track.id)
          : track.id === action.trackId;
        if (!targeted) return sanitized;
        return {
          ...track,
          mute: false,
          // 壊れた値(NaN / ±Infinity)と、ほぼ 0 の音量は標準に戻す。ミュートしていないのに
          // 無音と判定されたトラック(楽器 0.05 × バス 0.1 のような重なり)も標準に戻す。
          // ミュートしていたトラックは、ふつうの音量ならそのまま残す。ただし
          // 音量 × マスターがなお無音になるなら標準に戻す(ミュート × 小さいマスター)。
          volume: !Number.isFinite(track.volume)
            || track.volume < 0.01
            || (!track.mute && track.volume < action.restoreGain)
            || track.volume * masterFactor < 0.01
            ? action.restoreGain
            : track.volume,
        };
      }),
    };
  });
}

function DiagnosisList() {
  const project = useStore((s) => s.project);
  const selectedTrackId = useStore((s) => s.editor.selectedTrackId);
  const blocked = useStore(
    (s) => isTemplateAuditionBlocked(s) || s.projectOperationBusy,
  );
  const [announcement, setAnnouncement] = useState('');
  const diagnosis = useMemo(
    () => diagnoseNoSound(buildNoSoundInput(project, selectedTrackId)),
    [project, selectedTrackId],
  );

  const fix = (event: MouseEvent<HTMLButtonElement>, action: NoSoundFixAction, label: string) => {
    // 直った項目のボタンは消えるので、先にパネルへフォーカスを逃がす。
    event.currentTarget.closest<HTMLElement>('[role="dialog"]')?.focus({ preventScroll: true });
    if (applyNoSoundFix(action)) {
      setAnnouncement(action.type === 'insertStarterChordProgression'
        ? '定番コード進行を置きました。再生ボタンで音を確認してください。'
        : `「${label}」を実行しました。元に戻すで取り消せます。`);
    } else {
      pushToast('直せませんでした。録音などの操作を終えてから、もう一度お試しください。', 'error');
    }
  };

  return (
    <div className="no-sound">
      <span className="transport-popover__heading">音が出ないときのチェック</span>
      {blocked ? (
        <p className="no-sound__note">録音中や処理中は、自動で直すボタンを使えません。</p>
      ) : null}
      <ul className="no-sound__list">
        {diagnosis.items.map((item) => (
          <li key={item.id} className={`no-sound__item no-sound__item--${item.status}`} data-check={item.id}>
            <span className="no-sound__status">{STATUS_LABEL[item.status]}</span>
            <span className="no-sound__text">
              <strong>{item.titleJa}</strong>
              <span>{item.detailJa}</span>
              {item.fixAction && item.fixLabelJa ? (
                <button
                  type="button"
                  className="no-sound__fix"
                  disabled={blocked}
                  onClick={(event) => fix(event, item.fixAction!, item.fixLabelJa!)}
                >
                  {item.fixLabelJa}
                </button>
              ) : null}
            </span>
          </li>
        ))}
      </ul>
      <span className="visually-hidden" role="status">{announcement}</span>
    </div>
  );
}

/** 再生ボタンの並びに置く「？」診断。モーダルではないので、再生などの操作は止めない。 */
export function NoSoundDiagnosticPopover() {
  const project = useStore((s) => s.project);
  const selectedTrackId = useStore((s) => s.editor.selectedTrackId);
  const isPlaying = useStore((s) => s.transport.phase === 'playing');
  // 警告の点は再生しようとしている間だけ。それ以外では診断を計算しない。
  const showDot = useMemo(
    () => isPlaying && diagnoseNoSound(buildNoSoundInput(project, selectedTrackId)).hasBlockingIssue,
    [isPlaying, project, selectedTrackId],
  );
  const label = showDot
    ? '音が出ないときの診断チェックリスト（確認が必要な項目があります）'
    : '音が出ないときの診断チェックリスト';

  return (
    <TransportPopover
      label="音が出ないときのセルフ診断"
      triggerLabel={label}
      triggerTitle="音が出ない？"
      triggerClassName="no-sound-trigger"
      triggerContent={(
        <>
          <span className="transport-bar__wide-only" aria-hidden="true">？音が出ない</span>
          <span className="transport-bar__compact-only" aria-hidden="true">音？</span>
          {showDot ? <span className="no-sound-trigger__dot" aria-hidden="true" /> : null}
        </>
      )}
    >
      {() => <DiagnosisList />}
    </TransportPopover>
  );
}
