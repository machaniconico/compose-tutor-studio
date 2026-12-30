import { NoteExpressionSection } from './NoteExpressionSection';
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import '../common/emptyState.css';
import { useStore } from '../../state/store';
import { previewNote } from '../../audio/livePreview';
import {
  MIN_EVENT_DURATION_BEATS,
  PPQ,
  barToBeatAt,
  beatToBarPosition,
  compileMusicalTime,
  resolveClipContent,
  type Clip,
  type MidiControlPoint,
  type MidiControlType,
  type MusicalTimeIndex,
  type NoteEvent,
  type Project,
} from '@cts/project-model';
import { midiToNoteName } from '@cts/theory-engine';
import { pxPerBeat } from '../timeline';
import { isAnyDialogOpen } from '../common/dialogState';
import { canHandleShortcut, matchShortcut } from '../common/keymap';
import { FeatureHint } from '../common/FeatureHint';
import { useScaleInfo } from './useScaleInfo';
import { ChordToneDots } from './ChordToneDots';
import { notifyTimelineScroll, registerTimelineScrollPeer } from '../timelineScrollSync';
import { collectGhostNotes } from './ghostNotes';
import { classifyNote, noteColorLabel } from './noteColor';
import {
  describePianoRollHoverCell,
  isNoteSoundingAtBeat,
} from './hoverGuide';
import {
  GRID_SNAP_OPTIONS,
  GRID_SNAP_LABELS,
  addGridBeats,
  beatDifference,
  cursorEndStart,
  PIANO_HIGH_MIDI,
  PIANO_LOW_MIDI,
  beatToX,
  clampPitch,
  normalizeRect,
  rectsOverlap,
  snapBeat,
  snapPitchToPitchClasses,
  xToBeat,
  yToPitch,
} from './gridMath';
import {
  commitNoteUpdates,
  duplicateNotesAt,
  quantizeNotesWithReport,
  removeNotes,
} from '../../state/editorActions';
import { NoteGroovePopover } from './NoteGroovePopover';
import { ControllerLane, MIDI_CONTROL_LANE_META } from './ControllerLane';
import {
  CONTROLLER_LANE_BOUNDS,
  PANEL_RESIZE_STEP,
  usePanelLayout,
} from '../common/usePanelLayout';
import { noteExceedsRepeatLimitReason } from '../../state/repeatClipLimit';
import { clearRecentPerformance } from '../../state/retrospectiveCapture';
import { stepInputBack, stepInputPlay, stepInputRest, stopStepInput, useStepInput } from '../../state/stepInput';
import {
  FIT_TO_SCALE_HELP,
  copySelectedNotes,
  cutSelectedNotes,
  fitSelectedNotesToScale,
  pasteClipboardNotes,
  transposeSelectedNotes,
  type NoteEditResult,
  type TransposeAmount,
} from '../../state/noteEditActions';
import { getNoteClipboard, useNoteClipboard } from '../../state/noteClipboard';
import { nudgeSelectedNotes } from '../../state/noteToolActions';
import { IconCut, IconPaste, IconPasteInPlace } from '../common/Icons';

/** 矢印キーで動かす半音の数(↑↓ = 1 半音、Shift+↑↓ = 1 オクターブ)。 */
const ARROW_SEMITONES: Readonly<Record<string, number>> = {
  transposeUpSemitone: 1,
  transposeDownSemitone: -1,
  transposeUpOctave: 12,
  transposeDownOctave: -12,
};

const PIANO_ROLL_HINT =
  'ダブルクリックでノート追加 / ドラッグで移動（Shiftで自由位置）/ 右端で長さ変更 / '
  + 'Alt+ドラッグで複製 / Tabでノートへ移動 / 矢印キーで編集 / Delete=削除 / '
  + 'Ctrl+C・X・V(MacはCmd)でコピー・切り取り・貼り付け / '
  + '鍵盤の点はいまのコードの音（●ルート ○そのほか）';
const FINE_ROW_HEIGHT = 16;
const COARSE_ROW_HEIGHT = 24;
const DEFAULT_VELOCITY = 100;
const DRAG_THRESHOLD_PX = 3;

/** Find a clip across all tracks. */
function findClip(project: Project, clipId: string | null): Clip | null {
  if (!clipId) return null;
  for (const track of project.tracks) {
    const clip = track.clips.find((c) => c.id === clipId);
    if (clip) return resolveClipContent(project, clip);
  }
  return null;
}

/** Visible MIDI rows, high pitch at the top. */
function buildRows(): number[] {
  const rows: number[] = [];
  for (let midi = PIANO_HIGH_MIDI; midi >= PIANO_LOW_MIDI; midi -= 1) rows.push(midi);
  return rows;
}

const BLACK_KEY_PCS = new Set([1, 3, 6, 8, 10]);

/** Project bar boundaries converted into the selected clip's local beat coordinates. */
export function pianoRollBarGuideBeats(
  musicalTime: MusicalTimeIndex,
  clipStartBeat: number,
  clipLengthBeats: number,
): number[] {
  if (
    !Number.isFinite(clipStartBeat)
    || clipStartBeat < 0
    || !Number.isFinite(clipLengthBeats)
    || clipLengthBeats <= 0
  ) {
    return [];
  }
  const clipEndBeat = Math.min(musicalTime.lengthBeats, clipStartBeat + clipLengthBeats);
  if (clipEndBeat <= clipStartBeat) return [];
  const firstBar = Math.max(0, beatToBarPosition(musicalTime, clipStartBeat).bar);
  const lastBar = Math.max(firstBar, beatToBarPosition(musicalTime, clipEndBeat).bar);
  const guides: number[] = [];
  for (let bar = firstBar; bar <= lastBar; bar += 1) {
    const localBeat = barToBeatAt(musicalTime, bar) - clipStartBeat;
    if (localBeat >= 0 && localBeat <= clipEndBeat - clipStartBeat) guides.push(localBeat);
  }
  return guides;
}

function coarsePointerMatches(): boolean {
  return typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(any-pointer: coarse)').matches;
}

