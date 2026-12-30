import { collectPlaybackAudioAssetIds } from '@cts/project-model';
// Central Zustand store for Compose Tutor Studio.
//
// Holds the project, transport, editor UI state, panel state, and an
// undo/redo history of project snapshots. Project mutations always bump
// `updatedAt`, push history, and schedule a debounced localStorage save.
// Inside a gesture transaction (one fader drag) mutations keep every normal
// gate but only replace the live project; the commit adds a single undo step
// and the first autosave, and a cancel restores the pre-gesture project.

import { create } from 'zustand';
import {
  ProjectSaveCoordinator,
  type LoadedProject,
  type RepositoryOperation,
  type ProjectRepository,
  type ProjectSummary,
  type RepositoryResult,
  type RetryPolicy,
} from '@cts/project-persistence';
import {
  audioWarpsEqual, equalTrackSamplers,
  clipContentOwnerId,
  adoptRecordedAudioPunch,
  automationTargetTypesForTrack,
  automationTargetKey, automationTargetsForTrack, automationValueRange,
  isSupportedAutomationTarget,
  createEmptyProject,
  decodeProject,
  encodeProjectJson,
  findClip as findProjectClip,
  inspectAudioPunchTarget,
  LEGACY_WAVE5_FORMAT_MESSAGE,
  MAX_AUDIO_TAKES_PER_FOLDER,
  MIN_EVENT_DURATION_BEATS,
  reconcileTrackFolders,
  resolveClipContent,
  splitClip,
  SPLIT_CLIP_MESSAGES,
  type ChordEvent,
  type DrumEvent,
  type DrumLane,
  type MusicalKey,
  type NoteEvent,
  type Project,
  type SplitClipFailure,
  type SplitClipResult,
  type ScaleName,
  type Track,
  type TrackFolder,
  type AutomationParameterGroup, type AutomationTarget,
  type AutomationWriteMode,
} from '@cts/project-model';
import { getScalePitchClasses } from '@cts/theory-engine';
import { createDefaultProject } from './defaultProject';
import { nowIso, uid } from './ids';
import { publishAppEvent } from './appEvents';
import { type SaveFailureCode, toSaveFailure } from './persistence';
import {
  selectedAudioAssetRepository,
  selectedProjectRepository,
} from '../platform/runtime';
import { studioRuntime } from '../platform/runtime';
import {
  AudioAssetRepositoryError,
  type AudioAssetRepository,
} from '../platform/audioAssetRepository';
import {
  clearRendererStorageAndBrowsingData,
  createSecureEraseId,
  nativeLocalDataEraseGateway,
  type NativeLocalDataEraseGateway,
} from '../platform/nativeLocalDataErase';
import {
  nativeAppLifecycleGateway,
  type NativeCloseAuthorization,
} from '../platform/nativeAppLifecycle';
import { hasActiveSidechainChanged, triggerContentChanged } from '../audio/sidechain';
import { layerSignature, insertLanes } from '../audio/automation';
import { effectConfigSignature } from '../audio/effects';
import { hasLiveTrackMixScalarChanged } from '../audio/mixState';
import { checkSplitParity } from '../audio/clipSplitParity';
import { areRendererStorageWritesFenced, fenceRendererStorageWrites } from '../platform/rendererStorageFence';
import { nativeLifecycleGate } from '../platform/nativeLifecycleGate';
import { settleNativeCloseHandoff } from '../platform/nativeCloseHandoff';
import {
  AutomationRecordingCoordinator,
  type AutomationRecordingCommit, type AutomationRecordingBoundary,
  type AutomationRecordingGraphBridge,
  type AutomationRecordingOwnership,
  type AutomationRecordingRuntimeState,
} from '../audio/automationRecording';

import {
  DISCARD_MIDI_TAKE_LABEL,
  feedMidiRecordingEvent,
  refuseMidiRecording,
  startMidiRecording as startMidiTake,
  stopMidiRecording as stopMidiTake,
  type MidiRecordingEvent,
  type MidiRecordingOptions,
  type MidiRecordingRefusal,
  type MidiRecordingSession,
  type MidiRecordingStarted,
  type MidiRecordingStopped,
} from './midiRecording';
import { copyDataProperties, readNoteExpression, sameNoteExpression } from './noteClipboard';
import { noteExceedsRepeatLimitReason } from './repeatClipLimit';

export type EditorView =
  | 'pianoRoll'
  | 'drums'
  | 'arranger'
  | 'automation'
  | 'tempoMap'
  | 'liveLoops'
  | 'comping';

export type PianoRollDisplayMode = 'roll' | 'score';

export type PianoRollTool = 'smart' | 'pencil' | 'eraser' | 'select';
const PIANO_ROLL_TOOL_STORAGE_KEY = 'cts.pianoRollTool';

function loadPianoRollTool(): PianoRollTool {
  try {
    const saved =
      typeof localStorage !== 'undefined'
        ? localStorage.getItem(PIANO_ROLL_TOOL_STORAGE_KEY)
        : null;
    if (saved === 'smart' || saved === 'pencil' || saved === 'eraser' || saved === 'select') {
      return saved;
    }
  } catch {
    // Ignore storage errors in sandboxed contexts.
  }
  return 'smart';
}

export type TransportPhase = 'stopped' | 'starting' | 'playing';

export type AutomationReadScalarCommitMarker = Readonly<{
  playbackRequestId: number;
  targets: readonly AutomationTarget[];
}>;

export type RecordingLatencyCompensationMode = 'calibrated' | 'estimated' | 'off';

export const MIN_RECORDING_LATENCY_ADJUSTMENT_MS = -500;
export const MAX_RECORDING_LATENCY_ADJUSTMENT_MS = 500;
export const MAX_RECORDING_LATENCY_CALIBRATION_SECONDS = 0.5;
export const MIN_RECORDING_LATENCY_CALIBRATION_CONFIDENCE = 0.5;

/**
 * Runtime-only evidence from one physical output-to-input loopback.
 *
 * The profile is deliberately scoped to an exact input and AudioContext
 * generation. The browser does not expose a reliable system-output identity,
 * so the UI also tells users to recalibrate after changing the output route.
 */
export type RecordingLatencyCalibration = Readonly<{
  inputDeviceId: string;
  contextGeneration: number;
  sampleRate: number;
  latencyFrames: number;
  confidence: number;
}>;

export type AudioIssue =
  | 'start-failed'
  | 'event-limit-exceeded'
  | 'audio-asset-missing'
  | 'audio-asset-changed'
  | 'audio-asset-unavailable'
  | 'audio-decode-failed'
  | 'audio-warp-failed'
  | 'audio-resource-limit'
  | 'interrupted'
  | null;

export type TransportState = {
  /** Confirmed lifecycle state. `starting` is intent, `playing` means audio started. */
  phase: TransportPhase;
  /** Backward-compatible convenience flag; true only while audio is confirmed playing. */
  isPlaying: boolean;
  /** Monotonic generation used to reject stale async audio callbacks. */
  playbackRequestId: number;
  /** Persistent, beginner-facing audio problem until retry or explicit dismissal. */
  audioIssue: AudioIssue;
  positionBeat: number;
  loopEnabled: boolean;
  loopStartBeat: number;
  loopEndBeat: number;
  /** Runtime-only Auto Punch locators; independent from the cycle loop range. */
  punchEnabled: boolean;
  punchInBeat: number;
  punchOutBeat: number;
  punchPreRollBeats: number;
  punchPostRollBeats: number;
  metronome: boolean;
};

export type AudioRecordingCyclePlayback = Readonly<{
  loopStartBeat: number;
  loopEndBeat: number;
  passCount: number;
}>;

export type AudioRecordingPunchPlayback = Readonly<{
  targetTrackId: string;
  punchInBeat: number;
  punchOutBeat: number;
  playbackEndBeat: number;
}>;

export type EditorState = {
  activeView: EditorView;
  automationKey?: string;
  selectedTrackId: string | null;
  selectedClipId: string | null;
  selectedTakeFolderId: string | null;
  selectedMidiTakeFolderId?: string | null;
  midiFocus?: MidiFocus & { message: string };
  selectedChordId: string | null;
  selectedNoteIds: string[];
  scaleSnap: boolean;
  chordToneHighlight: boolean;
  /** 表示専用: ほかのクリップのノートを薄く重ねる(UI 状態のみ。保存しない)。 */
  ghostNotes: boolean;
  /** 表示専用: ノートを音の役割(コードの音・スケールの音・スケール外)で色分けする。 */
  noteRoleColors: boolean;
  zoomX: number;
  /** 表示専用: ピアノロールタブ内の「ロール / 楽譜」切替。保存しない。 */
  pianoRollMode: PianoRollDisplayMode;
  pianoRollTool: PianoRollTool;
  /** 表示専用: ミキサーの周波数メーターを開いているか。保存しない。 */
  spectrumOpen: boolean;
  /** 増えるたびにミキサーを展開する(機能検索などからの依頼)。保存しない。 */
  mixerExpandedRequest: number;
};

const HISTORY_CAP = 100;
const SAVE_DEBOUNCE_MS = 2000;
const SAVE_MAX_WAIT_MS = 30_000;
const RECORDING_CLOSE_BLOCKED_NOTICE =
  'マイク録音または音声素材の保存中なので、まだ終了できません。録音を終了して保存するか、録音を破棄してからもう一度お試しください。';

/** null is proven empty; undefined deliberately requests head repair. */
function expectedHeadForLoaded(loaded: LoadedProject | null): string | null | undefined {
  if (loaded === null) return null;
  return loaded.headVersion === null ? undefined : loaded.headVersion;
}

export type ProjectSaveState = {
  phase: 'idle' | 'pending' | 'saved' | 'error';
  projectId: string;
  /** Distinguishes re-opening/replacing the same project id. */
  activationId: string;
  /** Monotonically increases for each in-memory project edit. */
  revision: number;
  /** The latest revision confirmed written to persistent storage. */
  persistedRevision: number;
  /** Latest revision acknowledged by canonical storage or native crash draft. */
  protectedRevision: number;
  crashProtectionAvailable: boolean;
  protectionFailed: boolean;
  /** Actual completion time of the latest successful save. */
  lastSavedAt: string | null;
  failure: SaveFailureCode | null;
  retry: RetryPolicy | null;
};

/** Play during a MIDI take would start the clock mid-take and shift the recorded notes later. */
export const MIDI_RECORDING_PLAY_REFUSAL = '録音中は再生できません。録音を止めてから再生してください。';

export type PersistenceNotice = Readonly<{
  kind: 'recovered' | 'warning';
  message: string;
}>;

export type AudioAssetRuntimeIssue = 'missing' | 'changed' | 'unavailable';

export type LocalDataEraseState = Readonly<{
  phase:
    | 'idle'
    | 'quiescing'
    | 'native-pending'
    | 'renderer-clearing'
    /** App data is gone and the final native window-close request is in flight. */
    | 'erase-close-pending'
    /** Native accepted window destruction; no retry is safe in this process. */
    | 'erase-close-accepted'
    /** Final close was dispatched, but its response is unknown; retry is unsafe. */
    | 'erase-close-unknown'
    | 'failed'
    /** Normal close was dispatched, but its final native response is unknown. */
    | 'close-handoff';
  eraseId: string | null;
  message: string | null;
}>;

export type LocalDataEraseStoreDependencies = Readonly<{
  gateway: NativeLocalDataEraseGateway;
  clearRendererData: () => Promise<void>;
  finishClose: (
    authorization: NativeCloseAuthorization,
  ) => Promise<boolean> | boolean;
  closeHandoffTimeoutMs?: number;
  createEraseId?: () => string | null;
  fenceWrites?: () => void;
  /** Synchronous mutual exclusion with the native normal-close pipeline. */
  tryClaimErase?: () => boolean;
}>;

export type StudioStoreOptions = Readonly<{
  /** null explicitly disables the desktop-only erasure command. */
  localDataErase?: LocalDataEraseStoreDependencies | null;
  audioAssetRepository?: AudioAssetRepository;
}>;

export type VerifiedRecordingAudioAssetAddition = Readonly<{
  operationId: number;
  expectedSnapshot: Project;
  verifiedAudioAssetId: string;
  nextProject: Project;
}>;

export type VerifiedCycleRecordingAddition = Readonly<{
  operationId: number;
  expectedSnapshot: Project;
  verifiedAudioAssetIds: readonly string[];
  folderId: string;
  nextProject: Project;
}>;

export type VerifiedPunchRecordingProof = Readonly<{
  mode: 'empty-window' | 'created-folder' | 'appended-folder';
  trackId: string;
  folderId: string | null;
  createdClipId: string | null;
  createdTakeId: string | null;
  preservedOuterClipIds: readonly string[];
  punchInBeat: number;
  punchOutBeat: number;
}>;

export type VerifiedPunchRecordingAddition = Readonly<{
  operationId: number;
  expectedSnapshot: Project;
  verifiedAudioAssetId: string;
  proof: VerifiedPunchRecordingProof;
  nextProject: Project;
}>;

export type StorageMaintenanceRefusal =
  | 'persistence-not-ready' | 'local-data-erase' | 'project-busy' | 'audio-recording'
  | 'midi-recording' | 'transport-active' | 'edit-in-progress' | 'save-unsettled';
export type StorageMaintenanceOutcome<T> =
  | Readonly<{ ran: true; value: T }>
  | Readonly<{ ran: false; reason: StorageMaintenanceRefusal }>;

export type StoreState = {
  runExclusiveStorageMaintenance: <T>(operation: () => Promise<T>) => Promise<StorageMaintenanceOutcome<T>>;
  project: Project;
  /** Session-only track grouping and disclosure state. */
  trackFolders: readonly TrackFolder[];
  transport: TransportState;
  editor: EditorState;
  tutorialPanelOpen: boolean;
  /** Free-form inspector content state (e.g. selected chord summary). */
  inspector: { content: string | null };
  saveState: ProjectSaveState;
  persistenceReady: boolean;
  /** True while a project-level load/create/import/delete transition owns persistence. */
  projectOperationBusy: boolean;
  /** Runtime-only token protecting an in-flight microphone take and its asset commit. */
  audioRecordingOperationId: number | null;
  midiRecordingActive: boolean;
  midiRecordingStopFailure: MidiRecordingRefusal | null;
  /** Runtime-only single-input destination. Never serialized into the Project. */
  armedAudioTrackId: string | null;
  /** Runtime-only host device preference. Never serialized into the Project. */
  preferredMicrophoneInputDeviceId: string | null;
  /** Runtime-only recording placement policy. Never serialized into the Project. */
  recordingLatencyCompensationMode: RecordingLatencyCompensationMode;
  /** Runtime-only physical loopback evidence. Never serialized into the Project. */
  recordingLatencyCalibration: RecordingLatencyCalibration | null;
  /** Positive values move a recorded take earlier; negative values move it later. */
  recordingLatencyAdjustmentMs: number;
  localDataErase: LocalDataEraseState;
  persistenceNotice: PersistenceNotice | null;
  savedProjects: readonly ProjectSummary[];
  /** Runtime-only evidence; Project metadata remains intact for relink/recovery. */
  audioAssetIssues: Readonly<Record<string, AudioAssetRuntimeIssue>>;
  /** Runtime-only A/B bypass. The selected clip's persisted edit remains untouched. */
  audioWarpAuditionClipId: string | null;
  /** Runtime-only Track automation modes and one-pass capture visibility. */
  automationRecording: AutomationRecordingRuntimeState;
  /** One synchronous publication marker consumed by the audio bridge. */
  automationRecordingCommitRequestId: number | null;
  /** Target-scoped live update marker for a scalar edit on a Read Track. */
  automationReadScalarCommit: AutomationReadScalarCommitMarker | null;

  // history
  past: Project[];
  future: Project[];

  /** Generic escape hatch: apply an immutable project change (bumps updatedAt, pushes history, saves). */
  applyMixerProjectChange: (expected: Project, candidate: Project, token?: object) => boolean;
  applyProjectChange: (fn: (p: Project) => Project) => boolean;
  splitClipAtBeat: (clipId: string, beat: unknown) => SplitClipResult;
  /** Adopt exactly one already-stored ReadyAudioAsset without re-reading it. */
  applyVerifiedAudioAssetAddition: (
    fn: (p: Project) => Project,
    verifiedAudioAssetId: string,
  ) => boolean;
  /** Commit exactly one recording-owned asset/clip addition against its frozen snapshot. */
  applyVerifiedRecordingAudioAssetAddition: (
    addition: VerifiedRecordingAudioAssetAddition,
  ) => boolean;
  applyVerifiedRecordingSequence: (steps: readonly VerifiedRecordingAudioAssetAddition[]) => boolean;
  /** Commit one complete cycle-recording take folder against its frozen snapshot. */
  applyVerifiedCycleRecordingAddition: (
    addition: VerifiedCycleRecordingAddition,
  ) => boolean;
  /** Commit one bounded non-destructive Auto Punch edit against its snapshot. */
  applyVerifiedPunchRecordingAddition: (
    addition: VerifiedPunchRecordingAddition,
  ) => boolean;

  // project metadata actions
  setBpm: (bpm: number) => void;
  setKey: (key: MusicalKey) => void;
  setScale: (scale: ScaleName) => void;
  setTitle: (title: string) => void;

  // chord actions
  addChord: (symbol: string, startBeat: number, durationBeats: number) => void;
  updateChord: (id: string, patch: Partial<Omit<ChordEvent, 'id'>>) => void;
  removeChord: (id: string) => void;

  // note actions
  addNote: (clipId: string, note: Omit<NoteEvent, 'id'> & { id?: string }) => void;
  updateNote: (clipId: string, noteId: string, patch: Partial<Omit<NoteEvent, 'id'>>) => void;
  removeNote: (clipId: string, noteId: string) => void;

  // drum actions
  /** Returns true only when the requested step change was adopted by the project. */
  toggleDrumStep: (clipId: string, lane: DrumLane, stepIndex: number) => boolean;

  // mixer actions
  setTrackVolume: (trackId: string, volume: number, transactionToken?: object) => void;
  setTrackPan: (trackId: string, pan: number, transactionToken?: object) => void;
  toggleMute: (trackId: string) => void;
  toggleSolo: (trackId: string) => void;

  // automation recording (runtime-only)
  setAutomationGroupSuspended: (group: AutomationParameterGroup, suspended: boolean) => boolean;
  setAutomationCrossoverEnabled: (enabled: boolean) => void;
  advanceAutomationRecordingCycle: (requestId: number) => boolean;
  setTrackAutomationMode: (trackId: string, mode: AutomationWriteMode) => boolean;
  beginAutomationGesture: (target: AutomationTarget, value: number) => boolean;
  updateAutomationGesture: (target: AutomationTarget, value: number) => boolean;
  endAutomationGesture: (target: AutomationTarget) => boolean;
  endActiveAutomationGestures: () => boolean;
  attachAutomationPlaybackRuntime: (
    requestId: number,
    currentBeat: () => number,
    graph: AutomationRecordingGraphBridge,
  ) => boolean;
  detachAutomationPlaybackRuntime: (ownership: AutomationRecordingOwnership) => void;
  finalizeAutomationRecording: (
    boundary: AutomationRecordingBoundary,
    explicitBeat?: number,
  ) => boolean;
  cancelAutomationRecording: () => boolean;

  // selection (UI-only, no history)
  openAutomationTarget: (target: AutomationTarget) => void;
  selectTrack: (trackId: string | null) => void;
  selectClip: (clipId: string | null) => void;
  selectTakeFolder: (folderId: string | null) => void;
  selectChord: (chordId: string | null) => void;
  selectNotes: (noteIds: string[]) => void;

  // editor toggles (UI-only)
  setActiveView: (view: EditorView) => void;
  toggleScaleSnap: () => void;
  toggleChordToneHighlight: () => void;
  toggleGhostNotes: () => void;
  toggleNoteRoleColors: () => void;
  setZoomX: (zoomX: number) => void;
  setPianoRollTool: (tool: PianoRollTool) => void;
  setPianoRollMode: (mode: PianoRollDisplayMode) => void;
  setSpectrumOpen: (open: boolean) => void;
  requestExpandMixer: () => void;
  toggleTutorialPanel: () => void;
  setInspectorContent: (content: string | null) => void;
  /**
   * Select one edited Audio Clip whose next live playback uses the original
   * audio. This never enters Project history or persistence.
   */
  setAudioWarpAuditionClipId: (clipId: string | null) => boolean;

  // transport
  //
  // The store owns play/stop *intent* and position semantics only; the audio
  // engine subscribes to these via `initAudioBridge()` (src/audio/playback.ts)
  // so the store never imports audio code.
  play: () => void;
  /**
   * Start the exact playback generation paired with an owned microphone take.
   * Returns its request id, or null when the operation/position is no longer valid.
   */
  startAudioRecordingPlayback: (
    operationId: number,
    startBeat: number,
    cycle?: AudioRecordingCyclePlayback,
    punch?: AudioRecordingPunchPlayback,
  ) => number | null;
  /** Confirm an audio start only when it still belongs to the active request. */
  confirmPlaybackStarted: (requestId: number) => void;
  /** Reject a failed audio start only when it still belongs to the active request. */
  failPlaybackStart: (
    requestId: number,
    issue?: Exclude<AudioIssue, null | 'interrupted'>,
  ) => void;
  /** Stop a confirmed/current request after an output or bounded-resource interruption. */
  interruptPlayback: (
    requestId: number,
    issue?: 'interrupted' | 'audio-resource-limit',
  ) => void;
  /** Rewind after the scheduler reaches the natural end of the active request. */
  finishPlayback: (requestId: number) => void;
  clearAudioIssue: () => void;
  /**
   * Stop playback.
   *  - while starting or playing: cancel/pause, keeping the current position
   *    (so a re-press of play resumes from where it stopped);
   *  - while already stopped (or with `reset` true): rewind to beat 0.
   */
  stop: (reset?: boolean) => void;
  setPosition: (beat: number) => void;
  /** Scheduler-owned playhead update; never treated as a user seek. */
  updatePlaybackPosition: (requestId: number, beat: number) => void;
  /** Adopt an exact scheduler-safe runtime loop and enable it without touching Project/history. */
  setLoopRange: (startBeat: number, endBeat: number) => boolean;
  toggleLoop: () => void;
  setPunchRange: (punchInBeat: number, punchOutBeat: number) => boolean;
  setPunchRoll: (preRollBeats: number, postRollBeats: number) => boolean;
  togglePunch: () => void;
  toggleMetronome: () => void;

  // MIDI recording lifecycle (runtime-only)
  startMidiRecording: (options: MidiRecordingOptions, elapsed?: () => number) => MidiRecordingStarted | MidiRecordingRefusal;
  feedMidiRecording: (event: MidiRecordingEvent) => void;
  stopMidiRecording: (stop?: { timeSec: number }) => MidiRecordingStopped | MidiRecordingRefusal | null;
  finalizeMidiRecording: () => boolean;
  discardMidiRecording: () => void;

  // microphone recording lifecycle (runtime-only)
  /**
   * Arm exactly one existing Audio Track, toggle the same Track off, or pass
   * null to disarm explicitly.
   * Returns false while recording/project lifecycle work owns the store or
   * when the requested track is not an Audio Track.
   */
  setAudioTrackArmed: (trackId: string | null) => boolean;
  /** Select a host microphone input, or null for the host default. */
  setPreferredMicrophoneInputDeviceId: (deviceId: string | null) => boolean;
  setRecordingLatencyCompensationMode: (mode: RecordingLatencyCompensationMode) => boolean;
  /** Adopt calibration only for the exact operation and currently selected input. */
  commitRecordingLatencyCalibration: (
    operationId: number,
    calibration: RecordingLatencyCalibration,
  ) => boolean;
  /** Invalidate stale loopback evidence without touching Project/history. */
  clearRecordingLatencyCalibration: () => boolean;
  setRecordingLatencyAdjustmentMs: (milliseconds: number) => boolean;
  tryBeginAudioRecordingOperation: () => number | null;
  finishAudioRecordingOperation: (operationId: number) => void;

  // history actions
  undo: () => void;
  redo: () => void;
  canUndo: () => boolean;
  canRedo: () => boolean;
  /**
   * Open an app-wide edit transaction with a fresh token.
   * Every edit keeps the normal gates. Commit records one Undo step and
   * schedules one autosave. Audio and automation recording refuse a begin.
   * An interruptible transaction commits before edits from another owner.
   */
  beginProjectTransaction: (token: object, pointerId?: number, mode?: 'interruptible') => boolean;
  commitProjectTransaction: (token: object) => boolean;
  /** Restore the pre-gesture project without changing history or transport. */
  cancelProjectTransaction: (token: object) => boolean;
  /** Commit the app-wide transaction at a lifecycle boundary. */
  finalizeProjectTransaction: () => void;
  isProjectTransactionOpen: () => boolean;
  ownsProjectTransaction: (token: object, pointerId?: number) => boolean;
  /** The last committed project: the pre-gesture project while a transaction is open. */
  committedProject: () => Project;

  // persistence
  initializePersistence: () => Promise<void>;
  saveToLocalStorage: () => Promise<boolean>;
  /** Flush queued work through the async repository. */
  flushPendingSave: () => Promise<boolean>;
  /** Page lifecycle escape hatch; never claims success for async-only storage. */
  flushPendingSaveSynchronously: () => boolean;
  /** Synchronously blocks project mutations while native close owns durability. */
  tryBeginNativeClose: () => boolean;
  /** Releases a reversible native-close mutation fence after close was blocked. */
  cancelNativeClose: () => void;
  refreshSavedProjects: () => Promise<boolean>;
  listSavedProjects: () => readonly ProjectSummary[];
  createNewProject: (title?: string) => Promise<boolean>;
  deleteProject: (id: string) => Promise<boolean>;
  /** Load a saved project by id into the store (resets history + selection). */
  loadProjectById: (id: string) => Promise<boolean>;
  /** Open a retained recovery/intent branch as a fresh project copy. */
  recoverProjectBranch: (projectId: string, branchId: string) => Promise<boolean>;
  /** Replace the whole project (e.g. template instantiation / file import). */
  replaceProject: (project: Project, options?: { requireAudioAssets: boolean }) => Promise<boolean>;
  clearPersistenceNotice: () => void;
  refreshAudioAssetIssues: () => Promise<void>;
  /** Permanently seals this renderer and removes every native/local datum. */
  eraseAllLocalData: () => Promise<boolean>;
  /** Fail closed after the final normal-close IPC may have destroyed the window. */
  markNativeCloseHandoffUnknown: () => void;
};

