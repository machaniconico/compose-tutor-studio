// BASIC_COURSE — music theory foundation lessons (Japanese UI)
// 4 lessons × 3-6 steps each

import type { Course, TutorialLesson, TutorialLessonStep } from '../types.js';

export const BASIC_COURSE: Course = {
  id: 'basic',
  title: '音楽理論の基礎',
  description:
    'ドレミの仕組みからダイアトニックコードまで、作曲に必要な基礎知識を身につけましょう。',
  lessonIds: ['basic-1', 'basic-2', 'basic-3', 'basic-4'],
};

const melody = { trackName: 'Melody', trackRole: 'learning.melody' } as const;
const wholeTone = [0, 2];
const majorScale = [0, 2, 4, 5, 7, 9, 11];
const cadence = ['C', 'F', 'G', 'C'];

function notePractice(pitchClasses: number[], summary: string): Pick<TutorialLessonStep, 'requires' | 'demo'> {
  return {
    requires: [
      { type: 'hasTrackRole', role: melody.trackRole, trackName: melody.trackName },
      { type: 'minBars', bars: Math.ceil(pitchClasses.length / 4) },
    ],
    demo: {
      kind: 'notes',
      trackRole: melody.trackRole,
      summary,
      notes: pitchClasses.map((pc, startBeat) => ({ pitch: 60 + pc, startBeat, durationBeats: 1 })),
    },
  };
}

function chordPractice(symbols: string[], maxCount: number): Pick<TutorialLessonStep, 'requires' | 'demo'> {
  return {
    requires: [
      { type: 'minBars', bars: symbols.length },
      { type: 'chordTrackMaxCount', maxCount },
    ],
    demo: { kind: 'chords', symbols, summary: `1小節目から ${symbols.join(' → ')} を置きます。` },
  };
}

// ─── Lesson 1: 音名と半音・全音 ──────────────────────────────────────────────

export const BASIC_LESSON_1: TutorialLesson = {
  id: 'basic-1',
  courseId: 'basic',
  level: 'basic',
  schemaVersion: 1,
  title: '音名と半音・全音',
  description:
    'ピアノの鍵盤を見ながら、音の名前と音の間隔（半音・全音）を学びましょう。',
  steps: [
    {
      id: 'basic-1-s1',
      ...notePractice([0], '中央の C（ド）を1音置きます。'),
      title: 'ピアノロールに音を置いてみよう',
      instruction:
        'ピアノロールエディタを開き、「C」の音（ド）をクリックして1つノートを置いてください。',
      explanation:
        '音楽の音には名前がついています。英語では C, D, E, F, G, A, B（ドレミファソラシ）と呼びます。まずは「C（ド）」から始めましょう。',
      shortInstruction: 'ピアノロールの C（ド）の行に音を1つ置きましょう。',
      explanationByLevel: {
        beginner: 'ドは画面では C と書かれています。まずはドの音を1つ見つけましょう。',
        standard: 'Cメジャーでは C が第1音で、トニック（I）の根音です。',
        advanced: 'MIDIでは12半音ごとに同じ音名が現れます。Cの音名が同じでも、どの高さに置くかで旋律の音域が変わります。',
      },
      goal: { kind: 'event', eventType: 'note.added', count: 1 },
      hints: [
        'ピアノロールの左端にある鍵盤の「C」と書かれた行をクリックしてみましょう。',
        '中央のCはMIDIノート番号60です。白鍵の一番左から数えると、8番目の白鍵です。',
      ],
    },
    {
      id: 'basic-1-s2',
      ...notePractice(wholeTone, 'C（ド）と D（レ）を1拍ずつ置きます。'),
      title: '半音と全音を確認しよう',
      instruction:
        'ピアノロールで「C」と「D」の音を並べて置いてください（同じ長さで）。',
      explanation:
        '「C（ド）」から「D（レ）」は「全音」（2半音分）の距離です。鍵盤の上で黒鍵1つを間に挟んで隣り合う音が全音です。半音は鍵盤が直接隣り合う距離（例：EとF）です。',
      shortInstruction: 'ピアノロールに C（ド）と D（レ）を同じ長さで並べましょう。',
      explanationByLevel: {
        beginner: 'ドからレまでは鍵盤で2つ分です。すぐ隣の鍵盤までの距離を半音、半音2つ分を全音と呼びます。',
        standard: 'Cメジャーの第1音 C から第2音 D までは長2度（全音）、第3音 E から第4音 F までは短2度（半音）です。',
        advanced: 'CからDへは全音で進みますが、導音Bから主音Cへは半音です。この半音の動きは、VからIへ進むときの解決感を支えます。',
      },
      goal: {
        kind: 'project',
        predicate: { type: 'pitchClassesPresent', ...melody, pitchClasses: wholeTone, minNotes: 2 },
      },
      hints: [
        'Cの音の右隣（全音先）がDです。間に黒鍵（C#）があるのが見えますか？',
        'ピアノロールでは上が高い音、下が低い音です。Cの2行上がDです。',
      ],
    },
    {
      id: 'basic-1-s3',
      title: '音名クイズ',
      instruction: '下の問題に答えてください。',
      explanation:
        '音名を正確に覚えることで、コードやスケールの理解がスムーズになります。',
      shortInstruction: 'C（ド）のすぐ上の鍵盤にあたる音を選びましょう。',
      explanationByLevel: {
        beginner: '白い鍵盤と黒い鍵盤の両方を見て、ドのすぐ右にある鍵盤を探しましょう。',
        standard: '♯は音を半音上げ、♭は半音下げます。第1音 C から第2音 D までは全音です。',
        advanced: '平均律では同じ高さの音でも、どの音を上げたか下げたかによって音名の書き方が変わります。これを異名同音と呼びます。',
      },
      goal: { kind: 'exercise' },
      hints: [
        'ピアノの鍵盤で白鍵だけ数えると C, D, E, F, G, A, B の7音です。',
      ],
      exercise: {
        kind: 'multipleChoice',
        question: '「C（ド）」の半音上の音は何ですか？',
        choices: ['D（レ）', 'C#（ド#）', 'B（シ）', 'E（ミ）'],
        correctIndex: 1,
        explanation:
          'Cの半音上はC#（またはDb）です。ピアノでは黒鍵にあたります。',
      },
    },
  ],
};

