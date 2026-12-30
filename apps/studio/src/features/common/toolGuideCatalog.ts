import { buildClipIndex, findLearningTrack, resolveClipContent, type Project, type Track } from '@cts/project-model';
import { BASS_TRACK_NAME } from '../../state/accompanimentGeneration';
import type { EditorState, EditorView } from '../../state/store';

export type ToolContext = Pick<EditorState, 'activeView' | 'pianoRollMode' | 'pianoRollTool' | 'scaleSnap'>;

function guide(id: string, toolLabel: string, roleSummary: string, howToUse: string, shortcutHint = 'Space で再生・停止') {
  return { id, toolLabel, roleSummary, howToUse, shortcutHint };
}

const tools = {
  smart: guide('smart', 'スマート', '音を置いて動かせます。', '空きマスをダブルクリックで追加、ドラッグで移動。'),
  pencil: guide('pencil', '鉛筆', '音を一つずつ置けます。', '置きたい高さと位置のマスをクリックします。', 'Ctrl+Z で元に戻す'),
  eraser: guide('eraser', '消しゴム', '不要な音を消せます。', '消したい音をクリックします。', 'Ctrl+Z で元に戻す'),
  select: guide('select', '選択', '複数の音をまとめて動かせます。', '空いた所からドラッグして音を囲み、選んだ音を動かします。', 'Delete で選んだ音を削除'),
};

const views = {
  liveLoops: guide('liveLoops', 'ループ演奏', 'セルを組み合わせて演奏します。', '記録を終了し、全停止して曲に配置します。', '矢印で移動、F2 で設定'),
  score: guide('score', '五線譜ビュー', '音の高さと長さを楽譜で確認できます。', '音を直すときはピアノロールに戻ります。'),
  drums: guide('drums', 'ドラム', 'リズムを作ります。', '楽器の行でマスをクリック。もう一度押すと消えます。'),
  arranger: guide('arranger', 'アレンジャー', '曲の流れを組み立てます。', '音のまとまり（クリップ）をドラッグして並べます。'),
  automation: guide('automation', 'オートメーション', '曲の途中で音量などを変えられます。', 'レーンをクリックして点を置き、上下に動かします。'),
  tempoMap: guide('tempoMap', 'テンポマップ', '曲の速さや拍子を変えられます。', '変えたい位置で「再生位置にテンポを追加」を押します。'),
  comping: guide('comping', 'コンピング', '録音の良い部分をつなぎます。', '録音したテイクを聴き比べ、使いたい範囲を選びます。'),
};

export function resolveActiveToolGuide({ activeView, pianoRollMode, pianoRollTool, scaleSnap }: ToolContext) {
  if (activeView !== 'pianoRoll') return views[activeView];
  if (pianoRollMode === 'score') return views.score;
  const tool = tools[pianoRollTool];
  return scaleSnap
    ? { ...tool, howToUse: tool.howToUse + 'スケールスナップONで音階に合います。' }
    : tool;
}

const generatedBassName = new RegExp(`^${BASS_TRACK_NAME}(?: [1-9][0-9]*)?$`);

export function countParts(project: Project) {
  const index = buildClipIndex(project);
  const countNotes = (track?: Track) =>
    track?.clips.reduce((sum, clip) =>
      sum + (resolveClipContent(project, clip, index)?.notes?.length ?? 0), 0) ?? 0;
  const bass = project.tracks.filter(track => track.role === 'learning.bass'
    || (track.type === 'instrument' && track.role === 'general' && generatedBassName.test(track.name)))
    .reduce((total, track) => total + countNotes(track), 0);
  const drums = project.tracks.filter(track => track.type === 'drum').reduce(
    (total, track) => total + track.clips.reduce((sum, clip) =>
      sum + (resolveClipContent(project, clip, index)?.drumEvents?.length ?? 0), 0), 0);
  return { drums, bass, melody: countNotes(findLearningTrack(project, 'Melody')) };
}

export type NextStepAdvice = {
  summary: string;
  actionLabel: string;
  targetView?: EditorView;
  openAssistant?: boolean;
  aiQuestion: string;
};

export function resolveNextStepAdvice(project: Project, activeView: EditorView): NextStepAdvice {
  if (!project.chordTrack.length) return {
    summary: '上のコード欄で「最初のコードを選ぶ」を押して、曲の響きを決めましょう。',
    actionLabel: 'コードを置く',
    aiQuestion: '今のキーで最初のコードを選ぶコツを教えて',
  };
  const { drums, bass, melody } = countParts(project);
  if (!drums) return {
    summary: activeView === 'drums' ? 'キックの行で最初のマスを押してみましょう。' : 'ドラムでリズムをつけましょう。',
    actionLabel: 'ドラムを開く', targetView: 'drums',
    aiQuestion: '今のコードに合うドラムの作り方を教えて',
  };
  if (!bass) return {
    summary: '低いベース音でリズムとコードをつなぎましょう。',
    actionLabel: '自動伴奏を開く', openAssistant: true,
    aiQuestion: 'ドラムとコードに合うベースの入れ方を教えて',
  };
  if (!melody) return {
    summary: 'Melody でスケールスナップを使い、短いメロディを置きましょう。',
    actionLabel: 'ピアノロールを開く', targetView: 'pianoRoll',
    aiQuestion: 'スケールスナップを使って伴奏に合うメロディを作るコツを教えて',
  };
  if (!project.sections.length) return {
    summary: 'アレンジャーの「セクションを追加」で、サビなどの区切りを作りましょう。',
    actionLabel: 'アレンジャーを開く', targetView: 'arranger',
    aiQuestion: '曲をセクションに分けてサビを際立たせる方法を教えて',
  };
  return {
    summary: activeView === 'automation' ? '音量の変化を通して聴き、仕上がったら書き出しましょう。' : 'ミキサーで音量を整え、曲の途中で変えたい音量を調整してから書き出しましょう。',
    actionLabel: 'オートメーションを開く', targetView: 'automation',
    aiQuestion: '書き出す前に音量のバランスを確認する方法を教えて',
  };
}
