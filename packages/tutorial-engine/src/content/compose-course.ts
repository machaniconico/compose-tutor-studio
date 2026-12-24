// COMPOSE_COURSE — practical composition lessons (Japanese UI)
// 5 lessons × 3-6 steps each

import type { Course, TutorialLesson, TutorialLessonStep } from '../types.js';

export const COMPOSE_COURSE: Course = {
  id: 'compose',
  title: '作曲実践',
  description:
    '8小節の曲を完成させるための実践的なレッスンです。コード進行、ドラム、ベース、メロディ、仕上げを順番に学びます。',
  lessonIds: [
    'compose-1',
    'compose-2',
    'compose-3',
    'compose-4',
    'compose-5',
  ],
};

type Practice = Pick<TutorialLessonStep, 'requires' | 'demo'>;

const progression = ['C', 'G', 'Am', 'F'];

function chordPractice(symbols: string[]): Practice {
  return {
    requires: [{ type: 'minBars', bars: symbols.length }],
    demo: { kind: 'chords', symbols, summary: `1小節目から1小節ずつ順に ${symbols.join(' → ')} を設定します。` },
  };
}

// The grid displays positions starting at 1, while DrumEvent uses zero-based indices.
function drumPractice(lane: 'kick' | 'snare' | 'closedHat', positions: number[], summary: string): Practice {
  return {
    requires: [{ type: 'hasDrumClip' }],
    demo: {
      kind: 'drumPattern',
      summary,
      steps: positions.map(position => ({ lane, stepIndex: position - 1 })),
    },
  };
}

function notePractice(trackRole: 'learning.bass' | 'learning.melody', pitches: number[], summary: string): Practice {
  const trackName = trackRole === 'learning.bass' ? 'Bass' : 'Melody';
  const durationBeats = trackRole === 'learning.bass' ? 4 : 2;
  return {
    requires: [
      { type: 'hasTrackRole', role: trackRole, trackName },
      { type: 'minBars', bars: Math.ceil(pitches.length * durationBeats / 4) },
    ],
    demo: {
      kind: 'notes',
      trackRole,
      summary,
      notes: pitches.map((pitch, i) => ({ pitch, startBeat: i * durationBeats, durationBeats })),
    },
  };
}

// ─── Lesson 1: 8小節のコード進行を作る ──────────────────────────────────────

