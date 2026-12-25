import { useMemo, useRef, useState } from 'react';
import { useStore } from '../../state/store';
import type {
  Clip,
  DrumEvent,
  DrumGrooveSettings,
  DrumLane,
  Track,
} from '@cts/project-model';
import {
  beatToBarPosition,
  clipContentOwnerId,
  compileDrumStepProjector,
  compileMusicalTime,
  projectDrumStep,
  resolveClipContent,
  type MusicalTimeIndex,
} from '@cts/project-model';
import { DRUM_PATTERNS, applyDrumPattern, setDrumStepVelocity } from '../../state/editorActions';
import { publishAppEvent } from '../../state/appEvents';
import { useRangeTransaction } from '../common/useRangeTransaction';
import { DRUM_STEPS_PER_BAR_CHOICES, setDrumStepsPerBar } from '../../state/grooveActions';
import { pushToast } from '../../state/tutorialBridgeStore';
import { uid } from '../../state/ids';
import { activeDrumStepInBar, copyDrumBarEvents } from './drumGridHelpers';
import './drumGridPolish.css';

/** Six lanes shown top-to-bottom, with Japanese labels. */
const LANES: { lane: DrumLane; label: string }[] = [
  { lane: 'kick', label: 'キック' },
  { lane: 'snare', label: 'スネア' },
  { lane: 'closedHat', label: 'ハイハット(閉)' },
  { lane: 'openHat', label: 'ハイハット(開)' },
  { lane: 'clap', label: 'クラップ' },
  { lane: 'perc', label: 'パーカッション' },
];

/** Velocity cycle for repeated clicks: strong -> medium -> soft -> off. */
const VELOCITY_CYCLE = [100, 70, 40, 0] as const;

type DrumEventWithGroove = DrumEvent;
type DrumClipWithGroove = Clip;

type SelectedStep = {
  lane: DrumLane;
  stepIndex: number;
};

const DEFAULT_GROOVE: DrumGrooveSettings = {
  swing: 0,
  probability: 1,
  humanizeVelocity: 0,
  seed: 1,
};

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function readGroove(clip: Clip | null): DrumGrooveSettings {
  const raw = clip ? (clip as DrumClipWithGroove).drumGroove : undefined;
  return {
    swing: clamp(raw?.swing ?? DEFAULT_GROOVE.swing, 0, 1),
    probability: clamp(raw?.probability ?? DEFAULT_GROOVE.probability, 0, 1),
    humanizeVelocity: Math.round(clamp(raw?.humanizeVelocity ?? DEFAULT_GROOVE.humanizeVelocity, 0, 127)),
    seed: Math.max(1, Math.trunc(raw?.seed ?? DEFAULT_GROOVE.seed)),
  };
}

function eventProbability(event: DrumEventWithGroove, fallback: number): number {
  return clamp(event.probability ?? fallback, 0, 1);
}

function nextVelocity(current: number | null): number {
  if (current === null) return VELOCITY_CYCLE[0];
  // find the closest level and advance to the next in the cycle
  const idx = VELOCITY_CYCLE.findIndex((v) => v !== 0 && Math.abs(v - current) <= 15);
  const safeIdx = idx >= 0 ? idx : 0;
  return VELOCITY_CYCLE[(safeIdx + 1) % VELOCITY_CYCLE.length] ?? 0;
}

/** Intensity class for a velocity, used to shade the cell. */
function velocityClass(velocity: number): string {
  if (velocity >= 90) return ' is-strong';
  if (velocity >= 60) return ' is-medium';
  return ' is-soft';
}

/** Find the drum clip (selected one, else first). */
export function findDrumClip(
  tracks: readonly Track[],
  selectedClipId: string | null,
): Clip | null {
  if (selectedClipId) {
    for (const track of tracks) {
      if (track.type !== 'drum') continue;
      const selected = track.clips.find(
        (clip) => clip.id === selectedClipId && clip.type === 'drum',
      );
      if (selected) return selected;
    }
  }
  for (const track of tracks) {
    if (track.type !== 'drum') continue;
    const first = track.clips.find((clip) => clip.type === 'drum');
    if (first) return first;
  }
  return null;
}

