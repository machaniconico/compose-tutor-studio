// Canonical project data model. See docs/06_data_model.md.

export type PitchClassName =
  | 'C' | 'C#' | 'Db' | 'D' | 'D#' | 'Eb' | 'E' | 'F' | 'F#' | 'Gb'
  | 'G' | 'G#' | 'Ab' | 'A' | 'A#' | 'Bb' | 'B';

export type MusicalKey = PitchClassName;

export type ScaleName =
  | 'major'
  | 'naturalMinor'
  | 'harmonicMinor'
  | 'melodicMinor'
  | 'majorPentatonic'
  | 'minorPentatonic'
  | 'blues';

export type SectionType = 'intro' | 'verse' | 'preChorus' | 'chorus' | 'bridge' | 'outro';

export type Section = {
  id: string;
  name: string;
  type: SectionType;
  startBar: number;
  lengthBars: number;
};

export type InstrumentConfig = {
  type: 'synth' | 'drumkit';
  preset: string;
  params?: Record<string, number>;
};

export type EffectType = 'filter' | 'delay' | 'reverb' | 'compressor' | 'eq';

export type EffectConfig = {
  id: string;
  type: EffectType;
  enabled: boolean;
  params: Record<string, number>;
};

export type NoteEvent = {
  id: string;
  pitch: number;
  startBeat: number;
  durationBeats: number;
  velocity: number;
  expression?: NoteExpression;
  articulationId?: string;
};

export type MidiControlType = 'sustain' | 'modulation' | 'expression' | 'pitchBend';

export type MidiControlPoint = Readonly<{
  id: string;
  control: MidiControlType;
  /** Clip-local quarter-note beat position (0..clip.lengthBeats). */
  beat: number;
  /** Normalized control value (sustain/modulation/expression: 0..1, pitchBend: -1..1). */
  value: number;
}>;

export type DrumLane = 'kick' | 'snare' | 'closedHat' | 'openHat' | 'clap' | 'perc';

export type DrumEvent = {
  id: string;
  lane: DrumLane;
  stepIndex: number;
  velocity: number;
  /** Per-hit playback chance, from 0 (never) to 1 (always). */
  probability?: number;
};

export type DrumGrooveSettings = {
  swing: number;
  probability: number;
  humanizeVelocity: number;
  seed: number;
};

export type ChordFunction = 'T' | 'SD' | 'D' | 'Other';

export type ChordEvent = {
  id: string;
  startBeat: number;
  durationBeats: number;
  symbol: string;
  root: string;
  quality: string;
  notes: number[];
  degree?: string;
  function?: ChordFunction;
  tags?: string[];
};

export type ClipType = 'midi' | 'drum' | 'audio' | 'automation';

export type Clip = {
  id: string;
  trackId: string;
  type: ClipType;
  startBeat: number;
  lengthBeats: number;
  loop: boolean;
  aliasOf?: string;
  notes?: NoteEvent[];
  /** Optional clip-local MIDI CC (sustain/modulation/expression) and pitch bend points (schema v13+). */
  controlPoints?: MidiControlPoint[];
  automationLanes?: RegionAutomationLane[];
  drumEvents?: DrumEvent[];
  /** steps per bar for drum clips (default 16) */
  stepsPerBar?: number;
  drumGroove?: DrumGrooveSettings;
  audioAssetId?: string;
  sourceStartFrame?: number;
  sourceFrameCount?: number;
  fadeInFrames?: number;
  fadeOutFrames?: number;
  gainDb?: number;
  /** Optional non-destructive timing and monophonic pitch edit metadata. */
  audioWarp?: AudioWarp;
};

export type AudioWarpAlgorithm = 'wsola-v1';
export type AudioWarpFormantMode = 'off' | 'preserve';

export type AudioWarpMarker = Readonly<{
  /** Absolute frame in the immutable ready AudioAsset. */
  sourceFrame: number;
  /** Quarter-note beats from the Audio Clip's startBeat. */
  targetBeatOffset: number;
}>;

export type AudioPitchRegion = Readonly<{
  sourceStartFrame: number;
  sourceFrameCount: number;
  /** MIDI cents; A4 is 6900. */
  sourcePitchCents: number;
  targetPitchCents: number;
  correctionAmount: number;
  transitionFrames: number;
}>;

export type AudioWarp = Readonly<{
  algorithm: AudioWarpAlgorithm;
  /** Clip-wide vocal resonance handling for pitch correction. */
  formantMode: AudioWarpFormantMode;
  timingEnabled: boolean;
  pitchEnabled: boolean;
  markers: readonly AudioWarpMarker[];
  pitchRegions: readonly AudioPitchRegion[];
}>;

/** Schema-v3's required payload for an audio clip. */
export type AudioClip = Clip & {
  type: 'audio';
  audioAssetId: string;
  sourceStartFrame: number;
  sourceFrameCount: number;
  fadeInFrames: number;
  fadeOutFrames: number;
  gainDb: number;
  audioWarp?: AudioWarp;
};

