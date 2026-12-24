/**
 * DAW 操作コース(移植 P60 / wave5 US-030)。
 *
 * 曲づくりのアプリの「操作」を一つずつ試すコースです。音楽理論ではなく、
 * 画面のどこを触ると何が起きるかを、実際に操作して確かめます。
 *
 * 設計の決まり:
 *  - 各ステップのゴールは、実際の操作が成功した後に出るアプリのイベントだけで判定する
 *    (断られた操作では進まない)。
 *  - 文章はすべてこのアプリの画面に合わせて書き下ろした。
 *  - 次の機能は、まだ本体に無い、または完了を確かめる手段が無いため扱わない
 *    (docs/03 の「DAW 操作コース」を参照): MIDI 録音、ステップ入力、ループ範囲の書き出し、
 *    オートメーション、セクションの複製、PC 鍵盤・音の試聴(鳴らすだけで状態が変わらない)。
 */

import type { Course, TutorialLesson } from '../types.js';

const courseId = 'daw-course';

export const DAW_LESSONS: TutorialLesson[] = [
  {
    id: 'daw-tracks-clips',
    courseId,
    level: 'basic',
    schemaVersion: 1,
    title: 'トラックとクリップを扱う',
    description: '楽器を足し、音のかたまりを二つに分け、曲の長さを整えます。',
    steps: [
      {
        id: 'daw-tracks-clips-s1',
        title: '楽器の置き場所を足す',
        instruction: '左の「トラック」一覧の「＋ 追加」を押し、「楽器トラック」を選んで「追加」を押しましょう。',
        shortInstruction: '「トラック」の「＋ 追加」から楽器トラックを追加しましょう。',
        explanationByLevel: {
          beginner: '楽器ごとに置き場所を分けると、あとで一つの楽器だけ音を大きくできます。',
          standard: '楽器トラックは音色や音量を管理する単位です。演奏する音はトラック上のクリップに入ります。',
          advanced: '同じ音色でも、主旋律と伴奏を別トラックにすると、役割に合わせて音量や効果を個別に調整できます。',
        },
        explanation: '楽器ごとにトラックを分けておくと、あとから音量や音色を楽器ごとに変えられます。',
        hints: [
          '「トラックの種類」で「楽器トラック」が選ばれているか確かめましょう。',
          '名前は空のままにせず、分かりやすい名前を付けると迷いません。',
        ],
        goal: { kind: 'event', eventType: 'track.added', match: { trackType: 'instrument' } },
      },
      {
        id: 'daw-tracks-clips-s2',
        title: 'クリップを二つに分ける',
        instruction: '「アレンジ」タブでクリップをクリックして選び、「分割位置（小節）」にクリップの内側の小節を入れて「分割」を押しましょう。',
        shortInstruction: '「アレンジ」でクリップを選び、内側の小節を指定して「分割」を押しましょう。',
        explanationByLevel: {
          beginner: 'ひと続きの演奏を二つに分けると、後ろの部分だけを動かせます。',
          standard: '「分割位置（小節）」にはクリップの始まりと終わりの間を指定します。分割後は右側のクリップが選ばれます。',
          advanced: 'フレーズの切れ目で分割すると、後半を移動したときに音のつながりを保ちやすくなります。境界をまたぐ長い音に注意しましょう。',
        },
        explanation: '一つのクリップを前半と後半に分けると、片方だけを動かしたり、別の音を重ねたりできます。',
        hints: [
          'クリップの端と同じ位置では分けられません。端より少し内側の位置を入れましょう。',
          '分けたあと、右側のクリップが自動で選ばれます。',
        ],
        goal: { kind: 'event', eventType: 'clip.split' },
      },
      {
        id: 'daw-tracks-clips-s3',
        title: '曲の長さを変える',
        instruction: '「テンポ / 拍子」タブの「曲の長さ」で小節数を変え、「変更」を押しましょう。',
        shortInstruction: '「テンポ / 拍子」で「曲の長さ」の小節数を変えて「変更」を押しましょう。',
        explanationByLevel: {
          beginner: '続きを作る場所が足りないときは、小節の数を増やしましょう。今ある音はそのまま残ります。',
          standard: '曲の長さは小節数で指定します。音がある部分まで短くしようとすると、変更できない理由が表示されます。',
          advanced: '同じ小節数でもテンポや拍子によって再生時間は変わります。長さを詰めるときは最後の音が終わる位置を基準にしましょう。',
        },
        explanation: '曲の長さは小節の数で決まります。短くすると終わりより後ろのものは消えるので、音があるところより短くはできません。',
        hints: [
          '断られたときは、画面に出る理由を読み、音のない小節までにしましょう。',
          '長くする分には、中身は何も消えません。',
        ],
        goal: { kind: 'event', eventType: 'song.lengthChanged' },
      },
    ],
  },
  {
    id: 'daw-edit-notes',
    courseId,
    level: 'basic',
    schemaVersion: 1,
    title: '音のタイミングを整える',
    description: '音を置き、ずれた位置を格子に寄せて、聴いて確かめます。',
    steps: [
      {
        id: 'daw-edit-notes-s1',
        title: '音を置く',
        instruction: '「ピアノロール」タブで、マス目をダブルクリックして音を一つ置きましょう。',
        shortInstruction: '「ピアノロール」のマスをダブルクリックして音を1つ置きましょう。',
        explanationByLevel: {
          beginner: '右のマスほど遅く、上のマスほど高い音が鳴ります。',
          standard: '楽器のクリップを選ぶと、ピアノロールの横軸で発音位置、縦軸で音高を指定できます。',
          advanced: '同じ列に音を重ねると同時に鳴り、同じ行に音を並べると同じ高さでリズムを作れます。編集したい要素に合わせて軸を見分けましょう。',
        },
        explanation: '横が時間、縦が音の高さです。置く場所で、いつ・どの高さで鳴るかが決まります。',
        hints: [
          '先に左のトラック一覧で、音を入れたい楽器トラックのクリップを選びましょう。',
        ],
        goal: { kind: 'event', eventType: 'note.added' },
      },
      {
        id: 'daw-edit-notes-s2',
        title: 'ずれた音を格子に寄せる',
        instruction: '置いた音をクリックして選び、Shift キーを押しながら少し横へドラッグして、格子からずらします。そのあと、ピアノロール上部の「クオンタイズ」を押しましょう。',
        shortInstruction: '選んだ音を Shift を押しながら横にずらし、「クオンタイズ」を押しましょう。',
        explanationByLevel: {
          beginner: '少しずれた音の左端が、近くの縦線にそろう様子を見てみましょう。',
          standard: 'Shift を押しながらドラッグすると格子から外せます。クオンタイズは選んだノートの開始位置を最寄りのグリッドに寄せます。',
          advanced: 'グリッドが粗すぎると、意図した細かいリズムまで変わります。残したい最短の音の間隔に合わせて分割幅を選びましょう。',
        },
        explanation: 'クオンタイズは、音の始まりをいちばん近い格子の線へ寄せる操作です。手でずらした音がそろい、リズムが安定します。',
        hints: [
          'Shift を押さずにドラッグすると、音は格子に吸い付くので、ずれは作れません。',
          '「グリッド」が「1/4」なら、いちばん近い拍に寄ります。',
          '音が一つも選ばれていないと、「クオンタイズ」は押せません。',
        ],
        goal: { kind: 'event', eventType: 'notes.quantized' },
      },
      {
        id: 'daw-edit-notes-s3',
        title: '再生して聴き比べる',
        instruction: '再生ボタンを押して、そろえた音を聴きましょう。',
        shortInstruction: '再生ボタンを押して、そろえた音を聴きましょう。',
        explanationByLevel: {
          beginner: '一定の速さで手をたたきながら、音の出だしがどこに重なるか聴いてみましょう。',
          standard: 'クオンタイズしたノートの発音位置を、周りの音や拍の頭と比べましょう。',
          advanced: '音色によっては、ノートの開始から音がはっきり聞こえるまでに時間がかかります。画面上の位置と耳で感じるタイミングを比べましょう。',
        },
        explanation: '数字や見た目だけでなく、耳で確かめるのが大事です。そろえる前と後で、ノリの違いを感じてみましょう。',
        hints: ['スペースキーでも再生できます。'],
        goal: { kind: 'event', eventType: 'transport.played' },
      },
    ],
  },
  {
    id: 'daw-accompaniment',
    courseId,
    level: 'basic',
    schemaVersion: 1,
    title: 'コードから伴奏を作る',
    description: 'コードを置いて、そこから伴奏のトラックを自動で作ります。',
    steps: [
      {
        id: 'daw-accompaniment-s1',
        title: 'コードを置く',
        instruction: 'コードトラックの小節をクリックして、コードを一つ追加しましょう。',
        shortInstruction: 'コードトラックの小節をクリックしてコードを1つ追加しましょう。',
        explanationByLevel: {
          beginner: '伴奏を付けたい場所に C などを置くと、そこで使う音の組み合わせが決まります。',
          standard: '伴奏の生成にはコードトラックの情報を使います。コードのない小節には伴奏が作られません。',
          advanced: 'コードを置く位置が和声の変わり目になります。まずは小節の頭にそろえると、伴奏のリズムと和声の動きを別々に聴き取れます。',
        },
        explanation: 'コードは、伴奏が使う音のもとになります。コードが無い小節には、伴奏も作られません。',
        hints: [
          'コードを選ぶ画面で、候補から「C」などを選びましょう。',
          'コードは 1 小節に一つずつ置くと、あとで伴奏の形がつかみやすいです。',
        ],
        goal: { kind: 'event', eventType: 'chord.added' },
      },
      {
        id: 'daw-accompaniment-s2',
        title: '伴奏を作る',
        instruction: '右側の「アシスタント」タブの「伴奏パターン」で、小節の範囲と形を選んで「伴奏を作る」を押しましょう。',
        shortInstruction: '「伴奏パターン」で範囲と形を選び、「伴奏を作る」を押しましょう。',
        explanationByLevel: {
          beginner: '先ほどコードを置いた小節を含めましょう。伴奏は新しい場所にできるので、元の演奏は残ります。',
          standard: '「アシスタント」で指定した範囲のコードをもとに、選んだパターンの演奏が新しい伴奏トラックに作られます。',
          advanced: '同じ小節範囲でパターンだけを変えて試すと、音の密度がメロディの聞こえ方に与える影響を比べられます。',
        },
        explanation: '伴奏は、新しい「伴奏」トラックに作られます。いま使っているトラックは変わらないので、気軽に試せます。',
        hints: [
          '「はじめの小節」と「おわりの小節」が、コードを置いた小節に重なっているか確かめましょう。',
          '気に入らなければ、元に戻す操作 1 回で取り消せます。',
        ],
        goal: { kind: 'event', eventType: 'accompaniment.created' },
      },
      {
        id: 'daw-accompaniment-s3',
        title: '作った伴奏を聴く',
        instruction: '再生ボタンを押して、伴奏といっしょに曲を聴きましょう。',
        shortInstruction: '再生ボタンを押して伴奏と曲を一緒に聴きましょう。',
        explanationByLevel: {
          beginner: '伴奏の音が次の小節で高くなるか、低くなるか、同じ高さに残るかを聴いてみましょう。',
          standard: 'コードの変わり目で各音を近い高さにつなぐと、伴奏の動きが滑らかになります。',
          advanced: '伴奏の一番高い音を追うと、声部の動きが分かります。共通音が残る箇所と大きく跳ぶ箇所で、旋律との距離を比べましょう。',
        },
        explanation: 'コードの変わり目で音の高さがどうつながるかに耳を向けると、「前のコードから近い音でつなぐ」の効果が分かります。',
        hints: ['スペースキーでも再生できます。'],
        goal: { kind: 'event', eventType: 'transport.played' },
      },
    ],
  },
  {
    id: 'daw-mix-export',
    courseId,
    level: 'basic',
    schemaVersion: 1,
    title: '音を整えてファイルにする',
    description: '音色と音量を整え、聴けるファイルに書き出します。',
    steps: [
      {
        id: 'daw-mix-export-s1',
        title: 'イコライザーを足す',
        instruction: '画面下のミキサーで楽器の「音づくり」を探し、「追加する効果」から「イコライザーを追加」を選びましょう。',
        shortInstruction: 'ミキサーの「音づくり」で「イコライザーを追加」を選びましょう。',
        explanationByLevel: {
          beginner: '低い音だけを少し弱めたり、高い音だけを目立たせたりできます。',
          standard: 'イコライザー（EQ）は周波数帯ごとに音の強さを調整します。楽器同士が重なって聞き取りにくいときに使えます。',
          advanced: '二つの楽器が同じ帯域で競合するときは、脇役の帯域を少し下げてみましょう。全体を再生したまま主役の輪郭を確認します。',
        },
        explanation: 'イコライザーは、低い音・中くらいの音・高い音の強さを分けて変えられます。ほかの楽器と音がぶつかるときに使います。',
        hints: [
          '「効果なし」と出ている楽器のそばに、選ぶ欄があります。',
          '追加したら、つまみを少し動かして音の変わり方を聴いてみましょう。',
        ],
        goal: { kind: 'event', eventType: 'effect.added', match: { effectType: 'eq' } },
      },
      {
        id: 'daw-mix-export-s2',
        title: '楽器の音量を変える',
        instruction: '曲を再生しながら、ミキサーで楽器の音量のつまみを動かしましょう。',
        shortInstruction: '再生しながらミキサーで楽器の「音量」を動かしましょう。',
        explanationByLevel: {
          beginner: 'つまみを少しずつ動かして、ほかの楽器も聞こえる大きさを探しましょう。',
          standard: 'トラックの音量を変えると、ほかのパートに対してその楽器がどれだけ前に聞こえるかが変わります。',
          advanced: 'EQ で音色を変えると、同じフェーダー位置でも音の大きさの感じ方が変わります。調整後は全体の中で音量を確かめましょう。',
        },
        explanation: '目立ちすぎる楽器は少し下げると、ほかの音が聴こえやすくなります。全部を大きくしても聴き取りやすくはなりません。',
        hints: ['各楽器の名前の近くに「音量」のつまみがあります。'],
        goal: { kind: 'event', eventType: 'track.volumeChanged' },
      },
      {
        id: 'daw-mix-export-s3',
        title: '高い音質で書き出す',
        instruction: '上部の「書き出し」を開き、「ビット数」を「24 bit」にして「WAVエクスポート」を押し、ファイルを保存しましょう。',
        shortInstruction: '「書き出し」で「24 bit」を選び、「WAVエクスポート」で保存しましょう。',
        explanationByLevel: {
          beginner: '24 bit を選ぶと、消えかけの小さな音まで音の大きさを細かく記録できます。',
          standard: 'WAV のビット深度は音の振幅を何段階で記録するかを決めます。24 bit は16 bit より細かく表せます。',
          advanced: '24 bit は量子化によるノイズが小さく、後で音量を調整する素材に向いています。すでに生じた音割れはビット深度を上げても直りません。',
        },
        explanation: '24 bit は、16 bit より細かく音を記録します。あとで編集や仕上げをするファイルには、24 bit が向いています。聴くだけの配布なら 16 bit で足ります。',
        hints: [
          '「サンプルレート」は、迷ったら 48 kHz でかまいません。',
          '書き出しが終わったら、保存したファイルを開いて最後まで聴いてみましょう。',
        ],
        goal: { kind: 'event', eventType: 'export.wav', match: { format: 'wav', bitDepth: 24 } },
      },
    ],
  },
];

export const DAW_COURSE: Course = {
  id: courseId,
  title: 'DAW 操作コース',
  description: '音を並べ、整えて、聴けるファイルにするまでの画面操作を練習します。',
  lessonIds: DAW_LESSONS.map((lesson) => lesson.id),
};