// ─── Lesson 2: メジャースケールの仕組み ──────────────────────────────────────

export const BASIC_LESSON_2: TutorialLesson = {
  id: 'basic-2',
  courseId: 'basic',
  level: 'basic',
  schemaVersion: 1,
  title: 'メジャースケールの仕組み',
  description:
    'ドレミファソラシドの音の並び方（全全半全全全半）を理解しましょう。',
  steps: [
    {
      id: 'basic-2-s1',
      ...notePractice(majorScale, 'Cメジャースケールの7音を1拍ずつ置きます。'),
      title: 'Cメジャースケールを弾いてみよう',
      instruction:
        'ピアノロールに C, D, E, F, G, A, B の7音を順番に置いてください。',
      explanation:
        'Cメジャースケールはピアノの白鍵だけを使った音の並びです。「全・全・半・全・全・全・半」という間隔で並んでいます。この並び方のルールがすべてのメジャースケールに共通です。',
      shortInstruction: 'ピアノロールにドからシまでの白鍵の音を順に置きましょう。',
      explanationByLevel: {
        beginner: 'ドからシまでは白い鍵盤だけでたどれます。ミとファ、シと次のドの間には黒い鍵盤がありません。',
        standard: 'メジャースケールでは第3音と第4音、第7音と次の第1音が半音で、ほかの隣り合う音は全音です。',
        advanced: 'Cを主音にするとBはCへ向かう導音になります。同じ白鍵でもAを主音として聴くと、Aナチュラルマイナーの響きになります。',
      },
      goal: {
        kind: 'project',
        predicate: { type: 'pitchClassesPresent', ...melody, pitchClasses: majorScale, minNotes: 7 },
      },
      hints: [
        'C(ド)→D(レ)→E(ミ)→F(ファ)→G(ソ)→A(ラ)→B(シ) の順に置きましょう。',
        'スケールスナップ機能をオンにすると、スケール内の音だけ入力できて便利です。',
      ],
    },
    {
      id: 'basic-2-s2',
      title: 'スケールスナップを使ってみよう',
      instruction:
        'キーを「C」、スケールを「メジャー」に設定し、「スケールスナップ」をオンにしてください。すでにこの設定でオンなら、自動で完了します。',
      explanation:
        'スケールスナップは、オンにした後に新しく追加した音や移動した音を、Cメジャーの音に合わせます。すでに置かれている音は変わりません。',
      shortInstruction: 'キーを C、スケールを「メジャー」にして、スケールスナップをオンにしましょう。',
      explanationByLevel: {
        beginner: 'オンにすると、新しく置いた音や動かした音が白い鍵盤の音に合います。すでに置いた音はそのままです。',
        standard: 'Cメジャーでは、追加・移動した音を主音Cから始まる7つのスケール音に合わせます。すでに置いた音はそのままです。',
        advanced: 'スナップは追加・移動時の音高を音階内に収めます。たとえば D7（V/V）の F♯ のような音階外の音を入力したい場合は、スナップを外します。既存の音高は保持されます。',
      },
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
      id: 'basic-2-s3',
      title: 'スケールの種類クイズ',
      instruction: '下の問題に答えてください。',
      explanation:
        'メジャースケールの音の間隔のパターンを覚えることが、他のスケールを理解する基礎になります。',
      shortInstruction: 'メジャースケールの音の間隔に合う並びを選びましょう。',
      explanationByLevel: {
        beginner: 'ドから次のドまで白い鍵盤をたどり、黒い鍵盤を挟む場所と挟まない場所を見分けましょう。',
        standard: '主音を第1音として数え、隣り合う度数のうちどこが半音になるかを確認しましょう。',
        advanced: '音名が変わっても、主音から測った各音の半音数が同じなら、移調先でもメジャースケールになります。',
      },
      goal: { kind: 'exercise' },
      hints: ['C→Dは全音、E→Fは半音です。'],
      exercise: {
        kind: 'multipleChoice',
        question: 'メジャースケールの音の間隔のパターンはどれですか？',
        choices: [
          '全・全・半・全・全・全・半',
          '全・半・全・全・半・全・全',
          '半・全・全・全・半・全・全',
          '全・全・全・半・全・全・半',
        ],
        correctIndex: 0,
        explanation:
          'メジャースケールは「全全半全全全半」のパターンです。例：C→D(全)→E(全)→F(半)→G(全)→A(全)→B(全)→C(半)。',
      },
    },
    {
      id: 'basic-2-s4',
      title: '曲を再生して確認しよう',
      instruction:
        'トランスポートの再生ボタンを押して、置いた音を聴いてみましょう。',
      explanation:
        '自分の耳で音の並びを確認することが大切です。明るく爽やかな響きを感じたら、それがメジャースケールの特徴です。',
      shortInstruction: '再生ボタンを押して、並べた音を聴きましょう。',
      explanationByLevel: {
        beginner: '一音ずつ上がっていくのを聴き、ミからファへ進む幅がほかの場所とどう違うか耳をすませましょう。',
        standard: '第3音 E から第4音 F への半音と、第4音 F から第5音 G への全音を聴き比べましょう。',
        advanced: '最後のBはCの半音下にある導音です。シで止まったときにドへ続きそうに聞こえるか、主音への引力を耳で確かめましょう。',
      },
      goal: { kind: 'event', eventType: 'transport.played', count: 1 },
      hints: [
        'スペースキーで再生できます。',
        'もう一度スペースキーを押すと停止します。',
      ],
    },
  ],
};