// ---------------------------------------------------------------------------
// State builders.
// ---------------------------------------------------------------------------
function makeTransport(playbackRequestId = 0): TransportState {
  return {
    phase: 'stopped',
    isPlaying: false,
    playbackRequestId,
    audioIssue: null,
    positionBeat: 0,
    loopEnabled: false,
    loopStartBeat: 0,
    loopEndBeat: 0,
    punchEnabled: false,
    punchInBeat: 0,
    punchOutBeat: 0,
    punchPreRollBeats: 4,
    punchPostRollBeats: 4,
    metronome: false,
  };
}

function transportProjectLengthBeats(project: Project): number {
  const length = project.lengthBeats;
  return Number.isFinite(length) && length > 0 ? length : 0;
}

function safeTransportPosition(positionBeat: number, projectLength: number): number {
  if (!Number.isFinite(positionBeat) || projectLength <= 0) return 0;
  return Math.min(projectLength, Math.max(0, positionBeat));
}

export function safeLoopBounds(
  startBeat: number,
  endBeat: number,
  projectLength: number,
): { startBeat: number; endBeat: number } {
  if (projectLength <= 0) return { startBeat: 0, endBeat: 0 };
  if (!Number.isFinite(startBeat) || !Number.isFinite(endBeat)) {
    return { startBeat: 0, endBeat: projectLength };
  }

  const safeStart = Math.min(projectLength, Math.max(0, startBeat));
  const safeEnd = Math.min(projectLength, Math.max(0, endBeat));
  return safeEnd > safeStart
    ? { startBeat: safeStart, endBeat: safeEnd }
    : { startBeat: 0, endBeat: projectLength };
}

export function isExactLoopRangeValid(
  startBeat: number,
  endBeat: number,
  projectLength: number,
): boolean {
  return (
    Number.isFinite(startBeat)
    && Number.isFinite(endBeat)
    && Number.isFinite(projectLength)
    && projectLength > 0
    && startBeat >= 0
    && endBeat <= projectLength
    && endBeat - startBeat >= MIN_EVENT_DURATION_BEATS
  );
}

function numberRecordsEqual(
  left: Readonly<Record<string, number>> | undefined,
  right: Readonly<Record<string, number>> | undefined,
): boolean {
  if (left === right) return true;
  const leftKeys = left ? Object.keys(left) : [];
  const rightKeys = right ? Object.keys(right) : [];
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every(
    (key) =>
      Object.prototype.hasOwnProperty.call(right, key) &&
      Object.is(left?.[key], right?.[key]),
  );
}

function instrumentTopologyEqual(left: Track, right: Track): boolean {
  if (left.instrument === right.instrument) return true;
  if (!left.instrument || !right.instrument) return false;
  return (
    left.instrument.type === right.instrument.type &&
    left.instrument.preset === right.instrument.preset &&
    numberRecordsEqual(left.instrument.params, right.instrument.params)
  );
}

function clipTopologyEqual(
  left: Track['clips'][number],
  right: Track['clips'][number],
): boolean {
  if (left === right) return true;
  const leftGroove = left.drumGroove;
  const rightGroove = right.drumGroove;
  const grooveEqual =
    leftGroove === rightGroove ||
    (leftGroove !== undefined &&
      rightGroove !== undefined &&
      leftGroove.swing === rightGroove.swing &&
      leftGroove.probability === rightGroove.probability &&
      leftGroove.humanizeVelocity === rightGroove.humanizeVelocity &&
      leftGroove.seed === rightGroove.seed);
  const warpEqual =
    left.audioWarp === right.audioWarp
    || (
      left.audioWarp !== undefined
      && right.audioWarp !== undefined
      && audioWarpsEqual(left.audioWarp, right.audioWarp)
    );

  return (
    left.id === right.id &&
    left.trackId === right.trackId &&
    left.type === right.type &&
    left.startBeat === right.startBeat &&
    left.lengthBeats === right.lengthBeats &&
    left.loop === right.loop &&
    left.aliasOf === right.aliasOf &&
    left.stepsPerBar === right.stepsPerBar &&
    left.audioAssetId === right.audioAssetId &&
    left.sourceStartFrame === right.sourceStartFrame &&
    left.sourceFrameCount === right.sourceFrameCount &&
    left.fadeInFrames === right.fadeInFrames &&
    left.fadeOutFrames === right.fadeOutFrames &&
    left.gainDb === right.gainDb &&
    warpEqual &&
    grooveEqual
  );
}

function audioAssetTopologyEqual(left: Project, right: Project): boolean {
  const referenced = (p: Project) => {
    const ids = collectPlaybackAudioAssetIds(p);
    return p.audioAssets.filter(asset => ids.has(asset.id));
  };
  const before = referenced(left);
  const after = referenced(right);
  return (
    before.length === after.length &&
    before.every((asset, index) => {
      const candidate = after[index];
      if (
        !candidate ||
        candidate.id !== asset.id ||
        candidate.availability !== asset.availability
      ) {
        return false;
      }
      if (asset.availability === 'ready') {
        return (
          candidate.availability === 'ready' &&
          candidate.checksumSha256 === asset.checksumSha256 &&
          candidate.byteLength === asset.byteLength &&
          candidate.sampleRate === asset.sampleRate &&
          candidate.channelCount === asset.channelCount &&
          candidate.frameCount === asset.frameCount &&
          candidate.mediaType === asset.mediaType
        );
      }
      return (
        candidate.availability === 'unresolved' &&
        candidate.reason === asset.reason &&
        candidate.legacyAssetId === asset.legacyAssetId
      );
    })
  );
}

function musicalTimelineTopologyEqual(left: Project, right: Project): boolean {
  return (
    left.lengthBeats === right.lengthBeats &&
    left.tempoMap.length === right.tempoMap.length &&
    left.tempoMap.every((event, index) => {
      const candidate = right.tempoMap[index];
      return candidate?.beat === event.beat && candidate.bpm === event.bpm;
    }) &&
    left.timeSignatureMap.length === right.timeSignatureMap.length &&
    left.timeSignatureMap.every((event, index) => {
      const candidate = right.timeSignatureMap[index];
      return (
        candidate?.beat === event.beat &&
        candidate.numerator === event.numerator &&
        candidate.denominator === event.denominator
      );
    })
  );
}

function automationTopologyEqual(left: Project, right: Project): boolean {
  return (
    left.automationReadState.globalEnabled === right.automationReadState.globalEnabled &&
    left.automationReadState.disabledTrackIds.length
      === right.automationReadState.disabledTrackIds.length &&
    left.automationReadState.disabledTrackIds.every(
      (trackId, index) => right.automationReadState.disabledTrackIds[index] === trackId,
    ) &&
    left.automationLanes.length === right.automationLanes.length &&
    left.automationLanes.every((lane, laneIndex) => {
      const candidate = right.automationLanes[laneIndex];
      return (
        candidate?.id === lane.id &&
        candidate.bypassed === lane.bypassed &&
        automationTargetKey(candidate.target) === automationTargetKey(lane.target) &&
        candidate.points.length === lane.points.length &&
        lane.points.every((point, pointIndex) => {
          const nextPoint = candidate.points[pointIndex];
          return (
            nextPoint?.id === point.id &&
            nextPoint.beat === point.beat &&
            nextPoint.value === point.value &&
            nextPoint.curve === point.curve && nextPoint.interpolation === point.interpolation
          );
        })
      );
    })
  );
}

/** Send gain/enabled are live controls; every other routing field owns graph topology. */
function audioRoutingTopologyEqual(left: Project, right: Project): boolean {
  const leftRouting = left.audioRouting;
  const rightRouting = right.audioRouting;
  return (
    leftRouting.outputs.length === rightRouting.outputs.length &&
    leftRouting.outputs.every((output, index) => {
      const candidate = rightRouting.outputs[index];
      if (
        candidate?.sourceTrackId !== output.sourceTrackId ||
        candidate.destination.type !== output.destination.type
      ) {
        return false;
      }
      return output.destination.type === 'master'
        ? candidate.destination.type === 'master'
        : candidate.destination.type === 'bus' &&
            candidate.destination.trackId === output.destination.trackId;
    }) &&
    leftRouting.sends.length === rightRouting.sends.length &&
    leftRouting.sends.every((send, index) => {
      const candidate = rightRouting.sends[index];
      return (
        candidate?.id === send.id &&
        candidate.sourceTrackId === send.sourceTrackId &&
        candidate.targetBusId === send.targetBusId &&
        candidate.position === send.position
      );
    })
  );
}

function audioTakeFolderTopologyEqual(left: Project, right: Project): boolean {
  return (
    left.audioTakeFolders.length === right.audioTakeFolders.length &&
    left.audioTakeFolders.every((folder, folderIndex) => {
      const candidate = right.audioTakeFolders[folderIndex];
      return (
        candidate?.id === folder.id &&
        candidate.trackId === folder.trackId &&
        candidate.startBeat === folder.startBeat &&
        candidate.lengthBeats === folder.lengthBeats &&
        candidate.crossfadeMs === folder.crossfadeMs &&
        candidate.takes.length === folder.takes.length &&
        folder.takes.every((take, takeIndex) => {
          const nextTake = candidate.takes[takeIndex];
          return (
            nextTake?.id === take.id &&
            nextTake.audioAssetId === take.audioAssetId &&
            nextTake.offsetBeats === take.offsetBeats &&
            nextTake.lengthBeats === take.lengthBeats &&
            nextTake.sourceStartFrame === take.sourceStartFrame &&
            nextTake.sourceFrameCount === take.sourceFrameCount &&
            nextTake.fadeInFrames === take.fadeInFrames &&
            nextTake.fadeOutFrames === take.fadeOutFrames &&
            nextTake.gainDb === take.gainDb
          );
        }) &&
        candidate.compSegments.length === folder.compSegments.length &&
        folder.compSegments.every((segment, segmentIndex) => {
          const nextSegment = candidate.compSegments[segmentIndex];
          return (
            nextSegment?.id === segment.id &&
            nextSegment.takeId === segment.takeId &&
            nextSegment.offsetBeats === segment.offsetBeats &&
            nextSegment.lengthBeats === segment.lengthBeats
          );
        })
      );
    })
  );
}

function layersChanged(a: Project, b: Project) {
  return JSON.stringify(layerSignature(a)) !== JSON.stringify(layerSignature(b));
}

/**
 * Whether an adopted project edit invalidates the topology captured by the
 * current playback session. Live mixer fields are applied by the audio bridge;
 * names/colors and note contents are deliberately outside this structural
 * policy. Automation is a session snapshot; edits to lanes and conflicting
 * mixer parameters stop playback. Mute and Solo use separate audibility
 * gates and can change live. Semantic roles are topology because the Chords role
 * routes realized harmony. Track and clip ordering is significant because
 * tied events are scheduled in project order.
 */
export function hasPlaybackTopologyChanged(current: Project, next: Project): boolean {
  if (current === next) return false;
  if (current.midiTakeFolders !== next.midiTakeFolders && (
    current.midiTakeFolders.length !== next.midiTakeFolders.length ||
    current.midiTakeFolders.some((folder, i) => {
      const other = next.midiTakeFolders[i];
      return !other || folder.id !== other.id || folder.trackId !== other.trackId ||
        folder.startBeat !== other.startBeat || folder.lengthBeats !== other.lengthBeats;
    })
  )) return true;
  if (hasActiveSidechainChanged(current, next) || triggerContentChanged(current, next)) return true;
  if (current.swing !== next.swing || current.hiHatChoke !== next.hiHatChoke) return true;
  if (!musicalTimelineTopologyEqual(current, next)) return true;
  if (!audioAssetTopologyEqual(current, next)) return true;
  if (!audioTakeFolderTopologyEqual(current, next)) return true;
  if (layersChanged(current, next)) return true;
  if (!automationTopologyEqual(current, next)) return true;
  if (!audioRoutingTopologyEqual(current, next)) return true;
  if (
    current.automationLanes.some(lane => lane.target.type !== 'track-insert-param') &&
    hasLiveTrackMixScalarChanged(current.tracks, next.tracks)
  ) {
    return true;
  }
  if (current.tracks.length !== next.tracks.length) return true;

  return current.tracks.some((track, trackIndex) => {
    const nextTrack = next.tracks[trackIndex];
    if (!nextTrack) return true;
    if (
      track.id !== nextTrack.id ||
      track.type !== nextTrack.type ||
      track.role !== nextTrack.role ||
      // Rebuilding a chain loses scheduled writes. Check both sides because
      // enabling an effect or turning off sync can create its first writer.
      (track.effects !== nextTrack.effects &&
        effectConfigSignature(track.effects) !== effectConfigSignature(nextTrack.effects) &&
        (insertLanes(current, track).size || insertLanes(next, nextTrack).size)) ||
      !equalTrackSamplers(track.sampler, nextTrack.sampler) ||
      !instrumentTopologyEqual(track, nextTrack) ||
      track.clips.length !== nextTrack.clips.length
    ) {
      return true;
    }

    return track.clips.some((clip, clipIndex) => {
      const nextClip = nextTrack.clips[clipIndex];
      return !nextClip || !clipTopologyEqual(clip, nextClip);
    });
  });
}

function transportAfterProjectChange(
  transport: TransportState,
  topologyChanged: boolean,
): TransportState {
  if (!topologyChanged || transport.phase === 'stopped') return transport;
  return {
    ...transport,
    phase: 'stopped',
    isPlaying: false,
    playbackRequestId: transport.playbackRequestId + 1,
  };
}

/** Keep the playhead and loop / punch ranges inside the song; same object when already inside. */
function clampTransportToProjectLength(
  transport: TransportState,
  lengthBeats: number,
): TransportState {
  const loopOut =
    (transport.loopEnabled || transport.loopEndBeat > 0)
    && !(transport.loopStartBeat >= 0 && transport.loopEndBeat <= lengthBeats);
  const punchOut =
    (transport.punchEnabled || transport.punchOutBeat > 0)
    && !(transport.punchInBeat >= 0 && transport.punchOutBeat <= lengthBeats);
  const positionOut = transport.positionBeat > lengthBeats;
  if (!loopOut && !punchOut && !positionOut) return transport;
  return {
    ...transport,
    positionBeat: positionOut ? lengthBeats : transport.positionBeat,
    ...(loopOut ? { loopEnabled: false, loopStartBeat: 0, loopEndBeat: 0 } : {}),
    ...(punchOut ? { punchEnabled: false, punchInBeat: 0, punchOutBeat: 0 } : {}),
  };
}

function reconcileFoldersAfterEdit(folders: readonly TrackFolder[], project: Project): readonly TrackFolder[] {
  if (folders.length === 0) return folders;
  const reconciled = reconcileTrackFolders(project, folders);
  return reconciled.length === folders.length &&
    reconciled.every((folder, index) => folder.trackIds.length === folders[index]?.trackIds.length)
    ? folders
    : reconciled;
}

function makeEditor(project: Project): EditorState {
  const firstTrack = project.tracks[0];
  const firstClip = firstTrack?.clips[0];
  return {
    activeView: 'pianoRoll',
    selectedTrackId: firstTrack ? firstTrack.id : null,
    selectedClipId: firstClip ? firstClip.id : null,
    selectedTakeFolderId: null,
    selectedMidiTakeFolderId: null,
    selectedChordId: null,
    selectedNoteIds: [],
    scaleSnap: false,
    chordToneHighlight: true,
    ghostNotes: true,
    noteRoleColors: false,
    zoomX: 1,
    pianoRollMode: 'roll',
    pianoRollTool: loadPianoRollTool(),
    spectrumOpen: false,
    mixerExpandedRequest: 0,
  };
}

function hasAuditionableAudioWarp(project: Project, clipId: string | null): boolean {
  if (clipId === null) return false;
  return project.tracks.some((track) =>
    track.clips.some((clip) =>
      clip.id === clipId
      && clip.type === 'audio'
      && clip.audioWarp?.pitchEnabled === true
      && clip.audioWarp.pitchRegions.length > 0,
    ),
  );
}

/** Drop UI selections that no longer exist in a restored or edited project. */
export type MidiFocus = { trackId: string; folderId?: string; takeId?: string; clipId?: string };
type MidiHistory = { activation: string; source: object; before: MidiFocus; after: MidiFocus };
// Tokens avoid retaining earlier projects beyond the history cap.
const snapshotTokens = new WeakMap<Project, object>();
const midiHistory = new WeakMap<object, MidiHistory>();
function snapshotToken(p: Project) {
  const token = snapshotTokens.get(p) ?? {};
  snapshotTokens.set(p, token);
  return token;
}

function focusedEditor(editor: EditorState, target: MidiFocus, message: string): EditorState {
  return {
    ...editor, activeView: target.folderId ? 'comping' : 'arranger',
    selectedTrackId: target.trackId, selectedClipId: target.clipId ?? null,
    selectedTakeFolderId: null, selectedMidiTakeFolderId: target.folderId ?? null,
    selectedNoteIds: [], automationKey: undefined, midiFocus: { ...target, message },
  };
}

