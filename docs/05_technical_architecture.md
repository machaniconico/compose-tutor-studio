# 05. 技術アーキテクチャ

## 1. 推奨スタック

| 層 | MVP推奨 | 理由 | 代替 |
|---|---|---|---|
| Desktop Shell | Tauri 2 | 軽量、Rust連携、Windows/macOS対応 | Electron |
| UI | React 19 + TypeScript + Vite | AIコーディングで扱いやすい | Svelte, Vue |
| State | Zustand or Redux Toolkit | MIDI/編集状態を明示管理 | Jotai |
| Audio MVP | Web Audio API + AudioWorklet | MVPの音源/エフェクト実装が速い | Tone.js, Rust audio |
| Native Backend | Rust | Tauriとの親和性、ファイル/SQLite/レンダー処理 | Node sidecar |
| DB | SQLite | ローカル保存、移行管理、検索 | JSON only |
| Theory Engine | TypeScript package | UIと共有しやすい、単体テスト容易 | Rust crate |
| Rendering | Canvas 2D / WebGL | Piano Roll/Timelineに必要 | SVG |
| Test | Vitest + Playwright + Rust tests | ロジック/UI/Backendの分離検証 | Jest |

## 2. 構成案

```
compose-tutor-studio/
  apps/
    studio/                  # React + Vite renderer（Web/Tauri共通）
    desktop/                 # Tauri shell（UIを複製しない）
      src-tauri/
        src/
        capabilities/
        icons/
  packages/
    theory-engine/            # 音楽理論ロジック
    project-model/            # Project schema / validation
    midi-io/                  # MIDI import/export
    tutorial-engine/          # Lesson DSL / checker
    ui-kit/                   # 共通UI
  docs/
  tests/
```

## 3. アーキテクチャ図

```mermaid
flowchart LR
  Shell[Tauri Desktop Shell] --> UI
  UI[React UI] --> Store[App State Store]
  Store --> Theory[Theory Engine]
  Store --> Tutorial[Tutorial Engine]
  Store --> Audio[Audio Scheduler]
  Audio --> Worklet[AudioWorklet DSP]
  UI --> VocalCut[Local Center Vocal Reduction]
  Store --> BrowserRepo[Web: localStorage Repository]
  Audio --> AssetRepo[Audio Asset Repository]
  AssetRepo --> IDB[(Web IndexedDB)]
  Store --> IPC[Tauri: application-owned IPC]
  IPC --> Rust[Rust Persistence and File Backend]
  Rust --> DB[(SQLite)]
  Rust --> AssetFS[(content-addressed Audio Assets)]
  Rust --> FS[Project Import and Export Files]
  AI[Optional AI Coach] --> Store
```

## 4. パッケージ責務

### 4.1 theory-engine

責務:

- 音名とMIDI note変換
- スケール生成
- コード解析
- 度数判定
- コード機能判定
- 候補コード生成
- メロディ分析

非責務:

- UI描画
- 音声再生
- 保存形式

### 4.2 tutorial-engine

責務:

- Lesson DSL読み込み
- ユーザーイベントの受信
- Step達成判定と現在Project/UI状態の再照合
- Feedback生成
- 進捗保存用データ作成

DAW操作コース用のAppEvent(`track.added`、`clip.split`、`song.lengthChanged`、`notes.quantized`、`accompaniment.created`、WAVの形式つき`export.wav`)は、UIでなくstate層が採用後に1回だけ`publishAppEvent`で発行する。トラック追加と曲の長さは、全経路共通の`commitProject`で変更前後を比べて発行し、Undo/Redoでは発行しない。

Studio bridgeは採用済みProject参照を購読し、eventless編集、Undo/Redo、Project切替・読込をmicrotask単位でまとめて`TutorialEngine.reconcileProject`へ渡す。同期commit後のdomain AppEventを次stepへ再利用しない順序を保ち、lesson世代が変わった予約は無効化する。連続するstate-backed goalだけを最新状態で進め、最終stepの進捗を保存し、前stepのhintを消去する。

### 4.3 project-model

責務:

- Project schema定義
- Track/Clip/Note/Chord/Event型
- バージョン移行
- バリデーション
- AutomationLaneのimmutable add / update / remove / clear mutation
- Audio Clipの`audioWarp` timing point / pitch regionに対するimmutable add / move / split / merge / crop / rebase mutation

### 4.4 audio

責務:

- Transport
- Clock
- MIDI note scheduling
- Built-in synth/drum playback
- Basic effects
- Offline render(`renderProjectToWav`の`sampleRate` 44.1 / 48 kHz・`bitDepth` 16 / 24・`dither`。既定の16-bit・ディザOFFは従来とバイト一致、計画・予算は`WavRenderPlan.sampleRate / bitDepth`で拡縮する)
- ループ範囲の書き出し: `resolveExportRange`(project-model `export-range.ts`)がWAV・MIDI共通の範囲規則(整数tick、曲長で切り詰め、空は不可)を持つ。WAVは`WavRenderOptions.range`で`lengthBeats = loopEnd`のProjectを0拍からレンダーし先頭frameを切り捨てる。MIDIは`MidiExportOptions.range`(PPQ 480のtick。出力PPQが480以外なら`invalid-options`で拒否)で各MTrkのmessageを範囲へclipしてずらす。範囲はUI stateでschema変更なし。境界規則は`02_feature_specification.md`の10.1 / 10.2
- WAVのラウドネス(`apps/studio/src/audio/loudness.ts`、ITU-R BS.1770-4 / EBU R128): K-weighting、400 ms block・75% overlap、絶対gate −70 LUFS、相対gate −10 LU の統合ラウドネスと、4倍オーバーサンプリングの**true peak**(sample peakではない)。`renderProjectToWav`の`measureLoudness`は読み取り専用でbytesを変えず、`normalize`(既定OFF)は−14 LUFSへ向けた1つのgainを render済みchannelへin-placeで掛け、gainは−1.1 dBTPを上限に計算し、encode後のPCMを1チャンネルずつ復号して4倍true peakを測り直し、−1.0 dBTPを超えれば超過分だけ下げて最大2回再encodeする(limiterなし)。完全な400 ms blockがない・無音で測れない場合はgain 0でnormalize OFFとbytes一致。表示用`outputLoudness`はgain適用後のsampleを測り直した値(元+gainでは計算しない)。ディザは`encodeWav`内でgainの後に適用する。測定は約40 ms単位でevent loopへyieldし、`AbortSignal`で中断でき、追加のPCMコピーを確保しない(上限は2チャンネル・2^24 frame)。結果は`WavRenderLease.levels`で返り、設定はUI状態でProject schemaは変えない。`range`と併用した時は先頭を切り捨てた後のchannelを測定・gain・encodeするので、測定値は書き出す範囲だけのもの。ステム(`minFrames`)は`normalize`を使わない
- Audio Assetのchecksum付きresolve / decode cacheとAudio Clip window plan
- Audio Clipのpitch解析、versioned WSOLA派生PCM Worker、content-addressed single-flight LRU
- Transient center-vocal reduction and PCM 16-bit WAV encode

### 4.5 project-bundle

責務:

- `.ctsbundle` v1のdeterministic size projection、encode / decode、header / manifest canonicality検証
- canonical Projectとdistinct ready Audio Asset payloadのSHA-256順格納
- 128 MiB total、512 KiB manifest、16 MiB Project JSON、asset count / exact lengthのallocation前検査
- decode完了まで入力bufferをborrowするpayload view

非責務:

- repositoryへのstore、fresh Project ID採用、file picker、native path、derived audio cache

## 5. データフロー

### 5.1 ノート追加

1. UIでノート追加
2. Storeで編集候補を作成
3. project-model/codecで保存可能な候補か検証
4. 検証成功時だけprojectへ採用し、Autosave queueへ追加
5. theory-engineで採用済みノートのスケール/コード関係を分析
6. 採用済みの値から `note.added` を発行し、tutorial-engineへ送信
7. Audio schedulerとUIに採用済みprojectを反映

対象なし、同値変更、検証拒否ではproject/history/revisionを変えず、教材イベントも発行しない。`note.moved`はpitchまたはstartが実際に変わった確定編集だけに使い、velocity/lengthだけの変更では発行しない。

Piano Rollの固定編集音域はMIDI 36〜84（C2〜C6）とする。現在clip内のこの音域にある全ノートを、水平viewport位置にかかわらずノートDOM・選択・Velocity Laneの共通入力集合にする。importされた音域外ノートはprojectとexportに保持するが、この集合には含めない。

### 5.1.1 Piano Roll gesture transaction

1. `pointerdown`で主ポインターID、対象clip、選択ノートの完全スナップショット、zoom/grid/scale設定を固定する
2. `pointermove`はReactのローカルプレビューだけを更新し、Store mutationを呼ばない
3. 複数移動は掴んだノートを基準に共通beat deltaとscale補正前の共通pitch deltaを算出し、グループ全体の開始・終了・音域境界でdeltaを制限する。Scale Snap有効時は最終音を個別にスケール内へ補正し、元の音程間隔維持よりスケール内化を優先する
4. 一致する`pointerup`で最終座標を再計算し、`commitNoteUpdates`または`duplicateNotesAt`を1回だけ呼ぶ
5. batch actionは全候補を先に検証し、1回のproject commitで履歴・revision・autosaveを進め、採用済み最終値のイベントだけを発行する
6. `pointercancel`、予期しない`lostpointercapture`、ドラッグ中の`Escape`（IME変換中を除く）、clip切替ではプレビューを捨てる。補償commitは行わない

### 5.1.2 Store gesture transaction（フェーダー / パン）

ローカルプレビューを持たず、音を聞きながら値を変えるrange control（ミキサー / Track Listの音量・パン）は、Storeのgesture transactionで1ドラッグをUndo 1回にする。

1. フェーダー / パンのpointer gestureはアプリ全体で同時に1つだけとする。新しい`pointerdown`ごとに固有のtokenを作り、Store transactionを`{token, pointerId, projectId, activationId}`に束縛する。2本目のポインターや別フェーダーには所有権を移さない。
2. どのTrackでもTouch / Latch / Writeの記録pass中は、全Trackのpointer dragを拒否する。値も履歴も変えず、transactionを作らずに「オートメーションを記録中です」と理由と次の操作を通知する。音声録音中、Project操作中、local data消去中もtransactionを開かない。記録pass中のキーボード操作は従来どおりとする。
3. adapterの更新と終了は開始時のtokenで照合する。終了したtokenの`change`、`pointercancel`、`lostpointercapture`などは破棄する。ネイティブのrange入力イベントにpointer IDがない場合は、対応するpointerイベントからtokenを解決する。次の`pointerdown`には別のtokenを割り当てる。
4. transaction中の編集は通常の`commitProject`のgateを通し、live Projectだけを差し替える。一致する`pointerup` / `lostpointercapture`、control blur、window blur、`visibilitychange`、unmountで確定する。変更があれば履歴・revision・自動保存を各1回進める。window blurと`visibilitychange`ではadapterの操作状態も解除し、`pointerup`が届かなくても次のキー操作を通常の編集として処理する。
5. 一致する`pointercancel`、または共通keymapが受理した`Escape`で取り消す。開始時Projectの参照を復元し、履歴・revision・自動保存・transport・再生状態は維持する。再生中のRead scalarの復元はその再生sessionへ反映する。
6. Undo / Redo、音声録音開始（`tryBeginAudioRecordingOperation`）、Touch / Latch / Writeのpass開始、automation passのpunch-out commitは、開いているtransactionを先に確定する。Project切替・読込・新規作成・削除・取り込み（`runProjectOperation`）は開いているtransactionを取り消してから進み、activationで旧tokenを破棄する。同じProject ID・Track IDでも旧tokenのイベントは適用しない。
7. 自動保存とflushはtransaction中も開始時Projectだけを扱う。明示保存（Cmd/Ctrl+S）と緊急バックアップは`committedProject()`を書き出す。
8. `Escape`、`Delete`、Space、Cmd/Ctrl+Zのショートカットは、イベントの対象がinput / textarea / select / 編集可能要素の場合やIME変換中（`isComposing`または`keyCode` 229）は発火しない。window capture listenerとオートメーション点などのcontrol内Undoも共通keymapのガードを通す。WindowsのCtrl+Alt+Z（AltGr）はUndoに割り当てない。

### 5.1.3 Keymap

ウィンドウ単位のショートカットは`apps/studio/src/features/common/keymap.ts`の1表に置き、listenerは`matchShortcut`で解決する。Undo / RedoはmacOSでCmd+Z / Cmd+Shift+Z、それ以外でCtrl+Z / Ctrl+Shift+Zとする。既存のSpace（修飾キー不問）、Cmd/Ctrl+S（両OSでCtrl / Cmdどちらも可）、Piano RollのDelete / Backspaceは割り当てを維持する。§5.1.2の入力・IMEガードは全ショートカットに適用する。グローバル操作はmodal dialog表示中に抑止し、Spaceはボタンなどの操作要素にフォーカス中も再生を切り替えない。フォーカス中のオートメーション点や鼻歌候補のUndo / Redoは同じkeymapから解決し、`preventDefault`済みのイベントをウィンドウ側で無視する。

Alt/Option複製は移動閾値と最終配置差分を満たすまで永続IDを作らない。ベロシティと長さだけの確定は`note.moved`を発行しない。

右端のダブルクリック追加は`clip.lengthBeats - durationBeats`を最大startとしてclampする。量子化の最近傍グリッドがこの最大startを越える場合は、その手前の最後の有効グリッドを採用し、batch全体を無効化しない。

キーボード編集も同じbatch actionを使う。非repeatのArrow/Shift+Arrow/PageUp/PageDownごとに候補を純粋計算し、`commitNoteUpdates`を最大1回呼ぶ。選択群の時間・音高・長さ・強さは共通deltaを境界内へ制限し、同値ならcommitしない。Scale Snapの上下移動は入力と同じ方向だけで次のスケール音を探索し、C2〜C6境界までに候補がなければ逆方向へ移動せずno-opにする。時間方向だけを要求した移動またはCmd/Ctrl+Dの共通beat deltaがclip境界で0になる場合は、Scale Snapによる音高差だけを生成せず、commit・ID生成とも行わない。Cmd/Ctrl+Aは現在clipの固定編集音域C2〜C6全体を水平viewport位置にかかわらず選択し、importされた音域外ノートは対象外とする。Cmd/Ctrl+Dは全配置検証後の`duplicateNotesAt`でIDを生成する。

`(any-pointer: coarse)`では、hybrid端末を含めてノートのpointer hit targetを最低24×24 CSS pxにする。固定編集音域内にノートがない空グリッドはpointer captureや`touch-action: none`でbrowser/WebViewのnative pan・scroll gestureを奪わない。Velocity Laneには固定編集音域内のノートだけを渡し、可視バーの値比例高を維持しながら透明な疑似要素だけを44px以上のhit領域にする。

ノートDOMは直接フォーカスするroving tabindex方式とし、常に固定編集音域内の実ノート1音だけを`tabIndex=0`にする。削除・複製後はpending focusをReact stateに保持し、ref mapで対象DOMを解決して`useLayoutEffect`で描画直後に次の音またはグリッドへフォーカスする。TransportのUndo/Redoボタンをクリックした場合、フォーカスはクリックしたボタンへ移り、Piano Rollはノートへ勝手に引き戻さない。無効になったroving IDだけを描画時に固定編集音域内の安全な音へフォールバックする。

