import { normalizeSearch } from '../tutorial/glossary';

export { getCommandDisabledReason, type CommandAvailabilityContext } from './commandAvailability';

export type QuickCommandCategory = 'view' | 'action' | 'settings' | 'help';

export const QUICK_COMMAND_CATEGORY_LABEL: Readonly<Record<QuickCommandCategory, string>> = {
  view: '画面・タブ',
  action: '制作・操作',
  settings: '表示・設定',
  help: 'ヘルプ・学習',
};

export type QuickCommandId =
  | 'view:pianoRoll'
  | 'view:drums'
  | 'view:arranger'
  | 'view:automation'
  | 'view:tempoMap'
  | 'view:comping'
  | 'view:score'
  | 'view:controllerLane'
  | 'panel:spectrum'
  | 'panel:llmCoach'
  | 'action:humToMelody'
  | 'panel:inspector'
  | 'panel:assistant'
  | 'panel:tutorial'
  | 'action:togglePlayback'
  | 'action:returnToStart'
  | 'action:toggleLoop'
  | 'action:toggleMetronome'
  | 'action:undo'
  | 'action:redo'
  | 'action:save'
  | 'action:applyProgression'
  | 'action:generateBass'
  | 'settings:toggleDensity'
  | 'settings:toggleLeftPanel'
  | 'settings:toggleRightPanel'
  | 'help:shortcuts'
  | 'help:guide';

export type QuickCommand = Readonly<{
  id: QuickCommandId;
  title: string;
  description: string;
  category: QuickCommandCategory;
  keywords: readonly string[];
  shortcut?: string;
}>;

const c = (
  id: QuickCommandId,
  title: string,
  description: string,
  category: QuickCommandCategory,
  kw: string,
  shortcut?: string,
): QuickCommand => {
  const keywords = kw.split(' ');
  return shortcut ? { id, title, description, category, keywords, shortcut } : { id, title, description, category, keywords };
};

