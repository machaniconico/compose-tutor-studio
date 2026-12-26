import { MAX_TRACK_FREEZES, type Project } from '@cts/project-model';
import { computeTrackFreezeKey, hashTrackFreezeKey, type FrozenTrackCacheEntry } from '../../audio/trackFreeze';
import { setStudioTrackFreezeRecord } from '../../state/routingActions';
import { useStore } from '../../state/store';
import { pushToast } from '../../state/tutorialBridgeStore';

export type TrackFreezeStatus = 'unfrozen' | 'pending' | 'active' | 'needs-render' | 'stale';

type Slot = {
  key: string;
  record?: string;
  digest?: string;
  pending: boolean;
  entry?: FrozenTrackCacheEntry & { release: () => void };
};

const listeners = new Set<() => void>();
// Slot identity is the operation token. A new activation retires every token.
const slots = new Map<string, Slot>();
const record = (p: Project, id: string) => p.trackFreezes.find(r => r.trackId === id)?.contentKeySha256;
let revision = 0;
let watching = false;

function notify() {
  revision++;
  listeners.forEach(listener => listener());
}

function discard(id: string) {
  slots.get(id)?.entry?.release();
  slots.delete(id);
}

function watchProject() {
  if (watching) return;
  watching = true;
  useStore.subscribe((next, prev) => {
    const switched = next.project.id !== prev.project.id ||
      next.saveState.activationId !== prev.saveState.activationId;
    if (!switched && next.project === prev.project) return;
    const size = slots.size;
    for (const [id, slot] of slots) {
      if (switched || record(next.project, id) !== slot.record ||
          computeTrackFreezeKey(next.project, id) !== slot.key) discard(id);
    }
    if (slots.size !== size) notify();
  });
}

export function freezeBlocked(state: ReturnType<typeof useStore.getState>) {
  return state.localDataErase.phase !== 'idle' || state.projectOperationBusy ||
    state.audioRecordingOperationId !== null || state.midiRecordingActive || state.automationRecording.passActive;
}

export function getFrozenEntry(project: Project, id: string): FrozenTrackCacheEntry | null {
  const slot = slots.get(id);
  return slot?.entry && project.id === useStore.getState().project.id &&
    slot.digest === record(project, id) && slot.key === computeTrackFreezeKey(project, id) ? slot.entry : null;
}

export const isFrozen = (project: Project, id: string) => !!getFrozenEntry(project, id);
export const isFreezing = (id: string) => slots.get(id)?.pending === true;

export function getTrackFreezeStatus(project: Project, id: string): TrackFreezeStatus {
  const saved = record(project, id);
  if (project !== useStore.getState().project) return saved ? 'needs-render' : 'unfrozen';
  const current = slots.get(id);
  if (current?.pending) return 'pending';
  if (!saved) return 'unfrozen';
  if (current?.entry && isFrozen(project, id)) return 'active';
  if (current) return current.digest && current.digest !== saved ? 'stale' : 'needs-render';
  const key = computeTrackFreezeKey(project, id);
  if (key) {
    watchProject();
    const slot: Slot = { key, record: saved, pending: false };
    slots.set(id, slot);
    void hashTrackFreezeKey(key).then(digest => {
      if (slots.get(id) !== slot) return;
      slot.digest = digest;
      notify();
    }, () => { /* Verification unavailable. Keep synthesizing. */ });
  }
  return 'needs-render';
}

export async function freezeTrack(project: Project, id: string): Promise<boolean> {
  const state = useStore.getState();
  const saved = record(project, id);
  if (!saved && project.trackFreezes.length >= MAX_TRACK_FREEZES) {
    pushToast('フリーズの上限です。ほかのトラックのフリーズを解除してください。', 'error');
    return false;
  }
  if (freezeBlocked(state) || state.isProjectTransactionOpen() || project !== state.project ||
      isFreezing(id)) return false;
  if (isFrozen(project, id)) return true;
  const key = computeTrackFreezeKey(project, id);
  if (!key) return false;
  watchProject();
  const slot: Slot = { key, record: saved, pending: true };
  slots.set(id, slot);
  notify();
  let pcm: Awaited<ReturnType<typeof import('../../audio/wav').renderFrozenTrackPcm>> | undefined;
  try {
    const digest = await hashTrackFreezeKey(key);
    const wav = await import('../../audio/wav');
    if (slots.get(id) !== slot) return false;
    pcm = await wav.renderFrozenTrackPcm(project, id);
    const latest = useStore.getState();
    if (slots.get(id) !== slot || latest.project.id !== project.id ||
        latest.saveState.activationId !== state.saveState.activationId ||
        record(latest.project, id) !== saved || computeTrackFreezeKey(latest.project, id) !== key ||
        freezeBlocked(latest) || latest.isProjectTransactionOpen()) return false;
    // The synchronous store subscriber must recognize our own record change.
    slot.record = digest;
    if (!setStudioTrackFreezeRecord(id, digest).ok || slots.get(id) !== slot) return false;
    slot.digest = digest;
    slot.entry = { ...pcm, trackId: id, cacheKey: key, frameCount: pcm.pcmLeft.length };
    slot.pending = false;
    return true;
  } catch {
    return false;
  } finally {
    if (slot.pending) pcm?.release();
    if (slots.get(id) === slot) {
      if (slot.pending) {
        discard(id);
        pushToast('フリーズできませんでした。もう一度お試しください。', 'error');
      }
      notify();
    }
  }
}

export function unfreezeTrack(id: string): boolean {
  const state = useStore.getState();
  if (freezeBlocked(state) || state.isProjectTransactionOpen() ||
      (!isFreezing(id) && !record(state.project, id))) return false;
  if (!setStudioTrackFreezeRecord(id, null).ok) {
    pushToast('フリーズを解除できませんでした。', 'error');
    return false;
  }
  if (slots.has(id)) {
    discard(id);
    notify();
  }
  return true;
}

export const trackFreezeStore = {
  freezeTrack, unfreezeTrack, isFrozen, getFrozenEntry, isFreezing, getTrackFreezeStatus,
  getSnapshot: () => revision,
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
};