### 5.2 コード変更

1. Chord Trackでコード変更
2. Chord parserで解析
3. 度数/機能/構成音を算出
4. Piano Roll overlay更新
5. Bass/Melody suggestions再計算
6. Lesson判定

### 5.3 MIDI import transaction

1. file sizeとSMF headerを検証し、Format 0 / 1をbounded parserで`ParsedMidiFile`へ変換する
2. noteを持つ`MTrk index × channel`を、MTrk index→channel昇順でgroup化する。noteのないconductor MTrkは除外する。parserの`hasExplicitName` provenanceを使い、非blankな明示FF 03名は`Track N`も保持し、欠落・blankで合成した名前だけをfile stem由来名へfallbackする
3. pitch / start / duration / velocityとtick 0のCC7 / CC10をProject候補へ写す。FF 59 key signatureもbounded IRへ収集するが、現在のtempo / 拍子map、そのcompatibility mirror、key / scaleは候補へ上書きせず、初期差と途中・複数変化を件数category付きwarningへ集約する
4. channel 9 groupは、全noteが対応GM 6 pitch、duration 0.25 beatと受け入れ先Projectのcompiled拍子map上の16 steps/bar位置からsource PPQで0.5 tick以内、lane / step重複なしを満たす時だけdrumへ変換する。可変拍子上でexactに表現できない音を近いstepへ移さず、1件でも条件を外れればgroup全体を元beat保持のinstrument noteへfallbackする
5. 全groupを既存Projectへ加えた単一候補を作り、project codecで1回だけvalidationする。成功した候補だけを`applyProjectChange`で1回commitする
6. commit成功後に限り、先頭の追加Track / Clipを選択し、Track種別に応じてPiano RollまたはDrum Editorへ移す。warningがあれば全件を返し、Project dialog内のresult cardを確認するまで自動dismissしない

parserはCPU / memory / event countを上限内に保ち、invalid UTF-8 fallback、duration 0、未完了Note On、孤立Note Offをraw event列ではなく種類別のbounded countとして返す。usable noteがある場合は該当eventを候補から除外してwarningを出し、usable noteがない場合は失敗にする。Program / Bank、marker、variable tempo / meter / key signature、初期key差、tick 0より後のchannel automation、C2〜C6外noteも明示的なwarning分類を持つ。

Project dialogはbrowser file readまたはnative picker / gateway開始からimport完了までbusy ownershipを持つ。`closeDisabled`で閉じるbutton / Escape / backdropを遮断し、dialog contentをdisabled fieldsetで包んでrename / tab / create / load / delete / importを同じ期間すべて停止する。resolve / rejectの`finally`で両lockを一括解放する。transaction開始時のproject ID / activationを固定し、file read / gateway例外、parse中のproject切替、codec拒否、Track上限を含むmapping拒否、commit拒否の全failure pathでMIDI transactionはProject / history / revision / autosave queue / selection / active viewを変更しない。UI errorは共通helperで曲・選択・表示が不変という保証をちょうど1回付ける。成功結果だけが`trackCount`、`noteCount`、全warningを返す。

drum Clipの表示小節数はdomain値を変更せず、Clip開始位置からcompiled拍子mapをたどって導出する。beat 0だけの固定mapでは`max(1, ceil(lengthBeats / beatsPerBar))`と一致する。cellは共通`drumStepToBeatOnTimeline`が返すbeatがclip終端未満の時だけ編集可能にし、partial final barの終端以降をdisabledにする。pattern適用も同じprojectorで全local barをたどり、clip外hitを生成しない。表示・pattern適用のためにClip lengthをpaddingしない。

高密度drum変換は`clipStartBeat + stepsPerBar`単位で`compileDrumStepProjector`を1回だけ作り、拍子境界のclip-local bar閾値を再利用する。compileは拍子map件数Mに対してO(M log M)以下、各step lookupはO(log M)以下とし、validation、schedule budget、ライブ/WAV event抽出、pattern適用、Drum Grid、MIDI入出力、Rust保存検証でeventごとのmap再走査を禁止する。validationはtempo / time-signature map、曲長、derived bar数の整合性を先に確定し、不正な外部入力ではprojectorをcompileしない。

### 5.4 MIDI export projection

- writerはStandard MIDI File Format 1を生成する。単一conductor MTrkにはtrack name、Projectのtempo / time signature map全event、chord開始tickのmarkerを置き、各instrument / drum Trackは独立MTrkへ出す。各mapの先頭eventはtick 0である
- 各part MTrkの最初のeventはtick 0のFF 21 MIDI Portとする。0-based melodic index `i`は`port=floor(i/15)`とchannel `[0..8, 10..15][i%15]`、0-based drum index `j`は`port=j`とchannel 9を使い、Project上限まで`port/channel` pairを一意に保つ。その後にtrack nameとCC7 / CC10をtick 0へ置く
- Projectの128 Track上限まで扱い、曲名・Track名・markerはUTF-8の実byte長4,096以下を必須とする。event budget、tick範囲、4,097 bytes以上のtextなどを検出した場合、部分的なSMFをcallerへ公開しない。MIDI note occurrenceの量子化可否を調べるallocation-free workもexport全体で累積し、event上限の半数を越える前に型付きで拒否する
- authored / realized note pitchは整数0〜127、note / drum velocityは整数1〜127、Track volumeは有限0〜2、panは有限-1〜1、drum laneは既知6種であることをwriter境界でも検証する。列挙した値に1件でも不正があればSMF全体を`invalid-project`として失敗にする。in-memory Projectの`swing`は書き出し時に0〜60へclampし、非有限値は0として扱う
- P54: `MidiExportOptions.includeProgramAndKey`(既定true)でProgram ChangeとKey Signatureを足す。conductor Trackにはtick 0にFF 59を1件、各instrument part MTrkにはCC10の直後(どのnoteより前)のtick 0にProgram Changeを1件置く。drum Trackは書かない。falseのときはP54前のbytes・`eventCount`とbyte単位で一致する。新しいeventは`maxEvents`予算へ数える(`budget.reserve`。meta eventも除外しない。conductorは+1、instrument Trackごとに+1)ため、onとoffで`eventCount`が違う。`key` / `scale`が未対応の値ならonのときだけ`invalid-project`で拒否する。固定goldenとlegacy parityのテストはfalseで固定し、goldenは再生成していない
- chord realizationとport allocationの前に、Clip `trackId`と包含Track IDの一致、instrument↔MIDI / drum↔drum / audio↔audioの型対応、`notes` / `drumEvents` / `drum settings` / `audioAssetId`のpayload exclusivityを検証する。正しいautomation Clipとaudio Trackはlossy projectionとして許可するが、part MTrk / eventへ出力しない
- MIDI Clip noteはproject-modelの共通occurrence projectorを使う。`loop=true`では自然周期`max(start + duration)`、half-open clip終端、最終partial duration短縮をライブ/WAV/MIDIで共有する。MIDI writerは各occurrenceの絶対beatを個別にtickへ丸め、clip終端tickへ収まる正durationを表現できない断片を省略する。aliasはsource notesとinstance start / length / loopを組み合わせる
- part MTrkの全messageを組み立てた後、serialization前にNote Offを同tickのNote Onより先に並べる同じ規則でboundaryを走査する。channel/pitchがactiveな間の次Note OnはMIDI Note Offの対象instanceが曖昧なため`overlapping-note`でfail closedする。authored notesだけでなくlinked/loop occurrence、realized chord、drumを同じ検査へ通し、別part destinationとexact adjacencyは許可する
- MIDI codecの契約はnormalized projectionである。clip / loop / alias / preset / effects / mute / solo / groove / section / chord semanticsを含むProject集約のexact roundtripはproject-model codecと`.ctsproj.json`だけが担う
- drum MIDI writerはaudio occurrence resolverを呼ばず、保存済みstep / velocityを1回だけSMFへ写す。swing、probability、humanize、seed、mute / soloをbakeせず、drum `Clip.loop`も展開しない。このlossy境界はWAVおよびexactな`.ctsproj.json`と区別する
- v11 resolved mode(`swing > 0 || hiHatChoke === true`)では、MIDI Clip note・realized chord voice・drumの発音、省略、終端を共通の480 PPQ resolverから受け取り、出力PPQへの換算だけを行う。出力PPQで省略を判定し直さない。drumはprobability・humanize・choke・同一tickの統合もWAVと同じ呼び出しで解決する。resolved modeのSMFは要求されたPPQ(`MidiExportOptions.ppq`)を黙って480 PPQに置き換えて書き、live / WAVで別tickの発音が1 tickへ潰れないようにする。実際に書いたPPQは`projectToMidiResult`の成功結果の`effectivePpq`で分かる(legacy modeでは要求値のまま)。drum noteの長さは固定長・同一pitchの次のonset・チョーク位置の最小値なので、チョーク位置より前にnote-offが来ることがある(仕様)。書き出し前にlive / WAVと同じ`assertScheduleEventBudget`を同じ時点で呼び、上限超過は同じlimit / observedの`event-limit-exceeded`で拒否する。MIDIの`maxEvents`はprobabilityを解決する前の潜在drum hitを数える(probability 0のhitも数える)。live / WAVのschedule preflightも同じ時点で数えるので、3経路の判定は一致する(仕様)。legacy mode(`swing === 0 && hiHatChoke === false`)では上の2項のmain(v10)経路を使い、SMF bytesもmainと一致する

### 5.5 カラオケ作成transaction

1. browser `File`またはnative専用`file_open_audio` commandから、128 MiB以下のWAV / MP3 / M4A / AACを取得し、拡張子とcontainer構造、実byte長を検証する。native responseはbasenameとbytesだけで、絶対pathを含めない
2. containerのchannel metadataに加え、WAVのPCM / IEEE float32 frame数、MP3 / ADTS AACの宣言frame列とdecoder再同期候補、非fragmented AAC-LC M4Aのcodec設定・time-to-sample・sample count・chunk layout・`mdat` exact coverから、正規container時間とdecode allocation時間上限を分けて導出する。MP3は同一stream構成で前後に連続する再同期候補だけを数え、payload内の孤立したheader類似byte列による過大見積りを避ける。`AudioContext.decodeAudioData`前にbrowser presentation時間と正規container時間を300秒＋format / sample rate別のbounded codec padding以下、decode上限をcontainer＋2秒以下へ制限する。duration tableのないADTS AACはbrowser presentationの過大推定を許し、完全走査したframe列を正本にする。正規container / 再同期上限はdecode phaseと最大5分のoutput phaseを別々に積算した384 MiB working memoryへ使う。decode後に残ったcodec paddingだけはchannel dataのzero-copy prefix viewで300秒へ切り詰め、それ以外の超過、container内の時間・sample rate・sample数・offset不一致、ALAC / HE-AAC / fragmented MP4を拒否する。192 MiB output上限をdecode前後で検証し、左右差RMSが閾値未満のnear-monoはoutput allocation前に拒否する
3. chunk単位でMid / Sideへ変換し、presetの中央軽減率を適用する。2次Butterworth low-passで中央低域を保護し、peak超過時だけ全体を減衰する
4. chunk単位でPCM 16-bit WAVへencodeし、phase / progressをUIへ返す。各chunk間でevent loopへyieldし、AbortSignal / generation不一致なら一時結果を破棄する。Abort APIを持たない音源確認用Blob readと、decode用Blob read + `decodeAudioData`は別々のapp-scoped single-flight leaseで実settleまで追跡し、dialogを閉じた後の並行read / decodeとmemory budget迂回を禁止する
5. 元音源と生成WAVのobject URLをA/B previewで共有位置へ同期し、nativeは既存のatomic WAV export、Webはdownloadを使って`<source>_karaoke.wav`を保存する

このtransactionはtool-local stateだけを所有し、Project Store、history、revision、autosave、repositoryへdispatchしない。source変更、cancel、dialog unmountの全経路で世代を無効化し、追跡中のdecode jobがsettleした時点でobject URL、AudioBuffer、生成bytesへの参照を解放する。network APIは呼ばず、ML stem separationとは別機能である。

### 5.6 鼻歌transcription transaction

1. マイク入力はユーザーgestureから`getUserMedia({ video: false })`を要求し、echo cancellation / noise suppression / auto gainを無効希望として渡す。AudioWorkletは最大2 channelのraw PCMをbounded chunkでtransferし、monitor graphをgain 0でdestinationへ接続してfeedbackを作らない。exact 60秒frame cap、0.5秒最小長、single-flight capture lease、track-ended、Abort、flush timeoutの全経路でtrack / graph / AudioContextを解放する
2. Web / Windowsは同一originのaudio-only要求だけをPermissions Policyで許可する。macOS bundleは`NSMicrophoneUsageDescription`とaudio-input entitlementを持ち、Linux WebKitGTKは`UserMediaPermissionRequest`のaudio-onlyだけをallowしてvideo / mixed requestをdenyする。camera権限、native command、network接続権限は追加しない
3. file入力はVocal-cutと同じstrict source parser / native basename+bytes gatewayを使い、32 MiB、60秒、mono / stereo、256 MiB working memoryへ狭めてpreflightする。マイク録音はchunk列と最終連続PCMの同時保持を含む208 MiB capture reservationを保持し、終了後に実PCM量から解析reservationへ切り替える。両経路とも384 MiB shared audio resource ledgerを迂回しない
4. decodeまたは録音後PCMを非破壊で検証し、極性整合mix、anti-alias low-pass、8 kHz resample、50〜1,000 Hz pitch frame解析をchunked async pipelineで実行する。全sampleの有限性とPCM byte上限は解析signal確保前に検査する。同じ8 kHz signalから最大512件のwaveform min/max、既存frame列から最大3,000件の時刻 / fractional MIDI / confidenceだけを投影し、PCMとAudioBufferをresultへ含めない
5. pitch frameを無声区間、中央値、semitone hysteresisで単音note候補へまとめる。強い第2倍音はfundamental energyと倍周期scoreを併用してoctave候補を補正する。候補はtransient stable ID、開始 / 終了、MIDI、confidenceへ正規化し、60 ms最小長、非重複、512件上限をpure editing domainで検証する
6. 候補のpitch / position / boundary修正、split / merge / 除外とbounded Undo / Redo、target Clip、quantizeはReact local stateに保持する。source変更、cancel、失敗、unmountでは候補historyと表示投影を破棄する。確定時だけcurrent draftをseconds→beats mappingとproject validationへ渡し、`replaceClipNotes`の単一changeで全notesを採用する

decode / analysis失敗、cancel、0件、512件超、mapping / commit拒否ではProject fingerprintを変えない。current schema v12ではcompiled tempo mapの共通seconds↔beat resolverを使い、beat 0だけの固定mapも同じ経路で従来と同じ結果にする。

### 5.7 Track管理transaction（Batch 3 + Audio Track + Bus routing）

