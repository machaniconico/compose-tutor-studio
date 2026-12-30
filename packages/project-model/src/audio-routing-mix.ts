import type { CompiledAudioRoutingPlan } from './audio-routing';
import { clampVolume, resolveVcaByTrack } from './mixer';
import type { AutomationLane, Project, Track } from './types';

type CompiledRoutingEdge = CompiledAudioRoutingPlan['edges'][number];

/** Stable runtime identity for a persisted output/send edge. */
export function audioRoutingEdgeKey(edge: CompiledRoutingEdge): string {
  return edge.kind === 'output'
    ? `output:${edge.sourceTrackId}`
    : `send:${edge.sendId}`;
}

export type ResolvedAudioRoutingMix = Readonly<{
  audibleChannelIds: ReadonlySet<string>;
  activeEdgeIds: ReadonlySet<string>;
  edgeGains: ReadonlyMap<string, number>;
}>;

export function resolveRoutingSendLevels(project: Project) {
  const opens = new Set<string>();
  const read = project.automationReadState;
  if (read.globalEnabled) {
    const disabledTracks = new Set(read.disabledTrackIds);
    const addLane = (lane: AutomationLane) => {
      const { target } = lane;
      if (target.type === 'track-send-level' && !disabledTracks.has(target.trackId)
        && !lane.bypassed && lane.points.some(point => point.value > 0)) {
        opens.add(target.sendId);
      }
    };
    for (const lane of project.automationLanes) addLane(lane);
    for (const track of project.tracks) {
      for (const clip of track.clips) {
        if (clip.aliasOf !== undefined) continue;
        for (const lane of clip.automationLanes ?? []) {
          if (lane.points[0] && lane.points[0].beat < clip.lengthBeats) addLane(lane);
        }
      }
    }
    // Send gain has a nonnegative range. A positive modulation upper bound can open a zero-gain send.
    for (const { source, target } of project.modulationRoutes ?? []) {
      if (target.type !== 'track-send-level' || disabledTracks.has(target.trackId) || !source.enabled) continue;
      const upper = source.type === 'midi-cc' ? source.max : source.bipolar ? 0.5 : 1;
      if (2 * source.depth * upper > 0) opens.add(target.sendId);
    }
  }
  return new Map(project.audioRouting.sends.map(send => {
    const gain = clampVolume(send.gain);
    return [send.id, { gain, canOpen: send.enabled && (gain > 0 || opens.has(send.id)) }];
  }));
}

/**
 * Resolve channel gates separately from route gates.
 *
 * In solo mode, upstream edges which reach a solo and downstream edges which
 * leave a solo are opened. An unrelated dry output from an upstream source is
 * therefore not leaked merely because another send from that source reaches a
 * soloed Bus. Muted channels block traversal and always remain silent.
 */
export function resolveAudioRoutingMix(
  project: Project,
  plan: CompiledAudioRoutingPlan,
): ResolvedAudioRoutingMix {
  const tracks = new Map(project.tracks.map((track) => [track.id, track]));
  const vca = resolveVcaByTrack(project.vcaGroups);
  const muted = (track: Track) => track.mute || vca.get(track.id)?.mute;
  const sends = resolveRoutingSendLevels(project);
  const activeStructuralEdges = plan.edges.filter((edge) => {
    if (edge.kind === 'output') return true;
    const send = sends.get(edge.sendId);
    return send?.canOpen;
  });
  const outgoing = new Map<string, CompiledRoutingEdge[]>();
  const incoming = new Map<string, CompiledRoutingEdge[]>();
  for (const edge of activeStructuralEdges) {
    const sourceEdges = outgoing.get(edge.sourceTrackId) ?? [];
    sourceEdges.push(edge);
    outgoing.set(edge.sourceTrackId, sourceEdges);
    if (edge.destination.type === 'bus') {
      const targetEdges = incoming.get(edge.destination.trackId) ?? [];
      targetEdges.push(edge);
      incoming.set(edge.destination.trackId, targetEdges);
    }
  }

  const solos = project.tracks.filter(
    (track) => track.type !== 'master' && track.solo && !muted(track),
  );
  const audibleChannelIds = new Set<string>();
  const allowedEdgeIds = new Set<string>();

  if (solos.length === 0) {
    for (const track of project.tracks) {
      if (track.type !== 'master' && !muted(track)) audibleChannelIds.add(track.id);
    }
    for (const edge of activeStructuralEdges) {
      if (audibleChannelIds.has(edge.sourceTrackId)) {
        allowedEdgeIds.add(audioRoutingEdgeKey(edge));
      }
    }
  } else {
    // Keep the two traversals independent: upstream branches must never
    // enable a parallel downstream dry output.
    const visit = (startTrackId: string, upstream: boolean) => {
      const adjacent = upstream ? incoming : outgoing;
      const pending = [startTrackId];
      const visited = new Set<string>();
      while (pending.length > 0) {
        const trackId = pending.pop()!;
        if (visited.has(trackId)) continue;
        visited.add(trackId);
        const track = tracks.get(trackId);
        if (!track || track.type === 'master' || muted(track)) continue;
        audibleChannelIds.add(trackId);
        for (const edge of adjacent.get(trackId) ?? []) {
          if (upstream) {
            const source = tracks.get(edge.sourceTrackId);
            if (!source || source.type === 'master' || muted(source)) continue;
            pending.push(edge.sourceTrackId);
          } else if (edge.destination.type === 'bus') pending.push(edge.destination.trackId);
          allowedEdgeIds.add(audioRoutingEdgeKey(edge));
        }
      }
    };
    for (const solo of solos) {
      visit(solo.id, true);
      visit(solo.id, false);
    }
  }

  const edgeGains = new Map<string, number>();
  const activeEdgeIds = new Set<string>();
  for (const edge of plan.edges) {
    const key = audioRoutingEdgeKey(edge);
    const allowed = allowedEdgeIds.has(key) && (edge.kind === 'output'
      || (edge.destination.type === 'bus' && audibleChannelIds.has(edge.destination.trackId)));
    if (allowed) activeEdgeIds.add(key);
    edgeGains.set(key, !allowed ? 0 : edge.kind === 'output' ? 1 : sends.get(edge.sendId)!.gain);
  }
  return { audibleChannelIds, activeEdgeIds, edgeGains };
}
