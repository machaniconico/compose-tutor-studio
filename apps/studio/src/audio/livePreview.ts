// Audition (preview) of notes, chords, and drum hits: ephemeral audio only.
//
// Preview never touches the project, undo history, or the playback schedule.
// Voices go through their own bus into the engine's master input, so they work
// while the transport plays. Every voice is scheduled with a bounded duration
// (the synth then guarantees its note-off), the number of concurrent voices is
// capped, and a new chord preview cancels the previous one.

import { pressureGain, voiceCutoff } from './notePerformance';
import type { SynthNoteOptions } from './synth';
import type { NoteExpression, ChordEvent, DrumLane, InstrumentConfig, Project, Track, TrackSampler } from '@cts/project-model';
import { equalTrackSamplers, findChordTrack, realizeChordPitches } from '@cts/project-model';
import { useStore } from '../state/store';
import { AudioAssetPlaybackError } from './audioAssetResolver';
import { prepareSamplerPreview } from './samplerPreview';
import { samplerPatch, type ActiveSamplerVoice } from './sampler';
import { DrumVoiceManager } from './drums';
import { getAudioEngine } from './engine';
import { SynthVoiceManager, resolveSynthPatch, type SynthVoiceHandle } from './synth';
import { SYNTH_OSCILLATOR_STOP_PAD_SECONDS } from './voiceTiming';

/** Maximum simultaneous preview voices (the synth steals the oldest beyond it). */
export const MAX_PREVIEW_VOICES = 16;
/** Hard upper bound of one preview voice, seconds. */
export const MAX_PREVIEW_SECONDS = 2;
/**
 * Hard upper bound of one key-held (PC keyboard) note, seconds. The voice is
 * scheduled for exactly this long, so it ends by itself if key-up never comes.
 */
export const MAX_HELD_SECONDS = 8;
/** Longest release tail of a held note, seconds. */
const MAX_HELD_RELEASE_SECONDS = 1;
export const NOTE_PREVIEW_SECONDS = 0.35;
export const CHORD_PREVIEW_SECONDS = 1.2;
const PREVIEW_VELOCITY = 90;
/** Shortest held note, seconds. */
const MIN_HOLD_SECONDS = 0.05;

/**
 * Fit the patch envelope so note-on through silence and oscillator stop is
 * within MAX_PREVIEW_SECONDS: noteOff = min(requested, max - release), floor
 * 50 ms, with release, attack and decay squeezed to fit.
 */
function fitEnvelope(instrument: InstrumentConfig | undefined, requested: number) {
  const env = resolveSynthPatch(instrument).env;
  const avail = MAX_PREVIEW_SECONDS - SYNTH_OSCILLATOR_STOP_PAD_SECONDS;
  const release = Math.min(env.release, avail - MIN_HOLD_SECONDS);
  const hold = Math.max(MIN_HOLD_SECONDS, Math.min(requested, avail - release));
  const attack = Math.min(env.attack, hold * 0.5);
  const decay = Math.min(env.decay, hold - attack);
  return { hold, envelope: { attack, decay, sustain: env.sustain, release } };
}

/**
 * Envelope and hold of a held note so that note-on through release and the
 * oscillator stop pad end by MAX_HELD_SECONDS: hold = max - pad - release.
 */
function heldEnvelope(instrument: InstrumentConfig | undefined) {
  const env = resolveSynthPatch(instrument).env;
  const release = Math.min(env.release, MAX_HELD_RELEASE_SECONDS);
  const hold = Math.max(MIN_HOLD_SECONDS, MAX_HELD_SECONDS - SYNTH_OSCILLATOR_STOP_PAD_SECONDS - release);
  const attack = Math.min(env.attack, 0.5);
  const decay = Math.min(env.decay, 1);
  return { hold, envelope: { attack, decay, sustain: env.sustain, release } };
}

export type PreviewTarget = { context: BaseAudioContext; master: AudioNode };

type Monitor = { initial: NoteExpression; ended: () => void };
type Held = { voice: SynthVoiceHandle | null; end: () => void; update?: (patch: NoteExpression) => void };