// ─── Lesson 3: ダイアトニックコード ──────────────────────────────────────────

export const BASIC_LESSON_3: TutorialLesson = {
  id: 'basic-3',
  courseId: 'basic',
  level: 'basic',
  schemaVersion: 1,
  title: 'ダイアトニックコード',
  description:
    'メジャースケールの各音を根音（ルート）とした7つのコードを学びましょう。',
  steps: [
    {
      id: 'basic-3-s1',
      ...chordPractice(['C'], 0),
      title: 'コードトラックにCのコードを置こう',
      instruction:
        'コードトラックの1小節目に「C」（Cメジャーコード）を追加してください。',
      explanation:
        'コードは3つ以上の音を同時に鳴らすものです。Cメジャーコードは C, E, G の3音からできています（「1度・3度・5度」）。',
      shortInstruction: 'コードトラックの1小節目に C を置きましょう。',
      explanationByLevel: {
        beginner: 'Cのコードではド・ミ・ソが一緒に鳴ります。Cメジャーの曲で落ち着きやすい響きです。',
        standard: 'Cメジャーのトニック（I）は、第1音 C・第3音 E・第5音 G を重ねた長三和音です。',
        advanced: '根音Cから長3度のEがメジャーの響きを決めます。Eを最低音にすると第1転回形になり、同じIでもベースの動きが変わります。',
      },
      goal: { kind: 'event', eventType: 'chord.added', count: 1 },
      hints: [
        'コードトラックの小節上でクリックまたは右クリックするとコードを追加できます。',
        'コードパレットから「C」を選んでください。',
      ],
    },
    {
      id: 'basic-3-s2',
      ...chordPractice(['C', 'Am', 'F', 'G'], 4),
      title: '4つのコードを置こう',
      instruction:
        'コードトラックに C, Am, F, G の4つのコードを1小節ずつ配置してください。',
      explanation:
        'これらはCメジャースケールのダイアトニックコードの代表格です。I(C)・vi(Am)・IV(F)・V(G) という組み合わせで、多くのポップス曲に使われています。',
      shortInstruction: 'コードトラックに C、Am、F、G を順に1小節ずつ置きましょう。',
      explanationByLevel: {
        beginner: 'CからAmに移ると響きが変わり、Fを経てGに着くと先へ進みそうな感じが出ます。',
        standard: 'C（I）はトニックで、Am（vi）もトニックの仲間です。F（IV）はサブドミナント、G（V）はドミナントです。',
        advanced: 'IとviはC・Eを共有し、viとIVはA・Cを共有します。共通音を同じ高さに保つと、内声の動きを小さくできます。',
      },
      goal: {
        kind: 'project',
        predicate: { type: 'chordCountAtLeast', value: 4 },
      },
      hints: [
        'C(Iコード)→Am(viコード)→F(IVコード)→G(Vコード)の順に置いてみましょう。',
        '各コードは1小節分（4拍）の長さにしましょう。',
      ],
    },
    {
      id: 'basic-3-s3',
      title: 'コードの機能クイズ',
      instruction: '下の問題に答えてください。',
      explanation:
        'ダイアトニックコードにはそれぞれ「トニック・サブドミナント・ドミナント」という機能があります。この機能を理解すると、自然な進行が作れるようになります。',
      shortInstruction: 'Cメジャーで G がどんな役目を持つか選びましょう。',
      explanationByLevel: {
        beginner: 'GのあとにCを聴いたとき、どちらで落ち着くかを思い出してみましょう。',
        standard: 'Cメジャーでは C がI、G がVです。安定するトニックに向かうとき、Vがどんな役割を持つか考えましょう。',
        advanced: 'Gの3度BはCメジャーの導音です。BからCへの半音上行が、GからCへの進行に方向を与えます。',
      },
      goal: { kind: 'exercise' },
      hints: [
        'Cメジャーキーで G コードは「引っ張り感」を持つコードです。',
      ],
      exercise: {
        kind: 'multipleChoice',
        question:
          'Cメジャーキーで「G（ソシレ）」コードはどの機能を持ちますか？',
        choices: [
          'トニック（安定）',
          'サブドミナント（やや不安定・色彩感）',
          'ドミナント（緊張・解決したがる）',
          'どの機能もない',
        ],
        correctIndex: 2,
        explanation:
          'GコードはCメジャーのV度で、ドミナント機能を持ちます。Cコードに向かって解決しようとする緊張感があります。',
      },
    },
    {
      id: 'basic-3-s4',
      title: 'コード進行の並び替えクイズ',
      instruction: '下の問題に答えてください。',
      explanation:
        'コードの並び順を変えると、曲の雰囲気が大きく変わります。典型的な進行を体で覚えましょう。',
      shortInstruction: '終わりに落ち着くように、4つのコードを並べ替えましょう。',
      explanationByLevel: {
        beginner: '最後に落ち着く響きを選び、そのひとつ前に、そこへ進みたくなる響きを置きましょう。',
        standard: 'F（IV）はサブドミナント、Am（vi）はトニックの代理として働きます。終わりにはドミナントからトニックへの動きを作りましょう。',
        advanced: 'FとAmではAとCを共通音として保てます。終わりのGからCでは、BからCへの半音上行が解決を際立たせます。',
      },
      goal: { kind: 'exercise' },
      hints: ['ドミナント(G)は通常トニック(C)の直前に来ます。'],
      exercise: {
        kind: 'orderChoices',
        question:
          '最も自然な「解決感」がある順番に並べ替えてください（Cメジャー）。',
        choices: ['Am（vi）', 'F（IV）', 'G（V）', 'C（I）'],
        correctOrder: [1, 0, 2, 3],
        explanation:
          'F→Am→G→C の順は「サブドミナント→トニック代理→ドミナント→トニック」で自然な解決感があります。',
      },
    },
  ],
};

