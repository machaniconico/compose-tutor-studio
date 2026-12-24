// Feedback generator — explains ProjectPredicate results in beginner-friendly Japanese.
// Pure functions only; no side effects.

import {
  buildClipIndex,
  resolveClipContent,
  type DrumLane,
  type Project,
  type SectionType,
} from '@cts/project-model';
import { bestNoteTrack, evaluateProjectPredicate, pitchCoverage, resolvePredicateTracks } from './goals.js';
import type { GoalContext, ProjectPredicate, TheoryLevel, TrackRef, TutorialLessonStep } from './types.js';

export function resolveStepExplanation(step: TutorialLessonStep, level: TheoryLevel): string {
  return step.explanationByLevel?.[level]?.trim() || step.explanation;
}

export function resolveStepInstruction(step: TutorialLessonStep, simpleMode: boolean): string {
  return (simpleMode ? step.shortInstruction?.trim() : undefined) || step.instruction;
}

export type PredicateGrade = 'success' | 'close' | 'needs_work';

export interface PredicateFeedback {
  /** Whether the predicate is fully satisfied at this moment. */
  satisfied: boolean;
  /** Three-stage grade: success / close / needs_work. */
  grade: PredicateGrade;
  /** Japanese: what happened (always a complete sentence). */
  reason: string;
  /** Japanese: concrete next action (empty string when satisfied). */
  nextAction: string;
}

const DRUM_LANE_LABELS: Record<DrumLane, string> = {
  kick: 'キック',
  snare: 'スネア',
  closedHat: 'クローズドハイハット',
  openHat: 'オープンハイハット',
  clap: 'クラップ',
  perc: 'パーカッション',
};

const SECTION_TYPE_LABELS: Record<SectionType, string> = {
  intro: 'イントロ',
  verse: 'Aメロ',
  preChorus: 'Bメロ',
  chorus: 'サビ',
  bridge: 'ブリッジ',
  outro: 'アウトロ',
};

/**
 * Explain whether a ProjectPredicate is satisfied for the given project.
 * Returns beginner-friendly Japanese text for grade, reason, and nextAction.
 */
export function explainPredicate(
  predicate: ProjectPredicate,
  project: Project,
): PredicateFeedback {
  if (predicate.type === 'pitchClassesPresent') {
    return explainPitchClasses(predicate, project);
  }
  if (predicate.type === 'noteCountAtLeast') {
    return explainNoteCountAtLeast(predicate, predicate.value, project);
  }
  const satisfied = evaluateProjectPredicate(predicate, project);

  switch (predicate.type) {
    case 'chordCountAtLeast':
      return explainChordCountAtLeast(predicate.value, project.chordTrack.length, satisfied);

    case 'progressionEquals':
      return explainProgressionEquals(predicate.symbols, project, satisfied);

    case 'drumLaneActive':
      return explainDrumLaneActive(predicate.lane, predicate.minSteps, project, satisfied);

    case 'hasSection':
      return explainHasSection(predicate.sectionType, project.sections.length, satisfied);

    case 'bpmInRange':
      return explainBpmInRange(predicate.min, predicate.max, project.bpm, satisfied);

    case 'trackVolumeInRange':
      return explainTrackVolumeInRange(
        predicate,
        predicate.min,
        predicate.max,
        project,
        satisfied,
      );
  }
}

function explainChordCountAtLeast(
  required: number,
  current: number,
  satisfied: boolean,
): PredicateFeedback {
  if (satisfied) {
    return {
      satisfied: true,
      grade: 'success',
      reason: `コードが${current}個置かれています（目標: ${required}個以上）。ばっちりです！`,
      nextAction: '',
    };
  }
  const remaining = Math.max(1, required - current);
  if (current > 0) {
    return {
      satisfied: false,
      grade: 'close',
      reason: `いまコードが${current}個あります。あと${remaining}個で目標の${required}個に届きます。`,
      nextAction: `コードトラックでコードをあと${remaining}個追加しましょう。`,
    };
  }
  return {
    satisfied: false,
    grade: 'needs_work',
    reason: 'まだコードが1つも置かれていません。',
    nextAction: `コードトラックでコードを${required}個以上置いてみましょう。`,
  };
}