export const COMPOSE_LESSON_1: TutorialLesson = {
  id: 'compose-1',
  courseId: 'compose',
  level: 'compose',
  schemaVersion: 1,
  title: '8小節のコード進行を作る',
  description:
    '定番の4コード進行を2回繰り返して、8小節のコード進行を完成させましょう。',
  steps: [
    {
      id: 'compose-1-s1',
      ...chordPractice(['C']),
      title: '最初のコードを置こう',
      instruction:
        'コードトラックの1小節目に「C」コードを追加してください。',
      shortInstruction: 'コードトラックの1小節目に C を置きましょう。',
      explanationByLevel: {
        beginner: 'C はド・ミ・ソが一緒に鳴る響きです。この響きを曲の出発点にしましょう。',
        standard: 'Cメジャーの主和音は C です。曲の最初に置くと、調の中心を示せます。',
        advanced: '冒頭の C の響きを覚えておくと、進行の途中で C に戻らずに先へ進む効果を聴き取りやすくなります。',
      },
      explanation:
        'まずは「C（ド・ミ・ソ）」からスタートです。Cメジャーコードはキーの中心で、もっとも安定した響きを持ちます。曲の始まりにぴったりです。',
      goal: {
        kind: 'event',
        eventType: 'chord.added',
        count: 1,
        match: { chordSymbol: 'C' },
      },
      hints: [
        'コードトラックの1小節目をクリックして、コードパレットから「C」を選びましょう。',
        'まず最初の1つだけ置けば次のステップへ進めます。',
      ],
    },
    {
      id: 'compose-1-s2',
      ...chordPractice(progression),
      title: '4コード進行を完成させよう',
      instruction:
        'コードトラックに C → G → Am → F の順で4つのコードを置いてください（各1小節）。',
      shortInstruction: '1〜4小節目に C → G → Am → F を1小節ずつ並べましょう。',
      explanationByLevel: {
        beginner: '最初のド・ミ・ソから、少しずつ響きが変わります。4つ数えるたびに次の響きへ進みましょう。',
        standard: 'Cメジャーでは I → V → vi → IV の進行です。コードが一定の間隔で変わるので、拍を追いやすくなります。',
        advanced: 'G から C への解決を予想させて Am に進むと、偽終止に似た意外性が生まれます。G のシが Am のドへ進む動きにも注目しましょう。',
      },
      explanation:
        'C-G-Am-F（I-V-vi-IV）は世界中の名曲で使われている黄金の進行です。明るさ(C)→動き(G)→しっとり感(Am)→温かさ(F)という流れが、聴く人に親しみやすい感情を生みます。',
      goal: {
        kind: 'project',
        predicate: {
          type: 'progressionEquals',
          symbols: ['C', 'G', 'Am', 'F'],
        },
      },
      hints: [
        'C → G → Am → F の順に4つのコードを1小節ずつ置きましょう。',
        '1小節は4拍です。コードの長さを4拍に合わせましょう。',
      ],
    },
    {
      id: 'compose-1-s3',
      ...chordPractice([...progression, ...progression]),
      title: '8小節に拡張しよう',
      instruction:
        'C-G-Am-F をもう1回繰り返して、合計8つのコードを配置してください。',
      shortInstruction: '5〜8小節目にも C → G → Am → F を並べましょう。',
      explanationByLevel: {
        beginner: '前半と同じ順で音が変わると、次に来る響きを予想しながら聴けます。',
        standard: '4小節のコード進行を2回繰り返すと、8小節のまとまりができます。',
        advanced: '後半も和声をそろえると、メロディの音域やリズムだけを変えたときに、その変化が際立ちます。',
      },
      explanation:
        '同じ進行を繰り返すことで8小節の土台ができます。繰り返しは聴きやすさの基本です。後でAセクション(1〜4小節)とBセクション(5〜8小節)に展開するときのベースになります。',
      goal: {
        kind: 'project',
        predicate: { type: 'chordCountAtLeast', value: 8 },
      },
      hints: [
        '5〜8小節目にも同じ C → G → Am → F を繰り返して置きましょう。',
        'コードをコピー&ペーストできると便利です。',
      ],
    },
    {
      id: 'compose-1-s4',
      title: '進行を再生して確認しよう',
      instruction:
        'トランスポートを再生して、8小節のコード進行を通して聴いてみましょう。',
      shortInstruction: '再生ボタンを押して8小節を通して聴きましょう。',
      explanationByLevel: {
        beginner: '4小節目の終わりで、最初の響きがもう一度聞こえてくるのを待ってみましょう。',
        standard: '4小節目の F から5小節目の C へ戻るところが、進行の繰り返しの境目です。',
        advanced: 'F と C にはドが共通しています。ドを保ったままファがミへ下がる動きを意識すると、IV から I への滑らかなつながりが分かります。',
      },
      explanation:
        'C-G-Am-F の進行は2回繰り返すと自然にループします。「あ、どこかで聴いたことがある」という感覚は、この進行が普遍的に心地よいからです。',
      goal: { kind: 'event', eventType: 'transport.played', count: 1 },
      hints: [
        'スペースキーで再生できます。',
        'ループ再生をオンにすると繰り返し聴けます。',
      ],
    },
    {
      id: 'compose-1-s5',
      title: '進行クイズ',
      instruction: '下の問題に答えてください。',
      shortInstruction: '次のコードへ進む力を持つドミナントを選びましょう。',
      explanationByLevel: {
        beginner: '最初の響きに戻りたくなるのは、どの響きを聴いたときでしょうか。',
        standard: '調の第5音を根音とする和音は、主和音へ向かうドミナントの代表です。',
        advanced: '和音の機能を考えるときは、実際の行き先と、導音が主音へ半音上がろうとする力を分けて考えましょう。',
      },
      explanation:
        'コード進行の役割を理解すると、次にドラムやベースを加えるときに迷いにくくなります。',
      goal: { kind: 'exercise' },
      hints: ['C-G-Am-F の各コードの機能を思い出してみましょう。'],
      exercise: {
        kind: 'multipleChoice',
        question:
          'C-G-Am-F（I-V-vi-IV）の中で「ドミナント」機能を持つコードはどれですか？',
        choices: ['C（I）', 'G（V）', 'Am（vi）', 'F（IV）'],
        correctIndex: 1,
        explanation:
          'GコードはCメジャーのV度で、ドミナント機能を持ちます。Cへの解決感を生み出し、進行に推進力を与えます。',
      },
    },
  ],
};

// ─── Lesson 2: ドラムでリズムの土台を作る ────────────────────────────────────