function useCoarsePointer(): boolean {
  const [isCoarse, setIsCoarse] = useState(coarsePointerMatches);
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia('(any-pointer: coarse)');
    const update = () => setIsCoarse(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  return isCoarse;
}

type NoteDragState = {
  kind: 'move' | 'resize';
  pointerId: number;
  noteId: string;
  startX: number;
  startY: number;
  snapshot: NoteEvent[];
  duplicate: boolean;
  clipId: string;
  clipLengthBeats: number;
  ppb: number;
  gridSnap: number;
  rowHeight: number;
  scaleSnap: boolean;
  scalePcs: ReadonlySet<number>;
  selectionBefore: string[];
  deselectOnClick: boolean;
};

type MarqueeDragState = {
  kind: 'marquee';
  pointerId: number;
  originX: number;
  originY: number;
  shiftKey: boolean;
  selectionBefore: string[];
};

type DrawDragState = {
  kind: 'draw';
  pointerId: number;
  clipId: string;
  clipLengthBeats: number;
  startBeat: number;
  pitch: number;
  durationBeats: number;
  ppb: number;
  gridSnap: number;
};

type DragState = NoteDragState | MarqueeDragState | DrawDragState;

type NoteGesturePreview = {
  mode: 'replace' | 'duplicate';
  notes: NoteEvent[];
};

type KeyboardCursor = {
  startBeat: number;
  pitch: number;
};

type PendingKeyboardFocus =
  | { kind: 'note'; noteId: string }
  | { kind: 'grid' };

type NoteTranslation = {
  snapshot: readonly NoteEvent[];
  anchorId: string;
  requestedBeatDelta: number;
  requestedPitchDelta: number;
  clipLengthBeats: number;
  scaleSnap: boolean;
  scalePcs: ReadonlySet<number>;
  scaleBias?: 'nearest' | 'up' | 'down';
  /** 今のグリッド(三連符のときだけ整数 tick で足す)。 */
  gridSnap?: number;
};

function crossedDragThreshold(drag: NoteDragState, clientX: number, clientY: number): boolean {
  return Math.hypot(clientX - drag.startX, clientY - drag.startY) >= DRAG_THRESHOLD_PX;
}

function capturePointer(element: HTMLElement | null, pointerId: number): boolean {
  if (!element?.setPointerCapture) return false;
  try {
    element.setPointerCapture(pointerId);
    return true;
  } catch {
    return false;
  }
}

export function translateNoteGroup(args: NoteTranslation): NoteEvent[] {
  const { snapshot } = args;
  const anchor = snapshot.find((note) => note.id === args.anchorId) ?? snapshot[0];
  if (!anchor) return [];

  const minimumBeatDelta = Math.max(...snapshot.map((note) => -note.startBeat));
  const maximumBeatDelta = Math.min(
    ...snapshot.map(
      (note) => args.clipLengthBeats - note.durationBeats - note.startBeat,
    ),
  );
  const beatDelta = Math.max(
    minimumBeatDelta,
    Math.min(maximumBeatDelta, args.requestedBeatDelta),
  );

  const minimumPitchDelta = Math.max(
    ...snapshot.map((note) => PIANO_LOW_MIDI - note.pitch),
  );
  const maximumPitchDelta = Math.min(
    ...snapshot.map((note) => PIANO_HIGH_MIDI - note.pitch),
  );
  const pitchDelta = Math.max(
    minimumPitchDelta,
    Math.min(maximumPitchDelta, args.requestedPitchDelta),
  );

  return snapshot.map((source) => {
    let pitch = clampPitch(source.pitch + pitchDelta);
    if (args.scaleSnap) {
      const snappedPitch = snapPitchToPitchClasses(
        pitch,
        args.scalePcs,
        PIANO_LOW_MIDI,
        PIANO_HIGH_MIDI,
        args.scaleBias,
      );
      const snappedPc = ((snappedPitch % 12) + 12) % 12;
      pitch =
        args.scaleBias && args.scaleBias !== 'nearest' && !args.scalePcs.has(snappedPc)
          ? source.pitch
          : clampPitch(snappedPitch);
    }
    return {
      ...source,
      startBeat: addGridBeats(source.startBeat, beatDelta, args.gridSnap),
      pitch,
    };
  });
}

export function resizeNoteGroup(
  snapshot: readonly NoteEvent[],
  requestedDelta: number,
  clipLengthBeats: number,
  gridSnap?: number,
): NoteEvent[] {
  if (snapshot.length === 0) return [];
  const minimumDelta = Math.max(
    ...snapshot.map((note) => MIN_EVENT_DURATION_BEATS - note.durationBeats),
  );
  const maximumDelta = Math.min(
    ...snapshot.map(
      (note) => clipLengthBeats - note.startBeat - note.durationBeats,
    ),
  );
  const durationDelta = Math.max(
    minimumDelta,
    Math.min(maximumDelta, requestedDelta),
  );
  return snapshot.map((note) => ({
    ...note,
    durationBeats: addGridBeats(note.durationBeats, durationDelta, gridSnap),
  }));
}

function adjustNoteGroupVelocity(
  snapshot: readonly NoteEvent[],
  requestedDelta: number,
): NoteEvent[] {
  if (snapshot.length === 0) return [];
  const minimumDelta = Math.max(...snapshot.map((note) => 1 - note.velocity));
  const maximumDelta = Math.min(...snapshot.map((note) => 127 - note.velocity));
  const velocityDelta = Math.max(
    minimumDelta,
    Math.min(maximumDelta, requestedDelta),
  );
  return snapshot.map((note) => ({ ...note, velocity: note.velocity + velocityDelta }));
}

function displayBeat(value: number): string {
  return Number.isInteger(value)
    ? String(value)
    : value.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
}

function noteAccessibilityLabel(
  note: NoteEvent,
  isSelected: boolean,
  isInScale: boolean,
): string {
  return `${midiToNoteName(note.pitch)}。開始 ${displayBeat(note.startBeat + 1)} 拍目、長さ ${displayBeat(note.durationBeats)} 拍、強さ ${note.velocity}、${isInScale ? 'スケール内' : 'スケール外'}。${isSelected ? '選択中' : '未選択'}`;
}

export function buildNoteGesturePreview(
  drag: NoteDragState,
  pointer: { clientX: number; clientY: number; shiftKey: boolean },
): NoteGesturePreview {
  const { clientX, clientY, shiftKey } = pointer;
  const dx = clientX - drag.startX;

  if (drag.kind === 'resize') {
    const source = drag.snapshot.find((note) => note.id === drag.noteId);
    if (!source) return { mode: 'replace', notes: [] };
    const beatDelta = xToBeat(dx, drag.ppb);
    const remainingBeats = Math.max(
      MIN_EVENT_DURATION_BEATS,
      beatDifference(drag.clipLengthBeats, source.startBeat, drag.gridSnap),
    );
    let durationBeats = source.durationBeats + beatDelta;
    durationBeats = shiftKey
      ? Math.max(MIN_EVENT_DURATION_BEATS, durationBeats)
      : Math.max(
          MIN_EVENT_DURATION_BEATS,
          beatDifference(snapBeat(source.startBeat + durationBeats, drag.gridSnap), source.startBeat, drag.gridSnap),
        );
    durationBeats = Math.min(remainingBeats, durationBeats);
    return {
      mode: 'replace',
      notes: [{ ...source, durationBeats }],
    };
  }

  const anchor = drag.snapshot.find((note) => note.id === drag.noteId) ?? drag.snapshot[0];
  if (!anchor) return { mode: drag.duplicate ? 'duplicate' : 'replace', notes: [] };
  const rawBeatDelta = xToBeat(dx, drag.ppb);
  const requestedBeatDelta = shiftKey
    ? rawBeatDelta
    : beatDifference(snapBeat(anchor.startBeat + rawBeatDelta, drag.gridSnap), anchor.startBeat, drag.gridSnap);
  const requestedPitchDelta = -Math.round((clientY - drag.startY) / drag.rowHeight);
  const previewNotes = translateNoteGroup({
    snapshot: drag.snapshot,
    anchorId: drag.noteId,
    requestedBeatDelta,
    requestedPitchDelta,
    clipLengthBeats: drag.clipLengthBeats,
    scaleSnap: drag.scaleSnap,
    scalePcs: drag.scalePcs,
    gridSnap: drag.gridSnap,
    scaleBias:
      requestedPitchDelta > 0 ? 'up' : requestedPitchDelta < 0 ? 'down' : 'nearest',
  });
  const sourceById = new Map(drag.snapshot.map((note) => [note.id, note]));
  const movedInTime = previewNotes.some((note) => {
    const source = sourceById.get(note.id);
    return source && source.startBeat !== note.startBeat;
  });
  if (requestedPitchDelta === 0 && !movedInTime) {
    return {
      mode: drag.duplicate ? 'duplicate' : 'replace',
      notes: drag.duplicate ? [] : drag.snapshot.map((note) => ({ ...note })),
    };
  }
  return {
    mode: drag.duplicate ? 'duplicate' : 'replace',
    notes: previewNotes,
  };
}

function hasFinalPlacementChange(
  drag: NoteDragState,
  preview: NoteGesturePreview,
  finalClientY: number,
): boolean {
  const originalById = new Map(drag.snapshot.map((note) => [note.id, note]));
  const requestedPitchDelta = -Math.round(
    (finalClientY - drag.startY) / drag.rowHeight,
  );
  return preview.notes.some((note) => {
    const original = originalById.get(note.id);
    return (
      original &&
      (original.startBeat !== note.startBeat ||
        (requestedPitchDelta !== 0 && original.pitch !== note.pitch))
    );
  });
}

/**
 * Interactive piano roll for the selected MIDI clip.
 *
 * Interactions: double-click empty cell adds a note; drag a note to move it
 * (snap to grid, Shift disables time snap); right-edge drag resizes; Alt+drag
 * duplicates; click selects, Shift+click multi-selects; drag on empty area is
 * a marquee. Explicit focused controls expose Q/S/C actions; Delete removes.
 */
export function PianoRoll() {
  const project = useStore((s) => s.project);
  const editor = useStore((s) => s.editor);
  const transportPhase = useStore((s) => s.transport.phase);
  const positionBeat = useStore((s) => s.transport.positionBeat);
  const selectClip = useStore((s) => s.selectClip);
  const selectTrack = useStore((s) => s.selectTrack);
  const selectNotes = useStore((s) => s.selectNotes);
  const addNote = useStore((s) => s.addNote);
  const isRecording = useStore(
    (s) => s.audioRecordingOperationId !== null || s.midiRecordingActive,
  );
  const partSwitchLocked = useStore((s) => s.projectOperationBusy || s.isProjectTransactionOpen());
  const activationId = useStore((s) => s.saveState.activationId);
  const setZoomX = useStore((s) => s.setZoomX);
  const toggleGhostNotes = useStore((s) => s.toggleGhostNotes);
  const toggleNoteRoleColors = useStore((s) => s.toggleNoteRoleColors);

  const clip = findClip(project, editor.selectedClipId);
  const scaleInfo = useScaleInfo(project);
  const coarsePointer = useCoarsePointer();
  const baseRowHeight = coarsePointer ? COARSE_ROW_HEIGHT : FINE_ROW_HEIGHT;
  const [verticalZoomDelta, setVerticalZoomDelta] = useState(0);
  const rowHeight = Math.max(12, Math.min(34, baseRowHeight + verticalZoomDelta));
  const noteInset = coarsePointer ? 0 : 1;

  const tool = editor.pianoRollTool;
  const setTool = useStore((s) => s.setPianoRollTool);
  const [followPlayhead, setFollowPlayhead] = useState(true);
  const [gridSnap, setGridSnap] = useState(1);
  const [ghostTrack, setGhostTrack] = useState<{ trackId: string; projectId: string; activationId: string } | null>(null);
  const [marquee, setMarquee] = useState<{ x: number; y: number; w: number; h: number } | null>(
    null,
  );
  const [notePreview, setNotePreview] = useState<NoteGesturePreview | null>(null);
  const [keyboardNoteId, setKeyboardNoteId] = useState<string | null>(null);
  const [keyboardCursor, setKeyboardCursor] = useState<KeyboardCursor>({
    startBeat: 0,
    pitch: 60,
  });
  const [gridKeyboardFocused, setGridKeyboardFocused] = useState(false);
  const [hoverCell, setHoverCell] = useState<{
    pitch: number;
    startBeat: number;
  } | null>(null);
  const [keyboardAnnouncement, setKeyboardAnnouncement] = useState('');
  const [editMessage, setEditMessage] = useState('');
  const [degreeStep, setDegreeStep] = useState(1);
  const [scaleMenuOpen, setScaleMenuOpen] = useState(false);
  const scaleMenuId = useId();
  const noteClipboard = useNoteClipboard();
  const [pendingKeyboardFocus, setPendingKeyboardFocus] =
    useState<PendingKeyboardFocus | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const noteRefs = useRef(new Map<string, HTMLButtonElement>());
  const keyboardInstructionsId = useId();
  const keyboardStatusId = useId();

  const ppb = pxPerBeat(editor.zoomX);
  const rows = useMemo(() => buildRows(), []);
  const gridHeight = rows.length * rowHeight;
  const musicalTime = useMemo(
    () => compileMusicalTime({
      lengthBeats: project.lengthBeats,
      tempoMap: project.tempoMap,
      timeSignatureMap: project.timeSignatureMap,
    }),
    [project.lengthBeats, project.tempoMap, project.timeSignatureMap],
  );
  const midiParts = useMemo(() => project.tracks.flatMap((track) =>
    track.clips.flatMap((part, index) => part.type === 'midi'
      ? [{
          clip: part,
          track,
          label: `${track.name} / Clip ${index + 1} (${beatToBarPosition(musicalTime, part.startBeat).bar + 1}小節〜)`,
        }]
      : []),
  ), [project.tracks, musicalTime]);
  const comparisonTracks = useMemo(() => project.tracks.filter((track) =>
    track.type !== 'master' && track.clips.some((part) => part.type === 'midi' && part.id !== clip?.id),
  ), [project.tracks, clip?.id]);
  const filterTrackId = ghostTrack?.projectId === project.id && ghostTrack.activationId === activationId
    && comparisonTracks.some((track) => track.id === ghostTrack.trackId) ? ghostTrack.trackId : null;
  useEffect(() => {
    if (ghostTrack && filterTrackId === null) setGhostTrack(null);
  }, [ghostTrack, filterTrackId]);
  const lengthBeats = clip?.lengthBeats ?? project.lengthBeats;
  const clipStartBeat = clip?.startBeat ?? 0;
  const barGuideBeats = useMemo(
    () => pianoRollBarGuideBeats(musicalTime, clipStartBeat, lengthBeats),
    [clipStartBeat, lengthBeats, musicalTime],
  );
  const gridWidth = lengthBeats * ppb;
  const notes = clip?.type === 'midi' ? clip.notes ?? [] : [];
  const visibleNotes = useMemo(
    () =>
      notes.filter(
        (note) => note.pitch >= PIANO_LOW_MIDI && note.pitch <= PIANO_HIGH_MIDI,
      ),
    [notes],
  );
  // 表示専用のゴースト。project / 表示範囲が変わった時だけ作り直す(再生位置では再計算しない)。
  const ghostNotes = useMemo(
    () =>
      editor.ghostNotes && clip
        ? collectGhostNotes(
            project,
            clip.id,
            clip.startBeat,
            clip.lengthBeats,
            PIANO_LOW_MIDI,
            PIANO_HIGH_MIDI,
            undefined,
            filterTrackId,
          )
        : [],
    [editor.ghostNotes, project, clip?.id, clip?.startBeat, clip?.lengthBeats, filterTrackId],
  );
  const visibleNoteIds = useMemo(
    () => new Set(visibleNotes.map((note) => note.id)),
    [visibleNotes],
  );
  const liveSelectedNoteIds = useMemo(
    () => editor.selectedNoteIds.filter((id) => visibleNoteIds.has(id)),
    [editor.selectedNoteIds, visibleNoteIds],
  );
  const selected = useMemo(
    () => new Set(liveSelectedNoteIds),
    [liveSelectedNoteIds],
  );
  const orderedNotes = useMemo(
    () =>
      [...visibleNotes].sort(
        (left, right) =>
          left.startBeat - right.startBeat ||
          left.pitch - right.pitch ||
          left.id.localeCompare(right.id),
      ),
    [visibleNotes],
  );
  const focusableNoteId = useMemo(() => {
    if (keyboardNoteId && visibleNoteIds.has(keyboardNoteId)) {
      return keyboardNoteId;
    }
    const selectedNote = liveSelectedNoteIds[0];
    return selectedNote ?? orderedNotes[0]?.id ?? null;
  }, [keyboardNoteId, liveSelectedNoteIds, orderedNotes, visibleNoteIds]);
  const previewById = useMemo(
    () =>
      notePreview?.mode === 'replace'
        ? new Map(notePreview.notes.map((note) => [note.id, note]))
        : new Map<string, NoteEvent>(),
    [notePreview],
  );

  useEffect(() => {
    dragRef.current = null;
    setMarquee(null);
    setNotePreview(null);
    setKeyboardNoteId(null);
    setKeyboardCursor({ startBeat: 0, pitch: 60 });
    setGridKeyboardFocused(false);
    setPendingKeyboardFocus(null);
    setEditMessage('');
  }, [clip?.id]);

  useEffect(() => {
    // A primary-pointer capability change also changes the pitch-row geometry.
    // Discard any in-flight preview rather than reinterpreting its coordinates.
    dragRef.current = null;
    setMarquee(null);
    setNotePreview(null);
  }, [rowHeight]);

  useEffect(() => {
    if (!clip) return;
    const maximumStart = Math.max(
      0,
      clip.lengthBeats - Math.min(gridSnap, clip.lengthBeats),
    );
    setKeyboardCursor((current) => ({
      startBeat: Math.max(0, Math.min(maximumStart, current.startBeat)),
      pitch: clampPitch(current.pitch),
    }));
  }, [clip?.lengthBeats, gridSnap]);

  useEffect(() => {
    if (
      liveSelectedNoteIds.length === editor.selectedNoteIds.length &&
      liveSelectedNoteIds.every((id, index) => id === editor.selectedNoteIds[index])
    ) {
      return;
    }
    selectNotes(liveSelectedNoteIds);
  }, [editor.selectedNoteIds, liveSelectedNoteIds, selectNotes]);

  useLayoutEffect(() => {
    if (!pendingKeyboardFocus) return;
    const target =
      pendingKeyboardFocus.kind === 'note'
        ? noteRefs.current.get(pendingKeyboardFocus.noteId) ?? null
        : gridRef.current;
    if (!target) return;
    target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    target.focus({ preventScroll: true });
    setPendingKeyboardFocus(null);
  }, [pendingKeyboardFocus, visibleNotes]);

  // --- selection edits: clipboard, transpose, fit to scale (each one undo step) ---
  const showEditResult = useCallback((result: NoteEditResult) => {
    const message = result.ok ? result.message : result.reason;
    setEditMessage(message);
    setKeyboardAnnouncement(message);
  }, []);
  const copySelection = useCallback(() => {
    if (!clip) return;
    showEditResult(copySelectedNotes(clip.id, liveSelectedNoteIds));
  }, [clip, liveSelectedNoteIds, showEditResult]);
  const cutSelection = useCallback(() => {
    if (!clip) return;
    showEditResult(cutSelectedNotes(clip.id, liveSelectedNoteIds));
  }, [clip, liveSelectedNoteIds, showEditResult]);
  const pasteNotes = useCallback((at: 'auto' | 'original') => {
    if (!clip) return;
    showEditResult(pasteClipboardNotes(clip.id, at));
  }, [clip, showEditResult]);
  const transposeSelection = useCallback((by: TransposeAmount) => {
    if (!clip) return;
    showEditResult(transposeSelectedNotes(clip.id, liveSelectedNoteIds, by));
  }, [clip, liveSelectedNoteIds, showEditResult]);
  const fitSelectionToScale = useCallback(() => {
    if (!clip) return;
    showEditResult(fitSelectedNotesToScale(clip.id, liveSelectedNoteIds));
  }, [clip, liveSelectedNoteIds, showEditResult]);

  // --- keyboard shortcuts (ignored while another interactive control owns focus) ---
  useEffect(() => {
    function isInteractiveTarget(t: EventTarget | null): boolean {
      if (!(t instanceof HTMLElement)) return false;
      return (
        t.closest('button, a[href], summary, [data-shortcuts-suspended]') !== null
      );
    }
    function hasTextSelection(): boolean {
      const text = window.getSelection?.()?.toString() ?? '';
      return text.length > 0;
    }
    function onKey(e: KeyboardEvent) {
      if (e.defaultPrevented || isAnyDialogOpen()) return;
      if (editor.activeView !== 'pianoRoll' || !clip) return;
      const action = matchShortcut(e, 'pianoRoll');
      const ids = liveSelectedNoteIds;
      // Clipboard keys also work while a note or the grid has focus (both
      // suspend the other window shortcuts). Text fields never reach here.
      const inGrid = e.target instanceof Node && gridRef.current?.contains(e.target) === true;
      if (!inGrid && isInteractiveTarget(e.target)) return;
      if ((action === 'copyNotes' || action === 'cutNotes') && ids.length > 0 && !hasTextSelection()) {
        e.preventDefault();
        if (action === 'copyNotes') copySelection();
        else cutSelection();
        return;
      }
      if ((action === 'pasteNotes' || action === 'pasteNotesAtOriginal') && getNoteClipboard()) {
        e.preventDefault();
        pasteNotes(action === 'pasteNotes' ? 'auto' : 'original');
        return;
      }
      // 矢印で動かす(P34)。フォーカスがピアノロールの中にあるときだけ(インスペクターなど外では動かさない)。
      // 音やグリッドにフォーカスがあるときの ←→↑↓ は、それぞれの要素が先に処理する(ここへは届かない)。
      // ここに届くのは、フォーカスがそのほかのピアノロール内にあるときと Shift+↑↓(オクターブ)。
      const focused = document.activeElement;
      const focusInRoll = focused instanceof Node && rootRef.current?.contains(focused) === true;
      if (focusInRoll && ids.length > 0 && !hasTextSelection()) {
        const semitones = ARROW_SEMITONES[action ?? ''];
        if (action === 'nudgeLeft' || action === 'nudgeRight') {
          e.preventDefault();
          showEditResult(nudgeSelectedNotes(clip.id, ids, action === 'nudgeLeft' ? -1 : 1, gridSnap));
          return;
        }
        if (semitones !== undefined) {
          e.preventDefault();
          transposeSelection({ semitones });
          return;
        }
      }
      if (inGrid) return;
      if (action === 'deleteSelectedNotes' && ids.length > 0) {
        e.preventDefault();
        removeNotes(clip.id, ids);
        selectNotes([]);
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editor.activeView, clip, liveSelectedNoteIds, selectNotes, copySelection, cutSelection, pasteNotes, gridSnap, showEditResult, transposeSelection]);

  // --- step input (P43): Enter = rest, Backspace = step back; only while step input is on ---
  const stepActive = useStepInput((s) => s.active && clip !== null && s.clipId === clip.id);
  const stepCursorTicks = useStepInput((s) => s.cursorTicks);
  useEffect(() => {
    // A project switch or another clip ends the session; it is never saved.
    const { clipId } = useStepInput.getState();
    if (clipId !== null && clipId !== (clip?.id ?? null)) stopStepInput();
  }, [clip?.id]);
  useEffect(() => () => {
    stopStepInput();
    clearRecentPerformance();
  }, [activationId]);
  useEffect(() => {
    if (!stepActive) return;
    function onStepKey(e: KeyboardEvent) {
      if (isAnyDialogOpen() || editor.activeView !== 'pianoRoll') return;
      const action = matchShortcut(e, 'stepInput');
      if (action === null) return;
      const inGrid = e.target instanceof Node && gridRef.current?.contains(e.target) === true;
      // A focused toolbar / popover button would otherwise take Enter as a click; during step input it is a rest.
      const restOnToolbarButton = action === 'stepRest' && e.target instanceof HTMLElement
        && e.target.closest('button') !== null && e.target.closest('.pr__toolbar') !== null;
      if (!inGrid && !restOnToolbarButton && e.target instanceof HTMLElement && e.target.closest('button, a[href], summary, [data-shortcuts-suspended]')) return;
      e.preventDefault();
      e.stopPropagation();
      const result = action === 'stepRest' ? stepInputRest() : stepInputBack();
      setEditMessage(result.message);
      setKeyboardAnnouncement(result.message);
    }
    // Capture phase so the grid's own Enter / Backspace handling does not also run.
    window.addEventListener('keydown', onStepKey, true);
    return () => window.removeEventListener('keydown', onStepKey, true);
  }, [stepActive, editor.activeView]);

  const localPoint = useCallback((e: { clientX: number; clientY: number }) => {
    const rect = gridRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }, []);

  const boundedGridPoint = useCallback(
    (e: { clientX: number; clientY: number }) => {
      const point = localPoint(e);
      return {
        x: Math.max(0, Math.min(gridWidth, point.x)),
        y: Math.max(0, Math.min(gridHeight, point.y)),
      };
    },
    [gridHeight, gridWidth, localPoint],
  );

  const previewForPointer = useCallback(
    (drag: NoteDragState, e: { clientX: number; clientY: number; shiftKey: boolean }) =>
      buildNoteGesturePreview(drag, e),
    [],
  );

  const insertNoteAtGridCoords = useCallback(
    (x: number, y: number) => {
      if (!clip || clip.type !== 'midi') return;
      const durationBeats = Math.min(gridSnap, clip.lengthBeats);
      const maximumStart = Math.max(0, clip.lengthBeats - durationBeats);
      const beat = Math.min(maximumStart, snapBeat(xToBeat(x, ppb), gridSnap));
      let pitch = clampPitch(yToPitch(y, rowHeight));
      if (editor.scaleSnap) pitch = clampPitch(snapPitchToPitchClasses(pitch, scaleInfo.scalePcs));
      const repeatReason = noteExceedsRepeatLimitReason(
        useStore.getState().project,
        clip.id,
        beat,
        durationBeats,
      );
      if (repeatReason !== null) {
        setEditMessage(repeatReason);
        setKeyboardAnnouncement(repeatReason);
        return;
      }
      const beforeIds = new Set((clip.notes ?? []).map((note) => note.id));
      addNote(clip.id, {
        pitch,
        startBeat: beat,
        durationBeats,
        velocity: DEFAULT_VELOCITY,
      });
      const committedClip = findClip(useStore.getState().project, clip.id);
      const created = committedClip?.notes?.find((note) => !beforeIds.has(note.id));
      if (created) {
        previewClipPitch(clip.id, created.pitch);
        selectNotes([created.id]);
        setKeyboardNoteId(created.id);
        setPendingKeyboardFocus({ kind: 'note', noteId: created.id });
      }
    },
    [addNote, clip, editor.scaleSnap, gridSnap, ppb, rowHeight, scaleInfo.scalePcs, selectNotes],
  );

  const onNotePointerDown = useCallback(
    (e: React.PointerEvent<HTMLButtonElement>, note: NoteEvent) => {
      if (!clip || dragRef.current || !e.isPrimary || e.button !== 0) return;
      e.stopPropagation();
      e.preventDefault();
      if (tool === 'eraser') {
        removeNotes(clip.id, [note.id]);
        return;
      }
      setKeyboardNoteId(note.id);
      e.currentTarget.focus({ preventScroll: true });
      const isResize =
        e.target instanceof Element && e.target.closest('.pr__note-resize') !== null;

      // selection handling
      const selectionBefore = [...liveSelectedNoteIds];
      let nextSelected: string[];
      let deselectOnClick = false;
      if (e.shiftKey) {
        if (selected.has(note.id)) {
          nextSelected = selectionBefore;
          deselectOnClick = true;
        } else {
          nextSelected = [...selectionBefore, note.id];
        }
      } else if (!selected.has(note.id)) {
        nextSelected = [note.id];
      } else {
        nextSelected = selectionBefore;
      }
      selectNotes(nextSelected);

      const dragIds = nextSelected.includes(note.id) ? nextSelected : [note.id];
      const live = visibleNotes;
      const snapshot = dragIds
        .map((id) => live.find((candidate) => candidate.id === id))
        .filter((candidate): candidate is NoteEvent => candidate !== undefined)
        .map((candidate) => ({ ...candidate }));
      if (snapshot.length === 0) return;

      dragRef.current = {
        kind: isResize ? 'resize' : 'move',
        pointerId: e.pointerId,
        noteId: note.id,
        startX: e.clientX,
        startY: e.clientY,
        snapshot,
        duplicate: e.altKey && !isResize,
        clipId: clip.id,
        clipLengthBeats: clip.lengthBeats,
        ppb,
        gridSnap,
        rowHeight,
        scaleSnap: editor.scaleSnap,
        scalePcs: new Set(scaleInfo.scalePcs),
        selectionBefore,
        deselectOnClick,
      };
      if (!capturePointer(gridRef.current, e.pointerId)) {
        dragRef.current = null;
        selectNotes(selectionBefore);
      }
    },
    [
      clip,
      editor.scaleSnap,
      gridSnap,
      liveSelectedNoteIds,
      ppb,
      rowHeight,
      scaleInfo.scalePcs,
      selectNotes,
      selected,
      tool,
      visibleNotes,
    ],
  );

  const onGridPointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (dragRef.current || !e.isPrimary || e.button !== 0) return;
      const { x, y } = boundedGridPoint(e);
      if (tool === 'pencil') {
        if (!clip || clip.type !== 'midi') return;
        const durationBeats = Math.min(gridSnap, clip.lengthBeats);
        const maximumStart = Math.max(0, clip.lengthBeats - durationBeats);
        const startBeat = Math.min(maximumStart, Math.max(0, snapBeat(xToBeat(x, ppb), gridSnap)));
        let pitch = clampPitch(yToPitch(y, rowHeight));
        if (editor.scaleSnap) pitch = clampPitch(snapPitchToPitchClasses(pitch, scaleInfo.scalePcs));
        previewClipPitch(clip.id, pitch);
        if (!capturePointer(e.currentTarget as HTMLElement, e.pointerId)) {
          insertNoteAtGridCoords(x, y);
          return;
        }
        dragRef.current = {
          kind: 'draw',
          pointerId: e.pointerId,
          clipId: clip.id,
          clipLengthBeats: clip.lengthBeats,
          startBeat,
          pitch,
          durationBeats,
          ppb,
          gridSnap,
        };
        setNotePreview({
          mode: 'duplicate',
          notes: [
            {
              id: '__draw-preview__',
              pitch,
              startBeat,
              durationBeats,
              velocity: DEFAULT_VELOCITY,
            },
          ],
        });
        return;
      }
      if (tool === 'eraser') return;
      if (!capturePointer(e.currentTarget as HTMLElement, e.pointerId)) return;
      dragRef.current = {
        kind: 'marquee',
        pointerId: e.pointerId,
        originX: x,
        originY: y,
        shiftKey: e.shiftKey,
        selectionBefore: [...liveSelectedNoteIds],
      };
      setMarquee({ x, y, w: 0, h: 0 });
    },
    [
      boundedGridPoint,
      clip,
      editor.scaleSnap,
      gridSnap,
      insertNoteAtGridCoords,
      liveSelectedNoteIds,
      ppb,
      rowHeight,
      scaleInfo.scalePcs,
      tool,
    ],
  );

  const onPointerMove = useCallback(
    (e: React.PointerEvent) => {
      const drag = dragRef.current;
      if (!drag) {
        if (e.pointerType !== 'mouse' || !clip) return;
        const { x, y } = boundedGridPoint(e);
        const pitch = clampPitch(yToPitch(y, rowHeight));
        const maxStart = Math.max(0, clip.lengthBeats - gridSnap);
        const startBeat = Math.min(maxStart, Math.max(0, snapBeat(xToBeat(x, ppb), gridSnap)));
        setHoverCell((prev) =>
          prev && prev.pitch === pitch && prev.startBeat === startBeat
            ? prev
            : { pitch, startBeat },
        );
        return;
      }
      if (e.pointerId !== drag.pointerId) return;
      setHoverCell(null);
      if (drag.kind === 'draw') {
        const { x } = boundedGridPoint(e);
        const rawEnd = xToBeat(x, drag.ppb);
        const snappedEnd = e.shiftKey
          ? rawEnd
          : Math.max(drag.startBeat + drag.gridSnap, snapBeat(rawEnd, drag.gridSnap));
        const maxDur = Math.max(MIN_EVENT_DURATION_BEATS, drag.clipLengthBeats - drag.startBeat);
        const nextDur = Math.max(
          MIN_EVENT_DURATION_BEATS,
          Math.min(maxDur, snappedEnd - drag.startBeat),
        );
        drag.durationBeats = nextDur;
        setNotePreview({
          mode: 'duplicate',
          notes: [
            {
              id: '__draw-preview__',
              pitch: drag.pitch,
              startBeat: drag.startBeat,
              durationBeats: nextDur,
              velocity: DEFAULT_VELOCITY,
            },
          ],
        });
        return;
      }
      if (drag.kind === 'marquee') {
        const { x, y } = boundedGridPoint(e);
        const rect = normalizeRect(drag.originX, drag.originY, x, y);
        setMarquee(rect);
        return;
      }

      if (!crossedDragThreshold(drag, e.clientX, e.clientY)) {
        setNotePreview(null);
        return;
      }
      setNotePreview(previewForPointer(drag, e));
    },
    [boundedGridPoint, clip, gridSnap, ppb, previewForPointer, rowHeight],
  );

  const onPointerUp = useCallback((e: React.PointerEvent) => {
    const drag = dragRef.current;
    if (!drag || e.pointerId !== drag.pointerId) return;
    dragRef.current = null;
    setMarquee(null);
    setNotePreview(null);

    if (drag.kind === 'draw') {
      const repeatReason = noteExceedsRepeatLimitReason(
        useStore.getState().project,
        drag.clipId,
        drag.startBeat,
        drag.durationBeats,
      );
      if (repeatReason !== null) {
        setEditMessage(repeatReason);
        setKeyboardAnnouncement(repeatReason);
        return;
      }
      const beforeClip = findClip(useStore.getState().project, drag.clipId);
      const beforeIds = new Set((beforeClip?.notes ?? []).map((note) => note.id));
      addNote(drag.clipId, {
        pitch: drag.pitch,
        startBeat: drag.startBeat,
        durationBeats: drag.durationBeats,
        velocity: DEFAULT_VELOCITY,
      });
      const committedClip = findClip(useStore.getState().project, drag.clipId);
      const created = committedClip?.notes?.find((note) => !beforeIds.has(note.id));
      if (created) {
        selectNotes([created.id]);
        setKeyboardNoteId(created.id);
        setPendingKeyboardFocus({ kind: 'note', noteId: created.id });
      }
      return;
    }

    if (drag.kind === 'marquee') {
      const { x, y } = boundedGridPoint(e);
      const finalMarquee = normalizeRect(drag.originX, drag.originY, x, y);
      const hitIds = visibleNotes
        .filter((n) => {
          const noteRect = {
            x: beatToX(n.startBeat, ppb),
            y: (PIANO_HIGH_MIDI - n.pitch) * rowHeight,
            w: Math.max(4, n.durationBeats * ppb),
            h: rowHeight,
          };
          return rectsOverlap(noteRect, finalMarquee);
        })
        .map((n) => n.id);
      const base = drag.shiftKey ? drag.selectionBefore : [];
      selectNotes(Array.from(new Set([...base, ...hitIds])));
      return;
    }

    if (!crossedDragThreshold(drag, e.clientX, e.clientY)) {
      if (drag.deselectOnClick) {
        selectNotes(drag.selectionBefore.filter((id) => id !== drag.noteId));
      }
      return;
    }
    const preview = previewForPointer(drag, e);
    if (preview.notes.length === 0) return;

    if (preview.mode === 'duplicate') {
      if (!hasFinalPlacementChange(drag, preview, e.clientY)) return;
      const created = duplicateNotesAt(
        drag.clipId,
        preview.notes.map((note) => ({
          sourceId: note.id,
          startBeat: note.startBeat,
          pitch: note.pitch,
        })),
      );
      if (created.length > 0) {
        selectNotes(created.map((note) => note.id));
        setKeyboardNoteId(created[0]?.id ?? null);
        if (created[0]) {
          setPendingKeyboardFocus({ kind: 'note', noteId: created[0].id });
        }
      }
      return;
    }

    if (drag.kind === 'move' && !hasFinalPlacementChange(drag, preview, e.clientY)) {
      return;
    }

    commitNoteUpdates(
      drag.clipId,
      preview.notes.map((note) => ({
        id: note.id,
        patch:
          drag.kind === 'resize'
            ? { durationBeats: note.durationBeats }
            : { startBeat: note.startBeat, pitch: note.pitch },
      })),
    );
  }, [boundedGridPoint, ppb, previewForPointer, rowHeight, selectNotes, visibleNotes]);

  const onPointerCancel = useCallback(
    (e: React.PointerEvent) => {
      const drag = dragRef.current;
      if (!drag || e.pointerId !== drag.pointerId) return;
      dragRef.current = null;
      setMarquee(null);
      setNotePreview(null);
      if (drag.kind === 'move' || drag.kind === 'resize') selectNotes(drag.selectionBefore);
    },
    [selectNotes],
  );

  // Escape during a note drag or marquee cancels it like pointercancel: the
  // preview is dropped, nothing is committed, and the later pointerup is a no-op.
  useEffect(() => {
    function onEscape(e: KeyboardEvent) {
      const drag = dragRef.current;
      if (!drag || matchShortcut(e, 'gesture') !== 'cancelGesture') return;
      e.preventDefault();
      e.stopPropagation();
      dragRef.current = null;
      setMarquee(null);
      setNotePreview(null);
      if (drag.kind === 'move' || drag.kind === 'resize') selectNotes(drag.selectionBefore);
    }
    window.addEventListener('keydown', onEscape, true);
    return () => window.removeEventListener('keydown', onEscape, true);
  }, [selectNotes]);

  const onGridDoubleClick = useCallback(
    (e: React.MouseEvent) => {
      if (tool === 'eraser' || tool === 'pencil') return;
      const { x, y } = localPoint(e);
      insertNoteAtGridCoords(x, y);
    },
    [insertNoteAtGridCoords, localPoint, tool],
  );

  // DAW-standard wheel gestures: Ctrl/Cmd+Wheel = horizontal zoom, Alt+Wheel = vertical zoom,
  // Shift+Wheel = horizontal scroll.
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        const delta = event.deltaY < 0 ? 0.25 : -0.25;
        const currentZoom = useStore.getState().editor.zoomX;
        const nextZoom = Math.max(0.5, Math.min(4, Math.round((currentZoom + delta) * 4) / 4));
        if (nextZoom === currentZoom) return;
        const rect = scroller.getBoundingClientRect();
        const pointerOffsetX = event.clientX - rect.left;
        const beatUnderPointer =
          (scroller.scrollLeft + pointerOffsetX) / pxPerBeat(currentZoom);
        setZoomX(nextZoom);
        requestAnimationFrame(() => {
          scroller.scrollLeft = Math.max(
            0,
            beatUnderPointer * pxPerBeat(nextZoom) - pointerOffsetX,
          );
        });
        return;
      }
      if (event.altKey) {
        event.preventDefault();
        const step = event.deltaY < 0 ? 2 : -2;
        setVerticalZoomDelta((prev) => Math.max(-6, Math.min(16, prev + step)));
        return;
      }
      if (event.shiftKey && Math.abs(event.deltaY) > 0 && Math.abs(event.deltaX) === 0) {
        event.preventDefault();
        scroller.scrollLeft += event.deltaY;
      }
    };
    scroller.addEventListener('wheel', onWheel, { passive: false });
    return () => scroller.removeEventListener('wheel', onWheel);
  }, [setZoomX]);

  // コードレーンと横スクロール位置をそろえる。クリップやズームが変わったら合わせ直す。
  const hasMidiGrid = clip?.type === 'midi';
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!hasMidiGrid || !scroller) return;
    return registerTimelineScrollPeer('piano-roll', {
      element: scroller,
      originBeat: clipStartBeat,
      pxPerBeat: ppb,
    });
  }, [hasMidiGrid, clipStartBeat, ppb]);

  // Keep the playhead visible during playback when Follow Playhead is enabled.
  useEffect(() => {
    if (!followPlayhead || transportPhase !== 'playing') return;
    const scroller = scrollRef.current;
    if (!scroller) return;
    const localBeat = positionBeat - clipStartBeat;
    if (localBeat < 0 || localBeat > lengthBeats) return;
    const playheadX = beatToX(localBeat, ppb);
    const margin = Math.min(80, scroller.clientWidth * 0.2);
    if (playheadX > scroller.scrollLeft + scroller.clientWidth - margin) {
      scroller.scrollLeft = Math.max(0, playheadX - scroller.clientWidth * 0.25);
    } else if (playheadX < scroller.scrollLeft) {
      scroller.scrollLeft = Math.max(0, playheadX - margin);
    }
  }, [clipStartBeat, followPlayhead, lengthBeats, positionBeat, ppb, transportPhase]);

  const keyboardSnapshotFor = useCallback(
    (note: NoteEvent): NoteEvent[] => {
      const ids = selected.has(note.id) ? liveSelectedNoteIds : [note.id];
      const byId = new Map(visibleNotes.map((candidate) => [candidate.id, candidate]));
      return ids
        .map((id) => byId.get(id))
        .filter((candidate): candidate is NoteEvent => candidate !== undefined)
        .map((candidate) => ({ ...candidate }));
    },
    [liveSelectedNoteIds, selected, visibleNotes],
  );

  const focusNote = useCallback((note: NoteEvent) => {
    setKeyboardNoteId(note.id);
    const target = noteRefs.current.get(note.id);
    target?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    target?.focus({ preventScroll: true });
  }, []);

  const onNoteKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLButtonElement>, note: NoteEvent) => {
      if (event.altKey || !canHandleShortcut(event.nativeEvent)) return;
      const commandKey = (event.ctrlKey || event.metaKey) && !event.shiftKey;
      const isSelectAll = commandKey && event.key.toLowerCase() === 'a';
      const isDuplicate = commandKey && event.key.toLowerCase() === 'd';
      if ((event.ctrlKey || event.metaKey) && !isSelectAll && !isDuplicate) return;
      const isHorizontalArrow = event.key === 'ArrowLeft' || event.key === 'ArrowRight';
      const isPlainArrow =
        !commandKey &&
        !event.shiftKey &&
        (isHorizontalArrow || event.key === 'ArrowUp' || event.key === 'ArrowDown');
      const isResize = !commandKey && event.shiftKey && isHorizontalArrow;
      const isNavigation =
        !commandKey &&
        ((!event.shiftKey && (event.key === 'Home' || event.key === 'End')) ||
          (event.shiftKey && (event.key === 'PageUp' || event.key === 'PageDown')));
      const isVelocity =
        !commandKey &&
        !event.shiftKey &&
        (event.key === 'PageUp' || event.key === 'PageDown');
      const isSelection =
        !commandKey && !event.shiftKey && (event.key === 'Enter' || event.key === ' ');
      const isDelete =
        !commandKey &&
        !event.shiftKey &&
        (event.key === 'Delete' || event.key === 'Backspace');
      const isEscape = !commandKey && !event.shiftKey && event.key === 'Escape';
      if (
        !isSelectAll &&
        !isDuplicate &&
        !isPlainArrow &&
        !isResize &&
        !isNavigation &&
        !isVelocity &&
        !isSelection &&
        !isDelete &&
        !isEscape
      ) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      if (event.repeat || !clip) return;

      if (isSelectAll) {
        selectNotes(orderedNotes.map((candidate) => candidate.id));
        setKeyboardAnnouncement(
          `現在クリップの編集音域にある${orderedNotes.length}個のノートをすべて選択しました。`,
        );
        return;
      }

      const snapshot = keyboardSnapshotFor(note);
      if (isDuplicate) {
        const finalNotes = translateNoteGroup({
          snapshot,
          anchorId: note.id,
          requestedBeatDelta: gridSnap,
          requestedPitchDelta: 0,
          clipLengthBeats: clip.lengthBeats,
          scaleSnap: editor.scaleSnap,
          scalePcs: scaleInfo.scalePcs,
          gridSnap,
        });
        const sourceById = new Map(snapshot.map((candidate) => [candidate.id, candidate]));
        const changed = finalNotes.some((candidate) => {
          const source = sourceById.get(candidate.id);
          return source && source.startBeat !== candidate.startBeat;
        });
        if (!changed) {
          setKeyboardAnnouncement('この方向には複製できません。');
          return;
        }
        const created = duplicateNotesAt(
          clip.id,
          finalNotes.map((candidate) => ({
            sourceId: candidate.id,
            startBeat: candidate.startBeat,
            pitch: candidate.pitch,
          })),
        );
        if (created.length === 0) {
          setKeyboardAnnouncement('ノートを複製できませんでした。');
          return;
        }
        selectNotes(created.map((candidate) => candidate.id));
        setKeyboardNoteId(created[0]?.id ?? null);
        if (created[0]) {
          setPendingKeyboardFocus({ kind: 'note', noteId: created[0].id });
        }
        setKeyboardAnnouncement(`${created.length}個のノートを複製しました。`);
        return;
      }

      if (isNavigation) {
        const index = Math.max(
          0,
          orderedNotes.findIndex((candidate) => candidate.id === note.id),
        );
        const target =
          event.key === 'Home'
            ? orderedNotes[0]
            : event.key === 'End'
              ? orderedNotes[orderedNotes.length - 1]
              : event.key === 'PageUp'
                ? orderedNotes[Math.max(0, index - 1)]
                : orderedNotes[Math.min(orderedNotes.length - 1, index + 1)];
        if (target) focusNote(target);
        return;
      }

      if (isSelection) {
        if (event.key === 'Enter') {
          selectNotes([note.id]);
          setKeyboardAnnouncement(`${midiToNoteName(note.pitch)}だけを選択しました。`);
        } else {
          const next = selected.has(note.id)
            ? liveSelectedNoteIds.filter((id) => id !== note.id)
            : [...liveSelectedNoteIds, note.id];
          selectNotes(next);
          setKeyboardAnnouncement(
            `${midiToNoteName(note.pitch)}を${selected.has(note.id) ? '選択解除' : '選択'}しました。`,
          );
        }
        return;
      }

      if (isEscape) {
        setKeyboardCursor({ startBeat: note.startBeat, pitch: note.pitch });
        gridRef.current?.focus({ preventScroll: true });
        setKeyboardAnnouncement('ピアノロールの入力位置へ戻りました。');
        return;
      }

      if (isDelete) {
        const ids = snapshot.map((candidate) => candidate.id);
        const deleting = new Set(ids);
        const currentIndex = orderedNotes.findIndex((candidate) => candidate.id === note.id);
        const fallback =
          orderedNotes.slice(Math.max(0, currentIndex + 1)).find((candidate) => !deleting.has(candidate.id)) ??
          [...orderedNotes.slice(0, Math.max(0, currentIndex))]
            .reverse()
            .find((candidate) => !deleting.has(candidate.id)) ??
          null;

        removeNotes(clip.id, ids);
        const committedClip = findClip(useStore.getState().project, clip.id);
        const remainingIds = new Set(committedClip?.notes?.map((candidate) => candidate.id) ?? []);
        if (ids.some((id) => remainingIds.has(id))) {
          setKeyboardAnnouncement('ノートを削除できませんでした。');
          return;
        }

        selectNotes(fallback ? [fallback.id] : []);
        setKeyboardNoteId(fallback?.id ?? null);
        setPendingKeyboardFocus(fallback
          ? { kind: 'note', noteId: fallback.id }
          : { kind: 'grid' });
        setKeyboardAnnouncement(
          `${ids.length}個のノートを削除しました。${fallback ? `${midiToNoteName(fallback.pitch)}を選択しました。` : '入力位置へ移動しました。'}`,
        );
        return;
      }

      if (isResize) {
        const direction = event.key === 'ArrowRight' ? 1 : -1;
        const finalNotes = resizeNoteGroup(snapshot, direction * gridSnap, clip.lengthBeats, gridSnap);
        const committed = commitNoteUpdates(
          clip.id,
          finalNotes.map((candidate) => ({
            id: candidate.id,
            patch: { durationBeats: candidate.durationBeats },
          })),
        );
        setKeyboardAnnouncement(
          committed.length > 0
            ? `${committed.length}個のノートの長さを変更しました。`
            : 'この方向へは長さを変更できません。',
        );
        return;
      }

      if (isVelocity) {
        const direction = event.key === 'PageUp' ? 1 : -1;
        const finalNotes = adjustNoteGroupVelocity(snapshot, direction * 5);
        const committed = commitNoteUpdates(
          clip.id,
          finalNotes.map((candidate) => ({
            id: candidate.id,
            patch: { velocity: candidate.velocity },
          })),
        );
        setKeyboardAnnouncement(
          committed.length > 0
            ? `${committed.length}個のノートの強さを変更しました。`
            : 'この方向へは強さを変更できません。',
        );
        return;
      }

      const requestedBeatDelta =
        event.key === 'ArrowLeft' ? -gridSnap : event.key === 'ArrowRight' ? gridSnap : 0;
      const requestedPitchDelta =
        event.key === 'ArrowUp' ? 1 : event.key === 'ArrowDown' ? -1 : 0;
      const finalNotes = translateNoteGroup({
        snapshot,
        anchorId: note.id,
        requestedBeatDelta,
        requestedPitchDelta,
        clipLengthBeats: clip.lengthBeats,
        scaleSnap: editor.scaleSnap,
        scalePcs: scaleInfo.scalePcs,
        gridSnap,
        scaleBias:
          requestedPitchDelta > 0 ? 'up' : requestedPitchDelta < 0 ? 'down' : 'nearest',
      });
      if (requestedBeatDelta !== 0) {
        const sourceById = new Map(snapshot.map((candidate) => [candidate.id, candidate]));
        const movedInTime = finalNotes.some((candidate) => {
          const source = sourceById.get(candidate.id);
          return source && source.startBeat !== candidate.startBeat;
        });
        if (!movedInTime) {
          setKeyboardAnnouncement('この方向へは移動できません。');
          return;
        }
      }
      const committed = commitNoteUpdates(
        clip.id,
        finalNotes.map((candidate) => ({
          id: candidate.id,
          patch: { startBeat: candidate.startBeat, pitch: candidate.pitch },
        })),
      );
      setKeyboardAnnouncement(
        committed.length > 0
          ? `${committed.length}個のノートを移動しました。`
          : 'この方向へは移動できません。',
      );
    },
    [
      clip,
      editor.scaleSnap,
      focusNote,
      gridSnap,
      keyboardSnapshotFor,
      liveSelectedNoteIds,
      orderedNotes,
      scaleInfo.scalePcs,
      selectNotes,
      selected,
    ],
  );

  const onGridKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (
        event.target !== event.currentTarget || event.altKey || event.ctrlKey || event.metaKey
        || !canHandleShortcut(event.nativeEvent)
      ) {
        return;
      }
      const recognized =
        event.key === 'ArrowLeft' ||
        event.key === 'ArrowRight' ||
        event.key === 'ArrowUp' ||
        event.key === 'ArrowDown' ||
        event.key === 'Home' ||
        event.key === 'End' ||
        event.key === 'Enter' ||
        event.key === ' ';
      if (!recognized || event.shiftKey) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat || !clip) return;

      if (event.key === 'Enter' || event.key === ' ') {
        const durationBeats = Math.min(
          gridSnap,
          beatDifference(clip.lengthBeats, keyboardCursor.startBeat, gridSnap),
        );
        if (durationBeats < MIN_EVENT_DURATION_BEATS) {
          setKeyboardAnnouncement('この位置にはノートを追加できません。');
          return;
        }
        const repeatReason = noteExceedsRepeatLimitReason(
          useStore.getState().project,
          clip.id,
          keyboardCursor.startBeat,
          durationBeats,
        );
        if (repeatReason !== null) {
          setEditMessage(repeatReason);
          setKeyboardAnnouncement(repeatReason);
          return;
        }
        const beforeIds = new Set(notes.map((note) => note.id));
        addNote(clip.id, {
          pitch: keyboardCursor.pitch,
          startBeat: keyboardCursor.startBeat,
          durationBeats,
          velocity: DEFAULT_VELOCITY,
        });
        const committedClip = findClip(useStore.getState().project, clip.id);
        const created = committedClip?.notes?.find((note) => !beforeIds.has(note.id));
        if (!created) {
          setKeyboardAnnouncement('ノートを追加できませんでした。');
          return;
        }
        previewClipPitch(clip.id, created.pitch);
        selectNotes([created.id]);
        setKeyboardNoteId(created.id);
        setPendingKeyboardFocus({ kind: 'note', noteId: created.id });
        setKeyboardAnnouncement(`${midiToNoteName(created.pitch)}を追加しました。`);
        return;
      }

      const maximumStart = cursorEndStart(clip.lengthBeats, gridSnap);
      let startBeat = keyboardCursor.startBeat;
      let pitch = keyboardCursor.pitch;
      if (event.key === 'Home') startBeat = 0;
      else if (event.key === 'End') startBeat = maximumStart;
      else if (event.key === 'ArrowLeft') startBeat = Math.max(0, addGridBeats(startBeat, -gridSnap, gridSnap));
      else if (event.key === 'ArrowRight') startBeat = Math.min(maximumStart, addGridBeats(startBeat, gridSnap, gridSnap));
      else {
        const direction = event.key === 'ArrowUp' ? 1 : -1;
        pitch = clampPitch(pitch + direction);
        if (editor.scaleSnap) {
          const snappedPitch = snapPitchToPitchClasses(
            pitch,
            scaleInfo.scalePcs,
            PIANO_LOW_MIDI,
            PIANO_HIGH_MIDI,
            direction > 0 ? 'up' : 'down',
          );
          const snappedPc = ((snappedPitch % 12) + 12) % 12;
          pitch = scaleInfo.scalePcs.has(snappedPc)
            ? snappedPitch
            : keyboardCursor.pitch;
        }
      }
      setKeyboardCursor({ startBeat, pitch });
      setKeyboardAnnouncement(
        `入力位置は${midiToNoteName(pitch)}、${displayBeat(startBeat + 1)}拍目です。`,
      );
    },
    [
      addNote,
      clip,
      editor.scaleSnap,
      gridSnap,
      keyboardCursor,
      notes,
      scaleInfo.scalePcs,
      selectNotes,
    ],
  );

  const quantizeSelection = useCallback(() => {
    if (!clip || liveSelectedNoteIds.length === 0) return;
    const { committed, skippedForLoop } = quantizeNotesWithReport(clip.id, liveSelectedNoteIds, gridSnap);
    const moved = committed.length > 0 ? `${committed.length}個のノートをクオンタイズしました。` : '';
    const skipped = skippedForLoop > 0
      ? `${skippedForLoop}個のノートは、繰り返しの長さや回数を保つために動かしませんでした。`
      : '';
    setKeyboardAnnouncement(moved + skipped || '選択したノートの位置は変わりませんでした。');
  }, [clip, gridSnap, liveSelectedNoteIds]);

  const currentPart = midiParts.find((part) => part.clip.id === clip?.id);
  const expressionMap = project.expressionMaps.find(m => m.trackId === currentPart?.track.id);
  const articulations = useMemo(() => new Map(expressionMap?.articulations.map(a => [a.id, a])), [expressionMap]);
  const partPicker = (
    <label className="pr__field pr__part-picker">
      <span>編集パート</span>
      <select
        aria-label="編集する MIDI パート"
        title={currentPart?.label}
        value={currentPart?.clip.id ?? ''}
        disabled={isRecording || partSwitchLocked || midiParts.length === 0 || (midiParts.length === 1 && !!currentPart)}
        onChange={(event) => {
          const state = useStore.getState();
          if (state.audioRecordingOperationId !== null || state.midiRecordingActive
            || state.projectOperationBusy || state.isProjectTransactionOpen()) return;
          const next = midiParts.find((part) => part.clip.id === event.currentTarget.value);
          if (!next || next === currentPart) return;
          selectNotes([]);
          selectTrack(next.track.id);
          selectClip(next.clip.id);
        }}
      >
        {!currentPart && (
          <option value="" disabled>{midiParts.length === 0 ? 'MIDI クリップなし' : 'MIDI クリップを選ぶ'}</option>
        )}
        {midiParts.map(({ clip: part, label }) => <option key={part.id} value={part.id}>{label}</option>)}
      </select>
    </label>
  );

  if (!clip || clip.type !== 'midi') {
    return (
      <div className="pr">
        <div className="pr__toolbar">{partPicker}</div>
        <div className="empty-hint">
          {midiParts.length > 0 ? '編集パートを選ぶと、ここでノートを編集できます。' : 'MIDIクリップを作ると、ここでノートを編集できます。'}
        </div>
      </div>
    );
  }

  return (
    <div className="pr" ref={rootRef} data-lesson-target="piano-roll">
      <span id={keyboardInstructionsId} className="visually-hidden">
        ノートでは、矢印キーで移動、Shiftと左右矢印で長さ変更、PageUpとPageDownで強さ変更、ShiftとPageUpまたはPageDownで前後のノートへ移動します。Enterで単独選択、Spaceで選択切替、ControlまたはCommandとAで現在クリップの編集音域にある音をすべて選択、ControlまたはCommandとDで複製、Cでコピー、Xで切り取り、Vで貼り付け(再生ヘッドがクリップ内ならその位置、外ならコピーした位置。Shiftも押すと、いつもコピーした位置)、Deleteで削除します。Escapeで入力位置へ戻ります。
      </span>
      <span
        id={keyboardStatusId}
        className="visually-hidden"
        aria-live="polite"
        aria-atomic="true"
      >
        {keyboardAnnouncement}
      </span>
      <div className="pr__toolbar">
        {partPicker}
        <label className="pr__field">
          <span>グリッド</span>
          <select
            value={gridSnap}
            onChange={(e) => setGridSnap(Number(e.target.value))}
            aria-label="グリッド分解能"
          >
            {GRID_SNAP_OPTIONS.map((opt) => (
              <option key={opt} value={opt}>
                {GRID_SNAP_LABELS[opt] ?? `${opt}拍`}
              </option>
            ))}
          </select>
        </label>
        <div className="pr__tools" role="group" aria-label="編集ツール">
          {(
            [
              { id: 'smart', label: 'スマート', title: '標準操作（ドラッグ移動・ダブルクリック追加・範囲選択）' },
              { id: 'pencil', label: '鉛筆', title: 'クリックした位置にすぐ音を置く' },
              { id: 'eraser', label: '消しゴム', title: 'クリックした音を消す' },
              { id: 'select', label: '選択', title: 'ドラッグで範囲選択' },
            ] as const
          ).map((item) => (
            <button
              key={item.id}
              type="button"
              className={`pr__tool-btn${tool === item.id ? ' is-active' : ''}`}
              aria-pressed={tool === item.id}
              title={item.title}
              onClick={() => setTool(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>
        <div className="pr__zoom" role="group" aria-label="横ズーム">
          <button
            type="button"
            onClick={() => setZoomX(Math.max(0.5, editor.zoomX - 0.25))}
            aria-label="ズームアウト"
            title="ズームアウト（Ctrl+ホイール）"
          >
            −
          </button>
          <span
            className="pr__zoom-val"
            title="ダブルクリックで100%へ戻す（Ctrl+ホイールで横ズーム / Alt+ホイールで縦ズーム）"
            onDoubleClick={() => {
              setZoomX(1);
              setVerticalZoomDelta(0);
            }}
          >
            {Math.round(editor.zoomX * 100)}%
          </span>
          <button
            type="button"
            onClick={() => setZoomX(Math.min(4, editor.zoomX + 0.25))}
            aria-label="ズームイン"
            title="ズームイン（Ctrl+ホイール）"
          >
            ＋
          </button>
          <button
            type="button"
            className={`pr__follow-btn${followPlayhead ? ' is-active' : ''}`}
            aria-pressed={followPlayhead}
            aria-label="再生位置を追従"
            title="再生中に画面を自動スクロールして再生位置を追従"
            onClick={() => setFollowPlayhead((prev) => !prev)}
          >
            追従
          </button>
          <button
            type="button"
            className="pr__fit-btn"
            aria-label="音の高さへスクロール"
            title="クリップ内の音の高さへ中央スクロール"
            onClick={() => {
              const scroller = scrollRef.current;
              if (!scroller) return;
              const targetMidi =
                visibleNotes.length > 0
                  ? Math.round(
                      visibleNotes.reduce((sum, n) => sum + n.pitch, 0) / visibleNotes.length,
                    )
                  : 60;
              const rowIndex = Math.max(0, Math.min(rows.length - 1, PIANO_HIGH_MIDI - targetMidi));
              const targetY = Math.max(0, rowIndex * rowHeight - scroller.clientHeight / 2);
              scroller.scrollTop = targetY;
            }}
          >
            ↕
          </button>
        </div>
        <div className="pr__zoom" role="group" aria-label="クリップボード">
          <button
            type="button"
            className="pr__icon-btn"
            disabled={liveSelectedNoteIds.length === 0}
            aria-label="コピー"
            aria-keyshortcuts="Control+C Meta+C"
            title="選んだ音をコピー(Ctrl+C / Mac は Cmd+C)"
            onClick={copySelection}
          >
            ⧉
          </button>
          <button
            type="button"
            className="pr__icon-btn"
            disabled={liveSelectedNoteIds.length === 0}
            aria-label="切り取り"
            aria-keyshortcuts="Control+X Meta+X"
            title="選んだ音を切り取り(Ctrl+X / Mac は Cmd+X)"
            onClick={cutSelection}
          >
            <IconCut />
          </button>
          <button
            type="button"
            className="pr__icon-btn"
            disabled={noteClipboard === null}
            aria-label="貼り付け"
            aria-keyshortcuts="Control+V Meta+V"
            title="貼り付け(Ctrl+V)。再生ヘッドがこのクリップの中なら、いちばん早い音を再生ヘッドの位置に置きます。外なら、コピーした時と同じ位置に置きます"
            onClick={() => pasteNotes('auto')}
          >
            <IconPaste />
          </button>
          <button
            type="button"
            className="pr__icon-btn"
            disabled={noteClipboard === null}
            aria-label="元の位置に貼り付け"
            aria-keyshortcuts="Control+Shift+V Meta+Shift+V"
            title="元の位置に貼り付け(Ctrl+Shift+V)。再生ヘッドの位置にかかわらず、コピーした時と同じ位置(クリップの先頭から数えた位置)に貼り付けます"
            onClick={() => pasteNotes('original')}
          >
            <IconPasteInPlace />
          </button>
        </div>
        <NoteGroovePopover
          clipId={clip.id}
          noteIds={liveSelectedNoteIds}
          gridSnap={gridSnap}
          onAnnounce={setEditMessage}
          onStepStarted={() => gridRef.current?.focus()}
        />
        <div className="pr__zoom" role="group" aria-label="選んだ音の高さ">
          <button
            type="button"
            className="pr__icon-btn"
            disabled={liveSelectedNoteIds.length === 0}
            aria-label="選んだ音を半音上げる"
            title="選んだ音を半音上げる"
            onClick={() => transposeSelection({ semitones: 1 })}
          >
            +1
          </button>
          <button
            type="button"
            className="pr__icon-btn"
            disabled={liveSelectedNoteIds.length === 0}
            aria-label="選んだ音を半音下げる"
            title="選んだ音を半音下げる"
            onClick={() => transposeSelection({ semitones: -1 })}
          >
            −1
          </button>
          <button
            type="button"
            className="pr__icon-btn"
            disabled={liveSelectedNoteIds.length === 0}
            aria-label="選んだ音を1オクターブ上げる"
            title="選んだ音を1オクターブ上げる"
            onClick={() => transposeSelection({ semitones: 12 })}
          >
            +8va
          </button>
          <button
            type="button"
            className="pr__icon-btn"
            disabled={liveSelectedNoteIds.length === 0}
            aria-label="選んだ音を1オクターブ下げる"
            title="選んだ音を1オクターブ下げる"
            onClick={() => transposeSelection({ semitones: -12 })}
          >
            −8va
          </button>
        </div>
        <div className="pr__popover-anchor">
          <button
            type="button"
            aria-expanded={scaleMenuOpen}
            aria-controls={scaleMenuId}
            title="スケールに沿って動かす・スケールに合わせる"
            onClick={() => setScaleMenuOpen((open) => !open)}
          >
            移調…
          </button>
          {scaleMenuOpen ? (
            <div
              id={scaleMenuId}
              className="pr__popover"
              role="group"
              aria-label="スケールに沿った移調"
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.stopPropagation();
                  setScaleMenuOpen(false);
                }
              }}
            >
              <div className="pr__zoom">
                <label className="pr__field">
                  <span>段数</span>
                  <select
                    value={degreeStep}
                    onChange={(e) => setDegreeStep(Number(e.target.value))}
                    aria-label="スケールに沿って動かす段数"
                  >
                    {[1, 2, 3, 4, 5, 6, 7].map((step) => (
                      <option key={step} value={step}>
                        {step}段
                      </option>
                    ))}
                  </select>
                </label>
                <button
                  type="button"
                  disabled={liveSelectedNoteIds.length === 0}
                  aria-label="選んだ音をスケールに沿って上げる"
                  title="曲のキーとスケールの音を、選んだ段数だけたどって上げます。スケール外の音は、上のいちばん近いスケールの音までを1段と数えます"
                  onClick={() => transposeSelection({ degrees: degreeStep })}
                >
                  スケール↑
                </button>
                <button
                  type="button"
                  disabled={liveSelectedNoteIds.length === 0}
                  aria-label="選んだ音をスケールに沿って下げる"
                  title="曲のキーとスケールの音を、選んだ段数だけたどって下げます。スケール外の音は、下のいちばん近いスケールの音までを1段と数えます"
                  onClick={() => transposeSelection({ degrees: -degreeStep })}
                >
                  スケール↓
                </button>
              </div>
              <button
                type="button"
                disabled={liveSelectedNoteIds.length === 0}
                title={FIT_TO_SCALE_HELP}
                onClick={fitSelectionToScale}
              >
                スケールに合わせる(選んだ音だけ)
              </button>
              <p className="pr__popover-help">
                「スケールに合わせる」は使っても使わなくてもかまいません。{FIT_TO_SCALE_HELP}
              </p>
            </div>
          ) : null}
        </div>
        <div className="pr__view-opts" role="group" aria-label="表示の補助(表示だけで、曲は変わりません)">
          <label className="pr__field">
            <input
              type="checkbox"
              aria-label="ゴースト(ほかのノートを薄く重ねる)"
              checked={editor.ghostNotes}
              onChange={() => toggleGhostNotes()}
            />
            <span title="ほかのクリップのノートを薄く重ねて表示します">ゴースト</span>
          </label>
          {editor.ghostNotes && comparisonTracks.length > 0 && (
            <label className="pr__field pr__part-picker">
              <span>比較パート</span>
              <select
                aria-label="ゴースト表示パート"
                title={comparisonTracks.find((track) => track.id === filterTrackId)?.name ?? 'すべての比較パート'}
                value={filterTrackId ?? ''}
                onChange={(event) => {
                  const trackId = event.currentTarget.value;
                  setGhostTrack(trackId ? { trackId, projectId: project.id, activationId } : null);
                }}
              >
                <option value="">すべての比較パート</option>
                {comparisonTracks.map((track) => <option key={track.id} value={track.id}>{track.name}</option>)}
              </select>
            </label>
          )}
          <label className="pr__field">
            <input
              type="checkbox"
              aria-label="役割色(音の役割で色分け)"
              checked={editor.noteRoleColors}
              onChange={() => toggleNoteRoleColors()}
            />
            <span title="コードの音・スケールの音・スケールの外の音を色と記号で分けます">役割色</span>
          </label>
          <FeatureHint id="scaleSnapAndRole" />
        </div>
        <button
          type="button"
          className="pr__icon-btn"
          aria-label="操作のヒント"
          title={PIANO_ROLL_HINT}
          onClick={() => setEditMessage(PIANO_ROLL_HINT)}
        >
          ?
        </button>
        {/* クオンタイズはツールバーの最後に置き、Tab で次にノートへ進む順序を保つ。 */}
        <button
          type="button"
          disabled={liveSelectedNoteIds.length === 0}
          aria-keyshortcuts="Q"
          aria-label="選択ノートをクオンタイズ"
          title="選択ノートをクオンタイズ(フォーカス中にQ)"
          onClick={quantizeSelection}
          onKeyDown={(event) => {
            if (
              !event.repeat &&
              event.key.toLowerCase() === 'q' &&
              !event.altKey &&
              !event.ctrlKey &&
              !event.metaKey &&
              !event.shiftKey
            ) {
              event.preventDefault();
              quantizeSelection();
            }
          }}
        >
          クオンタイズ
        </button>
        {editor.noteRoleColors ? (
          <ul className="pr__legend pr__legend--overlay" aria-label="色分けの見かた">
            <li className="pr__legend-item pr__note--chordTone">● コードの音</li>
            <li className="pr__legend-item pr__note--scaleTone">○ スケールの音(経過音にも使えます)</li>
            <li className="pr__legend-item pr__note--outside">◇ スケールの外の音(経過音などで使えます)</li>
          </ul>
        ) : null}
        {currentPart?.track.type === 'instrument' && (
          <NoteExpressionSection key={JSON.stringify([activationId, currentPart.track.id, clip.id])}
            clipId={clip.id} notes={visibleNotes.filter(n => selected.has(n.id))} map={expressionMap}
            linked={!!currentPart.clip.aliasOf || currentPart.track.clips.some(c => c.aliasOf === clip.id)} />
        )}
        {editMessage !== '' ? (
          <p className="pr__edit-message">
            {editMessage}
          </p>
        ) : null}
      </div>

      {notes.length === 0 && !isRecording && marquee === null && notePreview === null ? (
        <div className="pr-empty-anchor">
          <div className="pr-empty-guide" role="note">
            <strong>まだ音がありません。</strong>
            <span>
              {tool === 'eraser'
                ? '道具を「スマート」か「鉛筆」にすると、音を追加できます。'
                : `グリッドを${tool === 'pencil' ? 'クリック' : 'ダブルクリック'}して音を追加できます${coarsePointer ? '。' : '（Enterキーでも追加できます）。'}`}
            </span>
            <span className="pr-empty-guide__extra">左の ⌨ ボタンから、PC鍵盤で試聴もできます。</span>
          </div>
        </div>
      ) : null}

      <div
        className="pr__scroll"
        ref={scrollRef}
        onScroll={() => notifyTimelineScroll('piano-roll')}
      >
        {hoverCell && clip ? (() => {
          const info = describePianoRollHoverCell({
            pitch: hoverCell.pitch,
            localBeat: hoverCell.startBeat,
            clipStartBeat: clip.startBeat,
            chordAtBeat: scaleInfo.chordAtBeat,
            scalePcs: scaleInfo.scalePcs,
          });
          return (
            <div
              className={`pr__hover-readout is-${info.roleKind}`}
              aria-hidden="true"
            >
              {info.summary}
            </div>
          );
        })() : null}
        <div className="pr__keyboard" style={{ height: gridHeight }}>
          {rows.map((midi) => {
            const pc = ((midi % 12) + 12) % 12;
            const inScale = scaleInfo.scalePcs.has(pc);
            const isC = pc === 0;
            const isHovered = hoverCell?.pitch === midi;
            return (
              <div
                key={midi}
                className={`pr__key${BLACK_KEY_PCS.has(pc) ? ' is-black' : ''}${inScale ? ' is-scale' : ''}${isC ? ' is-c' : ''}${isHovered ? ' is-hovered' : ''}`}
                style={{ height: rowHeight }}
                data-midi={midi}
                onPointerDown={(e) => {
                  if (e.button !== 0) return;
                  previewClipPitch(clip?.id ?? null, midi);
                  if (stepActive) {
                    const result = stepInputPlay(midi);
                    setEditMessage(result.message);
                    setKeyboardAnnouncement(result.message);
                  }
                }}
              >
                {isC || isHovered ? (
                  <span className="pr__key-label">{midiToNoteName(midi)}</span>
                ) : null}
              </div>
            );
          })}
          <ChordToneDots rows={rows} rowHeight={rowHeight} />
        </div>

        <div
          ref={gridRef}
          className={`pr__grid${notePreview ? ' is-dragging' : ''}`}
          role="group"
          tabIndex={visibleNotes.length === 0 ? 0 : -1}
          aria-label={`ピアノロール入力位置。${midiToNoteName(keyboardCursor.pitch)}、${displayBeat(keyboardCursor.startBeat + 1)}拍目`}
          aria-describedby={`${keyboardInstructionsId} ${keyboardStatusId}`}
          aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown Home End Enter Space"
          data-shortcuts-suspended="true"
          style={{
            width: gridWidth,
            height: gridHeight,
            backgroundSize: `${gridSnap * ppb}px 100%`,
          }}
          onPointerDown={onGridPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerCancel}
          onPointerLeave={() => setHoverCell(null)}
          onLostPointerCapture={onPointerCancel}
          onDoubleClick={onGridDoubleClick}
          onKeyDown={onGridKeyDown}
          onFocus={(event) => {
            if (event.target !== event.currentTarget) return;
            setGridKeyboardFocused(true);
            setKeyboardAnnouncement(
              `入力位置は${midiToNoteName(keyboardCursor.pitch)}、${displayBeat(keyboardCursor.startBeat + 1)}拍目です。`,
            );
          }}
          onBlur={(event) => {
            if (event.target === event.currentTarget) setGridKeyboardFocused(false);
          }}
        >
          {/* pitch-row tints */}
          {rows.map((midi, i) => {
            const pc = ((midi % 12) + 12) % 12;
            const inScale = scaleInfo.scalePcs.has(pc);
            const isBlack = BLACK_KEY_PCS.has(pc);
            return (
              <div
                key={midi}
                className={`pr__row${inScale ? ' is-scale' : ''}${isBlack ? ' is-black' : ''}`}
                style={{ top: i * rowHeight, height: rowHeight }}
              />
            );
          })}

          {/* bar / beat gridlines */}
          {Array.from({ length: Math.ceil(lengthBeats) + 1 }, (_, beat) => (
            <div
              key={`beat-${beat}`}
              className="pr__gridline is-beat"
              style={{ left: beat * ppb }}
            />
          ))}
          {barGuideBeats.map((beat, bar) => (
            <div
              key={`bar-${bar}`}
              className="pr__gridline is-bar"
              style={{ left: beat * ppb }}
            />
          ))}

          {/* chord-tone highlight per region (when C on) */}
          {editor.chordToneHighlight
            ? project.chordTrack.map((chord) => {
                const localStart = Math.max(0, chord.startBeat - clip.startBeat);
                const localEnd = Math.min(
                  clip.lengthBeats,
                  chord.startBeat + chord.durationBeats - clip.startBeat,
                );
                if (localEnd <= localStart) return null;
                return rows.map((midi, i) => {
                  const pc = ((midi % 12) + 12) % 12;
                  const isChordTone = chord.notes
                    .map((n) => ((n % 12) + 12) % 12)
                    .includes(pc);
                  if (!isChordTone) return null;
                  return (
                    <div
                      key={`ct-${chord.id}-${midi}`}
                      className="pr__chordtone"
                      style={{
                        top: i * rowHeight,
                        height: rowHeight,
                        left: localStart * ppb,
                        width: (localEnd - localStart) * ppb,
                      }}
                    />
                  );
                });
              })
            : null}

          {stepActive ? (
            <div
              className="pr__step-cursor"
              style={{ left: (stepCursorTicks / PPQ) * ppb, height: gridHeight }}
              data-testid="step-cursor"
              aria-hidden="true"
            />
          ) : null}

          {gridKeyboardFocused ? (
            <div
              className="pr__keyboard-cursor"
              style={{
                top: (PIANO_HIGH_MIDI - keyboardCursor.pitch) * rowHeight + noteInset,
                left: keyboardCursor.startBeat * ppb,
                width: Math.max(4, Math.min(gridSnap, clip.lengthBeats) * ppb - 1),
                height: rowHeight - noteInset * 2,
              }}
              aria-hidden="true"
            />
          ) : null}

          {/* ghost notes: 表示専用。クリックも選択もできない(pointer-events: none) */}
          {ghostNotes.map((ghost) => {
            const i = PIANO_HIGH_MIDI - ghost.pitch;
            if (i < 0 || i >= rows.length) return null;
            return (
              <div
                key={ghost.key}
                className="pr__ghost"
                data-testid="ghost-note"
                aria-hidden="true"
                style={{
                  top: i * rowHeight + noteInset,
                  left: ghost.startBeat * ppb,
                  width: Math.max(4, ghost.durationBeats * ppb - 1),
                  height: rowHeight - noteInset * 2,
                }}
              />
            );
          })}

          {/* hover pitch row & ghost placement preview */}
          {hoverCell ? (
            <>
              <div
                className="pr__hover-row"
                aria-hidden="true"
                style={{
                  top: (PIANO_HIGH_MIDI - hoverCell.pitch) * rowHeight,
                  height: rowHeight,
                }}
              />
              <div
                className="pr__hover-cell"
                aria-hidden="true"
                style={{
                  top: (PIANO_HIGH_MIDI - hoverCell.pitch) * rowHeight + noteInset,
                  left: hoverCell.startBeat * ppb,
                  width: Math.max(8, gridSnap * ppb - 1),
                  height: rowHeight - noteInset * 2,
                }}
              />
            </>
          ) : null}

          {/* notes */}
          {visibleNotes.map((note) => {
            const displayedNote = previewById.get(note.id) ?? note;
            const i = PIANO_HIGH_MIDI - displayedNote.pitch;
            if (i < 0 || i >= rows.length) return null;
            const pc = ((displayedNote.pitch % 12) + 12) % 12;
            const outOfScale = scaleInfo.scalePcs.size > 0 && !scaleInfo.scalePcs.has(pc);
            const isSelected = selected.has(note.id);
            const isSounding = isNoteSoundingAtBeat(
              transportPhase,
              positionBeat,
              clip.startBeat,
              displayedNote,
            );
            const role = editor.noteRoleColors
              ? classifyNote(
                  displayedNote.pitch,
                  scaleInfo.chordAtBeat(clip.startBeat + displayedNote.startBeat),
                  project.key,
                  project.scale,
                  'chordTone',
                )
              : null;
            const roleText = role && role.label !== '' ? noteColorLabel(role, 'beginner') : '';
            const articulation = note.articulationId ? articulations.get(note.articulationId) : undefined;
            const articulationLabel = articulation ? '、奏法 ' + articulation.name : '';
            const noteWidth = Math.max(4, displayedNote.durationBeats * ppb - 1);
            return (
              <button
                type="button"
                key={note.id}
                ref={(element) => {
                  if (element) noteRefs.current.set(note.id, element);
                  else noteRefs.current.delete(note.id);
                }}
                className={`pr__note${isSelected ? ' is-selected' : ''}${isSounding ? ' is-sounding' : ''}${role ? (role.className !== '' ? ` pr__note--${role.className}` : '') : outOfScale ? ' is-out' : ''}`}
                tabIndex={note.id === focusableNoteId ? 0 : -1}
                aria-label={`${noteAccessibilityLabel(displayedNote, isSelected, !outOfScale)}${roleText ? `、${roleText}` : ''}${articulationLabel}`}
                aria-pressed={isSelected}
                aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown Shift+ArrowLeft Shift+ArrowRight PageUp PageDown Shift+PageUp Shift+PageDown Home End Enter Space Control+A Meta+A Control+D Meta+D Delete Backspace Escape"
                style={{
                  top: i * rowHeight + noteInset,
                  left: displayedNote.startBeat * ppb,
                  width: noteWidth,
                  height: rowHeight - noteInset * 2,
                  opacity: 0.45 + (displayedNote.velocity / 127) * 0.55,
                }}
                onPointerDown={(e) => onNotePointerDown(e, note)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  removeNotes(clip.id, [note.id]);
                }}
                onKeyDown={(event) => onNoteKeyDown(event, note)}
                onFocus={() => {
                  setKeyboardNoteId(note.id);
                  setKeyboardAnnouncement(`${midiToNoteName(displayedNote.pitch)}にフォーカスしました。`);
                }}
                onClick={(event) => {
                  event.stopPropagation();
                  if (event.detail === 0) selectNotes([note.id]);
                }}
                onDoubleClick={(event) => event.stopPropagation()}
                title={`${midiToNoteName(displayedNote.pitch)} / 強さ ${displayedNote.velocity}${roleText ? ` / ${roleText}` : ''}${articulationLabel}`}
              >
                {role && role.symbol !== '' ? (
                  <span className="pr__note-role" aria-hidden="true">{role.symbol}</span>
                ) : null}
                {articulation && noteWidth >= 32 ? (
                  <span className="pr__articulation" aria-hidden="true">{articulation.shortName}</span>
                ) : noteWidth >= 32 ? (
                  <span className="pr__note-name" aria-hidden="true">
                    {midiToNoteName(displayedNote.pitch)}
                  </span>
                ) : null}
                <span className="pr__note-resize" />
              </button>
            );
          })}

          {/* live playhead line synced to transport position */}
          {positionBeat >= clip.startBeat && positionBeat <= clip.startBeat + lengthBeats ? (
            <div
              className={`pr__playhead${transportPhase === 'playing' ? ' is-playing' : ''}`}
              aria-hidden="true"
              style={{ left: (positionBeat - clip.startBeat) * ppb }}
            />
          ) : null}

          {/* Alt-drag copies are visual-only until pointerup commits them. */}
          {notePreview?.mode === 'duplicate'
            ? notePreview.notes.map((note) => {
                const i = PIANO_HIGH_MIDI - note.pitch;
                if (i < 0 || i >= rows.length) return null;
                const pc = ((note.pitch % 12) + 12) % 12;
                const outOfScale = scaleInfo.scalePcs.size > 0 && !scaleInfo.scalePcs.has(pc);
                return (
                  <div
                    key={`preview-${note.id}`}
                    className={`pr__note-preview-copy${outOfScale ? ' is-out' : ''}`}
                    style={{
                      top: i * rowHeight + noteInset,
                      left: note.startBeat * ppb,
                      width: Math.max(4, note.durationBeats * ppb - 1),
                      height: rowHeight - noteInset * 2,
                    }}
                    aria-hidden="true"
                  />
                );
              })
            : null}

          {/* marquee */}
          {marquee ? (
            <div
              className="pr__marquee"
              style={{
                left: marquee.x,
                top: marquee.y,
                width: marquee.w,
                height: marquee.h,
              }}
            />
          ) : null}
        </div>
      </div>

      <BottomLane
        clipId={clip.id}
        clipLengthBeats={clip.lengthBeats}
        notes={visibleNotes}
        controlPoints={clip.controlPoints ?? []}
        ppb={ppb}
        snapBeats={gridSnap}
        width={gridWidth}
        selectedIds={selected}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Velocity lane — drag bars to set the velocity of the hit / selected note.
// ---------------------------------------------------------------------------

const LANE_HEIGHT = 64;

type BottomLaneMode = 'velocity' | MidiControlType;

function BottomLane(props: {
  clipId: string;
  clipLengthBeats: number;
  notes: readonly NoteEvent[];
  controlPoints: readonly MidiControlPoint[];
  ppb: number;
  snapBeats: number;
  width: number;
  selectedIds: ReadonlySet<string>;
}) {
  const { clipId, clipLengthBeats, notes, controlPoints, ppb, snapBeats, width, selectedIds } = props;
  const [mode, setMode] = useState<BottomLaneMode>('velocity');
  const {
    layout: panelLayout,
    setControllerLaneHeight,
    stepControllerLaneHeight,
    resetControllerLaneHeight,
  } = usePanelLayout();
  const laneHeight = panelLayout.controllerLaneHeight ?? LANE_HEIGHT;

  const beginLaneResize = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const startY = event.clientY;
      const startHeight = laneHeight;
      const target = event.currentTarget;
      const pointerId = event.pointerId;
      target.setPointerCapture?.(pointerId);
      const onMove = (moveEvent: PointerEvent) => {
        if (moveEvent.pointerId !== pointerId) return;
        setControllerLaneHeight(startHeight + (startY - moveEvent.clientY));
      };
      const onUp = () => {
        if (target.hasPointerCapture?.(pointerId)) {
          target.releasePointerCapture(pointerId);
        }
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    },
    [laneHeight, setControllerLaneHeight],
  );

  const onLaneResizerKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        stepControllerLaneHeight(PANEL_RESIZE_STEP);
      } else if (event.key === 'ArrowDown') {
        event.preventDefault();
        stepControllerLaneHeight(-PANEL_RESIZE_STEP);
      } else if (event.key === 'Home') {
        event.preventDefault();
        resetControllerLaneHeight();
      }
    },
    [resetControllerLaneHeight, stepControllerLaneHeight],
  );

  return (
    <div className="pr__velocity-wrap" data-quick-target="controller-lane">
      <div
        className="pr__lane-resizer"
        role="separator"
        aria-orientation="horizontal"
        aria-label="表現レーンの高さを調整"
        aria-valuemin={CONTROLLER_LANE_BOUNDS.min}
        aria-valuemax={CONTROLLER_LANE_BOUNDS.max}
        aria-valuenow={laneHeight}
        tabIndex={0}
        title="上下ドラッグで高さを調整（ダブルクリックでリセット）"
        onPointerDown={beginLaneResize}
        onDoubleClick={resetControllerLaneHeight}
        onKeyDown={onLaneResizerKeyDown}
      />
      <div className="pr__velocity">
        <div className="pr__lane-controls">
          <select
            className="pr__lane-select"
            aria-label="表現レーン"
            data-quick-focus
            value={mode}
            onChange={(e) => setMode(e.target.value as BottomLaneMode)}
          >
            <option value="velocity">強さ</option>
            <option value="sustain">{MIDI_CONTROL_LANE_META.sustain.label}</option>
            <option value="pitchBend">{MIDI_CONTROL_LANE_META.pitchBend.label}</option>
            <option value="modulation">{MIDI_CONTROL_LANE_META.modulation.label}</option>
            <option value="expression">{MIDI_CONTROL_LANE_META.expression.label}</option>
          </select>
        </div>
        {mode === 'velocity' ? (
          <VelocityLane
            clipId={clipId}
            notes={notes}
            ppb={ppb}
            width={width}
            height={laneHeight}
            selectedIds={selectedIds}
          />
        ) : (
          <ControllerLane
            clipId={clipId}
            clipLengthBeats={clipLengthBeats}
            control={mode}
            points={controlPoints}
            ppb={ppb}
            snapBeats={snapBeats}
            width={width}
            height={laneHeight}
          />
        )}
      </div>
    </div>
  );
}