1. UIはcommand引数だけを組み立て、追加・複製・改名・並べ替え・削除・preset / routing変更の候補Projectをdomain actionで作る。instrument / drumは0..project song endの空Clipを1つ持たせ、Audio Trackは後述のimport transactionがcanonical asset全rangeを参照するClipとともに先頭Master直前へ挿入する。BusはClip / instrumentなしで作り、main outputをMasterにする
2. 複製はTrack ID、Clip ID、Note / DrumEvent ID、Effect IDをすべて新規発行し、先に作ったTrack内Clip ID mapで`aliasOf`を複製先へ張り替える。main outputとsource所有sendを複製し、send IDをfreshにするが、複製元Busへのincoming routeは複製しない。削除は自身のoutputとsource / target sendを除去し、削除Busへのincoming main outputをMasterへ戻す。Master対象、外部Trackへのalias、dangling / chainを候補生成段階で拒否し、codec検証も省略しない
3. 改名はReact local draftで保持し、確定時だけtrimした値を渡す。schema v4では`Track.role`を教材 / 伴奏の正本にし、名前にかかわらず改名を許可してroleを保持する。学習role Trackの削除はdomain境界で保護し、一般Trackが予約名を使ってもroleを推測しない。複製先は`general`へ戻す
4. synth preset actionは`listSynthPresets()`が返すcanonical 4 keyだけを受理する。既存aliasの表示解決とProjectへの書換えを分離し、利用者の確定操作なしにlegacy値をmigrationしない
5. `commitProject`は候補全体をcanonical encode / validationし、採用時だけhistory、revision、autosaveとselection reconciliationを1回進める。128 Trackまたはcodec上限超過、stale ID、Master / 学習role保護、invalid name / preset、no-opではProject参照と全付随stateを変えない
6. playback schedule、AutomationLane、TrackGraphはsession開始時snapshotであるため、採用されたTrack / Clip構造、semantic role、tempo / 拍子map、曲長、preset、automation lane、routingのsource / target / position / edge集合変更をcommit境界で停止し、有限な現在playheadを保持する。sendのgain / enabledだけは既存edge gainを10ms平滑更新する。AutomationLaneが1件以上ある時のmixer / effect変更も原則停止する。live write pass中に開始時Readだった別Trackのvolume / pan scalarだけを変える場合はpassをexact rebaseし、effective Read laneがないtargetだけはAudioParamを更新してsessionを維持する。laneがあるtargetは最初のpoint前または次loopで古いscalarが再予約されるためsessionを停止し、次のplayで新snapshotからclock / topology / voice / AudioParam commandを再構築する。改名、mixerに無関係なevent編集、拒否、no-opでは予約済みautomationへ触れずsessionを停止しない

Track管理はschema v12 aggregate codecを正本にし、Undo/Redo、SQLite autosave、`.ctsproj.json`へrole、Audio metadata、Audio Clipの`audioWarp`（`formantMode`を含む）、take folder、automation bypass、Global / TrackまたはMaster Read、routingを含めて保存する。Audio Trackはproduction追加・再生・非破壊編集、stereo Busはproduction追加・routing・insert処理へ接続済みである。

### 5.8 Project schema v12 aggregate boundary

- current schemaは12。v6→v7は`automationReadState: { globalEnabled: true, disabledTrackIds: [] }`だけを加え、v7→v8は`schemaVersion`だけを更新する。v7では不正だったMaster automationを移行時に許容せず、canonical v8から最初のeffective Masterのoutput volumeだけを新たに表現できる。v8→v9は既存Clipを変えずoptionalな`audioWarp` timing / monophonic pitch metadataを追加し、v9→v10は既存`audioWarp`へ`formantMode: 'off'`を追加して既存の可聴結果を変えない。canonical v10は`off | preserve`を必須とする。v10→v11は`swing: 0`と`hiHatChoke: false`を追加し、v11→v12は版番号だけを更新する。
- `lengthBeats`、`tempoMap`、`timeSignatureMap`を時間の正本にし、`bpm` / `timeSignature` / `lengthBars`は旧consumer用mirrorとして検証する。project-modelはcompiled immutable indexからbeat↔seconds、bar↔beatを変換する。
- v2→v3は保存順で最初の正規化済みChord / Chords / コード、Bass、Melody instrument Trackだけを学習roleへ移す。TypeScriptとRustはECMAScript `String#trim`相当（BOMを含みNEXT LINEを含まない）を共有する。legacy audio参照は決定的な`unresolved` AudioAssetへ保持し、raw object全体の既存IDと衝突しないmigration IDを使う。
- AutomationLaneはnon-Master Trackのvolume / pan、instrument Trackのcutoff、canonical Track順の最初のeffective Masterのoutput volumeを対象にする。Master panとlater MasterはTypeScript / Rust両境界で拒否する。`bypassed: false`ではpoint前を基準値、point間をhold / linearで評価し、`bypassed: true`ではpointを保持したままcommandを0件にして基準値を使う。lookahead windowはhalf-openを保つが、曲末の最終windowだけexact end pointを含め、release / insert tailへ終値を維持する。beat-linearなlinear区間はtempo change beatごとに補間値commandへ分割し、seconds-linearなWeb Audio `linearRampToValueAtTime`と同じ曲線にする。同じbeatのlane point / tempo change / window endは1 commandへ決定的にまとめ、loop境界だけは前cycleの終値と次cycleのhold resetをこの順で残す。ライブ、full WAV、selected Track WAVは同じcommand plannerとProject snapshotのtempo change列を使う。
- liveとWAVは、instrument Trackの各シンセvoiceにあるlowpass filterの`detune`へ、cutoffのオクターブ差を1200倍したcent値を直接予約する。各voiceは発音位置の値から始まり、release中も曲線をたどる。基準値は0で、全点0またはReadが無効なlaneは`detune`を操作しない。
- production lane editorはProject point列を正本のまま保持し、viewport内と選択pointだけを決定的に最大400 native controlへ投影する。curve segmentはhold / linear / jump別の最大3 SVG pathへ集約し、transportの30 Hz playhead購読は専用leaf componentへ隔離する。pointer previewはこのbounded controlだけを動かし、Project curveとhistoryはpointerupまで変更しない。
- `compileAudioRouting`は全non-Masterのexact 1 outputとsendをstable DAGへ正規化する。output/send合わせて1,024 edge、sourceごと16 sendを上限とし、無効・gain 0のsendもcycle検査へ含める。live / WAVは同じcompiled planからTrack graphを未接続で全確保した後にedgeを接続し、途中失敗時は全nodeをrollbackする。channel基礎node、insert、live meter、route edge、Master meterを合計するstatic node preflightは4,096を上限とし、起動 / WAVでは最初のAudioNode前、再生中のeffect変更では既存channelを1つも更新する前に再検査する。上限超過またはlive insert再構築失敗では採用済みProjectをUndo可能なまま残し、旧session全体を破棄してresource-limitを表示する。互換性のためsource main pathはvoice→audibility gate→pre tap→fader→insert→pan→post tapを維持し、pre-sendはfader / insert前、post-sendはpan後から取る。Bus soloは関係する上流・下流edgeだけを開き、上流sourceの無関係なMaster直通edgeを開かない。
- `ready` AudioAssetはchecksumとdecode前metadata、Audio Clipはasset IDとframe単位のsource range / fade / gain、必要な時だけ`audioWarp`を持つ。AutomationLaneはnon-Master Trackのvolume / pan、instrument Trackのcutoffまたはeffective Masterのoutput volume target、point、hold / linear補間、bypassedを持ち、同じcommand resolverをlive schedulerとfull / selected Track WAVへ接続する。
- TypeScript codecとRust native persistence境界はcanonical schema v12 JSONを同じrequired-field / unknown-field / routing DAG / take-comp / automation target / Read / audioWarp相関条件で受理・migrationする。binaryと派生PCMはJSONへ埋め込まず、AudioAsset checksum / byte lengthで別のcontent-addressed repositoryを参照する。

schema v12 aggregateとAudio Asset repositoryは正本を分離する。Project JSONは編集意味、Audio Clipのtiming / pitch metadataと`formantMode`、take comp、automation bypass、Global / TrackまたはMaster Read、確定済みautomation curve、routing、content identityを保持し、repositoryはimmutable binaryを保持する。解析候補、解析waveform / pitch frame、派生PCM cache、A/B状態はruntime-onlyである。Audio Clipのproduction配置・再生・trim / gain / fade / loop / split / duplicate / delete、初期Elastic Audioとoff / preserve、既存Clipからのtake grouping / comp範囲編集は実装済みである。manual formant / vibrato編集、polyphonic pitch、take / loop warp、phase-coherent multitrack、audio quantize / groove、Master pan、later Master、insert / send / tempo automation、modulationと高度write modeは後続である。

#### 5.8.1 Automation lane editing transaction

1. UIは`selectedTrackId`とvolume / pan target、snap済みbeat、value、outbound interpolationだけをcommand引数にする。Inspectorの入力途中とlane上のpointer previewはcomponent local stateに留め、Enter / blur / pointerupなどの確定境界までProjectへ書かない。
2. project-modelのpublic mutationはsource Projectをcanonical codecで先に検査し、non-Master volume / pan、instrument Trackのcutoffまたはeffective Master volume target、曲内beat、target別value範囲、`hold | linear`、同一lane内のbeat衝突、lane / point上限をno-throwのtyped resultで検査する。最初のpointで`bypassed: false`のtarget laneを遅延作成し、全Project entityと衝突しないlane / point IDを同じ予約集合から発行する。更新後はbeat昇順へ並べ、最後のpoint削除またはclearでは空laneを除去する。
3. `setAutomationLaneBypassed`はlane IDとbooleanだけを受け取り、target / point / ID / Track scalarを保持して`bypassed`だけをimmutableに変更する。同値は元Project参照のsemantic no-op、missing laneと非booleanはtyped failureである。Bypass中のpoint add / update / removeは状態を暗黙にReadへ戻さない。
4. 候補Project全体もcanonical codecを通過した場合だけStudio actionが開始時のProject参照へcompare-and-swapする。成功したadd / update / remove / clear / Read-Bypass切替は各1 Project change、Undo 1回、save revision 1回で、semantic no-opは元Project参照を返し、stale snapshot、busy operation、invalid source / candidateではProject、history、revision、selection、transportを変更しない。
5. 採用されたlane編集またはRead / Bypass切替はsession snapshotを無効化するため、active playbackを1回停止して有限なplayheadを保つ。accepted切替は既存runtime stop境界を呼んでnatural drainも破棄し、次のplayback requestが新Projectからautomation commandを再構築する。no-opと拒否ではactive / draining sessionへ触れない。
6. snapは入力正規化でありschema fieldを追加しない。schema v3で導入したtarget、point ID、beat、value、interpolation、schema v6の`bypassed`、schema v7の`automationReadState`をcurrent SQLite autosaveと`.ctsproj.json`でexact roundtripする。live lookahead、transport loop、可変tempo分割、offline WAVは`globalEnabled && !disabledTrackIds.includes(trackId) && !lane.bypassed`を判定する同じresolverを使い、effective Readがfalseなら全windowで空command列を返すため、Editor固有の可聴判定を作らない。
7. Trackまたはeffective Master / Global Readのproduction controlは同じ永続stateを変更するが、live write-mode captureは次節のruntime transactionで扱う。Master pan、later Master、insert / send / tempo parameter、MIDI CC / LFO modulationは対象外とする。

#### 5.8.2 Automation Read / Touch / Latch / Write runtime transaction

1. Storeはautomation対応Trackごとの`AutomationWriteMode = read | touch | latch | write`、Armed / Writing、touch中target、pass ownershipをrenderer runtimeだけに保持する。Project activationは全TrackをReadで初期化し、modeをProject codec、history、SQLite、`.ctsproj.json`、OpenAPIへ投影しない。
2. 再生graphのattach時に1件でもRead以外の対応Trackがあれば、project-modelの`beginAutomationPass`へnon-Masterとeffective Masterのmode、有限な開始beat、exact Project参照を渡す。passは開始時Projectのcanonical fingerprintとdeep-frozen snapshotを所有し、live操作中はProject / history / revisionを変更しない。音声録音中、stale activation / playback、無効Track / modeではgraph override前にfail closedする。
3. Mixer / Track Listのnon-Master volume / panとeffective Master volumeは共通gesture adapterを通す。記録pass中は§5.1.2に従いpointer dragを拒否する。矢印 / Home / End / PageUp / PageDownの記録操作はkeydownで開始し、keyupまたはblurで終了する。live graphは対象AudioParamだけのscheduled curveをcancelしてmanual overrideを所有し、Touch releaseはtempo map上の100 ms後に開始前curveへ復帰、Latch / Writeはパンチアウトまでoverrideを維持する。両Master faderは同じruntime gesture値を購読し、片方の操作中も表示を一致させる。
4. Touchは接触区間だけを置換し、release後100 msのlinear return boundaryで開始前curveへ戻す。Latchは最初の接触からhalf-open punch-outまで最後のsampleを保持する。Writeはpass開始時にnon-Masterのvolume / pan両target、effective Masterのvolume targetを開始時Track scalarでcaptureし、接触がなくても対応curveを置換する。既存laneの`bypassed`、Global / TrackまたはMaster Read、対象外point object / IDは保持し、sampleはvolume 0.001、pan 0.0005の最大再構成誤差で決定的に削減する。
5. 停止、自然終了、seek、loop右端、mode / Read / Bypass変更、Undo / Redo、Project activation、native close、pagehideは同じpunch-out pathを使う。終了beatをProject範囲へclampし、source exact参照 / fingerprint、lane / point上限、fresh global ID、candidate codecを検証してから、開始時Projectへのstrict CASをProject変更・Undo・save revision各1回として採用する。commit拒否ではpassをretry可能なまま保持し、pagehideだけは同期確定できなければProject no-opでcancelする。
6. active pass中に許す並行Project変更は、開始時Readだった別Trackのvolume / pan scalarだけである。exact source参照とfingerprintに対する2段階rebaseでpassのfrozen baselineを維持する。effective Read laneがないtargetだけをlive graphへ反映し、laneがあるtargetはcommit後にsessionを停止して古いbase予約を破棄する。Write / Touch / Latch Trackのscalar、lane / routing / effect / noteなどとの混在候補はpassを失わずatomicに拒否する。
7. 確定curveは通常のschema v8 `AutomationLane`として次のlive再生とfull / selected Track WAVの共通resolverへ入り、記録時modeはbounce結果を変えない。成功したpunch-outまたは明示cancelと同じCoordinator transactionでWriteをTouchへfallbackし、React mount有無に依存させない。point / lane上限、CAS競合などで確定に失敗したpassは理由をUIへ公開し、明示cancelだけが部分curveを採用せずoverrideを解放してtransportを停止する。Master pan、later Master、insert / send / tempo、MIDI CC / LFO、Trim / Relative / Cross-Over / Fill、parameter group単位のSuspend、複数loopへ連続記録するpass managementは別gateとする。

#### 5.8.3 Tempo / 拍子map editing transaction

1. UIは選択event IDと、tempoの`beat / bpm`または拍子の`beat / numerator / denominator`だけをlocal draftからcommandへ渡す。beat 0 anchorの位置・削除controlは無効にし、値だけを更新できる。
2. project-modelのpublic mutationはsource Projectをcanonical codecで先に検査し、有限な曲内beat、BPM 20〜300、拍子1〜32 / 分母2・4・8・16、map上限、global ID、厳密昇順、同beat衝突をno-throwのtyped resultで検査する。新規追加と移動先は`0 <= beat < lengthBeats`、拍子eventの追加・移動はさらに直前segmentの小節境界に限定する。canonical sourceで既に`beat === lengthBeats`にあるeventだけは、同じbeatでの値更新 / no-op、曲内への移動、削除を互換操作として許す。
3. 拍子候補は後続eventを含む全segmentと`lengthBeats`終端をcompileし、全てが小節境界になる場合だけ`lengthBars`を再導出する。終端exactの拍子eventは長さ0の最終segmentとしてcanonical validatorと同じく許容し、他のmap eventを更新・削除した候補も再計算できるようにする。先頭eventの値を変えた候補では`bpm` / `timeSignature` mirrorも同じimmutable candidate内で更新する。
4. candidate全体がcanonical codecを通過した時だけStudio actionが開始時Project参照へcompare-and-swapする。成功したadd / update / move / deleteは各1 Project change、Undo 1回、save revision 1回で、semantic no-op、stale snapshot、busy operation、invalid source / candidateではProject、history、revision、selection、transportを変更しない。
5. 採用されたmap変更は再生session snapshotを停止し、有限なplayheadを保持する。次のplayback / metronome / WAV / MIDI / timelineは既存のcompiled musical-time indexを再構築するため、Editor固有の変換器を作らない。map entity自体はschema v4から変えず、current schema v12へそのまま保存する。
6. 連続tempo ramp、音声からのtempo追従、AutomationLaneのtempo targetは別の品質gateとし、このtransactionに予約fieldを先行追加しない。

