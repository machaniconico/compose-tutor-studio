import type { Track } from '@cts/project-model';
import { hasSidechainCycle, type SidechainConfig } from '../../audio/sidechain';
import { useStore } from '../../state/store';

let configs: ReadonlyMap<string, SidechainConfig> = new Map();
let edges = new Map<string, string>();
const listeners = new Set<() => void>();
let watching = false;

function publish(next: Map<string, SidechainConfig>) {
  configs = next;
  edges = new Map(Array.from(next, ([id, config]) => [id, config.sourceTrackId]));
  listeners.forEach(listener => listener());
}

export function canSidechain(target: string, source: string) {
  return !hasSidechainCycle(edges, target, source);
}

export function isSidechainSource(track: Track) {
  return track.type === 'instrument' || track.type === 'drum' || track.type === 'audio';
}

export function setSidechain(target: string, config: SidechainConfig | null): boolean {
  if (!watching) {
    watching = true;
    useStore.subscribe((state, previous) => {
      if (!configs.size) return;
      if (state.project.id !== previous.project.id ||
          state.saveState.activationId !== previous.saveState.activationId) {
        publish(new Map());
      } else if (state.project.tracks !== previous.project.tracks) {
        const targets = new Set(state.project.tracks.filter(t => t.type !== 'master').map(t => t.id));
        const sources = new Set(state.project.tracks.filter(isSidechainSource).map(t => t.id));
        const next = new Map([...configs].filter(([id, c]) => targets.has(id) && sources.has(c.sourceTrackId)));
        if (next.size !== configs.size) publish(next);
      }
    });
  }
  const next = new Map(configs);
  if (config) {
    const { tracks } = useStore.getState().project;
    if (!tracks.some(t => t.id === target && t.type !== 'master') ||
        !tracks.some(t => t.id === config.sourceTrackId && isSidechainSource(t)) ||
        !canSidechain(target, config.sourceTrackId)) return false;
    next.set(target, { ...config });
  } else if (!next.delete(target)) return true;
  publish(next);
  return true;
}

export const sidechainStore = {
  setSidechain,
  getSnapshot: () => configs,
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
};