export const STUDIO_COMMANDS: readonly QuickCommand[] = [
  c('view:pianoRoll', 'ピアノロールを開く', 'メロディやコードの音符を編集します。', 'view', 'piano roll ぴあのろーる ノート メロディ 打ち込み'),
  c('view:drums', 'ドラム画面を開く', '16ステップでリズムを打ち込みます。', 'view', 'drum どらむ リズム ビート ステップ'),
  c('view:arranger', 'アレンジ画面を開く', 'セクションやクリップ構成を編集します。', 'view', 'arranger あれんじ 構成 セクション クリップ 波形'),
  c('view:automation', 'オートメーションを開く', '音量・パン・明るさの変化を描きます。', 'view', 'automation おーとめーしょん フェード カーブ だんだん大きく だんだん小さく フェードイン フェードアウト フィルター変化'),
  c('view:tempoMap', 'テンポ / 拍子を開く', '曲の長さや途中のテンポ・拍子を設定します。', 'view', 'tempo bpm てんぽ 拍子 曲の長さ 小節数 だんだん速く だんだん遅く リタルダンド 変拍子'),
  c('view:comping', 'テイク編集を開く', '録音した複数テイクをつなぎ合わせます。', 'view', 'take comp ていく コンピング 録音'),
  c('view:score', '五線譜（楽譜ビュー）を開く', 'メロディやコードを五線譜で確認し、MusicXMLで書き出します。', 'view', 'score sheet musicxml ごせんふ がくふ 楽譜 譜面 音符 書き出し 印刷'),
  c('view:controllerLane', 'ベロシティ / 表現レーンを開く', '音の強弱（ベロシティ）やペダル・ピッチベンドを調整します。', 'view', 'velocity cc controller sustain pitchbend べろしてぃ 強弱 音の強さ ペダル サステイン ビブラート 抑揚'),
  c('panel:spectrum', '周波数・音割れメーターを開く', 'ミキサーで低音〜高音のバランスや音割れ（LUFS/ピーク）を確認します。', 'view', 'spectrum meter lufs eq analyzer すぺくとらむ 周波数 音割れ こもり 耳が痛い バランス ラウドネス 音圧'),
  c('panel:llmCoach', 'AI作曲コーチに相談する', '曲の改善ポイントや次の一手をコーチに診断してもらいます。', 'view', 'ai llm coach そうだん 診断 アドバイス 行き詰まった どうすれば 改善 添削'),
  c('panel:inspector', 'インスペクターを開く', '選択中のトラック・コード・ノートの詳細を表示します。', 'view', 'inspector いんすぺくたー 詳細 スウィング グルーヴ はねる シャッフル クオンタイズ コード変更'),
  c('panel:assistant', 'アシスタント（作曲コーチ）を開く', 'コーチ提案や伴奏・ベース自動生成を使います。', 'view', 'assistant coach こーち あしすたんと 自動生成 伴奏 鼻歌'),
  c('panel:tutorial', 'チュートリアルを開く', '段階式レッスンや理論クイズで学びます。', 'help', 'tutorial lesson ちゅーとりある れっすん 学習 コース'),
  c('action:humToMelody', '鼻歌からメロディを作る', 'マイクに鼻歌を録音してMIDIメロディへ変換します。', 'action', 'hum singing voice mic はなうた 鼻歌 歌う マイク 音声変換 メロディ作成 口ずさむ'),
  c('action:togglePlayback', '再生 / 停止', '現在の位置から再生または停止します。', 'action', 'play stop さいせい ていし 聴く', 'Space'),
  c('action:returnToStart', '再生位置を先頭へ戻す', '再生を止めて 1 小節目へ戻ります。', 'action', 'start rewind せんとう 頭出し', 'Ctrl+Enter'),
  c('action:toggleLoop', 'ループ再生を切替', 'くり返し再生をオン / オフします。', 'action', 'loop るーぷ くり返し', 'Ctrl+Shift+L'),
  c('action:toggleMetronome', 'メトロノームを切替', 'クリック音をオン / オフします。', 'action', 'metronome click めとろのーむ クリック', 'Ctrl+Shift+M'),
  c('action:undo', '元に戻す（Undo）', '直前の編集を 1 つ取り消します。', 'action', 'undo もどす 取り消し', 'Ctrl+Z'),
  c('action:redo', 'やり直す（Redo）', '取り消した編集をやり直します。', 'action', 'redo やりなおす', 'Ctrl+Shift+Z'),
  c('action:save', 'プロジェクトを保存', '現在の曲をローカルへ保存します。', 'action', 'save ほぞん セーブ', 'Ctrl+S'),
  c('action:applyProgression', '定番コード進行（I–V–vi–IV）を置く', '定番の 4 小節コード進行を配置します。', 'action', 'chord progression こーど 定番 テンプレート'),
  c('action:generateBass', 'コードに合わせてベースを自動生成', 'ルート音からベースラインを作成します。', 'action', 'bass べーす 自動生成 ルート'),
  c('settings:toggleDensity', 'かんたん表示 / 標準表示を切替', '初心者向け表示と標準表示を切り替えます。', 'settings', 'simple standard かんたん ひょうじゅん 初心者'),
  c('settings:toggleLeftPanel', 'トラック一覧をたたむ / 開く', '左パネルを折りたたんで画面を広げます。', 'settings', 'left panel track とらっく 左パネル', 'Ctrl+['),
  c('settings:toggleRightPanel', '右パネルをたたむ / 開く', '右パネルを折りたたんで画面を広げます。', 'settings', 'right panel みぎぱねる たたむ', 'Ctrl+]'),
  c('help:shortcuts', 'キーボードショートカット一覧を開く', '使えるショートカットキーを確認します。', 'help', 'shortcut key しょーとかっと ヘルプ F6 Shift+F6 エリア移動', '?'),
  c('help:guide', '初回ガイド（3分スタート）を開く', 'はじめての曲づくりガイドを表示します。', 'help', 'guide onboarding がいど 使い方'),
];

/**
 * Pure Japanese/English substring search with prefix/title boost.
 * Empty query returns all commands in default curated order.
 */
export function searchCommands(
  query: string,
  commands: readonly QuickCommand[] = STUDIO_COMMANDS,
): QuickCommand[] {
  const q = normalizeSearch(query);
  if (q === '') return [...commands];

  const scored: { cmd: QuickCommand; score: number }[] = [];
  for (const cmd of commands) {
    const normTitle = normalizeSearch(cmd.title);
    const normDesc = normalizeSearch(cmd.description);
    let score = 0;
    if (normTitle === q) score = 100;
    else if (normTitle.startsWith(q)) score = 80;
    else if (normTitle.includes(q)) score = 60;
    else if (cmd.keywords.some((kw) => normalizeSearch(kw).startsWith(q))) score = 50;
    else if (cmd.keywords.some((kw) => normalizeSearch(kw).includes(q))) score = 40;
    else if (normDesc.includes(q)) score = 20;

    if (score > 0) scored.push({ cmd, score });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.map((entry) => entry.cmd);
}
