// Section-level edits: duplicate a section, swap it with a neighbour, or
// delete it, together with clips (MIDI, drum, audio), chords, audio take
// folders, tempo/time-signature maps, and automation lanes in its bars.
// Each returns a new Project (no in-place mutation) or the unchanged Project
// with a beginner-friendly Japanese reason.

import { evaluateAutomationCurve } from './automation-mutations';
import { duplicateAudioClip } from './audio-clips';
import type { Clock } from './clock';
import { nowIso, systemClock } from './clock';
import { duplicateClip, splitClip, unlinkClip } from './clip-content';
import { makeId } from './ids';
import { encodeProjectJson } from './project-codec';
import {
  MAX_PERSISTED_EFFECTIVE_SCHEDULE_EVENTS,
  preflightScheduleEventBudget,
} from './schedule-budget';
import { PPQ, beatTick, clipTickSpan } from './ticks';
import { barToBeatAt, beatsPerBar, compileMusicalTime, tempoBpmAtBeat } from './time';
import type {
  AudioTakeFolder,
  AutomationLane,
  AutomationPoint,
  ChordEvent,
  Clip,
  Project,
  Section,
  TempoMapEvent,
  TimeSignatureMapEvent,
} from './types';
import {
  MAX_AUTOMATION_POINTS_PER_LANE,
  MAX_PROJECT_LENGTH_BARS,
  validateProject,
} from './validation';

export type SectionEditFailure =
  | 'missingSection'
  | 'invalidSectionRange'
  | 'noNeighbor'
  | 'overlappingSections'
  | 'songTooLong'
  | 'loopingClip'
  | 'linkedClip'
  | 'crossingNote'
  | 'crossingAudioEdited'
  | 'crossingTakeFolder'
  | 'cannotSplitClip'
  | 'invalidResult';

const EDGE = 'セクションの境目をまたぐクリップがあるため、この操作はできません。';

/** Beginner-friendly Japanese text for each reason a section edit is refused. */
export const SECTION_EDIT_FAILURE_MESSAGES: Record<SectionEditFailure, string> = {
  missingSection: 'セクションが見つからないため、この操作はできません。',
  invalidSectionRange:
    'セクションが曲の範囲の外にあるか、開始小節や長さが整数でないため、この操作はできません。',
  noNeighbor: 'その向きにはとなりのセクションがないため、入れ替えられません。',
  overlappingSections: 'となりのセクションと小節が重なっているため、入れ替えられません。',
  songTooLong: '曲が長くなりすぎるため、このセクションは複製できません。',
  loopingClip: `${EDGE}ループをオンにしたクリップは境目で分けられないため、ループを外すかクリップを境目の内側に収めてください。`,
  linkedClip: `${EDGE}リンクしたクリップ（またはリンク元）は境目で分けられないため、境目の内側に収めてください。`,
  crossingNote: `${EDGE}境目をまたぐ音符があるため分けられません。音符を境目の内側に収めてください。`,
  crossingAudioEdited: `${EDGE}フェードや音声補正の付いた音声クリップは境目で分けられないため、境目の内側に収めてください。`,
  crossingTakeFolder:
    'セクションの境目をまたぐテイクフォルダがあるため、この操作はできません。テイクフォルダを境目の内側に収めてください。',
  cannotSplitClip:
    `${EDGE}ドラムのマス目が境目とずれているか、境目のすぐそばで終わるため、境目で分けられません。クリップを境目に合わせてください。`,
  invalidResult:
    'この操作をすると曲の決まり（クリップや音の数の上限、拍子の区切りなど）を満たせなくなるため、実行できません。',
};

export type SectionEditResult =
  | Readonly<{ ok: true; project: Project }>
  | Readonly<{ ok: false; project: Project; code: SectionEditFailure; reason: string }>;

function fail(
  project: Project,
  code: SectionEditFailure,
  detail = '',
): Extract<SectionEditResult, { ok: false }> {
  return {
    ok: false,
    project,
    code,
    reason: SECTION_EDIT_FAILURE_MESSAGES[code] + detail,
  };
}

/** One output timeline span copied/moved from [inStart, inEnd) to [outStart, outStart + (inEnd - inStart)). */
type TimelineRegion = Readonly<{
  inStart: number;
  inEnd: number;
  outStart: number;
  isCopy: boolean;
}>;

/** A section's whole-bar span within the song and its beat bounds under the current meter map. */
type SectionRange = Readonly<{
  section: Section;
  endBar: number;
  bars: number;
  start: number;
  end: number;
}>;

function sectionRange(
  project: Project,
  section: Section | undefined,
): SectionRange | SectionEditFailure {
  if (!section) return 'missingSection';
  const { startBar, lengthBars } = section;
  const wholeBars =
    Number.isInteger(startBar)
    && Number.isInteger(lengthBars)
    && startBar >= 0
    && lengthBars >= 1;
  if (!wholeBars || startBar >= project.lengthBars) return 'invalidSectionRange';
  const musicalTime = compileMusicalTime(project);
  const endBar = Math.min(startBar + lengthBars, project.lengthBars);
  const start = barToBeatAt(musicalTime, startBar);
  const end = barToBeatAt(musicalTime, endBar);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    return 'invalidSectionRange';
  }
  return { section, endBar, bars: endBar - startBar, start, end };
}