### 5.9 Audio Track import / content-addressed transaction（Batch 5）

1. Web / native gatewayから得たWAV / MP3 / M4A / AAC bytesを共通source parserへ通し、入力128 MiB、decode後1〜2 channel、canonical WAV 128 MiB、decode Float32 PCM 256 MiBをallocation前に検査する。descriptor未確定のWeb入力はBlob全読込inspect前に`2 × source + retained decoded cache`を予約し、descriptor取得後にplanner peakへ原子的にresizeする。decode用AudioContextが要求48 kHzを無視した時は実sample rateで再preflightする。さらにdecode peakを`2 × source + decoded Float32`、canonical peakを`source + decoded Float32 + 必要時のresample Float32 + PCM16 WAV`、persist peakを`source + decoded Float32 + 8 × PCM16 WAV`としてsafe integer加算し、最大384 MiBを越える入力をdecode前に拒否する。8倍の保存envelopeはWeb dedupeの明示5copyとnative IPC body clone / read-backを保守的に覆う。
2. `decodeAudioData`結果のframe / duration / sample rateを再検証し、必要なら`OfflineAudioContext`で48,000 Hzへresampleする。channel数は1〜2を維持し、chunked encoderでPCM 16-bit WAVへ正規化する。正規化後bytesのSHA-256と実byte lengthをcontent identityにする。
3. Webは専用IndexedDB、nativeはapp dataの`audio-assets-v1/sha256`へ保存する。nativeはprivateな`.staging/<sha256>.tmp`へwrite / fsyncし、length / SHA-256を再読込照合してからatomic renameし、final objectも再検証する。同一checksumの既存objectは内容を再検証してdeduplicateする。
4. binary保存後、import開始時Project参照がまだcurrentである場合だけ、`ready` AudioAsset metadata、Audio Track、Audio Clipを1回のProject CAS / Undo stepとして採用する。cancel、I/O、decode、codec、stale snapshotではProject / history / revision / selectionを変えない。保存済みbinaryがorphanになってもmetadataを部分commitしない。
5. native repositoryのinitializeはvalid staging objectをroll forwardし、破損stagingを削除する。その後、全retained `project_generations`と`project_crash_drafts`のschema v1〜v4 payloadから到達checksumを集め、未到達objectだけを削除する。future / corrupt payload、unsafe directory entry、65,536 object超過では削除をfail closedし、現在headだけを根拠にUndo / branch用assetを消さない。
6. canonical saveとcrash draft stageは、全`ready` assetのobject、実byte length、SHA-256をSQLite transaction前に検証する。missing / changed binaryを含むProjectはnative保存を成功扱いにしない。起動・load時のStudio storeはmetadataを変更せず`missing / changed / unavailable`のruntime issueを付ける。
7. 端末全消去は既存marker / repository sealの同じ不可逆境界でSQLite familyに加えて`audio-assets-v1`全体を削除する。symlink / reparse / hardlink / unknown filenameを追跡またはbest-effort削除せずfail closedする。外部へ書き出したWAV / Project JSONは対象外である。

importはapp-wide leaseを1件だけ取得する。cancelは待機中UIを先に戻しても、browserの`decodeAudioData` / `OfflineAudioContext.startRendering()`自体が終わるとは限らないため、実jobのsettlementを追跡してleaseを保持し、その間の2件目をbusy拒否する。asset保存とProject CASまで含む通常完了時も同じleaseで直列化する。

import / Audio Asset付きlive startup / offline WAVは、単一moduleのprocess-wide 384 MiB予約台帳を共有する。予約とresizeは既存予約とのchecked sumを同期的に検証してから一度に公開し、拒否時は台帳を変更しない。releaseは冪等である。native pickerは`openAudio`前に`2 × 最大response envelope + active / in-flight decoded cache`を予約するため、同時処理量によってはfile選択前に保守的拒否となる。response取得後はBlob allocation前に実sizeで再照合し、Blob生成直後はextra envelopeだけをselection leaseへ残した同じJavaScript turnでimportを開始する。importのplanner + cache予約が成功・拒否した後もselection leaseは呼出し元のfinallyでexactly once意味に解放する。import本体はplanner peakとactive / in-flight decoded cacheを予約し、実decode context rateでdecode前にresizeして実job settlementまで保持する。liveはactual-rate metadata peakをresolver前からdecoded cache lease取得まで保持し、その後のactive bytesはcache reservationとして後続見積りへ入る。WAVはoffline outputとPCM16のplatform handoff copiesを含むmetadata peakをresolver / `OfflineAudioContext`前に予約する。render / encode失敗はrendererのfinally、成功は移譲されたBlob leaseをWeb object URL revokeまたはnative `Blob.arrayBuffer()` / IPC settlement後のfinallyで解放する。

WebのIndexedDB repositoryはstore / read / checksum検証とdeduplicateを提供するが、nativeと同じgeneration-aware GCはまだ持たない。Project JSON単体にもbinaryを同梱しない。この2点は「asset保存済み」と「持ち運び可能bundle / 全browser orphan回収済み」を区別する明示的な制約である。

### 5.10 Audio Track recording transaction（Batch 6a Record Arm / input selection）

1. Storeは`armedAudioTrackId`と`preferredMicrophoneInputDeviceId`をrenderer runtimeだけに保持する。arm APIは既存Audio Trackだけを受理し、単一IDをtoggle / replaceする。Project操作・端末全消去・録音token所有中は変更を拒否する。Project activationではarmを解除し、Project commit / Undo / Redoでは同じAudio Trackが残る場合だけ維持する。両値をProject codec、history、SQLite、`.ctsproj.json`へ投影しない。
2. `enumerateMicrophoneInputDevices`は`MediaDevices.enumerateDevices()`から`audioinput`だけを抽出し、opaqueなdevice IDを最初の1件へdeduplicateし、空labelを`マイク N`で表示する。`devicechange` subscriptionはdialogがidle / errorの間だけ一覧を再取得し、stale generationを採用しない。`null`はhost既定、明示IDは`getUserMedia`の`deviceId: { exact: id }`にする。開始後のdevice hot switchは行わない。
3. 開始操作はmicrophone permission要求より前に、Asset / Track / Clip上限をpreflightし、Project snapshot、playhead、`new-track`または`existing-audio-track`のexact targetをimmutableな所有handleへ固定する。同じ同期境界でAudio import / recording共通single-flight lease、384 MiB capture予約、recording operation tokenを取得し、既存のactive playbackを停止する。以後は通常のProject変更、Undo / Redo、loop / metronome切替をtake完了までfenceする。
4. user gesture内でapp-wide `AudioEngine.ensureContext()`を開始する。permissionと3秒countdown後、capture graphのready frameを得て、playback startupはProject asset / graphを準備してから128-frame境界の将来anchorを選ぶ。capture Workletの`armAtFrame(anchor)` ACKを待ち、deadlineと同一Context generation / request / Project / playheadを再検証してSchedulerを同じanchor timeで開始する。公開clockはanchor到達とStoreの`playing`確認後だけ返す。abort、stale、deadline missedはarm待ちを含めてraceし、decoded leaseとgraphを必ず解放する。
5. Workletは`currentFrame`基準のabsolute first frameと単調sequenceをchunkへ付け、render quantum途中の開始・終了をsliceする。main threadは連続frame / sequence、最大frame、context generationを検査し、不連続なら保存しない。借用Contextは閉じず、鼻歌解析などのstandalone captureだけが自身のContextを閉じる。captureと48 kHz PCM16 WAV canonicalizeは最大60秒、1〜2 channel、dry capture、monitor初期OFF、permission cancel後のlate stream破棄、resource settlementまでのlease所有を維持する。
6. 録音開始clockへ、capture first frameとruntime-onlyの補正値を結合する。推定modeはinput track latency、`AudioContext.baseLatency / outputLatency`、Master `DynamicsCompressor`の既知6 ms look-aheadを合算する。実測modeはexact input ID、Context generation、sample rateが一致する`RecordingLatencyCalibrationProfile.latencyFrames`で推定合計全体を置き換え、どのmodeでも最後に-500〜+500 msのmanual offsetだけを加算する。profile不一致時に推定modeへ黙ってfallbackしない。可変tempoのseconds↔beat正本で配置し、補正結果がbeat 0未満ならcanonical sample rateでsource先頭をceil trimする。mode、profile、手動値はProject / historyへ保存しない。
7. canonical bytesとchecksum receiptをcontent-addressed repositoryへ確定してから、開始時snapshotとexact recording tokenをCASする。`new-track`はAudioAsset / Track / Audio Clip / output routeを作り、`existing-audio-track`は対象Trackのmixer / effects / routingを変えずAudioAssetと補正済みsource rangeのAudio Clipだけを追記する。どちらも1回のdomain mutation、selection更新、Undo 1回としてcommitする。
8. permission / device-ended / context世代変更 / clock不連続 / capture arm / cancel / canonicalize / store失敗、stale snapshot、target消失、revoked tokenではProject / history / revision / selectionを変更しない。保存後CAS拒否のorphan bytesは許容するが、欠損bytesを参照するmetadataを作らない。既存Audio Clipのtake grouping / comp編集、固定pass cycle、bounded Auto Punchは別transactionで提供する。再生中へ途中参加するQuick Punch、長時間streaming、複数入力は後続境界である。

### 5.10.1 Physical loopback recording-latency calibration

1. 校正は通常の録音wizardやマイクの音響テストではなく、CubaseのExternal Effect `Measure Delay` / Logic ProのI/O Utility `Latency Detection (Ping)`に相当する限定的な外部I/O測定である。利用者へオーディオinterfaceの出力から選択中のexact入力へケーブル接続し、スピーカーとマイクを使う空中loopbackを行わないよう案内する。app monitorだけでなくinterface / driver mixerのDirect Monitor、hardware Loopback、同一outputへのreturnもOFFにする。probe振幅は固定し、排他校正中だけMaster gainをunityへ正規化して全経路のfinallyで元値へ戻すため、Project Master fader 0〜2へ出力levelと検出可否が依存しない。
2. 校正開始はrecording / playbackと排他にし、transportが既にstoppedでも`PlaybackController`のnatural drainを同期stopしてsession output / Master graphを破棄してから、app-wide engine output/calibration gainを校正専用に所有する。`AudioContext`のgeneration / sample rateと選択中のexact input IDをimmutableなrequestへ凍結する。固定seedから生成した既知PRBSを無音で区切った複数burstとしてengine output / limiter経由で流し、capture Workletを同じ将来render frameへarmする。通常のTrack、Clip、AudioAsset、Project mutationや録音asset保存経路は作らない。
3. 取得PCMはsilenceとclippingを先に検査する。各burstについて送出した既知系列と入力を、lag 0から500 ms相当frameまで整数sample単位の正規化相互相関で走査する。sub-sample補間は行わない。複数burstのpeak位置が一貫し、一意性と固定confidence gateを満たす時だけlagを`latencyFrames`として採用する。同率または近接する競合peak、burst間で不一致なpeak、低confidenceはambiguousとして拒否する。
4. 校正は`システム既定`では開始せず、明示選択したopaque `inputDeviceId`をrequestへ固定する。解析の直前と結果公開の直前にinput、Context generation、sample rateを再検証する。途中のdevice / context変化、silence、clipping、ambiguous、low confidence、500 ms窓外、cancelはfail closedとする。通常のcancel / 解析失敗は既存profileを上書きせず、入力選択または`devicechange`は進行中の校正を中止して旧profileも破棄する。成功時だけexact `inputDeviceId / contextGeneration / sampleRate / latencyFrames / confidence`を持つ単一runtime profileへatomicに置き換える。
5. app rootはdialog lifecycleや録音phaseと独立して`devicechange`を購読し、future profileを即時破棄する。通常takeは開始時のmode / profile object / manual offsetをimmutableに所有し、clock bind前にruntime policyが変わればfail closed、bind後は現在takeの配置値を変えず次回takeだけを無効化する。exact input選択の変更でもprofileを破棄し、以前の入力へ戻しても自動再利用しない。Web Audioは安定したoutput identityを公開しないため、出力device、audio driver、buffer設定を変更した利用者へ再校正を明示する。Context generationまたはsample rateが変わった旧profileも適用しない。profileはProject codec / history / revision / autosave / SQLite / Asset repository / `.ctsproj.json`へ投影しない。
6. 実測modeの録音配置はprofileの`latencyFrames / sampleRate`を唯一の自動補正値とし、hostのinput track latency、`baseLatency`、`outputLatency`、limiter look-aheadを重ねない。runtime-only manual offsetは実測値の後にだけ加える。物理校正自体は長時間streaming、Quick Punch、複数I/O routingを実装済みにしない。

### 5.10.2 Fixed-pass Audio cycle recording

1. 開始前にStoreの明示loop `［startBeat, endBeat)`と2〜128の固定pass数、Project snapshot、new / existing Audio Track targetを同じrecording ownershipへ凍結する。loop OFFは5.10のone-shot、loop ONだけをcycleとし、曲内の正順範囲、take / folder / asset / track上限、compiled tempo map上の正時間をpermission要求前に検査する。
2. 共有AudioContextのsample rateとinput latencyが得られた時点で、loop秒数、累積丸めしたpass frame境界、latency補正後のcapture source window、先頭silence、effective capture frame数を純粋plannerで1回だけ確定する。全captureは0.5秒以上、正のlatency tail込みで60秒以下でなければ開始しない。
3. Workletはloop左端と同じ将来frameへ1本の連続local captureをarmする。Schedulerは同じProject snapshotを各passへ展開し、Nth右境界だけを有限endとして伴奏を停止して`onFiniteCycleComplete(requestId)`を同期通知する。manual stop / interruptionはこのcallbackを発火しないため自然完走と厳密に区別できる。通常transportの無限loopとは別契約で、自然完走後も正のinput-latency tail分だけcaptureを継続する。
4. 完走したPCMだけをpassごとのexact frame windowへ分割し、各周を同じtimeline長のcanonical Ready Audio Assetとして順番に保存する。負の補正は各Asset先頭のsilence、正の補正はcapture末尾tailとして表現し、隣接passのsampleを共有・欠落させない。
5. 全Asset receipt確認後、`createRecordedAudioTakeFolder`でpass順take、最初のtake全体を覆う1 comp segment、新規targetならAudio Track / Master routeを候補Projectへ作る。Storeは既存Project identity、exact appended asset ID列、folder、Track / route以外が不変であることを再検証し、selectionと合わせて1 CAS / 1 Undoで公開する。
6. manual stop / cancel / unmount / permission・device・clock・Worklet・canonicalize・repository・CAS failureでは、完了済みpassを含めてfolder / Track / Project metadataを一切採用しない。repositoryへ先に確定したcontent-addressed bytesがorphanになることは許容するが、不完全folderを公開しない。
7. このincrementは全PCMをRAMに保持するbounded local captureである。bounded Auto Punchは5.10.3の別transactionとし、長時間disk streaming、再生中へ途中参加するQuick Punch、複数同時入力、MIDI cycle comp、named comp、flatten / bounceは含まない。

