/**
 * glossary — 用語集データと検索の純粋関数。
 * 各語は初心者向けの説明・カテゴリ・このアプリでの使いどころヒントを持つ。
 */

export type GlossaryCategory = 'basics' | 'theory' | 'editing' | 'mixing' | 'recording';

export const GLOSSARY_CATEGORIES: readonly Readonly<{
  id: GlossaryCategory;
  label: string;
}>[] = [
  { id: 'basics', label: 'きほん' },
  { id: 'theory', label: 'コード・理論' },
  { id: 'editing', label: '編集・リズム' },
  { id: 'mixing', label: 'ミックス・音づくり' },
  { id: 'recording', label: '録音・書き出し' },
];

export interface GlossaryEntry {
  id: string;
  /** 表示名(日本語) */
  label: string;
  /** ひらがなの読み(検索用) */
  reading: string;
  /** 英字の呼び名・別名(検索用) */
  aliases: string[];
  description: string;
  category: GlossaryCategory;
  /** このアプリ内でどこから使えるかの短い案内（任意） */
  tip?: string;
}

const e = (
  id: string,
  label: string,
  reading: string,
  aliases: string,
  description: string,
  category: GlossaryCategory,
  tip?: string,
): GlossaryEntry => {
  const list = aliases.split('|');
  return tip ? { id, label, reading, aliases: list, description, category, tip } : { id, label, reading, aliases: list, description, category };
};