/** Beat range of a section clamped to the song end, or null if out of range. */
export function sectionBeatRange(
  project: Project,
  sectionId: string,
): { startBeat: number; endBeat: number } | null {
  const range = sectionRange(
    project,
    project.sections.find((s) => s.id === sectionId),
  );
  if (typeof range === 'string') return null;
  return { startBeat: range.start, endBeat: range.end };
}

function collectEntityIds(project: Project): Set<string> {
  const ids = new Set<string>([project.id]);
  for (const track of project.tracks) {
    ids.add(track.id);
    for (const effect of track.effects) ids.add(effect.id);
    for (const clip of track.clips) {
      ids.add(clip.id);
      if (clip.notes) for (const n of clip.notes) ids.add(n.id);
      if (clip.controlPoints) for (const cp of clip.controlPoints) ids.add(cp.id);
      if (clip.drumEvents) for (const d of clip.drumEvents) ids.add(d.id);
    }
  }
  for (const chord of project.chordTrack) ids.add(chord.id);
  for (const section of project.sections) ids.add(section.id);
  for (const ev of project.tempoMap) ids.add(ev.id);
  for (const ev of project.timeSignatureMap) ids.add(ev.id);
  for (const asset of project.audioAssets) ids.add(asset.id);
  for (const folder of project.audioTakeFolders) {
    ids.add(folder.id);
    for (const take of folder.takes) ids.add(take.id);
    for (const seg of folder.compSegments) ids.add(seg.id);
  }
  for (const lane of project.automationLanes) {
    ids.add(lane.id);
    for (const pt of lane.points) ids.add(pt.id);
  }
  for (const send of project.audioRouting.sends) ids.add(send.id);
  return ids;
}

function allocateUniqueId(prefix: string, used: Set<string>): string {
  for (;;) {
    const id = makeId(prefix);
    if (!used.has(id)) {
      used.add(id);
      return id;
    }
  }
}

const inBeatRange = (beat: number, from: number, to: number): boolean =>
  beatTick(beat) >= beatTick(from) && beatTick(beat) < beatTick(to);

/**
 * Split every clip and chord that crosses one of `edges` (beats).
 * Refuses if any AudioTakeFolder crosses an edge or if splitClip refuses a clip.
 */
function splitAtEdges(
  project: Project,
  edges: readonly number[],
  clock: Clock,
): Project | SectionEditFailure {
  const uniqueEdges = [...new Set(edges)]
    .filter((edge) => edge > 0 && edge < project.lengthBeats)
    .sort((a, b) => a - b);

  for (const edge of uniqueEdges) {
    const at = beatTick(edge);
    for (const folder of project.audioTakeFolders) {
      const [s, e] = clipTickSpan(folder.startBeat, folder.lengthBeats);
      if (s < at && at < e) return 'crossingTakeFolder';
    }
  }

  let next = project;
  const usedIds = collectEntityIds(next);

  for (const edge of uniqueEdges) {
    const at = beatTick(edge);
    const crosses = (start: number, length: number): boolean => {
      const [s, e] = clipTickSpan(start, length);
      return s < at && at < e;
    };

    for (;;) {
      const crossing = next.tracks
        .flatMap((t) => t.clips)
        .find((c) => crosses(c.startBeat, c.lengthBeats));
      if (!crossing) break;
      const result = splitClip(next, crossing.id, edge, clock);
      if (!result.ok) {
        if (result.code === 'split-looping-clip') return 'loopingClip';
        if (result.code === 'split-linked-clip') return 'linkedClip';
        if (result.code === 'split-crossing-note') return 'crossingNote';
        if (result.code === 'split-audio-edited' || result.code === 'split-audio-unavailable') {
          return 'crossingAudioEdited';
        }
        return 'cannotSplitClip';
      }
      const left = result.project.tracks
        .flatMap((t) => t.clips)
        .find((c) => c.id === crossing.id);
      if (!left || clipTickSpan(left.startBeat, left.lengthBeats)[1] !== at) {
        return 'cannotSplitClip';
      }
      usedIds.add(result.rightClipId);
      next = result.project;
    }

    if (next.chordTrack.some((c) => crosses(c.startBeat, c.durationBeats))) {
      const chordTrack = next.chordTrack.flatMap((c): ChordEvent[] => {
        if (!crosses(c.startBeat, c.durationBeats)) return [c];
        const leftDuration = edge - c.startBeat;
        const rightDuration = c.startBeat + c.durationBeats - edge;
        return [
          { ...c, durationBeats: leftDuration },
          {
            ...c,
            id: allocateUniqueId('chord', usedIds),
            startBeat: edge,
            durationBeats: rightDuration,
          },
        ];
      });
      next = { ...next, chordTrack };
    }
  }

  return next;
}

