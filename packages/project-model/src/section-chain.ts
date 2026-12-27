import { cloneRegionLanes } from './region-automation';
import { makeId } from './ids';
import { barToBeatAt, compileMusicalTime } from './time';
import { resolveClipContent, buildClipIndex } from './clip-resolution';
import { prepareSectionCopies } from './sections';
import { MAX_PROJECT_LENGTH_BARS, validateProject } from './validation';
import type { Clip, Project, Section } from './types';

export type SectionChainStep = Readonly<{
  id: string;
  sectionId: string;
  /** Number of consecutive plays of this section (1..16). */
  repeats: number;
}>;

export type ExpandedSectionSlice = Readonly<{
  stepId: string;
  section: Section;
  repeatIndex: number;
  sourceStartBeat: number;
  sourceEndBeat: number;
  targetStartBeat: number;
  targetStartBar: number;
  lengthBeats: number;
  lengthBars: number;
}>;

/** Expand a non-linear Section Chain into an ordered list of beat slices. */
export function expandSectionChain(
  project: Project,
  chain: readonly SectionChainStep[],
): ExpandedSectionSlice[] {
  const mt = compileMusicalTime(project);
  const byId = new Map(project.sections.map((s) => [s.id, s]));
  const slices: ExpandedSectionSlice[] = [];
  let cursorBeat = 0;
  let cursorBar = 0;

  for (const step of chain) {
    const section = byId.get(step.sectionId);
    if (!section) continue;
    const repeats = Math.max(1, Math.min(16, Math.round(step.repeats)));
    const sourceStartBeat = barToBeatAt(mt, section.startBar);
    const sourceEndBeat = barToBeatAt(mt, section.startBar + section.lengthBars);
    const lengthBeats = sourceEndBeat - sourceStartBeat;
    if (!(lengthBeats > 0)) continue;

    for (let r = 0; r < repeats; r += 1) {
      slices.push({
        stepId: step.id,
        section,
        repeatIndex: r,
        sourceStartBeat,
        sourceEndBeat,
        targetStartBeat: cursorBeat,
        targetStartBar: cursorBar,
        lengthBeats,
        lengthBars: section.lengthBars,
      });
      cursorBeat += lengthBeats;
      cursorBar += section.lengthBars;
    }
  }
  return slices;
}

/** Find the slice at a beat in the expanded timeline. The end beat is exclusive. */
export function resolveActiveChainSlice(
  slices: readonly ExpandedSectionSlice[],
  beat: number,
): ExpandedSectionSlice | null {
  return slices.find(slice =>
    beat >= slice.targetStartBeat && beat < slice.targetStartBeat + slice.lengthBeats,
  ) ?? null;
}

/**
 * Flatten a Section Chain into a linear Project timeline in one atomic immutable step.
 * Copies clips (including MIDI controlPoints) and chords cleanly with fresh unique IDs.
 */
export function flattenSectionChainToProject(
  project: Project,
  chain: readonly SectionChainStep[],
): Project | null {
  const slices = expandSectionChain(project, chain);
  if (slices.length === 0) return null;


  const totalBeats = slices.reduce((sum, s) => sum + s.lengthBeats, 0);
  const totalBars = slices.reduce((sum, s) => sum + s.lengthBars, 0);

  if (totalBars > MAX_PROJECT_LENGTH_BARS) return null;
  // Older callers may shorten the timeline while retaining full-length starter clips.
  const source = { ...project, tracks: project.tracks.map(track => ({
    ...track,
    clips: track.clips.map(clip => clip.startBeat + clip.lengthBeats > project.lengthBeats
      ? { ...clip, lengthBeats: project.lengthBeats - clip.startBeat } : clip),
  })) };
  const prepared = prepareSectionCopies(source, slices.map((slice) => ({
    inStart: slice.sourceStartBeat,
    inEnd: slice.sourceEndBeat,
    outStart: slice.targetStartBeat,
    isCopy: true,
  })), totalBeats);
  if (!prepared) return null;
  const clipIndex = buildClipIndex(prepared);
  const nextSections: Section[] = slices.map((slice) => ({
    id: makeId('sec'),
    name: slice.repeatIndex > 0 ? `${slice.section.name} (${slice.repeatIndex + 1})` : slice.section.name,
    type: slice.section.type,
    startBar: slice.targetStartBar,
    lengthBars: slice.lengthBars,
  }));

  const nextTracks = prepared.tracks.map((track) => {
    if (track.type === 'master' || track.type === 'bus') return track;
    const nextClips: Clip[] = [];
    for (const slice of slices) {
      for (const rawClip of track.clips) {
        const clip = resolveClipContent(prepared, rawClip, clipIndex);
        if (!clip) continue;
        if (clip.startBeat >= slice.sourceStartBeat && clip.startBeat < slice.sourceEndBeat) {
          const offset = clip.startBeat - slice.sourceStartBeat;
          const cloned: Clip = {
            ...clip,
            id: makeId('clip'),
            startBeat: slice.targetStartBeat + offset,
          };
          if (clip.notes) cloned.notes = clip.notes.map(n => ({ ...n, id: makeId('note') }));
          if (clip.controlPoints) cloned.controlPoints = clip.controlPoints.map(p => ({ ...p, id: makeId('cc') }));
          if (clip.automationLanes) cloned.automationLanes = cloneRegionLanes(clip.automationLanes, track.id);
          if (clip.drumEvents) cloned.drumEvents = clip.drumEvents.map(d => ({ ...d, id: makeId('drum') }));
          delete cloned.aliasOf;
          nextClips.push(cloned);
        }
      }
    }
    return { ...track, clips: nextClips };
  });

  const candidate = {
    ...prepared,
    lengthBars: totalBars,
    sections: nextSections,
    tracks: nextTracks,
  };
  return validateProject(candidate).valid ? candidate : null;
}
