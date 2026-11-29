import {
  clipContentOwnerId,
  midiClipNaturalPatternLength,
  type Clip,
  type Project,
} from '@cts/project-model';

/**
 * 「クリップの末尾まで繰り返す」がオンの配置（元クリップまたはリンク先）が 1 つでもあり、
 * すでにノートが入っている場合、その繰り返し周期（拍数）を返す。それ以外は null。
 */
export function repeatPatternLimitBeats(project: Project, clipId: string): number | null {
  const ownerId = clipContentOwnerId(project, clipId);
  if (!ownerId) return null;

  let owner: Clip | null = null;
  let hasLoopPlacement = false;
  for (const track of project.tracks) {
    for (const clip of track.clips) {
      if (clip.id === ownerId) owner = clip;
      if ((clip.id === ownerId || clip.aliasOf === ownerId) && clip.loop) {
        hasLoopPlacement = true;
      }
    }
  }

  if (!owner || owner.type !== 'midi' || !hasLoopPlacement) return null;
  const period = midiClipNaturalPatternLength(owner.notes ?? []);
  return period > 0 ? period : null;
}

function formatBeatLimit(beats: number): string {
  return Number.isInteger(beats) ? String(beats) : String(Number(beats.toFixed(2)));
}

/** 繰り返し範囲からはみ出すノートを断るときの初心者向けメッセージ。 */
export function repeatClipLimitRefusalMessage(limitBeats: number): string {
  return `「クリップの末尾まで繰り返す」がオンのクリップでは、元の繰り返し範囲（${formatBeatLimit(limitBeats)}拍まで）からはみ出す音は入れられません。範囲を広げたいときは、先に繰り返しをオフにしてください。`;
}

/**
 * 指定したノートが「クリップの末尾まで繰り返す」の元の繰り返し周期からはみ出すなら
 * 初心者向けの拒否理由を返す。問題なければ null。
 */
export function noteExceedsRepeatLimitReason(
  project: Project,
  clipId: string,
  startBeat: number,
  durationBeats: number,
): string | null {
  const limit = repeatPatternLimitBeats(project, clipId);
  if (limit === null) return null;
  if (startBeat >= limit || startBeat + durationBeats > limit) {
    return repeatClipLimitRefusalMessage(limit);
  }
  return null;
}
