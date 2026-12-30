import type { CompiledAudioRoutingEdge, CompiledAudioRoutingPlan } from './audio-routing';
import { audioRoutingEdgeKey, type ResolvedAudioRoutingMix } from './audio-routing-mix';
import { activeSidechains } from './mixer';
import type { Project } from './types';

/** Walk backwards along the active paths that feed the exported Bus. */
export function resolveBusWavInputs(
  compiled: CompiledAudioRoutingPlan,
  mix: ResolvedAudioRoutingMix,
  busId: string,
) {
  // Walk backwards through the DAG. Keep only active edges entering the Bus
  // or an ancestor, so parallel dry outputs and unrelated returns cannot leak.
  const trackIds = new Set([busId]);
  const incoming = new Map<string, CompiledAudioRoutingEdge[]>();
  for (const edge of compiled.edges) {
    if (
      edge.destination.type !== 'bus'
      || !mix.activeEdgeIds.has(audioRoutingEdgeKey(edge))
    ) continue;
    const edges = incoming.get(edge.destination.trackId) ?? [];
    edges.push(edge);
    incoming.set(edge.destination.trackId, edges);
  }
  const edges: CompiledAudioRoutingEdge[] = [];
  for (const trackId of [...compiled.topologicalTrackIds].reverse()) {
    if (!trackIds.has(trackId)) continue;
    for (const edge of incoming.get(trackId) ?? []) {
      trackIds.add(edge.sourceTrackId);
      edges.push(edge);
    }
  }
  return { trackIds, edges };
}

/** Source-only snapshot shared by WAV scheduling and schedule budget checks. */
export function retainWavSources(project: Project, trackIds: ReadonlySet<string>): Project {
  return {
    ...project,
    tracks: project.tracks.map((track) => {
      if (trackIds.has(track.id)) return track;
      const { sampler, ...silent } = track;
      return {
        ...silent,
        clips: [],
        ...(track.role === 'learning.chords' ? { role: 'general' as const } : {}),
      };
    }),
    midiTakeFolders: project.midiTakeFolders.filter(folder => trackIds.has(folder.trackId)),
    audioTakeFolders: project.audioTakeFolders.filter(
      (folder) => trackIds.has(folder.trackId),
    ),
  };
}

export function sidechainWavSourceIds(project: Project): ReadonlySet<string> {
  return new Set([...activeSidechains(project).values()].map(route => route.sourceTrackId));
}