export const COMPOSE_LESSON_2: TutorialLesson = {
  id: 'compose-2',
  courseId: 'compose',
  level: 'compose',
  schemaVersion: 1,
  title: 'ドラムでリズムの土台を作る',
  description:
    'キック・スネア・ハイハットを使った基本的なドラムパターンを作り、曲のリズムの土台を作りましょう。',
  steps: [
    {
      id: 'compose-2-s1',
      ...drumPractice('kick', [1, 9], '1拍目と3拍目にキックを置きます。'),
      title: 'キックを置こう',
      instruction:
        'ドラムトラックのステップシーケンサーで、1拍目と3拍目（ステップ1と9）にキックを入れてください。',
      shortInstruction: 'キックの1番目と9番目のマスをオンにしましょう。',
      explanationByLevel: {
        beginner: '「いち、に、さん、し」と数えたときの「いち」と「さん」に低いドンという音が鳴ります。',
        standard: '1小節を16等分したグリッドでは、4マスで1拍です。1拍目と3拍目のキックがリズムの軸になります。',
        advanced: '小節の頭と中間にキックを置くと、2拍単位のまとまりができます。ベースの出だしを合わせる目印にもなります。',
      },
      explanation:
        'キック（バスドラム）は曲の重心です。1拍目と3拍目に置くと「ドン・ドン」というシンプルで安定したグルーヴが生まれます。ポップスやロックの基本パターンです。',
      goal: {
        kind: 'project',
        predicate: { type: 'drumLaneActive', lane: 'kick', minSteps: 2 },
      },
      hints: [
        '16ステップのシーケンサーで、1番目と9番目のボタンをオンにしましょう。',
        'キック（kick）の行を探してください。',
      ],
    },
    {
      id: 'compose-2-s2',
      ...drumPractice('snare', [5, 13], '2拍目と4拍目にスネアを置きます。'),
      title: 'スネアを加えよう',
      instruction:
        '2拍目と4拍目（ステップ5と13）にスネアを入れてください。',
      shortInstruction: 'スネアの5番目と13番目のマスをオンにしましょう。',
      explanationByLevel: {
        beginner: '低いドンと高めのタンが交互に鳴り、手拍子を入れる場所が分かりやすくなります。',
        standard: '4拍子の2拍目と4拍目をスネアで強調するリズムをバックビートと呼びます。',
        advanced: '2拍目と4拍目はどちらも拍の頭です。拍と拍の中間に入る8分音符の裏とは位置が違います。',
      },
      explanation:
        'スネアは「裏拍」に置くのが基本です。キック(1・3拍)とスネア(2・4拍)が組み合わさって、ポップス・ロックの定番リズムが完成します。このパターンを「バックビート」と呼びます。',
      goal: {
        kind: 'project',
        predicate: { type: 'drumLaneActive', lane: 'snare', minSteps: 2 },
      },
      hints: [
        'スネア（snare）の行のステップ5と13をオンにしましょう。',
        'キックとスネアが交互に鳴る感じになればOKです。',
      ],
    },
    {
      id: 'compose-2-s3',
      ...drumPractice('closedHat', [1, 3, 5, 7, 9, 11, 13, 15], 'クローズドハイハットを8分音符で8回刻みます。'),
      title: 'ハイハットで細かさを加えよう',
      instruction:
        '8分音符のハイハットを入れてください（2ステップごと：1,3,5,7,9,11,13,15）。',
      shortInstruction: 'クローズドハイハットの1〜15番目の奇数のマスをオンにしましょう。',
      explanationByLevel: {
        beginner: '最初のマスから一つおきに入れると、ドンとタンの間にも細かい音が聞こえます。',
        standard: '16分音符のグリッドで2マスごとに置くと、1拍に2回、1小節に8回の8分音符になります。',
        advanced: '拍の頭とその裏でハイハットの強さを変えると、同じテンポでも拍の輪郭や前に進む感じが変わります。',
      },
      explanation:
        'ハイハット（クローズ）を8分音符で刻むと、リズムに細かさとノリが加わります。「タカタカタカタカ」という感じで、ドラムパターンにスピード感が生まれます。',
      goal: {
        kind: 'project',
        predicate: {
          type: 'drumLaneActive',
          lane: 'closedHat',
          minSteps: 4,
        },
      },
      hints: [
        'closedHat の行で、奇数番号のステップ（1,3,5,7,9,11,13,15）をオンにしましょう。',
        '全部で8つのステップをオンにします。',
      ],
    },
    {
      id: 'compose-2-s4',
      title: 'ドラムパターンを再生しよう',
      instruction:
        'トランスポートを再生して、作ったドラムパターンを確認しましょう。',
      shortInstruction: '再生してドラムの3つの音を聴き分けましょう。',
      explanationByLevel: {
        beginner: '低いドン、はっきりしたタン、細かいチッという音を一つずつ追ってみましょう。',
        standard: 'キックとスネアが交互に拍を示し、その間をハイハットの8分音符が埋めます。',
        advanced: 'ハイハットだけを耳で追い、キックやスネアと重なる位置でも刻みが均等に聞こえるか確認しましょう。',
      },
      explanation:
        'キック+スネア+ハイハットが揃うと、基本的なビートが完成します。コードトラックと一緒に鳴らしてみると、曲らしさがぐっと増します。',
      goal: { kind: 'event', eventType: 'transport.played', count: 1 },
      hints: [
        'スペースキーで再生できます。',
        'コードトラックもオンにして一緒に聴いてみましょう。',
      ],
    },
    {
      id: 'compose-2-s5',
      title: 'ドラムのリズムクイズ',
      instruction: '下の問題に答えてください。',
      shortInstruction: 'バックビートでスネアを鳴らす拍を選びましょう。',
      explanationByLevel: {
        beginner: '「ドン、タン、ドン、タン」と口に出して、タンが何番目か数えてみましょう。',
        standard: '4拍子のバックビートでは、1拍目と3拍目のキックにスネアが応えます。',
        advanced: 'バックビートを保つと、キックの位置を変えてもリズムの基準が残ります。手拍子を重ねる位置を考えてみましょう。',
      },
      explanation:
        'ドラムの各パーツの役割を理解すると、より効果的なリズムアレンジができるようになります。',
      goal: { kind: 'exercise' },
      hints: ['スネアは「裏拍」に置くのが基本です。'],
      exercise: {
        kind: 'multipleChoice',
        question: '4/4拍子の「バックビート」でスネアを置く拍はどれですか？',
        choices: [
          '1拍目と3拍目',
          '2拍目と4拍目',
          '1拍目と2拍目',
          '3拍目と4拍目',
        ],
        correctIndex: 1,
        explanation:
          'バックビートでは、スネアを2拍目と4拍目（裏拍）に置きます。キックの1・3拍目と交互になることで、安定したグルーヴが生まれます。',
      },
    },
  ],
};