// ─── Lesson 4: コードの機能（T・SD・D） ──────────────────────────────────────

export const BASIC_LESSON_4: TutorialLesson = {
  id: 'basic-4',
  courseId: 'basic',
  level: 'basic',
  schemaVersion: 1,
  title: 'コードの機能（T・SD・D）',
  description:
    'トニック・サブドミナント・ドミナントの3つの機能とその流れを理解しましょう。',
  steps: [
    {
      id: 'basic-4-s1',
      ...chordPractice(cadence, 4),
      title: 'I-IV-V-I の進行を作ろう',
      instruction:
        'コードトラックに C → F → G → C の順でコードを置いてください。',
      explanation:
        'I-IV-V-I はもっとも基本的なコード進行です。「安定（C）→色彩（F）→緊張（G）→解決（C）」という流れで、曲の起承転結を作れます。',
      shortInstruction: 'コードトラックに C、F、G、C の順で置きましょう。',
      explanationByLevel: {
        beginner: 'Cで始まり、Fで響きが変わり、Gで先に進みたくなって、最後のCで落ち着きます。',
        standard: 'I（トニック）から IV（サブドミナント）、V（ドミナント）を経て I（トニック）に戻る進行です。',
        advanced: 'IVのFとAをVのGとBへ順に動かせます。さらにVのBをIのCへ半音上げると、声部の動きで帰着を感じられます。',
      },
      goal: {
        kind: 'project',
        predicate: {
          type: 'progressionEquals',
          symbols: cadence,
        },
      },
      hints: [
        'コードトラックに4つのコードを順番に置きましょう。',
        '各コードは1小節ずつ配置してください。',
      ],
    },
    {
      id: 'basic-4-s2',
      title: '機能分類クイズ',
      instruction: '下の問題に答えてください。',
      explanation:
        'コードの機能を理解すると、「なぜこの進行が気持ちいいのか」が分かるようになります。',
      shortInstruction: 'Cメジャーで F がどんな役目を持つか選びましょう。',
      explanationByLevel: {
        beginner: 'CからFに移ったときと、GからCに戻ったときの響きを思い出してみましょう。',
        standard: 'FはCメジャーのIVです。Iで安定し、Vで緊張が高まる流れの中で、IVの役割を考えましょう。',
        advanced: 'Fには長3度のAが含まれます。A♭を含むFm（iv）は同主短調からの借用で、Fとは色合いが変わります。',
      },
      goal: { kind: 'exercise' },
      hints: [
        'T=トニック(安定)、SD=サブドミナント(色彩)、D=ドミナント(緊張)です。',
      ],
      exercise: {
        kind: 'multipleChoice',
        question: 'Cメジャーキーで「F（ファラド）」コードの機能はどれですか？',
        choices: [
          'トニック（T）',
          'サブドミナント（SD）',
          'ドミナント（D）',
          'サブドミナントマイナー（SDm）',
        ],
        correctIndex: 1,
        explanation:
          'FコードはCメジャーのIV度で、サブドミナント機能を持ちます。安定と緊張の中間にあり、曲に色彩感を与えます。',
      },
    },
    {
      id: 'basic-4-s3',
      title: '曲を再生して機能を感じよう',
      instruction:
        'トランスポートを再生して I-IV-V-I の進行を聴いてみましょう。',
      explanation:
        'I-IV-V-I を聴くと、Gコード(V)の「解決したい感じ」とCコード(I)で着地する「安心感」が感じられるはずです。この感覚を体で覚えることが大切です。',
      shortInstruction: '再生ボタンを押して、G から C に戻るところを聴きましょう。',
      explanationByLevel: {
        beginner: 'Gから最後のCへ進むとき、響きが落ち着くか耳で確かめましょう。',
        standard: 'Vのドミナントが持つ緊張と、Iのトニックへ戻るときの解決を聴き比べましょう。',
        advanced: 'GとCの両方に含まれるGを保ち、Bを半音上のCへ動かすと、共通音によるつながりと導音の解決を両立できます。',
      },
      goal: { kind: 'event', eventType: 'transport.played', count: 1 },
      hints: [
        'スペースキーで再生できます。',
        'GコードからCコードに移る瞬間の「解決感」に注目してみましょう。',
      ],
    },
    {
      id: 'basic-4-s4',
      title: '進行の順序クイズ',
      instruction: '下の問題に答えてください。',
      explanation:
        '機能の流れを理解すれば、オリジナルのコード進行を作るときも迷いにくくなります。',
      shortInstruction: '4つのカードを、安定から始まり最後にまた落ち着く順に並べましょう。',
      explanationByLevel: {
        beginner: '落ち着いた響きで始め、響きが変わる場所と、戻りたくなる場所を経て、もう一度落ち着かせましょう。',
        standard: 'T・SD・Dは、それぞれトニック・サブドミナント・ドミナントです。各カードの度数がどの機能に当たるか考えましょう。',
        advanced: '同じIでも、冒頭では調の中心を示し、Vの直後では導音を受け止めて終止を作ります。',
      },
      goal: { kind: 'exercise' },
      hints: ['「D→T」（ドミナント→トニック）が最も強い解決感を生みます。'],
      exercise: {
        kind: 'orderChoices',
        question:
          'T→SD→D→T の機能の順に対応するコードを並べ替えてください（Cメジャー）。',
        choices: ['G（V）', 'F（IV）', 'C（I）開始', 'C（I）解決'],
        correctOrder: [2, 1, 0, 3],
        explanation:
          'C(T開始)→F(SD)→G(D)→C(T解決) が I-IV-V-I の機能的な流れです。',
      },
    },
    {
      id: 'basic-4-s5',
      title: 'BPMを変えてみよう',
      instruction:
        '上部バーのBPMを少し変えて、曲の速さがどう変わるか聴いてみましょう。',
      explanation:
        'BPM（Beats Per Minute）は曲のテンポです。ポップスは通常90〜140 BPM、バラードは60〜90 BPM が多いです。',
      shortInstruction: '上のバーで BPM の数字を少し変えて聴きましょう。',
      explanationByLevel: {
        beginner: 'BPMの数字を上げると曲は速くなり、下げるとゆっくりになります。',
        standard: 'BPMは1分あたりの拍数です。I・IV・Vなどのコードの役割は同じまま、1拍にかかる時間が変わります。',
        advanced: 'テンポを下げると和音が切り替わるまでの実時間が伸び、Vの緊張が持続する時間も長くなります。1小節あたりのコードの数は同じです。',
      },
      goal: { kind: 'event', eventType: 'bpm.changed', count: 1 },
      hints: [
        'トランスポートバーの数字がBPMです。クリックして変更できます。',
        'たとえば120なら、110に下げて再生してみましょう。',
      ],
    },
  ],
};

export const BASIC_LESSONS: TutorialLesson[] = [
  BASIC_LESSON_1,
  BASIC_LESSON_2,
  BASIC_LESSON_3,
  BASIC_LESSON_4,
];