export function rememberMidiEdit(source: Project, before: MidiFocus, after: MidiFocus, message: string) {
  const state = useStore.getState();
  midiHistory.set(snapshotToken(state.project), {
    source: snapshotToken(source), activation: state.saveState.activationId, before, after,
  });
  useStore.setState({ editor: focusedEditor(state.editor, after, message) });
}

const consumedFocus = new WeakSet<MidiFocus>();
export function consumeMidiFocus(request: MidiFocus, element?: HTMLElement | null) {
  if (!element?.isConnected || element.matches(':disabled') || consumedFocus.has(request)
    || useStore.getState().editor.midiFocus !== request) return;
  element.focus();
  if (element === document.activeElement) consumedFocus.add(request);
}

function historyEditor(state: StoreState, snapshot: Project, restored: Project, undo: boolean) {
  const from = snapshotToken(state.project);
  const to = snapshotToken(snapshot);
  snapshotTokens.set(restored, to);
  const entry = midiHistory.get(undo ? from : to);
  const editor = reconcileEditorSelection(state.editor, restored);
  if (!entry || entry.activation !== state.saveState.activationId || entry.source !== (undo ? to : from)) return editor;
  return focusedEditor(editor, undo ? entry.before : entry.after, undo ? '元に戻しました。' : 'やり直しました。');
}

function reconcileEditorSelection(
  editor: EditorState,
  project: Project,
): EditorState {
  const located = editor.selectedClipId
    ? findProjectClip(project, editor.selectedClipId)
    : undefined;
  const selectedTrackStillExists = project.tracks.some(
    (track) => track.id === editor.selectedTrackId,
  );
  const fallbackTrack = located?.track
    ?? project.tracks.find((track) => track.type !== 'master')
    ?? project.tracks[0]
    ?? null;
  const selectedTrackId = selectedTrackStillExists
    ? editor.selectedTrackId
    : fallbackTrack?.id ?? null;
  const selectedClip = located?.clip
    ?? (!selectedTrackStillExists ? fallbackTrack?.clips[0] : undefined);
  const effective = selectedClip
    ? resolveClipContent(project, selectedClip)
    : null;
  const noteIds = new Set(effective?.notes?.map((note) => note.id) ?? []);
  const selectedChordId = project.chordTrack.some(
    (chord) => chord.id === editor.selectedChordId,
  )
    ? editor.selectedChordId
    : null;
  const midiFolder = project.midiTakeFolders.find(f => f.id === editor.selectedMidiTakeFolderId);
  const selectedTakeFolder = project.audioTakeFolders.find(
    (folder) => folder.id === editor.selectedTakeFolderId,
  ) ?? (
    editor.activeView === 'comping' && !midiFolder && !selectedClip
      ? project.audioTakeFolders.find(
          (folder) => folder.trackId === selectedTrackId,
        ) ?? project.audioTakeFolders[0]
      : undefined
  );

  return {
    ...editor,
    selectedTrackId,
    automationKey: editor.automationKey && selectedTrackId && automationTargetsForTrack(project, selectedTrackId)
      .some(t => automationTargetKey(t) === editor.automationKey) ? editor.automationKey : undefined,
    selectedClipId: selectedClip?.id ?? null,
    selectedTakeFolderId: selectedTakeFolder?.id ?? null,
    selectedMidiTakeFolderId: midiFolder?.id ?? null,
    midiFocus: undefined,
    selectedChordId,
    selectedNoteIds: located
      ? editor.selectedNoteIds.filter((id) => noteIds.has(id))
      : [],
  };
}

/** Keep runtime Record Arm only while its exact Audio Track still exists. */
function reconcileArmedAudioTrackId(
  armedAudioTrackId: string | null,
  project: Project,
): string | null {
  if (armedAudioTrackId === null) return null;
  return project.tracks.some(
    (track) => track.id === armedAudioTrackId && track.type === 'audio',
  )
    ? armedAudioTrackId
    : null;
}

/** Map over tracks immutably. */
function mapTracks(project: Project, fn: (t: Track) => Track): Project {
  return { ...project, tracks: project.tracks.map(fn) };
}

/** Find the track that owns a clip (read-only). */
function trackOfClip(project: Project, clipId: string): Track | undefined {
  return project.tracks.find((t) => t.clips.some((c) => c.id === clipId));
}

/** Whether a MIDI pitch belongs to the project's key/scale. */
function pitchInScale(project: Project, pitch: number): boolean {
  try {
    const pcs = getScalePitchClasses(project.key, project.scale);
    const pc = ((pitch % 12) + 12) % 12;
    return pcs.includes(pc);
  } catch {
    return false;
  }
}

const RECORDING_PROJECT_MUTABLE_KEYS = new Set([
  'audioAssets',
  'tracks',
  'audioRouting',
  'lengthBars',
  'lengthBeats',
  'updatedAt',
]);
const CYCLE_RECORDING_PROJECT_MUTABLE_KEYS = new Set([
  'audioAssets',
  'audioTakeFolders',
  'tracks',
  'audioRouting',
  'updatedAt',
]);
const PUNCH_RECORDING_PROJECT_MUTABLE_KEYS = new Set([
  'audioAssets',
  'audioTakeFolders',
  'tracks',
  'updatedAt',
]);
const TRACK_CLIP_KEY = new Set(['clips']);
const ROUTING_OUTPUTS_KEY = new Set(['outputs']);

function sameOwnPropertiesExcept(
  left: object,
  right: object,
  excludedKeys: ReadonlySet<string>,
): boolean {
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const keys = new Set([...Object.keys(leftRecord), ...Object.keys(rightRecord)]);
  for (const key of keys) {
    if (excludedKeys.has(key)) continue;
    if (
      !Object.prototype.hasOwnProperty.call(leftRecord, key)
      || !Object.prototype.hasOwnProperty.call(rightRecord, key)
      || leftRecord[key] !== rightRecord[key]
    ) {
      return false;
    }
  }
  return true;
}

function hasVerifiedReadyAudioAssetAppend(
  current: Project,
  next: Project,
  verifiedAudioAssetId: string,
): boolean {
  return next.audioAssets.length === current.audioAssets.length + 1
    && current.audioAssets.every((asset, index) => next.audioAssets[index] === asset)
    && next.audioAssets.at(-1)?.id === verifiedAudioAssetId
    && next.audioAssets.at(-1)?.availability === 'ready';
}

function hasVerifiedReadyAudioAssetBatchAppend(
  current: Project,
  next: Project,
  verifiedAudioAssetIds: readonly string[],
): boolean {
  if (
    verifiedAudioAssetIds.length < 2
    || verifiedAudioAssetIds.length > MAX_AUDIO_TAKES_PER_FOLDER
    || new Set(verifiedAudioAssetIds).size !== verifiedAudioAssetIds.length
    || next.audioAssets.length !== current.audioAssets.length + verifiedAudioAssetIds.length
    || !current.audioAssets.every((asset, index) => next.audioAssets[index] === asset)
  ) {
    return false;
  }
  return verifiedAudioAssetIds.every((assetId, index) => {
    const asset = next.audioAssets[current.audioAssets.length + index];
    return asset?.id === assetId && asset.availability === 'ready';
  });
}

function isCompleteCycleTakeFolder(
  current: Project,
  next: Project,
  folderId: string,
  verifiedAudioAssetIds: readonly string[],
): boolean {
  if (
    next.audioTakeFolders.length !== current.audioTakeFolders.length + 1
    || !current.audioTakeFolders.every(
      (folder, index) => next.audioTakeFolders[index] === folder,
    )
  ) {
    return false;
  }
  const folder = next.audioTakeFolders.at(-1);
  if (
    folder?.id !== folderId
    || !Number.isFinite(folder.startBeat)
    || !Number.isFinite(folder.lengthBeats)
    || folder.lengthBeats <= 0
    || folder.takes.length !== verifiedAudioAssetIds.length
    || !folder.takes.every((take, index) => (
      take.audioAssetId === verifiedAudioAssetIds[index]
      && take.offsetBeats === 0
      && take.lengthBeats === folder.lengthBeats
      && Number.isSafeInteger(take.sourceStartFrame)
      && take.sourceStartFrame >= 0
      && Number.isSafeInteger(take.sourceFrameCount)
      && take.sourceFrameCount > 0
    ))
    || folder.compSegments.length < 1
  ) {
    return false;
  }

  const takesById = new Map(folder.takes.map((take) => [take.id, take]));
  let expectedOffset = 0;
  let previousTakeId: string | undefined;
  for (const segment of folder.compSegments) {
    const take = takesById.get(segment.takeId);
    if (
      take === undefined
      || segment.takeId === previousTakeId
      || segment.offsetBeats !== expectedOffset
      || !Number.isFinite(segment.lengthBeats)
      || segment.lengthBeats <= 0
      || segment.offsetBeats < take.offsetBeats
      || segment.offsetBeats + segment.lengthBeats > take.offsetBeats + take.lengthBeats
    ) {
      return false;
    }
    expectedOffset = segment.offsetBeats + segment.lengthBeats;
    previousTakeId = segment.takeId;
  }
  return expectedOffset === folder.lengthBeats;
}

function isExistingTrackCycleRecordingAddition(
  current: Project,
  next: Project,
  folderId: string,
): boolean {
  if (next.tracks !== current.tracks || next.audioRouting !== current.audioRouting) {
    return false;
  }
  const folder = next.audioTakeFolders.find((candidate) => candidate.id === folderId);
  return folder !== undefined
    && current.tracks.some(
      (track) => track.id === folder.trackId && track.type === 'audio',
    );
}

function isNewTrackCycleRecordingAddition(
  current: Project,
  next: Project,
  folderId: string,
): boolean {
  if (next.tracks.length !== current.tracks.length + 1) return false;
  const masterIndex = current.tracks.findIndex((track) => track.type === 'master');
  if (
    masterIndex < 0
    || !current.tracks.slice(0, masterIndex).every(
      (track, index) => next.tracks[index] === track,
    )
    || !current.tracks.slice(masterIndex).every(
      (track, index) => next.tracks[masterIndex + index + 1] === track,
    )
  ) {
    return false;
  }
  const addedTrack = next.tracks[masterIndex];
  const folder = next.audioTakeFolders.find((candidate) => candidate.id === folderId);
  if (
    addedTrack?.type !== 'audio'
    || addedTrack.clips.length !== 0
    || folder?.trackId !== addedTrack.id
  ) {
    return false;
  }
  if (
    !sameOwnPropertiesExcept(current.audioRouting, next.audioRouting, ROUTING_OUTPUTS_KEY)
    || next.audioRouting.outputs.length !== current.audioRouting.outputs.length + 1
    || !current.audioRouting.outputs.every(
      (route, index) => next.audioRouting.outputs[index] === route,
    )
  ) {
    return false;
  }
  const addedOutput = next.audioRouting.outputs.at(-1);
  return addedOutput?.sourceTrackId === addedTrack.id
    && addedOutput.destination.type === 'master';
}

function isVerifiedCycleRecordingAddition(
  current: Project,
  next: Project,
  verifiedAudioAssetIds: readonly string[],
  folderId: string,
): boolean {
  return next !== current
    && sameOwnPropertiesExcept(current, next, CYCLE_RECORDING_PROJECT_MUTABLE_KEYS)
    && next.lengthBars === current.lengthBars
    && next.lengthBeats === current.lengthBeats
    && hasVerifiedReadyAudioAssetBatchAppend(current, next, verifiedAudioAssetIds)
    && isCompleteCycleTakeFolder(current, next, folderId, verifiedAudioAssetIds)
    && (
      isExistingTrackCycleRecordingAddition(current, next, folderId)
      || isNewTrackCycleRecordingAddition(current, next, folderId)
    );
}

function clipOverlapsPunch(
  clip: Track['clips'][number],
  punchInBeat: number,
  punchOutBeat: number,
): boolean {
  return clip.startBeat < punchOutBeat
    && clip.startBeat + clip.lengthBeats > punchInBeat;
}

/**
 * Replay the pure domain mutation with the exact entity ids found in `next`.
 * JSON equality then proves every source-frame, fade, gain, outer Clip, Take,
 * Comp segment, and timestamp field—not just the small store-facing proof.
 */
function matchesCanonicalPunchRecordingAddition(
  current: Project,
  next: Project,
  verifiedAudioAssetId: string,
  proof: VerifiedPunchRecordingProof,
): boolean {
  const asset = next.audioAssets.at(-1);
  if (
    asset?.id !== verifiedAudioAssetId
    || asset.availability !== 'ready'
  ) {
    return false;
  }
  const inspection = inspectAudioPunchTarget(current, {
    trackId: proof.trackId,
    punchInBeat: proof.punchInBeat,
    punchOutBeat: proof.punchOutBeat,
  });
  if (!inspection.ok || inspection.mode !== proof.mode) return false;

  const ids: Record<'clip' | 'folder' | 'take' | 'segment', string[]> = {
    clip: [],
    folder: [],
    take: [],
    segment: [],
  };
  if (proof.mode === 'empty-window') {
    if (typeof proof.createdClipId !== 'string') return false;
    ids.clip.push(proof.createdClipId);
  } else if (proof.mode === 'created-folder') {
    if (
      typeof proof.folderId !== 'string'
      || inspection.sourceClipId === null
    ) {
      return false;
    }
    const currentTrack = current.tracks.find(
      (track) => track.id === proof.trackId && track.type === 'audio',
    );
    const sourceClip = currentTrack?.clips.find(
      (clip) => clip.id === inspection.sourceClipId && clip.type === 'audio',
    );
    const folder = next.audioTakeFolders.find(
      (candidate) => candidate.id === proof.folderId,
    );
    const oldTake = folder?.takes[0];
    const newTake = folder?.takes[1];
    const segment = folder?.compSegments[0];
    if (!sourceClip || !folder || !oldTake || !newTake || !segment) return false;
    const preservesBothSides = sourceClip.startBeat < proof.punchInBeat - 1e-9
      && sourceClip.startBeat + sourceClip.lengthBeats > proof.punchOutBeat + 1e-9;
    if (preservesBothSides) {
      const extraOuterClipId = proof.preservedOuterClipIds.find(
        (id) => id !== sourceClip.id,
      );
      if (extraOuterClipId === undefined) return false;
      ids.clip.push(extraOuterClipId);
    }
    ids.folder.push(folder.id);
    ids.take.push(oldTake.id, newTake.id);
    ids.segment.push(segment.id);
  } else {
    if (typeof proof.folderId !== 'string') return false;
    const folderIndex = current.audioTakeFolders.findIndex(
      (folder) => folder.id === proof.folderId,
    );
    const folder = folderIndex < 0 ? undefined : next.audioTakeFolders[folderIndex];
    const take = folder?.takes.at(-1);
    const segment = folder?.compSegments[0];
    if (!folder || !take || !segment) return false;
    ids.take.push(take.id);
    ids.segment.push(segment.id);
  }

  const offsets: Record<keyof typeof ids, number> = {
    clip: 0,
    folder: 0,
    take: 0,
    segment: 0,
  };
  const replayed = adoptRecordedAudioPunch(
    current,
    {
      trackId: proof.trackId,
      punchInBeat: proof.punchInBeat,
      punchOutBeat: proof.punchOutBeat,
      asset,
      idFactory: (kind) => {
        const id = ids[kind][offsets[kind]];
        if (id === undefined) throw new Error(`missing ${kind} id`);
        offsets[kind] += 1;
        return id;
      },
    },
    () => new Date(next.updatedAt),
  );
  if (
    !replayed.ok
    || replayed.mode !== proof.mode
    || replayed.folderId !== proof.folderId
    || replayed.createdClipId !== proof.createdClipId
    || replayed.createdTakeId !== proof.createdTakeId
    || replayed.preservedOuterClipIds.length !== proof.preservedOuterClipIds.length
    || !replayed.preservedOuterClipIds.every(
      (id, index) => id === proof.preservedOuterClipIds[index],
    )
    || (Object.keys(ids) as Array<keyof typeof ids>).some(
      (kind) => offsets[kind] !== ids[kind].length,
    )
  ) {
    return false;
  }
  const expected = encodeProjectJson(replayed.project);
  const actual = encodeProjectJson(next);
  return expected.ok && actual.ok && expected.json === actual.json;
}

function isVerifiedPunchRecordingAddition(
  current: Project,
  next: Project,
  verifiedAudioAssetId: string,
  proof: VerifiedPunchRecordingProof,
): boolean {
  if (
    next === current
    || !sameOwnPropertiesExcept(current, next, PUNCH_RECORDING_PROJECT_MUTABLE_KEYS)
    || next.lengthBars !== current.lengthBars
    || next.lengthBeats !== current.lengthBeats
    || next.audioRouting !== current.audioRouting
    || !hasVerifiedReadyAudioAssetAppend(current, next, verifiedAudioAssetId)
    || !matchesCanonicalPunchRecordingAddition(
      current,
      next,
      verifiedAudioAssetId,
      proof,
    )
    || !Number.isFinite(proof.punchInBeat)
    || !Number.isFinite(proof.punchOutBeat)
    || proof.punchOutBeat <= proof.punchInBeat
    || new Set(proof.preservedOuterClipIds).size
      !== proof.preservedOuterClipIds.length
  ) {
    return false;
  }
  const inspection = inspectAudioPunchTarget(current, {
    trackId: proof.trackId,
    punchInBeat: proof.punchInBeat,
    punchOutBeat: proof.punchOutBeat,
  });
  if (
    !inspection.ok
    || inspection.mode !== proof.mode
    || inspection.folderId !== (
      proof.mode === 'appended-folder' ? proof.folderId : null
    )
  ) {
    return false;
  }
  const currentTrackIndex = current.tracks.findIndex(
    (track) => track.id === proof.trackId && track.type === 'audio',
  );
  if (
    currentTrackIndex < 0
    || next.tracks.length !== current.tracks.length
    || !current.tracks.every((track, index) => (
      index === currentTrackIndex || next.tracks[index] === track
    ))
  ) {
    return false;
  }
  const currentTrack = current.tracks[currentTrackIndex];
  const nextTrack = next.tracks[currentTrackIndex];
  if (
    !currentTrack
    || !nextTrack
    || nextTrack.type !== 'audio'
    || !sameOwnPropertiesExcept(currentTrack, nextTrack, TRACK_CLIP_KEY)
  ) {
    return false;
  }

  if (proof.mode === 'empty-window') {
    const addedClip = nextTrack.clips.at(-1);
    return proof.folderId === null
      && proof.createdTakeId === null
      && proof.preservedOuterClipIds.length === 0
      && typeof proof.createdClipId === 'string'
      && next.audioTakeFolders === current.audioTakeFolders
      && nextTrack.clips.length === currentTrack.clips.length + 1
      && currentTrack.clips.every(
        (clip, index) => nextTrack.clips[index] === clip,
      )
      && addedClip?.id === proof.createdClipId
      && addedClip.type === 'audio'
      && addedClip.trackId === proof.trackId
      && addedClip.audioAssetId === verifiedAudioAssetId
      && addedClip.startBeat === proof.punchInBeat
      && addedClip.lengthBeats === proof.punchOutBeat - proof.punchInBeat
      && addedClip.loop === false;
  }

  if (proof.mode === 'created-folder') {
    if (
      typeof proof.folderId !== 'string'
      || proof.createdClipId !== null
      || typeof proof.createdTakeId !== 'string'
      || next.audioTakeFolders.length !== current.audioTakeFolders.length + 1
      || !current.audioTakeFolders.every(
        (folder, index) => next.audioTakeFolders[index] === folder,
      )
    ) {
      return false;
    }
    const folder = next.audioTakeFolders.at(-1);
    const newTake = folder?.takes[1];
    const oldTake = folder?.takes[0];
    const segment = folder?.compSegments[0];
    if (
      folder?.id !== proof.folderId
      || folder.trackId !== proof.trackId
      || folder.startBeat !== proof.punchInBeat
      || folder.lengthBeats !== proof.punchOutBeat - proof.punchInBeat
      || folder.takes.length !== 2
      || !oldTake
      || newTake?.id !== proof.createdTakeId
      || newTake.audioAssetId !== verifiedAudioAssetId
      || newTake.offsetBeats !== 0
      || newTake.lengthBeats !== folder.lengthBeats
      || folder.compSegments.length !== 1
      || segment?.takeId !== newTake.id
      || segment.offsetBeats !== 0
      || segment.lengthBeats !== folder.lengthBeats
    ) {
      return false;
    }
    const sourceClipId = inspection.sourceClipId;
    if (sourceClipId === null) return false;
    const sourceClip = currentTrack.clips.find((clip) => clip.id === sourceClipId);
    if (
      sourceClip?.type !== 'audio'
      || oldTake.audioAssetId !== sourceClip.audioAssetId
      || proof.preservedOuterClipIds.some(
        (clipId) => !nextTrack.clips.some((clip) => clip.id === clipId),
      )
      || nextTrack.clips.some(
        (clip) => clipOverlapsPunch(clip, proof.punchInBeat, proof.punchOutBeat),
      )
    ) {
      return false;
    }
    const unaffected = currentTrack.clips.filter((clip) => clip.id !== sourceClipId);
    return unaffected.every((clip) => nextTrack.clips.includes(clip))
      && nextTrack.clips.every((clip) => (
        unaffected.includes(clip)
        || proof.preservedOuterClipIds.includes(clip.id)
      ));
  }

  if (
    typeof proof.folderId !== 'string'
    || proof.createdClipId !== null
    || typeof proof.createdTakeId !== 'string'
    || proof.preservedOuterClipIds.length !== 0
    || next.tracks !== current.tracks
    || next.audioTakeFolders.length !== current.audioTakeFolders.length
  ) {
    return false;
  }
  const folderIndex = current.audioTakeFolders.findIndex(
    (folder) => folder.id === proof.folderId,
  );
  if (
    folderIndex < 0
    || !current.audioTakeFolders.every((folder, index) => (
      index === folderIndex || next.audioTakeFolders[index] === folder
    ))
  ) {
    return false;
  }
  const currentFolder = current.audioTakeFolders[folderIndex];
  const nextFolder = next.audioTakeFolders[folderIndex];
  const newTake = nextFolder?.takes.at(-1);
  const segment = nextFolder?.compSegments[0];
  return !!currentFolder
    && !!nextFolder
    && sameOwnPropertiesExcept(currentFolder, nextFolder, new Set(['takes', 'compSegments']))
    && nextFolder.takes.length === currentFolder.takes.length + 1
    && currentFolder.takes.every((take, index) => nextFolder.takes[index] === take)
    && newTake?.id === proof.createdTakeId
    && newTake.audioAssetId === verifiedAudioAssetId
    && newTake.offsetBeats === 0
    && newTake.lengthBeats === currentFolder.lengthBeats
    && nextFolder.compSegments.length === 1
    && segment?.takeId === newTake.id
    && segment.offsetBeats === 0
    && segment.lengthBeats === currentFolder.lengthBeats;
}