/** Remap chord events through ordered timeline regions. */
function remapChords(
  chords: readonly ChordEvent[],
  regions: readonly TimelineRegion[],
  usedIds: Set<string>,
): ChordEvent[] {
  const result: ChordEvent[] = [];
  for (const region of regions) {
    const shift = region.outStart - region.inStart;
    for (const chord of chords) {
      if (!inBeatRange(chord.startBeat, region.inStart, region.inEnd)) continue;
      const startBeat = Math.max(0, chord.startBeat + shift);
      result.push(
        region.isCopy
          ? { ...chord, id: allocateUniqueId('chord', usedIds), startBeat }
          : { ...chord, startBeat },
      );
    }
  }
  return result.sort((a, b) => a.startBeat - b.startBeat);
}

/** Remap AudioTakeFolders through ordered timeline regions (cloning takes/segments on copy). */
function remapTakeFolders(
  folders: readonly AudioTakeFolder[],
  regions: readonly TimelineRegion[],
  usedIds: Set<string>,
): AudioTakeFolder[] {
  const result: AudioTakeFolder[] = [];
  for (const region of regions) {
    const shift = region.outStart - region.inStart;
    for (const folder of folders) {
      if (!inBeatRange(folder.startBeat, region.inStart, region.inEnd)) continue;
      const startBeat = Math.max(0, folder.startBeat + shift);
      if (!region.isCopy) {
        result.push({ ...folder, startBeat });
        continue;
      }
      const takeIdMap = new Map<string, string>();
      const takes = folder.takes.map((take) => {
        const newTakeId = allocateUniqueId('take', usedIds);
        takeIdMap.set(take.id, newTakeId);
        return { ...take, id: newTakeId };
      });
      const compSegments = folder.compSegments.map((seg) => ({
        ...seg,
        id: allocateUniqueId('comp', usedIds),
        takeId: takeIdMap.get(seg.takeId) ?? seg.takeId,
      }));
      result.push({
        ...folder,
        id: allocateUniqueId('takefolder', usedIds),
        startBeat,
        takes,
        compSegments,
      });
    }
  }
  return result;
}

/** Remap a timeline map across regions, sampling boundaries for continuous curves. */
function remapTimelineMap<T extends { id: string; beat: number }>(
  events: readonly T[],
  regions: readonly TimelineRegion[],
  newLengthBeats: number,
  prefix: string,
  sameValue: (a: T, b: T) => boolean,
  usedIds: Set<string>,
  boundaries?: {
    start: (event: T, beat: number) => T;
    end: (event: T, region: TimelineRegion, next: TimelineRegion | undefined) => T | undefined;
  },
): T[] {
  if (events.length === 0) return [];
  const activeAt = (beat: number): T => {
    const targetTick = beatTick(beat);
    let current = events[0] as T;
    for (const ev of events) {
      if (beatTick(ev.beat) <= targetTick) current = ev;
      else break;
    }
    return current;
  };

  const keptOriginalIds = new Set<string>();
  const raw: T[] = [];

  for (const [index, region] of regions.entries()) {
    if (region.inEnd <= region.inStart) continue;
    const shift = region.outStart - region.inStart;
    const atStart = activeAt(region.inStart);
    const reuseStartId =
      !region.isCopy
      && beatTick(atStart.beat) === beatTick(region.inStart)
      && !keptOriginalIds.has(atStart.id);
    if (reuseStartId) keptOriginalIds.add(atStart.id);
    raw.push({
      ...(boundaries?.start(atStart, region.inStart) ?? atStart),
      id: reuseStartId ? atStart.id : allocateUniqueId(prefix, usedIds),
      beat: region.outStart,
    });

    for (const ev of events) {
      const evTick = beatTick(ev.beat);
      if (evTick <= beatTick(region.inStart) || evTick >= beatTick(region.inEnd)) continue;
      const reuseId = !region.isCopy && !keptOriginalIds.has(ev.id);
      if (reuseId) keptOriginalIds.add(ev.id);
      raw.push({
        ...ev,
        id: reuseId ? ev.id : allocateUniqueId(prefix, usedIds),
        beat: ev.beat + shift,
      });
    }

    const last = raw.at(-1)!;
    const closing = boundaries?.end(
      activeAt((beatTick(region.inEnd) - 1) / PPQ),
      region,
      regions[index + 1],
    );
    if (closing && beatTick(closing.beat + shift) > beatTick(last.beat)) {
      const id = !region.isCopy && events.at(-1) === closing
        ? closing.id
        : allocateUniqueId(prefix, usedIds);
      raw.push({ ...closing, id, beat: closing.beat + shift });
    }
  }

  // Coalesce duplicate beats and consecutive identical values while preserving beat 0.
  const deduped: T[] = [];
  for (const ev of raw) {
    if (ev.beat < 0 || ev.beat > newLengthBeats) continue;
    const last = deduped[deduped.length - 1];
    if (last && beatTick(last.beat) === beatTick(ev.beat)) {
      deduped[deduped.length - 1] = ev;
      continue;
    }
    if (last && sameValue(last, ev)) continue;
    deduped.push(ev);
  }

  return deduped;
}

