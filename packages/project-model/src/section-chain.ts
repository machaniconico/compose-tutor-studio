import { makeId } from './ids';
import { barToBeatAt, compileMusicalTime } from './time';
import { resolveClipContent, buildClipIndex } from './clip-resolution';
import type { ChordEvent, Clip, Project, Section } from './types';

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

  const clipIndex = buildClipIndex(project);
  const totalBeats = slices.reduce((sum, s) => sum + s.lengthBeats, 0);
  const totalBars = slices.reduce((sum, s) => sum + s.lengthBars, 0);

  const nextSections: Section[] = slices.map((slice) => ({
    id: makeId('sec'),
    name: slice.repeatIndex > 0 ? `${slice.section.name} (${slice.repeatIndex + 1})` : slice.section.name,
    type: slice.section.type,
    startBar: slice.targetStartBar,
    lengthBars: slice.lengthBars,
  }));

  const nextChords: ChordEvent[] = [];
  for (const slice of slices) {
    for (const chord of project.chordTrack) {
      if (chord.startBeat >= slice.sourceStartBeat && chord.startBeat < slice.sourceEndBeat) {
        const offset = chord.startBeat - slice.sourceStartBeat;
        const duration = Math.min(chord.durationBeats, slice.lengthBeats - offset);
        if (duration > 0) {
          nextChords.push({
            ...chord,
            id: makeId('chord'),
            startBeat: slice.targetStartBeat + offset,
            durationBeats: duration,
          });
        }
      }
    }
  }

  const nextTracks = project.tracks.map((track) => {
    if (track.type === 'master' || track.type === 'bus') return track;
    const nextClips: Clip[] = [];
    for (const slice of slices) {
      for (const rawClip of track.clips) {
        const clip = resolveClipContent(project, rawClip, clipIndex);
        if (!clip) continue;
        if (clip.startBeat >= slice.sourceStartBeat && clip.startBeat < slice.sourceEndBeat) {
          const offset = clip.startBeat - slice.sourceStartBeat;
          const lengthBeats = Math.min(clip.lengthBeats, slice.lengthBeats - offset);
          if (!(lengthBeats > 0)) continue;
          const cloned: Clip = {
            ...clip,
            id: makeId('clip'),
            startBeat: slice.targetStartBeat + offset,
            lengthBeats,
            ...(clip.notes
              ? {
                  notes: clip.notes
                    .filter((n) => n.startBeat < lengthBeats)
                    .map((n) => ({
                      ...n,
                      id: makeId('note'),
                      durationBeats: Math.min(n.durationBeats, lengthBeats - n.startBeat),
                    })),
                }
              : {}),
            ...(clip.controlPoints
              ? {
                  controlPoints: clip.controlPoints
                    .filter((p) => p.beat <= lengthBeats)
                    .map((p) => ({ ...p, id: makeId('cc') })),
                }
              : {}),
            ...(clip.drumEvents
              ? { drumEvents: clip.drumEvents.map((d) => ({ ...d, id: makeId('drum') })) }
              : {}),
          };
          delete cloned.aliasOf;
          nextClips.push(cloned);
        }
      }
    }
    return { ...track, clips: nextClips };
  });

  return {
    ...project,
    lengthBars: totalBars,
    lengthBeats: totalBeats,
    sections: nextSections,
    chordTrack: nextChords,
    tracks: nextTracks,
  };
}