function isExistingTrackRecordingAddition(
  current: Project,
  next: Project,
  verifiedAudioAssetId: string,
): boolean {
  if (
    next.audioRouting !== current.audioRouting
    || next.tracks.length !== current.tracks.length
  ) {
    return false;
  }
  let appendedTrackCount = 0;
  for (let index = 0; index < current.tracks.length; index += 1) {
    const currentTrack = current.tracks[index];
    const nextTrack = next.tracks[index];
    if (!currentTrack || !nextTrack) return false;
    if (nextTrack === currentTrack) continue;
    if (
      appendedTrackCount !== 0
      || currentTrack.type !== 'audio'
      || nextTrack.type !== 'audio'
      || !sameOwnPropertiesExcept(currentTrack, nextTrack, TRACK_CLIP_KEY)
      || nextTrack.clips.length !== currentTrack.clips.length + 1
      || !currentTrack.clips.every((clip, clipIndex) => nextTrack.clips[clipIndex] === clip)
    ) {
      return false;
    }
    const appendedClip = nextTrack.clips.at(-1);
    if (
      appendedClip?.type !== 'audio'
      || appendedClip.trackId !== currentTrack.id
      || appendedClip.audioAssetId !== verifiedAudioAssetId
    ) {
      return false;
    }
    appendedTrackCount += 1;
  }
  return appendedTrackCount === 1;
}

function isNewTrackRecordingAddition(
  current: Project,
  next: Project,
  verifiedAudioAssetId: string,
): boolean {
  if (next.tracks.length !== current.tracks.length + 1) return false;
  const masterIndex = current.tracks.findIndex((track) => track.type === 'master');
  if (masterIndex < 0) return false;
  if (
    !current.tracks.slice(0, masterIndex).every(
      (track, index) => next.tracks[index] === track,
    )
    || !current.tracks.slice(masterIndex).every(
      (track, index) => next.tracks[masterIndex + index + 1] === track,
    )
  ) {
    return false;
  }
  const addedTrack = next.tracks[masterIndex];
  const addedClip = addedTrack?.clips[0];
  if (
    addedTrack?.type !== 'audio'
    || addedTrack.clips.length !== 1
    || addedClip?.type !== 'audio'
    || addedClip.trackId !== addedTrack.id
    || addedClip.audioAssetId !== verifiedAudioAssetId
  ) {
    return false;
  }
  if (
    !sameOwnPropertiesExcept(current.audioRouting, next.audioRouting, ROUTING_OUTPUTS_KEY)
    || next.audioRouting.outputs.length !== current.audioRouting.outputs.length + 1
    || !current.audioRouting.outputs.every(
      (route, index) => next.audioRouting.outputs[index] === route,
    )
  ) {
    return false;
  }
  const addedOutput = next.audioRouting.outputs.at(-1);
  return addedOutput?.sourceTrackId === addedTrack.id
    && addedOutput.destination.type === 'master';
}

function isVerifiedRecordingAudioAssetAddition(
  current: Project,
  next: Project,
  verifiedAudioAssetId: string,
): boolean {
  return next !== current
    && sameOwnPropertiesExcept(current, next, RECORDING_PROJECT_MUTABLE_KEYS)
    && next.lengthBars >= current.lengthBars
    && next.lengthBeats >= current.lengthBeats
    && hasVerifiedReadyAudioAssetAppend(current, next, verifiedAudioAssetId)
    && (
      isExistingTrackRecordingAddition(current, next, verifiedAudioAssetId)
      || isNewTrackRecordingAddition(current, next, verifiedAudioAssetId)
    );
}

function makeSaveState(
  project: Project,
  activationId: string,
  persisted: boolean,
  crashProtectionAvailable: boolean,
): ProjectSaveState {
  return {
    phase: persisted ? 'saved' : 'idle',
    projectId: project.id,
    activationId,
    revision: 0,
    persistedRevision: persisted ? 0 : -1,
    protectedRevision: persisted ? 0 : -1,
    crashProtectionAvailable,
    protectionFailed: false,
    // The stored project predates explicit save metadata. Its updatedAt is the
    // best truthful timestamp available until the next successful save.
    lastSavedAt: persisted ? project.updatedAt : null,
    failure: null,
    retry: null,
  };
}

