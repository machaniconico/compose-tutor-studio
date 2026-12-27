import { useMemo } from 'react';
import {
  buildClipIndex,
  resolveClipContent,
  type Project,
  type ScaleName,
} from '@cts/project-model';
import { midiPitchToMusicXml } from '../export/exportMusicXml';

const STEP_INDEX: Readonly<Record<string, number>> = {
  C: 0, D: 1, E: 2, F: 3, G: 4, A: 5, B: 6,
};

const SCALE_PRINT_LABELS: Readonly<Record<ScaleName, string>> = {
  major: '長調',
  naturalMinor: '短調',
  harmonicMinor: 'ハーモニック短調',
  melodicMinor: 'メロディック短調',
  majorPentatonic: 'メジャーペンタトニック',
  minorPentatonic: 'マイナーペンタトニック',
  blues: 'ブルース',
};

/** Diatonic staff step relative to C4 (middle C = 0). */
function diatonicStepFromC4(pitch: number): number {
  const { step, octave } = midiPitchToMusicXml(pitch);
  return (octave - 4) * 7 + (STEP_INDEX[step] ?? 0);
}

export type ScoreViewProps = Readonly<{
  project: Project;
  trackId?: string;
  onExportMusicXml?: () => void;
  onPrintScore?: () => void;
}>;

/**
 * Read-only SVG Treble Staff Score View (lazy-loaded).
 * Visualizes a MIDI track on a 5-line musical staff with barlines and MusicXML export.
 */
export function ScoreView({ project, trackId, onExportMusicXml, onPrintScore }: ScoreViewProps) {
  // ドラムやマスターを指定された場合も、最初の楽器トラックを表示する。
  const track =
    project.tracks.find((t) => t.id === trackId && t.type === 'instrument') ??
    project.tracks.find((t) => t.type === 'instrument');

  const notes = useMemo(() => {
    if (!track) return [];
    const clipIndex = buildClipIndex(project);
    const out: Array<{ id: string; startBeat: number; pitch: number; alter: number; step: number }> = [];
    for (const raw of track.clips) {
      const clip = resolveClipContent(project, raw, clipIndex);
      if (!clip || clip.type !== 'midi' || !clip.notes) continue;
      for (const n of clip.notes) {
        const spelled = midiPitchToMusicXml(n.pitch);
        out.push({
          id: `${clip.id}:${n.id}`,
          startBeat: clip.startBeat + n.startBeat,
          pitch: n.pitch,
          alter: spelled.alter,
          step: diatonicStepFromC4(n.pitch),
        });
      }
    }
    return out;
  }, [project, track]);

  const pxPerBeat = 36;
  const width = Math.max(320, Math.ceil(project.lengthBeats * pxPerBeat) + 48);
  const height = 140;
  // Bottom treble staff line (E4, diatonic step = 2) at y = 96; each staff step = 5px
  const e4Y = 96;
  const stepPx = 5;
  const yForStep = (step: number) => e4Y - (step - 2) * stepPx;

  const requestPrint = () => {
    if (onPrintScore) {
      onPrintScore();
      return;
    }
    if (typeof window === 'undefined') return;
    try {
      if (typeof window.print === 'function') window.print();
    } catch {
      return;
    }
  };

  return (
    <section className="score-view" aria-label="五線譜ビュー">
      {track ? (
        <header className="score-view__print-header">
          <p className="score-view__print-title">{project.title.trim() || '無題の曲'}</p>
          <dl className="score-view__print-meta">
            <div>
              <dt>トラック</dt>
              <dd>{track.name}</dd>
            </div>
            <div>
              <dt>テンポ</dt>
              <dd>{project.bpm} BPM</dd>
            </div>
            <div>
              <dt>拍子</dt>
              <dd>
                {project.timeSignature[0]}/{project.timeSignature[1]}
              </dd>
            </div>
            <div>
              <dt>キー</dt>
              <dd>{`${project.key} ${SCALE_PRINT_LABELS[project.scale]}`}</dd>
            </div>
          </dl>
        </header>
      ) : null}
      <div className="score-view__header">
        <span>{track ? `${track.name} の五線譜` : '五線譜'}</span>
        {track ? (
          <div className="score-view__actions">
            {onExportMusicXml ? (
              <button type="button" onClick={onExportMusicXml}>
                MusicXML 書き出し
              </button>
            ) : null}
            <button
              type="button"
              className="score-view__print-button"
              onClick={requestPrint}
            >
              楽譜を印刷
            </button>
          </div>
        ) : null}
      </div>
      {track ? null : (
        <p className="empty-hint">楽器トラックを追加すると、ここに五線譜が表示されます。</p>
      )}
      <div className="score-view__scroll">
        <svg
          width={width}
          height={height}
          viewBox={`0 0 ${width} ${height}`}
          role="img"
          aria-label="五線譜ノート表示"
        >
          {[0, 2, 4, 6, 8].map((offset) => {
            const y = e4Y - offset * stepPx;
            return (
              <line
                key={offset}
                x1={16}
                y1={y}
                x2={width - 16}
                y2={y}
                stroke="currentColor"
                strokeOpacity={0.35}
                strokeWidth={1}
              />
            );
          })}
          {notes.map((n) => {
            const cx = 32 + n.startBeat * pxPerBeat;
            const cy = Math.max(12, Math.min(height - 12, yForStep(n.step)));
            return (
              <g key={n.id}>
                {n.alter > 0 ? (
                  <text x={cx - 12} y={cy + 4} fontSize={11} fill="currentColor">
                    ♯
                  </text>
                ) : null}
                <ellipse cx={cx} cy={cy} rx={5.5} ry={4} fill="currentColor" />
              </g>
            );
          })}
        </svg>
      </div>
    </section>
  );
}

export default ScoreView;