export const GLOSSARY: readonly GlossaryEntry[] = [
  e('beat', '拍', 'はく', 'beat',
    '曲の中で「いち、に、さん、し」と数える一定の刻みです。', 'basics'),
  e('bar', '小節', 'しょうせつ', 'bar|measure',
    '拍をいくつかまとめた区切りです。4拍で1小節の曲が多いです。', 'basics'),
  e('bpm', 'BPM', 'びーぴーえむ', 'bpm|tempo|テンポ',
    '曲の速さです。数字が大きいほど速くなります。曲の途中で速さを変えたいときは、テンポマップを使います。', 'basics',
    '上部バーの BPM 欄やタップで調整できます。'),
  e('time-signature', '拍子', 'ひょうし', 'time signature|meter',
    '1小節に何拍あるかを表す決まりです。', 'basics',
    '「テンポ / 拍子」タブで変更できます。'),
  e('key', 'キー', 'きー', 'key|調',
    '曲の中心になる音と、よく使う音のグループです。', 'theory',
    '上部バーのキーや「±」移調から変更できます。'),
  e('scale', 'スケール', 'すけーる', 'scale|音階',
    '音を高さの順に並べた、曲に合う音のグループです。', 'theory',
    'ピアノロールのスケールガイドで色分け表示できます。'),
  e('chord', 'コード', 'こーど', 'chord|和音',
    '2つ以上の音を同時に鳴らした響きです。', 'theory'),
  e('chord-progression', 'コード進行', 'こーどしんこう', 'chord progression|progression',
    'コードを順番に並べたものです。曲の流れを作ります。', 'theory',
    'コードトラックからテンプレート試聴・配置ができます。'),
  e('diatonic', 'ダイアトニック', 'だいあとにっく', 'diatonic',
    'キーの音だけで作れるコードのことです。まず安心して使えます。', 'theory'),
  e('tonic', 'トニック', 'とにっく', 'tonic|T',
    '曲の中心で、いちばん落ち着くコードです。', 'theory'),
  e('subdominant', 'サブドミナント', 'さぶどみなんと', 'subdominant|SD',
    '少し動きを出して、次へ進みたくなるコードです。', 'theory'),
  e('dominant', 'ドミナント', 'どみなんと', 'dominant|D',
    '「ホームに戻りたい」と感じさせる、緊張が強いコードです。', 'theory'),
  e('degree', '度数', 'どすう', 'degree|scale degree',
    'スケールの中で何番目の音かを表す数字です。', 'theory'),
  e('passing-tone', '経過音', 'けいかおん', 'passing tone',
    'コードの音と音をなめらかにつなぐ、通り道の音です。', 'theory'),
  e('approach-tone', 'アプローチ音', 'あぷろーちおん', 'approach tone',
    '目標の音のすぐ隣から入ることで、狙った音を引き立てる音です。', 'theory'),
  e('tension', 'テンション', 'てんしょん', 'tension|extension',
    'コードに足す、おしゃれな響きの音です。', 'theory'),
  e('blue-note', 'ブルーノート', 'ぶるーのーと', 'blue note',
    'ブルースらしい切ない響きを出す、少し低めの音です。', 'theory'),
  e('borrowed-chord', '借用和音', 'しゃくようわおん', 'borrowed chord|modal interchange',
    '同じ主音の別のキーからコードを借りて、雰囲気を変える方法です。', 'theory'),
  e('secondary-dominant', 'セカンダリドミナント', 'せかんだりーどみなんと', 'secondary dominant',
    '次のコードへ強く進みたくさせる、特別なコードです。', 'theory'),
  e('voice-leading', 'ボイスリーディング', 'ぼいすりーでぃんぐ', 'voice leading',
    'コードを切り替えるとき、音をなるべく近くに動かす考え方です。', 'theory'),
  e('melody', 'メロディ', 'めろでぃ', 'melody|旋律',
    '歌えるような、曲の主役になる音の流れです。', 'basics'),
  e('rhythm', 'リズム', 'りずむ', 'rhythm',
    '音の長さと並べ方で作る、曲のノリです。', 'basics'),
  e('velocity', 'ベロシティ', 'べろしてぃ', 'velocity|強さ',
    '音の強さです。大きいほどはっきり鳴ります。0〜127の数字で表します。', 'editing',
    'ピアノロール下部の強さレーンで調整できます。'),
  e('loop', 'ループ', 'るーぷ', 'loop',
    '同じ部分をくり返して再生することです。', 'basics',
    '上部「ループ」やルーラーのドラッグで範囲を選べます。'),
  e('metronome', 'メトロノーム', 'めとろのーむ', 'metronome|クリック|click',
    '一定のテンポで「カチッ」と拍を刻んでくれるガイド音です。リズムを合わせたいときに使います。', 'basics',
    '上部「メトロノーム」（Ctrl+Shift+M）で切替できます。'),
  e('clip', 'クリップ', 'くりっぷ', 'clip|リージョン',
    'トラックの上に置く、音のかたまりです。移動やコピーができます。', 'editing'),
  e('track', 'トラック', 'とらっく', 'track|パート',
    '楽器ひとつ分の演奏や録音の入れ物です。音量やパンをトラックごとに調整できます。', 'basics'),
  e('section', 'セクション', 'せくしょん', 'section|パート|構成',
    'イントロ、Aメロ、サビなど、曲の大きな区切りです。アレンジャーで並べます。', 'editing',
    '「アレンジ」タブで複製・入替・ループができます。'),
  e('arrangement', 'アレンジ', 'あれんじ', 'arrangement|arrange',
    '楽器の組み合わせや音の厚みを考えて、曲を仕上げる作業です。', 'editing'),
  e('quantize', 'クオンタイズ', 'くおんたいず', 'quantize|格子揃え',
    'ずれて入力された音のタイミングを、いちばん近い拍やグリッドの線に自動でそろえる機能です。', 'editing',
    'ピアノロールで音を選んで「クオンタイズ」を押します。'),
  e('swing', 'スウィング', 'すうぃんぐ', 'swing|ハネ|シャッフル',
    '裏拍のタイミングを少し後ろへずらし、跳ねるようなノリを作る設定です。', 'editing',
    'インスペクターの「ノリ（グルーヴ）」で調整できます。'),
  e('humanize', 'ヒューマナイズ', 'ひゅーまないず', 'humanize|ゆらぎ',
    'タイミングや強さにわずかなゆらぎを足して、人が演奏したような自然な表情を出す機能です。', 'editing',
    'ピアノロールの「ゆらぎ…」から適用できます。'),
  e('step-input', 'ステップ入力', 'すてっぷにゅうりょく', 'step input',
    '再生を止めたまま、1音ずつ順番に音符を置いていく入力方法です。速いフレーズも落ち着いて作れます。', 'editing',
    'ピアノロールの「ステップ入力」から使えます。'),
  e('mixing', 'ミックス', 'みっくす', 'mix|mixing|ミキシング',
    '各トラックの音量などを整えて、聞きやすくまとめる作業です。', 'mixing'),
  e('volume', '音量', 'おんりょう', 'volume|gain|フェーダー',
    '音の大きさです。ミキサーのフェーダーで調整します。', 'mixing',
    'スライダーをダブルクリックで既定値へ戻せます。'),
  e('pan', 'パン', 'ぱん', 'pan|定位',
    '音を左右どちらに寄せるかの設定です。', 'mixing',
    'スライダーをダブルクリックで中央へ戻せます。'),
  e('mute-solo', 'ミュート・ソロ', 'みゅーと・そろ', 'mute|solo|消音',
    'ミュート（M）はそのトラックだけ音を消し、ソロ（S）はそのトラックだけを聴く機能です。', 'mixing'),
  e('eq', 'EQ', 'いーきゅー', 'eq|equalizer|イコライザー',
    '低音・中音・高音を、それぞれ強めたり弱めたりして音色を整える機能です。', 'mixing'),
  e('compressor', 'コンプレッサー', 'こんぷれっさー', 'compressor|コンプ',
    '大きい音を自動で少しおさえて、音量の差をそろえる機能です。', 'mixing'),
  e('reverb', 'リバーブ', 'りばーぶ', 'reverb|残響',
    '広い部屋で鳴っているような響きを足す効果です。', 'mixing'),
  e('delay', 'ディレイ', 'でぃれい', 'delay|やまびこ',
    'やまびこのように、音を少し遅れて繰り返す効果です。', 'mixing'),
  e('filter', 'フィルター', 'ふぃるたー', 'filter',
    '高い音をやわらかくして、音色を丸くする機能です。「明るさ」のつまみで調整します。', 'mixing'),
  e('channel-preset', '音づくりプリセット', 'おとづくりぷりせっと', 'preset|プリセット|channel preset',
    'ボーカルや鍵盤など楽器ごとに相性の良いエフェクト設定を、1クリックでまとめて適用できるひな型です。', 'mixing',
    'ミキサーの「プリセットから選ぶ…」から試せます。'),
  e('automation', 'オートメーション', 'おーとめーしょん', 'automation',
    '時間にそって、音量などの設定を自動で動かす機能です。Read のときは描いた動きを再生し、Bypass のときは動きを止めて今の値のまま鳴らします(描いた点は消えません)。', 'mixing'),
  e('midi', 'MIDI', 'みでぃ', 'midi',
    '音そのものでなく、「どの音を、いつ、どれだけ強く」という演奏の情報です。', 'recording'),
  e('export', '書き出し', 'かきだし', 'export|bounce|レンダリング',
    '作った曲をMIDIやWAVのファイルとして保存して、他の場所で聴けるようにすることです。', 'recording',
    '上部「書き出し」から WAV・MIDI・ステムZIP を出力できます。'),
  e('wav', 'WAV', 'うぁぶ', 'wav|wave|オーディオ',
    '音を実際に鳴らせる形で保存した、劣化の少ないファイルです。', 'recording'),
  e('stem-export', 'ステム書き出し', 'すてむかきだし', 'stem|ステム|zip',
    'トラックごとに分かれた WAV ファイルをまとめて書き出す方法です。別のソフトでミックスしたいときに使います。', 'recording'),
  e('vocal-cut', 'ボーカル軽減', 'ぼーかるけいげん', 'vocal cut|カラオケ|karaoke',
    'ステレオ音源の中央にある歌声を目立ちにくくし、練習やカラオケ用の伴奏を作る機能です。', 'recording',
    '上部「カラオケ」やオーディオトラック設定から使えます。'),
  e('dynamics', 'ダイナミクス', 'だいなみくす', 'dynamics',
    '曲の中の音の大きい小さいの変化です。', 'mixing'),
  e('send', 'センド', 'せんど', 'send|送り',
    'トラックの音の一部を、バスへ分けて送る仕組みです。送る量で、バスにかける効果の深さを変えられます。', 'mixing'),
  e('bus', 'バス', 'ばす', 'bus|リターン|return',
    'いくつかのトラックの音を集めて、まとめて処理する通り道です。リバーブなどの効果をひとつ置いて、複数のトラックで共有できます。', 'mixing'),
  e('pre-post-fader', 'フェーダー前・後', 'ふぇーだーまえ・ご', 'pre fader|post fader|プリ|ポスト',
    'センドで音を取り出す位置です。フェーダー前は音量を下げても送り量が変わらず、フェーダー後は音量に合わせて送り量も変わります。', 'mixing'),
  e('tempo-map', 'テンポマップ', 'てんぽまっぷ', 'tempo map|テンポ変化',
    '曲の途中でテンポや拍子を変えるための、位置と値の一覧です。', 'editing'),
  e('sustain-pedal', 'サステインペダル', 'さすていんぺだる', 'sustain|CC64|ダンパーペダル|ペダル',
    '鍵盤から指を離しても音を響かせ続ける機能です。ピアノの伴奏をなめらかにつなげたいときに使います。', 'editing',
    'ピアノロール下部の「表現レーン」から「ペダル (CC64)」を選んで描けます。'),
  e('pitch-bend', 'ピッチベンド', 'ぴっちべんど', 'pitch bend|ベンド|チョーキング',
    '鳴っている音の高さをなめらかに上下させる表現です。ギターのチョーキングやシンセリードのニュアンスづくりに使います。', 'editing',
    'ピアノロール下部の「表現レーン」から「ピッチベンド」を選んで描けます。'),
  e('modulation', 'モジュレーション', 'もじゅれーしょん', 'modulation|CC1|ビブラート|モジュレーションホイール',
    '音の高さを細かく揺らしてビブラートを加える表現です。伸ばす音に表情をつけたいときに使います。', 'editing',
    'ピアノロール下部の「表現レーン」から「ビブラート (CC1)」を選んで描けます。'),
  e('expression', 'エクスプレッション', 'えくすぷれっしょん', 'expression|CC11|抑揚|表情',
    'フレーズの強弱や抑揚をなめらかにコントロールする仕組みです。トラック全体の音量とは別に、演奏の表情をつけられます。', 'editing',
    'ピアノロール下部の「表現レーン」から「表情 (CC11)」を選んで描けます。'),
  e('sidechain', 'サイドチェイン', 'さいどちぇいん', 'sidechain|ダッキング|ducking',
    'キックなど別トラックの音が鳴る瞬間だけ、ベースやパッドの音量を自動で下げて低音をすっきりさせる手法です。', 'mixing'),
  e('track-freeze', 'トラックフリーズ', 'とらっくふりーず', 'freeze|フリーズ',
    '重い音源やエフェクトをかけたトラックを一時的に音声データへ変換し、再生時のパソコン負荷を軽くする機能です。', 'mixing'),
  e('sampler', 'サンプラー', 'さんぷらー', 'sampler|サンプリング',
    '録音したり取り込んだ音声素材を、鍵盤の高さに合わせて音程を変えながら楽器として演奏できる音源です。', 'recording'),
  e('musicxml', 'MusicXML', 'みゅーじっくえっくすえむえる', 'musicxml|楽譜|五線譜|score',
    '楽譜ソフト同士で五線譜データを受け渡しするための標準形式です。', 'recording'),
];