export function createStudioStore(
  repository: ProjectRepository = selectedProjectRepository,
  options: StudioStoreOptions = {},
) {
  const startingProject = createDefaultProject();
  const startingActivationId = uid('activation');
  const automationCoordinator = new AutomationRecordingCoordinator();
  automationCoordinator.activate(startingProject, startingActivationId);
  const coordinator = new ProjectSaveCoordinator({ repository });
  const crashProtectionAvailable = coordinator.supportsCrashProtection();
  const audioAssetRepository = options.audioAssetRepository ?? selectedAudioAssetRepository;
  const localDataEraseDependencies: LocalDataEraseStoreDependencies | null =
    options.localDataErase === undefined
      ? studioRuntime.kind === 'native'
        ? {
            gateway: nativeLocalDataEraseGateway,
            clearRendererData: clearRendererStorageAndBrowsingData,
            finishClose: (authorization) =>
              nativeAppLifecycleGateway.finishClose(authorization),
            createEraseId: createSecureEraseId,
            fenceWrites: fenceRendererStorageWrites,
            tryClaimErase: () => nativeLifecycleGate.tryClaimErase(),
          }
        : null
      : options.localDataErase;
  if (!coordinator.activate({
    projectId: startingProject.id,
    activationId: startingActivationId,
    persistedRevision: -1,
    headVersion: null,
  })) {
    throw new Error('Failed to activate the initial project persistence context');
  }

  const store = create<StoreState>((set, get) => {
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let maxWaitTimer: ReturnType<typeof setTimeout> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let firstDirtyAt: number | null = null;
  let retryAttempt = 0;
  let initializationPromise: Promise<void> | null = null;
  let initializationFailed = false;
  let nativeCloseFenced = false;
  let nextAudioRecordingOperationId = 1;
  let midiTake: MidiRecordingSession | null = null;
  let midiTakeElapsed: (() => number) | undefined;
  const retainMidiTake = (refusal: MidiRecordingRefusal): MidiRecordingRefusal => {
    const failure = {
      ...refusal,
      message: `${refusal.message} PC鍵盤の「${DISCARD_MIDI_TAKE_LABEL}」を選べます。`,
    };
    set({ midiRecordingStopFailure: failure });
    return failure;
  };
  const clearMidiTake = (): void => {
    midiTake = null;
    midiTakeElapsed = undefined;
    set((state) => ({
      midiRecordingActive: false,
      midiRecordingStopFailure: null,
      persistenceNotice: state.midiRecordingStopFailure?.message === state.persistenceNotice?.message
        ? null
        : state.persistenceNotice,
    }));
  };
  let erasePromise: Promise<boolean> | null = null;
  const pendingDeleteIds = new Map<string, string>();

  const callRepository = async <T>(
    operation: RepositoryOperation,
    call: () => Promise<RepositoryResult<T>>,
    projectId?: string,
  ): Promise<RepositoryResult<T>> => {
    try {
      return await call();
    } catch {
      return {
        ok: false,
        error: {
          operation,
          code: operation === 'remove' ? 'delete-failed' : 'read-failed',
          retry: 'automatic',
          ...(projectId !== undefined ? { projectId } : {}),
        },
      };
    }
  };

  // A cascade restores its saved aggregate exactly. Ordinary edits retain
  // the autosave convention of advancing the timestamp on undo and redo.
  const historySnapshot = (snapshot: Project, current: Project): Project => {
    const aggregate = snapshot.modulationRoutes.length > current.modulationRoutes.length
      || snapshot.trackVersions.length > current.trackVersions.length
      || [snapshot, current].some(p =>
        p.midiTakeFolders.length || p.expressionMaps.length || p.liveLoopGrid.scenes.length);
    return aggregate ? snapshot : { ...snapshot, updatedAt: nowIso() };
  };

  const inspectAudioAssetIssues = async (
    project: Project,
  ): Promise<Readonly<Record<string, AudioAssetRuntimeIssue>>> => {
    const issues: Record<string, AudioAssetRuntimeIssue> = {};
    const verified = new Map<string, AudioAssetRuntimeIssue | null>();
    for (const asset of project.audioAssets) {
      if (asset.availability === 'unresolved') {
        issues[asset.id] = 'missing';
        continue;
      }
      const key = `${asset.checksumSha256}:${asset.byteLength}`;
      let issue = verified.get(key);
      if (issue === undefined) {
        try {
          await audioAssetRepository.verify({
            checksumSha256: asset.checksumSha256,
            byteLength: asset.byteLength,
          });
          issue = null;
        } catch (error) {
          issue = error instanceof AudioAssetRepositoryError
            ? error.code === 'missing'
              ? 'missing'
              : error.code === 'checksum-mismatch' ||
                  error.code === 'length-mismatch' ||
                  error.code === 'corrupt' ||
                  error.code === 'invalid-response'
                ? 'changed'
                : 'unavailable'
            : 'unavailable';
        }
        verified.set(key, issue);
      }
      if (issue) issues[asset.id] = issue;
    }
    return issues;
  };

  const refreshAudioAssetIssuesNow = async (project = get().project): Promise<void> => {
    const issues = await inspectAudioAssetIssues(project);
    if (get().project !== project) return;
    set({ audioAssetIssues: issues });
  };

  const audioAssetIssueNotice = (
    issues: Readonly<Record<string, AudioAssetRuntimeIssue>>,
  ): PersistenceNotice | null => {
    const values = Object.values(issues);
    if (values.length === 0) return null;
    const changed = values.includes('changed');
    const unavailable = values.includes('unavailable');
    return {
      kind: 'warning',
      message: changed
        ? '保存済み音声の内容が変更または破損しています。プロジェクトは開きましたが、該当クリップは再生・書き出しできません。'
        : unavailable
          ? '保存済み音声を現在確認できません。プロジェクトは開きましたが、確認できるまで該当クリップは再生・書き出しできません。'
          : 'このプロジェクトが参照する音声ファイルが見つかりません。プロジェクトは開きましたが、該当クリップは再生・書き出しできません。',
    };
  };

  /**
   * The open gesture transaction. Runtime-only: it is never persisted, and
   * `base` is exactly the project the coordinator last received, so a flush
   * during the gesture writes the pre-gesture state.
   */
  let openProjectTransaction: {
    token: object;
    pointerId: number | undefined;
    base: Project;
    projectId: string;
    activationId: string;
    interruptible: boolean;
    /** Read-scalar targets edited during playback, republished on cancel. */
    readScalarTargets: AutomationTarget[];
  } | null = null;

  const transactionMatchesActiveProject = (): boolean => {
    const transaction = openProjectTransaction;
    if (transaction === null) return false;
    const state = get();
    return transaction.projectId === state.project.id
      && transaction.activationId === state.saveState.activationId;
  };

  const runProjectOperation = async (
    operation: () => Promise<boolean>,
    incomingProjectId?: string | null,
  ): Promise<boolean> => {
    const current = get();
    if (current.projectOperationBusy || current.audioRecordingOperationId !== null) return false;
    if (!current.finalizeAutomationRecording('project-activation')) return false;
    if (current.midiRecordingActive) {
      const failure = current.midiRecordingStopFailure;
      if (
        (failure !== null && failure.code !== 'invalid-options' && failure.code !== 'project-busy')
        || incomingProjectId === null
        || incomingProjectId === current.project.id
        || !current.finalizeMidiRecording()
      ) {
        set({
          persistenceNotice: {
            kind: 'warning',
            message: get().midiRecordingStopFailure?.message ?? '録音中のテイクを先に止めてください',
          },
        });
        return false;
      }
    }
    if (!commitInterruptibleProjectTransaction()) return false;
    // A pointer gesture's mid-drag state must not be flushed by the switch.
    closeProjectTransaction('cancel');
    set({ projectOperationBusy: true });
    try {
      if (current.midiRecordingActive && !(await prepareProjectSwitch())) return false;
      return await operation();
    } catch {
      set({
        persistenceNotice: {
          kind: 'warning',
          message: 'プロジェクトの処理を完了できませんでした。現在の内容は変更せず保持しています。',
        },
      });
      return false;
    } finally {
      set({ projectOperationBusy: false });
    }
  };

  const clearSaveTimers = (): void => {
    if (saveTimer !== null) clearTimeout(saveTimer);
    if (maxWaitTimer !== null) clearTimeout(maxWaitTimer);
    if (retryTimer !== null) clearTimeout(retryTimer);
    saveTimer = null;
    maxWaitTimer = null;
    retryTimer = null;
  };

  const eraseFailureMessage =
    'ローカルデータの消去を完了できませんでした。編集や終了は再開せず、「消去を再試行」を選んでください。';
  const closeHandoffUnknownMessage =
    'データ消去は開始していません。アプリの終了要求を送信しましたが、応答を確認できませんでした。終了・消去・閉じる操作を繰り返さず、しばらく待っても終了しない場合はOSからアプリを終了してください。';

  const markNativeCloseHandoffUnknown = (): void => {
    const state = get();
    // A normal close cannot legitimately own the lifecycle once irreversible
    // erase has started. Never replace stronger erase evidence defensively.
    if (state.localDataErase.phase !== 'idle') return;
    commitInterruptibleProjectTransaction();
    clearSaveTimers();
    set({
      projectOperationBusy: true,
      transport: {
        ...state.transport,
        phase: 'stopped',
        isPlaying: false,
        playbackRequestId: state.transport.playbackRequestId + 1,
      },
      localDataErase: {
        phase: 'close-handoff',
        eraseId: null,
        message: closeHandoffUnknownMessage,
      },
    });
  };

  const eraseAllLocalDataNow = (): Promise<boolean> => {
    const phaseAtEntry = get().localDataErase.phase;
    if (
      phaseAtEntry === 'close-handoff' ||
      phaseAtEntry === 'erase-close-pending' ||
      phaseAtEntry === 'erase-close-accepted' ||
      phaseAtEntry === 'erase-close-unknown'
    ) {
      return Promise.resolve(false);
    }
    if (erasePromise) return erasePromise;
    const dependencies = localDataEraseDependencies;
    if (!dependencies) return Promise.resolve(false);
    const claimEraseLifecycle = (): boolean => {
      try {
        return dependencies.tryClaimErase?.() ?? true;
      } catch {
        return false;
      }
    };

    const stateAtCall = get();
    // A project switch/delete may be reconciling a durable head. Never race
    // that reversible cancellation path with the coordinator's permanent seal.
    if (
      (stateAtCall.projectOperationBusy || stateAtCall.audioRecordingOperationId !== null || stateAtCall.midiRecordingActive)
      && stateAtCall.localDataErase.phase === 'idle'
    ) {
      return Promise.resolve(false);
    }

    const eraseId =
      stateAtCall.localDataErase.eraseId ??
      (dependencies.createEraseId ?? createSecureEraseId)();
    if (!eraseId) {
      set({
        localDataErase: {
          phase: 'idle',
          eraseId: null,
          message:
            '安全な消去IDを作成できませんでした。アプリを再起動してから、もう一度お試しください。',
        },
      });
      return Promise.resolve(false);
    }
    if (!claimEraseLifecycle()) {
      set({
        localDataErase: {
          ...stateAtCall.localDataErase,
          message:
            'アプリの終了処理が進行中のため、消去を開始できませんでした。終了が中止された場合は、この画面から再試行してください。',
        },
      });
      return Promise.resolve(false);
    }

    // Everything below is one-way. The busy flag, timers, renderer fence, and
    // coordinator seal all take effect synchronously before native prepare.
    commitInterruptibleProjectTransaction();
    set((state) => ({
      projectOperationBusy: true,
      transport: {
        ...state.transport,
        phase: 'stopped',
        isPlaying: false,
        playbackRequestId: state.transport.playbackRequestId + 1,
      },
      localDataErase: { phase: 'quiescing', eraseId, message: null },
    }));
    clearSaveTimers();
    let fenceFailed = false;
    try {
      (dependencies.fenceWrites ?? fenceRendererStorageWrites)();
    } catch {
      fenceFailed = true;
    }
    const sealed = coordinator.sealAndWait();

    erasePromise = (async () => {
      try {
        await sealed;
        if (fenceFailed) throw new Error('Renderer write fence failed');
        await dependencies.gateway.prepare(eraseId);
        set({
          localDataErase: {
            phase: 'native-pending',
            eraseId,
            message: '端末データを消去しました。画面側のデータを消去しています。',
          },
        });
        set({
          localDataErase: {
            phase: 'renderer-clearing',
            eraseId,
            message: '画面側のローカルデータを消去しています。',
          },
        });
        await dependencies.clearRendererData();
        await dependencies.gateway.complete(eraseId);
        set({
          localDataErase: {
            phase: 'erase-close-pending',
            eraseId,
            message:
              'すべてのローカルデータを消去しました。アプリの終了要求を送信しています。',
          },
        });
      } catch {
        set({
          projectOperationBusy: true,
          localDataErase: { phase: 'failed', eraseId, message: eraseFailureMessage },
        });
        return false;
      }

      const closeOutcome = await settleNativeCloseHandoff(
        () => dependencies.finishClose({ kind: 'erase', eraseId }),
        dependencies.closeHandoffTimeoutMs,
      );
      if (closeOutcome === 'accepted') {
        set({
          localDataErase: {
            phase: 'erase-close-accepted',
            eraseId,
            message:
              '終了要求を受け付けました。アプリを終了しています。',
          },
        });
        return true;
      }
      set({
        localDataErase: {
          phase: 'erase-close-unknown',
          eraseId,
          message:
            'データは消去済みです。アプリの終了要求を送信しましたが、応答を確認できませんでした。終了・消去・閉じる操作を繰り返さず、しばらく待っても終了しない場合はOSからアプリを終了してください。',
        },
      });
      return false;
    })().finally(() => {
      erasePromise = null;
    });
    return erasePromise;
  };

  const refreshSavedProjectsNow = async (surfaceFailure = true): Promise<boolean> => {
    const result = await callRepository('list', () => repository.list());
    if (result.ok) {
      set({ savedProjects: result.value });
      return true;
    }
    if (surfaceFailure) {
      set({
        persistenceNotice: {
          kind: 'warning',
          message: '保存済みプロジェクトの一覧を読み込めませんでした。保存設定を確認してください。',
        },
      });
    }
    return false;
  };

  const scheduleAutomaticRetry = (): void => {
    if (
      retryTimer !== null ||
      !coordinator.isDirty() ||
      get().localDataErase.phase !== 'idle'
    ) return;
    const delay = Math.min(30_000, 1_000 * 2 ** Math.min(retryAttempt, 5));
    retryAttempt += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void flushPendingSaveNow();
    }, delay);
  };

  const exposeSaveFailure = (error: Parameters<typeof toSaveFailure>[0]): void => {
    const failure = toSaveFailure(error);
    const state = get();
    set({
      saveState: {
        ...state.saveState,
        phase: 'error',
        failure: failure.code,
        retry: failure.retry,
      },
    });
    if (failure.retry === 'automatic') scheduleAutomaticRetry();
  };

  const exposeCoordinatorConflict = (): void => {
    exposeSaveFailure({
      operation: 'save',
      code: 'conflict',
      retry: 'manual',
      projectId: get().project.id,
    });
  };

  const exposeProtectionFailure = (
    error: Parameters<typeof toSaveFailure>[0],
    activationId: string,
  ): void => {
    const state = get();
    if (
      state.saveState.activationId !== activationId ||
      Math.max(state.saveState.protectedRevision, coordinator.protectedRevision()) >=
        state.saveState.revision
    ) {
      return;
    }
    const failure = toSaveFailure(error);
    set({
      saveState: {
        ...state.saveState,
        phase: 'error',
        failure: failure.code,
        retry: failure.retry,
        protectionFailed: true,
      },
    });
    if (failure.retry === 'automatic') scheduleAutomaticRetry();
  };

  const protectPendingSave = async (activationId: string): Promise<void> => {
    const result = await coordinator.protectLatest();
    if (!result.ok) {
      exposeProtectionFailure(result.error, activationId);
      return;
    }
    const state = get();
    if (state.saveState.activationId !== activationId) return;
    const protectedRevision = Math.max(
      state.saveState.protectedRevision,
      coordinator.protectedRevision(),
      result.value?.revision ?? -1,
    );
    const protectionSatisfied = protectedRevision >= state.saveState.revision;
    const preserveCanonicalFailure =
      state.saveState.phase === 'error' && !state.saveState.protectionFailed;
    set({
      saveState: {
        ...state.saveState,
        protectedRevision,
        phase: preserveCanonicalFailure
          ? 'error'
          : state.saveState.persistedRevision >= state.saveState.revision &&
              !coordinator.isDirty()
            ? 'saved'
            : 'pending',
        failure:
          state.saveState.protectionFailed && protectionSatisfied
            ? null
            : state.saveState.failure,
        retry:
          state.saveState.protectionFailed && protectionSatisfied
            ? null
            : state.saveState.retry,
        protectionFailed:
          state.saveState.protectionFailed && !protectionSatisfied,
      },
    });
  };

  /** Persist the queued immutable snapshot and retain the latest on failure. */
  const flushPendingSaveNow = async (): Promise<boolean> => {
    if (get().localDataErase.phase !== 'idle') return false;
    clearSaveTimers();
    firstDirtyAt = null;
    const activationIdAtCall = get().saveState.activationId;
    const result = await coordinator.flush();
    if (!result.ok) {
      if (get().saveState.activationId === activationIdAtCall) {
        exposeSaveFailure(result.error);
      }
      return false;
    }

    retryAttempt = 0;
    const state = get();
    const receipt = result.value.receipt;
    const canonicalFlushCoversCurrentState = (): boolean => {
      const latest = get();
      if (
        latest.localDataErase.phase !== 'idle' ||
        latest.saveState.activationId !== activationIdAtCall ||
        coordinator.isDirty()
      ) {
        return false;
      }
      return (
        latest.saveState.phase === 'idle' ||
        latest.saveState.persistedRevision >= latest.saveState.revision
      );
    };
    if (receipt === null && !coordinator.isDirty() && state.saveState.phase === 'idle') {
      return canonicalFlushCoversCurrentState();
    }
    if (
      receipt === null &&
      !coordinator.isDirty() &&
      result.value.persistedRevision < state.saveState.revision
    ) {
      return false;
    }
    const stillCurrent =
      state.saveState.activationId === activationIdAtCall &&
      (receipt === null || receipt.activationId === state.saveState.activationId);
    if (stillCurrent) {
      const clean =
        result.value.clean &&
        result.value.persistedRevision >= state.saveState.revision &&
        !coordinator.isDirty();
      set({
        saveState: {
          ...state.saveState,
          phase: clean ? 'saved' : 'pending',
          persistedRevision: Math.max(
            state.saveState.persistedRevision,
            result.value.persistedRevision,
          ),
          protectedRevision: Math.max(
            state.saveState.protectedRevision,
            result.value.persistedRevision,
          ),
          lastSavedAt: receipt?.savedAt ?? state.saveState.lastSavedAt,
          failure: null,
          retry: null,
          protectionFailed: false,
        },
      });
    }
    await refreshSavedProjectsNow(false);
    // list() is deliberately outside the coordinator lock. A new edit can be
    // accepted while that IPC is pending, so close/save callers must recheck
    // the latest activation and revision instead of trusting the older flush.
    return canonicalFlushCoversCurrentState();
  };

  /** Queue the exact edited snapshot, with both idle debounce and max wait. */
  const scheduleSave = (snapshot: Project, revision: number,
    publish = (saveState: ProjectSaveState) => set({ saveState }),
  ): boolean => {
    const state = get();
    if (state.localDataErase.phase !== 'idle') return false;
    if (!coordinator.markDirty({
      project: snapshot,
      activationId: state.saveState.activationId,
      revision,
    })) {
      exposeCoordinatorConflict();
      return false;
    }
    firstDirtyAt ??= Date.now();

    if (saveTimer !== null) clearTimeout(saveTimer);
    if (retryTimer !== null) clearTimeout(retryTimer);
    retryTimer = null;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      void flushPendingSaveNow();
    }, SAVE_DEBOUNCE_MS);

    if (maxWaitTimer === null) {
      const remaining = Math.max(0, SAVE_MAX_WAIT_MS - (Date.now() - firstDirtyAt));
      maxWaitTimer = setTimeout(() => {
        maxWaitTimer = null;
        void flushPendingSaveNow();
      }, remaining);
    }

    publish({
        ...state.saveState,
        // A visible failure remains until a confirmed successful retry. New
        // edits update the snapshot but must not make the error disappear.
        phase: state.saveState.failure ? 'error' : 'pending',
        projectId: snapshot.id,
        revision,
        protectionFailed: state.saveState.protectionFailed,
    });
    if (crashProtectionAvailable) {
      void protectPendingSave(state.saveState.activationId);
    }
    return true;
  };

  const prepareProjectSwitch = async (): Promise<boolean> => {
    while (true) {
      const state = get();
      const requiresFlush =
        coordinator.isDirty() ||
        state.saveState.phase === 'pending' ||
        state.saveState.phase === 'error';
      if (!requiresFlush) return true;
      if (!coordinator.markDirty({
        project: state.project,
        activationId: state.saveState.activationId,
        revision: state.saveState.revision,
      })) {
        exposeCoordinatorConflict();
        return false;
      }
      if (!(await flushPendingSaveNow())) return false;
      const latest = get();
      if (latest.saveState.activationId !== state.saveState.activationId) return false;
      if (latest.saveState.revision === state.saveState.revision && !coordinator.isDirty()) return true;
    }
  };

  const activateProject = (
    project: Project,
    loaded: LoadedProject | null,
    audioAssetIssues: Readonly<Record<string, AudioAssetRuntimeIssue>> = {},
  ): boolean => {
    if (get().midiRecordingActive) return false;
    const activationId = uid('activation');
    const persisted = loaded !== null;
    const expectedHeadVersion = expectedHeadForLoaded(loaded);
    if (!coordinator.activate({
      projectId: project.id,
      activationId,
      persistedRevision: persisted ? 0 : -1,
      ...(expectedHeadVersion !== undefined ? { headVersion: expectedHeadVersion } : {}),
    })) {
      exposeCoordinatorConflict();
      return false;
    }
    clearSaveTimers();
    firstDirtyAt = null;
    retryAttempt = 0;
    openProjectTransaction = null;
    automationCoordinator.activate(project, activationId);
    set({
      project,
      trackFolders: [],
      editor: makeEditor(project),
      armedAudioTrackId: null,
      audioWarpAuditionClipId: null,
      // Invalidate any audio startup that belongs to the previous project.
      // Never recycle request IDs: a stale async completion must not match a
      // later play attempt after a project switch.
      transport: makeTransport(get().transport.playbackRequestId + 1),
      past: [],
      future: [],
      audioAssetIssues,
      automationRecording: automationCoordinator.snapshot(),
      automationRecordingCommitRequestId: null,
      automationReadScalarCommit: null,
      saveState: makeSaveState(
        project,
        activationId,
        persisted,
        crashProtectionAvailable,
      ),
    });
    return true;
  };

  /** Save a newly activated in-memory project immediately and expose failure. */
  const persistActivatedProject = async (project: Project): Promise<boolean> => {
    const state = get();
    if (!coordinator.markDirty({
      project,
      activationId: state.saveState.activationId,
      revision: state.saveState.revision,
    })) {
      exposeCoordinatorConflict();
      return false;
    }
    firstDirtyAt = Date.now();
    set((current) => ({
      saveState: {
        ...current.saveState,
        phase: 'pending',
      },
    }));
    await flushPendingSaveNow();
    // The activation transition itself succeeded even if durability did not.
    // Callers keep the new/imported project visible and inspect saveState to
    // tell the user it still needs retry or emergency export.
    return true;
  };

  const initializePersistenceNow = async (): Promise<boolean> => {
    if (get().localDataErase.phase !== 'idle') return false;
    const preserveCurrentEdits = initializationFailed && get().saveState.revision > 0;
    const initialized = await callRepository('initialize', () => repository.initialize());
    if (!initialized.ok) {
      initializationFailed = true;
      exposeSaveFailure(initialized.error);
      set({
        persistenceReady: true,
        // SaveControl already exposes the same failure as one assertive alert
        // with retry/export actions. Avoid mounting a competing alert here.
        persistenceNotice: null,
      });
      return false;
    }
    initializationFailed = false;

    const listed = await callRepository('list', () => repository.list());
    if (listed.ok) set({ savedProjects: listed.value });
    if (preserveCurrentEdits) {
      // A user may edit the in-memory project after a failed startup. Retrying
      // repository initialization must not replace those edits with an older
      // saved project; saveToLocalStorage() will persist this active snapshot.
      set({ persistenceReady: true });
      return true;
    }
    const restored = await callRepository('load', () => repository.loadMostRecent());
    if (!restored.ok) {
      set({
        persistenceReady: true,
        persistenceNotice: {
          kind: 'warning',
          message:
            restored.error.reason === 'legacy-wave5-format'
              ? LEGACY_WAVE5_FORMAT_MESSAGE
              : restored.error.code === 'unsupported-version'
                ? '新しいバージョンで作成されたプロジェクトがあります。データは変更せず保持しています。'
                : restored.error.code === 'conflict'
                  ? '複数画面で編集された未保存内容が競合しています。どちらも削除せず保持しています。'
                : '保存データの一部を読み込めませんでした。破損したデータは削除せず保持しています。',
        },
      });
      return true;
    }

    if (restored.value) {
      const loaded = restored.value;
      const audioIssues = await inspectAudioAssetIssues(loaded.project);
      const hadMidiTake = get().midiRecordingActive;
      const activate = () => activateProject(loaded.project, loaded, audioIssues);
      const activated = hadMidiTake
        ? await runProjectOperation(async () => activate(), loaded.project.id)
        : activate();
      if (!activated) {
        if (hadMidiTake) {
          initializationFailed = true;
          set({ persistenceReady: true });
          return false;
        }
        set({
          persistenceReady: true,
          persistenceNotice: {
            kind: 'warning',
            message: '保存データを安全に有効化できませんでした。元データは変更せず保持しています。',
          },
        });
        return true;
      }
      if (restored.value.recovered) {
        const recoveredTitle = restored.value.project.title || '名称未設定';
        const assetNotice = audioAssetIssueNotice(audioIssues);
        set({
          persistenceNotice: assetNotice ?? {
              kind: 'recovered',
              message: `「${recoveredTitle}」を検証済みの保存世代から復元しました。`,
            },
        });
        // Repair a missing/corrupt/stale head only after the recovered bytes
        // have passed the canonical decoder.
        if (!(await persistActivatedProject(restored.value.project))) {
          set({ persistenceReady: true });
          return true;
        }
      } else {
        const assetNotice = audioAssetIssueNotice(audioIssues);
        if (assetNotice) set({ persistenceNotice: assetNotice });
      }
    }
    set({ persistenceReady: true });
    await refreshSavedProjectsNow(false);
    return true;
  };

  /** Publish the effective scale-snap setting after its state is committed. */
  const publishScaleSnapStateIfEnabled = (): void => {
    const state = get();
    if (!state.editor.scaleSnap) return;
    publishAppEvent({
      type: 'scale_snap.enabled',
      payload: { key: state.project.key, scale: state.project.scale },
    });
  };

  /** Close the open transaction. Returns true when the requested outcome took effect. */
  const closeProjectTransaction = (mode: 'commit' | 'cancel'): boolean => {
    const transaction = openProjectTransaction;
    if (transaction === null) return false;
    const matches = transactionMatchesActiveProject();
    openProjectTransaction = null;
    // Stale (another project was activated): never touch the current one.
    if (!matches) return false;
    const state = get();
    const current = state.project;
    if (current === transaction.base) {
      // The lock changed even though the project did not.
      set({});
      return true;
    }
    if (mode === 'commit') {
      if (scheduleSave(current, state.saveState.revision + 1)) {
        set({
          past: [...get().past, transaction.base].slice(-HISTORY_CAP),
          future: [],
        });
        return true;
      }
      // Persistence refused the gesture result; restore the base instead.
    }
    const base = transaction.base;
    const playing = state.transport.phase !== 'stopped';
    // Project data only: transport and playback state stay exactly as they are.
    set((latest) => ({
      project: base,
      trackFolders: reconcileFoldersAfterEdit(latest.trackFolders, base),
      editor: reconcileEditorSelection(latest.editor, base),
      armedAudioTrackId: reconcileArmedAudioTrackId(latest.armedAudioTrackId, base),
      audioWarpAuditionClipId: hasAuditionableAudioWarp(
        base,
        latest.audioWarpAuditionClipId,
      )
        ? latest.audioWarpAuditionClipId
        : null,
      automationReadScalarCommit: playing && transaction.readScalarTargets.length > 0
        ? {
            playbackRequestId: latest.transport.playbackRequestId,
            targets: transaction.readScalarTargets.map((target) =>
              Object.freeze({ ...target })),
          }
        : latest.automationReadScalarCommit,
    }));
    if (base.key !== current.key || base.scale !== current.scale) {
      publishScaleSnapStateIfEnabled();
    }
    return mode === 'cancel';
  };

  // Debounced MIDI edits are committed when another operation takes over.
  const commitInterruptibleProjectTransaction = (owner?: object): boolean =>
    !openProjectTransaction?.interruptible
    || openProjectTransaction.token === owner
    || !transactionMatchesActiveProject()
    || get().commitProjectTransaction(openProjectTransaction.token);

  const hasPendingInterruptibleEdit = (): boolean =>
    openProjectTransaction?.interruptible === true
    && transactionMatchesActiveProject()
    && openProjectTransaction.base !== get().project;

  /**
   * Tutorial events for what a committed change did to the project's structure.
   * One shared point, so every path that creates a track or changes the song
   * length (dialogs, imports, suggestions, assistants) reports it exactly once.
   * Undo/redo never come through here: an event means "the user did this".
   */
  const publishCommittedStructureEvents = (before: Project, after: Project): void => {
    if (before.id !== after.id) return;
    const known = new Set(before.tracks.map((track) => track.id));
    for (const track of after.tracks) {
      if (known.has(track.id)) continue;
      publishAppEvent({
        type: 'track.added',
        payload: { trackId: track.id, trackName: track.name, trackType: track.type },
      });
    }
    if (before.lengthBars !== after.lengthBars) {
      publishAppEvent({ type: 'song.lengthChanged', payload: { lengthBars: after.lengthBars } });
    }
  };

  /** Apply an immutable project change: bump updatedAt, push history, save. */
  const commitProject = (
    next: Project,
    verifiedAddedAudioAssetIds?: string | readonly string[],
    recordingAuthorization?: Readonly<{
      operationId: number;
      expectedSnapshot: Project;
    }>,
    automationAuthorization?: AutomationRecordingOwnership & { prepare?: Parameters<AutomationRecordingCommit>[2] },
    automationReadScalarTarget?: AutomationTarget,
    committingMidiTake = false,
    transactionToken?: object,
  ): boolean => {
    if (get().projectOperationBusy || get().midiRecordingActive !== committingMidiTake) return false;
    if (!commitInterruptibleProjectTransaction(transactionToken)) return false;
    if (
      openProjectTransaction !== null
      && (recordingAuthorization !== undefined || automationAuthorization !== undefined)
    ) {
      // Recording and automation punch-outs own their own history boundaries.
      closeProjectTransaction('commit');
    }
    const stateAtCommit = get();
    const hasAutomationPass = automationCoordinator.hasActivePass();
    if (
      hasAutomationPass
      && automationAuthorization === undefined
      && automationReadScalarTarget === undefined
    ) {
      return false;
    }
    if (
      automationAuthorization !== undefined
      && (
        stateAtCommit.project.id !== automationAuthorization.projectId
        || stateAtCommit.saveState.activationId !== automationAuthorization.activationId
        || stateAtCommit.transport.playbackRequestId
          !== automationAuthorization.playbackRequestId
        || stateAtCommit.audioRecordingOperationId !== null
      )
    ) {
      return false;
    }
    if (stateAtCommit.audioRecordingOperationId !== null) {
      if (
        recordingAuthorization === undefined
        || recordingAuthorization.operationId !== stateAtCommit.audioRecordingOperationId
        || recordingAuthorization.expectedSnapshot !== stateAtCommit.project
      ) {
        return false;
      }
    } else if (recordingAuthorization !== undefined) {
      return false;
    }
    const current = stateAtCommit.project;
    if (next === current) return verifiedAddedAudioAssetIds === undefined;
    const verifiedAddition = typeof verifiedAddedAudioAssetIds === 'string'
      ? hasVerifiedReadyAudioAssetAppend(current, next, verifiedAddedAudioAssetIds)
      : verifiedAddedAudioAssetIds !== undefined
        && hasVerifiedReadyAudioAssetBatchAppend(current, next, verifiedAddedAudioAssetIds);
    if (verifiedAddedAudioAssetIds !== undefined && !verifiedAddition) return false;
    const stamped: Project = { ...next, updatedAt: nowIso() };
    const encoded = encodeProjectJson(stamped);
    if (!encoded.ok) {
      if (committingMidiTake) {
        retainMidiTake(refuseMidiRecording(
          encoded.error.code === 'too-large' ? 'project-too-large'
            : encoded.error.code === 'serialization-failed' ? 'project-serialization-failed'
              : 'project-invalid',
        ));
        return false;
      }
      // This candidate was never adopted or sent to the repository. Keep the
      // durability state of the current valid project intact; a rejected edit
      // is not a failed save of the project the user still has on screen.
      set({
        persistenceNotice: {
          kind: 'warning',
          message:
            encoded.error.code === 'too-large'
              ? 'この変更を加えるとプロジェクトの保存上限を超えるため、反映しませんでした。現在の内容はそのままです。'
              : encoded.error.code === 'serialization-failed'
                ? 'この変更を安全な保存形式へ変換できないため、反映しませんでした。現在の内容はそのままです。'
                : 'この変更はプロジェクトの範囲外になるため、反映しませんでした。現在の内容はそのままです。',
        },
      });
      return false;
    }
    const preparedReadScalarRebase = hasAutomationPass && automationReadScalarTarget !== undefined
      ? automationCoordinator.prepareReadScalarRebase(current, stamped)
      : null;
    if (preparedReadScalarRebase !== null && !preparedReadScalarRebase.ok) {
      return false;
    }
    if (
      preparedReadScalarRebase?.ok
      && preparedReadScalarRebase.preparation !== null
      && (
        preparedReadScalarRebase.changedTargets.length !== 1
        || preparedReadScalarRebase.changedTargets[0]?.trackId
          !== automationReadScalarTarget?.trackId
        || preparedReadScalarRebase.changedTargets[0]?.type
          !== automationReadScalarTarget?.type
      )
    ) {
      return false;
    }
    // Inside a transaction only the live project changes; the commit adds the
    // one history entry and the first autosave of the gesture.
    const inTransaction = openProjectTransaction !== null;
    if (
      openProjectTransaction !== null
      && automationReadScalarTarget !== undefined
      && !openProjectTransaction.readScalarTargets.some((target) =>
        target.trackId === automationReadScalarTarget.trackId
        && target.type === automationReadScalarTarget.type)
    ) {
      openProjectTransaction.readScalarTargets.push({ ...automationReadScalarTarget });
    }
    const past = inTransaction
      ? get().past
      : [...get().past, current].slice(-HISTORY_CAP);
    const adopt = automationAuthorization?.prepare?.(stamped);
    if (adopt === null) return false;
    const publish = (saveState: ProjectSaveState) => {
      adopt?.();
      automationCoordinator.adoptPreparedReadScalarRebase(
        preparedReadScalarRebase?.ok
          ? preparedReadScalarRebase.preparation
          : null,
      );
      const topologyChanged = hasPlaybackTopologyChanged(current, stamped);
      set((state) => ({
        project: stamped,
        trackFolders: reconcileFoldersAfterEdit(state.trackFolders, stamped),
        saveState,
        ...(adopt && { automationRecording: automationCoordinator.snapshot() }),
        past,
        future: inTransaction ? state.future : [],
        editor: reconcileEditorSelection(state.editor, stamped),
        armedAudioTrackId: reconcileArmedAudioTrackId(state.armedAudioTrackId, stamped),
        audioWarpAuditionClipId: hasAuditionableAudioWarp(
          stamped,
          state.audioWarpAuditionClipId,
        )
          ? state.audioWarpAuditionClipId
          : null,
        transport: (automationAuthorization || automationReadScalarTarget) && !layersChanged(current, stamped)
          ? state.transport
          : transportAfterProjectChange(state.transport, topologyChanged),
        automationRecordingCommitRequestId:
          automationAuthorization?.playbackRequestId ?? null,
        automationReadScalarCommit: automationReadScalarTarget
          ? {
              playbackRequestId: state.transport.playbackRequestId,
              targets: [Object.freeze({ ...automationReadScalarTarget })],
            }
          : null,
      }));
    };
    if (inTransaction) publish(get().saveState);
    else if (!scheduleSave(stamped, get().saveState.revision + 1, publish)) return false;
    if (stamped.key !== current.key || stamped.scale !== current.scale) {
      publishScaleSnapStateIfEnabled();
    }
    if (stamped.audioAssets !== current.audioAssets && !verifiedAddition) {
      void refreshAudioAssetIssuesNow(stamped);
    }
    publishCommittedStructureEvents(current, stamped);
    return true;
  };

  const publishAutomationRuntime = (): void => {
    set({
      automationRecording: automationCoordinator.snapshot(),
      automationRecordingCommitRequestId: null,
      automationReadScalarCommit: null,
    });
  };

  const automationCommit: AutomationRecordingCommit = (expected, next, prepare) => {
    const { ownership, passIndex } = automationCoordinator.snapshot();
    const latest = get();
    if (!ownership || latest.project !== expected || latest.project.id !== ownership.projectId
      || latest.saveState.activationId !== ownership.activationId
      || latest.transport.playbackRequestId !== ownership.playbackRequestId
      || latest.automationRecording.passIndex !== passIndex) return false;
    if (prepare && next === expected) {
      const adopt = prepare(expected);
      if (!adopt) return false;
      adopt();
      publishAutomationRuntime();
      return true;
    }
    return commitProject(next, undefined, undefined, { ...ownership, prepare });
  };

  const advanceAutomationRecordingCycle = (requestId: number): boolean => {
    const state = get();
    if (requestId !== state.transport.playbackRequestId) return false;
    if (!state.automationRecording.passActive) return true;
    const ok = automationCoordinator.advanceCycle(state.project, automationCommit);
    if (!ok || !automationCoordinator.hasActivePass()) publishAutomationRuntime();
    return ok;
  };

  const finalizeAutomationPass = (
    _boundary: AutomationRecordingBoundary,
    explicitBeat?: number,
  ): boolean => {
    const state = get();
    const result = automationCoordinator.punchOutCurrent(
      state.project,
      state.saveState.activationId,
      automationCommit,
      explicitBeat,
    );
    publishAutomationRuntime();
    return result.ok;
  };

  function setMixerScalar(trackId: string, field: 'volume' | 'pan', value: number, token?: object) {
    const state = get();
    const { project } = state;
    const track = project.tracks.find(t => t.id === trackId);
    const target: AutomationTarget = { type: `track-${field}`, trackId };
    const [min, max] = automationValueRange(target.type);
    if (!track || !Number.isFinite(value) || value < min || value > max) return;
    const live = state.transport.phase === 'playing' && isSupportedAutomationTarget(project, target);
    if (live && automationCoordinator.modeForTrack(trackId) !== 'read') {
      const touching = state.automationRecording.touchingTargetKeys.includes(`${trackId}:${target.type}`);
      if (touching) state.updateAutomationGesture(target, value);
      else state.beginAutomationGesture(target, value);
      return;
    }
    if (track[field] === value) return;
    const committed = commitProject(
      mapTracks(project, t => t.id === trackId ? { ...t, [field]: value } : t),
      undefined, undefined, undefined, live ? target : undefined, false, token,
    );
    if (committed && field === 'volume') {
      const adoptedTrack = get().project.tracks.find((candidate) => candidate.id === trackId);
      if (!adoptedTrack) return;
      publishAppEvent({
        type: 'track.volumeChanged',
        payload: {
          trackId: adoptedTrack.id,
          trackName: adoptedTrack.name,
          volume: adoptedTrack.volume,
        },
      });
    }
  }

  return {
    project: startingProject,
    trackFolders: [],
    transport: makeTransport(),
    editor: makeEditor(startingProject),
    tutorialPanelOpen: false,
    inspector: { content: null },
    saveState: makeSaveState(
      startingProject,
      startingActivationId,
      false,
      crashProtectionAvailable,
    ),
    persistenceReady: false,
    projectOperationBusy: false,
    audioRecordingOperationId: null,
    midiRecordingActive: false,
    midiRecordingStopFailure: null,
    armedAudioTrackId: null,
    preferredMicrophoneInputDeviceId: null,
    recordingLatencyCompensationMode: 'estimated',
    recordingLatencyCalibration: null,
    recordingLatencyAdjustmentMs: 0,
    localDataErase: { phase: 'idle', eraseId: null, message: null },
    persistenceNotice: null,
    savedProjects: [],
    audioAssetIssues: {},
    audioWarpAuditionClipId: null,
    automationRecording: automationCoordinator.snapshot(),
    automationRecordingCommitRequestId: null,
    automationReadScalarCommit: null,
    past: [],
    future: [],

    applyMixerProjectChange: (expected, candidate, token) => {
      const state = get();
      return state.project === expected && state.localDataErase.phase === "idle"
        && state.audioRecordingOperationId === null && !state.automationRecording.passActive
        && openProjectTransaction?.token === token
        && commitProject(candidate, undefined, undefined, undefined, undefined, false, token);
    },
    applyProjectChange: (fn) => {
      const { project, midiRecordingActive } = get();
      if (midiRecordingActive) return false;
      const next = fn(project);
      // Guarded timeline edits signal rejection by returning the original snapshot.
      if (next === project && (project.trackVersions.length || project.midiTakeFolders.length
        || project.expressionMaps.length || project.liveLoopGrid.scenes.length ||
        project.tracks.some(t => t.clips.some(c => c.automationLanes?.length)))) return false;
      return commitProject(next);
    },
    splitClipAtBeat: (clipId, beat) => {
      const state = get();
      const { project } = state;
      const fail = (code: SplitClipFailure): SplitClipResult =>
        ({ ok: false, project, code, reason: SPLIT_CLIP_MESSAGES[code] });
      if (state.audioRecordingOperationId !== null || state.midiRecordingActive || automationCoordinator.hasActivePass()) {
        return fail('split-recording');
      }
      if (state.projectOperationBusy || state.isProjectTransactionOpen()) {
        return fail('split-project-unavailable');
      }
      const result = splitClip(project, clipId, beat);
      if (!result.ok) return result;
      const mismatch = checkSplitParity(project, result.project, result);
      if (mismatch) return fail(mismatch);

      const token = {};
      if (!state.beginProjectTransaction(token)) return fail('split-project-unavailable');
      if (!commitProject(result.project)) {
        state.cancelProjectTransaction(token);
        return fail('split-project-unavailable');
      }
      if (!state.commitProjectTransaction(token)) return fail('split-project-unavailable');
      publishAppEvent({
        type: 'clip.split',
        payload: { trackId: result.trackId, clipId: result.clipId, rightClipId: result.rightClipId },
      });
      return { ...result, project: get().project };
    },
    applyVerifiedAudioAssetAddition: (fn, verifiedAudioAssetId) => {
      const state = get();
      if (state.audioRecordingOperationId !== null || state.midiRecordingActive) return false;
      return commitProject(fn(state.project), verifiedAudioAssetId);
    },
    applyVerifiedRecordingAudioAssetAddition: (addition) => {
      const state = get();
      if (
        state.audioRecordingOperationId !== addition.operationId
        || state.project !== addition.expectedSnapshot
        || !isVerifiedRecordingAudioAssetAddition(
          addition.expectedSnapshot,
          addition.nextProject,
          addition.verifiedAudioAssetId,
        )
      ) {
        return false;
      }
      return commitProject(
        addition.nextProject,
        addition.verifiedAudioAssetId,
        {
          operationId: addition.operationId,
          expectedSnapshot: addition.expectedSnapshot,
        },
      );
    },
    applyVerifiedRecordingSequence: (steps) => {
      const state = get();
      const operationId = state.audioRecordingOperationId;
      if (operationId === null || !steps.length || steps.length > 10) return false;
      let current = state.project;
      const ids: string[] = [];
      for (const step of steps) {
        if (step.operationId !== operationId || step.expectedSnapshot !== current
          || !isVerifiedRecordingAudioAssetAddition(current, step.nextProject, step.verifiedAudioAssetId)) return false;
        ids.push(step.verifiedAudioAssetId);
        current = step.nextProject;
      }
      return commitProject(current, ids.length === 1 ? ids[0]! : ids, { operationId, expectedSnapshot: state.project });
    },
    applyVerifiedCycleRecordingAddition: (addition) => {
      const state = get();
      if (
        state.audioRecordingOperationId !== addition.operationId
        || state.project !== addition.expectedSnapshot
        || !isVerifiedCycleRecordingAddition(
          addition.expectedSnapshot,
          addition.nextProject,
          addition.verifiedAudioAssetIds,
          addition.folderId,
        )
      ) {
        return false;
      }
      return commitProject(
        addition.nextProject,
        addition.verifiedAudioAssetIds,
        {
          operationId: addition.operationId,
          expectedSnapshot: addition.expectedSnapshot,
        },
      );
    },
    applyVerifiedPunchRecordingAddition: (addition) => {
      const state = get();
      if (
        state.audioRecordingOperationId !== addition.operationId
        || state.project !== addition.expectedSnapshot
        || !isVerifiedPunchRecordingAddition(
          addition.expectedSnapshot,
          addition.nextProject,
          addition.verifiedAudioAssetId,
          addition.proof,
        )
      ) {
        return false;
      }
      return commitProject(
        addition.nextProject,
        addition.verifiedAudioAssetId,
        {
          operationId: addition.operationId,
          expectedSnapshot: addition.expectedSnapshot,
        },
      );
    },

    // --- project metadata ---
    setBpm: (bpm) => {
      const current = get().project;
      const bounded = Number.isFinite(bpm) ? Math.min(300, Math.max(20, bpm)) : current.bpm;
      const committed = commitProject({
        ...current,
        bpm: bounded,
        tempoMap: current.tempoMap.map((event, index) =>
          index === 0 ? { ...event, bpm: bounded } : event),
      });
      if (committed && bounded !== current.bpm) {
        publishAppEvent({ type: 'bpm.changed', payload: { bpm: bounded } });
      }
    },
    setKey: (key) => {
      if (get().project.key === key) return;
      commitProject({ ...get().project, key });
    },
    setScale: (scale) => {
      if (get().project.scale === scale) return;
      commitProject({ ...get().project, scale });
    },
    setTitle: (title) => commitProject({ ...get().project, title }),

    // --- chords ---
    addChord: (symbol, startBeat, durationBeats) => {
      const isMinor = /m(?!aj)/i.test(symbol);
      const root = symbol.replace(/maj7|m7|dim|aug|m|7/gi, '') || symbol;
      const chord: ChordEvent = {
        id: uid('chord'),
        startBeat,
        durationBeats,
        symbol,
        root,
        quality: isMinor ? 'minor' : 'major',
        notes: [],
      };
      const project = get().project;
      commitProject({ ...project, chordTrack: [...project.chordTrack, chord] });
    },
    updateChord: (id, patch) => {
      const project = get().project;
      commitProject({
        ...project,
        chordTrack: project.chordTrack.map((c) => (c.id === id ? { ...c, ...patch } : c)),
      });
    },
    removeChord: (id) => {
      const project = get().project;
      commitProject({
        ...project,
        chordTrack: project.chordTrack.filter((c) => c.id !== id),
      });
    },

    // --- notes ---
    addNote: (clipId, input) => {
      // 呼び出し元のオブジェクトを共有しない。getter を持つ入力や読めない形の表情は、実行せずに断る。
      const note = copyDataProperties(input);
      if (!note) return;
      const project = get().project;
      const track = trackOfClip(project, clipId);
      const ownerId = clipContentOwnerId(project, clipId);
      if (!track || !ownerId) return;
      if (noteExceedsRepeatLimitReason(project, clipId, note.startBeat, note.durationBeats) !== null) return;
      const expression = readNoteExpression(note);
      if (expression === null) return;
      const newNote: NoteEvent = { ...note, ...(expression && { expression }), id: note.id ?? uid('note') };
      const committed = commitProject(
        mapTracks(project, (t) => ({
          ...t,
          clips: t.clips.map((c) =>
            c.id === ownerId ? { ...c, notes: [...(c.notes ?? []), newNote] } : c,
          ),
        })),
      );
      if (!committed) return;
      publishAppEvent({
        type: 'note.added',
        payload: {
          pitch: newNote.pitch,
          startBeat: newNote.startBeat,
          durationBeats: newNote.durationBeats,
          trackId: track?.id ?? '',
          trackName: track?.name ?? '',
          inScale: pitchInScale(project, newNote.pitch),
        },
      });
    },
    updateNote: (clipId, noteId, input) => {
      const patch = copyDataProperties(input);
      if (!patch) return;
      const project = get().project;
      const track = trackOfClip(project, clipId);
      const instance = findProjectClip(project, clipId)?.clip;
      const effective = instance ? resolveClipContent(project, instance) : null;
      const ownerId = clipContentOwnerId(project, clipId);
      const current = effective?.notes?.find((note) => note.id === noteId);
      if (!track || !ownerId || !current) return;
      const expression = readNoteExpression(patch);
      if (expression === null) return;
      const updated: NoteEvent = { ...current, ...patch, ...(expression && { expression }) };
      if (
        updated.pitch === current.pitch &&
        updated.startBeat === current.startBeat &&
        updated.durationBeats === current.durationBeats &&
        updated.velocity === current.velocity &&
        updated.articulationId === current.articulationId &&
        sameNoteExpression(updated.expression, current.expression)
      ) {
        return;
      }
      const committed = commitProject(
        mapTracks(project, (t) => ({
          ...t,
          clips: t.clips.map((c) =>
            c.id === ownerId
              ? { ...c, notes: (c.notes ?? []).map((n) => (n.id === noteId ? updated : n)) }
              : c,
          ),
        })),
      );
      if (
        !committed ||
        (updated.pitch === current.pitch && updated.startBeat === current.startBeat)
      ) {
        return;
      }
      publishAppEvent({
        type: 'note.moved',
        payload: {
          pitch: updated.pitch,
          startBeat: updated.startBeat,
          trackId: track.id,
          trackName: track.name,
        },
      });
    },
    removeNote: (clipId, noteId) => {
      const project = get().project;
      const ownerId = clipContentOwnerId(project, clipId);
      if (!ownerId) return;
      commitProject(
        mapTracks(project, (t) => ({
          ...t,
          clips: t.clips.map((c) =>
            c.id === ownerId
              ? { ...c, notes: (c.notes ?? []).filter((n) => n.id !== noteId) }
              : c,
          ),
        })),
      );
    },

    // --- drums ---
    toggleDrumStep: (clipId, lane, stepIndex) => {
      const project = get().project;
      const track = trackOfClip(project, clipId);
      const instance = findProjectClip(project, clipId)?.clip;
      const effective = instance ? resolveClipContent(project, instance) : null;
      const ownerId = clipContentOwnerId(project, clipId);
      if (!track || !ownerId) return false;
      const prevEvents = effective?.drumEvents ?? [];
      const wasActive = prevEvents.some((e) => e.lane === lane && e.stepIndex === stepIndex);
      const committed = commitProject(
        mapTracks(project, (t) => ({
          ...t,
          clips: t.clips.map((c) => {
            if (c.id !== ownerId) return c;
            const events = c.drumEvents ?? [];
            const existing = events.find((e) => e.lane === lane && e.stepIndex === stepIndex);
            if (existing) {
              return { ...c, drumEvents: events.filter((e) => e !== existing) };
            }
            const newEvent: DrumEvent = {
              id: uid('drum'),
              lane,
              stepIndex,
              velocity: 100,
            };
            return { ...c, drumEvents: [...events, newEvent] };
          }),
        })),
      );
      if (!committed) return false;
      publishAppEvent({
        type: 'drum.stepToggled',
        payload: { lane, stepIndex, active: !wasActive, trackId: track.id },
      });
      return true;
    },

    // --- mixer ---
    setTrackVolume: (id, value, token) => setMixerScalar(id, 'volume', value, token),
    setTrackPan: (id, value, token) => setMixerScalar(id, 'pan', value, token),
    toggleMute: (trackId) => {
      const project = get().project;
      commitProject(mapTracks(project, (t) => (t.id === trackId ? { ...t, mute: !t.mute } : t)));
    },
    toggleSolo: (trackId) => {
      const project = get().project;
      commitProject(mapTracks(project, (t) => (t.id === trackId ? { ...t, solo: !t.solo } : t)));
    },

    // --- automation recording (runtime only until one punch-out commit) ---
    advanceAutomationRecordingCycle,
    setAutomationCrossoverEnabled: enabled => {
      automationCoordinator.crossoverEnabled = enabled;
      publishAutomationRuntime();
    },
    setAutomationGroupSuspended: (group, suspended) => {
      if (!advanceAutomationRecordingCycle(get().transport.playbackRequestId)
        || !automationCoordinator.setSuspended(group, suspended)) return false;
      publishAutomationRuntime();
      return true;
    },
    setTrackAutomationMode: (trackId, mode) => {
      const state = get();
      if (
        state.projectOperationBusy
        || state.audioRecordingOperationId !== null
      ) {
        return false;
      }
      if (
        automationTargetTypesForTrack(state.project, trackId).length === 0
      ) {
        return false;
      }
      if (
        automationCoordinator.hasActivePass()
        && !finalizeAutomationPass('mode-change')
      ) {
        return false;
      }
      if (!commitInterruptibleProjectTransaction()) return false;
      const latest = get();
      const result = automationCoordinator.setTrackMode(
        latest.project,
        latest.saveState.activationId,
        trackId,
        mode,
      );
      publishAutomationRuntime();
      return result.ok;
    },
    beginAutomationGesture: (target, value) => {
      const state = get();
      if (state.transport.phase === 'stopped') {
        const track = state.project.tracks.find(
          (candidate) => candidate.id === target.trackId,
        );
        if (
          !track
          || !isSupportedAutomationTarget(state.project, target)
          || !Number.isFinite(value)
          || (
            target.type === 'track-volume'
              ? value < 0 || value > 2
              : value < -1 || value > 1
          )
        ) {
          return false;
        }
        return commitProject(mapTracks(state.project, (candidate) => (
          candidate.id !== target.trackId
            ? candidate
            : target.type === 'track-volume'
              ? { ...candidate, volume: value }
              : { ...candidate, pan: value }
        )));
      }
      if (!advanceAutomationRecordingCycle(state.transport.playbackRequestId)) return false;
      const ownership = get().automationRecording.ownership;
      if (!ownership) return false;
      const result = automationCoordinator.gestureBegin(ownership, target, value);
      publishAutomationRuntime();
      return result.ok;
    },
    updateAutomationGesture: (target, value) => {
      const state = get();
      if (state.transport.phase === 'stopped') {
        return get().beginAutomationGesture(target, value);
      }
      if (!advanceAutomationRecordingCycle(state.transport.playbackRequestId)) return false;
      const ownership = get().automationRecording.ownership;
      if (!ownership) return false;
      const result = automationCoordinator.gestureUpdate(ownership, target, value);
      publishAutomationRuntime();
      return result.ok;
    },
    endAutomationGesture: (target) => {
      const state = get();
      if (state.transport.phase === 'stopped') return true;
      if (!advanceAutomationRecordingCycle(state.transport.playbackRequestId)) return false;
      const ownership = get().automationRecording.ownership;
      if (!ownership) return false;
      const result = automationCoordinator.gestureEnd(ownership, target);
      publishAutomationRuntime();
      return result.ok;
    },
    endActiveAutomationGestures: () => {
      const keys = [...get().automationRecording.touchingTargetKeys];
      for (const key of keys) {
        const type = key.endsWith(':track-volume')
          ? 'track-volume'
          : key.endsWith(':track-pan')
            ? 'track-pan'
            : null;
        if (type === null) return false;
        const trackId = key.slice(0, -(type.length + 1));
        if (
          trackId.length === 0
          || !get().endAutomationGesture({ type, trackId })
        ) {
          return false;
        }
      }
      return true;
    },
    attachAutomationPlaybackRuntime: (requestId, currentBeat, graph) => {
      const state = get();
      if (
        state.transport.playbackRequestId !== requestId
        || (
          state.transport.phase !== 'starting'
          && state.transport.phase !== 'playing'
        )
      ) {
        return false;
      }
      if (Object.values(state.automationRecording.trackModes).some((mode) => mode !== 'read')) {
        if (!commitInterruptibleProjectTransaction()) return false;
        closeProjectTransaction('commit');
      }
      const result = automationCoordinator.attachPlayback({
        project: get().project,
        activationId: state.saveState.activationId,
        playbackRequestId: requestId,
        currentBeat,
        loop: state.transport.loopEnabled ? safeLoopBounds(state.transport.loopStartBeat,
          state.transport.loopEndBeat, state.project.lengthBeats) : null,
        graph,
        audioRecordingActive: state.audioRecordingOperationId !== null || state.midiRecordingActive,
      });
      publishAutomationRuntime();
      return result.ok;
    },
    detachAutomationPlaybackRuntime: (ownership) => {
      automationCoordinator.detachPlayback(ownership);
      publishAutomationRuntime();
    },
    finalizeAutomationRecording: (boundary, explicitBeat) =>
      finalizeAutomationPass(boundary, explicitBeat),
    cancelAutomationRecording: () => {
      const state = get();
      const result = automationCoordinator.cancelCurrent(
        state.project,
        state.saveState.activationId,
      );
      publishAutomationRuntime();
      return result.ok;
    },

    // --- selection (UI only) ---
    openAutomationTarget: target => set(s => isSupportedAutomationTarget(s.project, target)
      ? { editor: { ...s.editor, selectedTrackId: target.trackId, activeView: 'automation', automationKey: automationTargetKey(target) } }
      : s),
    selectTrack: (trackId) => set((s) => ({
      editor: {
        ...s.editor,
        selectedTrackId: trackId,
        automationKey: trackId === s.editor.selectedTrackId ? s.editor.automationKey : undefined,
      },
    })),
    selectClip: (clipId) => set((state) => ({
      editor: {
        ...state.editor,
        selectedClipId: clipId,
        midiFocus: undefined,
        ...(clipId !== null ? { selectedTakeFolderId: null, selectedMidiTakeFolderId: null } : {}),
      },
    })),
    selectTakeFolder: (folderId) => set((state) => {
      const midi = state.project.midiTakeFolders.find(f => f.id === folderId);
      const folder = midi ?? state.project.audioTakeFolders.find(f => f.id === folderId);
      return {
        editor: {
          ...state.editor,
          selectedTakeFolderId: midi ? null : folder?.id ?? null,
          selectedMidiTakeFolderId: midi?.id ?? null,
          midiFocus: undefined,
          ...(folder !== undefined
            ? { selectedTrackId: folder.trackId, selectedClipId: null, automationKey: undefined }
            : {}),
        },
      };
    }),
    selectChord: (chordId) => set((s) => ({ editor: { ...s.editor, selectedChordId: chordId } })),
    selectNotes: (noteIds) => set((s) => ({ editor: { ...s.editor, selectedNoteIds: noteIds } })),

    // --- editor toggles (UI only) ---
    setActiveView: (view) => set((s) => ({ editor: { ...s.editor, activeView: view } })),
    toggleScaleSnap: () => {
      const enabled = !get().editor.scaleSnap;
      set((state) => ({ editor: { ...state.editor, scaleSnap: enabled } }));
      if (enabled) publishScaleSnapStateIfEnabled();
    },
    toggleChordToneHighlight: () =>
      set((s) => ({ editor: { ...s.editor, chordToneHighlight: !s.editor.chordToneHighlight } })),
    toggleGhostNotes: () =>
      set((s) => ({ editor: { ...s.editor, ghostNotes: !s.editor.ghostNotes } })),
    toggleNoteRoleColors: () =>
      set((s) => ({ editor: { ...s.editor, noteRoleColors: !s.editor.noteRoleColors } })),
    setZoomX: (zoomX) => set((s) => ({ editor: { ...s.editor, zoomX } })),
    setPianoRollTool: (tool) => {
      set((s) => ({ editor: { ...s.editor, pianoRollTool: tool } }));
      try {
        if (!areRendererStorageWritesFenced() && typeof localStorage !== 'undefined') {
          localStorage.setItem(PIANO_ROLL_TOOL_STORAGE_KEY, tool);
        }
      } catch {
        // The editor remains usable when storage is unavailable.
      }
    },
    setPianoRollMode: (mode) =>
      set((s) => ({ editor: { ...s.editor, pianoRollMode: mode } })),
    setSpectrumOpen: (open) => set((s) => ({ editor: { ...s.editor, spectrumOpen: open } })),
    requestExpandMixer: () =>
      set((s) => ({
        editor: { ...s.editor, mixerExpandedRequest: s.editor.mixerExpandedRequest + 1 },
      })),
    toggleTutorialPanel: () => set((s) => ({ tutorialPanelOpen: !s.tutorialPanelOpen })),
    setInspectorContent: (content) => set({ inspector: { content } }),
    setAudioWarpAuditionClipId: (clipId) => {
      const before = get();
      if (
        before.projectOperationBusy
        || before.audioRecordingOperationId !== null
        || (clipId !== null && !hasAuditionableAudioWarp(before.project, clipId))
        || before.audioWarpAuditionClipId === clipId
      ) {
        return false;
      }
      if (
        before.transport.phase !== 'stopped'
        && !finalizeAutomationPass('seek')
      ) {
        return false;
      }
      const state = get();
      if (
        state.projectOperationBusy
        || state.audioRecordingOperationId !== null
        || (clipId !== null && !hasAuditionableAudioWarp(state.project, clipId))
      ) {
        return false;
      }
      const restartPlayback = state.transport.phase !== 'stopped';
      set({
        audioWarpAuditionClipId: clipId,
        transport: restartPlayback
          ? {
              ...state.transport,
              phase: 'starting',
              isPlaying: false,
              playbackRequestId: state.transport.playbackRequestId + 1,
              audioIssue: null,
            }
          : state.transport,
      });
      return true;
    },

    // --- transport ---
    play: () => {
      const state = get();
      if (state.midiRecordingActive) {
        set({ persistenceNotice: { kind: 'warning', message: MIDI_RECORDING_PLAY_REFUSAL } });
        return;
      }
      if (
        state.projectOperationBusy
        || state.audioRecordingOperationId !== null
        || state.transport.phase !== 'stopped'
      ) return;
      const projectLength = transportProjectLengthBeats(state.project);
      const positionBeat =
        projectLength > 0 &&
        Number.isFinite(state.transport.positionBeat) &&
        state.transport.positionBeat >= 0 &&
        state.transport.positionBeat < projectLength
          ? state.transport.positionBeat
          : 0;
      set({
        transport: {
          ...state.transport,
          phase: 'starting',
          isPlaying: false,
          playbackRequestId: state.transport.playbackRequestId + 1,
          audioIssue: null,
          positionBeat,
        },
      });
    },
    startAudioRecordingPlayback: (operationId, startBeat, cycle, punch) => {
      const state = get();
      const projectLength = transportProjectLengthBeats(state.project);
      const oneShotIntentValid =
        cycle === undefined
        && punch === undefined
        && !state.transport.loopEnabled
        && !state.transport.punchEnabled;
      const cycleIntentValid = cycle !== undefined
        && punch === undefined
        && cycle !== null
        && state.transport.loopEnabled
        && !state.transport.punchEnabled
        && Number.isSafeInteger(cycle.passCount)
        && cycle.passCount >= 2
        && cycle.passCount <= MAX_AUDIO_TAKES_PER_FOLDER
        && isExactLoopRangeValid(
          cycle.loopStartBeat,
          cycle.loopEndBeat,
          projectLength,
        )
        && cycle.loopStartBeat === state.transport.loopStartBeat
        && cycle.loopEndBeat === state.transport.loopEndBeat
        && startBeat === cycle.loopStartBeat;
      const punchIntentValid = punch !== undefined
        && punch !== null
        && cycle === undefined
        && state.transport.punchEnabled
        && !state.transport.loopEnabled
        && punch.targetTrackId === state.armedAudioTrackId
        && state.project.tracks.some(
          (track) => track.id === punch.targetTrackId && track.type === 'audio',
        )
        && isExactLoopRangeValid(
          punch.punchInBeat,
          punch.punchOutBeat,
          projectLength,
        )
        && punch.punchInBeat === state.transport.punchInBeat
        && punch.punchOutBeat === state.transport.punchOutBeat
        && startBeat === Math.max(
          0,
          punch.punchInBeat - state.transport.punchPreRollBeats,
        )
        && Number.isFinite(punch.playbackEndBeat)
        && punch.playbackEndBeat === Math.min(
          projectLength,
          punch.punchOutBeat + state.transport.punchPostRollBeats,
        )
        && punch.playbackEndBeat >= punch.punchOutBeat;
      if (
        state.projectOperationBusy
        || state.midiRecordingActive
        || state.audioRecordingOperationId !== operationId
        || state.transport.phase !== 'stopped'
        || (!oneShotIntentValid && !cycleIntentValid && !punchIntentValid)
        || !Number.isFinite(startBeat)
        || startBeat < 0
        || startBeat >= projectLength
      ) {
        return null;
      }
      const requestId = state.transport.playbackRequestId + 1;
      set({
        transport: {
          ...state.transport,
          phase: 'starting',
          isPlaying: false,
          playbackRequestId: requestId,
          audioIssue: null,
          positionBeat: startBeat,
        },
      });
      return requestId;
    },
    confirmPlaybackStarted: (requestId) => {
      const state = get();
      if (
        state.transport.phase !== 'starting' ||
        state.transport.playbackRequestId !== requestId
      ) {
        return;
      }
      const positionBeats = state.transport.positionBeat;
      set({
        transport: {
          ...state.transport,
          phase: 'playing',
          isPlaying: true,
          audioIssue: null,
        },
      });
      publishAppEvent({
        type: 'transport.played',
        payload: { positionBeats },
      });
    },
    failPlaybackStart: (requestId, issue = 'start-failed') => {
      const state = get();
      if (
        state.transport.phase !== 'starting' ||
        state.transport.playbackRequestId !== requestId
      ) {
        return;
      }
      if (state.automationRecording.ownership?.playbackRequestId === requestId) {
        const cancelled = automationCoordinator.cancelCurrent(
          state.project,
          state.saveState.activationId,
        );
        publishAutomationRuntime();
        if (!cancelled.ok) return;
      }
      set({
        transport: {
          ...state.transport,
          phase: 'stopped',
          isPlaying: false,
          playbackRequestId: state.transport.playbackRequestId + 1,
          audioIssue: issue,
        },
      });
    },
    interruptPlayback: (requestId, issue = 'interrupted') => {
      const state = get();
      if (
        state.transport.phase === 'stopped' ||
        state.transport.playbackRequestId !== requestId
      ) {
        return;
      }
      if (state.automationRecording.ownership?.playbackRequestId === requestId) {
        if (!finalizeAutomationPass('stop')) return;
      }
      const latest = get();
      set({
        transport: {
          ...latest.transport,
          phase: 'stopped',
          isPlaying: false,
          playbackRequestId: latest.transport.playbackRequestId + 1,
          audioIssue: issue,
        },
      });
    },
    finishPlayback: (requestId) => {
      const state = get();
      if (
        state.transport.phase !== 'playing' ||
        state.transport.playbackRequestId !== requestId
      ) {
        return;
      }
      if (!finalizeAutomationPass('natural-end', state.project.lengthBeats)) return;
      const latest = get();
      if (
        latest.transport.phase === 'stopped'
        || latest.transport.playbackRequestId !== requestId
      ) {
        return;
      }
      set({
        transport: {
          ...latest.transport,
          phase: 'stopped',
          isPlaying: false,
          playbackRequestId: latest.transport.playbackRequestId + 1,
          positionBeat: 0,
        },
      });
    },
    clearAudioIssue: () =>
      set((state) => ({
        transport: { ...state.transport, audioIssue: null },
      })),
    stop: (reset) => {
      const before = get();
      if (before.transport.phase !== 'stopped') {
        if (!finalizeAutomationPass('stop')) return;
      }
      set((s) => {
        // Starting/playing -> pause (keep position) unless an explicit reset
        // is asked. Already stopped -> rewind to 0.
        const shouldReset = reset === true || s.transport.phase === 'stopped';
        return {
          transport: {
            ...s.transport,
            phase: 'stopped',
            isPlaying: false,
            playbackRequestId: s.transport.playbackRequestId + 1,
            positionBeat: shouldReset ? 0 : s.transport.positionBeat,
          },
        };
      });
    },
    setPosition: (beat) => {
      if (get().transport.phase !== 'stopped') {
        if (!finalizeAutomationPass('seek')) return;
      }
      set((s) => ({ transport: { ...s.transport, positionBeat: beat } }));
    },
    updatePlaybackPosition: (requestId, beat) => {
      const state = get();
      if (
        state.transport.phase !== 'playing'
        || state.transport.playbackRequestId !== requestId
        || !Number.isFinite(beat)
        || beat < 0
      ) {
        return;
      }
      set({
        transport: {
          ...state.transport,
          positionBeat: beat,
        },
      });
    },
    setLoopRange: (startBeat, endBeat) => {
      const before = get();
      const projectLength = transportProjectLengthBeats(before.project);
      if (
        before.audioRecordingOperationId !== null
        || before.midiRecordingActive
        || !isExactLoopRangeValid(startBeat, endBeat, projectLength)
      ) {
        return false;
      }

      if (
        before.transport.phase !== 'stopped'
        && !finalizeAutomationPass('seek')
      ) {
        return false;
      }
      const state = get();
      const supersedesPlayback = state.transport.phase !== 'stopped';
      const safePosition = safeTransportPosition(
        state.transport.positionBeat,
        projectLength,
      );
      const positionBeat =
        safePosition >= startBeat && safePosition < endBeat
          ? safePosition
          : startBeat;
      set({
        transport: {
          ...state.transport,
          phase: supersedesPlayback ? 'starting' : state.transport.phase,
          isPlaying: supersedesPlayback ? false : state.transport.isPlaying,
          playbackRequestId: supersedesPlayback
            ? state.transport.playbackRequestId + 1
            : state.transport.playbackRequestId,
          audioIssue: supersedesPlayback ? null : state.transport.audioIssue,
          positionBeat,
          loopEnabled: true,
          loopStartBeat: startBeat,
          loopEndBeat: endBeat,
          punchEnabled: false,
        },
      });
      return true;
    },
    toggleLoop: () => {
      const before = get();
      if (before.audioRecordingOperationId !== null || before.midiRecordingActive) return;
      if (
        before.transport.phase !== 'stopped'
        && !finalizeAutomationPass('seek')
      ) {
        return;
      }
      set((s) => {
        if (s.audioRecordingOperationId !== null || s.midiRecordingActive) return s;
        const projectLength = transportProjectLengthBeats(s.project);
        const bounds = safeLoopBounds(
          s.transport.loopStartBeat,
          s.transport.loopEndBeat,
          projectLength,
        );
        const supersedesPlayback = s.transport.phase !== 'stopped';

        return {
          transport: {
            ...s.transport,
            phase: supersedesPlayback ? 'starting' : s.transport.phase,
            isPlaying: supersedesPlayback ? false : s.transport.isPlaying,
            playbackRequestId: supersedesPlayback
              ? s.transport.playbackRequestId + 1
              : s.transport.playbackRequestId,
            audioIssue: supersedesPlayback ? null : s.transport.audioIssue,
            positionBeat: safeTransportPosition(
              s.transport.positionBeat,
              projectLength,
            ),
            loopEnabled: !s.transport.loopEnabled,
            loopStartBeat: bounds.startBeat,
            loopEndBeat: bounds.endBeat,
            punchEnabled: false,
          },
        };
      });
    },
    setPunchRange: (punchInBeat, punchOutBeat) => {
      const state = get();
      const projectLength = transportProjectLengthBeats(state.project);
      if (
        state.audioRecordingOperationId !== null
        || state.midiRecordingActive
        || state.projectOperationBusy
        || state.transport.phase !== 'stopped'
        || !isExactLoopRangeValid(punchInBeat, punchOutBeat, projectLength)
      ) {
        return false;
      }
      set({
        transport: {
          ...state.transport,
          punchEnabled: true,
          punchInBeat,
          punchOutBeat,
          loopEnabled: false,
          positionBeat: Math.max(
            0,
            punchInBeat - state.transport.punchPreRollBeats,
          ),
        },
      });
      return true;
    },
    setPunchRoll: (preRollBeats, postRollBeats) => {
      const state = get();
      if (
        state.audioRecordingOperationId !== null
        || state.midiRecordingActive
        || state.projectOperationBusy
        || state.transport.phase !== 'stopped'
        || !Number.isSafeInteger(preRollBeats)
        || !Number.isSafeInteger(postRollBeats)
        || preRollBeats < 0
        || preRollBeats > 16
        || postRollBeats < 0
        || postRollBeats > 16
      ) {
        return false;
      }
      set({
        transport: {
          ...state.transport,
          punchPreRollBeats: preRollBeats,
          punchPostRollBeats: postRollBeats,
          positionBeat: state.transport.punchEnabled
            ? Math.max(0, state.transport.punchInBeat - preRollBeats)
            : state.transport.positionBeat,
        },
      });
      return true;
    },
    togglePunch: () =>
      set((state) => {
        if (
          state.audioRecordingOperationId !== null
          || state.midiRecordingActive
          || state.projectOperationBusy
          || state.transport.phase !== 'stopped'
        ) {
          return state;
        }
        const projectLength = transportProjectLengthBeats(state.project);
        const bounds = safeLoopBounds(
          state.transport.punchInBeat,
          state.transport.punchOutBeat,
          projectLength,
        );
        const punchEnabled = !state.transport.punchEnabled;
        return {
          transport: {
            ...state.transport,
            punchEnabled,
            punchInBeat: bounds.startBeat,
            punchOutBeat: bounds.endBeat,
            loopEnabled: punchEnabled ? false : state.transport.loopEnabled,
            positionBeat: punchEnabled
              ? Math.max(
                  0,
                  bounds.startBeat - state.transport.punchPreRollBeats,
                )
              : safeTransportPosition(state.transport.positionBeat, projectLength),
          },
        };
      }),
    toggleMetronome: () =>
      set((s) => s.audioRecordingOperationId === null
        ? { transport: { ...s.transport, metronome: !s.transport.metronome } }
        : s),

    startMidiRecording: (options, elapsed) => {
      const state = get();
      if (state.audioRecordingOperationId !== null) return refuseMidiRecording('audio-recording-active');
      if (state.midiRecordingActive) return refuseMidiRecording('midi-recording-active');
      if (state.projectOperationBusy || state.localDataErase.phase !== 'idle' || automationCoordinator.hasActivePass()) {
        return refuseMidiRecording('project-busy');
      }
      const started = startMidiTake(state.project, options);
      if (!started.ok) return started;
      if (!commitInterruptibleProjectTransaction()) return refuseMidiRecording('project-busy');
      if (openProjectTransaction !== null && !closeProjectTransaction('commit')) {
        return refuseMidiRecording('project-busy');
      }
      midiTake = started.session;
      midiTakeElapsed = elapsed;
      set({ midiRecordingActive: true });
      return started;
    },
    feedMidiRecording: (event) => {
      if (midiTake !== null) midiTake = feedMidiRecordingEvent(midiTake, event);
    },
    stopMidiRecording: (stop) => {
      if (midiTake === null) return null;
      const elapsed = stop === undefined ? midiTakeElapsed?.() : undefined;
      const timeSec = elapsed !== undefined && Number.isFinite(elapsed)
        ? Math.max(elapsed, midiTake.lastTimeSec)
        : midiTake.lastTimeSec;
      const before = get().midiRecordingStopFailure;
      const result = stopMidiTake(get().project, midiTake, stop ?? { timeSec });
      if (!result.ok) return retainMidiTake(result);
      if (result.changed
        && !commitProject(result.project, undefined, undefined, undefined, undefined, true)) {
        const failure = get().midiRecordingStopFailure;
        if (failure !== null && failure !== before) return failure;
        return retainMidiTake(refuseMidiRecording('project-busy'));
      }
      clearMidiTake();
      return result;
    },
    finalizeMidiRecording: () => {
      if (midiTake === null) return !get().midiRecordingActive;
      return get().stopMidiRecording({ timeSec: midiTake.lastTimeSec })?.ok === true;
    },
    discardMidiRecording: () => {
      if (midiTake !== null) clearMidiTake();
    },

    // --- microphone recording lifecycle ---
    setAudioTrackArmed: (trackId) => {
      const state = get();
      if (
        state.projectOperationBusy
        || state.audioRecordingOperationId !== null
        || state.localDataErase.phase !== 'idle'
      ) {
        return false;
      }
      if (
        trackId !== null
        && !state.project.tracks.some(
          (track) => track.id === trackId && track.type === 'audio',
        )
      ) {
        return false;
      }
      const nextTrackId = trackId === state.armedAudioTrackId ? null : trackId;
      if (state.armedAudioTrackId !== nextTrackId) {
        set({ armedAudioTrackId: nextTrackId });
      }
      return true;
    },
    setPreferredMicrophoneInputDeviceId: (deviceId) => {
      const state = get();
      if (
        state.projectOperationBusy
        || state.audioRecordingOperationId !== null
        || state.localDataErase.phase !== 'idle'
      ) {
        return false;
      }
      if (deviceId !== null && deviceId.length === 0) return false;
      if (state.preferredMicrophoneInputDeviceId !== deviceId) {
        set({
          preferredMicrophoneInputDeviceId: deviceId,
          recordingLatencyCalibration: null,
          recordingLatencyCompensationMode:
            state.recordingLatencyCompensationMode === 'calibrated'
              ? 'estimated'
              : state.recordingLatencyCompensationMode,
        });
      }
      return true;
    },
    setRecordingLatencyCompensationMode: (mode) => {
      const state = get();
      if (
        state.projectOperationBusy
        || state.audioRecordingOperationId !== null
        || state.localDataErase.phase !== 'idle'
        || (mode !== 'calibrated' && mode !== 'estimated' && mode !== 'off')
        || (mode === 'calibrated' && state.recordingLatencyCalibration === null)
      ) {
        return false;
      }
      if (state.recordingLatencyCompensationMode !== mode) {
        set({ recordingLatencyCompensationMode: mode });
      }
      return true;
    },
    commitRecordingLatencyCalibration: (operationId, calibration) => {
      const state = get();
      if (
        state.projectOperationBusy
        || state.audioRecordingOperationId !== operationId
        || state.localDataErase.phase !== 'idle'
        || typeof calibration.inputDeviceId !== 'string'
        || calibration.inputDeviceId.length === 0
        || calibration.inputDeviceId !== state.preferredMicrophoneInputDeviceId
        || !Number.isSafeInteger(calibration.contextGeneration)
        || calibration.contextGeneration <= 0
        || !Number.isSafeInteger(calibration.sampleRate)
        || calibration.sampleRate < 8_000
        || calibration.sampleRate > 192_000
        || !Number.isSafeInteger(calibration.latencyFrames)
        || calibration.latencyFrames < 0
        || calibration.latencyFrames
          > calibration.sampleRate * MAX_RECORDING_LATENCY_CALIBRATION_SECONDS
        || !Number.isFinite(calibration.confidence)
        || calibration.confidence < MIN_RECORDING_LATENCY_CALIBRATION_CONFIDENCE
        || calibration.confidence > 1
      ) {
        return false;
      }
      set({
        recordingLatencyCalibration: Object.freeze({ ...calibration }),
        recordingLatencyCompensationMode: 'calibrated',
      });
      return true;
    },
    clearRecordingLatencyCalibration: () => {
      const state = get();
      if (state.recordingLatencyCalibration !== null) {
        set({
          recordingLatencyCalibration: null,
          recordingLatencyCompensationMode:
            state.recordingLatencyCompensationMode === 'calibrated'
              ? 'estimated'
              : state.recordingLatencyCompensationMode,
        });
      }
      return true;
    },
    setRecordingLatencyAdjustmentMs: (milliseconds) => {
      const state = get();
      if (
        state.projectOperationBusy
        || state.audioRecordingOperationId !== null
        || state.localDataErase.phase !== 'idle'
        || !Number.isSafeInteger(milliseconds)
        || milliseconds < MIN_RECORDING_LATENCY_ADJUSTMENT_MS
        || milliseconds > MAX_RECORDING_LATENCY_ADJUSTMENT_MS
      ) {
        return false;
      }
      if (state.recordingLatencyAdjustmentMs !== milliseconds) {
        set({ recordingLatencyAdjustmentMs: milliseconds });
      }
      return true;
    },
    tryBeginAudioRecordingOperation: () => {
      const state = get();
      if (
        state.projectOperationBusy
        || state.audioRecordingOperationId !== null
        || state.midiRecordingActive
        || automationCoordinator.hasActivePass()
        || state.localDataErase.phase !== 'idle'
      ) {
        return null;
      }
      // Like Undo finalizing an automation pass: an open gesture becomes one
      // committed step before recording freezes its snapshot.
      if (!commitInterruptibleProjectTransaction()) return null;
      closeProjectTransaction('commit');
      const operationId = nextAudioRecordingOperationId;
      nextAudioRecordingOperationId =
        nextAudioRecordingOperationId === Number.MAX_SAFE_INTEGER
          ? 1
          : nextAudioRecordingOperationId + 1;
      set({ audioRecordingOperationId: operationId });
      return operationId;
    },
    finishAudioRecordingOperation: (operationId) => {
      if (get().audioRecordingOperationId !== operationId) return;
      set((state) => ({
        audioRecordingOperationId: null,
        persistenceNotice:
          state.persistenceNotice?.kind === 'warning'
          && state.persistenceNotice.message === RECORDING_CLOSE_BLOCKED_NOTICE
            ? null
            : state.persistenceNotice,
      }));
    },

    // --- history ---
    undo: () => {
      if (get().projectOperationBusy || get().audioRecordingOperationId !== null || get().midiRecordingActive) return;
      if (!finalizeAutomationPass('undo')) return;
      closeProjectTransaction('commit');
      const { past, project, future } = get();
      const previous = past[past.length - 1];
      if (!previous) return;
      const restored = historySnapshot(previous, project);
      const revision = get().saveState.revision + 1;
      if (!scheduleSave(restored, revision)) return;
      const topologyChanged = hasPlaybackTopologyChanged(project, restored);
      set((state) => ({
        project: restored,
        trackFolders: reconcileFoldersAfterEdit(state.trackFolders, restored),
        past: past.slice(0, -1),
        future: [project, ...future].slice(0, HISTORY_CAP),
        editor: historyEditor(state, previous, restored, true),
        armedAudioTrackId: reconcileArmedAudioTrackId(state.armedAudioTrackId, restored),
        audioWarpAuditionClipId: hasAuditionableAudioWarp(
          restored,
          state.audioWarpAuditionClipId,
        )
          ? state.audioWarpAuditionClipId
          : null,
        transport: transportAfterProjectChange(state.transport, topologyChanged),
      }));
      if (restored.key !== project.key || restored.scale !== project.scale) {
        publishScaleSnapStateIfEnabled();
      }
      void refreshAudioAssetIssuesNow(restored);
    },
    redo: () => {
      if (get().projectOperationBusy || get().audioRecordingOperationId !== null || get().midiRecordingActive) return;
      if (!finalizeAutomationPass('redo')) return;
      closeProjectTransaction('commit');
      const { past, project, future } = get();
      const next = future[0];
      if (!next) return;
      const restored = historySnapshot(next, project);
      const revision = get().saveState.revision + 1;
      if (!scheduleSave(restored, revision)) return;
      const topologyChanged = hasPlaybackTopologyChanged(project, restored);
      set((state) => ({
        project: restored,
        trackFolders: reconcileFoldersAfterEdit(state.trackFolders, restored),
        past: [...past, project].slice(-HISTORY_CAP),
        future: future.slice(1),
        editor: historyEditor(state, next, restored, false),
        armedAudioTrackId: reconcileArmedAudioTrackId(state.armedAudioTrackId, restored),
        audioWarpAuditionClipId: hasAuditionableAudioWarp(
          restored,
          state.audioWarpAuditionClipId,
        )
          ? state.audioWarpAuditionClipId
          : null,
        transport: transportAfterProjectChange(state.transport, topologyChanged),
      }));
      if (restored.key !== project.key || restored.scale !== project.scale) {
        publishScaleSnapStateIfEnabled();
      }
      void refreshAudioAssetIssuesNow(restored);
    },
    canUndo: () => get().audioRecordingOperationId === null && !get().midiRecordingActive
      && (get().past.length > 0 || hasPendingInterruptibleEdit()),
    canRedo: () => get().audioRecordingOperationId === null && !get().midiRecordingActive
      && !hasPendingInterruptibleEdit() && get().future.length > 0,
    beginProjectTransaction: (token, pointerId, mode) => {
      const state = get();
      if (automationCoordinator.hasActivePass()) {
        set({
          persistenceNotice: {
            kind: 'warning',
            message: 'オートメーションを記録中です。ドラッグで音量やパンを変えるには、再生を止めてください。',
          },
        });
        return false;
      }
      if (
        state.projectOperationBusy
        || state.audioRecordingOperationId !== null
        || state.midiRecordingActive
        || state.localDataErase.phase !== 'idle'
      ) {
        return false;
      }
      if (!commitInterruptibleProjectTransaction(token)) return false;
      if (openProjectTransaction !== null) {
        if (transactionMatchesActiveProject()) return false;
        openProjectTransaction = null;
      }
      openProjectTransaction = {
        token,
        pointerId,
        base: get().project,
        projectId: state.project.id,
        activationId: state.saveState.activationId,
        interruptible: mode === 'interruptible',
        readScalarTargets: [],
      };
      // Notify subscribers to isProjectTransactionOpen before the first edit.
      set({});
      return true;
    },
    commitProjectTransaction: (token) => {
      if (openProjectTransaction?.token !== token) return false;
      return closeProjectTransaction('commit');
    },
    cancelProjectTransaction: (token) => {
      if (openProjectTransaction?.token !== token) return false;
      return closeProjectTransaction('cancel');
    },
    finalizeProjectTransaction: () => {
      closeProjectTransaction('commit');
    },
    isProjectTransactionOpen: () => transactionMatchesActiveProject(),
    ownsProjectTransaction: (token, pointerId) =>
      openProjectTransaction?.token === token
      && (pointerId === undefined || openProjectTransaction.pointerId === pointerId)
      && transactionMatchesActiveProject(),
    committedProject: () =>
      transactionMatchesActiveProject() && openProjectTransaction !== null
        ? openProjectTransaction.base
        : get().project,

    // --- persistence ---
    initializePersistence: () => {
      if (get().localDataErase.phase !== 'idle') return Promise.resolve();
      initializationPromise ??= initializePersistenceNow().then((initialized) => {
        // Keep a successful bootstrap single-flight for the app lifetime, but
        // allow the explicit save retry to rerun a failed native migration.
        if (!initialized) initializationPromise = null;
      });
      return initializationPromise;
    },
    saveToLocalStorage: async () => {
      if (initializationFailed) {
        await get().initializePersistence();
        if (initializationFailed) return false;
      }
      const state = get();
      if (state.projectOperationBusy) return false;
      if (!commitInterruptibleProjectTransaction()) return false;
      const current = get();
      if (!coordinator.markDirty({
        // Mid-gesture, the last committed project is what gets saved.
        project: get().committedProject(),
        activationId: current.saveState.activationId,
        revision: current.saveState.revision,
      })) {
        exposeCoordinatorConflict();
        return false;
      }
      firstDirtyAt ??= Date.now();
      set({ saveState: { ...current.saveState, phase: 'pending' } });
      return flushPendingSaveNow();
    },
    runExclusiveStorageMaintenance: async <T>(operation: () => Promise<T>): Promise<StorageMaintenanceOutcome<T>> => {
      const state = get();
      if (!state.persistenceReady) return { ran: false, reason: 'persistence-not-ready' };
      if (state.localDataErase.phase !== 'idle') return { ran: false, reason: 'local-data-erase' };
      if (state.projectOperationBusy) return { ran: false, reason: 'project-busy' };
      if (state.audioRecordingOperationId !== null) return { ran: false, reason: 'audio-recording' };
      if (state.midiRecordingActive) return { ran: false, reason: 'midi-recording' };
      if (state.transport.phase !== 'stopped') return { ran: false, reason: 'transport-active' };
      if (state.isProjectTransactionOpen()) return { ran: false, reason: 'edit-in-progress' };

      try {
        set({ projectOperationBusy: true });
        await flushPendingSaveNow();
        const { phase } = get().saveState;
        if (phase === 'pending' || phase === 'error') return { ran: false, reason: 'save-unsettled' };
        return { ran: true, value: await operation() };
      } finally {
        set({ projectOperationBusy: false });
      }
    },
    flushPendingSave: () =>
      get().localDataErase.phase === 'idle' && commitInterruptibleProjectTransaction()
        ? flushPendingSaveNow()
        : Promise.resolve(false),
    flushPendingSaveSynchronously: () => {
      if (get().localDataErase.phase !== 'idle') return false;
      if (!commitInterruptibleProjectTransaction()) return false;
      clearSaveTimers();
      const result = coordinator.flushSynchronously();
      if (!result.ok) {
        exposeSaveFailure(result.error);
        return false;
      }
      const state = get();
      const receipt = result.value.receipt;
      const recoveryReceipt = result.value.recoveryReceipt;
      const recoveryProtected =
        recoveryReceipt !== null &&
        recoveryReceipt.projectId === state.project.id &&
        recoveryReceipt.activationId === state.saveState.activationId &&
        recoveryReceipt.revision >= state.saveState.revision;
      if (
        receipt === null &&
        result.value.recoveryReceipt === null &&
        result.value.persistedRevision < state.saveState.revision
      ) {
        // A no-op sync flush must not erase an existing degraded/error state or
        // claim that an unsaved revision became durable.
        return false;
      }
      if (receipt === null && state.saveState.phase === 'idle') return true;
      if (receipt === null || receipt.activationId === state.saveState.activationId) {
        const preserveFailure = state.saveState.phase === 'error';
        set({
          saveState: {
            ...state.saveState,
            phase: preserveFailure
              ? 'error'
              : result.value.clean && result.value.persistedRevision >= state.saveState.revision
                ? 'saved'
                : 'pending',
            persistedRevision: Math.max(
              state.saveState.persistedRevision,
              result.value.persistedRevision,
            ),
            protectedRevision: Math.max(
              state.saveState.protectedRevision,
              coordinator.protectedRevision(),
              recoveryReceipt?.revision ?? -1,
            ),
            lastSavedAt: receipt?.savedAt ?? state.saveState.lastSavedAt,
            failure: preserveFailure ? state.saveState.failure : null,
            retry: preserveFailure ? state.saveState.retry : null,
            protectionFailed: recoveryProtected ? false : state.saveState.protectionFailed,
          },
        });
      }
      // A verified recovery journal is not a canonical clean save, but it is
      // durable enough for the native close contract and will be promoted on
      // the next bootstrap through normal locked repository I/O.
      return result.value.clean || recoveryProtected;
    },
    tryBeginNativeClose: () => {
      const state = get();
      if (state.midiRecordingActive) {
        set({ persistenceNotice: { kind: 'warning', message: 'MIDI 録音を止めてから終了してください。' } });
        return false;
      }
      if (
        nativeCloseFenced ||
        state.projectOperationBusy ||
        state.audioRecordingOperationId !== null ||
        state.localDataErase.phase !== 'idle'
      ) {
        if (state.audioRecordingOperationId !== null) {
          set({
            persistenceNotice: {
              kind: 'warning',
              message: RECORDING_CLOSE_BLOCKED_NOTICE,
            },
          });
        }
        return false;
      }
      if (!finalizeAutomationPass('native-close')) return false;
      if (!commitInterruptibleProjectTransaction()) return false;
      nativeCloseFenced = true;
      set((current) => ({
        projectOperationBusy: true,
        transport: current.transport.phase === 'stopped'
          ? current.transport
          : {
              ...current.transport,
              phase: 'stopped',
              isPlaying: false,
              playbackRequestId: current.transport.playbackRequestId + 1,
            },
      }));
      return true;
    },
    cancelNativeClose: () => {
      if (!nativeCloseFenced) return;
      nativeCloseFenced = false;
      if (get().localDataErase.phase === 'idle') {
        set({ projectOperationBusy: false });
      }
    },
    refreshSavedProjects: () => refreshSavedProjectsNow(),
    listSavedProjects: () => get().savedProjects,
    createNewProject: (title) => runProjectOperation(async () => {
      if (!(await prepareProjectSwitch())) return false;
      // A user-requested new project is genuinely blank. The richer
      // createDefaultProject() fixture remains the unsaved first-launch
      // preview, while templates are activated through replaceProject().
      const project = createEmptyProject({ title: title ?? '新しい曲' });
      if (!activateProject(project, null, {})) return false;
      if (!(await persistActivatedProject(project))) return false;
      publishAppEvent({
        type: 'project.created',
        payload: { key: project.key, bpm: project.bpm },
      });
      return true;
    }),
    loadProjectById: (id) => runProjectOperation(async () => {
      if (!(await prepareProjectSwitch())) return false;
      // Flush first, then read. This matters when the active project itself is
      // selected: reading before the flush would reactivate its stale version.
      const loaded = await callRepository('load', () => repository.load(id), id);
      if (!loaded.ok || !loaded.value) {
        if (!loaded.ok) {
          set({
            persistenceNotice: {
              kind: 'warning',
              message:
                loaded.error.code === 'unsupported-version'
                  ? 'このプロジェクトは新しいバージョンで作成されているため開けません。'
                  : 'プロジェクトを安全に読み込めませんでした。元データは変更していません。',
            },
          });
        }
        return false;
      }
      const audioIssues = await inspectAudioAssetIssues(loaded.value.project);
      if (!activateProject(loaded.value.project, loaded.value, audioIssues)) return false;
      if (loaded.value.recovered) {
        const assetNotice = audioAssetIssueNotice(audioIssues);
        set({
          persistenceNotice: assetNotice ?? {
              kind: 'recovered',
              message: `「${loaded.value.project.title || '名称未設定'}」を検証済みの保存世代から復元しました。`,
            },
        });
        if (!(await persistActivatedProject(loaded.value.project))) return false;
      } else {
        const assetNotice = audioAssetIssueNotice(audioIssues);
        if (assetNotice) set({ persistenceNotice: assetNotice });
      }
      return true;
    }, id),
    recoverProjectBranch: (projectId, branchId) => runProjectOperation(async () => {
      if (!(await prepareProjectSwitch())) return false;
      if (!repository.loadProjectBranch) {
        set({
          persistenceNotice: {
            kind: 'warning',
            message: 'この保存方式では未保存分岐を開けません。元データは変更せず保持しています。',
          },
        });
        return false;
      }
      const loaded = await callRepository(
        'load',
        () => repository.loadProjectBranch!(projectId, branchId),
        projectId,
      );
      if (!loaded.ok || !loaded.value) {
        set({
          persistenceNotice: {
            kind: 'warning',
            message: '未保存分岐を安全に読み込めませんでした。元データは変更していません。',
          },
        });
        return false;
      }
      const timestamp = nowIso();
      const baseTitle = loaded.value.project.title || '復元プロジェクト';
      const copy: Project = {
        ...loaded.value.project,
        id: uid('project'),
        title: `${baseTitle}（復元コピー）`.slice(0, 4_096),
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      const audioIssues = await inspectAudioAssetIssues(copy);
      if (!activateProject(copy, null, audioIssues)) return false;
      await persistActivatedProject(copy);
      const saveFailed = get().saveState.phase === 'error';
      set({
        persistenceNotice: {
          kind: saveFailed ? 'warning' : 'recovered',
          message: saveFailed
            ? `「${baseTitle}」の未保存分岐を画面上のコピーとして開きましたが、端末にはまだ保存できていません。バックアップを書き出してください。`
            : `「${baseTitle}」の未保存分岐を新しいコピーとして開きました。元データも保持しています。`,
        },
      });
      publishAppEvent({
        type: 'project.created',
        payload: { key: copy.key, bpm: copy.bpm },
      });
      return true;
    }),
    replaceProject: (project, options) => runProjectOperation(async () => {
      const decoded = decodeProject(project);
      if (!decoded.ok) return false;
      const audioIssues = await inspectAudioAssetIssues(decoded.project);
      const assetNotice = audioAssetIssueNotice(audioIssues);
      // Saved versions can still be inspected and edited offline. Keep the
      // missing markers visible and never accept corrupt or unverifiable bytes.
      const offlineVersions = !options?.requireAudioAssets && decoded.project.trackVersions.length > 0
        && Object.values(audioIssues).every(issue => issue === 'missing')
        && decoded.project.audioAssets.every(asset => asset.availability === 'ready');
      if (assetNotice && !offlineVersions) {
        set({
          persistenceNotice: {
            kind: 'warning',
            message: 'このプロジェクトファイルには必要な音声本体が含まれていないため、読み込みを中止しました。同じ端末で音声が保管済みの場合のみ読み込めます。',
          },
        });
        return false;
      }
      if (!(await prepareProjectSwitch())) return false;
      const stamped = decoded.project;
      const existing = await callRepository('load', () => repository.load(stamped.id), stamped.id);
      if (!existing.ok) {
        set({
          persistenceNotice: {
            kind: 'warning',
            message: '同じIDの保存データを安全に確認できないため、読み込みを中止しました。',
          },
        });
        return false;
      }
      if (!activateProject(stamped, existing.value, audioIssues)) return false;
      if (!(await persistActivatedProject(stamped))) return false;
      if (assetNotice) set({ persistenceNotice: assetNotice });
      publishAppEvent({
        type: 'project.created',
        payload: { key: stamped.key, bpm: stamped.bpm },
      });
      return true;
    }, project?.id),
    deleteProject: (id) => runProjectOperation(async () => {
      const active = get();
      const deletingActive = active.project.id === id;
      let expectedHeadVersion: string | null | undefined;
      let cancelledSave: Awaited<ReturnType<typeof coordinator.cancelAndWait>> | null = null;
      if (deletingActive) {
        clearSaveTimers();
        cancelledSave = await coordinator.cancelAndWait(id, active.saveState.activationId);
        if (!cancelledSave.ok) {
          exposeSaveFailure(cancelledSave.error);
          return false;
        }
        expectedHeadVersion = cancelledSave.value.headVersion;
      } else {
        const existing = await callRepository('load', () => repository.load(id), id);
        if (existing.ok) {
          expectedHeadVersion = expectedHeadForLoaded(existing.value);
        } else if (existing.error.code === 'read-failed') {
          set({
            persistenceNotice: {
              kind: 'warning',
              message: '削除前に保存データを確認できませんでした。データは変更していません。',
            },
          });
          return false;
        }
      }
      const deleteId = pendingDeleteIds.get(id) ?? uid('delete');
      pendingDeleteIds.set(id, deleteId);
      const removed = await callRepository(
        'remove',
        () => repository.remove({ projectId: id, deleteId, expectedHeadVersion }),
        id,
      );
      const removalMatches =
        removed.ok && removed.value.projectId === id && removed.value.deleteId === deleteId;
      if (!removed.ok || !removalMatches) {
        if (deletingActive) {
          // The deletion did not commit. Reactivate the still-visible project so
          // subsequent edits/saves remain possible.
          const state = get();
          const persistedRevision = cancelledSave?.ok
            ? cancelledSave.value.persistedRevision
            : state.saveState.persistedRevision;
          const reactivated = coordinator.activate({
            projectId: state.project.id,
            activationId: state.saveState.activationId,
            persistedRevision,
            headVersion: expectedHeadVersion,
          });
          if (!reactivated) {
            exposeCoordinatorConflict();
            return false;
          }
          const lastSavedAt = cancelledSave?.ok
            ? (cancelledSave.value.receipt?.savedAt ?? state.saveState.lastSavedAt)
            : state.saveState.lastSavedAt;
          set({
            saveState: {
              ...state.saveState,
              persistedRevision,
              lastSavedAt,
              phase: state.saveState.revision <= persistedRevision ? 'saved' : 'pending',
              failure: null,
              retry: null,
            },
          });
          if (state.saveState.revision > persistedRevision) {
            if (!scheduleSave(state.project, state.saveState.revision)) return false;
          }
        }
        set({
          persistenceNotice: {
            kind: 'warning',
            message: 'プロジェクトを安全に削除できませんでした。データは残しています。',
          },
        });
        return false;
      }
      pendingDeleteIds.delete(id);
      const cleanupIncomplete = removed.ok && !removed.value.cleanupComplete;
      // If the active project was deleted, switch to the most recent saved one
      // or a fresh default so the UI always has a project to render.
      if (deletingActive) {
        const restoredFallback = await callRepository('load', () => repository.loadMostRecent());
        if (restoredFallback.ok && restoredFallback.value) {
          const audioIssues = await inspectAudioAssetIssues(restoredFallback.value.project);
          if (!activateProject(
            restoredFallback.value.project,
            restoredFallback.value,
            audioIssues,
          )) return false;
          if (
            restoredFallback.value.recovered &&
            !(await persistActivatedProject(restoredFallback.value.project))
          ) {
            return false;
          }
        } else {
          if (!activateProject(createDefaultProject(), null, {})) return false;
        }
      }
      await refreshSavedProjectsNow(false);
      if (cleanupIncomplete) {
        set({
          persistenceNotice: {
            kind: 'warning',
            message:
              'プロジェクトは削除しましたが、一部の退避データを消去できませんでした。保存一覧を再確認してください。',
          },
        });
      }
      return true;
    }, null),
    clearPersistenceNotice: () => set({ persistenceNotice: null }),
    refreshAudioAssetIssues: () => refreshAudioAssetIssuesNow(),
    eraseAllLocalData: eraseAllLocalDataNow,
    markNativeCloseHandoffUnknown,
  };
  });
  // The one place that keeps runtime playhead / loop / punch locators inside the
  // song: any project change (edit, undo, redo, load, switch, length change) re-checks them.
  store.subscribe((state, previous) => {
    // Replacing a snapshot inside one activation must never reuse a pending revision.
    if (state.saveState.activationId === previous.saveState.activationId
      && state.saveState.revision < previous.saveState.revision) {
      store.setState({ saveState: previous.saveState });
    }
    if (state.project === previous.project) return;
    const next = clampTransportToProjectLength(state.transport, transportProjectLengthBeats(state.project));
    if (next !== state.transport) store.setState({ transport: next });
  });
  return store;
}

export type StudioStore = ReturnType<typeof createStudioStore>;
export const useStore = createStudioStore();

/** Async composition-root bootstrap. React mounts only after this resolves. */
export function initializeStudioStore(): Promise<void> {
  return useStore.getState().initializePersistence();
}