function liveOptions(context: BaseAudioContext, entry: Held, initial?: NoteExpression): SynthNoteOptions {
  if (!initial) return {};
  const { pressure, ...midiExpression } = initial;
  return {
    midiExpression,
    live(gain, output, bends, filter, cutoff, max) {
      const node = context.createGain();
      node.gain.setValueAtTime(pressureGain(pressure), context.currentTime);
      gain.connect(node);
      node.connect(output);
      entry.update = patch => {
        const smooth = (param: AudioParam, value: number) => param.setTargetAtTime(value, context.currentTime, 0.005);
        if (patch.pressure !== undefined) smooth(node.gain, pressureGain(patch.pressure));
        if (patch.timbre !== undefined) smooth(filter.frequency, voiceCutoff(cutoff, patch.timbre, context.sampleRate, max));
        if (patch.pitchBendCents !== undefined) {
          for (const [param, offset] of bends) smooth(param, offset + patch.pitchBendCents);
        }
      };
      return { node, end: entry.end };
    },
  };
}

/** Owns the preview bus and its synth and drum voices. */
export class LivePreview {
  private bus: GainNode | null = null;
  private busContext: BaseAudioContext | null = null;
  private synth: SynthVoiceManager | null = null;
  private synthInstrument: InstrumentConfig | undefined;
  private drums: DrumVoiceManager | null = null;
  /** Bumped by every cancel/start so a start that awaited audio init can detect it is stale. */
  private epoch = 0;
  /** Held live notes by key id, and ids still waiting for audio init. */
  private readonly held = new Map<string, Held>();

  private begin(id: string, monitor?: Monitor): Held {
    const entry: Held = {
      voice: null,
      end: () => {
        if (this.held.get(id) !== entry) return;
        this.held.delete(id);
        monitor?.ended();
      },
    };
    if (monitor) entry.update = patch => Object.assign(monitor.initial, patch);
    this.held.set(id, entry);
    return entry;
  }

  update(id: string, patch: NoteExpression) {
    this.held.get(id)?.update?.(patch);
  }

  private readonly samples = new Map<AbortController, {
    id?: string; count: number; release: () => void;
  }>();