/** かな・全角を揃え、小文字化する(カタカナ→ひらがな、NFKC、空白除去)。 */
export function normalizeSearch(text: string): string {
  const folded = text.normalize('NFKC').toLowerCase();
  let out = '';
  for (const ch of folded) {
    const code = ch.charCodeAt(0);
    // カタカナ(ァ-ヶ)をひらがなへ
    out += code >= 0x30a1 && code <= 0x30f6 ? String.fromCharCode(code - 0x60) : ch;
  }
  return out.replace(/\s+/g, '');
}

/** ひらがな・カタカナ・英字を正規化して部分一致検索する。空クエリはカテゴリ内全件。 */
export function searchGlossary(
  query: string,
  entries: readonly GlossaryEntry[] = GLOSSARY,
  category?: GlossaryCategory | 'all',
): GlossaryEntry[] {
  const scoped =
    category && category !== 'all'
      ? entries.filter((entry) => entry.category === category)
      : entries;
  const q = normalizeSearch(query);
  if (q === '') return [...scoped];
  return scoped.filter((entry) =>
    [entry.label, entry.reading, ...entry.aliases].some((name) => normalizeSearch(name).includes(q)),
  );
}

export function findGlossaryEntry(id: string): GlossaryEntry | undefined {
  return GLOSSARY.find((entry) => entry.id === id);
}