export type TrackType = 'instrument' | 'drum' | 'audio' | 'bus' | 'master';

export type TrackRole =
  | 'general'
  | 'learning.chords'
  | 'learning.bass'
  | 'learning.melody';

export type Track = {
  id: string;
  name: string;
  type: TrackType;
  role: TrackRole;
  color?: string;
  clips: Clip[];
  volume: number;
  pan: number;
  mute: boolean;
  solo: boolean;
  instrument?: InstrumentConfig;
  sampler?: TrackSampler;
  effects: EffectConfig[];
};

export type TempoCurve = 'step' | 'linear';

export type TempoMapEvent = {
  id: string;
  beat: number;
  bpm: number;
  /** Optional tempo transition curve to the next event (default 'step', schema v13+). */
  curve?: TempoCurve;
};

export type TimeSignatureMapEvent = {
  id: string;
  beat: number;
  numerator: number;
  denominator: number;
};

export type ReadyAudioAsset = {
  id: string;
  availability: 'ready';
  checksumSha256: string;
  originalName: string;
  mediaType: 'audio/wav' | 'audio/mpeg' | 'audio/mp4' | 'audio/aac';
  byteLength: number;
  sampleRate: number;
  channelCount: number;
  frameCount: number;
};

export type UnresolvedAudioAsset = {
  id: string;
  availability: 'unresolved';
  legacyAssetId?: string;
  reason: 'legacy-reference' | 'missing-reference';
};

export type AudioAsset = ReadyAudioAsset | UnresolvedAudioAsset;

/** One immutable source window available to an Audio take folder. */
export type AudioTake = {
  id: string;
  audioAssetId: string;
  /** Folder-local position of this take's source window. */
  offsetBeats: number;
  lengthBeats: number;
  sourceStartFrame: number;
  sourceFrameCount: number;
  fadeInFrames: number;
  fadeOutFrames: number;
  gainDb: number;
};

/** One folder-local half-open range selected for the audible comp. */
export type AudioCompSegment = {
  id: string;
  takeId: string;
  offsetBeats: number;
  lengthBeats: number;
};

/**
 * Non-destructive alternatives for one Audio Track timeline window.
 * compSegments are canonical, ordered, gapless, and cover the whole folder.
 */
export type AudioTakeFolder = {
  id: string;
  trackId: string;
  startBeat: number;
  lengthBeats: number;
  crossfadeMs: number;
  takes: AudioTake[];
  compSegments: AudioCompSegment[];
};

export type AutomationInterpolation = 'hold' | 'linear';

export type AutomationPoint = {
  id: string;
  beat: number;
  value: number;
  interpolation: AutomationInterpolation;
  /** Optional segment curve tension in -1..1 (0 = linear, >0 = convex/log, <0 = concave/exp, schema v13+). */
  curve?: number;
};

export type VcaGroup = {
  id: string; name: string; gain: number; mute: boolean; memberTrackIds: string[];
};
export type SidechainRoute = {
  id: string; targetTrackId: string; sourceTrackId: string; enabled: boolean;
  amount: number; attackSeconds: number; releaseSeconds: number;
};
export type TrackFreezeRecord = { trackId: string; contentKeySha256: string };

export type SamplerLoop = { enabled: boolean; startFrame: number; endFrame: number };
export type SamplerEnvelope = { attack: number; decay: number; sustain: number; release: number };
export type TrackSampler = {
  audioAssetId: string; rootNote: number; gain: number;
  trimStartFrame: number; trimEndFrame: number;
  loop: SamplerLoop; envelope: SamplerEnvelope;
};

export type TrackAutomationTarget = {
  type: 'track-volume' | 'track-pan' | 'track-filter-cutoff'; trackId: string };   // v13 と同一形
export type SendLevelAutomationTarget = { type: 'track-send-level'; trackId: string; sendId: string };
export type InsertParamAutomationTarget = {
  type: 'track-insert-param'; trackId: string; effectId: string; param: import('./automation-targets').InsertAutomationParam };
export type MasterPanAutomationTarget = { type: 'master-pan'; trackId: string };
export type TempoAutomationTarget = { type: 'tempo'; trackId: string };
export type AutomationTarget =
  | TrackAutomationTarget | SendLevelAutomationTarget | InsertParamAutomationTarget
  | MasterPanAutomationTarget | TempoAutomationTarget;

export type AutomationLane = {
  id: string;
  /** When true, playback and export use the Track's persisted scalar value. */
  bypassed: boolean;
  target: AutomationTarget;
  points: AutomationPoint[];
};