  async sample(project: Project, sampler: TrackSampler, pitches: readonly number[],
    seconds: number, id?: string, velocity = PREVIEW_VELOCITY, monitor?: Monitor) {
    if (!this.isAllowed() || (id && [...this.samples.values()].some(v => v.id === id))) return;
    const asset = project.audioAssets.find(a => a.id === sampler.audioAssetId);
    if (!asset) throw new AudioAssetPlaybackError('asset-missing', sampler.audioAssetId);
    if (asset.availability !== 'ready') throw new AudioAssetPlaybackError('asset-unavailable', asset.id);
    const notes = [...new Set(pitches)].filter(p => Number.isInteger(p) && p >= 0 && p <= 127)
      .slice(-MAX_PREVIEW_VOICES);
    if (!notes.length || !Number.isFinite(seconds) || seconds <= 0) return;
    const controller = new AbortController();
    // A short sample can end before the cleanup timer releases its PCM lease.
    // Free its key immediately, even if the same pitch is pressed again.
    const entry = id && monitor ? this.begin(id, {
      initial: monitor.initial,
      ended: () => {
        const group = this.samples.get(controller);
        if (group) { group.id = undefined; group.count = 0; }
        monitor.ended();
      },
    }) : undefined;
    const { signal } = controller;
    const voices: ActiveSamplerVoice[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      entry?.end();
      this.samples.delete(controller);
    }, { once: true });
    const scheduleCleanup = (now: number, graceMs: number) => {
      clearTimeout(timer);
      const end = Math.max(...voices.map(voice => voice.stopAt));
      timer = setTimeout(() => controller.abort(), Math.max(0, end - now) * 1000 + graceMs);
    };
    this.samples.set(controller, {
      id, count: notes.length,
      release: () => {
        if (!voices.length) return controller.abort();
        const now = this.busContext!.currentTime;
        for (const voice of voices) voice.release(now);
        scheduleCleanup(now, 0);
      },
    });
    let count = [...this.samples.values()].reduce((n, group) => n + group.count, 0);
    for (const [old, group] of this.samples) {
      if (count <= MAX_PREVIEW_VOICES) break;
      count -= group.count;
      old.abort();
    }
    try {
      const { context, master } = await this.getTarget();
      if (signal.aborted || !this.isAllowed()) return controller.abort();
      const bus = this.ensureBus(context, master);
      const manager = await prepareSamplerPreview(project, asset, context, bus,
        samplerPatch(sampler, asset.sampleRate), signal);
      if (signal.aborted || !this.isAllowed()) return controller.abort();
      const max = id ? MAX_HELD_SECONDS : MAX_PREVIEW_SECONDS;
      const env = sampler.envelope;
      const release = Math.min(env.release, id ? MAX_HELD_RELEASE_SECONDS : max - 0.07);
      const hold = Math.min(seconds, max - release - SYNTH_OSCILLATOR_STOP_PAD_SECONDS);
      const attack = Math.min(env.attack, hold);
      const envelope = { ...env, attack, decay: Math.min(env.decay, hold - attack), release };
      const now = context.currentTime;
      for (const pitch of notes) {
        const voice = manager.noteOn(pitch, now, hold, velocity, { envelope, ...(entry && liveOptions(context, entry, monitor?.initial)) });
        if (voice) voices.push(voice);
      }
      if (!voices.length) throw new AudioAssetPlaybackError('decode-failed', asset.id);
      scheduleCleanup(now, 50);
    } catch (error) {
      if (signal.aborted) return;
      controller.abort();
      throw error;
    }
  }

  constructor(
    private readonly getTarget: () => Promise<PreviewTarget>,
    /** Full guard re-run after every await (recording, automation pass, busy project). */
    private readonly isAllowed: () => boolean = () => true,
  ) {}

  /** Play `pitches` together. `replace` cancels voices still sounding (chord previews). */
  async play(
    instrument: InstrumentConfig | undefined,
    pitches: readonly number[],
    seconds: number,
    replace: boolean,
  ): Promise<void> {
    const valid = [...new Set(pitches)].filter(
      (p) => Number.isInteger(p) && p >= 0 && p <= 127,
    );
    if (valid.length === 0 || !Number.isFinite(seconds)) return;
    const duration = Math.min(MAX_PREVIEW_SECONDS, Math.max(0.05, seconds));
    if (replace) this.cancel();
    const epoch = this.epoch;
    const { context, master } = await this.getTarget();
    if (epoch !== this.epoch || !this.isAllowed()) return;
    const bus = this.ensureBus(context, master);
    if (!this.synth || this.synthInstrument !== instrument) {
      this.disposeSynth();
      this.synth = new SynthVoiceManager(context, bus, instrument, MAX_PREVIEW_VOICES);
      this.synthInstrument = instrument;
    }
    const now = context.currentTime;
    const fitted = fitEnvelope(instrument, duration);
    for (const pitch of valid) {
      this.synth.noteOn(pitch, now, fitted.hold, PREVIEW_VELOCITY, { envelope: fitted.envelope });
    }
  }

  async playDrum(lane: DrumLane): Promise<void> {
    const epoch = this.epoch;
    const { context, master } = await this.getTarget();
    if (epoch !== this.epoch || !this.isAllowed()) return;
    const bus = this.ensureBus(context, master);
    this.drums ??= new DrumVoiceManager(context, bus);
    this.drums.trigger(lane, context.currentTime, PREVIEW_VELOCITY);
  }

  /**
   * Start a note that sounds until `release(id)` (or MAX_HELD_SECONDS). A
   * second `hold` of the same id is ignored (key repeat); distinct ids on one
   * pitch are independent voices. Shares the synth, so the voice cap holds.
   */
  async hold(
    id: string,
    instrument: InstrumentConfig | undefined,
    pitch: number,
    velocity: number = PREVIEW_VELOCITY,
    monitor?: Monitor,
  ): Promise<void> {
    if (this.held.has(id) || !Number.isInteger(pitch) || pitch < 0 || pitch > 127) return;
    if (this.held.size >= MAX_PREVIEW_VOICES) return monitor?.ended();
    const entry = this.begin(id, monitor);
    const epoch = this.epoch;
    let target: PreviewTarget;
    try {
      target = await this.getTarget();
    } catch (error) {
      entry.end();
      throw error;
    }
    // Released, cancelled or refused while audio was starting: never sound.
    if (epoch !== this.epoch || this.held.get(id) !== entry || !this.isAllowed()) {
      entry.end();
      return;
    }
    const { context, master } = target;
    const bus = this.ensureBus(context, master);
    if (!this.synth || this.synthInstrument !== instrument) {
      this.disposeSynth();
      this.synth = new SynthVoiceManager(context, bus, instrument, MAX_PREVIEW_VOICES);
      this.synthInstrument = instrument;
    }
    const held = heldEnvelope(instrument);
    try {
      entry.voice = this.synth.noteOn(pitch, context.currentTime, held.hold, velocity, {
        envelope: held.envelope,
        ...liveOptions(context, entry, monitor?.initial),
      });
    } finally {
      if (!entry.voice) entry.end();
    }
  }

  /** Key-up: release that one note (or drop a start still waiting for audio). */
  release(id: string): void {
    for (const group of this.samples.values()) {
      if (group.id !== id) continue;
      group.id = undefined;
      group.count = 0;
      group.release();
    }
    if (!this.held.has(id)) return;
    const voice = this.held.get(id)?.voice;
    this.held.get(id)?.end();
    if (voice && this.synth && this.busContext) this.synth.releaseVoice(voice, this.busContext.currentTime);
  }

  /** Release only held notes whose id starts with `prefix` (e.g. the MIDI keyboard's). */
  releaseMatching(prefix: string): void {
    for (const { id } of this.samples.values()) if (id?.startsWith(prefix)) this.release(id);
    for (const id of [...this.held.keys()]) {
      if (id.startsWith(prefix)) this.release(id);
    }
  }

  /** Release everything now and invalidate starts still waiting for audio. */
  cancel(): void {
    this.epoch += 1;
    for (const controller of this.samples.keys()) controller.abort();
    for (const entry of this.held.values()) entry.end();
    const ctx = this.busContext;
    if (this.synth && ctx) this.synth.releaseAll(ctx.currentTime);
    this.disposeDrums();
  }

  /** Cancel and tear the graph down (unmount). */
  dispose(): void {
    this.cancel();
    this.disposeSynth();
    this.disconnectBus();
  }

  private ensureBus(context: BaseAudioContext, master: AudioNode): GainNode {
    if (this.bus && this.busContext === context) return this.bus;
    this.disposeSynth();
    this.disposeDrums();
    this.disconnectBus();
    const bus = context.createGain();
    bus.connect(master);
    this.bus = bus;
    this.busContext = context;
    return bus;
  }

  private disconnectBus(): void {
    try {
      this.bus?.disconnect();
    } catch {
      // Already disconnected.
    }
    this.bus = null;
    this.busContext = null;
  }

  private disposeDrums(): void {
    this.drums?.dispose();
    this.drums = null;
  }

  private disposeSynth(): void {
    // Held voices die with their synth; pending starts (voice null) stay valid.
    for (const entry of this.held.values()) if (entry.voice) entry.end();
    this.synth?.dispose();
    this.synth = null;
    this.synthInstrument = undefined;
  }
}