function remapTempoMap(
  project: Project,
  regions: readonly TimelineRegion[],
  newLengthBeats: number,
  usedIds: Set<string>,
): TempoMapEvent[] {
  const time = compileMusicalTime(project);
  const finalEvent = project.tempoMap.at(-1);
  return remapTimelineMap(
    project.tempoMap,
    regions,
    newLengthBeats,
    'tempo',
    // A linear anchor can hold the BPM flat until another equal-BPM anchor.
    (a, b) => a.bpm === b.bpm && (a.curve ?? 'step') === (b.curve ?? 'step') && a.curve !== 'linear',
    usedIds,
    {
      start: (event, beat) => beatTick(event.beat) === beatTick(beat)
        ? event
        : { ...event, bpm: tempoBpmAtBeat(time, beat) },
      end: (event, region, next) => {
        if (finalEvent?.beat === project.lengthBeats && region.inEnd === finalEvent.beat && !next) {
          return finalEvent;
        }
        if (event.curve !== 'linear' || next?.inStart === region.inEnd) return;
        const endBpm = tempoBpmAtBeat(time, region.inEnd);
        if (endBpm === (next ? tempoBpmAtBeat(time, next.inStart) : event.bpm)) return;
        // A splice has one value at its boundary. Close the outgoing ramp a
        // tick earlier when the incoming section starts at a different BPM.
        const beat = next ? (beatTick(region.inEnd) - 1) / PPQ : region.inEnd;
        return { ...event, beat, bpm: tempoBpmAtBeat(time, beat), curve: 'step' };
      },
    },
  );
}

function remapTimeSignatureMap(
  project: Project,
  regions: readonly TimelineRegion[],
  lengthBeats: number,
  usedIds: Set<string>,
): TimeSignatureMapEvent[] {
  return remapTimelineMap(
    project.timeSignatureMap,
    regions,
    lengthBeats,
    'ts',
    (a, b) => a.numerator === b.numerator && a.denominator === b.denominator,
    usedIds,
  );
}

function evaluateAutomationSegment(from: AutomationPoint, to: AutomationPoint, beat: number): number {
  return evaluateAutomationCurve(from.value, to.value, (beat - from.beat) / (to.beat - from.beat), from.curve);
}

function automationBaseValue(project: Project, target: AutomationLane['target']): number {
  const track = project.tracks.find(candidate => candidate.id === target.trackId)!;
  switch (target.type) {
    case 'track-volume': return track.volume;
    case 'track-pan': return track.pan;
    case 'track-filter-cutoff': return 0; // Octave offset from the instrument cutoff.
  }
}

type ClippedAutomationCurve = {
  isCurved: boolean;
  from: AutomationPoint;
  to: AutomationPoint;
  startBeat: number;
  endBeat: number;
  shift: number;
  needsEndPoint: boolean;
};

