import type { Project } from '@cts/project-model';
import { computeTrackFreezeKey, TrackFreezeManager } from '../../audio/trackFreeze';
import { useStore } from '../../state/store';

const listeners = new Set<() => void>();
// Each render owns a manager so a cancelled render can never overwrite a retry.
const slots = new Map<string, { manager: TrackFreezeManager; key: string; pending: boolean }>();
let revision = 0;
let watching = false;

function notify() {
  revision++;
  listeners.forEach(listener => listener());
}

function watchProject() {
  if (watching) return;
  watching = true;
  useStore.subscribe((next, prev) => {
    const size = slots.size;
    if (next.project.id !== prev.project.id ||
        next.saveState.activationId !== prev.saveState.activationId) {
      slots.clear();
    } else if (next.project !== prev.project) {
      for (const [id, slot] of slots) {
        if (computeTrackFreezeKey(next.project, id) !== slot.key) slots.delete(id);
      }
    }
    if (slots.size !== size) notify();
  });
}

export function freezeBlocked(state: ReturnType<typeof useStore.getState>) {
  return state.projectOperationBusy || state.audioRecordingOperationId !== null ||
    state.midiRecordingActive || state.automationRecording.passActive;
}

export function getFrozenEntry(project: Project, id: string) {
  const slot = slots.get(id);
  if (!slot || slot.pending || project.id !== useStore.getState().project.id ||
      computeTrackFreezeKey(project, id) !== slot.key) return null;
  return slot.manager.getFrozenEntry(project, id);
}

export const isFrozen = (project: Project, id: string) => !!getFrozenEntry(project, id);
export const isFreezing = (id: string) => slots.get(id)?.pending === true;

export async function freezeTrack(project: Project, id: string) {
  const state = useStore.getState();
  if (freezeBlocked(state) || state.isProjectTransactionOpen() || project.id !== state.project.id || isFreezing(id)) return false;
  const key = computeTrackFreezeKey(project, id);
  if (!key || key !== computeTrackFreezeKey(state.project, id)) return false;
  if (isFrozen(project, id)) return true;
  watchProject();
  const slot = { manager: new TrackFreezeManager(), key, pending: true };
  slots.set(id, slot);
  notify();
  try {
    const entry = await slot.manager.freezeTrack(project, id, async (p, trackId) =>
      (await import('../../audio/wav')).renderFrozenTrackPcm(p, trackId));
    const current = useStore.getState();
    if (!entry || slots.get(id) !== slot || current.project.id !== project.id ||
        current.saveState.activationId !== state.saveState.activationId ||
        computeTrackFreezeKey(current.project, id) !== key) return false;
    slot.pending = false;
    return true;
  } finally {
    if (slots.get(id) === slot) {
      if (slot.pending) slots.delete(id);
      notify();
    }
  }
}

export function unfreezeTrack(id: string) {
  if (!slots.delete(id)) return false;
  notify();
  return true;
}

export const trackFreezeStore = {
  freezeTrack, unfreezeTrack, isFrozen, getFrozenEntry, isFreezing,
  getSnapshot: () => revision,
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
};
