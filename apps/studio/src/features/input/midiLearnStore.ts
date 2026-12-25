import { useStore } from '../../state/store';
import { MidiLearnRegistry, type MidiLearnTarget } from './midiLearn';

const registry = new MidiLearnRegistry();
const listeners = new Set<() => void>();
const midiCcTxToken = {};
const midiCcDebounceMs = 400;
let midiCcTimer: ReturnType<typeof setTimeout> | undefined;
let midiCcTarget: MidiLearnTarget | undefined;

export function flushMidiCcTransaction() {
  clearTimeout(midiCcTimer);
  midiCcTimer = undefined;
  midiCcTarget = undefined;
  useStore.getState().commitProjectTransaction(midiCcTxToken);
}

function readSnapshot() {
  return { armedTarget: registry.getArmedTarget(), bindings: registry.listBindings() };
}
let snapshot = readSnapshot();

function publish() {
  snapshot = readSnapshot();
  listeners.forEach(listener => listener());
}

export function subscribeMidiLearn(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export const getMidiLearnSnapshot = () => snapshot;

export function armMidiLearn(target: MidiLearnTarget) {
  flushMidiCcTransaction();
  registry.arm(target);
  publish();
}

export function cancelMidiLearnArm() {
  flushMidiCcTransaction();
  if (!registry.getArmedTarget()) return;
  registry.cancelArm();
  publish();
}

export function unbindMidiLearnTarget(target: MidiLearnTarget) {
  flushMidiCcTransaction();
  const removed = registry.unbindTarget(target);
  if (removed) publish();
  return removed;
}

export function clearMidiLearnBindings() {
  flushMidiCcTransaction();
  registry.clear();
  publish();
}

export function processIncomingMidiCc(channel: number, ccNumber: number, value7Bit: number) {
  const state = useStore.getState();
  if (state.midiRecordingActive || state.audioRecordingOperationId !== null
    || state.automationRecording.ownership !== null || state.projectOperationBusy) {
    flushMidiCcTransaction();
    return;
  }
  if (state.isProjectTransactionOpen() && !state.ownsProjectTransaction(midiCcTxToken)) return;

  const { learned, dispatch } = registry.handleIncomingCc(channel, ccNumber, value7Bit);
  if (learned) publish();
  if (!dispatch) return;
  const { target, normalizedValue } = dispatch;
  if (midiCcTarget && midiCcTarget !== target) flushMidiCcTransaction();
  const current = useStore.getState();
  const track = current.project.tracks.find(t => t.id === target.trackId);
  if (!track || (target.kind === 'master-volume' && track.type !== 'master')) return;
  if (current.transport.phase === 'playing'
    && (current.automationRecording.trackModes[track.id] ?? 'read') !== 'read') {
    flushMidiCcTransaction();
    return;
  }

  if (target.kind === 'macro-brightness') return;
  const isPan = target.kind === 'track-pan';
  const value = isPan
    ? Math.max(-1, Math.min(1, (value7Bit - 64) / (value7Bit < 64 ? 64 : 63)))
    : normalizedValue;
  if (!current.ownsProjectTransaction(midiCcTxToken)) {
    if (value === (isPan ? track.pan : track.volume)) return;
    if (!current.beginProjectTransaction(midiCcTxToken, undefined, 'interruptible')) return;
  }
  midiCcTarget = target;
  clearTimeout(midiCcTimer);
  midiCcTimer = setTimeout(flushMidiCcTransaction, midiCcDebounceMs);
  if (isPan) current.setTrackPan(track.id, value, midiCcTxToken);
  else current.setTrackVolume(track.id, value, midiCcTxToken);
}