### 5.10.3 Bounded non-destructive Auto Punch

1. Storeはloopとは独立したruntime-onlyの`punchEnabled / punchInBeat / punchOutBeat / punchPreRollBeats / punchPostRollBeats`を持つ。locatorはProject codec、history、SQLite、`.ctsproj.json`へ投影せず、Project activationで初期化する。loopとPunchは同時に有効化せず、切替時も双方の範囲値を保持する。編集はtransport停止・Project idle・recording token未所有時だけ受理する。
2. 開始前にexact armed Audio Trackと`[punchInBeat, punchOutBeat)`を所有handleへ凍結し、pure `inspectAudioPunchTarget`をpermission前と採用前に実行する。空き窓、範囲全体を覆うready non-loop Clip 1件、同一窓のtake folder 1件だけを受理し、部分 / 複数重複、loop、unavailable source、異なるfolder窓、source / entity上限不足をtyped failureにする。
3. pre-roll開始beatとpost-roll終了beatを曲端へclampし、compiled variable-tempo mapの同じplayback anchorからpunch-in、punch-out、playback endを累積秒→safe integer frameへ1回だけ丸める。Workletはplayback anchorではなく`anchorContextFrame + captureStartOffsetFrames`へarmする。正latencyは`punchFrameCount + latencyFrames`だけcaptureして先頭をtrimし、負latencyはexact output先頭へsilenceを置く。canonical resample後も期待frame数との差を1 frame以内に制限する。
4. Schedulerはpre-rollから有限sessionを開始し、対象Trackのroute audibility gateだけをexact AudioContext timeの半開`[in, out)`で0へする。対象Trackの前後と他Trackは元のmute / solo / routing解決を保つ。post-roll終端callbackはexact request IDをrecording ownershipへ一度だけ刻み、UI coordinatorはcaptureとpost-rollのどちらが先でも両方が揃うまでfinalizeしない。manual stop / interruptionは証明にならない。
5. exact PCMをcanonical Assetとしてcontent-addressed repositoryへ先に保存する。空き窓はexact Clipを追加する。spanning Clipは左右のsource window / 外端fade / gainを保持し、旧中央をTake 1、新録音をTake 2、Take 2全域のComp 1件へatomic変換する。exact folderは新takeを末尾追加して全域採用する。Storeは候補を同じdomain mutation・exact entity ID・timestampで再実行し、codec JSONが完全一致する場合だけ1 CAS / 1 history entry / 1 Undoで公開する。
6. cancel、unmount、device / context / clock変化、punch-out前またはpost-roll端前のtransport stop、late / duplicate callback、canonicalize / store failure、stale Project / operation / request、domain replay不一致ではProject / history / selectionを変更しない。自然post-rollがcapture tailより先でもexact request証明を保持し、capture失敗時は採用しない。
7. このincrementは最大60秒・単一入力・RAM boundedで、開始時に既存再生を停止してpre-rollから新規sessionを作るAuto Punchである。再生中のsessionへ途中参加するQuick Punch、automatic input monitoring、cycle＋Punch、長時間disk streaming、任意重複の自動修復、複数入力、MIDI comp、named comp / flattenは含まない。

### 5.11 Audio take / comp transaction（Batch 6c-1）

1. grouping commandは開始時Project snapshotとAudio Clip ID列だけを受け取り、同一Audio Track・同一`startBeat / lengthBeats`、非loop、ready assetのClipを2件以上要求する。compiled tempo mapで各Clipのtimeline windowをsource frameへ写し、1 frame以内に全folder rangeを覆う候補だけをtakeへ変換する。同じAudio Track・`startBeat / lengthBeats` windowにはfolderを1件だけ許し、既存folderがあれば新規groupではなくlater-add transactionへ送る。元ClipはTrackから除去するが、asset ID、source window、fade、gainは値として保持しbinaryを変更しない。
2. folder / take / comp segment IDはProject全entityとの予約集合から発行する。初期compは先頭takeの全range 1件で、後から一致Clipをtakeへ追加しても現在のcompを変更しない。Track削除はfolderをcascade除去し、Track複製はfolder / take / segmentをfresh IDへ張り替えてassetだけを共有する。asset metadata GCはAudio Clipとtakeの両参照をrootにする。
3. range paintは選択takeとfolder-local half-open範囲を受け、既存segmentを分割・置換して隣接同takeをmergeする。境界移動は左右segmentのidentityを保ったまま最小1/960拍を確保する。未使用takeだけを削除でき、folderは最低2 takeを維持する。候補はgapless / sorted / exact cover、take range内、segment 4,096件以下をcanonical codecで再検証する。
4. Studio actionは開始時Project参照へのCASを通し、accepted group / add / range paint / boundary move / unused take deleteを各1 Project change、Undo 1回、save revision 1回にする。semantic no-op、pointer cancel / Escape、recording / save operation fence、stale snapshot、asset issue、codec拒否ではProject / history / revision / playbackを変えない。
5. accepted topology / comp選択変更はactive playback sessionを停止して有限なplayheadを保持する。選択folder / take、pointer preview、Inspector draft、focusはruntime-onlyである。reload後はv5で導入されcurrent schema v12へ継承されたfolderを復元し、次のplayとWAVが同じpure `AudioClipPlaybackIndex`へ正規化する。
6. plannerはcomp segmentごとに選択takeだけをvirtual Audio Clip regionへ変換する。source offsetはcompiled tempo mapとtake source windowから求める。異なるtakeの境界では`crossfadeMs / 2`ずつ両側へsource handle内で延長し、独立したlinear splice envelopeを掛ける。persist済みtake fadeはtake-local秒数を保ち、短いcomp sliceへ合わせて伸縮せずtruncateする。構造化source identityで通常Clipとcomp occurrenceのID衝突を防ぐ。
7. MIDI exportはaudio takeをMIDI eventへ投影しない。ただしv5 aggregateの独立hardening境界としてfolder / ready asset / source frame / comp exact-coverを検証し、壊れた参照を`invalid-project`として拒否する。
8. 固定pass cycle recordingとbounded Auto Punchから生成したfolderも同じ編集 / plannerを使うが、そのcapture / atomic生成は5.10.2 / 5.10.3が所有する。再生中の任意Quick Punch、MIDI take / comp、複数入力、複数の名前付きcomp、flatten / bounceはこのtransactionの完了条件に含めない。

### 5.12 Elastic Audio timing / monophonic pitch transaction

1. UIはready・非loopの直接Audio Clipと開始時Project / activationを凍結する。解析はAudioAsset resolverからchecksum検証済みのexact Clip windowだけを取得し、bounded waveform / pitch frame / 最大128 region候補をtransient resultとして返す。解析中のcancel、保存 / 録音busy、Project / Clip / Asset / activation変更、unmountではgenerationを進め、late resultをProjectへ採用しない。
2. project-modelは`AudioWarp`をimmutableに編集する。timing markerはsource frame / target beatとも厳密昇順、始終点固定、隣接40 ms以上、0.5〜2倍、2〜128件とする。pitch regionはsource window内で昇順・非重複、最大128件、実効shift ±300 cent、補正量0〜1、transitionはregion半分以下とする。trim / splitはsource frame基準でcrop / partitionし、target beatを新Clipへrebaseする。
3. accepted add / move / remove / reset / split / merge / pitch updateはcandidate全体のcanonical schema v12 validationと開始時ProjectへのCASを通過した時だけ1 Project change / 1 Undo / 1 save revisionへ採用する。解析候補の選択・除外、zoom、cursor、pointer preview、focus、A/B状態はProjectへ入れない。semantic no-op、invalid、busy、staleではProject / history / revision / transportを変えない。
4. accepted editはactive / draining playbackを停止し、有限なplayheadを保持する。次の再生 / WAV snapshotは同じ`compileAudioWarpRenderRequestIndex`からsource window、tempo map、target sample rate、timing knot、pitch region、保存済み`formantMode`を一度だけ整数frameへcompileし、algorithm version `wsola-v1/dsp-2`とAudioAsset checksumを含むcontent-addressed keyを作る。
5. A/Bは選択Clipの`pitchEnabled`だけをfalseにしたlive用immutable Project snapshotを作り、timing markerと他のClipを保持する。live中の切替はposition beatを保持して通常request generationを1回進める。Project / history / revision / autosave / SQLite / `.ctsproj.json`、全体 / 選択Track WAV snapshotは変更しない。
6. audioWarp付きClipのloop化、take folder化、Auto Punch spanning Clip化はdomain境界で拒否する。manual formant / vibrato編集、polyphonic pitch、take folder / loop-cycle、phase-coherent multitrack、audio quantize / groove、audio follow / Smart Tempoはこのtransactionに含めない。

### 5.13 MIDI 録音（P42）

- `state/midiRecording.ts` はテンポマップで入力の経過秒を曲の絶対位置へ変換し、開始と終了を個別に PPQ 480 の整数 tick に丸める。カウントインは録音を始める位置の拍子を使い、ループの所要時間はテンポマップから求める。自動クオンタイズは絶対 tick の開始位置に適用し、保存は既存のクリップ相対の拍に変換する。
- ストアの録音ロックは音声録音、プロジェクト編集と編集トランザクション、取り消しとやり直しを止める。停止時に変更を履歴と自動保存へ１件反映する。曲を切り替える場合は最後に受け取った入力時刻で停止し、切り替え前の曲へ反映して保存する。
- PC 鍵盤とカウントのクリックはトランスポートと同じ `AudioContext` の時計を使う。今後の MIDI デバイス入力は `MidiRecordingNoteInput` に接続できる。

## 6. Audio実装方針

### 6.1 MVP

- Web Audio APIのAudioContextを使用
- ステレオ中央定位ボーカル軽減はrenderer内のchunked pure DSPで行い、入力音源と結果を外部送信しない
- AudioWorkletで簡易シンセ/ドラムサンプラー/エフェクトを処理
- サンプルはライセンスクリアな最小セットのみ同梱
- 正確なスケジューリングは lookahead scheduler で実装
- transportは`stopped / starting / playing`を分離し、単調なrequest IDで非同期開始の世代を識別する。`playing`とチュートリアルの`transport.played`は、AudioContextが`running`かつscheduler開始済みの一致世代だけ確定する
- scheduler、track/effect graph、voice、メトロノームclick、position timerは1つの再生sessionが所有する。停止・失敗・中断は同じsessionを一括破棄する。自然終了だけはtransport-owned controlを先に止め、controllerが1つだけ所有するdraining sessionへgraphを一時移管する。古いPromiseやcallbackは現世代を変更できない
- 各Synth voiceは全oscillator、layer gain、filter、最終gainを、各Drum subvoiceはsourceと専用filter / gainを排他的に所有する。全sourceの`ended`後にhandlerを解除して各nodeをexactly onceでdisconnectし、共有Track input / noise buffer / Masterは切断しない。停止・中断・render失敗ではmanager `dispose`が`ended`を待たず同期解放し、以後のstale triggerを無視する
- Synthの同時発音queueと未解放voice集合は分離する。未来のschedule時刻によるqueueのreapはnodeを切断せず、実AudioContext時刻がsource stopを越えた場合だけ未配信`ended`のfallback cleanupを行う。これにより`currentTime=0`で全曲を先行予約するOfflineAudioContextを途中で無音化しない
- voice / subvoice生成はsource作成直後からtransactionとして所有し、途中のallocation / connect / start / stop失敗では同じnote / hitの全branchをrollbackする。初回schedule失敗は起動errorとして返し、interval中の失敗はschedulerを先に停止して1回だけsession interruptionへ渡すため、同じwindowを再試行しない
- Synthのvoice stealは既存の早いsource stopを遅いstopで置換せず、`cancelAndHoldAtTime`で予約済みADSR値を保持してから短くfadeする。未対応実装では保存したADSR curveから同時刻の値を補間し、`AudioParam.value`を未来時刻の正本にしない
- AudioContextの生成とmaster graph公開はトランザクション化し、`resume()`はsingle-flightとする。`suspended / interrupted / closed`は再生中断としてUIへ戻し、次のユーザー操作で安全に再試行する

### 6.1.1 Audio Asset preflight / Audio Clip voice

- `AudioAssetPlaybackCache`はcurrent schema v12の`ready` assetだけを受理し、repository readの前後で128 MiB objectのlength / SHA-256を照合する。再生対象のraw preflightとdecoded AudioBuffer cacheは各256 MiBを上限とし、decode cache keyへchecksumとtarget AudioContext sample rateを含める
- live開始はユーザーgesture内でAudioContextの生成 / resumeを開始した後、対象Audio Asset全件のpreflight完了を待つ。preflight前にTrackGraph、source、schedulerを生成しない。offline WAVはOfflineAudioContext生成前に同じasset preflightを完了する。missing / changed / unavailable / decode / resource-limitは型付きに返し、partial再生や部分WAVを作らない
- playable Audio Clip region indexはProject snapshotごとに開始秒でsortし、prefix maximum endを持つ。liveの25ms tickはこのindexをrange queryし、全Clipを再収集しない。index region、1 planning window、WAVのMIDI / drum / chord eventとAudio source planの合計は各10,000件をhard capとする。region超過はlive Track graph生成前に拒否する。live window超過はそのscheduler境界で当該windowを部分scheduleせずsessionを中断するため、後続windowで初めて超過した場合は以前のwindowが再生済みになり得る。WAVの全曲plan超過は`OfflineAudioContext`生成前に拒否する
- liveはユーザーgesture内でcontext activationを開始し、実sample rate取得後に未使用decoded LRUを解放してから、resolver I/O / TrackGraph / source生成前のcombined preflightを行う。active / in-flight decoded cacheは保持量として残し、resolve/hash peakを`rawTotal + 2 × largestRaw + retainedDecoded`、decode peakを`rawTotal + largestRaw decode copy + targetRateDecodedTotal + retainedDecoded`としてchecked加算する。両phaseの最大が384 MiBを越えればresolverを呼ばず`audio-resource-limit`にする
- offline WAVはresolver/hash peakを`rawTotal + 2 × largestRaw + retainedDecoded`、export peakを`Float32 offline output + 4 × PCM16 WAV bytes + rawTotal + largestRaw decode copy + targetRateDecodedTotal + retainedDecoded`としてchecked加算する。4copyはencoder、Blob snapshot、native ArrayBuffer、IPC bodyを保守的に覆う。両phaseの最大が384 MiBを超えるsnapshotは`OfflineAudioContext`生成前に拒否する
- `planAudioClipPlaybackWindow`はlive schedulerとoffline rendererが共有するpure boundaryである。Project snapshotのtempo map、play開始位置、scheduler window、transport loop、Audio Clipのtimeline window / loop、source frame range、gain / fadeからhalf-openなsource slice列を作る。seek途中もfade envelopeの絶対clip位相を維持し、sourceはrate 1.0でAudio Track graphへ接続する
- Audio Clip loopは`sourceStartFrame..sourceStartFrame + sourceFrameCount`を外側の`lengthBeats`まで反復する。loop cycle数をslice allocation前にbounded preflightし、loop中left trim / splitは永続phaseがないためdomainで拒否する。right trimは外側窓だけを変える
- `AudioClipVoiceManager`はBufferSource、clip gain envelope、Track input接続をvoice単位に所有し、開始途中の失敗、session停止、offline成功 / 失敗でexactly once解放する。Audio TrackはSynth / Drum voiceを作らず、liveとWAVで同じslice planをscheduleする