// ─── Lesson 3: コードに合うベースを作る ──────────────────────────────────────

export const COMPOSE_LESSON_3: TutorialLesson = {
  id: 'compose-3',
  courseId: 'compose',
  level: 'compose',
  schemaVersion: 1,
  title: 'コードに合うベースを作る',
  description:
    'コードのルート音を中心にベースラインを作り、リズムと和声の架け橋を作りましょう。',
  steps: [
    {
      id: 'compose-3-s1',
      ...notePractice('learning.bass', [36], '最初の小節に低いドを4拍伸ばして置きます。'),
      title: 'ベーストラックに最初の音を置こう',
      instruction:
        'ベーストラック（Bassトラック）のピアノロールで、1小節目の1拍目に音を置いてください。',
      shortInstruction: 'Bass の1小節目の1拍目に低いドを置きましょう。',
      explanationByLevel: {
        beginner: '最初の C に低いドを重ねると、ほかの音を下から支える響きになります。',
        standard: 'C の根音はドです。小節の頭でベースが根音を弾くと、コードの土台がはっきりします。',
        advanced: '根音と最低音は別の概念です。C の最低音をミにすると第1転回形になり、ドを置いたときと安定感が変わります。',
      },
      explanation:
        'ベースはコードの一番低い音（ルート音）を鳴らすパートです。コードがCなら「C（ド）」の低い音を置きます。ベースが曲全体の土台を支えます。',
      goal: {
        kind: 'event',
        eventType: 'note.added',
        count: 1,
        match: { trackName: 'Bass', trackRole: 'learning.bass' },
      },
      hints: [
        'ベーストラックのクリップをダブルクリックしてピアノロールを開きましょう。',
        '低い音域（MIDI番号36〜48付近）に音を置くとベースらしくなります。',
      ],
    },
    {
      id: 'compose-3-s2',
      ...notePractice('learning.bass', [36, 43, 45, 41], 'ド・ソ・ラ・ファを低い音で1小節ずつ伸ばします。'),
      title: 'ベースラインを作ろう',
      instruction:
        'ベーストラックに4つ以上の音を置いて、コードに合ったベースラインを作ってください。',
      shortInstruction: 'Bass にコードに合う音を合計4つ以上置きましょう。',
      explanationByLevel: {
        beginner: 'C、G、Am、F に合わせて、低いド、ソ、ラ、ファを小節の頭に置いてみましょう。',
        standard: '各小節の1拍目にコードの根音を置くと、ベースラインからもコードの変わり目が伝わります。',
        advanced: '根音を弾く場合でも、どのオクターブを選ぶかで跳躍の幅が変わります。ドからソへ上がる場合と下がる場合を比べましょう。',
      },
      explanation:
        'コードに合わせてルート音を置くだけで、シンプルで効果的なベースラインができます。例：Cコードの1小節目はC音、Gコードの小節はG音を置く。リズムはキックのタイミングに合わせると自然にグルーヴします。',
      goal: {
        kind: 'project',
        predicate: {
          type: 'noteCountAtLeast',
          trackName: 'Bass', trackRole: 'learning.bass',
          value: 4,
        },
      },
      hints: [
        '各コードの小節の最初の拍にルート音を置くだけで十分です。',
        'C=ド(MIDI36か48)、G=ソ(MIDI43か55)、Am=ラ(MIDI33か45)、F=ファ(MIDI41か53)が目安です。',
      ],
    },
    {
      id: 'compose-3-s3',
      title: 'ベースとドラムを合わせて確認しよう',
      instruction:
        'トランスポートを再生して、ドラムとベースが合っているか確認しましょう。',
      shortInstruction: '再生してベースとキックの出だしを聴きましょう。',
      explanationByLevel: {
        beginner: 'ドンという音と低い音が一緒に始まるところで、足で拍を取ってみましょう。',
        standard: 'キックの打点とベースの発音を合わせると、低音のリズムが明確になります。',
        advanced: '出だしがそろっていても、前のベース音が長く残ると次のキックが隠れます。音の切れ際にも耳を向けましょう。',
      },
      explanation:
        'ベースのルート音がキックと同じタイミングで鳴ると、低音が一体となって曲にどっしりとした安定感が生まれます。この「ベースとキックのロック」が、プロのサウンドの基本です。',
      goal: { kind: 'event', eventType: 'transport.played', count: 1 },
      hints: [
        'スペースキーで再生できます。',
        'ベースがコードの音から大きく外れていないか耳で確認しましょう。',
      ],
    },
    {
      id: 'compose-3-s4',
      title: 'ベースの役割クイズ',
      instruction: '下の問題に答えてください。',
      shortInstruction: 'Am の土台になるベースの音を選びましょう。',
      explanationByLevel: {
        beginner: 'Am の最初の文字が手がかりです。A がドレミのどの音か思い出しましょう。',
        standard: 'コード記号の先頭は根音を表します。小文字の m は短三和音であることを示します。',
        advanced: 'Am の構成音のうち、最低音に置いて基本形になる音を考えましょう。ほかの構成音を選ぶと転回形になります。',
      },
      explanation:
        'ベースの基本的な役割を理解することで、より効果的なベースラインを作れるようになります。',
      goal: { kind: 'exercise' },
      hints: ['ベースはコードの「根音（ルート）」を担当します。'],
      exercise: {
        kind: 'multipleChoice',
        question:
          'コードが「Am（ラドミ）」のとき、ベースが一番自然に鳴らす音はどれですか？',
        choices: ['ド（C）', 'ミ（E）', 'ラ（A）', 'ソ（G）'],
        correctIndex: 2,
        explanation:
          'Amコードのルート音は「A（ラ）」です。ベースはルート音を弾くのが基本で、コードの響きを安定させます。',
      },
    },
  ],
};