function remapAutomationLanes(
  project: Project,
  regions: readonly TimelineRegion[],
  oldLengthBeats: number,
  newLengthBeats: number,
  usedIds: Set<string>,
  { carryInValue = false } = {},
): AutomationLane[] {
  return project.automationLanes.map((lane) => {
    if (lane.points.length === 0) return lane;
    const keptOriginalIds = new Set<string>();
    const raw: AutomationPoint[] = [];
    const clippedCurves: ClippedAutomationCurve[] = [];
    const boundaries = new Set<AutomationPoint>();
    const firstTick = beatTick(lane.points[0]!.beat);

    regions.forEach((region, regionIndex) => {
      if (region.inEnd <= region.inStart) return;
      const shift = region.outStart - region.inStart;
      const nextRegion = regions[regionIndex + 1];
      const inStartTick = beatTick(region.inStart);
      const inEndTick = beatTick(region.inEnd);
      const includesEnd = !nextRegion && inEndTick === beatTick(oldLengthBeats);
      const continuesAtEnd = nextRegion !== undefined && beatTick(nextRegion.inStart) === inEndTick;
      const firstPointInOrAfterRegion = lane.points.findIndex(point => beatTick(point.beat) >= inStartTick);
      if (firstPointInOrAfterRegion < 0 && !carryInValue) return;
      const firstIndex = firstPointInOrAfterRegion < 0 ? lane.points.length : firstPointInOrAfterRegion;

      const regionOffset = raw.length;
      if (carryInValue && regionOffset > 0 && inStartTick < firstTick) {
        raw.push({
          id: allocateUniqueId('autopt', usedIds),
          beat: region.outStart,
          value: automationBaseValue(project, lane.target),
          interpolation: 'hold',
        });
      }

      for (let index = Math.max(0, firstIndex - 1); index < lane.points.length; index += 1) {
        const from = lane.points[index]!;
        const fromTick = beatTick(from.beat);
        if (fromTick > inEndTick || (fromTick === inEndTick && !includesEnd)) break;
        const to = lane.points[index + 1];
        const toTick = to ? beatTick(to.beat) : Infinity;
        const clippedAtStart = fromTick < inStartTick;
        const ramps = from.interpolation === 'linear' && to !== undefined;
        const isCurved = ramps && Math.abs(from.curve ?? 0) >= 1e-6;
        if (clippedAtStart) {
          // An exact boundary point already defines the incoming value.
          if (toTick <= inStartTick) continue;
          if (!carryInValue && (!ramps || (regionIndex === 0 && !isCurved))) continue;
        }

        const startBeat = clippedAtStart ? region.inStart : from.beat;
        const clippedAtEnd = toTick > inEndTick
          || (toTick === inEndTick && !includesEnd && !continuesAtEnd);
        // Reapplying the exponent to a cropped interval changes its interior.
        const flattenCurve = isCurved && (clippedAtStart || clippedAtEnd);
        const needsEndPoint = ramps && clippedAtEnd && !continuesAtEnd;
        if (to && (flattenCurve || (carryInValue && needsEndPoint))) {
          let endBeat = Math.min(to.beat, region.inEnd);
          if (needsEndPoint && nextRegion) {
            // The incoming region owns the splice beat. Close the outgoing
            // curve a tick before it, or halfway through a shorter slice.
            endBeat = Math.max(startBeat + (endBeat - startBeat) / 2, endBeat - 1 / PPQ);
          }
          if (endBeat > startBeat) {
            clippedCurves.push({ isCurved, from, to, startBeat, endBeat, shift, needsEndPoint });
          }
        }

        const { curve, ...point } = from;
        const holdsValue = !ramps && (carryInValue || clippedAtStart);
        const reuseId = !clippedAtStart && !region.isCopy && !keptOriginalIds.has(point.id);
        if (reuseId) keptOriginalIds.add(point.id);
        raw.push({
          ...point,
          id: reuseId ? point.id : allocateUniqueId('autopt', usedIds),
          beat: Math.max(0, Math.min(newLengthBeats, startBeat + shift)),
          value: clippedAtStart && ramps ? evaluateAutomationSegment(from, to, startBeat) : point.value,
          interpolation: holdsValue ? 'hold' : point.interpolation,
          ...(!holdsValue && !flattenCurve && curve !== undefined ? { curve } : {}),
        });
      }
      if (carryInValue && raw.length > regionOffset) {
        boundaries.add(raw[regionOffset]!);
        boundaries.add(raw[raw.length - 1]!);
      }
    });

    // Enforce strictly increasing beats within [0, newLengthBeats].
    let normalized: AutomationPoint[] = [];
    for (const pt of raw) {
      const last = normalized[normalized.length - 1];
      if (last && pt.beat <= last.beat) {
        normalized[normalized.length - 1] = pt;
        continue;
      }
      normalized.push(pt);
    }

    // A chain may repeat a full lane. Thin only interior points, evenly,
    // reserving each slice's first and last values and its outgoing ramp end.
    if (carryInValue) {
      const limit = MAX_AUTOMATION_POINTS_PER_LANE - clippedCurves.filter(s => s.needsEndPoint).length;
      if (normalized.length > limit) {
        const interior = normalized.length - normalized.filter(point => boundaries.has(point)).length;
        const excess = normalized.length - limit;
        let remainder = 0;
        normalized = normalized.filter(point => {
          if (boundaries.has(point)) return true;
          remainder += excess;
          if (remainder < interior) return true;
          remainder -= interior;
          return false;
        });
      }
    }
    if (clippedCurves.length === 0) return { ...lane, points: normalized };
    let budget = MAX_AUTOMATION_POINTS_PER_LANE - normalized.length;
    const occupiedBeats = new Set(normalized.map(point => point.beat));
    const addSample = (segment: ClippedAutomationCurve, beat: number) => {
      const mappedBeat = Math.max(0, Math.min(newLengthBeats, beat + segment.shift));
      if (occupiedBeats.has(mappedBeat)) return;
      normalized.push({
        id: allocateUniqueId('autopt', usedIds),
        beat: mappedBeat,
        value: evaluateAutomationSegment(segment.from, segment.to, beat),
        interpolation: 'linear',
      });
      occupiedBeats.add(mappedBeat);
      budget -= 1;
    };
    // Reserve the outgoing values at splices before distributing interior samples.
    for (const segment of clippedCurves) {
      if (segment.needsEndPoint && budget > 0) addSample(segment, segment.endBeat);
    }
    const curved = clippedCurves.filter(segment => segment.isCurved);
    curved.forEach((segment, index) => {
      const interiorCount = Math.min(15, Math.ceil(budget / (curved.length - index)));
      for (let step = 1; step <= interiorCount; step += 1) {
        const beat = segment.startBeat
          + (segment.endBeat - segment.startBeat) * step / (interiorCount + 1);
        addSample(segment, beat);
      }
    });
    normalized.sort((a, b) => a.beat - b.beat);
    return { ...lane, points: normalized };
  });
}

function pruneUnreferencedAudioAssets(project: Project): Project {
  const referenced = new Set<string>();
  for (const track of project.tracks) {
    for (const clip of track.clips) {
      if (clip.type === 'audio' && clip.audioAssetId) referenced.add(clip.audioAssetId);
    }
  }
  for (const folder of project.audioTakeFolders) {
    for (const take of folder.takes) referenced.add(take.audioAssetId);
  }
  const audioAssets = project.audioAssets.filter((asset) => referenced.has(asset.id));
  return audioAssets.length === project.audioAssets.length
    ? project
    : { ...project, audioAssets };
}