export type DrumClipBarLayout = Readonly<{
  /** Zero-based bar within the clip. */
  barIndex: number;
  /** Quarter-note beats elapsed from the clip start. */
  startBeatInClip: number;
  /** Quarter-note beat span selected at this local bar's absolute start. */
  beatsInBar: number;
  timeSignature: readonly [number, number];
}>;

/**
 * Build clip-local bars using the signature active at each local bar start.
 * This mirrors drum playback while allowing the clip to cross signature-map
 * changes. A final partial bar remains visible so its persisted steps are
 * editable.
 */
export function drumClipBarLayouts(
  clipStartBeat: number,
  lengthBeats: number,
  musicalTime: MusicalTimeIndex,
): DrumClipBarLayout[] {
  const layouts: DrumClipBarLayout[] = [];
  const drumProjector = compileDrumStepProjector(1, clipStartBeat, musicalTime);
  let startBeatInClip = 0;

  do {
    // With one step per bar, stepIndex is the clip-local bar index. Using the
    // shared projector keeps UI reachability identical to validation/playback.
    const timing = projectDrumStep(drumProjector, layouts.length);
    startBeatInClip = timing.beat - clipStartBeat;
    const timeSignature = beatToBarPosition(
      musicalTime,
      timing.beat,
    ).timeSignature;
    layouts.push({
      barIndex: layouts.length,
      startBeatInClip,
      beatsInBar: timing.beatsPerBar,
      timeSignature,
    });
    startBeatInClip += timing.beatsPerBar;
  } while (startBeatInClip < lengthBeats);

  return layouts;
}

/** Include a final partial local bar so every persisted drum step stays reachable. */
export function drumClipBarCount(
  clipStartBeat: number,
  lengthBeats: number,
  musicalTime: MusicalTimeIndex,
): number {
  return drumClipBarLayouts(clipStartBeat, lengthBeats, musicalTime).length;
}

/** Match project validation: a drum step is editable only before the clip end. */
export function isDrumStepWithinClip(
  stepIndex: number,
  stepsPerBar: number,
  barLayouts: readonly DrumClipBarLayout[],
  lengthBeats: number,
): boolean {
  if (
    !Number.isSafeInteger(stepIndex)
    || stepIndex < 0
    || !Number.isSafeInteger(stepsPerBar)
    || stepsPerBar <= 0
    || !Number.isFinite(lengthBeats)
  ) {
    return false;
  }
  const barIndex = Math.floor(stepIndex / stepsPerBar);
  const bar = barLayouts[barIndex];
  if (!bar) return false;
  const stepInBar = stepIndex - barIndex * stepsPerBar;
  return bar.startBeatInClip + stepInBar * (bar.beatsInBar / stepsPerBar) < lengthBeats;
}

/** Last enabled zero-based cell in one visible bar, including partial final bars. */
export function lastDrumStepInBar(
  barIndex: number,
  stepsPerBar: number,
  barLayouts: readonly DrumClipBarLayout[],
  lengthBeats: number,
): number {
  if (!Number.isSafeInteger(barIndex) || barIndex < 0) return 0;
  let last = 0;
  for (let stepInBar = 0; stepInBar < stepsPerBar; stepInBar += 1) {
    if (
      isDrumStepWithinClip(
        barIndex * stepsPerBar + stepInBar,
        stepsPerBar,
        barLayouts,
        lengthBeats,
      )
    ) {
      last = stepInBar;
    }
  }
  return last;
}

/** Mark the grid cell nearest each notated beat boundary. */
export function isDrumBeatStart(
  stepInBar: number,
  stepsPerBar: number,
  numerator: number,
): boolean {
  if (
    !Number.isSafeInteger(stepInBar)
    || !Number.isSafeInteger(stepsPerBar)
    || !Number.isSafeInteger(numerator)
    || stepInBar < 0
    || stepsPerBar <= 0
    || numerator <= 0
  ) {
    return false;
  }
  for (let beat = 0; beat < numerator; beat += 1) {
    if (Math.round(beat * (stepsPerBar / numerator)) === stepInBar) return true;
  }
  return false;
}