### 6.1.2 Master / fader契約

- MVPで有効なMasterパラメータは`volume`だけとし、有限値を0.0〜2.0へ制限する。Master trackが複数あるprojectでは`project.tracks`配列の先頭にあるMasterだけを有効とし、後続Masterは音声へ影響させない。Master trackがないlegacy projectは1.0、`NaN` / `Infinity`など有効Masterの非有限値はfail-silentの0として解決する
- Masterの`pan` / `mute` / `solo`はschema互換用に保持しても音声処理へ接続せず、MVP UIにも公開しない
- ライブ再生はcurrent schema v12のcompiled routing DAGに従うTrack / Busのmain outputとpre/post-fader sendを`session output → session Master fader → engine output/calibration gain → limiter`へ接続する。Project scalar / Read automation / write gestureはsession Master faderだけを所有し、engine gainは通常unityに保つ。ライブ専用メトロノームもsession outputへ加え、session Master fader直後へpost-fader UI meterを接続する。OfflineAudioContextは同じrouting planとMaster gain resolverをrender-owned Master fader→limiterへ接続し、メトロノームclickとUI meter / analyserを作らず、full / selected Track WAVで別経路のgainを重ねない
- graph初期化時とoffline renderでは、Trackのmute / solo、各Track volumeおよび有効Master volumeをsample 0から確定gainへ設定し、既定gain 1.0の漏れを許さない。10ms平滑化は、再生中にTrack volume / mute / soloまたは有効Master volumeを更新した時だけ使う。有効なMaster Read lane中のbase scalar変更は現在beatを保持したsession replacementとして再開し、古い予約値を残さない

### 6.1.3 Live meter ownership / offline export

- per-track UI analyserとmeter registry entryはlive TrackGraph / accepted sessionが所有し、live TrackGraph構築時に登録する。構築が途中で失敗した時とgraph破棄時は、registryが同じanalyser identityを保持している場合だけcleanupする。古いgraphのcleanupは後から登録されたentryを削除しない
- Master UI analyserとmeter registry entryはaccepted playback sessionとそのsession Master faderが所有する。構築途中の失敗、session replacement、graph破棄では、そのsourceとanalyser identityがregistryの現在値に一致する場合だけcleanupし、古いsessionの後始末が新しいentryを削除しない
- offline WAVはTrack / Bus routing DAG→Master→limiterの可聴処理topologyを共有するが、per-track / MasterいずれのUI analyserやmeter registry entryも作成・登録・置換・削除しない。成功・失敗を問わずlive analyserのidentity、meter更新、transport state、再生sessionを変更しない
- 各offline renderは独立したSynth / Drum manager、TrackGraph、Master gain、limiterを所有し、WAV生成成功時も、render / encodeが失敗した時も、voice manager→TrackGraph→Masterの同じcleanup境界で全nodeと参照を一度だけ解放する

### 6.1.4 Shared drum realization plan

- Project flattenerは各raw drum eventのpayloadへ`trackId / clipId / eventId / lane / velocity / sourceStepIndex / clipEndBeat / stepsPerBar / beatsPerBar / probability / swing / humanizeVelocity / seed`を格納する。これらは再生開始時のProject snapshotだけから導出し、選択中clipやDrum Editor mountを介するmodule-global runtimeを正本にしない
- `probability`はDrumEvent値を優先し、未指定ならclip groove値、さらに未指定なら1を使う。`swing`とprobabilityは0〜1、`humanizeVelocity`は整数0〜127、seedは正のsafe integerとして解決する
- ライブschedulerとoffline WAV builderは同じ純粋な`resolveDrumOccurrence`境界を使う。swingは`sourceStepIndex`のclip-local parityから計算し、同時刻・同laneでも独立させるため、決定的saltへTrack / Clip / DrumEvent identityを含める。transport反復ではunwrapped `playheadBeat`もsaltへ含め、passごとに変化し得るが同じ開始条件では同じsequenceを返す
- resolverは`cts-drum-voice-v1` domain、保存済みseed、Track / Clip / DrumEvent identity、lane、source step、1e-6 beatへ丸めたunwrapped raw occurrenceから32-bit `voiceSeed`を作り、resolved payloadへだけ付与する。raw Project scheduleと永続schemaは`voiceSeed`を正本にせず、legacy payloadにも固定domainから決定的fallbackを補う
- drum sourceはversioned固定seed LCGで同じsample rateのnoise PCMを作る。`voiceSeed`とsubvoice saltを32-bit mixし、noise buffer末尾0.4秒を保護する整数sample-frame offsetへ変換する。clapの3 burstは個別saltを持ち、発音順に依存するPRNG stateを共有しない。全subvoice gainはsource stopと同じAudioParam時刻で明示的に0へ落とし、非決定なmain-thread `ended` callbackのdisconnectがfilter tailへ影響しないようにする。ライブsession / offline renderはAudioContextごとにbufferを遅延1回生成し、複数drum Trackへ共有する
- raw eventの`event.beat`に対して、反復後のclip終端は`clipEndBeat + (playheadBeat - event.beat)`で平行移動する。resolved onsetがこの終端以上ならdropし、partial clipやproject末尾のWAV tailへclip外hitを漏らさない
- v11 resolved mode(`swing > 0 || hiHatChoke === true`)では上の規則を使わない。`@cts/project-model`の`groove-schedule.ts`が発音・省略・終端を480 PPQの整数tickで一度だけ丸めて決め、`onsetTick >= min(clipEndTick, songEndTick)`のonsetを省く。drumはクリップ swing(>0)を優先し、なければ曲のswingを使う。同じtrack・lane・tickのhitは元の順で最後の1件に統合し、`hiHatChoke`ではopen hatへ同じtrackで次に鳴るclosed hatの`chokedAtBeat`を付ける。legacy mode(`swing === 0 && hiHatChoke === false`、v10から移行した全Project)のlive / WAV / MIDIはmain(v10)の経路とbyte単位で一致する
- MIDI Clip noteのschedule生成は、保存notesを直接1回だけ平坦化せず、project-modelのbounded visitorを使う。loop展開件数を`O(保存note数)`で飽和計数し、全体・密度preflight成功後だけoccurrenceを生成する。小数周期はscale-awareなhalf-open比較でclip終端上のghost onsetを除外する
- 再生開始時にraw scheduleをsnapshotし、各eventの`raw beat + deterministic swing delay`と元配列ordinalをimmutable beat indexへ1回だけ格納する。no-loop windowは実効onsetの2回のlower-boundと該当range走査だけを行い、resolver後の厳密なhalf-open guardを正本にする。これにより、前windowのraw位置から遅延したswing hitを1回だけ拾い、範囲外eventへのhash / PRNG / object生成を避ける
- transport loop indexは実効onsetをloop phaseへ正規化し、swingが越えた周期数を`passShift`として保持する。各unwrapped cycleで交差するphase rangeだけを二分探索し、浮動小数点のcycle-offset減算に対して検索境界だけを数ULP広げ、最終resolverで厳密に絞る。同一onsetは元ordinal順、`DueEvent.beat`はsource beatのままにする。現行のdrum `Clip.loop`自体はこのplanで反復展開しない。transport loopを有効化した時は、0..0、逆転、非有限など無効なboundsを`0..projectLengthBeats`へfallbackし、有限なboundsは曲内へclampする。starting / playing中のtoggleは新request generationへ移り、旧sessionをdisposeする
- v11 resolved mode(`swing > 0 || hiHatChoke === true`)のeventは、共通resolverが決めたスウィング後の480 PPQ onsetを`beat`に持ち、payloadの`swing`は0になる。このため`passShift`は常に0で、loop区間の判定もスウィング後の位置で行う。indexが空のloopはcycleを走査せずO(1)で空を返し、1 windowの仕事量をloop長に依存させない

### 6.1.5 Shared resolved-event audio tail plan

- `planAudioTail(Project snapshot, resolvedEvents, audioClipSources, startBeat, endBeat, sampleRate)`はライブ自然終了とWAV allocationの共通pure boundaryである。raw drum eventやAudio Clipを再解決せず、すでにprobability / swing / range filterを適用した可聴occurrenceとtrim / loop後のAudio Clip source終端からTrack別の最終source endを求め、compiled routing DAGをtopological順に伝播する。WAVは44,100Hz、ライブは実AudioContextのsample rateを渡す。WAVはsnapshotのmute / soloを正本とし、ライブはsession中に一度でもgraphへ入力したTrackを保守的に可聴扱いにする
- instrument source endは`onset + max(noteDurationSeconds, attack + decay) + release + 0.02s oscillator stop pad`とする。drum source stopはKick 0.35s、Snare 0.25s、Closed Hat 0.095s、Open Hat 0.37s、Clap 0.144s、Perc 0.28sをlaneごとに使う。Audio Trackはshared Audio Clip plannerの可聴region終端を使う。runtime voiceとplannerは、各subvoice stopからlane最長寿命を導出する同じimmutable `voiceTiming`定数を参照し、可聴event / Audio Clipが0件ならenabled effectsがあってもtail / fadeを作らない
- enabledなDelayはwet echoの振幅が0.001（-60 dB）以上である最後のechoまで含め、浮動小数点誤差があるexact thresholdも含める。enabledなReverbはruntime impulseと共有する固定peak 0.35、wet gain、squared decay envelopeの上限が同じthresholdへ達するまでを解析的に見積もる。連続insertのimpulse tailは保守的に加算する
- enabledなFilter / EQはruntime nodeへ設定する同じtype / frequency / Q / gainを共有resolverから得る。Web Audio 1.1のbiquad係数から最大pole半径を求め、36dBのstate headroomが振幅0.001へ減衰するframe数を算出する。neutral 0dB EQ stageは0、無効・非有限・不安定なstageは最大2秒でfail-closedし、Filter 1段とEQ 3段をinsert順に加算する。synth内部filterは後段ADSR Gainが0になるため別tailを加えない
- Web Audio 1.1 `DynamicsCompressorNode`は内部の固定0.006秒DelayNodeによるtail-timeを持つ。enabledなinsert Compressorはstageごとに6msを直列加算し、常設Master limiterの6msはTrack統合後に1回だけ加える
- routing伝播ではmain output / post-fader sendへchannel insert後の終端、pre-fader sendへchannel input終端を渡すため、pre-sendはsource insert tailを迂回し、到達Busのinsert tailは加える。source end、経由したTrack / Bus insert tail、Master limiterから曲本体を超える`uncappedTailSeconds`を求め、0より大きい時だけ`50ms fade + 6ms limiter`以上を確保する。製品安全上の40秒hard capはlimiter込み出力へ適用する。WAVはrouting graph後のrender-owned output bus、liveはdrain generationだけが所有するsession output gainを使い、`fadeEndSeconds = totalSeconds - 0.006`でfadeを終えてからlimiter outputだけをcleanup deadlineまで保持する。これはPCM silence scanではなく解析的な上限である
- WAVは`ceil(totalSeconds * 44,100)`の動的frame数を計算する。render固有memoryは`frames × 2ch × Float32 4 bytes + (44 + frames × 2ch × PCM16 2 bytes)`で192 MiB以下、end-to-end export peakは`frames × 2ch × Float32 4 bytes + 4 × (44 + frames × 2ch × PCM16 2 bytes)`で384 MiB以下を必須とし、OfflineAudioContextより前に拒否する。後者はencoder / Blob / native ArrayBuffer / IPC copyを含む。曲本体は最大300秒で、300秒本体と40秒tailは両budget内である
- schedule生成前の共通preflightはchecked/saturating加算を使う。`resolved-stored` projectionはlinked正本の保存payloadをinstanceごとに数え、MIDI Clip loopの派生音を増やさない。`audible` projectionは各MIDI instanceのloop展開後Note、linked Drum payload、派生Chord noteを数える。ライブは全体20,000 event、全曲のnodeを一括所有するWAVはAudio source planとの合計10,000件を上限とし、両者ともMIDI loop展開後・drum swing解決後onsetの任意0.75拍rolling windowを256件以下にする。Audio Clipは別途region indexと1 windowを各10,000件に制限する。transport loopはindex構築後・per-track Web Audio graph構築前に、完全周期数×phase件数と余り区間のcircular two-pointer scanからsteady-state最大密度を展開せず求め、同じ256件上限を適用する。event / density / regionの起動時超過は型付きに失敗し、UIはノート・ドラム・オーディオクリップ・連動コピーを減らす案内を出す。liveの後続Audio Clip window超過は当該windowをscheduleせず通常のsession interruptionとして停止する。WAVは`OfflineAudioContext`と部分fileを作らない
- Project走査から得るraw scheduleの順序は正本としない。ライブは各due windowを時刻順に処理し、WAVは確率・swing解決後の全eventをonset昇順でstable sortしてからvoiceを割り当てる。同一onsetの元順序を保ち、後位置の正本が先に格納されたlinked Clipや未整列Noteでも、未来のvoiceを先にsteal / stopしない
- live schedulerは開始時にindexを`O(N log N)`で1回構築し、no-loop tickを`O(log N + D)`、loop tickを`O(C log M + D)`で処理する（Dは候補件数、Cは交差周期数、Mはloop内event数）。20,000件fixtureの0.6拍×1,707 queryで候補走査合計20,000、lower-bound比較54,624以下を決定論的gateとし、production Chromiumでも100 linked instance由来20,000 eventの開始・位置更新・停止応答を検査する。上限引き上げには主要WebViewのCPU / GC / audio-dropout benchmarkを別途必須とする
- timer throttling、main-thread stall、端末sleep復帰で現在playheadがschedule frontierを追い越した場合、過去時刻の未schedule note / drum / metronomeを現在へ再演せずdropし、`max(frontier, current playhead)..lookahead horizon`だけを再開する。non-loopで曲末を飛び越えた時はmissed eventを鳴らさず、通常の1回だけの`onEnd`へ進む
- MIDI `Clip.loop`はschedule生成時にすでに共通note occurrenceへ展開され、このtail planは受け取った展開後durationを使う。drum `Clip.loop`は別の未展開契約である。同じapp build・同じWeb Audio engine/version・同じsample rateでは固定noise/offsetを含む同一Projectの再WAVを全bytes一致とするが、browser / OS / WebView / sample rateをまたぐWeb Audio DSPのbit identityは保証しない

### 6.1.6 Live natural-drain / play-at-end ownership