function finalizeCandidate(original: Project, candidate: Project): SectionEditResult {
  if (validateProject(candidate).errors.length > 0) {
    return fail(original, 'invalidResult');
  }
  const budget = preflightScheduleEventBudget(candidate, {
    limit: MAX_PERSISTED_EFFECTIVE_SCHEDULE_EVENTS,
    projection: 'resolved-stored',
  });
  if (!budget.ok) {
    return fail(original, 'invalidResult');
  }
  if (!encodeProjectJson(candidate).ok) {
    return fail(original, 'invalidResult');
  }
  return { ok: true, project: candidate };
}

/**
 * Duplicate a section right after itself: clips (MIDI, drum, audio), chords,
 * audio take folders, tempo/time-signature maps, and automation in its bars are
 * copied there; everything after moves back by the section's length; the song
 * grows by that many bars.
 */
export function duplicateSection(
  project: Project,
  sectionId: string,
  clock: Clock = systemClock,
): SectionEditResult {
  const range = sectionRange(
    project,
    project.sections.find((s) => s.id === sectionId),
  );
  if (typeof range === 'string') return fail(project, range);
  const { section, endBar, bars, start, end } = range;

  if (project.lengthBars + bars > MAX_PROJECT_LENGTH_BARS) {
    return fail(project, 'songTooLong', `曲は ${MAX_PROJECT_LENGTH_BARS} 小節までです。`);
  }

  const split = splitAtEdges(project, [start, end], clock);
  if (typeof split === 'string') return fail(project, split);

  const sectionLengthBeats = end - start;
  const oldLengthBeats = split.lengthBeats;
  const newLengthBars = split.lengthBars + bars;
  const newLengthBeats = oldLengthBeats + sectionLengthBeats;

  const regions: TimelineRegion[] = [];
  if (start > 0) regions.push({ inStart: 0, inEnd: start, outStart: 0, isCopy: false });
  regions.push({ inStart: start, inEnd: end, outStart: start, isCopy: false });
  regions.push({ inStart: start, inEnd: end, outStart: end, isCopy: true });
  if (end < oldLengthBeats) {
    regions.push({
      inStart: end,
      inEnd: oldLengthBeats,
      outStart: end + sectionLengthBeats,
      isCopy: false,
    });
  }

  const usedIds = collectEntityIds(split);
  const tempoMap = remapTempoMap(split, regions, newLengthBeats, usedIds);
  const timeSignatureMap = remapTimeSignatureMap(split, regions, newLengthBeats, usedIds);
  const chordTrack = remapChords(split.chordTrack, regions, usedIds);
  const audioTakeFolders = remapTakeFolders(split.audioTakeFolders, regions, usedIds);
  const automationLanes = remapAutomationLanes(
    split,
    regions,
    oldLengthBeats,
    newLengthBeats,
    usedIds,
  );

  // Shift clips at >= end forward by sectionLengthBeats, then duplicate clips inside [start, end).
  const insideClips = split.tracks
    .flatMap((t) => t.clips)
    .filter((c) => inBeatRange(c.startBeat, start, end));

  const shiftedTracks = split.tracks.map((track) => ({
    ...track,
    clips: track.clips.map((clip) =>
      beatTick(clip.startBeat) >= beatTick(end)
        ? { ...clip, startBeat: clip.startBeat + sectionLengthBeats }
        : clip,
    ),
  }));

  const sections: Section[] = [];
  for (const s of split.sections) {
    if (s.id === section.id) {
      sections.push({ ...s, lengthBars: bars });
      sections.push({
        ...s,
        id: allocateUniqueId('section', usedIds),
        startBar: endBar,
        lengthBars: bars,
      });
    } else if (s.startBar >= endBar) {
      sections.push({ ...s, startBar: s.startBar + bars });
    } else if (s.startBar < endBar && s.startBar + s.lengthBars > endBar) {
      sections.push({ ...s, lengthBars: s.lengthBars + bars });
    } else {
      sections.push(s);
    }
  }

  let next: Project = {
    ...split,
    lengthBars: newLengthBars,
    lengthBeats: newLengthBeats,
    bpm: tempoMap[0]!.bpm,
    timeSignature: [timeSignatureMap[0]!.numerator, timeSignatureMap[0]!.denominator],
    tempoMap,
    timeSignatureMap,
    tracks: shiftedTracks,
    chordTrack,
    audioTakeFolders,
    automationLanes,
    sections,
    updatedAt: nowIso(clock),
  };

  for (const clip of insideClips) {
    const targetStart = clip.startBeat + sectionLengthBeats;
    if (clip.type === 'audio') {
      const dup = duplicateAudioClip(next, clip.id, { startBeat: targetStart }, clock);
      if (!dup.ok) return fail(project, 'invalidResult');
      next = dup.project;
    } else {
      const dup = duplicateClip(
        next,
        clip.id,
        { linked: clip.aliasOf !== undefined, startBeat: targetStart },
        clock,
      );
      if (!dup.ok) return fail(project, 'invalidResult');
      next = dup.project;
    }
  }

  return finalizeCandidate(project, next);
}