/**
 * Step sequencer. Repeated clicks cycle a step through three velocity levels
 * then off. Pattern template buttons fill the clip, and a bar selector scopes
 * the grid when the clip spans multiple bars.
 */
export function DrumGrid() {
  const project = useStore((s) => s.project);
  const transportPhase = useStore((s) => s.transport.phase);
  const positionBeat = useStore((s) => s.transport.positionBeat);
  const tracks = project.tracks;
  const selectedClipId = useStore((s) => s.editor.selectedClipId);
  const applyProjectChange = useStore((s) => s.applyProjectChange);
  const recordingBusy = useStore((s) => s.audioRecordingOperationId !== null);
  const selectedTrackId = useStore((s) => s.editor.selectedTrackId);
  const rangeTransaction = useRangeTransaction(`${selectedTrackId ?? ''}:${selectedClipId ?? ''}`);
  const [stepsNotice, setStepsNotice] = useState('');

  const [bar, setBar] = useState(0);
  const [selectedStep, setSelectedStep] = useState<SelectedStep | null>(null);
  const [focusedCell, setFocusedCell] = useState<{ lane: DrumLane; stepInBar: number }>({
    lane: LANES[0]?.lane ?? 'kick',
    stepInBar: 0,
  });
  const cellRefs = useRef(new Map<string, HTMLButtonElement>());

  const instance = findDrumClip(tracks, selectedClipId);
  const clip = instance ? resolveClipContent(project, instance) : null;
  const musicalTime = useMemo(
    () => compileMusicalTime({
      lengthBeats: project.lengthBeats,
      tempoMap: project.tempoMap,
      timeSignatureMap: project.timeSignatureMap,
    }),
    [project.lengthBeats, project.tempoMap, project.timeSignatureMap],
  );
  const barLayouts = useMemo(
    () => clip
      ? drumClipBarLayouts(clip.startBeat, clip.lengthBeats, musicalTime)
      : [],
    [clip?.startBeat, clip?.lengthBeats, musicalTime],
  );
  const groove = readGroove(clip);
  const stepsPerBar = clip?.stepsPerBar ?? 16;
  const events = ((clip as DrumClipWithGroove | null)?.drumEvents ?? []) as DrumEventWithGroove[];

  if (!clip) {
    return <div className="empty-hint">ドラムクリップがありません。</div>;
  }

  const totalBars = barLayouts.length;
  const activeBar = Math.min(bar, totalBars - 1);
  const activeBarLayout = barLayouts[activeBar] ?? barLayouts[0];
  if (!activeBarLayout) {
    return <div className="empty-hint">ドラムクリップの拍子を読み込めません。</div>;
  }
  const playingStepInBar = activeDrumStepInBar({
    transportPhase,
    positionBeat,
    clipStartBeat: clip.startBeat,
    barStartBeat: activeBarLayout.startBeatInClip,
    barLengthBeats: activeBarLayout.beatsInBar,
    stepsPerBar,
  });
  const barOffset = activeBar * stepsPerBar;
  const lastEnabledStep = lastDrumStepInBar(
    activeBar,
    stepsPerBar,
    barLayouts,
    clip.lengthBeats,
  );
  const focusedStepInBar = Math.min(focusedCell.stepInBar, lastEnabledStep);

  const moveCellFocus = (laneIndex: number, stepInBar: number): void => {
    const lane = LANES[Math.max(0, Math.min(LANES.length - 1, laneIndex))]?.lane;
    if (!lane) return;
    const boundedStep = Math.max(0, Math.min(lastEnabledStep, stepInBar));
    setFocusedCell({ lane, stepInBar: boundedStep });
    cellRefs.current.get(`${lane}:${boundedStep}`)?.focus();
  };

  const byKey = new Map<string, DrumEvent>();
  for (const e of events) byKey.set(`${e.lane}:${e.stepIndex}`, e);
  const selectedEvent =
    selectedStep === null
      ? undefined
      : (byKey.get(`${selectedStep.lane}:${selectedStep.stepIndex}`) as DrumEventWithGroove | undefined);
  const selectedLaneLabel = LANES.find((lane) => lane.lane === selectedStep?.lane)?.label;

  const ownerTrackId =
    tracks.find((track) => track.clips.some((c) => c.id === clip.id))?.id ?? '';

  const updateGroove = (patch: Partial<DrumGrooveSettings>): void => {
    const committed = applyProjectChange((currentProject) => {
      const ownerId = clipContentOwnerId(currentProject, clip.id);
      if (!ownerId) return currentProject;
      return {
        ...currentProject,
        tracks: currentProject.tracks.map((track) => ({
          ...track,
          clips: track.clips.map((candidate) => {
            if (candidate.id !== ownerId) return candidate;
            const nextClip: DrumClipWithGroove = {
              ...(candidate as DrumClipWithGroove),
              drumGroove: { ...readGroove(candidate), ...patch },
            };
            return nextClip;
          }),
        })),
      };
    });
    if (!committed) return;
    const committedProject = useStore.getState().project;
    const committedInstance = committedProject.tracks
      .flatMap((track) => track.clips)
      .find((candidate) => candidate.id === clip.id);
    const merged = committedInstance
      ? readGroove(resolveClipContent(committedProject, committedInstance) ?? committedInstance)
      : { ...groove, ...patch };
    publishAppEvent({
      type: 'drum.grooveChanged',
      payload: {
        trackId: ownerTrackId,
        swing: merged.swing,
        probability: merged.probability,
        humanizeVelocity: merged.humanizeVelocity,
      },
    });
  };

  const updateSelectedProbability = (probability: number): void => {
    if (!selectedStep) return;
    applyProjectChange((currentProject) => {
      const ownerId = clipContentOwnerId(currentProject, clip.id);
      if (!ownerId) return currentProject;
      return {
        ...currentProject,
        tracks: currentProject.tracks.map((track) => ({
          ...track,
          clips: track.clips.map((candidate) => {
            if (candidate.id !== ownerId) return candidate;
            const nextEvents = ((candidate as DrumClipWithGroove).drumEvents ?? []).map((event) => {
              if (event.lane !== selectedStep.lane || event.stepIndex !== selectedStep.stepIndex) {
                return event;
              }
              const nextEvent: DrumEventWithGroove = {
                ...event,
                probability: clamp(probability, 0, 1),
              };
              return nextEvent;
            });
            const nextClip: DrumClipWithGroove = {
              ...(candidate as DrumClipWithGroove),
              drumEvents: nextEvents,
            };
            return nextClip;
          }),
        })),
      };
    });
  };

  return (
    <div className="drums">
      <div className="drums__toolbar">
        <div className="drums__patterns">
          <span className="drums__patterns-label">パターン</span>
          {DRUM_PATTERNS.map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => {
                const ok = window.confirm(
                  `「${p.name}」のパターンでドラムを置き換えます。よろしいですか？`,
                );
                if (!ok) return;
                applyDrumPattern(clip.id, p.id);
              }}
            >
              {p.name}
            </button>
          ))}
        </div>

        {totalBars > 1 ? (
          <div className="drums__bars" role="group" aria-label="小節切替">
            <span className="drums__bars-label">小節</span>
            {Array.from({ length: totalBars }, (_, b) => (
              <button
                key={b}
                type="button"
                className={b === activeBar ? 'is-active' : ''}
                aria-pressed={b === activeBar}
                onClick={() => setBar(b)}
              >
                {b + 1}
              </button>
            ))}
            <button
              type="button"
              className="drums__copy-bar"
              disabled={recordingBusy || activeBar + 1 >= totalBars}
              title="表示中の小節パターンを次の小節へコピーします（元に戻すで取り消せます）"
              onClick={() => {
                const targetBar = activeBar + 1;
                if (targetBar >= totalBars) return;
                const committed = applyProjectChange((currentProject) => {
                  const ownerId = clipContentOwnerId(currentProject, clip.id);
                  return {
                    ...currentProject,
                    tracks: currentProject.tracks.map((track) => ({
                      ...track,
                      clips: track.clips.map((c) =>
                        c.id === ownerId
                          ? {
                              ...c,
                              drumEvents: copyDrumBarEvents(
                                c.drumEvents ?? [],
                                activeBar,
                                targetBar,
                                stepsPerBar,
                                () => uid('de'),
                              ),
                            }
                          : c,
                      ),
                    })),
                  };
                });
                if (committed) {
                  setBar(targetBar);
                  pushToast(
                    `${activeBar + 1}小節目のパターンを${targetBar + 1}小節目へコピーしました（元に戻すで取り消せます）。`,
                    'success',
                  );
                }
              }}
            >
              次の小節へコピー
            </button>
          </div>
        ) : null}

        <div className="drums__groove" role="group" aria-label="グルーヴ設定">
          <label>
            1小節のステップ数
            <select
              value={DRUM_STEPS_PER_BAR_CHOICES.some((choice) => choice === stepsPerBar) ? stepsPerBar : ''}
              aria-label="1小節のステップ数"
              disabled={recordingBusy}
              onChange={(event) => {
                const result = setDrumStepsPerBar(clip.id, Number(event.currentTarget.value));
                setStepsNotice(
                  !result.ok
                    ? result.reason
                    : result.changed === 0
                      ? ''
                      : `ステップ数を切り替えました。${result.moved ?? 0}個の音を近い位置へ移し、${result.merged ?? 0}個を1つにまとめました。元に戻すで取り消せます。`,
                );
              }}
            >
              {DRUM_STEPS_PER_BAR_CHOICES.some((choice) => choice === stepsPerBar) ? null : (
                <option value="" disabled>{stepsPerBar}</option>
              )}
              {DRUM_STEPS_PER_BAR_CHOICES.map((choice) => (
                <option key={choice} value={choice}>{choice}ステップ</option>
              ))}
            </select>
          </label>
          {stepsNotice ? <small role="status">{stepsNotice}</small> : null}
          <label>
            スイング
            <input
              type="range"
              min="0"
              max="1"
              step="0.01"
              value={groove.swing}
              {...rangeTransaction.props}
              onChange={rangeTransaction.guard((event) => updateGroove({ swing: Number(event.currentTarget.value) }))}
            />
            <span>{Math.round(groove.swing * 100)}%</span>
          </label>
          <label>
            全体の確率
            <input
              type="range"
              min="0"
              max="1"
              step="0.01"
              value={groove.probability}
              {...rangeTransaction.props}
              onChange={rangeTransaction.guard((event) => updateGroove({ probability: Number(event.currentTarget.value) }))}
            />
            <span>{Math.round(groove.probability * 100)}%</span>
          </label>
          <label>
            強さのゆらぎ
            <input
              type="range"
              min="0"
              max="127"
              step="1"
              value={groove.humanizeVelocity}
              {...rangeTransaction.props}
              onChange={rangeTransaction.guard((event) =>
                updateGroove({ humanizeVelocity: Number(event.currentTarget.value) }))}
            />
            <span>±{groove.humanizeVelocity}</span>
          </label>
          <label>
            乱数シード
            <input
              type="number"
              min="1"
              max="999999"
              value={groove.seed}
              onChange={(event) => updateGroove({ seed: Number(event.currentTarget.value) })}
            />
          </label>
        </div>
      </div>

      <div
        className="drum-grid"
        data-lesson-target="drum-grid"
        role="grid"
        aria-label={`ドラムステップ、小節 ${activeBar + 1} / ${totalBars}`}
        aria-describedby="drum-grid-keyboard-help"
        aria-rowcount={LANES.length}
        aria-colcount={stepsPerBar + 1}
        style={{ ['--steps' as string]: String(stepsPerBar) }}
      >
        {LANES.map(({ lane, label }, laneIndex) => (
          <div className="drum-grid__row" role="row" aria-rowindex={laneIndex + 1} key={lane}>
            <span className="drum-grid__lane-label" role="rowheader" aria-colindex={1}>
              {label}
            </span>
            {Array.from({ length: stepsPerBar }, (_, stepInBar) => {
              const stepIndex = barOffset + stepInBar;
              const isWithinClip = isDrumStepWithinClip(
                stepIndex,
                stepsPerBar,
                barLayouts,
                clip.lengthBeats,
              );
              const event = byKey.get(`${lane}:${stepIndex}`) as DrumEventWithGroove | undefined;
              const isOn = event !== undefined;
              const isBeatStart = isDrumBeatStart(
                stepInBar,
                stepsPerBar,
                activeBarLayout.timeSignature[0],
              );
              const shade = isOn ? velocityClass(event.velocity) : '';
              const probability = event ? eventProbability(event, groove.probability) : null;
              return (
                <span
                  className="drum-grid__cell"
                  role="gridcell"
                  aria-colindex={stepInBar + 2}
                  key={stepInBar}
                >
                  <button
                    type="button"
                    ref={(button) => {
                      const key = `${lane}:${stepInBar}`;
                      if (button) cellRefs.current.set(key, button);
                      else cellRefs.current.delete(key);
                    }}
                    className={`drum-cell${isOn ? ' is-on' : ''}${shade}${isBeatStart ? ' is-beat-start' : ''}${stepInBar === playingStepInBar ? ' is-playing-step' : ''}`}
                    disabled={!isWithinClip}
                    tabIndex={
                      isWithinClip &&
                      focusedCell.lane === lane &&
                      focusedStepInBar === stepInBar
                        ? 0
                        : -1
                    }
                    aria-pressed={isOn}
                    aria-label={`小節 ${activeBar + 1}、${label} ステップ ${stepInBar + 1}${
                      !isWithinClip
                        ? ' クリップ範囲外'
                        : isOn
                        ? ` 強さ ${event.velocity} 確率 ${Math.round((probability ?? 1) * 100)}%`
                        : ''
                    }`}
                    title={
                      !isWithinClip
                        ? `小節 ${activeBar + 1}、${label} ${stepInBar + 1}: クリップ範囲外`
                        : isOn
                        ? `小節 ${activeBar + 1}、${label} ${stepInBar + 1}: 強さ ${event.velocity} / 確率 ${Math.round(
                            (probability ?? 1) * 100,
                          )}%`
                        : `小節 ${activeBar + 1}、${label} ${stepInBar + 1}`
                    }
                    onClick={() => {
                      const committed = setDrumStepVelocity(
                        clip.id,
                        lane,
                        stepIndex,
                        nextVelocity(event?.velocity ?? null),
                      );
                      if (committed) setSelectedStep({ lane, stepIndex });
                    }}
                    onFocus={() => setFocusedCell({ lane, stepInBar })}
                    onKeyDown={(event) => {
                      let nextLane = laneIndex;
                      let nextStep = stepInBar;
                      switch (event.key) {
                        case 'ArrowLeft':
                          nextStep -= 1;
                          break;
                        case 'ArrowRight':
                          nextStep += 1;
                          break;
                        case 'ArrowUp':
                          nextLane -= 1;
                          break;
                        case 'ArrowDown':
                          nextLane += 1;
                          break;
                        case 'Home':
                          nextStep = 0;
                          break;
                        case 'End':
                          nextStep = lastEnabledStep;
                          break;
                        default:
                          return;
                      }
                      event.preventDefault();
                      moveCellFocus(nextLane, nextStep);
                    }}
                  />
                </span>
              );
            })}
          </div>
        ))}
      </div>
      <div className="drums__step-probability">
        {selectedEvent && selectedStep ? (
          <label>
            選択ステップの確率（{selectedLaneLabel} ステップ {selectedStep.stepIndex + 1}）
            <input
              type="range"
              min="0"
              max="1"
              step="0.01"
              value={eventProbability(selectedEvent, groove.probability)}
              {...rangeTransaction.props}
              onChange={rangeTransaction.guard((event) => updateSelectedProbability(Number(event.currentTarget.value)))}
            />
            <span>{Math.round(eventProbability(selectedEvent, groove.probability) * 100)}%</span>
          </label>
        ) : (
          <span>セルを選ぶと、その音だけの発音確率を調整できます。</span>
        )}
      </div>
      <p id="drum-grid-keyboard-help" className="drums__hint">
        矢印キーでセルを移動し、Home / Endで小節の先頭 / 末尾へ移動できます。EnterまたはSpaceで 強 → 中 → 弱 → オフ と切り替わります。
      </p>
    </div>
  );
}