// ─── Lesson 4: コードに合うメロディを作る ────────────────────────────────────

export const COMPOSE_LESSON_4: TutorialLesson = {
  id: 'compose-4',
  courseId: 'compose',
  level: 'compose',
  schemaVersion: 1,
  title: 'コードに合うメロディを作る',
  description:
    'スケール内の音を使って、コードに合うシンプルなメロディを作りましょう。',
  steps: [
    {
      id: 'compose-4-s1',
      title: 'スケールスナップをオンにしよう',
      instruction:
        'キーを「C」、スケールを「メジャー」に設定し、「スケールスナップ」をオンにしてください。すでにこの設定でオンなら、自動で完了します。',
      shortInstruction: 'キーを C、スケールをメジャーにしてスケールスナップをオンにしましょう。',
      explanationByLevel: {
        beginner: '新しく置いたり動かしたりする音が、ピアノの白い鍵盤の音に合います。置いてある音はそのままです。',
        standard: 'Cメジャーのスケールスナップは、追加・移動する音の高さをドからシまでの7音に合わせます。',
        advanced: 'スケール内にも、その場のコードに含まれない音があります。スナップを使っても、長く伸ばす音は伴奏との響きを確かめましょう。',
      },
      explanation:
        'スケールスナップは、オンにした後に新しく追加した音や移動した音を、Cメジャーの音に合わせます。すでに置かれている音は変わりません。初めてのメロディは、スケール内の音から始めるとまとまりやすくなります。',
      goal: {
        kind: 'event',
        eventType: 'scale_snap.enabled',
        count: 1,
        match: { key: 'C', scale: 'major' },
      },
      hints: [
        '上部の「ピアノロール」タブを開き、キーが「C」、スケールが「メジャー」になっていることを確認してから、スケールスナップをオンにしましょう。',
        'すでにCメジャーでオンなら操作は不要です。このステップは自動で完了します。',
      ],
    },
    {
      id: 'compose-4-s2',
      ...notePractice('learning.melody', [64], '最初の拍にミを2拍分置きます。'),
      title: 'メロディの最初の音を置こう',
      instruction:
        'メロディトラック（Melodyトラック）のピアノロールで、1小節目の1拍目に音を置いてください。',
      shortInstruction: 'Melody の1小節目の1拍目に音を1つ置きましょう。',
      explanationByLevel: {
        beginner: '最初の C と一緒に鳴るド・ミ・ソから、口ずさみやすい高さの音を選びましょう。',
        standard: '小節の頭にコードトーンを置くと、メロディが伴奏になじみます。C ならミもその一つです。',
        advanced: 'ミは C の長3度で、長調らしい明るさを示します。ベースがドを弾くとき、旋律でミを強調すると長3度の響きが際立ちます。',
      },
      explanation:
        'メロディの最初の音が曲の印象を決めます。コードがCのときは、C・E・Gのどれかの音（コードトーン）から始めると安定感があります。特にE（ミ）は明るく聞こえやすい音です。',
      goal: {
        kind: 'event',
        eventType: 'note.added',
        count: 1,
        match: { trackName: 'Melody', trackRole: 'learning.melody' },
      },
      hints: [
        'メロディトラックのピアノロールを開きましょう。',
        'E（ミ）やG（ソ）など、高めの音域（MIDI60〜76）に置くとメロディらしくなります。',
      ],
    },
    {
      id: 'compose-4-s3',
      ...notePractice('learning.melody', [64, 64, 67, 67, 69, 69, 65, 65], 'ミ・ソ・ラ・ファを各小節で2回ずつ繰り返す練習です。'),
      title: 'メロディを4小節分作ろう',
      instruction:
        'メロディトラックに合計6つ以上の音を置いて、4小節分のメロディを作ってください。',
      shortInstruction: 'Melody に4小節で合計6つ以上の音を置きましょう。',
      explanationByLevel: {
        beginner: '同じ音を2回ずつ歌いながら、小節が変わるところで音の高さを変えてみましょう。',
        standard: '各小節の強拍にコードトーンを置き、同じリズムを繰り返すと、4小節に統一感が生まれます。',
        advanced: '前半のリズムを後半でも使い、最後の音だけ長く伸ばすと、反復を保ちながらフレーズの終わりを示せます。',
      },
      explanation:
        'スケール内の音をつなぎ合わせるだけでメロディになります。「同じ音を繰り返す」「上がって下がる」「跳躍する」など、少し変化をつけると聴き飽きないメロディになります。',
      goal: {
        kind: 'project',
        predicate: {
          type: 'noteCountAtLeast',
          trackName: 'Melody', trackRole: 'learning.melody',
          value: 6,
        },
      },
      hints: [
        'まずは短い音（8分音符）を4〜8個置いてみましょう。',
        'コードのトーン（C・E・G など）を強拍（1拍目・3拍目）に置くと安定します。',
      ],
    },
    {
      id: 'compose-4-s4',
      title: '全パートを合わせて再生しよう',
      instruction:
        'コード・ドラム・ベース・メロディを一緒に再生して確認しましょう。',
      shortInstruction: '全パートを一緒に再生してメロディを追いましょう。',
      explanationByLevel: {
        beginner: 'ほかの楽器が鳴っていても、最初から最後までメロディを口ずさめるか試しましょう。',
        standard: 'コードが変わる拍で、メロディとベースの音がどう重なるかを聴きましょう。',
        advanced: '小節をまたいで伸ばす音は、コードが変わると役割も変わります。緊張が生まれたら、次の音でどう解決するかを聴きましょう。',
      },
      explanation:
        '4パートが揃うと、シンプルですが「曲らしい」サウンドになります。メロディがコードやベースと自然に合っているか確認しましょう。気になる音があれば少し動かして調整しましょう。',
      goal: { kind: 'event', eventType: 'transport.played', count: 1 },
      hints: [
        'スペースキーで再生できます。',
        '全トラックのミュートをオフにして、全部一緒に鳴らしましょう。',
      ],
    },
    {
      id: 'compose-4-s5',
      title: 'メロディのコードトーンクイズ',
      instruction: '下の問題に答えてください。',
      shortInstruction: 'C の1拍目に置くと安定する音を選びましょう。',
      explanationByLevel: {
        beginner: 'ド・ミ・ソを一緒に鳴らしたときに、その中にすでにある音を探しましょう。',
        standard: '1拍目のような強拍では、伴奏のコードトーンを選ぶと和声がはっきりします。',
        advanced: '強拍に非和声音を置くと、次の音への動きが強調されます。今回は解決を待たずに落ち着く音を選びましょう。',
      },
      explanation:
        'コードトーンを強拍に置くと安定感が生まれます。この原則を知っておくと、メロディの微調整がしやすくなります。',
      goal: { kind: 'exercise' },
      hints: ['Cコード（ドミソ）の構成音はC・E・Gの3つです。'],
      exercise: {
        kind: 'multipleChoice',
        question:
          'コードが「C（ドミソ）」のとき、メロディが1拍目（強拍）に置くと一番安定する音はどれですか？',
        choices: ['D（レ）', 'F（ファ）', 'E（ミ）', 'B（シ）'],
        correctIndex: 2,
        explanation:
          'E（ミ）はCコードの構成音（コードトーン）です。強拍にコードトーンを置くと、メロディとコードが自然にマッチします。DやFはコードトーンではないため、強拍では少し浮いた感じになります。',
      },
    },
  ],
};