function explainProgressionEquals(
  expected: readonly string[],
  project: Project,
  satisfied: boolean,
): PredicateFeedback {
  const targetText = expected.join(' → ');
  if (satisfied) {
    return {
      satisfied: true,
      grade: 'success',
      reason: `コード進行が目標の「${targetText}」になっています。いい響きです！`,
      nextAction: '',
    };
  }
  const actual = project.chordTrack
    .slice()
    .sort((a, b) => a.startBeat - b.startBeat)
    .map((c) => c.symbol);

  if (actual.length === 0) {
    return {
      satisfied: false,
      grade: 'needs_work',
      reason: 'コードトラックにまだコードがありません。',
      nextAction: `コードトラックに「${targetText}」の順でコードを並べてみましょう。`,
    };
  }

  let matched = 0;
  for (let i = 0; i < Math.min(actual.length, expected.length); i += 1) {
    if (actual[i] === expected[i]) matched += 1;
  }

  if (actual.length > expected.length) {
    return {
      satisfied: false,
      grade: matched > 0 ? 'close' : 'needs_work',
      reason: `コードが目標より${actual.length - expected.length}個多いです。`,
      nextAction: `「${targetText}」の順になるように、余分なコードを消しましょう。`,
    };
  }

  if (matched > 0) {
    return {
      satisfied: false,
      grade: 'close',
      reason: `いまの進行は「${actual.join(' → ')}」です（${expected.length}個中${matched}個一致）。`,
      nextAction: `目標の「${targetText}」になるように順番やコード名を整えましょう。`,
    };
  }

  return {
    satisfied: false,
    grade: 'needs_work',
    reason: `いまの進行は「${actual.join(' → ')}」で、目標の「${targetText}」と異なっています。`,
    nextAction: `コードトラックを「${targetText}」の並びに変えてみましょう。`,
  };
}

function explainDrumLaneActive(
  lane: DrumLane,
  minSteps: number,
  project: Project,
  satisfied: boolean,
): PredicateFeedback {
  const laneLabel = DRUM_LANE_LABELS[lane];
  if (satisfied) {
    return {
      satisfied: true,
      grade: 'success',
      reason: `${laneLabel}の打点が十分に置かれています（目標: ${minSteps}個以上）。リズムができました！`,
      nextAction: '',
    };
  }

  const clipIndex = buildClipIndex(project);
  let maxCount = 0;
  for (const track of project.tracks) {
    if (track.type !== 'drum') continue;
    let activeStepCount = 0;
    for (const clip of track.clips) {
      const effectiveClip = resolveClipContent(project, clip, clipIndex);
      if (!effectiveClip?.drumEvents) continue;
      activeStepCount += effectiveClip.drumEvents.filter((e) => e.lane === lane).length;
    }
    if (activeStepCount > maxCount) maxCount = activeStepCount;
  }

  if (maxCount > 0) {
    const remaining = Math.max(1, minSteps - maxCount);
    return {
      satisfied: false,
      grade: 'close',
      reason: `${laneLabel}にいま${maxCount}個置かれています。あと${remaining}個で目標に届きます。`,
      nextAction: `ドラム画面で${laneLabel}のマス目をあと${remaining}個クリックして足しましょう。`,
    };
  }

  return {
    satisfied: false,
    grade: 'needs_work',
    reason: `${laneLabel}の打点がまだ1つも置かれていません。`,
    nextAction: `ドラム画面を開き、${laneLabel}の行を${minSteps}個以上クリックしてみましょう。`,
  };
}

const PITCH_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

function explainPitchClasses(
  predicate: Extract<ProjectPredicate, { type: 'pitchClassesPresent' }>,
  project: Project,
): PredicateFeedback {
  const { track, matched, missing, extra, remaining, satisfied } = pitchCoverage(predicate, project);
  const names = (values: number[]) => values.map(pc => PITCH_NAMES[pc]).join('、');
  const other = extra.length ? `いまは ${names(extra)} が入っています。` : '';
  if (satisfied) {
    return {
      satisfied,
      grade: 'success',
      reason: `「${track}」に目標の音がすべてそろいました！${other}`,
      nextAction: '',
    };
  }
  const target = track ?? predicate.trackName;
  const reason = track === undefined ? `「${target}」トラックがありません。` : '';
  const need = missing.length ? `${names(missing)} が足りません。` : `あと${remaining}音必要です。`;
  const action = missing.length
    ? `${names(missing)} の行に音を置きましょう。`
    : `あと${remaining}音追加しましょう。`;
  return {
    satisfied,
    grade: matched > 0 ? 'close' : 'needs_work',
    reason: reason + other + need,
    nextAction: (track === undefined ? `「${target}」トラックを追加して、` : '') +
      `ピアノロールで「${target}」を選び、${action}`,
  };
}

function explainNoteCountAtLeast(
  ref: TrackRef,
  required: number,
  project: Project,
): PredicateFeedback {
  const best = bestNoteTrack(project, ref);
  const trackName = best?.name ?? ref.trackName;
  if (best && best.count >= required) {
    return {
      satisfied: true,
      grade: 'success',
      reason: `「${trackName}」トラックに目標（${required}音以上）のノートが入っています。すばらしいです！`,
      nextAction: '',
    };
  }

  if (!best) {
    return {
      satisfied: false,
      grade: 'needs_work',
      reason: `「${trackName}」という名前のトラックが見つかりません。`,
      nextAction: `トラック一覧で「${trackName}」トラックを用意してノートを入れてみましょう。`,
    };
  }

  const bestCount = best.count;
  if (bestCount > 0) {
    const remaining = Math.max(1, required - bestCount);
    return {
      satisfied: false,
      grade: 'close',
      reason: `「${trackName}」トラックにいま${bestCount}音入っています。あと${remaining}音で目標です。`,
      nextAction: `ピアノロールで「${trackName}」トラックにノートをあと${remaining}音足しましょう。`,
    };
  }

  return {
    satisfied: false,
    grade: 'needs_work',
    reason: `「${trackName}」トラックにまだノートが入っていません。`,
    nextAction: `ピアノロールで「${trackName}」トラックを選び、ノートを${required}音以上置いてみましょう。`,
  };
}

