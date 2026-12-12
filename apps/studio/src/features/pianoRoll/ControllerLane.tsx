import { useCallback, useMemo, useRef } from 'react';
import type { MidiControlPoint, MidiControlType } from '@cts/project-model';
import {
  clearClipMidiControlLane,
  commitMidiControlPoint,
  removeMidiControlPoint,
} from '../../state/midiControlActions';

export const MIDI_CONTROL_LANE_META: Readonly<
  Record<
    MidiControlType,
    Readonly<{ label: string; hint: string; formatValue: (v: number) => string }>
  >
> = {
  sustain: {
    label: 'ペダル (CC64)',
    hint: '音を響かせ続けます（上クリック=踏む / 下クリック=離す）',
    formatValue: (v) => (v >= 0.5 ? '踏む (ON)' : '離す (OFF)'),
  },
  pitchBend: {
    label: 'ピッチベンド',
    hint: '音の高さをなめらかに上下（±2半音）させます',
    formatValue: (v) => {
      const semi = v * 2;
      return `${semi >= 0 ? '+' : ''}${semi.toFixed(1)}半音`;
    },
  },
  modulation: {
    label: 'ビブラート (CC1)',
    hint: '音に心地よい揺れ（ビブラート）を加えます',
    formatValue: (v) => `${Math.round(v * 100)}%`,
  },
  expression: {
    label: '表情 (CC11)',
    hint: 'フレーズの強弱・抑揚をなめらかに変化させます',
    formatValue: (v) => `${Math.round(v * 100)}%`,
  },
};

function valueToY(control: MidiControlType, value: number, height: number): number {
  const pad = 6;
  const usable = Math.max(1, height - pad * 2);
  const norm = control === 'pitchBend' ? (value + 1) / 2 : value;
  return pad + (1 - Math.min(1, Math.max(0, norm))) * usable;
}

function yToValue(control: MidiControlType, offsetY: number, height: number): number {
  const pad = 6;
  const usable = Math.max(1, height - pad * 2);
  const norm = Math.min(1, Math.max(0, 1 - (offsetY - pad) / usable));
  if (control === 'sustain') return norm >= 0.5 ? 1 : 0;
  if (control === 'pitchBend') {
    const raw = norm * 2 - 1;
    return Math.abs(raw) < 0.08 ? 0 : Math.round(raw * 20) / 20;
  }
  return Math.round(norm * 20) / 20;
}

export function ControllerLane(props: {
  clipId: string;
  clipLengthBeats: number;
  control: MidiControlType;
  points: readonly MidiControlPoint[];
  ppb: number;
  snapBeats: number;
  width: number;
  height: number;
}) {
  const { clipId, clipLengthBeats, control, points, ppb, snapBeats, width, height } = props;
  const laneRef = useRef<HTMLDivElement | null>(null);
  const meta = MIDI_CONTROL_LANE_META[control];

  const lanePoints = useMemo(
    () =>
      points
        .filter((p) => p.control === control)
        .sort((a, b) => a.beat - b.beat || a.id.localeCompare(b.id)),
    [points, control],
  );

  const onLanePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!e.isPrimary || e.button !== 0) return;
      if ((e.target as HTMLElement).closest('button')) return;
      const rect = laneRef.current?.getBoundingClientRect();
      if (!rect) return;
      const x = Math.max(0, Math.min(width, e.clientX - rect.left));
      const rawBeat = x / ppb;
      const step = snapBeats > 0 ? snapBeats : 0.25;
      const beat = Math.min(
        clipLengthBeats,
        Math.max(0, Math.round(rawBeat / step) * step),
      );
      const value = yToValue(control, e.clientY - rect.top, height);
      commitMidiControlPoint(clipId, control, beat, value);
    },
    [clipId, clipLengthBeats, control, height, ppb, snapBeats, width],
  );

  const polylinePoints = useMemo(() => {
    if (lanePoints.length === 0) return '';
    if (control === 'sustain') {
      const coords: string[] = [];
      for (let i = 0; i < lanePoints.length; i += 1) {
        const pt = lanePoints[i]!;
        const x = pt.beat * ppb;
        const y = valueToY(control, pt.value, height);
        if (i > 0) {
          const prevY = valueToY(control, lanePoints[i - 1]!.value, height);
          coords.push(`${x},${prevY}`);
        }
        coords.push(`${x},${y}`);
      }
      const last = lanePoints[lanePoints.length - 1]!;
      coords.push(`${width},${valueToY(control, last.value, height)}`);
      return coords.join(' ');
    }
    return lanePoints
      .map((pt) => `${pt.beat * ppb},${valueToY(control, pt.value, height)}`)
      .join(' ');
  }, [control, height, lanePoints, ppb, width]);

  return (
    <div className="pr__cc-wrap">
      <div
        ref={laneRef}
        className="pr__cc-lane"
        style={{ width, height }}
        onPointerDown={onLanePointerDown}
        role="region"
        aria-label={`${meta.label} コントローラーレーン`}
        title={meta.hint}
      >
        <svg className="pr__cc-svg" width={width} height={height} aria-hidden="true">
          {control === 'pitchBend' ? (
            <line
              x1={0}
              y1={height / 2}
              x2={width}
              y2={height / 2}
              className="pr__cc-zero"
            />
          ) : null}
          {polylinePoints ? (
            <polyline points={polylinePoints} className="pr__cc-line" />
          ) : null}
        </svg>
        {lanePoints.map((pt) => {
          const x = pt.beat * ppb;
          const y = valueToY(control, pt.value, height);
          return (
            <button
              key={pt.id}
              type="button"
              className="pr__cc-point"
              style={{ left: x, top: y }}
              title={`${meta.label}: ${pt.beat + 1}拍目 / ${meta.formatValue(pt.value)}（クリックで削除）`}
              aria-label={`${meta.label} ${pt.beat + 1}拍目 ${meta.formatValue(pt.value)} を削除`}
              onClick={(ev) => {
                ev.stopPropagation();
                removeMidiControlPoint(clipId, pt.id);
              }}
            />
          );
        })}
        {lanePoints.length === 0 ? (
          <span className="pr__cc-empty" aria-hidden="true">
            {meta.hint}
          </span>
        ) : null}
      </div>
      {lanePoints.length > 0 ? (
        <button
          type="button"
          className="pr__cc-clear"
          onClick={() => clearClipMidiControlLane(clipId, control)}
          title={`${meta.label} をすべて消去`}
        >
          クリア
        </button>
      ) : null}
    </div>
  );
}