/**
 * Swap a section with its previous (-1) or next (1) neighbor (ordered by
 * startBar), moving clips, chords, take folders, tempo/time-signature maps, and
 * automation together. Any bars between the two sections stay between them.
 */
export function moveSection(
  project: Project,
  sectionId: string,
  direction: -1 | 1,
  clock: Clock = systemClock,
): SectionEditResult {
  const ordered = [...project.sections].sort(
    (a, b) => a.startBar - b.startBar || a.id.localeCompare(b.id),
  );
  const idx = ordered.findIndex((s) => s.id === sectionId);
  if (idx < 0) return fail(project, 'missingSection');
  const self = sectionRange(project, ordered[idx]);
  if (typeof self === 'string') return fail(project, self);

  const neighborSection = ordered[idx + direction];
  if (!neighborSection) return fail(project, 'noNeighbor');
  const neighbor = sectionRange(project, neighborSection);
  if (typeof neighbor === 'string') return fail(project, neighbor);

  const [first, second] = direction < 0 ? [neighbor, self] : [self, neighbor];
  if (first.endBar > second.section.startBar) return fail(project, 'overlappingSections');

  const [a0, a1, b0, b1] = [first.start, first.end, second.start, second.end] as const;
  const split = splitAtEdges(project, [a0, a1, b0, b1], clock);
  if (typeof split === 'string') return fail(project, split);

  const oldLengthBeats = split.lengthBeats;
  const lenA = a1 - a0;
  const lenB = b1 - b0;
  const regions: TimelineRegion[] = [];
  if (a0 > 0) regions.push({ inStart: 0, inEnd: a0, outStart: 0, isCopy: false });
  regions.push({ inStart: b0, inEnd: b1, outStart: a0, isCopy: false });
  if (b0 > a1) {
    regions.push({ inStart: a1, inEnd: b0, outStart: a0 + lenB, isCopy: false });
  }
  regions.push({ inStart: a0, inEnd: a1, outStart: b1 - lenA, isCopy: false });
  if (b1 < oldLengthBeats) {
    regions.push({ inStart: b1, inEnd: oldLengthBeats, outStart: b1, isCopy: false });
  }

  const usedIds = collectEntityIds(split);
  const tempoMap = remapTempoMap(split, regions, oldLengthBeats, usedIds);
  const timeSignatureMap = remapTimeSignatureMap(split, regions, oldLengthBeats, usedIds);
  const chordTrack = remapChords(split.chordTrack, regions, usedIds);
  const audioTakeFolders = remapTakeFolders(split.audioTakeFolders, regions, usedIds);
  const automationLanes = remapAutomationLanes(
    split,
    regions,
    oldLengthBeats,
    oldLengthBeats,
    usedIds,
  );

  const shiftForBeat = (beat: number): number => {
    const t = beatTick(beat);
    if (t < beatTick(a0) || t >= beatTick(b1)) return 0;
    if (t < beatTick(a1)) return b1 - a1;
    if (t < beatTick(b0)) return lenB - lenA;
    return a0 - b0;
  };

  const tracks = split.tracks.map((track) => ({
    ...track,
    clips: track.clips.map((clip) => {
      const shift = shiftForBeat(clip.startBeat);
      return shift === 0 ? clip : { ...clip, startBeat: Math.max(0, clip.startBeat + shift) };
    }),
  }));

  const sections = split.sections.map((s): Section => {
    if (s.id === first.section.id) {
      return { ...s, startBar: second.endBar - first.bars, lengthBars: first.bars };
    }
    if (s.id === second.section.id) {
      return { ...s, startBar: first.section.startBar, lengthBars: second.bars };
    }
    if (s.startBar >= first.endBar && s.startBar < second.section.startBar) {
      return { ...s, startBar: s.startBar + second.bars - first.bars };
    }
    return s;
  });

  const candidate: Project = {
    ...split,
    bpm: tempoMap[0]!.bpm,
    timeSignature: [timeSignatureMap[0]!.numerator, timeSignatureMap[0]!.denominator],
    tempoMap,
    timeSignatureMap,
    tracks,
    chordTrack,
    audioTakeFolders,
    automationLanes,
    sections,
    updatedAt: nowIso(clock),
  };

  return finalizeCandidate(project, candidate);
}

/**
 * Delete a section along with all clips, chords, take folders, tempo/meter
 * events, and automation inside its bars; everything after moves forward to
 * close the gap and the song shrinks by the removed bars (minimum 1 bar).
 * Clips outside the section that linked to a deleted clip are unlinked first so
 * they keep sounding identically.
 */