- non-loop schedulerの`onEnd`ではstoreをただちに`stopped`、`isPlaying=false`、`positionBeat=0`へ進める。同時にscheduler、position timer、metronome clickを停止するが、TrackGraph、voice、Master busとpost-fader Master analyserは、絶対project-end時刻にtail秒を加えたdeadlineまで接続したままにする。transport loop schedulerはwrap時に`onEnd`を持たず、drainを開始しない
- `PlaybackController`はactive sessionをちょうど1つのdraining slotへ移し、同期的な`finish()`が発生させるreentrant `stopped`通知をgenerationと1回限りのguardで識別する。drain完了callbackはslot identityが一致する場合だけdisposeし、古いcallbackはreplacement sessionへ作用しない
- drain末尾fadeはProject Master faderとengine output gainを上書きせず、session output gainだけをabsolute cleanup deadlineの6ms前までautomationする。callbackがfade endより遅れた場合はsession outputを即時0にし、cleanup deadlineより遅れた場合はtimerなしで完了する。いずれも現在時刻からtailを延長しない。新しい再生、手動停止、Project activation、context interruption、controller / bridge disposeはtimerとsession graphを即時破棄し、pending fadeをcancelする。engine output/calibration gainには触れない
- 停止状態からの`play()`は、拍子分母を含む`projectLengthBeats`に対し現在位置が有限かつ`0 <= positionBeat < songEnd`なら保持し、負値、非有限、曲末以上、または利用不能な曲長では0へ正規化する。位置補正、`starting`への遷移、request ID増加、audio issue解除を1つのstore更新で行い、loop bounds、Project identity、history、save stateは変更しない。曲末startが失敗しても、次のplayは新generationで再び0から開始できる

### 6.1.6.1 再生中のノート編集(playback live edit)

再生中のProject編集は次の2通りに分かれる。
- クリップ配置・テンポ・拍子・曲の長さ・swing・hi-hat choke・楽器・オートメーションなどplayback topologyに触れる編集(`hasPlaybackTopologyChanged`)は再生を停止する。playheadは保持され、再生は自動では再開しない。
- ノート内容(ノート、ドラムのステップ、コードトラック)だけの編集はtopologyの外で、再生は止まらず、今の再生に反映される。

反映のしくみ:
1. audio bridgeのstore購読が、topologyを保ったまま`buildScheduleEvents`の読む値(clipの中身とコードトラック)が変わった編集だけを検出し(`hasScheduleContentChanged`)、`setTimeout(0)`で次のtimer turnへまとめる。同じtask turnの中で続いた編集は1回の再構築にまとまる。ただしドラッグはpointermoveのたびに確定することがあり、その場合はイベントごとに1回ずつ再構築する。`updatedAt`、名前、色、ミキサーの値だけの変更(トラック名の変更など)では作り直さない。
2. 採用済みProjectから起動時と同じ`buildScheduleEvents`でeventを作り直し、ループ時は同じdensity preflightを通してから`Scheduler.replaceEventIndex`で差し替える。anchorと先読みの境界(`scheduledThroughBeat`)は動かさないので、以後のwindowとループの次のpassは新しい内容になる。予算超過は部分適用せず`audio-resource-limit`で停止する。
3. 先読みで既にvoiceへ渡したeventは、内容(トラック・配置(クリップ)ID・ノートID・音色・音高・強さ・長さ)と元の拍から作るkeyと発音時刻で、新しいeventの`[playhead, frontier)`と突き合わせる。消えた・変わった未発音のvoiceは`SynthVoiceManager.releaseVoice`で取り消し、新しいeventだけをその場で発音する。開始時刻がまだ先のvoiceは、gainの予定を`cancelScheduledValues`で消して0にし、sourceをその場でstop・切断するため、1 sampleも鳴らない。
4. 発音中のvoiceは、元のノートの身元(トラック・配置(クリップ)ID・ノートID・音高・元の開始拍)で見分ける。身元は`buildScheduleEvents`の`onClipNote`(クリップのノート)と`onChordNote`(コードトラックの音。ノートIDはコードのID、クリップIDはなし)の報告から、再生セッションだけが持つ索引に記録し、`JSON.stringify`で区切りの紛れなく文字列にする。scheduleのpayloadそのものは変えないので、WAV / MIDI exportと固定済みのschedule goldenは変わらない。索引にないnote eventは開発時に例外にし、本番では他の身元と重ならない専用の値で扱う。編集後のscheduleのどこにもその身元がない時、つまりノートやコードを消した・動かした・音高を変えた時だけ、`releaseVoice`の短いfade(30ms)で止め、クリックを出さない。強さや長さだけの変更(隣の編集でスイングの切り詰めが変わった時を含む)では止めず、最初に予定した通りに鳴り終わる。ループの各周は同じ身元、重複したノートはノートID、連動コピーは配置IDで区別されるので、数を数える必要はない。連動コピーが動かしたノートと同じ絶対位置を受け継いでも、元の配置の音は止まる。ノートを消せばすべての周でその音が止まり、重複したノートや重なった同じ和音は消した方だけが止まる。鳴らし直しはしない。
5. 曲末の残響(tail): 編集で差し替える直前に、それまでのscheduleが必要としたtailの長さを計画し、sessionはその最大値(秒数2つ)だけを持つ。自然終了のtailは、今のscheduleの計画とこの最大値の大きい方にする。ノートを消しても計画したtailは縮まず、もう鳴っているディレイやリバーブの残響を途中で切らない。何回編集しても持つ状態の大きさは変わらない。ループ再生は自然終了しないので計画しない。
6. 処理はtimer turnとstore購読の中だけで行い、AudioWorkletなどaudio realtime callbackでは重い処理をしない。WAV / MIDI exportは変更しない。

`apps/studio/tests/playbackLiveEdit.test.ts`は、セッション継続、未編集ノートの二重発音・脱落なし、playhead保持、undoの整合、topology変更時の停止に加え、下記G1〜G4を固定する。再現手順は、そのテストファイルの`setClips`と`play`で`melody([[60,0,1],[62,4,1],[64,7,1]])`を再生し、1秒後に下記の編集を行うこと(120bpm、モックのAudioContext、手動クロック)。

| ID | 不変条件 | 状態 | 観測 |
|---|---|---|---|
| G1 | 削除した未再生ノートは鳴らない | 対応済み | pitch 62を削除すると`noteOn(62)`は発火しない。先読み済みなら`releaseVoice`で取り消す |
| G2 | 再生ヘッドより先に追加したノートが同じパスで聞こえる | 対応済み | 5拍目にpitch 71を追加すると`noteOn(71)`が2.5秒後に1回発火する |
| G3 | 鳴っているノートの削除で解放される | 対応済み | 発音中の6拍のノートを削除すると、次のtickでそのvoiceだけ`releaseVoice`され、`dispose`や`releaseAll`は呼ばれない |
| G4 | ループ中の編集が次のパスで聞こえる | 対応済み | ループ0-4拍で62を削除し71を追加すると、次のパスから62は鳴らず71が鳴る |
| G5 | クリップ移動・削除・テンポ変更が再生を止めず即時に反映される | 対応しない(設計差) | クリップ移動、削除、`setBpm(90)`のいずれも`transport.phase`が`stopped`になり、voice managerが`dispose`される |

ドラム: ドラムの音とchokeの停止時刻は取り消し用のhandleを持たない。そのため既に先読みしたwindow(`scheduledThroughBeat`より前)ではドラムeventの差分を取らず、ドラムの編集は先読みの境界より後(最大120ms先)から反映する。二重に鳴ることも、相手のいないchokeで音が切れることもない。ただし、先読み済みのOpen Hatのchoke時刻は発音時に決まるため、境界より後のClosed Hatを消しても、そのOpen Hatは元の時刻で切れる。

topologyの比較の基準: 再生セッションは「今従っているProject」を基準として持つ。開始時のstoreのProjectから始め(A/Bの「ピッチ補正前」を試聴中でも、試聴用に補正を外した再生snapshotではなくstoreのProjectを基準にする)、セッションを止めずに受け入れた確定のたびに、その時のProjectへ進める。受け入れる確定は、ミキサーの編集、Readモードで値を動かした確定(レーンのある対象も含む。取り消しで戻す確定もこの印が付く)、オートメーション記録の確定である。進める前に、その確定が受け入れる変更(音量・パン・ミュート・ソロ・エフェクト、オートメーション記録ならレーンとRead状態)を基準の値に戻した上でtopologyを比べ、それでもクリップ位置やテンポなどが変わっていれば基準を進めず、その場で再生を止める(`interrupted`)。ノート編集はこの基準と比べるので、オートメーションのある曲で音量を動かした後も反映される。基準と比べてtopologyが変わっていたのに止まっていない場合も、編集を黙って捨てず再生を止める。

再生開始の準備中(`starting`)に行った編集は、sessionが動き始めた直後(`confirmStarted`)に、sessionを作ったProjectから今のProjectまでに`hasScheduleContentChanged`の変更があれば同じ手順で反映する。シーク後の作り直しのsessionも同じ。

対応しないこと: ノートの終わり(note-off)を過ぎて、シンセの自然なリリースで減衰している最中の音は、そのノートを消してもそのまま鳴り終わる。すでに消えていく途中の音なので、取り消しの対象にしない。

### 6.1.7 Elastic Audio Worker / DSP / cache

- `compileAudioWarpRenderRequestIndex`はcurrent schema v12 Projectを先に検証し、編集された直接Audio Clipだけをcompileする。tempo map上のtarget beatをtarget sample rateの整数output frameへ1回だけ丸め、source windowのframe index、timing knot、実効pitch shift、保存済み`formantMode`、algorithm version `wsola-v1/dsp-2`、AudioAsset checksumから決定的なcache keyを作る。未編集Projectは従来のdecoded AudioBuffer経路をそのまま使う
- source resolverはcanonical 48 kHz mono/stereo PCM16 WAVのexact Clip windowをparseし、main threadからWorkerへchannel ArrayBufferをtransferする。Workerはpitch shift後にWSOLAでtiming knot間を0.5〜2倍へ伸縮し、requestどおりのsample rate / channel / exact frame数を持つfinite Float32 PCMだけを返す。protocol、shape、非有限sample、source window、上限違反は`invalid-request` / `invalid-pcm` / `resource-limit`として型付きに拒否する
- Worker clientは単調generationとAbortSignalを所有する。Project / Clip変更は旧generationを同期的に無効化してWorker queueへcancelを送り、CPU処理中のAbortはoperation専用Workerをterminateする。late / duplicate / unknown responseをcache、live graph、WAVへ採用せず、Worker errorではpending requestを全件settleしてProjectは保存済みmetadataを保持したまま再試行可能にする
- `AudioClipBufferCache`はcache key単位のsingle-flight、lease、leased entryを追い出さないLRUを持つ。派生PCMは1 entry / cache合計128 MiB以下で、algorithm version、checksum、source window、target rate、timing / pitch値、`formantMode`が変われば別keyになる。lease解放後だけLRU evictionし、未完了entryの全waiterがなくなればrenderをAbortする
- Worker input copy、source / pitch / WSOLA intermediate、derived outputのworst-caseをchecked arithmeticで見積もり、process-wideの重い音声処理384 MiB台帳へallocation前に予約する。派生cache保持中は同じ台帳のreservationをcache lifetimeへ移し、import / recording / humming / live / WAVとの同時実行も合算上限を越えない。上限超過はWorkerやOfflineAudioContextを作る前にfail closedする
- `formantMode: preserve`はsupported rateの安定した単音有声音を先に検査する。基音候補はchannel別の倍音振幅をenergy-linked RMSで集約し、奇数倍音と補間した偶数倍音の証拠で選ぶ。奇数倍音の証拠が実質ないmissing-fundamental入力だけ整数倍候補を許可し、弱い奇数倍音を持つ声は元の基音を維持する。時間frameごとの倍音包絡とchannel位相が定常かつ3共振modelのlog-RMSEが0.04以下の時だけ、移動後の倍音gridへ共振包絡を再合成する。疎な奇数倍音は偶数倍音から包絡をfitして奇偶の励振差を残し、pitch-downで追加する倍音も同じ奇偶の最終source倍音を参照する。無音、attack / decay、異母音、noise、vibrato、位相変化、model不一致は時間局所のlinked cepstral transfer、解析gate不成立はsample-exactなoff経路へfallbackする
- live、全体WAV、選択Track WAVは同じ`prepareAudioClipPlaybackBuffers`境界で必要assetをresolveし、同じrender request / cache leaseからAudioBufferを作って既存のAudio Clip plannerへ渡す。gain、fade、routing、automation、tailは派生PCMの後段で従来の共通経路を使う。full / selected scopeが同じClipを鳴らす場合はderived PCM16が一致し、A/Bのpitch bypassだけはlive用Project snapshotに限定する
- off / preserveは初期DSPの実装範囲である。manual formant editing、vibrato編集、polyphonic pitch、take folder / loop-cycle、phase-coherent multitrack、auto quantize / groove extraction、audio follow / Smart Tempo、unsupported rate / extreme shiftの品質保証は範囲外である。合成fixtureは共振再合成と安全fallbackを確認するが、実声品質はライセンス済み音声によるブラインドA/BまたはMUSHRAを別release gateとする

### 6.2 v1以降

- Rust native audio engine検証
- CPAL等で低レイヤーI/O検証
- JUCE採用の比較検討
- プラグインホストはクラッシュ分離・ライセンス・署名が課題

## 7. 保存形式

### 7.1 現在の実装

- Project schemaのcurrent versionは12。v1の`aliasOf`はruntime上の意味を持たず各Clip自身のpayloadが再生されていたため、v1→v2 migrationでは`aliasOf`だけを削除して独立Clipとして保持する。v2→v3はrole、tempo/signature map、AudioAsset / Automation metadataを決定的に加え、固定tempoの音とlegacy audio参照を失わない。v3→v4は全non-Masterへdirect-to-Master outputをexact 1件、sendを0件作る。v4→v5は空の`audioTakeFolders`、v5→v6は全AutomationLaneへ`bypassed: false`、v6→v7は`automationReadState: { globalEnabled: true, disabledTrackIds: [] }`だけを加えて既存の音を変えない。v7→v8は`schemaVersion`だけを更新し、v7で不正だったMaster targetを移行時に許容しない。v8→v9は既存Clipを変えずoptional `audioWarp`を許容し、v9→v10は既存warpを`formantMode: 'off'`へ移行する。TypeScript codecとRust native metadata境界は`v1 → v2 → v3 → v4 → v5 → v6 → v7 → v8 → v9 → v10 → v11 → v12`を順に適用し、canonical v12を保存する。
- schema v12では`lengthBeats`とtempo / 拍子mapが正本で、`bpm` / `timeSignature` / `lengthBars`は検証対象のcompatibility mirrorである。Track roleは名前から独立した正本、AudioAssetは`ready` / `unresolved`のmetadata union、Audio Clipはoptionalな`audioWarp`（存在する場合は必須`formantMode`を含む）、AudioTakeFolderはimmutable source windowとgapless comp、Automationはnon-Master volume / pan、instrument Trackのcutoffまたはeffective Master output volume target、point / interpolation、bypassed、Global / TrackまたはMaster Read、AudioRoutingはoutput / sendの非循環graphを持つ。
- linked Clipのconsumerは共有`resolveClipContent`を使い、instanceのID / start / length / loopとsourceのnotes / drum payloadを合成する。編集はsourceへ、ライブ/WAV/MIDIの配置とdrum乱数identityはinstanceへ帰属させる。
- codec / Rust保存境界は、非Master Clipの保存済みNote / DrumEventをlinked instance解決後に数える`resolved-stored` projectionを200,000件以下に制限する。これは従来の200,000 raw-item envelopeを狭めない互換上限であり、v1はinertな`aliasOf`を辿らず各Clip自身のpayloadを数え、派生Chord noteは含めない。複製候補もcommit前に同じ上限を検査する。

