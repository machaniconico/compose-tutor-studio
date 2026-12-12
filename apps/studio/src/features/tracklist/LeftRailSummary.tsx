import { useStore } from '../../state/store';

/** 左パネルをたたんだレールに出す、選択中トラックの名前と M / S の状態(読み取り専用)。 */
export function LeftRailSummary() {
  const track = useStore((s) =>
    s.project.tracks.find((candidate) => candidate.id === s.editor.selectedTrackId),
  );
  const states = [track?.mute ? 'ミュート中' : null, track?.solo ? 'ソロ中' : null].filter(
    (state): state is string => state !== null,
  );
  const label = track
    ? `選択中トラック: ${track.name}${states.length > 0 ? `（${states.join('・')}）` : ''}`
    : '選択中トラック: なし';

  return (
    <div className="panel-rail__track-summary" role="group" aria-label={label} title={label}>
      {track?.color ? (
        <span className="panel-rail__track-dot" style={{ background: track.color }} aria-hidden="true" />
      ) : null}
      <span className="panel-rail__track-name" aria-hidden="true">
        {track?.name ?? '—'}
      </span>
      {track?.mute ? (
        <span className="panel-rail__badge panel-rail__badge--mute" aria-hidden="true">
          M
        </span>
      ) : null}
      {track?.solo ? (
        <span className="panel-rail__badge panel-rail__badge--solo" aria-hidden="true">
          S
        </span>
      ) : null}
    </div>
  );
}