export function deleteSection(
  project: Project,
  sectionId: string,
  clock: Clock = systemClock,
): SectionEditResult {
  const range = sectionRange(
    project,
    project.sections.find((s) => s.id === sectionId),
  );
  if (typeof range === 'string') return fail(project, range);
  const { section, endBar, bars, start, end } = range;

  const split = splitAtEdges(project, [start, end], clock);
  if (typeof split === 'string') return fail(project, split);

  const oldLengthBeats = split.lengthBeats;
  const removesEntireSong = bars >= split.lengthBars;
  const newLengthBars = removesEntireSong ? 1 : split.lengthBars - bars;
  const sectionLengthBeats = end - start;
  const newLengthBeats = removesEntireSong
    ? beatsPerBar(split.timeSignature)
    : oldLengthBeats - sectionLengthBeats;

  // Materialize any surviving linked clip whose source is inside the deleted section.
  const deletedClipIds = new Set<string>();
  for (const track of split.tracks) {
    for (const clip of track.clips) {
      if (inBeatRange(clip.startBeat, start, end)) deletedClipIds.add(clip.id);
    }
  }

  let unlinked = split;
  for (const track of split.tracks) {
    for (const clip of track.clips) {
      if (
        !deletedClipIds.has(clip.id)
        && clip.aliasOf !== undefined
        && deletedClipIds.has(clip.aliasOf)
      ) {
        const res = unlinkClip(unlinked, clip.id, clock);
        if (!res.ok) return fail(project, 'invalidResult');
        unlinked = res.project;
      }
    }
  }

  const regions: TimelineRegion[] = [];
  if (!removesEntireSong) {
    if (start > 0) regions.push({ inStart: 0, inEnd: start, outStart: 0, isCopy: false });
    if (end < oldLengthBeats) {
      regions.push({ inStart: end, inEnd: oldLengthBeats, outStart: start, isCopy: false });
    }
  }

  const usedIds = collectEntityIds(unlinked);
  const tempoMap = removesEntireSong
    ? [{ ...unlinked.tempoMap[0]!, beat: 0 }]
    : remapTempoMap(unlinked, regions, newLengthBeats, usedIds);
  const timeSignatureMap = removesEntireSong
    ? [{ ...unlinked.timeSignatureMap[0]!, beat: 0 }]
    : remapTimeSignatureMap(unlinked, regions, newLengthBeats, usedIds);
  const chordTrack = removesEntireSong ? [] : remapChords(unlinked.chordTrack, regions, usedIds);
  const audioTakeFolders = removesEntireSong
    ? []
    : remapTakeFolders(unlinked.audioTakeFolders, regions, usedIds);
  const automationLanes = removesEntireSong
    ? unlinked.automationLanes.map((lane) => ({ ...lane, points: [] }))
    : remapAutomationLanes(
        unlinked,
        regions,
        oldLengthBeats,
        newLengthBeats,
        usedIds,
      );

  const tracks = unlinked.tracks.map((track) => ({
    ...track,
    clips: track.clips.flatMap((clip): Clip[] => {
      if (deletedClipIds.has(clip.id)) return [];
      if (removesEntireSong) return [];
      if (beatTick(clip.startBeat) >= beatTick(end)) {
        return [{ ...clip, startBeat: Math.max(0, clip.startBeat - sectionLengthBeats) }];
      }
      return [clip];
    }),
  }));

  const barShift = -bars;
  const mapBar = (bar: number): number =>
    bar <= section.startBar ? bar : bar >= endBar ? bar + barShift : section.startBar;
  const sections = removesEntireSong
    ? []
    : unlinked.sections.flatMap((s): Section[] => {
        if (s.id === section.id) return [];
        const startBar = mapBar(s.startBar);
        const length = mapBar(s.startBar + s.lengthBars) - startBar;
        return length > 0 ? [{ ...s, startBar, lengthBars: length }] : [];
      });

  const candidate = pruneUnreferencedAudioAssets({
    ...unlinked,
    lengthBars: newLengthBars,
    lengthBeats: newLengthBeats,
    bpm: tempoMap[0]!.bpm,
    timeSignature: [timeSignatureMap[0]!.numerator, timeSignatureMap[0]!.denominator],
    tempoMap,
    timeSignatureMap,
    tracks,
    chordTrack,
    audioTakeFolders,
    automationLanes,
    sections,
    updatedAt: nowIso(clock),
  });

  return finalizeCandidate(project, candidate);
}

/** Split once at source boundaries, then copy the non-clip timeline in playback order. */
export function prepareSectionCopies(
  project: Project,
  regions: readonly TimelineRegion[],
  lengthBeats: number,
): Project | null {
  const edges = regions.flatMap(({ inStart, inEnd }) => [inStart, inEnd]);
  const split = splitAtEdges(project, edges, systemClock);
  if (typeof split === 'string') return null;
  const ids = collectEntityIds(split);
  const tempoMap = remapTempoMap(split, regions, lengthBeats, ids);
  const timeSignatureMap = remapTimeSignatureMap(split, regions, lengthBeats, ids);
  if (!tempoMap[0] || !timeSignatureMap[0]) return null;
  return {
    ...split,
    lengthBeats,
    bpm: tempoMap[0].bpm,
    timeSignature: [timeSignatureMap[0].numerator, timeSignatureMap[0].denominator],
    tempoMap,
    timeSignatureMap,
    chordTrack: remapChords(split.chordTrack, regions, ids),
    audioTakeFolders: remapTakeFolders(split.audioTakeFolders, regions, ids),
    automationLanes: remapAutomationLanes(
      split, regions, project.lengthBeats, lengthBeats, ids, { carryInValue: true },
    ),
  };
}