// ─── Lesson 5: 曲の構成とミックスで仕上げる ──────────────────────────────────

export const COMPOSE_LESSON_5: TutorialLesson = {
  id: 'compose-5',
  courseId: 'compose',
  level: 'compose',
  schemaVersion: 1,
  title: '曲の構成とミックスで仕上げる',
  description:
    'サビ（コーラス）のセクションを追加して、音量バランスを整えて曲を完成させましょう。',
  steps: [
    {
      id: 'compose-5-s1',
      title: 'コーラスセクションを追加しよう',
      instruction:
        'セクションマーカーで「コーラス（サビ）」セクションを追加してください。',
      shortInstruction: 'セクションマーカーに「コーラス（サビ）」を追加しましょう。',
      explanationByLevel: {
        beginner: 'いちばん聴いてほしい部分に目印を付けると、あとでそこを見つけやすくなります。',
        standard: 'コーラスは曲の中心となるセクションです。マーカーで始まりを示すと、前の部分との区切りが見えます。',
        advanced: 'サビの位置を決めたら、直前の小節と音域や楽器の数を比べましょう。直前に音を減らすことでもサビが引き立ちます。',
      },
      explanation:
        '曲に「イントロ→Aメロ→サビ」のような構成を付けると、聴く人が「ここがサビだ」と感じやすくなります。サビは曲のハイライトで、一番盛り上がる部分です。',
      goal: {
        kind: 'project',
        predicate: { type: 'hasSection', sectionType: 'chorus' },
      },
      hints: [
        '「アレンジ」タブを開き、上部の「＋ セクションを追加」ボタンを押しましょう。',
        '追加されたセクションを選び、「セクション種類」で「サビ」を選んでください。',
      ],
    },
    {
      id: 'compose-5-s2',
      title: 'メロディの音量を調整しよう',
      instruction:
        'メロディトラックの音量を0.8〜1.2の範囲に調整してください。',
      shortInstruction: 'Melody の音量を0.8〜1.2に調整しましょう。',
      explanationByLevel: {
        beginner: 'メロディを追いながら、後ろのドラムも聞こえる大きさを探しましょう。',
        standard: 'トラックの音量は伴奏との相対的なバランスで決まります。指定範囲の中で全体を聴きながら調整しましょう。',
        advanced: '音量を上げても旋律が隠れるなら、同じ音域を使う伴奏との重なりを確認しましょう。伴奏を少し下げる方法もあります。',
      },
      explanation:
        'ミックスでは各パートの音量バランスが重要です。メロディが他のパートに埋もれないように、少し音量を上げるのが一般的です。ただし大きすぎると他のパートが聴こえにくくなります。',
      goal: {
        kind: 'project',
        predicate: {
          type: 'trackVolumeInRange',
          trackName: 'Melody', trackRole: 'learning.melody',
          min: 0.8,
          max: 1.2,
        },
      },
      hints: [
        'ミキサーまたはトラックヘッダーのフェーダーで音量を調整しましょう。',
        '1.0が標準音量です。メロディは少し上げ気味（1.0〜1.2）にするのがおすすめです。',
      ],
    },
    {
      id: 'compose-5-s3',
      title: '全体を再生して最終確認しよう',
      instruction:
        'トランスポートを再生して、曲全体を通して確認しましょう。',
      shortInstruction: '曲を最初から再生して全体の音量バランスを確かめましょう。',
      explanationByLevel: {
        beginner: '歌えるくらいメロディが聞こえるか、足で拍を取れるくらいドラムが聞こえるか確かめましょう。',
        standard: '曲を通して聴くと、セクションごとにメロディと伴奏のバランスがどう変わるか分かります。',
        advanced: '楽器が増える瞬間に注目しましょう。サビでだけ旋律が隠れる場合は、その位置で加わるパートを確認します。',
      },
      explanation:
        '全パートを通して聴くと、音量バランスや各パートの絡み合いが分かります。「メロディがはっきり聴こえる」「ドラムが埋もれていない」「ベースが低音を支えている」この3点を確認しましょう。',
      goal: { kind: 'event', eventType: 'transport.played', count: 1 },
      hints: [
        'スペースキーで再生できます。',
        '気になる部分があれば、各トラックのフェーダーを微調整しましょう。',
      ],
    },
    {
      id: 'compose-5-s4',
      title: 'ミックスのクイズ',
      instruction: '下の問題に答えてください。',
      shortInstruction: 'ポップスで前に出して聴かせることが多いパートを選びましょう。',
      explanationByLevel: {
        beginner: '曲を聴いたあと、思わず口ずさむのはどの部分でしょうか。',
        standard: '主旋律を中心に音量バランスを取ると、聴き手が曲の流れを追いやすくなります。',
        advanced: '前に聞こえる音がメーター上で最大とは限りません。伴奏と音域を分けるだけでも、主役の存在感は増します。',
      },
      explanation:
        'ミックスの基本を理解しておくと、仕上げの作業がスムーズになります。',
      goal: { kind: 'exercise' },
      hints: ['メロディが最も前に出るように音量バランスを調整します。'],
      exercise: {
        kind: 'multipleChoice',
        question:
          'ポップスのミックスで一般的に一番音量が大きく（前に出て）聞こえるパートはどれですか？',
        choices: [
          'ベース',
          'ドラム（キック）',
          'メロディ（ボーカル）',
          'コード（ピアノ）',
        ],
        correctIndex: 2,
        explanation:
          'ポップスではメロディ（ボーカル）が一番前に出るように混ぜるのが基本です。聴く人はメロディに注目するので、埋もれないようにします。ドラムのキックも大切ですが、メロディより前には出しません。',
      },
    },
    {
      id: 'compose-5-s5',
      title: '曲をエクスポートしよう',
      instruction:
        '「書き出し（エクスポート）」メニューからMIDIまたはWAVファイルとして書き出してください。',
      shortInstruction: '「書き出し」から曲を MIDI ファイルにしましょう。',
      explanationByLevel: {
        beginner: 'あとで音の高さや長さを直したいときは MIDI、できた音をそのまま聴きたいときは WAV が便利です。',
        standard: 'MIDI はノートの高さや発音のタイミングなどの演奏情報を記録し、WAV は再生した音を波形として記録します。',
        advanced: 'MIDI は再生先の音源で音色が変わります。別の環境で編集する場合は、仕上がりを比較できるように WAV も残すと便利です。',
      },
      explanation:
        '完成した曲をファイルに書き出すと、他のアプリで開いたり、人に聴かせたりできます。MIDIは音楽データ（音の高さ・タイミング情報）、WAVは音声ファイル（実際の音）です。',
      goal: { kind: 'event', eventType: 'export.midi', count: 1 },
      hints: [
        'メニューの「ファイル→書き出し」またはエクスポートボタンをクリックしましょう。',
        'まずMIDI形式で書き出してみましょう。',
      ],
    },
    {
      id: 'compose-5-s6',
      title: '曲の構成クイズ',
      instruction: '下の問題に答えてください。',
      shortInstruction: 'ポップスの各部分を曲の始まりから順に並べましょう。',
      explanationByLevel: {
        beginner: '曲が始まり、歌い出しから一番の聴かせどころへ進み、最後にどう終わるかを想像しましょう。',
        standard: 'イントロは導入、ヴァースは歌の展開、コーラスは主題の提示を担います。各部分の役割から順番を考えましょう。',
        advanced: 'サビから始める曲もあります。ここでは、聴き手の期待を段階的に高めてから主題を聴かせる構成を考えます。',
      },
      explanation:
        '曲の構成を理解することで、次の曲作りでより意図的にセクションを設計できるようになります。',
      goal: { kind: 'exercise' },
      hints: ['サビは曲の一番盛り上がる部分です。'],
      exercise: {
        kind: 'orderChoices',
        question: 'ポップスの一般的な曲の構成を順番に並べてください。',
        choices: [
          'サビ（コーラス）',
          'Aメロ（ヴァース）',
          'イントロ',
          'アウトロ',
        ],
        correctOrder: [2, 1, 0, 3],
        explanation:
          'イントロ→Aメロ→サビ→アウトロ が基本的な構成です。実際にはBメロ（プリコーラス）が入ることも多いですが、まずはこの4段階を覚えましょう。',
      },
    },
  ],
};

export const COMPOSE_LESSONS: TutorialLesson[] = [
  COMPOSE_LESSON_1,
  COMPOSE_LESSON_2,
  COMPOSE_LESSON_3,
  COMPOSE_LESSON_4,
  COMPOSE_LESSON_5,
];