function VelocityLane(props: {
  clipId: string;
  notes: readonly NoteEvent[];
  ppb: number;
  width: number;
  height: number;
  selectedIds: ReadonlySet<string>;
}) {
  const { clipId, notes, ppb, width, height, selectedIds } = props;
  const laneRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef<{
    pointerId: number;
    noteId: string;
  } | null>(null);
  const [preview, setPreview] = useState<{ noteId: string; velocity: number } | null>(null);

  const velocityFromY = useCallback((clientY: number): number => {
    const rect = laneRef.current?.getBoundingClientRect();
    if (!rect) return DEFAULT_VELOCITY;
    const ratio = 1 - (clientY - rect.top) / rect.height;
    return Math.max(1, Math.min(127, Math.round(ratio * 127)));
  }, []);

  useEffect(() => {
    draggingRef.current = null;
    setPreview(null);
  }, [clipId]);

  const onBarDown = useCallback(
    (e: React.PointerEvent, noteId: string) => {
      if (draggingRef.current || !e.isPrimary || e.button !== 0) return;
      e.stopPropagation();
      e.preventDefault();
      const velocity = velocityFromY(e.clientY);
      draggingRef.current = { pointerId: e.pointerId, noteId };
      setPreview({ noteId, velocity });
      if (!capturePointer(laneRef.current, e.pointerId)) {
        draggingRef.current = null;
        setPreview(null);
      }
    },
    [velocityFromY],
  );
  const onMove = useCallback(
    (e: React.PointerEvent) => {
      const drag = draggingRef.current;
      if (!drag || e.pointerId !== drag.pointerId) return;
      const velocity = velocityFromY(e.clientY);
      setPreview({ noteId: drag.noteId, velocity });
    },
    [velocityFromY],
  );
  const onUp = useCallback(
    (e: React.PointerEvent) => {
      const drag = draggingRef.current;
      if (!drag || e.pointerId !== drag.pointerId) return;
      const velocity = velocityFromY(e.clientY);
      draggingRef.current = null;
      setPreview(null);
      commitNoteUpdates(clipId, [{ id: drag.noteId, patch: { velocity } }]);
    },
    [clipId, velocityFromY],
  );
  const onCancel = useCallback((e: React.PointerEvent) => {
    const drag = draggingRef.current;
    if (!drag || e.pointerId !== drag.pointerId) return;
    draggingRef.current = null;
    setPreview(null);
  }, []);

  return (
    <div
      ref={laneRef}
      className="pr__velocity-lane"
      style={{ width, height }}
      onPointerMove={onMove}
      onPointerUp={onUp}
      onPointerCancel={onCancel}
      onLostPointerCapture={onCancel}
    >
      {notes.map((note) => {
        const displayedVelocity = preview?.noteId === note.id ? preview.velocity : note.velocity;
        const h = (displayedVelocity / 127) * height;
        const isSel = selectedIds.has(note.id);
        return (
          <div
            key={note.id}
            className={`pr__velbar${isSel ? ' is-selected' : ''}`}
            style={{ left: note.startBeat * ppb, height: h, bottom: 0 }}
            onPointerDown={(e) => onBarDown(e, note.id)}
            title={`強さ ${displayedVelocity}`}
          />
        );
      })}
    </div>
  );
}

function previewClipPitch(clipId: string | null, pitch: number) {
  const track = useStore.getState().project.tracks.find(t => t.clips.some(c => c.id === clipId));
  if (track?.sampler) previewNote(track.instrument, pitch, track);
  else previewNote(track?.instrument, pitch);
}
