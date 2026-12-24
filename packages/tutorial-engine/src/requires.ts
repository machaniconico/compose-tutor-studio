import {
  MAX_PROJECT_LENGTH_BARS,
  barToBeatAt,
  beatToBarPosition,
  beatsPerBar,
  buildClipIndex,
  compileMusicalTime,
  isLearningTrack,
  resolveClipContent,
  type LearningTrackRole,
  type Project,
} from '@cts/project-model';
import { resolvePredicateTracks } from './goals.js';
import type { TutorialLesson } from './types.js';

export type StepRequirement =
  | { type: 'hasTrackRole'; role: LearningTrackRole; trackName?: string }
  | { type: 'hasDrumClip' }
  | { type: 'minBars'; bars: number }
  | { type: 'minBeats'; beats: number }
  | { type: 'chordTrackMaxCount'; maxCount: number };

export interface PrerequisiteIssue {
  requirement: StepRequirement;
  message: string;
  fixKind: 'addTrack' | 'addDrumClip' | 'extendBars' | 'switchPractice';
}

export interface PrerequisiteCheckResult {
  ok: boolean;
  issues: PrerequisiteIssue[];
  canAutoFixInCurrentProject: boolean;
}

const roleNames: Record<LearningTrackRole, string> = {
  'learning.melody': 'メロディー',
  'learning.bass': 'ベース',
  'learning.chords': 'コード',
};

const beatTolerance = 1e-9;

export function requiredBarsForBeats(project: Project, beats: number): number {
  if (beats <= 0) return 0;
  if (!project.timeSignatureMap?.length || !project.tempoMap?.length) {
    return Math.ceil(beats / beatsPerBar(project.timeSignature));
  }

  const time = compileMusicalTime(project);
  const { bar } = beatToBarPosition(time, beats);
  const bars = Math.max(1, bar);
  return barToBeatAt(time, bars) + beatTolerance >= beats ? bars : bars + 1;
}

export function checkRequires(
  requires: readonly StepRequirement[] | undefined,
  project: Project,
): PrerequisiteCheckResult {
  const issues: PrerequisiteIssue[] = [];
  for (const requirement of requires ?? []) {
    switch (requirement.type) {
      case 'hasTrackRole': {
        const { role, trackName } = requirement;
        const found = trackName === undefined
          ? project.tracks.some(track => isLearningTrack(track, role))
          : resolvePredicateTracks(project, { trackRole: role, trackName }).length > 0;
        if (!found) issues.push({
          requirement,
          fixKind: 'addTrack',
          message: `「${trackName ?? roleNames[role]}」トラックがありません。追加してから始めましょう。`,
        });
        break;
      }
      case 'hasDrumClip': {
        const index = buildClipIndex(project);
        const found = project.tracks.some(track => track.type === 'drum' &&
          track.clips.some(clip => resolveClipContent(project, clip, index)?.type === 'drum'));
        if (!found) issues.push({
          requirement,
          fixKind: 'addDrumClip',
          message: 'リズムを入力する場所がありません。ドラムトラックにクリップを追加しましょう。',
        });
        break;
      }
      case 'minBars':
        if (project.lengthBars < requirement.bars) issues.push({
          requirement,
          fixKind: 'extendBars',
          message: `今の曲は${project.lengthBars}小節です。${requirement.bars}小節まで伸ばしましょう。`,
        });
        break;
      case 'minBeats': {
        if (project.lengthBeats + beatTolerance < requirement.beats) {
          const targetBars = Math.max(project.lengthBars + 1, requiredBarsForBeats(project, requirement.beats));
          if (targetBars > MAX_PROJECT_LENGTH_BARS) {
            issues.push({
              requirement,
              fixKind: 'switchPractice',
              message: `今の拍子では、上限の${MAX_PROJECT_LENGTH_BARS}小節まで伸ばしても、この練習に必要な長さに届きません。練習用の曲に切り替えましょう。`,
            });
          } else {
            issues.push({
              requirement,
              fixKind: 'extendBars',
              message: `今の曲は${project.lengthBars}小節です。${targetBars}小節まで伸ばしましょう。`,
            });
          }
        }
        break;
      }
      case 'chordTrackMaxCount':
        if (project.chordTrack.length > requirement.maxCount) issues.push({
          requirement,
          fixKind: 'switchPractice',
          message: 'すでにコードが入っています。今の曲を残して、練習用の曲に切り替えましょう。',
        });
        break;
    }
  }
  return {
    ok: issues.length === 0,
    issues,
    canAutoFixInCurrentProject: issues.every(issue => issue.fixKind !== 'switchPractice'),
  };
}

export function checkLessonRequires(
  lesson: TutorialLesson,
  stepIndex: number,
  project: Project,
): PrerequisiteCheckResult {
  return checkRequires(lesson.steps[stepIndex]?.requires, project);
}