/** 本文を分割した 1 片。文字列は地の文、オブジェクトは用語。 */
export type GlossarySegment = string | { id: string; text: string };

/** 本文では別の意味でも使う語。レッスンのスネアの音「パン」を定位の説明にしないため自動で包まない。 */
const NOT_AUTO_LINKED = new Set(['pan']);

function scriptOf(ch: string | undefined): 'kana' | 'kanji' | 'latin' | null {
  if (ch === undefined) return null;
  if (/[\u30a1-\u30fa\u30fc]/.test(ch)) return 'kana';
  if (/\p{Script=Han}/u.test(ch)) return 'kanji';
  if (/[0-9A-Za-z]/.test(ch)) return 'latin';
  return null;
}

/** 別の単語の一部(「キーボード」の「キー」、「グループ」の「ループ」など)ではないか。 */
function standsAlone(text: string, start: number, end: number): boolean {
  return (
    scriptOf(text[start - 1]) !== scriptOf(text[start]) &&
    scriptOf(text[end]) !== scriptOf(text[end - 1])
  );
}

/**
 * 本文から用語集の語を見つけて分割する。長い語を優先し(「コード進行」は「コード」より先)、
 * 同じ語は最初の 1 回だけ用語にする(タブ移動の止まる所を増やしすぎないため)。
 */
export function segmentGlossaryText(
  text: string,
  entries: readonly GlossaryEntry[] = GLOSSARY,
): GlossarySegment[] {
  const byLength = entries
    .filter((entry) => !NOT_AUTO_LINKED.has(entry.id))
    .sort((a, b) => b.label.length - a.label.length);
  const seen = new Set<string>();
  const segments: GlossarySegment[] = [];
  let plainStart = 0;
  let i = 0;
  while (i < text.length) {
    const hit = byLength.find(
      (entry) => text.startsWith(entry.label, i) && standsAlone(text, i, i + entry.label.length),
    );
    if (!hit) {
      i += 1;
      continue;
    }
    const end = i + hit.label.length;
    if (!seen.has(hit.id)) {
      seen.add(hit.id);
      if (i > plainStart) segments.push(text.slice(plainStart, i));
      segments.push({ id: hit.id, text: hit.label });
      plainStart = end;
    }
    i = end;
  }
  if (plainStart < text.length) segments.push(text.slice(plainStart));
  return segments;
}