let singleton: LivePreview | null = null;

function shared(): LivePreview {
  singleton ??= new LivePreview(async () => {
    const { context, master } = await getAudioEngine().ensureContext();
    return { context, master };
  }, canPreview);
  return singleton;
}

/**
 * Preview is refused while a recording owns the audio path (main has no input
 * monitoring). Playback is fine: preview uses its own bus and never touches
 * the scheduled events.
 */
export function canPreview(): boolean {
  const s = useStore.getState();
  return (
    !s.projectOperationBusy &&
    s.audioRecordingOperationId === null &&
    s.automationRecording.ownership === null
  );
}

/** The instrument that plays the track owning `clipId`, if any. */
export function instrumentForClip(project: Project, clipId: string | null): InstrumentConfig | undefined {
  if (!clipId) return undefined;
  return project.tracks.find((t) => t.clips.some((c) => c.id === clipId))?.instrument;
}

/** The chord-backing track's instrument (what playback uses for the chord track). */
export function instrumentForChords(project: Project): InstrumentConfig | undefined {
  return findChordTrack(project)?.instrument;
}

function run(promise: Promise<unknown>): void {
  promise.catch(() => {
    // Audio may be unavailable or blocked; preview is best effort.
  });
}

/** Start the audio context from the gesture that queues a timed preview. */
export function preparePreview(): boolean {
  if (typeof AudioContext !== 'function') return false;
  run(getAudioEngine().ensureContext());
  return true;
}