export type TrackVersion = { id: string; name: string; clips: Clip[] };
export type TrackVersionSet = { trackId: string; activeVersionId: string; versions: TrackVersion[] };
export type ModulationTarget = Exclude<AutomationTarget, TempoAutomationTarget>;
export type RegionAutomationPoint = AutomationPoint;
export type RegionAutomationLane = Omit<AutomationLane, 'target'> & { target: ModulationTarget };
export type LfoSource = {
  type: 'lfo';
  waveform: 'sine' | 'triangle' | 'saw' | 'square' | 'randomHold';
  depth: number;
  bipolar: boolean;
  phase: number;
  enabled: boolean;
} & ({ rateHz: number; tempoSyncDivision?: never }
  | { rateHz?: never; tempoSyncDivision: '1/1' | '1/2' | '1/4' | '1/8' | '1/16' | '1/32' | '1/64' });
export type MidiCcSource = {
  type: 'midi-cc';
  ccNumber: number;
  channel: number | 'any';
  min: number;
  max: number;
  depth: number;
  enabled: boolean;
};
export type ModulationSource = LfoSource | MidiCcSource;
export type ModulationRoute = { id: string; source: ModulationSource; target: ModulationTarget };

export type AutomationReadState = {
  /** Global automation Read gate. */
  globalEnabled: boolean;
  /** Canonical project-order list of supported Tracks whose Read gate is off. */
  disabledTrackIds: string[];
};

/** A track's single main-output destination. Master is a logical sink. */
export type AudioRouteDestination =
  | { type: 'master' }
  | { type: 'bus'; trackId: string };

export type TrackOutputRoute = {
  sourceTrackId: string;
  destination: AudioRouteDestination;
};

export type AudioSendPosition = 'pre-fader' | 'post-fader';

export type AudioSend = {
  id: string;
  sourceTrackId: string;
  targetBusId: string;
  position: AudioSendPosition;
  /** Linear gain. Zero is silence; values above one provide makeup gain. */
  gain: number;
  enabled: boolean;
};

/** Normalized stereo audio-routing graph for every non-Master track. */
export type AudioRouting = {
  outputs: TrackOutputRoute[];
  sends: AudioSend[];
};

export type NoteExpression = { pitchBendCents?: number; timbre?: number; pressure?: number };
export type Articulation = {
  id: string; name: string; shortName: string;
  keyswitchPitch?: number; ccNumber?: number; ccValue?: number; velocityOffset?: number;
  gateRatio?: number; attackScale?: number; releaseScale?: number;
};
export type ExpressionMap = { id: string; name: string; trackId: string; articulations: Articulation[] };
export type LocalDrumEvent = Omit<DrumEvent, 'stepIndex'> & { beat: number };
type LocalEvents = { notes: NoteEvent[]; controlEvents?: MidiControlPoint[] } | { drumEvents: LocalDrumEvent[] };
export type MidiTake = { id: string; name: string } & LocalEvents;
export type MidiCompSegment = { id: string; takeId: string; offsetBeats: number; lengthBeats: number };
export type MidiTakeFolder = {
  id: string; trackId: string; startBeat: number; lengthBeats: number;
  takes: MidiTake[]; compSegments: MidiCompSegment[];
};
export type LaunchQuantize = 'none' | 'beat' | 'half-bar' | 'bar' | 'two-bars';
export type LiveLoopScene = { id: string; name: string; launchQuantize: LaunchQuantize; color?: string };
export type LiveLoopCell = {
  id: string; trackId: string; sceneId: string; loop: boolean; lengthBeats: number; launchQuantize?: LaunchQuantize;
} & (LocalEvents | {
  audioAssetId: string; sourceStartFrame: number; sourceFrameCount: number;
  fadeInFrames: number; fadeOutFrames: number; gainDb: number;
});
export type LiveLoopGrid = { scenes: LiveLoopScene[]; cells: LiveLoopCell[]; defaultLaunchQuantize: LaunchQuantize };

export type Project = {
  id: string;
  schemaVersion: number;
  /** Project-wide sixteenth-note swing, in percent (0–60). */
  swing: number;
  /** Let closed hi-hats stop earlier open hi-hats on the same track. */
  hiHatChoke: boolean;
  title: string;
  bpm: number;
  timeSignature: [number, number];
  key: MusicalKey;
  scale: ScaleName;
  lengthBars: number;
  lengthBeats: number;
  tempoMap: TempoMapEvent[];
  timeSignatureMap: TimeSignatureMapEvent[];
  audioAssets: AudioAsset[];
  audioTakeFolders: AudioTakeFolder[];
  automationLanes: AutomationLane[];
  automationReadState: AutomationReadState;
  audioRouting: AudioRouting;
  vcaGroups: VcaGroup[];
  sidechains: SidechainRoute[];
  trackFreezes: TrackFreezeRecord[];
  trackVersions: TrackVersionSet[];
  modulationRoutes: ModulationRoute[];
  midiTakeFolders: MidiTakeFolder[];
  expressionMaps: ExpressionMap[];
  liveLoopGrid: LiveLoopGrid;
  tracks: Track[];
  chordTrack: ChordEvent[];
  sections: Section[];
  createdAt: string;
  updatedAt: string;
};
