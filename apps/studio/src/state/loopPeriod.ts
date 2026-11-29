import { clipContentOwnerId, midiClipNaturalPatternLength, PPQ, type NoteEvent, type Project } from '@cts/project-model';

const ticks = (beats: number): number => Math.round(beats * PPQ);

function beatsLabel(beats: number): string {
  return String(Number(beats.toFixed(2)));
}

/**
 * 「繰り返す」がオンで、すでに音があるクリップの繰り返しの長さ(拍)。
 * 空のクリップ・繰り返さないクリップは null(これまでどおり)。
 */
export function keptLoopPeriodBeats(project: Project, clipId: string): number | null {
  const ownerId = clipContentOwnerId(project, clipId);
  if (ownerId === null) return null;
  let notes: readonly NoteEvent[] | undefined;
  let loops = false;
  for (const track of project.tracks) {
    for (const clip of track.clips) {
      if (clipContentOwnerId(project, clip.id) !== ownerId) continue;
      if (clip.id === ownerId) notes = clip.notes;
      if (clip.loop) loops = true;
    }
  }
  if (!loops || !notes || notes.length === 0) return null;
  const period = midiClipNaturalPatternLength(notes);
  return period > 0 ? period : null;
}

/** 録音で、繰り返しの長さを超えた音を入れなかった・短くしたときのお知らせ。 */
export function loopPeriodTrimNotice(periodBeats: number): string {
  return `繰り返しの長さ(${beatsLabel(periodBeats)} 拍)を超えた音は入れませんでした。繰り返しを広げるには、先に『繰り返す』を切ってから録音してください。`;
}

/** ペンなどで音を足すとき、繰り返しの長さが変わるなら断る理由の文。変わらなければ null。 */
export function addNoteLoopProblem(
  project: Project,
  clipId: string,
  note: Pick<NoteEvent, 'startBeat' | 'durationBeats'>,
): string | null {
  const period = keptLoopPeriodBeats(project, clipId);
  if (period === null || ticks(note.startBeat + note.durationBeats) <= ticks(period)) return null;
  return `「繰り返す」がオンのクリップでは、繰り返しの長さ(${beatsLabel(period)} 拍)を超える音は足せません。繰り返しを広げるには、先に『繰り返す』を切ってください。`;
}