export function previewDrum(lane: DrumLane): void {
  if (!canPreview()) return;
  run(shared().playDrum(lane));
}

export function previewSampler(project: Project, sampler: TrackSampler, pitches: readonly number[],
  seconds = NOTE_PREVIEW_SECONDS, replace = false) {
  if (replace) stopPreview();
  return shared().sample(project, sampler, pitches, seconds);
}

/** Start a note preview and let callers observe failures if they need to report them. */
export function previewNote(instrument: InstrumentConfig | undefined, pitch: number, track?: Track): Promise<void> | void {
  if (!canPreview()) return;
  const playback = track?.sampler
    ? previewSampler(useStore.getState().project, track.sampler, [pitch])
    : shared().play(instrument, [pitch], NOTE_PREVIEW_SECONDS, false);
  run(playback);
  return playback;
}

/** Play one chord exactly as playback realizes it. Returns false when refused or silent. */
export function previewChord(project: Project, chord: ChordEvent): boolean {
  if (!canPreview()) return false;
  const pitches = realizeChordPitches(chord);
  if (pitches.length === 0) return false;
  const sampler = findChordTrack(project)?.sampler;
  if (sampler) run(previewSampler(project, sampler, pitches, CHORD_PREVIEW_SECONDS, true));
  else run(shared().play(instrumentForChords(project), pitches, CHORD_PREVIEW_SECONDS, true));
  return true;
}

/** Start a key-held note on the shared preview. Refused while recording. */
export function holdNote(
  id: string,
  instrument: InstrumentConfig | undefined,
  pitch: number,
  velocity: number = PREVIEW_VELOCITY,
  track?: Track,
  monitor?: Monitor,
): void {
  if (!canPreview()) return monitor?.ended();
  const v = Number.isFinite(velocity) ? Math.min(127, Math.max(1, Math.round(velocity))) : PREVIEW_VELOCITY;
  const start = track?.sampler
    ? shared().sample(useStore.getState().project, track.sampler, [pitch], MAX_HELD_SECONDS, id, v, monitor)
    : shared().hold(id, instrument, pitch, v, monitor);
  start.catch(() => monitor?.ended());
}

export function updateHeldNoteExpression(id: string, patch: NoteExpression) {
  singleton?.update(id, patch);
}

export function releaseHeldNote(id: string): void {
  singleton?.release(id);
}

export function releaseHeldNotesMatching(prefix: string): void {
  singleton?.releaseMatching(prefix);
}

export function stopPreview(): void {
  singleton?.cancel();
}

/**
 * Release preview on transport start, project switch, window blur/hide and
 * unmount. Returns the cleanup function.
 */
export function installPreviewLifecycle(): () => void {
  const initial = useStore.getState();
  let phase = initial.transport.phase;
  let activation = initial.saveState.activationId;
  let recording = false;
  const unsubscribe = useStore.subscribe((state, previous) => {
    if (state.editor.selectedTrackId !== previous.editor.selectedTrackId ||
        state.project.id !== previous.project.id ||
        (state.midiRecordingActive && !previous.midiRecordingActive) ||
        (state.project.tracks !== previous.project.tracks && previous.project.tracks.some(t =>
          !equalTrackSamplers(t.sampler, state.project.tracks.find(next => next.id === t.id)?.sampler)))) stopPreview();
    const nextRecording =
      state.audioRecordingOperationId !== null || state.automationRecording.ownership !== null;
    if (nextRecording && !recording) stopPreview();
    recording = nextRecording;
    const nextPhase = state.transport.phase;
    const nextActivation = state.saveState.activationId;
    if (nextPhase !== phase || nextActivation !== activation) stopPreview();
    phase = nextPhase;
    activation = nextActivation;
  });
  const onHide = () => stopPreview();
  window.addEventListener('blur', onHide);
  document.addEventListener('visibilitychange', onHide);
  return () => {
    unsubscribe();
    window.removeEventListener('blur', onHide);
    document.removeEventListener('visibilitychange', onHide);
    singleton?.dispose();
    singleton = null;
  };
}
