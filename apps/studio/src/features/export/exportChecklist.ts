// 書き出し前チェックリスト。Project データを静的に評価する純粋関数のみを置く。

import {
  beatTick, realizeChordTrack,
  MAX_PERSISTED_EFFECTIVE_SCHEDULE_EVENTS,
  preflightScheduleEventBudget,
  validateProject,
  type Clip,
  type EffectConfig,
  type ExportRange,
  type Project,
  type Track,
} from '@cts/project-model';
import { countCompTrackSound } from '../../audio/compTrackSound';

export type ExportChecklistLevel = 'ok' | 'warning';

export type ExportChecklistItemId =
  | 'reverb'
  | 'volume'
  | 'mutedTracks'
  | 'sections'
  | 'emptyTracks'
  | 'clipLinks'
  | 'midiComp'
  | 'exportRange';

export type ExportChecklistItem = Readonly<{
  id: ExportChecklistItemId;
  level: ExportChecklistLevel;
  title: string;
  advice: string;
}>;

/** チェック項目の固定順序（UI とテストで共有）。 */
export const EXPORT_CHECKLIST_ITEM_IDS: readonly ExportChecklistItemId[] = [
  'reverb',
  'volume',
  'mutedTracks',
  'sections',
  'emptyTracks',
  'clipLinks',
];

/** reverb の mix がこの値を超えたら「リバーブ過多」の注意にする。 */
export const REVERB_MIX_WARNING_THRESHOLD = 0.6;

/** フェーダー上限 2.0 に対して、この値以上を「最大付近」とみなす。 */
export const VOLUME_NEAR_MAX_THRESHOLD = 1.8;

/** マスター以外で「最大付近」のトラックがこの本数以上なら注意にする。 */
export const LOUD_TRACK_COUNT_FOR_WARNING = 2;

const DEFAULT_REVERB_MIX = 0.25;

const SOUND_TRACK_TYPES: ReadonlySet<Track['type']> = new Set([
  'instrument',
  'drum',
  'audio',
]);

/** 6つの基本項目に、選択中の部分書き出しの注意を必要に応じて追加する。 */
export function evaluateExportChecklist(
  project: Project,
  context: Readonly<{ range?: ExportRange }> = {},
): ExportChecklistItem[] {
  const compCounts = countCompTrackSound(project);
  const items = [
    checkReverb(project),
    checkVolumeBalance(project),
    checkMutedTracks(project, compCounts),
    checkSections(project),
    checkEmptyTracks(project, compCounts),
    checkClipLinksAndAssets(project),
  ];
  if (project.midiTakeFolders.length) items.push({
    id: 'midiComp', level: 'warning', title: 'MIDIの書き出し',
    advice: 'テイクの仕上がりをMIDIに入れるには、先に通常のクリップに戻してください',
  });
  const { range } = context;
  if (range && (range.startTick > 0 || range.endTick < beatTick(project.lengthBeats))) {
    items.push({
      id: 'exportRange',
      level: 'warning',
      title: '書き出す範囲',
      advice: 'MIDIとWAVはループ範囲だけを書き出します。ステムZIPも同じ範囲です。曲全体を共有するなら「曲全体」を選びましょう。',
    });
  }
  return items;
}

export function hasExportChecklistWarnings(
  items: readonly ExportChecklistItem[],
): boolean {
  return items.some((item) => item.level === 'warning');
}

export function countExportChecklistWarnings(
  items: readonly ExportChecklistItem[],
): number {
  return items.filter((item) => item.level === 'warning').length;
}

function checkReverb(project: Project): ExportChecklistItem {
  const title = 'リバーブの深さ';
  const deepTracks = project.tracks.filter((track) =>
    track.effects.some(
      (effect) =>
        effect.type === 'reverb'
        && effect.enabled
        && reverbMixOf(effect) > REVERB_MIX_WARNING_THRESHOLD,
    ),
  );

  if (deepTracks.length === 0) {
    return {
      id: 'reverb',
      level: 'ok',
      title,
      advice: 'リバーブはほどよい深さです。',
    };
  }

  return {
    id: 'reverb',
    level: 'warning',
    title: 'リバーブ過多',
    advice:
      `${joinTrackNames(deepTracks)}のリバーブがかなり深めです。`
      + 'リバーブが深すぎると音がぼやけます。'
      + 'ミキサーでリバーブのミックスを少し下げると、メロディの輪郭がはっきり聞こえます。',
  };
}

function checkVolumeBalance(project: Project): ExportChecklistItem {
  const title = '音量バランス';
  const master = project.tracks.find((track) => track.type === 'master');
  const masterLoud =
    master !== undefined && master.volume >= VOLUME_NEAR_MAX_THRESHOLD;
  const loudTracks = project.tracks.filter(
    (track) =>
      track.type !== 'master' && track.volume >= VOLUME_NEAR_MAX_THRESHOLD,
  );
  const manyLoudTracks = loudTracks.length >= LOUD_TRACK_COUNT_FOR_WARNING;

  if (!masterLoud && !manyLoudTracks) {
    return {
      id: 'volume',
      level: 'ok',
      title,
      advice: '音量は音割れの心配が少ない範囲に収まっています。',
    };
  }

  const subjects: string[] = [];
  if (masterLoud) subjects.push('マスターの音量');
  if (manyLoudTracks) subjects.push(`${loudTracks.length}本のトラックの音量`);

  return {
    id: 'volume',
    level: 'warning',
    title,
    advice:
      `${subjects.join('と')}が上限の近くまで上がっています。`
      + '音量を上げすぎると音割れ（クリッピング）が起きて、書き出したファイルにノイズが入ることがあります。'
      + 'マスターは 1.0 あたりを目安にして、各トラックのバランスで音量を整えましょう。',
  };
}