function explainHasSection(
  sectionType: SectionType,
  sectionCount: number,
  satisfied: boolean,
): PredicateFeedback {
  const label = SECTION_TYPE_LABELS[sectionType];
  if (satisfied) {
    return {
      satisfied: true,
      grade: 'success',
      reason: `「${label}」セクションが曲に追加されています。構成が見やすくなりました！`,
      nextAction: '',
    };
  }
  if (sectionCount > 0) {
    return {
      satisfied: false,
      grade: 'close',
      reason: `セクションはありますが、「${label}」種類のセクションがまだありません。`,
      nextAction: `アレンジ画面でセクションを追加するか、種類を「${label}」に変更しましょう。`,
    };
  }
  return {
    satisfied: false,
    grade: 'needs_work',
    reason: `まだ「${label}」セクションがありません。`,
    nextAction: `アレンジ画面で「＋ セクションを追加」を押し、種類を「${label}」にしてみましょう。`,
  };
}

function explainBpmInRange(
  min: number,
  max: number,
  currentBpm: number,
  satisfied: boolean,
): PredicateFeedback {
  if (satisfied) {
    return {
      satisfied: true,
      grade: 'success',
      reason: `テンポが ${currentBpm} BPM で目標範囲（${min}〜${max} BPM）に入っています。ちょうどよい速さです！`,
      nextAction: '',
    };
  }
  const margin = Math.max(10, Math.round((max - min) * 0.2));
  const near = currentBpm >= min - margin && currentBpm <= max + margin;
  const direction = currentBpm < min ? '速く' : 'ゆっくりに';
  return {
    satisfied: false,
    grade: near ? 'close' : 'needs_work',
    reason: `いまのテンポは ${currentBpm} BPM です（目標: ${min}〜${max} BPM）。`,
    nextAction: `上部バーの BPM をもう少し${direction}して、${min}〜${max} の範囲に合わせましょう。`,
  };
}

function explainTrackVolumeInRange(
  ref: TrackRef,
  min: number,
  max: number,
  project: Project,
  satisfied: boolean,
): PredicateFeedback {
  const tracks = resolvePredicateTracks(project, ref);
  const track = tracks.find((t) => t.volume >= min && t.volume <= max) ?? tracks[0];
  const trackName = track?.name ?? ref.trackName;
  if (satisfied) {
    return {
      satisfied: true,
      grade: 'success',
      reason: `「${trackName}」トラックの音量が目標範囲に入っています。バランスよく聴こえます！`,
      nextAction: '',
    };
  }
  if (!track) {
    return {
      satisfied: false,
      grade: 'needs_work',
      reason: `「${trackName}」という名前のトラックが見つかりません。`,
      nextAction: `トラック一覧で「${trackName}」トラックを確認してください。`,
    };
  }
  const near = Math.abs(track.volume - min) <= 0.25 || Math.abs(track.volume - max) <= 0.25;
  const direction = track.volume < min ? '上げ' : '下げ';
  return {
    satisfied: false,
    grade: near ? 'close' : 'needs_work',
    reason: `「${trackName}」トラックのいまの音量は ${track.volume.toFixed(2)} です（目標: ${min.toFixed(2)}〜${max.toFixed(2)}）。`,
    nextAction: `ミキサーで「${trackName}」トラックの音量を少し${direction}てみましょう。`,
  };
}

export interface StepStatus extends PredicateFeedback {
  kind: TutorialLessonStep['goal']['kind'];
  progress?: { current: number; required: number };
}

export function explainGoal(step: TutorialLessonStep, project: Project, ctx: GoalContext): StepStatus {
  const { goal } = step;
  if (goal.kind === 'project') {
    return { kind: goal.kind, ...explainPredicate(goal.predicate, project) };
  }
  if (goal.kind === 'exercise') {
    const tried = ctx.exerciseAttempts >= 1;
    return {
      kind: goal.kind,
      satisfied: false,
      grade: tried ? 'close' : 'needs_work',
      reason: tried ? `回答はこれまでに${ctx.exerciseAttempts}回です。` : 'まだ答えを送っていません。',
      nextAction: tried ? '問題を読み直して、もう一度答えてみましょう。' : '下の問題に答えてみましょう。',
    };
  }

  const required = goal.count ?? 1;
  const current = Math.min(required, Math.max(0, ctx.eventCount || 0));
  const satisfied = current >= required;
  const missed = ctx.lastMismatch?.stepId === step.id && ctx.lastMismatch.source === 'event';
  const count = `目標の${required}回のうち、${current}回できました。`;
  return {
    kind: goal.kind,
    progress: { current, required },
    satisfied,
    grade: satisfied ? 'success' : current > 0 || missed ? 'close' : 'needs_work',
    reason: missed && !satisfied ? `直前の操作は条件と違いました。${count}` : count,
    nextAction: satisfied ? '' : `「やること」を確認して、あと${required - current}回試しましょう。`,
  };
}