- Web版とTauri版は同じ`ProjectRepository`境界を使う。
- Web版はProject JSONをlocalStorage repository、Audio Asset bytesを専用IndexedDB repositoryへ分離する。Project側はgeneration/head/recovery journalとWeb Locksで破損・競合時にfail closedし、asset側はSHA-256 / byte lengthをreadごとに再検証する。
- Tauri版はRust所有のSQLite repository。`BEGIN IMMEDIATE`、stable operation ID、expected-head CAS、immutable canonical JSON generation、sticky tombstone、最低3 canonical世代で保存する。通常保存の2秒idle debounceとは別に、受理した最新revisionを即時のcrash draft transactionへstageする。
- crash draft receiptはSQLiteの`WAL` + `synchronous=FULL` transactionがcommitし、project/activation/revision/write IDとpayload bytesをrendererが照合した後だけ「保護済み」と表示する。起動時は因果関係が単一ならcanonical headへ復旧し、比較不能または複数activationなら`interrupted-save` branchとして全候補を残す。
- native pagehideはSQLite headを同期更新せず、WebView localStorageの専用emergency journalへ退避する。次回起動時に単一の因果候補だけをSQLiteへ再生し、比較不能なactivationは全て分岐として残す。
- async flushはcanonical保存後の一覧`list()` IPCを待った後、最新のactivation / revision / persistedRevision / coordinator dirty状態を再検証する。その待機中に次の編集が入った古いflushは成功を返さず、native closeは最新snapshotの検証済み同期recovery receiptを得た場合だけ終了へ進む。recoveryはcanonical `clean`とは区別したまま保護revisionを更新する。
- native closeは最初の非同期処理より前にStoreのproject mutation fenceを取得する。可逆なauthorization / flush / recovery失敗ではfenceとlifecycle ownershipを解放し、限定close command dispatch後は応答不明でも解放しない。
- repository初期化失敗は失敗したsingle-flight Promiseだけを解除し、保存の「再試行」から同一processで初期化を再実行する。失敗中にrevision 1以上の編集が作られた場合、再初期化で古い保存projectをactiveへ上書きせず、現在snapshotを保存して既存projectも保持する。
- 旧localStorageはexact raw snapshotをSQLiteへ先にbackupし、候補をstagingした後、source再検証と単一transactionで公開する。移行元bytesは自動削除しない。
- TauriのAudio Assetはapp data内`audio-assets-v1/sha256`のcontent-addressed objectであり、canonical save / crash draft前に全ready参照を検証する。起動時はstaging recovery後、全retained generation / draftをreachability rootにしたGCを行う。

### 7.2 デスクトップ永続化

MVPの正本はapp data directory内の`projects-v1.sqlite3`。Project集約はUI都合の正規化tableへ分解せず、`project-model` codecが生成したversioned canonical JSON snapshotとして保持する。正本DBそのものやOS pathはrendererへ公開しない。

交換形式は目的別に2つある。

- `.ctsproj.json`: 16 MiB以下のcanonical Project metadata。AudioAsset descriptorをexact roundtripするがbinaryを同梱しない。対応objectが同じrepositoryにないimportは現在Projectを置換しない
- `.ctsbundle` v1: 32-byte little-endian header、512 KiB以下のcanonical manifest、16 MiB以下のcanonical Project JSON、checksum昇順のdistinct ready Audio Asset payloadからなるpathless container。file全体は128 MiB以下で、SQLite、absolute path、Elastic Audio解析 / 派生PCM、A/B状態、その他の再生成可能cacheを含めない

`project-bundle` codecは`header + manifest + Project + distinct payloads`をsafe integerで事前合算し、operation全体が128 MiBを超える候補をrepository read / output allocation前に拒否する。rendererは同時に存在し得るapp-controlled copyの保守的envelopeとして384 MiBを予約する。import decodeは入力bufferのsubarrayをborrowし、whole-bundle decoder copyを作らず、header / manifest / canonical Project / 全payloadのlength・SHA-256・exact終端を検証する。

native export commandはTauri `Request`のborrowed raw bodyをsize・header・manifest structureまで検証してから、dialog / blocking atomic writeをまたぐcommand-owned cloneをexact 1回だけ作る。native openはstack上の32-byte headerとfile metadataを検証してから`[0x01][filenameLengthLE][basename][bundle]`用bufferを確保し、cancelはexact `[0x00]`を返す。saveは`{ status: "saved" | "cancelled" }`を返す。JSON/base64 IPC、任意path、検証前cloneは許可しない。

renderer importはbundle全体を検証してからdistinct payloadをcontent-addressed repositoryへstoreし、全receiptのchecksum / byte length一致後だけfresh Project IDへcloneして1回のProject adoptionを行う。検証・store・receipt・adoptionの失敗またはcancelでは現在Project、history、revisionを変えない。repositoryにrollback/delete APIはないため、full validation後の後続store / adoption失敗ではimmutableな未参照objectが残り得る。nativeはgeneration-aware GCを持つが、Web generation-aware orphan GCは既知制約である。

プロジェクト JSON の open では、Rust が wave5 v3 を判別した場合に `[0x02][filenameLengthLE u32][UTF-8 basename][元のファイル bytes]` を返す。通常の open は tag 1、キャンセルは tag 0 を使う。renderer が UTF-8 と形式を再確認し、同じ変換ダイアログを Web とデスクトップで使う。確認後は共通の `cloneProjectForImport` と `replaceProject` を通す。変換器は `project-model` 内の純粋関数で、wave5 の読み込み正規化（d85f796）と現行の codec・再生予算を使用する。

### 7.3 互換性

- `schema_version` を持つ
- migrationを `src-tauri/migrations` に保存
- 新バージョンで開いた後も、必要なら旧形式エクスポートを提供

## 8. AI接続

### 8.1 AI Coachに送るデータ

デフォルト送信可能:

- BPM、キー、拍子
- コード進行
- MIDIノートの抽象情報
- ユーザー質問

デフォルト送信しない:

- 音声ファイル
- プロジェクト全体
- 個人名/パス情報
- 未公開作品の生音源

### 8.2 プロンプト方針

- 既存曲に似せる依頼は避ける
- 提案には理由を付ける
- 初心者モードでは専門用語を段階的に出す
- 出力はJSON schemaで受け、UI側で表示

## 9. セキュリティ

- production capabilityは`main`だけを明示選択し、application-owned persistence/file/close commands、端末全消去に必要なWebView browsing-data cleanup、close-event listen/unlistenだけを許可する。汎用fs/dialog/shell/opener権限は与えない
- `withGlobalTauri: false`、asset protocol無効、unused Tauri commands削除
- bundled originと固定Vite開発origin以外へのnavigation、新規WebViewをRustで拒否
- production CSPからlocalhost WebSocketを除外し、Vite HMRだけdev CSPで許可
- protected tag preflightはproduction / development security object、`main` capability全件、window / build / package identity、root / Studio / Desktopの全scripts・build tool依存・`pnpm-workspace.yaml`内のoverrides / 依存build script許可、内部package manifest / export、Tauri bundle全体をexact allowlistで固定する。production commandはpackage名filterではなくworkspace実pathを使う。isolation patternを含む未知security key、重複workspace package、platform Tauri override / repository Cargo config、npmrc / pnpmfile、Studioからrepo rootまでにある自動探索PostCSS configを禁止し、`pnpm-workspace.yaml` / `pnpm-lock.yaml` / `vite.config.ts` / `build.rs`はregular fileかつ改行正規化SHA-256一致、`public/`はexact `_redirects`だけを許可する。依存installはlifecycle scriptを無効化し、各署名OS jobがsecret読込前にclean worktreeとrelease policyを再検証する
- 依存install後のrelease policy testは正規TOML parse結果からCargoのfeature・dependency・target・build targetをexact比較し、Studio / packagesのTS/JS source graph、relative import / export / require / dynamic importのroot境界、Vite config、単一source entry、Rustのsource graph / FFI / network APIを実repository上で検査する。`fetch` / XHR / WebSocket / EventSource / beacon / WebRTC / WebTransport / Worker、HTTP/STUN/TURN、protocol-relative URL / meta refresh、未許可Cargo target、source-root外`#[path]` / `include!`を拒否する
- Portable Bundle docs gateは実装定数と文書を照合し、32-byte header、512 KiB manifest、16 MiB Project、128 MiB total、384 MiB renderer予約、operation全体の事前拒否、native borrowed validation + one bounded clone、cancel wire、validation-before-store、all-receipts-before-fresh-ID adoption、orphan GC制約の欠落や「未実装」への退行を拒否する
- Vite build直後は最終`dist`を明示的な`production` / `e2e` profileで再検査する。productionはHTMLを`index.html`と`index-<hash>.js`の1組だけ、E2Eは`index.html` / fatal fixtureと`app-<hash>.js` / `fatal-boundary-<hash>.js`の2組だけに限定し、参照entryの実在、exact `_redirects`、許可済みCSS / HTML / JS以外の出力、symlink / size境界、RTC・socket系primitive、protocol-relative / 未許可remote URLを検査する。通常Web build、Desktop smoke / bundle、3OS CI、signed macOS / Windows / Linux buildの各platform-specific出力で実行する
- bundle identifier `com.composetutor.studio` と `useHttpsScheme: true` はpackage/app data/origin互換性のため初回release前から固定
- 任意ファイルアクセスを制限
- 外部URL通信は明示的な設定時のみ
- LLM APIキーはOS Keychain相当へ保存
- プロジェクト内スクリプト実行は原則しない

## 10. CI/CD

- Web: Combined仕様書の再生成差分とPortable Bundle docs contract、typecheck、unit/integration、production build、Playwright Chromium E2E
- Desktop 3OS: rustfmt、clippy `-D warnings`、Rust test、unsigned production bundle（Linux AppImage / macOS app / Windows NSIS）build
- Desktop 3OS: test専用embedded WebDriverによる実WebView smoke
- Supply chain: pnpm audit、Linux RustSec audit、npm/Cargo/GitHub Actionsのweekly Dependabot更新
- Linux release: GStreamerを含むAppImageをbundleし、生成物の起動・音声smokeをrelease workflowで検証する
- stableなaggregate `test` jobだけをbranch protection/auto-mergeのrequired statusにする
- native-testは別target directoryへ生成し、production artifact pathを上書きしない
- schema migration test
- PR: OS/CPU別production executable size上限
- signed release: installer/package size上限

## 11. 技術的な未確定点

| 項目 | 状態 | 確認方法 |
|---|---|---|
| Web Audioのみで十分な遅延か | 要検証 | 主要OS/ブラウザWebViewで実測 |
| Tauri WebViewのWeb Audio差異 | macOS基本transport確認済み | Windows WebView2/Linux WebKitGTKは3OS CI、音質は実機release checklist |
| Drum event planのlive/WAV parity | 共通resolver実装済み | multi-clip、UI未mount、partial clip、loop occurrenceの回帰テスト |
| Drum PCM bit決定性 | source決定性・pinned Chromium再WAV全bytes一致を実装済み | 同一build/engine/sample rateの回帰E2Eを維持し、cross-engineは音響比較基準を別途定義 |
| Drum `Clip.loop` | 未展開 | drum pattern periodを仕様化してlive / WAV / MIDIの期待回数をE2E検証 |
| Transport loop generation | 全曲fallbackとactive restart実装済み | 0..0、song end、6/8、starting / playing切替、旧session cleanupを回帰テスト |
| Natural tail analytic ceiling | source/Filter/EQ/Delay/Reverb/Compressor/Master limiter共通plan・40秒cap実装済み | Chromium実DSPで80Hz/Q18 ringingが解析上限内、Compressorが6msである回帰を維持し、他engineでも測定 |
| Web Audio PCM bit identity | 未保証 | source PRNGのseed化とは別に、browser / WebView engine差を許容する音響比較基準を定義 |
| VST3 host | 将来検証 | SDKライセンス、クラッシュ分離、サンドボックス調査 |
| Stem separation | 将来検証 | ローカル/クラウドモデルの速度・品質・権利評価 |
| Web Audio Asset orphan GC | IndexedDB保存・検証・deduplicateは実装済み、generation-aware GCはnativeのみ | browser Project generationとIndexedDBを同一origin lock下で走査し、future/corrupt evidence時に削除を止める設計を追加 |
| Audio Clip loop phase | source range反復、right trim、live/WAV parityは実装済み。loop中left trim / splitは無効 | persisted phase fieldとmigrationを追加してからeditor / planner / exportを同時に有効化 |
| Portable Project bundle | `.ctsbundle` v1をWeb/nativeへ接続済み。canonical manifest、128 MiB total、事前size projection、全payload検証、deduplicate store、fresh-ID atomic adoptionを持つ | Web generation-aware orphan GCと3OS signed candidateでの大容量実機検証を継続する |

デスクトップシェル、test隔離、署名前条件の詳細は`docs/12_desktop_shell.md`を参照する。

### 選択Track WAV renderer

full-mixとselected Trackは同じoffline renderer、export operation lock、lease handoffを使う。selected scopeはoriginal Projectからroutingを一度だけcompileし、pure downstream mixを`buildTrackGraphs`と`planAudioTail`へ供給する。schedule、asset preflight、decode lease、resource estimateはsource-only transient Project、graphとautomationはimmutableなoriginal Projectを参照する。schema、Rust command、permission、persistenceは変更しない。

### ステムZIP

- `features/export/exportStems.ts`が、鳴るInstrument / Drum / Audio Track(`computeAudibleTracks`でmute/soloを解決、Master / Busは除外)を1つずつ選択Track rendererで書き出し、`zipStore`(STORE、固定DOS日時1980-01-01、UTF-8 flag、CRC-32、Unix mode 0644)へ順に詰める。同じProjectと形式なら同じbytesになる
- 対象Trackは、mixerと同じ`resolveAudioRoutingMix`(Bus経由のsolo / mute / sendを解決)で鳴り、Masterまで届くInstrument / Drum / Audio Trackである。soloされたBusはその入力源を残し、muteされたBusだけに流れるTrackは除く。
- 全ステムの長さは、各Trackの`planSelectedTrackWavRender`(tail込み)のうち最長のframe数にそろえ、`WavRenderOptions.minFrames`で全ステムを同じ長さでrenderする。無音でpaddingするのではなく、各ステムは自分のdelay / reverb tailをその長さまで自然に含む。P50の形式options(サンプルレート・ビット数・ディザ)をそのまま渡し、P51のノーマライズは使わない。ループ範囲書き出し(P53)をマージした時は同じ範囲を全ステムへ渡す
- メモリ: 事前にarchiveの正確なbyte数(各entryの`30 + 名前bytes + WAV bytes`のlocal entry、`46 + 名前bytes`のcentral entry、22 bytesの終端の合計)を計算し、1 GiB超とZIP32の限界(4 GiB、65,534ファイル)をrender前に拒否する。1度にrenderするのは1ステムだけで(そのステムのClipが使うdecode済み素材は、そのrenderの間だけ保持する)、rendererのFloat32 bufferは常に1ステム分で、各renderのleaseはZIPへ渡した直後に解放する。entry名は`NN_名前.wav`全体をUTF-8で200 bytes以内にcode point単位で切り詰め、重複解決の前に適用する。ZIPに残るのは符号化済みWAV bytesだけである
- native: `file_export_zip`(専用permission `allow-file-export-zip`)は`file_export_wav`と同じ`export_file`を通り、候補名(`.zip`、240 bytes)、1 GiB上限、`PK\x03\x04`と最小30 bytesのheader、OS picker、temp write→atomic replaceを検証する。Webはbrowser downloadで、ネットワーク通信はしない。schema、persistenceは変更しない