function checkMutedTracks(project: Project, compCounts: ReadonlyMap<string, number>): ExportChecklistItem {
  const title = 'ミュート中のトラック';
  const mutedWithContent = soundTracks(project).filter(
    (track) => track.mute && trackHasContent(track, project, compCounts.get(track.id)),
  );

  if (mutedWithContent.length === 0) {
    return {
      id: 'mutedTracks',
      level: 'ok',
      title,
      advice: 'ミュートで音が消えたままになるトラックはありません。',
    };
  }

  return {
    id: 'mutedTracks',
    level: 'warning',
    title,
    advice:
      `${joinTrackNames(mutedWithContent)}がミュートされたままです。`
      + 'ミュート中のトラックの音は曲全体の書き出しに入りません。'
      + '鳴らしたいトラックなら、ミュートを解除してから書き出しましょう。',
  };
}

function checkSections(project: Project): ExportChecklistItem {
  const title = '曲の構成（セクション）';

  if (project.sections.length === 0) {
    return {
      id: 'sections',
      level: 'warning',
      title,
      advice:
        'セクション（イントロやサビなどの区切り）がまだ設定されていません。'
        + 'アレンジ画面でセクションを追加すると、曲の流れを見直しやすくなります。',
    };
  }

  const hasUnnamed = project.sections.some(
    (section) => section.name.trim().length === 0,
  );
  if (hasUnnamed) {
    return {
      id: 'sections',
      level: 'warning',
      title,
      advice:
        '名前のないセクションがあります。'
        + '「Aメロ」「サビ」のような名前を付けると、構成を把握しやすくなります。',
    };
  }

  return {
    id: 'sections',
    level: 'ok',
    title,
    advice: 'セクションが設定されていて、曲の構成がわかる状態です。',
  };
}

function checkEmptyTracks(project: Project, compCounts: ReadonlyMap<string, number>): ExportChecklistItem {
  const title = '空のトラック';
  const emptyTracks = soundTracks(project).filter(
    (track) => !trackHasContent(track, project, compCounts.get(track.id)),
  );

  if (emptyTracks.length === 0) {
    return {
      id: 'emptyTracks',
      level: 'ok',
      title,
      advice: 'すべてのトラックに音が入っています。',
    };
  }

  return {
    id: 'emptyTracks',
    level: 'warning',
    title,
    advice:
      `${joinTrackNames(emptyTracks)}にはまだ音が入っていません。`
      + '使わないトラックは整理しておくと、曲全体の見通しがよくなります。',
  };
}

function checkClipLinksAndAssets(project: Project): ExportChecklistItem {
  const title = 'クリップ・音声素材の状態';
  const problems: string[] = [];

  const unresolvedAssets = project.audioAssets.filter(
    (asset) => asset.availability !== 'ready',
  );
  if (unresolvedAssets.length > 0) {
    problems.push(`未解決の音声素材が${unresolvedAssets.length}件あります。`);
  }

  const budget = preflightScheduleEventBudget(project, {
    limit: MAX_PERSISTED_EFFECTIVE_SCHEDULE_EVENTS,
    projection: 'resolved-stored',
  });
  if (!budget.ok) {
    problems.push('ノートやコピーの総数が上限を超えています。');
  }

  const validation = validateProject(project);
  if (validation.errors.length > 0) {
    problems.push('プロジェクトの整合性チェックで問題が見つかりました。');
  }

  if (problems.length === 0) {
    return {
      id: 'clipLinks',
      level: 'ok',
      title,
      advice: 'すべてのクリップと音声素材が正しく書き出せる状態です。',
    };
  }

  return {
    id: 'clipLinks',
    level: 'warning',
    title,
    advice:
      `${problems.join(' ')}`
      + '書き出しに失敗したり無音になったりする場合があります。設定や素材を確認しましょう。',
  };
}

function reverbMixOf(effect: EffectConfig): number {
  const value = effect.params?.['mix'];
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : DEFAULT_REVERB_MIX;
}

function soundTracks(project: Project): Track[] {
  return project.tracks.filter((track) => SOUND_TRACK_TYPES.has(track.type));
}

function clipById(project: Project): Map<string, Clip> {
  const map = new Map<string, Clip>();
  for (const track of project.tracks) {
    for (const clip of track.clips) map.set(clip.id, clip);
  }
  return map;
}

function trackHasContent(track: Track, project: Project, scheduledCount?: number): boolean {
  if (scheduledCount !== undefined && scheduledCount > 0) return true;
  if (scheduledCount === undefined && track.role === 'learning.chords' && realizeChordTrack(project)?.notes.length) return true;
  if (project.audioTakeFolders.some((folder) => folder.trackId === track.id && folder.takes.length > 0)) {
    return true;
  }
  const index = clipById(project);
  return track.clips.some((clip) => {
    if (clip.type === 'audio' && typeof clip.audioAssetId === 'string') return true;
    if (scheduledCount !== undefined) return false;
    const source = clip.aliasOf ? index.get(clip.aliasOf) ?? clip : clip;
    if ((source.notes?.length ?? 0) > 0) return true;
    if ((source.drumEvents?.length ?? 0) > 0) return true;
    return false;
  });
}

function joinTrackNames(tracks: readonly Track[]): string {
  return tracks.map((track) => `「${displayTrackName(track)}」`).join('、');
}

function displayTrackName(track: Track): string {
  if (track.type === 'master') return 'マスター';
  const name = track.name.trim();
  return name.length > 0 ? name : '名前のないトラック';
}
