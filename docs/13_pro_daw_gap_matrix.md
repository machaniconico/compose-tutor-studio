# 13. Pro DAW ギャップマトリクス

## 1. 比較条件

- 基準日: 2026-12-28（schema v16・R3-4 / Phase 1〜5A / Stage 1–2 / Phase 6A〜8D 同期）
- 比較対象: Cubase Pro 15.0.30 / Logic Pro 12.3 / 現在の Compose Tutor Studio リポジトリ
- Cubase の根拠は Steinberg 公式 Cubase Pro 15.0 マニュアル、Logic Pro の根拠は Apple 公式 Logic Pro ユーザガイドだけを使用する。
- この表は「競合と同じ画面や全機能を複製する」計画ではない。初心者が曲を完成させる導線を保ちつつ、録音・編集・ミックス・書き出しを壊さず拡張するための差分台帳である。
- 現アプリの判定は、production UI から利用でき、保存・Undo・再生・書き出しの該当境界まで接続されているかを基準にする。単独の型、未接続コード、将来用フィールドだけでは「実装済」としない。
- Stage 1–2 の学習・操作支援には、全コースの段階別フィードバック、つまずき時の案内、Active Tool Guide が含まれる。制作機能に関わる伴奏と書き出しの追加は §2 に反映する。

### ステータス

| 表記 | 判定 |
|---|---|
| 実装済 | 現行の対象範囲で end-to-end に利用でき、主要テストがある |
| 部分 | 基本機能または一時ツールはあるが、プロジェクト統合・高度編集・互換性のいずれかが不足 |
| 未実装 | production の利用導線がない。将来用の型や内部コードだけの場合も含む |

### 優先度

| 優先度 | 意味 |
|---|---|
| P0 | 次の土台。これがないとオーディオ制作または後続データモデルを安全に拡張できない |
| P1 | 制作・録音・ミックスを実用域へ引き上げる機能。P0 の安定後に追加する |
| P2 | 外部エコシステム、業務交換、高度な映像・空間音響。独立した技術検証と製品判断が必要 |

## 2. 機能ギャップ

| カテゴリ | Cubase Pro 15.0.30 / Logic Pro 12.3 の代表機能 | 現アプリ | 優先度 | 差分と採用方針 | 公式根拠 |
|---|---|---|---:|---|---|
| プロジェクト、履歴、素材管理 | 多数のトラック種別、素材参照、プロジェクト内の音声を前提に編集する | **部分** — 現行 schema v16、SQLite 自動保存、クラッシュ復旧、Undo/Redo、`.ctsproj.json` のメタデータ往復、app-owned SHA-256 Audio Asset、Web/native の `.ctsbundle` v1 を備える。Bundle は canonical Project と全 ready object を含み、128 MiB total、512 KiB manifest、16 MiB Project、384 MiB operation 予約を適用する。全 payload 検証後に store し、全 receipt 照合後に fresh-ID adoption を行う。Phase 3 で Asset Pool Browser の `AssetPoolDialog` と Web IndexedDB 世代対応孤立アセット GC の `pruneOrphanWebAudioAssets` を部品として実装済み。Phase 6A で制作画面から Asset Pool を閲覧できるようになり、R3-1（`5e8317f`）で Web IndexedDB 世代対応孤立アセット GC を安全確認・排他制御付きで運用接続した | P0 | 大容量 Bundle の 3OS roundtrip は横断ゲート。業務交換は Phase 11 | [Cubase Pro Help](https://www.steinberg.help/r/cubase-pro/15.0/en), [Logic Pro project basics](https://support.apple.com/en-ie/guide/logicpro/lgcpe9cc47b2/mac) |
| トラック管理と音色 | Audio / MIDI / Instrument / Group / FX / Folder などを作成・削除・複製・並べ替えでき、音源やパッチを選べる。Logic は Track Stacks も持つ | **部分** — 制作画面から Instrument / Drum / Audio / stereo Bus の追加、non-Master の複製・並べ替え、一般 Track の削除・改名、内蔵 synth 4 音色選択ができる。学習 Track は role で識別し、改名可能・削除保護、複製先は general。Phase 2 で Track Folder / Group Stack のドメイン操作とコンテンツアドレス型 Track Freeze キャッシュを実装した。Phase 8C で Mixer から楽器・ドラムをフリーズ / 解除でき、再生時にキャッシュを使う。対象の編集で自動解除する。Phase 6H でトラックごとに最大16版を保存・復元できる | P0 | Folder / Stack と Freeze は Phase 6C・6F を参照 | [Cubase Pro Help](https://www.steinberg.help/r/cubase-pro/15.0/en), [Logic Pro Track Stacks](https://support.apple.com/en-ca/guide/logicpro/lgcp9bc4b63d/mac) |
| MIDI / Drum 編集 | Piano Roll、controller lane、pitch bend、aftertouch、step input、複数 part 編集、expression map、詳細 quantize など | **部分** — Piano Roll のノート編集・量子化・scale snap・ゴーストノート・ノート加工・移調、Drum Step Sequencer のスウィング・確率・チョーク・次小節コピー、ステップ入力、PC 鍵盤 / Web MIDI 演奏、リアルタイム / レトロスペクティブ MIDI 録音、MIDI import/export に対応する。Phase 1 で CC64 Sustain / CC1 Modulation / CC11 Expression / Pitch Bend を TS/Rust schema v13、Piano Roll コントローラーレーン、Web MIDI パーサー、SMF 双方向、live / WAV に接続した | P1 | MIDI テイク編集は Phase 7D-2 で対応。MPE 録音、高度 transform、複数 part 編集が残る | [Cubase Key Editor](https://www.steinberg.help/r/cubase-pro/15.0/en/cubase_nuendo/topics/midi_editors/midi_editors_key_editor_r.html), [Cubase Scale Assistant](https://www.steinberg.help/r/cubase-pro/15.0/en/cubase_nuendo/topics/midi_editors/midi_editors_scales_in_key_editor_r.html), [Logic Pro User Guide](https://support.apple.com/guide/logicpro/welcome/mac) |
| コード、スケール、伴奏支援 | 両製品に Chord Track があり、Cubase は Chord Assistant、Logic は Chord Track と Session Players の連携を持つ | **部分** — Chord Track、機能和声表示、コード候補、scale guide、Bass/Melody Assistant、学習解説、編集可能なコード伴奏に対応する。Stage 2 で「バラード風の分散和音」「ポップ風のずらし弾き」を追加した | P1 | 学習解説と伴奏の編集操作を維持し、コード追従オーディオを Phase 7 で扱う | [Cubase Chord Track](https://www.steinberg.help/r/cubase-pro/15.0/en/cubase_nuendo/topics/chord_functions/chord_functions_chord_track_c.html), [Cubase Chord Assistant](https://www.steinberg.help/r/cubase-pro/15.0/en/cubase_nuendo/topics/chord_functions/chord_functions_chord_assistant_c.html), [Logic Pro chords](https://support.apple.com/en-ie/guide/logicpro/lgcp2633963f/mac), [Logic Pro Session Players](https://support.apple.com/en-ie/guide/logicpro/lgcpbf624405/mac) |
| セクション、非線形アレンジ | Cubase の Arranger Track は chain、repeat、live jump、flatten を持つ。Logic の Live Loops は cell/scene を同期再生し Tracks area へ記録できる | **部分** — section label、Clip の独立 / 連動複製、transport loop がある。Phase 4 で Section Chain の非線形セクション反復と、1 Undo Flatten の基盤となる展開・Project 変換を実装した。Phase 7A・7B で Section Chain の展開と試聴、7D-3 でセル・シーンの同期起動と曲への一括配置に対応した | P1 | 演奏は曲末まで。既存範囲への上書きは対象外 | [Cubase Arranger Track](https://www.steinberg.help/r/cubase-pro/15.0/en/cubase_nuendo/topics/arranger_track/arranger_track_c.html), [Logic Pro Live Loops](https://support.apple.com/guide/logicpro/live-loops-overview-lgcpf46ffc88/10.7/mac/11.0) |
| Tempo / 拍子 / musical time | Tempo Track、拍子イベント、tempo change、音声からの tempo 解析・追従を扱える。Logic は Smart Tempo を持つ | **部分** — Tempo / 拍子 Map と `lengthBeats` が正本で、固定値は legacy mirror。制作画面でイベント追加・編集・削除、beat 0 保護、Undo / Redo、保存に対応する。live / WAV / MIDI / timeline / metronome / 主要 editor は共通変換を使う。Phase 1 で step / linear の連続テンポランプをデータモデルと beat ↔ time の解析積分・逆変換まで実装した。Phase 6A で linear テンポランプ編集 UI、Phase 8A で Smart Tempo Lite の BPM 推定 UI を追加した | P1 | Tempo Automation は Phase 6。継続的なテンポ追従は Phase 8 | [Cubase Tempo Track](https://www.steinberg.help/r/cubase-pro/15.0/en/cubase_nuendo/topics/editing_tempo_and_signature/editing_tempo_tempo_track_c.html), [Cubase Signature Track](https://www.steinberg.help/r/cubase-pro/15.0/en/cubase_nuendo/topics/tracks_about/tracks_about_signature_track_c.html), [Logic Pro tempo overview](https://support.apple.com/guide/logicpro/tempo-overview-lgcp3c2e8ef9/mac), [Logic Pro Smart Tempo](https://support.apple.com/guide/logicpro/smart-tempo-overview-lgcp9281e70c/10.7/mac/11.0) |
| Audio Asset / Audio Track | 音声をプロジェクトへ読み込み、region/event として配置・分割・trim・fade・crossfade・loop・gain 調整できる | **部分** — WAV / MP3 / M4A / AAC の読み込みと単一入力録音をローカルで 48 kHz mono/stereo PCM16 WAV に正規化し、content-addressed object として保存する。Audio Track / Clip の配置、波形、移動、左右 trim、gain、fade、loop、split、独立複製、削除、missing / changed 表示、`.ctsbundle` の ready asset 往復に対応する。shared planner で live / WAV を揃え、Phase 1 で重複 Clip の等パワー自動クロスフェードを追加した。Phase 3 で Asset Pool Browser の `AssetPoolDialog` と Web IndexedDB 世代対応孤立アセット GC の `pruneOrphanWebAudioAssets` を部品として実装済み。Phase 6A で制作画面から Asset Pool を閲覧できるようになり、R3-1（`5e8317f`）で Web IndexedDB 世代対応孤立アセット GC を運用接続した | P0 | 非破壊 source range と asset integrity を回帰検証する。loop 中の左 trim / split と高度な重なり編集は Phase 8。Bundle 実機検証は横断ゲート | [Cubase Pro Help](https://www.steinberg.help/r/cubase-pro/15.0/en), [Logic Pro project basics](https://support.apple.com/en-ie/guide/logicpro/lgcpe9cc47b2/mac) |
| Audio 録音、take、comping | Audio/MIDI 録音、cycle take、punch、lane/take folder、comping、複数入力を扱える。LogicのQuick Swipe CompingはAudio take folder向けで、MIDI take folderでは利用できない。外部I/OではCubaseの`Measure Delay`、Logic ProのI/O Utility `Latency Detection (Ping)`が入出力間遅延を測定する | **部分** — 単一入力の dry 録音、Record Arm、shared-clock、推定 / 物理ループバック実測 / 手動 latency 補正、2〜128 固定パスの bounded Cycle、独立 locator と pre / post-roll を持つ bounded Auto Punch、Audio Take Folder の手動 Comp に対応する。Asset-first 採用、1 Undo、保存 / 再読込、live / WAV 共通 Comp planner を備える。Phase 4 で最大10分チャンク PCM16 録音、Quick Punch、自動入力モニター、Take Folder Flatten の個別モジュールを実装した | P1 | Phase 8 で各モジュールの録音画面への接続、長時間ディスクストリーミング、Multi-Input、Auto Punch と Cycle の併用、任意オーバーラップ、入力ホットスイッチ、Named Comps を扱う。MIDI Comp は Phase 7、実機判定は横断ゲート | [Cubase recording lanes and takes](https://www.steinberg.help/r/cubase-pro/15.0/en/cubase_nuendo/topics/track_handling/track_handling_lanes_working_with_c.html), [Cubase assembling takes](https://www.steinberg.help/r/cubase-pro/15.0/en/cubase_nuendo/topics/track_handling/track_handling_assembling_operations_c.html), [Cubase Punch In and Punch Out](https://www.steinberg.help/r/cubase-pro/15.0/en/cubase_nuendo/topics/playback/playback_punch_in_and_punch_out_c.html), [Cubase Pre-Roll and Post-Roll](https://www.steinberg.help/r/cubase-pro/15.0/en/cubase_nuendo/topics/recording/recording_using_preroll_and_postroll_t.html), [Logic Pro record multiple takes](https://support.apple.com/guide/logicpro/record-multiple-audio-takes-lgcpb19806af/mac), [Logic Pro comping overview / Quick Swipe](https://support.apple.com/guide/logicpro/comping-overview-lgcp317d758e/mac), [Logic Pro pack existing regions](https://support.apple.com/guide/logicpro/pack-regions-into-take-folders-lgcpb194093e/mac), [Logic Pro Quick Punch / Autopunch](https://support.apple.com/guide/logicpro/punch-in-and-out-of-audio-recordings-lgcpb19bfd0d/mac) |
| Audio の time / pitch 編集 | Cubase は AudioWarp / VariAudio、Logic は Flex Time / Flex Pitch で timing と pitch を編集できる | **部分** — 初期 Elastic Audio は 60 秒以内の ready・非 loop Audio Clip に非破壊 timing marker、単音 pitch region、`formantMode: off / preserve` を保存する。0.5〜2 倍、±300 cent の手動編集、解析波形 / pitch trace、A/B、Undo / Redo、live / full / selected Track WAV 共通の `wsola-v1/dsp-2`、Worker cancel、128 MiB 派生 cache、384 MiB 共有 resource gate に対応する。Phase 4 でトランジェントから WSOLA marker を生成する Audio Quantize と、BPM を推定する Smart Tempo Lite の解析を実装し、Phase 8A で両方を編集画面に接続した | P1 | groove 抽出とテンポ追従、手動フォルマント / ビブラート、和音補正、マルチトラック位相整合、Take Folder / Loop 適用、対応範囲の拡大と実声品質は Phase 8 | [Cubase AudioWarp](https://www.steinberg.help/r/cubase-pro/15.0/en/cubase_nuendo/topics/sample_editor_window/sample_editor_inspector_audiowarp_r.html), [Cubase VariAudio](https://www.steinberg.help/r/cubase-pro/15.0/en/cubase_nuendo/topics/sample_editor_variaudio/sample_editor_variaudio_c.html), [Logic Pro Flex overview](https://support.apple.com/guide/logicpro/flex-time-pitch-logic-pro-mac-audio-track-lgcp308143aa/mac), [Logic Pro Flex Pitch editing](https://support.apple.com/guide/logicpro/edit-pitch-and-timing-with-flex-pitch-lgcpc53e6bef/mac) |
| ハミング / 単音音声 → Melody MIDI | VariAudio と Flex Pitch は、解析済みの単音音声から MIDI note を生成できる | **部分**: 60秒以内のマイク直録りまたは録音済み単音fileをローカル解析し、bounded waveform / pitch trace上でsegmentのpitch、位置、境界、split / merge / 除外を候補専用Undo / Redo付きで手修正して、既存MIDI Clipへ1回の変更で配置できる。権限・device失敗時のfile fallbackとexact録音上限も実装済み。polyphonic transcription、formant補正、source audio修復はない | P0 | capture/file decode → bounded preview → transient segment編集 → tempo/grid quantize → NoteEvent確定を回帰維持する。実機精度と長い素材のUXを評価する。和音採譜（polyphonic transcription）・歌詞認識・原音修復は、§5 の Phase 9 でそれぞれ独立した研究ゲートとして扱う | [Cubase Extracting MIDI from Audio](https://www.steinberg.help/r/cubase-pro/15.0/en/cubase_nuendo/topics/sample_editor_variaudio/sample_editor_variaudio_midi_extract_from_audio_t.html), [Logic Pro Create MIDI from Flex Pitch Data](https://support.apple.com/guide/logicpro/create-midi-from-audio-recordings-lgcpe2fd1b83/mac) |
| ボーカルカット / Stem 分離 | 両製品は vocal、drums、bass、その他などを推定分離する Stem Separation を持つ | **部分** — ローカル Mid/Side の中央定位軽減、3 preset、A/B、PCM 16-bit WAV 書き出しに対応する。中央にない vocal や reverb は残り、中央の楽器も減る | P0 / P2 | 5分上限・codec padding・cancel/recovery の既存回帰を維持する。ONNX 4 ステム分離は Phase 9 の独立ゲート | [Cubase Stem Separation](https://www.steinberg.help/r/cubase-pro/15.0/en/cubase_nuendo/topics/audio_functions/audio_functions_stem_separation_r.html), [Logic Pro Stem Splitter](https://support.apple.com/guide/logicpro/extract-vocal-instrumental-stems-stem-lgcp61bae908/mac) |
| Mixer、routing、bus/send | MixConsole/Mixer は insert、send、group/aux、output、VCA、side-chain、複数 routing、automation を扱う | **部分** — Track volume / pan / mute / solo、Master gain / limiter、insert、stereo Bus、main output、pre/post-fader send / return、循環拒否、edge-aware solo、live / WAV 共通 DAG を備える。Phase 2 で循環検出付きの決定論的サイドチェインダッキング処理と、7帯域リアルタイムスペクトラム・短時間 LUFS・ピークメーターを追加した。Phase 8C で Mixer の Sidechain Ducking 設定（入力元・深さ・戻り）を live / WAV に接続した | P1 | sidechain 設定の永続化、VCA と Send Automation は Phase 6。専用マスタリングメーターは Phase 8、外部ハードウェア I/O routing は Phase 10 | [Cubase MixConsole](https://www.steinberg.help/r/cubase-pro/15.0/en/cubase_nuendo/topics/mixconsole/mixconsole_c.html), [Logic Pro mixing overview](https://support.apple.com/guide/logicpro/mixing-overview-lgcpbc219818/mac), [Logic Pro channel strip types](https://support.apple.com/guide/logicpro/channel-strip-types-lgcpbc2192ea/10.7/mac/11.0) |
| Automation / modulation | Track/region automation、Read / Touch / Latch / Writeなどのmode、parameter curve、parameter groupのSuspend / Fill / Preview系workflowを持ち、mixやplug-in parameterを時間変化させられる | **部分** — Track volume / pan / filter-cutoff と effective Master output volume の lane 編集、lane Read / Bypass、Global / Track または Master Read、対応対象の Read / Touch / Latch / Write を備える。pass 中は Project を保持し、確定時に 1 Undo / save revision を作る。mode と pass ownership は runtime-only で、live / full / selected Track WAV は同じ Read resolver を使う。Phase 2 で `curve: -1..1` のカーブ形状と相対 Trim ミューテーションを実装し、Phase 6B で両方の編集 UI を追加した。Phase 6H で Region Automation と MIDI CC / LFO をライブと WAV の共通評価に接続した | P1 | 追加 Master 対象と Preview は未対応 | [Cubase Automation Modes](https://www.steinberg.help/r/cubase-pro/15.0/en/cubase_nuendo/topics/automation/automation_automation_modes_c.html), [Cubase Touch](https://www.steinberg.help/r/cubase-pro/15.0/en/cubase_nuendo/topics/automation/automation_touch_c.html), [Cubase Auto-Latch](https://www.steinberg.help/r/cubase-pro/15.0/en/cubase_nuendo/topics/automation/automation_autolatch_c.html), [Cubase Read/Write](https://www.steinberg.help/r/cubase-pro/15.0/en/cubase_nuendo/topics/automation/automation_writeread_automation_c.html), [Logic Pro automation modes](https://support.apple.com/guide/logicpro/choose-automation-modes-lgcpb1a6ab26/mac), [Logic Pro live automation](https://support.apple.com/guide/logicpro/record-live-automation-lgcpb1a6c15d/mac) |
| 内蔵音源、effect、sample library | 多数の software instrument / sampler / effect、preset browser、multi-output、modulation を持つ | **部分** — 内蔵 subtractive synth / drum と5種の insert を備える。Phase 1 でテンポ同期ディレイ（1/16〜1/2・付点・3連）の処理、Phase 3 で AudioAsset を使う Chromatic Sampler（±2オクターブ音程追従・ADSR・ループ）の音源基盤を追加した。Phase 8A で Tempo-Sync Delay UI を追加した。Phase 8D で AudioClipEditor から選択範囲を Chromatic Sampler の 13 鍵で試奏できる。スペクトラムと短時間 LUFS / ピークは Mixer で扱う | P1 | Sampler の音源割当・設定保存、音源 / preset browser、multi-output、マルチサンプル / ベロシティレイヤー、コンボリューションリバーブ、専用マスタリングメーターは Phase 8。LFO と MIDI CC は Phase 6H で対応済み | [Cubase Pro Help](https://www.steinberg.help/r/cubase-pro/15.0/en), [Logic Pro User Guide](https://support.apple.com/guide/logicpro/welcome/mac) |
| Export、bounce、相互運用 | 複数 format、channel/stem、range、real-time/offline bounce、業務用交換形式を扱う | **部分** — 全体・選択 Track の stereo WAV、44.1/48 kHz・16/24 bit・TPDF ディザ、WAV / MIDI の範囲指定、LUFS / True Peak 計測と正規化、SMF Format 1 MIDI、`.ctsproj.json`、`.ctsbundle` v1 に対応する。Stage 2 の全曲ステム ZIP は Bus と Master ミックスを個別に同梱できる。WAV は用途別プリセットと部分ループ書き出しのチェックリスト警告を備える。Phase 6A でステム ZIP の範囲指定、Phase 8B で外部歌声合成ソフト用の書き出しを追加した。デスクトップ版は標準 MIDI（SMF Lyric）に対応し、ブラウザ版は標準 MIDI と MusicXML 3.1 に対応する | P1 / P2 | MP3 / M4A と、ステム加算でミックスを再構成できる条件の検証は Phase 6。デスクトップ版の MusicXML 保存、AAF / DAW 間プロジェクト XML は Phase 11 | [Cubase Export Audio Mixdown](https://www.steinberg.help/r/cubase-pro/15.0/en/cubase_nuendo/topics/export_audio_mixdown/export_audio_mixdown_r.html), [Logic Pro bounce](https://support.apple.com/en-gb/guide/logicpro/lgcp785a41c3/mac), [Logic Pro sharing](https://support.apple.com/guide/logicpro/sharing-overview-lgcp5a70f0fc/10.7/mac/11.0) |
| 楽譜 | MIDI を譜面表示・入力・layout・印刷/出力できる | **部分** — Phase 5A の閲覧用五線譜ビュー（`ScoreView`）に対応する。Phase 8B で MusicXML 3.1 に任意の歌詞（`<lyric>`）を追加した。MusicXML の保存はブラウザ版のダウンロード機能で利用できる | P2 | 譜面からの直接入力、印刷レイアウト、MusicXML 相互運用、デスクトップ版の MusicXML 保存コマンド接続は Phase 11 | [Cubase Score Editor](https://www.steinberg.help/r/cubase-pro/cubasescore/15.0/en), [Logic Pro Score Editor](https://support.apple.com/guide/logicpro/score-editor-interface-lgcpc7885e0b/10.7/mac/11.0) |
| 外部 plug-in / controller | Cubase は VST、Logic は Audio Units をhostし、両製品とも MIDI/controller mapping を持つ | **部分** — Web MIDI 入力に加え、Phase 4 で MIDI Learn レジストリを実装し、Phase 7A で CC 割当 UI を追加した。CLAP / VST3 / AU ホストと専用 control surface の操作導線は未実装 | P2 | 専用 control surface / remote mapping とプラグインの隔離、PDC、状態保存、署名 / SDK 検証は Phase 10 | [Cubase VST plug-ins](https://www.steinberg.help/r/cubase-pro/15.0/en/cubase_nuendo/topics/installing_and_managing_plugins/installing_and_managing_plugins_plugin_manager_installing_vst_plugins_c.html), [Cubase MIDI Remote](https://www.steinberg.help/r/cubase-pro/15.0/en/cubase_nuendo/topics/midi_remote/midi_remote_c.html), [Logic Pro Audio Units](https://support.apple.com/guide/logicpro/work-with-audio-units-in-logic-pro-for-mac-lgcp22a0dab0/mac), [Logic Pro controller assignments](https://support.apple.com/guide/logicpro/controller-assignments-overview-ctls71c31487/10.7/mac/11.0) |
| Surround / Spatial Audio / video sync | Surround/object routing、Dolby Atmos authoring/monitoring、映像・timecode と同期する制作機能を持つ | **未実装** — 現在の可聴経路と WAV は stereo 前提。object / bed、ADM、Video Track、タイムコード、外部同期は未実装 | P2 | Phase 11 で映像同期と空間音響を独立したゲートにする | [Cubase Pro Help: Dolby Atmos and video](https://www.steinberg.help/r/cubase-pro/15.0/en), [Logic Pro Dolby Atmos plug-in](https://support.apple.com/en-mide/guide/logicpro/lgcp8e75f0b5/10.7/mac/11.0) |

## 3. 優先度別バックログ

### P0 — 実装済み基盤と検証残差

- Batch 1〜9 でローカル音声処理、Track 管理、Project metadata、Audio Asset / Clip、録音 / Comp、Automation、Tempo / 拍子、初期 Elastic Audio の基盤を整備した。Portable Project Bundle v1 の Web/native 往復も実装済み。各増分の境界は §4 を参照する。
- 単音音声からの Melody MIDI 変換は短い素材の手修正・確定まで対応する。無音・雑音・和音・上限超過時の扱いと実機精度は Batch 2 の検証を継続する。
- Track 管理の件数上限・保存 / 出力整合は Batch 3 の検証を継続する。録音・素材・Bundle の production 接続と実機検証は §5 の横断リリースゲートで扱う。

### P1 — 制作・録音・ミックス

- Phase 6 で書き出し、ミックス、Automation と Track 管理の残差を扱う。
- Phase 7 で MIDI 表現・Comp、コード追従、即興アレンジを扱う。
- Phase 8 でマルチ録音、高度 Elastic Audio、音源・FX を扱う。

### P2 — 独立 R&D・外部交換

- Phase 9 でローカル ML 4 ステム分離、Phase 10 でネイティブ音声エンジンと外部ホストを扱う。
- Phase 11 で譜面編集、AAF / DAW 間 XML、NLE 連携、空間音響を扱う。

## 4. 短期実装バッチと依存関係

Batch 1〜10 の本文は各増分の当時の境界を記録する。現行の判定と残差は §2、後続の完了ゲートは §5 を参照する。

```mermaid
flowchart LR
  B1[1. ボーカルカット完了] --> B2[2. マイク / ファイル入力の<br/>ハミング→メロディ]
  B2 --> B3[3. Track管理 + 音色<br/>部分完了]
  B3 --> B4[4. schema v3 metadata<br/>Track role / Audio Asset / Automation / Tempo Map]
  B4 --> B5[5. Audio Clip<br/>配置 + 再生 + 非破壊編集]
  B5 --> B6A[6a. Audio録音 + monitor<br/>Record Arm + input選択]
  B5 --> B6B[6b. bus / send routing<br/>実装済]
  B6B --> B7[7. volume / pan automation lane<br/>Editor実装済]
  B6A --> B6C[6c. takes / comping]
  B6B --> B6C
  B4 --> B8[8. Tempo / 拍子map Editor<br/>実装済]
  B5 --> B9[9. Elastic Audio初期スライス<br/>部分実装済]
  B8 --> B9
```

### Batch 1: ボーカルカット完了

- 対象: 現在のローカル Mid/Side 軽減方式。
- 完了境界: 対応 container の構造検証、exact 5分と codec padding の扱い、memory preflight、処理中 cancel、dialog 再開、A/B、PCM 16-bit stereo WAV。
- 非対象: vocal/drums/bass/other の ML 分離。

### Batch 2: マイク / ファイル入力のハミング → メロディ

- 単音のハミング・鼻歌・口笛を対象にし、polyphonic material は明示的に非対応とする。
- マイクは権限要求、3秒countdown、最大60秒のraw PCM capture、明示stop / cancel、device failure、file fallbackを持ち、録音を永続化しない。
- file decode → pitch/onset 推定 → confidence による除外 → tempo/grid quantize → preview → NoteEvent 確定を分離する。
- previewは最大512 waveform binと最大3,000 pitch frameに制限し、segmentのpitch / position / boundary、split / merge / removeをProject外のbounded historyで編集する。raw PCMは保持しない。
- 初回は既存 Melody MIDI Clip への挿入で成立させ、Batch 3のinstrument追加導入後は新規instrument TrackのMIDI Clipも選べるようにする。
- 確定までは Project/history/autosave を変更せず、確定を Undo 1回にまとめる。

### Batch 3: Track 管理 + 音色（部分完了、schema v4へ継承済み）

- Batch 3時点のinstrument / drumに加え、AudioはBatch 5、空のstereo BusとroutingはBatch 6bでproduction UIへ接続済みである。Folder / Stackは未提供として区別する。
- non-masterのduplicate / reorder、一般non-masterのdeleteとcanonical synth 4 presetをProject mutationとして検証する。duplicateは全nested IDを新規にしてTrack内aliasをremapし、Masterは全管理操作から保護する。
- renameはlocal draftから1 commitにまとめる。schema v4では学習role Trackも改名できてroleを保持し、削除だけを保護する。一般TrackはChords / Bass / Melodyという名前でも学習roleにならない。
- 128 Track上限とcodec拒否はatomicにし、成功だけをUndo 1回・自動保存1回として採用する。selectionを生存IDへreconcileし、採用されたtopology / preset変更はplayheadを保持して再生を停止する。
- Batch 3由来の残作業はFolder / Stackとrelease gateである。Audio binary / TrackはBatch 5、Bus routingはBatch 6bで接続した。

### Batch 4: schema v3 metadata foundation（実装済み）

- v2→v3 migration を pure/atomic にし、既存曲の音と固定 tempo を変えない。
- Track semantic roleをIDと独立して永続化し、既存の正規化済みChords / Bass / Melodyを決定的に移行する。欠落・重複roleを黙って推測せず、role再作成と一般Track化の規則を明示する。
- `AudioAsset`はready / unresolved metadataとchecksum fieldを持ち、Audio Clipはasset IDとframe単位の非破壊source range / fade / gainを参照する。legacy audio参照はunresolvedとして保持する。
- Automation metadataはtarget、point、interpolationを持ち、最初はvolume/panを対象にする。
- Tempo/Signature Mapはbeat-domainの正本、固定`bpm` / `timeSignature` / `lengthBars`はcompatibility mirrorとし、project-modelの単一変換境界を提供する。
- TypeScript codecとRust native境界はcanonical schema v3 metadataを検証・migration・保存する。

Batch 4ではmetadata/domain foundationに加え、Automationのlive/offline schedulingとtempo / 拍子mapのlive / WAV / MIDI / timeline接続まで実装した。application-owned assets directory、binary recovery / GC、Audio Clip playback / editingはBatch 5、volume / panのproduction lane editor、parameter-lane Read / Bypass、Global / Track Read、Read / Touch / Latch / WriteはBatch 7、tempo / 拍子mapのproduction EditorはBatch 8で接続済みである。Automation mode自体はruntime-onlyで、連続tempo ramp、audio follow、高度automation target / modeは後続へ残る。

### Batch 5: Audio Clip 配置 / 再生 / 非破壊編集（実装済み）

- 入力を48 kHz / 1〜2ch PCM16 WAVへ正規化し、128 MiB以下のSHA-256 objectとしてWeb IndexedDB / native app-owned directoryへ保存する。nativeはstaging recovery、generation-aware GC、erase-allを持つ。
- descriptorなしのsource inspectは`2 × source + decoded cache`を読込前に予約し、source read、decoded / resample Float32、PCM16 WAV、保存copyのphase peakを384 MiB以下に事前制限する。native pickerは最大response envelope + Blobを`openAudio`前から予約する。cancel後も実decode / resample jobのsettlementまでapp-wide import leaseを保持する。
- Batch 4の`AudioAsset` metadataを参照するAudio Track / Clipをproduction UIから追加し、配置、移動、左右trim、gain、fade、loop、split、独立duplicate、deleteを非破壊に保存する。
- live playbackとoffline WAVが同じasset resolver、source range、gain / fade / loop plannerを使い、missing / changed / unavailable / decode / resource-limitを型付きに拒否する。
- liveは実AudioContext rateでraw / hash copy / target decoded / active cacheのphase peakを384 MiB以下に事前制限する。WAVはoffline Float32 outputとPCM16 encoder / Blob / native ArrayBuffer / IPC copiesを含むphase peakを384 MiB以下にし、予約をWeb download handoffまたはnative file gateway settlementまで保持する。未使用decoded LRUはlive preflight前に解放する。
- import / Audio Asset付きlive startup / WAVはprocess-wide 384 MiBの原子的な予約台帳を共有し、同時処理も合算上限内に収める。
- playable Audio Clip regionと1 planning windowは各10,000件、WAVはMIDI / drum / chord eventとの合計10,000 source、offline asset working setは384 MiBを上限とする。region超過はlive graph前、window超過は当該windowを部分scheduleせずsession停止、WAV超過は`OfflineAudioContext`と部分file生成前に拒否する。
- binaryをProject採用前に保存し、Project CAS失敗時はmetadataをcommitしない。nativeは全retained generation / crash draftをrootにしてorphanを回収し、音声bytesを履歴snapshotへ重複コピーしない。
- Project JSON単体はbinaryを同梱しない。別端末へはcanonical Projectと全ready objectを含む`.ctsbundle` v1を使う。Web generation-aware GC、waveform / crossfade、loop中left trim / splitは既知の後続範囲である。

### Batch 6: 録音 / comping / bus-send（6a・6b・6c-1・6c-2・6c-3 bounded実装済み）

- 一つの巨大変更にはせず、`6a 録音とmonitor`、`6b bus/send`、`6c takes/comping` に分ける。
- 6aは最大60秒・単一入力・dry録音・monitor初期OFFに加え、Audio Trackだけの単一Record Armと、システム既定または列挙した入力deviceのexact選択を持つ。待機なしは新規Audio Track、待機中は既存Trackへ新規Clipを追加する。3秒後にapp-wide AudioContextの同じ将来frameへ伴奏とcaptureを同期し、asset-first保存と開始時snapshot / target / clockへのCASをUndo 1回で採用する。arm / device / latency preferenceはruntime-onlyでProjectへ保存しない。
- permission / device loss / clock不連続 / context世代変更 / cancelでは既存Project不変、disk fullはasset store失敗として採用せず、録音・保存中のproject switch / close / Project変更は明示的に拒否する。latencyはhost申告に基づく推定または外部I/Oの物理cable loopback実測を選び、手動offsetを併用できる。実測profileはexact input / Context generation / sample rateに限定したruntime-only値で、Project / history / assetへ保存しない。固定pass loop recordingは6c-2、bounded Auto Punchは6c-3で対応し、入力hot switch、Quick Punch、automatic input monitoring、cycle併用、disk streamingは後続境界として表示を分ける。
- bus/send はschema v4で実装済み。全non-Masterのmain output、sourceごと最大16のpre/post-fader send、全1,024 edge、stable DAG、循環のatomic拒否、live/offline共通graphを持つ。無効・gain 0のsendもcycle検査へ含める。
- MixerはBus追加、output選択、send追加 / 有効 / 送り量 / 前後 / 削除を公開する。gain / enabledは再生中に平滑更新し、topology変更はplayheadを保持して再生を止める。VCA、side-chain、hardware I/O、send automationは後続である。
- 6c-1は同一Audio Track / windowの既存非loop Clipをschema v5のtake folderへまとめ、元takeのasset / source windowを破壊せず、採用rangeだけをgapless compとして保存する。後から一致Clipを追加しても現在compを変えない。
- Editorの6つ目の「テイク編集」tabで仕上がりrow、take lane、range paint、exact range / boundary入力、未使用take削除を扱う。accepted 1 gesture = 1 Undo、active playback停止、保存 / 再読込、live / WAV共通plannerを持つ。
- 6c-2の限定範囲として明示loop-range UI、2〜128 fixed-pass cycle capture、exact Asset分割、自動take folder / first-full comp / atomic 1 Undoを実装済み。
- 6c-3の限定範囲としてcycleとは独立したruntime-only in / out locatorとpre / post-roll、可変tempo / latency込みのpunch-in exact frame、対象Trackだけのhalf-open gate、capture＋natural post-roll proofを実装済み。empty windowへのClip追加、1件のspanning Clipをoutside materialごと保つfolder化、exact folderへのtake追記だけを許し、Asset-firstのpure domain replay、strict CAS、1 Undo、failure atomicityを共有する。Auto Punch自体はProject fieldやschema versionを増やさず、current aggregateを再利用する。
- Quick Punch、automatic input monitoring、Auto Punchとcycleの併用、長時間disk streaming、arbitrary overlaps、input hot switch、multi-input、MIDI comp、named comps / flattenは独立gateに残す。

### Batch 7: Track volume / pan + Master output volume Automation lane Editor / Read / Touch / Latch / Write（実装済み）

- Editorの4つ目のtabとして、選択中のnon-Master Trackではvolume / pan、canonical Track順の先頭effective Masterではoutput volumeだけを扱うproduction laneを提供する。Track未選択、later Master、point 0件を明示し、Master panやlater Masterへ暗黙laneを作らない。
- beat snap、lane位置またはplayheadへのpoint追加、選択pointのbeat / value / outbound `hold | linear`編集、1件削除、lane全消去を提供する。volume / pan laneは独立し、最後のpoint削除または全消去では空laneを除去する。
- immutable domain mutationと開始時ProjectへのCASを通し、採用された1 gestureだけをUndo / save revision 1回にする。no-op、同beat衝突、範囲外、stale / busy / codec拒否はProject / history / playbackを変えない。
- lane変更はplayheadを保持してactive sessionを停止する。次のplay、transport loop、可変tempo、offline WAVはBatch 4の同一resolverを使い、Editor表示は最初のpoint前のTrack scalar、pointから次へのoutbound補間、最終値保持を表す。
- native point button、roving focus、削除後focus回復、inline alert / polite statusを持ち、320pxでは時間軸だけを内部横scrollさせる。
- laneが存在するときだけnativeのRead / Bypass controlを表示する。schema v6の`bypassed`を永続化し、Bypass中もpointを消さず編集可能にする。live / WAV共通plannerはBypass laneのautomation commandを0件にし、Track scalarを可聴値として使う。切替は1 gesture = 1 Undoで、active sessionとnatural drainを停止する。
- schema v7でTrack全体 / global Read、schema v8でeffective Master output volume / Readの保存、strict migration / codec / native境界、immutable action、live / full / selected Track WAV共通resolverを追加し、production controlへ接続した。
- Track別Read / Touch / Latch / Write、pointer / keyboard共通gesture、Touchの100 ms return、Latchのfirst-touch→punch-out、non-Master Writeの非接触volume / pan両targetとeffective Master Writeのvolume target、warning / transaction内Touch fallbackをruntime passとして実装した。pass中はProject不変、停止 / 自然終了 / seek / loop右端 / lifecycle境界で1 commit / Undo / revisionへ確定し、失敗時は部分curveを採用しない。確定不能時は理由と明示的な破棄・停止導線を出してpassを回復できる。
- mode、Armed / Writing、gesture / pass ownershipはProjectへ保存せずactivationでReadへ戻す。Master pan、later Master、insert / send / tempo automation、MIDI CC / LFO、Trim / Relative / Cross-Over / Fill、parameter group Suspend、複数loop passはそれぞれ独立した後続gateとする。

### Batch 8: Tempo / 拍子map Editor（実装済み）

- Editorの5つ目のtabにtempo / 拍子laneを同じmusical timelineで表示し、再生位置への追加、event選択、値 / 位置編集、非anchor削除を提供する。
- beat 0 anchor、BPM 20〜300、拍子1〜32 / 分母2・4・8・16、strict order、同beat、曲末未満、map上限、global ID、拍子segmentとProject終端の小節境界をimmutable domainで検査する。
- 先頭値の`bpm` / `timeSignature`と拍子変更後の`lengthBars` mirrorを同じ候補で更新し、開始時ProjectへのCASを通過した1操作だけをUndo / save revision 1回にする。
- accepted変更はplayheadを保持してactive sessionを停止し、次のlive / WAV / MIDI / metronome / timelineがBatch 4の共通musical-time compilerから再構築される。tempo / 拍子map entityは変えず、current schema v10へ保存する。
- native event control、keyboard操作、削除後focus、inline alert / polite statusを持ち、320pxでは時間軸だけを内部横scrollする。
- 連続tempo ramp、audio follow / Smart Tempo、tempo automationはこのBatchに含めず、独立したP1 gateとする。

### Batch 9: Elastic Audio timing / monophonic pitch（初期スライス実装済み）

- v8→v9はschemaVersionだけを更新し、canonical v9からready・非loop・60秒以内の直接Audio Clipへoptional `audioWarp`を保存する。timing markerは2〜128件、隣接40 ms以上、0.5〜2倍、pitch regionは最大128件、実効±300 centとする。
- Audio Clip Editorの「音声を整える」内に「タイミング」「単音ピッチ」を置く。manual point編集、端末内pitch解析、実waveform / pitch trace、region補正 / split / merge / delete / reset、Undo / Redo、保存 / 再読込をproduction UIへ接続する。
- `wsola-v1/dsp-2` requestはtempo map、source frame、target sample rateを整数frameへcompileし、checksum、編集値、formantModeをcontent-addressed cache keyへ含める。Worker generation / Abortで古い結果を拒否し、派生PCM 128 MiB、共有音声処理384 MiBをallocation前に制限する。
- live、全体WAV、選択Track WAVは同じ派生PCM / Audio Clip plannerを使う。A/Bは選択Clipのpitchだけをlive用snapshotで外し、timing、Project、history、revision、autosave、WAVを変えない。
- 初期スライスの完了はCubase AudioWarp / VariAudioやLogic Flex Time / Pitchとの全面同等を意味しない。formant off / preserveは実装済みだが、manual formant / vibrato、polyphonic pitch、unsupported rate / extreme shift品質、実声のライセンス済みブラインドA/BまたはMUSHRA、take folder / loop-cycle、phase-coherent multitrack、auto quantize / groove、Smart Tempoは独立した残差である。

### Batch 10: wave5/desktop 機能の移植（実装済み・schema v12）

- 別ブランチ wave5/desktop(タグ `wave5-desktop-final`)で作った作曲・学習機能を、v10 モデルの上へ移植完了した（クリップ分割、ノート加工、移調、グルーヴ/スウィング v11、ハイハットチョーク v11、プリセット/マクロ、伴奏/コード検出、PC/Web MIDI演奏・録音、ステップ入力、明るさオートメーション v12、24bit/48kHz/LUFS/範囲/バッチステムZIP書き出し、セクション操作、用語集、DAW操作コース、legacy wave5 検出・変換）。
- 詳細経緯と裁定記録は `docs/14_wave5_port_plan.md` に残す。

### R3-4（schema v16）

MIDI Take Folder、Expression Map、ノート別の表現と奏法参照、Live Loop Grid の保存形式を追加。旧版からの移行、Bundle v1、トラック複製と削除、保存版を含む参照検証、オーディオセルの素材保護を対象とする。詳細は [データモデル](06_data_model.md) を参照。

### R3-3（schema v15）

Track Version、Region Automation、Modulation Routes の保存、旧版移行、参照検証と素材保護に対応。Phase 6H で版の切替時に作業クリップを退避・復元し、リージョンと変調を再生・書き出しに反映する。この段階での保存形式は v15。

### R3-2（schema v14）

TS と Rust は VCA、Sidechain、Freeze の識別情報、instrument の Sampler、Send / Insert / Master Pan / Tempo のレーンを保存・検証する。v13 からは必須の空配列を3つ追加し、旧版 Bundle は v10〜v13 の正規化済み JSONをバイト単位で照合する。詳細は [データモデル](06_data_model.md) を参照。

既存の試奏、サイドチェイン、フリーズのセッション状態は独立している。新項目の編集 UI、DSP、ライブと WAV の一致検証は機能ごとに同時に提供する予定。現段階では新項目を再生・書き出しに反映しない。

### 次期フェーズ（schema v13 ギャップ解消実績と独立 P2 ゲート）

実績にはドメイン操作や処理モジュールの実装も含む。制作画面と保存・Undo・再生・書き出しへの接続状況は §2 を参照する。旧 Phase 5B / 5C の後続計画は §5 の Phase 9 / 10 に引き継ぐ。

- **実装済み（Phase 1〜5A / schema v13）**:
  - **Phase 1**: MIDI CC64 Sustain / CC1 Modulation / CC11 Expression / Pitch Bend（TS/Rust schema v13、ライブ/WAVパリティ、SMF双方向、Piano Roll コントローラーレーン、Web MIDIパーサー）、重複 Audio Clip の等パワー自動クロスフェード、テンポ同期ディレイ（1/16〜1/2・付点・3連）、Tempo Map の連続テンポランプ（`curve: 'step' | 'linear'` 解析積分・逆変換）。
  - **Phase 2**: Automation カーブ形状（`curve: -1..1`）・相対 Trim ミューテーション、決定論的サイドチェインダッキング（循環拒否付き）、7帯域リアルタイムスペクトラム＆短時間LUFS/ピークメーター、Track Folder / Group Stack、コンテンツアドレス型 Track Freeze キャッシュ。
  - **Phase 3**: 既存 `AudioAsset` 基盤上の内蔵 Chromatic Sampler（±2オクターブ音程追従・ADSR・ループ）、Asset Pool Browser の `AssetPoolDialog` と Web IndexedDB 世代対応孤立アセット GC の `pruneOrphanWebAudioAssets` を部品として実装済み。Phase 6A で制作画面から Asset Pool を閲覧できるようになり、R3-1（`5e8317f`）で Web IndexedDB 世代対応孤立アセット GC を排他制御・fail-closed・確認ダイアログ付きで運用接続した。
  - **Phase 4**: Section Chain（非線形セクション反復・1 Undo Flatten）、MIDI Learn レジストリ、最大10分チャンクPCM16録音・Quick Punch・自動入力モニター・Take Folder Flatten、トランジェント検出→Audio Quantize（WSOLAマーカー生成）＆ Smart Tempo Lite（BPM推定）。
  - **Phase 5A**: 閲覧用五線譜ビュー（`ScoreView`）＆ MusicXML 3.1 書き出し、初心者向け用語集拡充。
- **独立 P2 検証ゲート（外部モデル/OSネイティブSDK依存のため明示分離）**:
  - **Phase 5B**: 任意ローカル配置型 ONNX ML 4ステム分離（モデル配布サイズ・ライセンス・端末負荷の独立ゲート）。
  - **Phase 5C**: Rust ネイティブ音声エンジン（`cpal`）＆別プロセス隔離型 CLAP / VST3 / AU プラグインホスト（3OS署名・PDC・クラッシュ復旧の独立R&Dゲート）。

### Stage 1–2: 学習・操作ガイド・書き出し（実装済み）

- Tutorial Phase 1–3 を全コースに展開した。進捗と段階別フィードバック、操作箇所への誘導、つまずき検知と4段階の救済、かんたん表示・理論レベル別の解説・復習に対応する。ドラム教材は試聴でき、必要な長さはプロジェクトの拍子マップに基づいて判定する。
- Active Tool Guide のポップアップで現在のツールと「つぎの一歩」を案内する。操作中の画面・ツールをローカル／クラウドのAIアドバイザーに文脈として渡し、ガイドから質問を引き継げる。コード伴奏に「バラード風の分散和音」と「ポップ風のずらし弾き」を追加した。
- ステムZIPはBusトラックとMasterミックスを個別に追加できる。WAVは「SNS・共有用」「制作・仕上げ用」のプリセットをワンクリックで適用でき、曲の一部だけをループ範囲で書き出す場合はチェックリストで知らせる。

## 5. 長期プロ機能ロードマップ（Phase 6〜11：全残差の段階的実装計画）

Phase 6〜8 は P1 の制作機能を段階的に拡張する。Phase 9〜11 の P2 は機能単位で R&D と採否判定を行い、P1 の完了を一律の前提にしない。図の実線は先に使える必要がある基盤、破線は該当機能を組み合わせてリリースする場合の依存を示す。R2 は互換性を維持できる操作・出力の変更、R3 は永続データ、リアルタイム処理、外部ランタイムまたは交換互換性に及ぶ変更の計画上の等級とする。

```mermaid
flowchart LR
  BASE["schema v13・Phase 1〜5A / Stage 1–2"] --> P6["Phase 6（P1）書き出し・ミックス・Automation"]
  BASE --> P7["Phase 7（P1）MIDI・伴奏・即興"]
  BASE --> P8["Phase 8（P1）録音・Elastic Audio・音源/FX"]
  BASE --> P9["Phase 9（P2 独立）ローカル ML 4 ステム"]
  BASE --> P10["Phase 10（P2 独立）ネイティブ音声・外部ホスト"]
  BASE --> P11["Phase 11（P2 独立）楽譜・交換・NLE・空間音響"]
  P6 -. 拡張ミックスのレンダー .-> P8
  P8 -. 高度な時間・音程追従 .-> P7
  P10 -. 外部同期・マルチチャンネル I/O .-> P11
  BASE --> QA["横断リリースゲート（macOS / Windows / Linux 実機）"]
  P6 -.-> QA
  P7 -.-> QA
  P8 -.-> QA
  P9 -.-> QA
  P10 -.-> QA
  P11 -.-> QA
```

### Phase 6 — 書き出し・ミックス・オートメーション完全化（P1 残差 1）

- **Phase 6A 完了** — ステム ZIP の全曲 / ループ範囲指定、linear テンポランプ編集 UI、Asset Pool の閲覧を追加した。
- **Phase 6B 完了** — Automation のカーブ（`curve: -1..1`）と相対 Trim を画面から編集できる。
- **R3-1 完了（`5e8317f`）** — Web IndexedDB 世代対応孤立アセット GC を素材プール画面へ運用接続した（全保存世代・復旧ジャーナル・Undo/Redo 到達集合、fail-closed、Web Locks 排他・他タブ検出・確認ダイアログ付き、Native 非発火）。
- **R3-2 完了（`9bb4378`）** — 永続フォーマットを schema v14 へアップグレードし、TS / Rust 両境界で `vcaGroups`・`sidechains`・`trackFreezes`・`track.sampler`・Send / Insert / Master Pan / Tempo オートメーションを検証・保存できるようにした。
- **Phase 6C 完了（`bf1659c`）** — v14 の VCA フェーダー、永続サイドチェイン、Track Freeze の保存・書き出し接続を実装した。
- **Phase 6D-1 完了（`c2551e6`）** — v14 の Send / Insert（全パラメータ）/ Master Pan / Tempo オートメーションをライブ・WAV・UI へ接続した。
- **Phase 6D-2 完了（`4ce5abd`）** — Cross-Over / Fill / Parameter Group Suspend / 複数ループパスのオートメーション記録を接続した。
- **Phase 6E 完了（`65f73e1`）** — v14 の `track.sampler`（Chromatic Sampler）を楽器トラックのライブ再生・WAV（全体 / 選択 / Bus）・Track Freeze（ステレオ保持）・リアルタイム試聴・TrackInspector 日本語 UI・1 Undo mutation・SHA-256 素材検証とメモリ予算管理へ接続した。
- **Phase 6F 完了（`05a4ab2`）** — Track Folder の制作導線（Inspector での作成・移動・取り外し、一覧での開閉・解除・キーボード移動、一括 Mute / Solo の 1 Undo・ライブ再生維持・Send 通音分離）を接続した。
- **Phase 6G-1 完了（`e8942c2`）** — ステム加算によるミックス再構成条件の静的判定（Bus 二重加算・サイドチェイン・Bus/Master コンプレッサー・Master リミッター補足）、ステム書き出しのミックス経路整合、UI リアルタイム注意表示、実 WAV 16/24-bit 加算一致 E2E を追加した。
- **Phase 6G-2 完了（`e4b8f84`）** — ブラウザ版に WebCodecs `AudioEncoder` + 純粋 TypeScript ISO BMFF muxer による M4A（AAC-LC）ローカル圧縮書き出しを追加した（外部依存なし、`edts/elst` でエンコーダ遅延・再生長補正、既存の範囲指定・LUFS 正規化・384 MiB 予約共有、非対応環境・デスクトップ版は WAV 案内へフォールバック）。
- **Phase 6H 完了** — トラックバージョンの保存・切替・改名・削除と LFO / MIDI CC の設定をインスペクターに追加した。オートメーション画面で選択クリップの点を編集でき、各確定操作は 1 回の Undo で戻せる。ライブと WAV は基準値、トラック、リージョンの順で値を決め、変調を加算して対象の値域に収める。通常の WAV は外部 CC を含めず、明示したスナップショットのみ固定値で使う。音色のカットオフを CC で操作する場合はフリーズを使用しない。
- **対象機能** — MP3 / M4A 圧縮書き出し、VCA フェーダー、Send / Insert（全パラメータ）/ Master Pan / Tempo オートメーション、MIDI CC / LFO モジュレーション、Cross-Over / Fill / Parameter Group Suspend、複数ループパスのオートメーション記録。追加 Master 対象と region automation、サイドチェイン設定の永続化、Track Folder / Group Stack の制作導線・Track Freeze の保存と書き出しと Track Version も扱う。Web IndexedDB 世代対応孤立アセット GC の運用接続（データ削除を伴うため R3）を追加する。
- **依存関係** — Stage 2 の WAV 範囲指定と全曲ステム ZIP、Phase 1 の Tempo Map、Phase 2 の routing / automation / Track 管理基盤。Tempo Automation は共通の beat ↔ time 変換を使う。
- **技術・スキーマ境界 / リスク等級** — 書き出し UI と範囲指定は R2。ローカルエンコーダの配布・ライセンス、エンコーダ遅延と padding、VCA / sidechain の循環検証、新しい永続 target / Track Version と複数パス記録は R3。Web IndexedDB の孤立アセット GC はデータ削除を伴うため R3。記録パスと一時的な操作状態は runtime に置き、確定した lane のみ保存する。
- **完了ゲート** — 範囲端、Bus / Master 同梱、キャンセルと途中失敗の原子性、対応プレイヤーでの MP3 / M4A 再生、配布許諾を確認する。ステム加算の再構成は成立条件を検証し、非線形処理やサイドチェインを含む場合の出力仕様を明記する。VCA・全対象の編集と読み書き、複数パスの優先順位、Folder / Stack 操作、Freeze / Unfreeze と Track Version の復元、1 Undo、再読込、live / WAV の一致を検証する。

### Phase 7 — MIDI・伴奏・即興アレンジ拡張（P1 残差 2）

- **Phase 7A 完了** — Section Chain 展開 UI と MIDI Learn の CC 割当を追加した。
- **Phase 7B 完了（`267c32f`）** — Section Chain の非線形試聴再生（展開前の順番・繰り返し再生、再生中ステップのリアルタイム強調表示、通常再生/録音/編集/unmount/teardown での安全停止と AudioAsset リース解放、プロジェクト・Undo・保存リビジョン不変）を接続した。
- **Phase 7C 完了（`13825ef`）** — ピアノロールに高度 MIDI 変換 5 種（固定長・倍速/半速・並び反転・高さ反転・和音ストラム、すべて 1 Undo・整数 tick・範囲/重複/ループ周期保護）とマルチパート編集（編集パート直接切替・ゴースト表示トラック絞り込み）を接続した。
- **Phase 7D-1 完了** — 楽器の奏法マップ、選択音の高さ・明るさ・押す強さの一括編集、再生・WAV・Freeze への反映、Web MIDI の単一ゾーン MPE 試奏（±48 半音）。MPE の動きは録音されず、SMF には奏法とノート表現を保存しない。
- **Phase 7D-2 完了** — 楽器・ドラムの通常クリップをテイクにまとめ、全体または拍範囲で採用する。境界調整、追加・複製・未使用分の削除、通常クリップへの変換、フォルダ削除、Undo/Redo と保存・再読込に対応。再生・WAV・Freeze は仕上がりを使い、SMF に含めるには先に通常クリップに戻す。
- **Phase 7D-3 ループ演奏**　楽器・ドラム・音声のセルをシーンで同期起動し、実際の起動区間を通常クリップとして曲に配置する。記録はセッション限定。配置は 1 Undo。モデルの境界・衝突、スタジオの時計・履歴・ドラフト、再生と全体・選択 WAV の比較を検証した。Chromium（1024×640）では 64 シーンのキーボード移動、拍子・テンポ変更、上限・競合からの復帰、保存・再読込前後の WAV PCM 一致を確認した。
- **Phase 7D の残作業** — 録音からの自動テイク作成、テイク内の音符編集、複数の仕上がりの保存、MPE 録音・出力、コード追従オーディオ。
- **対象機能** — MPE / Note Expression / Articulation（Expression Map）、MIDI Take Folder による MIDI テイクコンピング、高度 transform・複数 part 編集、コード追従オーディオ、Live Loops 相当の非線形セル / シーン即興グリッドと Arrangement へのパフォーマンス記録。Section Chain の非線形再生を扱う。
- **依存関係** — Phase 1 のコントローラーレーン / SMF、Chord Track、Phase 4 の Section Chain、MIDI Learn、トランジェント / warp 解析。コード追従の高度な時間・音程処理には Phase 8 の品質ゲートを適用する。
- **技術・スキーマ境界 / リスク等級** — マッピングと編集 UI は R2。ノート単位の永続データ、MIDI Take Folder、セル / シーン参照、演奏の確定と時間変換は R3。演奏中の起動キューは runtime に置き、Project は Arrangement 確定時に更新する。SMF で保持できる情報と変換時の損失を明記する。
- **完了ゲート** — 同時発音の表現分離、Expression Map 切替、Comp 境界と元テイクの保持、コード変更後の追従、テンポ・拍子変更下での同期起動と記録を確認する。Flatten / 演奏確定を 1 Undo で戻せ、保存・再読込後も Arrangement の live / WAV が一致することを検証する。

### Phase 8 — マルチ録音・高度 Elastic Audio・音源/FX 拡張（P1 残差 3）

- **Phase 8A 完了** — Tempo-Sync Delay、Audio Quantize、Smart Tempo Lite の操作 UI を追加した。
- **Phase 8B 完了** — 外部歌声合成ソフトとの連携にはオープン標準を使う。選択した楽器トラック（対象外なら最初の楽器）の MIDI クリップを全曲分書き出す。両版が SMF Format 1（指揮トラック＋演奏 1 トラック、UTF-8 Lyric `FF 05`）に対応し、ブラウザ版では MusicXML 3.1（`<lyric>`）も選べる。デスクトップ版の MusicXML 保存は Phase 11 で対応する。歌詞は任意で、同時に鳴り始める和音には 1 音節を割り当てる。歌詞はプロジェクトには保存しない。外部で合成したボーカル WAV はオーディオトラックに取り込める。音声素材の同梱、外部送信、非公開形式の解析は行わない。
- **Phase 8C 完了** — Mixer に Sidechain Ducking と Track Freeze の操作を追加した。ダッキングは入力元の循環を拒否し、再生と WAV に反映する。楽器・ドラムのフリーズは再生時にドライ音声を使い、手動解除と編集による自動解除に対応する。いずれもセッション内の設定で、プロジェクト切替時に解除する。WAV ではフリーズ音声を使わず元のトラックをレンダーする。
- **Phase 8D 完了** — AudioClipEditor の「クロマチックサンプラーで試奏」で、選択した ready 素材のトリム範囲を C4〜C5 の 13 鍵で鳴らせる。基準音、ループ、アタック、リリースを調整できる。素材に問題がある場合、録音中、プロジェクト処理中は試奏を無効にする。試奏設定は保存せず、曲の再生や書き出しには反映しない。Phase 8C〜8D は schema v13 を維持する。
- **Phase 8E 完了（`dce5d1b`）** — Take Folder Flatten（全区間・1 frame 許容検証、1 Undo、フォーカス復帰）、自動入力モニター（オフ／自動／常に聴く、ドライ録音維持）、Quick Punch（再生維持のまま録音、停止/終了時に 1 Undo 採用）、最大10分モノラルチャンク録音（60秒単位の分割保存、最大窓数 preflight、384 MiB 共有予約、1 Undo 一括採用）を制作画面へ接続した。
- **Phase 8F 完了（`249ca13`）** — ミキサーの遅延読み込みメーターへ専用マスタリングメーター（Short-term / Integrated LUFS、Peak Hold、クレストファクター、配信/クラブ/放送ターゲット比較、計測リセット）を追加し、TrackInspector に検索・カテゴリ絞り込み・C4 試聴・1 Undo 適用対応の音源/FX プリセットブラウザ（14 シンセ＋7 音づくり FX）を接続した（schema v14 不変）。
- **対象機能** — Multi-Input、Auto Punch と Cycle の併用、任意オーバーラップ配置、入力デバイスホットスイッチ、Named Comps、長時間ディスクストリーミング。最大10分チャンク録音、Quick Punch、自動入力モニター、Take Folder Flatten の制作導線を完成させる。Elastic Audio の手動フォルマント / ビブラート編集、和音 Polyphonic ピッチ補正、マルチトラック位相整合、Take Folder / Loop への適用、loop 内の左 trim / split、groove 抽出・Smart Tempo Lite からの継続的なテンポ追従を扱う。Chromatic Sampler の音源割当と設定保存、マルチサンプル・ベロシティレイヤー、音源 / preset browser、multi-output、コンボリューションリバーブ、専用マスタリングメーターを追加する。
- **依存関係** — Batch 5 / 6 / 9 の Audio Asset、shared-clock 音声捕捉、Comp planner、非破壊 Elastic Audio、Phase 3 の Sampler、Phase 4 の録音・解析モジュール。拡張ミックスを使う書き出しは Phase 6 のレンダーと統合する。Web Audio で成立する範囲から検証し、ネイティブ固有 I/O は Phase 10 のゲートを通す。
- **技術・スキーマ境界 / リスク等級** — 対応範囲の表示、メーター UI は R2。入力単位の同期・デバイス切替、asset-first 採用、Comp / Warp / Sampler 参照の永続化、DSP の実時間負荷は R3。音源とインパルス応答の利用許諾、cache / memory / disk の上限と異常終了時の回収を検証する。
- **完了ゲート** — 複数入力のサンプル整列、Punch / Cycle 境界、デバイス喪失・切替・disk full 時の保持と復旧、1 Undo、Named Comps と元テイクの再読込を検証する。利用許諾済み実声でブラインド A/B または MUSHRA を行い、対応レート、極端なシフト、和音、マルチトラックの位相と Take / Loop 境界の品質・許容範囲を記録する。Sampler レイヤー切替、IR の往復、メーターの参照信号との一致、live / WAV の整合を確認する。

### Phase 9 — ローカル ML 4 ステム分離・音声解析研究（旧 Phase 5B / P2 独立ゲート）

- **対象機能** — ユーザーがローカルに配置した対応 ONNX モデルを選び、Vocal / Drums / Bass / Other の4ステムを分離する。進捗表示、キャンセル、個別試聴と出力を扱う。和音採譜（polyphonic transcription）・歌詞認識・原音修復は、それぞれ 4 ステム分離から独立した研究ゲートに割り当て、機能ごとに品質と採否を判断する。
- **依存関係** — 既存のローカル音声入力、Audio Asset と PCM 書き出し、共有リソース予約。現行の Mid/Side ボーカルカットの回帰も維持する。
- **技術・スキーマ境界 / リスク等級** — R3。モデルを任意のローカル配置とし、自動取得や無許諾モデルの同梱を行わない。モデル配布サイズ、対応演算子・形式、端末負荷、384 MiB メモリ予約ゲートを検証する。モデル本体と推論途中のデータは Project 外に置き、採用した出力のみ既存の素材経路に渡す。
- **完了ゲート** — 使用許諾済み素材で4ステムの分離品質、端末別の処理時間・ピークメモリ、進捗とキャンセル応答を実測する。メモリ不足・非対応モデル・途中失敗から復帰でき、未確定の素材を Project に採用しないことを確認してから提供可否を判断する。

### Phase 10 — ネイティブ音声エンジン & 外部プラグインホスト（旧 Phase 5C / P2 独立ゲート）

- **規約準拠方針** — ユーザーが正規購入した外部プラグイン（VST3/AU）を利用規約に従ってローカルホストする。本体・音声・商標の同梱は禁止する。
- **対象機能** — Rust `cpal` の低遅延ネイティブ音声エンジン、外部ハードウェア I/O ルーティング、別プロセス隔離型 CLAP / VST3 / AU ホスト、専用 control surface / remote mapping。
- **依存関係** — 現行 shared-clock、Tempo / Automation / routing resolver、音声デバイス選択・物理ループバックの基盤。ホストの統合は対象 OS でのネイティブエンジンの安定性を先に確認する。
- **技術・スキーマ境界 / リスク等級** — R3。スキャンと実行をアプリ本体から隔離し、PDC 遅延補正、状態永続化、クラッシュ復旧を設計する。保存するプラグイン識別子・状態と端末固有 I/O 設定の境界、各形式の対象 OS、3OS の署名と SDK ライセンスを個別に検証する。AU は macOS を対象とする。
- **完了ゲート** — 3OS の対応形式ごとに低遅延、xrun、実測遅延と PDC、live / offline 経路、状態の再読込を検証する。スキャン・処理中のハングやクラッシュから Project を保ったまま復旧でき、対応外・欠落プラグインを明示できることを実機で確認する。

### Phase 11 — 楽譜編集・業務交換・映像同期（NLE 連携）・空間音響（P2 独立ゲート）

- **対象機能** — Score Editor の直接入力と印刷レイアウト、MusicXML 相互運用、デスクトップ版の MusicXML 保存コマンド接続、AAF / DAW 間プロジェクト XML 交換、Video Track の映像同期再生、タイムコード / 外部同期、Surround / Dolby Atmos / ADM のオーサリング・モニタリング。
- **依存関係** — Phase 5A の ScoreView / MusicXML 3.1、NoteEvent、Tempo / 拍子 Map、Audio Asset と既存の交換・書き出し基盤。外部クロックとマルチチャンネルの実機モニタリングは Phase 10 の対象 I/O を使う。楽譜・交換・映像・空間音響はそれぞれ採否を判断する。
- **技術・スキーマ境界 / リスク等級** — 印刷 UI は R2。譜面と NoteEvent の双方向更新、交換形式のマッピング、映像と音声の時刻基準、channel / bed / object の永続化は R3。外部形式ごとに保持できるデータと変換損失を定義し、映像 codec、SDK、Dolby Atmos の利用・配布条件を確認する。
- **完了ゲート** — 直接入力の Undo / 再読込、印刷結果と MusicXML の他アプリ往復、AAF / XML の代表プロジェクトの交換と変換損失の表示を検証する。映像の seek・ループ・長時間再生時の同期誤差、タイムコードと外部同期のロック喪失・再同期、参照環境での Surround / Atmos モニタリングと ADM の検証を、機能ごとに記録する。

### 横断リリースゲート（3OS 実機検証）

- **対象機能** — macOS / Windows / Linux の署名済み候補で、外部オーディオ I/O、物理ループバック校正、大容量 `.ctsbundle`、長時間録音 / 再生、休止復帰を実機検証する。素材管理では Asset Pool の操作と Web IndexedDB の世代対応 GC の運用接続も確認する。
- **依存関係** — 現行の録音・音声素材・Portable Project Bundle の production 導線と対象 OS の機器。Phase 6〜11 では候補に含める機能の完了ゲートと対応する実機項目を通す。
- **技術・スキーマ境界 / リスク等級** — R3。既存 Project の読み込みと Bundle v1 のサイズ上限を回帰固定する。校正 profile は入力・AudioContext generation・sample rate に紐づける。エンジン再初期化、デバイス変化、保存途上での中断を含め、元データと復旧可能性を検証する。
- **完了ゲート** — 3OS ごとに機器・OS・ビルド、許容値と実測値を記録する。既定 / 明示デバイス、取り外し、低出力校正のフレーム誤差と失敗時の既存 profile 保持に加え、128 MiB 大容量境界、別 profile への Bundle 往復、atomic overwrite、disk full、open/save cancel、孤立素材回収を確認する。長時間録音 / 再生と休止復帰後に同期・素材整合・保存復旧・WAV 出力を確認し、結果をリリース判定に使う。

## 6. 実装判断の原則

- Cubase/Logic の UI や用語をそのまま複製せず、「何ができるか」を初心者向けの操作へ翻訳する。
- 外部ネットワーク送信は追加しない。音声解析は原則ローカルで行い、外部サービスを導入する場合は別の明示的な製品判断にする。
- Audio/MIDI の transient 処理結果と、Project に永続する正本を区別する。
- live playback と offline export は同じ tempo、automation、routing resolver を使う。
- 高度な項目の型だけを先に追加して、利用可能であるように見せない。
- VST/AU、ML Stem Separation、Dolby Atmos、AAF は、最低限版と呼んで一括実装せず、それぞれ独立した品質・安全性・互換性 gate を持つ。

## 7. 完了条件チェックリスト

### 短期バッチ

以下は各 Batch の当時の受け入れ条件と判定の記録。後続フェーズで実装された項目と現行の残差は §2・§4 末尾・§5 を参照する。

- [x] Batch 1: 対応する通常音源、exact 5分、上限超過、cancel/reopen を含む unit/E2E/実ブラウザ検証が通る。
- [x] Batch 2: 単音 fixture で pitch/onset/休符/quantize が許容誤差内となり、preview から MIDI 確定を Undo 1回で戻せる。
- [x] Batch 2: 無音、雑音、和音、多すぎるノート、上限超過を日本語の案内付きで拒否し、Project と Undo / Redo 履歴を保持することを `batch2HummingRejectionGate.test.ts` で検証する（C4+G4+C5 のように各音の周波数が欠落した基音の整数倍に重なるパワーコードは、単音判定での和音検出の対象外）。
- [x] Batch 3 production導線（部分実装）: instrument / drum / Audio / Bus追加、non-master duplicate/reorder、一般Track delete/rename、schema v4の学習role Track改名・削除保護、canonical synth selectorを提供した。Folder / Stackは未提供として区別する。
- [x] Batch 3 検証ゲート: `batch3VerificationGate.test.ts` で追加・複製の 127→128 許可と 129 拒否、無効なイベント・文字列候補の拒否、再生中の 6 操作の停止差、4 音色の live / WAV スケジュール・Undo・`.ctsproj.json` 往復を検証する。ブラウザー E2E で各音色の非無音・WAV バイト一致とドラム操作・出力を、ネイティブ E2E で SQLite 保存・再起動後の音色復元を検証する。
- [ ] Track CRUD後続境界: Folder / Stackが完了するまで全Track CRUDと表現しない。
- [x] Batch 4 metadata foundation: v2→v3 migration、Track role、AudioAsset / Automation metadata、Tempo/Signature Mapのexact roundtrip、壊れた入力拒否、native metadata境界を実装する。
- [x] Batch 4 consumer integration: variable tempo / 拍子でもlive / WAV / MIDI / timeline / metronome /主要editorが共通mapを使う。
- [x] Batch 5 implementation: 実binaryのchecksum付きcontent-addressed保存、native staging recovery / generation-aware orphan GC / erase-all、Web IndexedDBを実装する。
- [x] Batch 5 implementation: Audio Clipの配置・trim・gain・fade・loop・split・duplicate・deleteを非破壊にし、live/WAV/Undo/Redo/再読込で同じshared planを使う。
- [ ] Batch 5 release gate: 3OS candidateでnative import / restart / tamper / erase、browser keyboard E2E、live/WAV聴感を完了する。
- [x] Batch 6a初回実装: 最大60秒の既定単一入力録音をcanonical Assetへ保存し、新規Audio Track / ClipをUndo 1回で配置する。permission / device loss / cancel / resource競合 / project switch / close拒否で既存Projectを壊さない。
- [x] Batch 6a Record Arm / input選択: Audio Trackの単一runtime arm、system default / device列挙 / exact選択 / `devicechange`、既存Trackへのasset-first Clip追記をUndo 1回で実装する。Project切替 / target消失 / stale CASでは採用しない。
- [x] Batch 6a shared-clock / latency increment: app-wide AudioContext generation、future-frame arm ACK、absolute capture frame / sequence、exact-request stop、可変tempo配置、自動推定 / 手動offset、beat 0 source trimを実装する。
- [x] Batch 6a physical loopback implementation: 通常録音と分離した外部I/O校正wizard、Master経由の低level固定PRBS複数burst、同一future-frame capture、500 ms内のsample単位正規化相関、silence / clip / ambiguous / low-confidence / context-changeのfail closed、exact input / Context generation / sample rateだけに有効なruntime profile、実測値によるhost推定全体の置換を実装する。
- [ ] Batch 6a release gate: 3OS実deviceでpermission、system default / 明示device、device loss、Record Arm先への追記、disk full、monitor、close、再起動再生、shared-clock同期 / 推定latencyを確認する。物理loopback校正は各OSのinterface cableでframe誤差、安全な低出力、再校正案内、失敗時の旧profile保持を実機確認する。長時間streamingは別incrementである。
- [x] Batch 6b implementation: bus/send/既存volume-pan automationを含む live と offline WAV のtopologyとparameter planを共有し、cycle拒否、Undo/Redo、schema v4 / Rust境界を検証する。
- [x] Batch 6c-1 implementation: 既存Audio Clipのtake folder化、range comp、境界移動、未使用take削除、1 gesture = 1 Undo、schema v5 / Rust保存、live / WAV共通planner、MIDI境界validationを実装する。
- [x] Batch 7 implementation: selected non-Masterのvolume / panとeffective Masterのoutput volume lane editor、snap、point add / edit / delete / clear、outbound hold / linear、parameter-lane Read / Bypass、1 gesture = 1 Undo、schema v6で導入した`bypassed`のcurrent v10保存、session replacement、loop / tempo / live / full / selected Track WAV parityを実装する。
- [x] Batch 8 implementation: tempo / 拍子map editor、beat 0保護、event add / edit / move / delete、mirror同期、1操作 = 1 Undo、保存、session停止、320px内部scrollを実装する。
- [x] Batch 9 initial Elastic Audio: schema v10、manual timing point、単音pitch region / 解析表示、formant off / preserve、`wsola-v1/dsp-2` Worker / WSOLA / cache / resource gate、A/B、Undo / 保存、live / full / selected Track WAV共通派生PCMを実装する。
- [ ] Batch 9 residual: manual formant editing、vibrato editing、polyphonic pitch、unsupported rate / extreme shift品質、ライセンス済み実声のblind A/BまたはMUSHRA、take folder / loop-cycle、phase-coherent multitrack、audio quantize / groove extraction、audio follow / Smart Tempoを独立gateで設計・検証する。
- [x] Portable Project Bundle increment: `.ctsproj.json`と分離した`.ctsbundle` v1、canonical ordering、128 MiB total / 512 KiB manifest / 16 MiB Project / 384 MiB reservation、Web/native roundtrip、full validation-before-store、all-receipts-before-fresh-ID adoption、exact cancelを実装する。
- [ ] Portable Project Bundle release gate: 3OS signed candidateで大容量境界、既存file atomic overwrite、disk full、open/save cancel、別profile roundtripを検証する。Web generation-aware orphan GCは独立hardeningとして残す。
- [x] Batch 7後続: parameter-lane Read / Bypassを実装し、Bypass中のpoint保持、Track scalar使用、live / WAV parity、Undo / 再読込を検証する。
- [x] Batch 7後続基盤: schema v7のTrack全体 / global Read保存、action、live / WAV共通判定を実装する。
- [x] Batch 7後続production導線: Track全体 / global Read controlとRead / Touch / Latch / Write、shared gesture、atomic pass確定、Write警告 / Touch fallbackを実装する。
- [x] Batch 7 Master output increment: schema v8で最初のeffective Masterのvolume lane / Read / Touch / Latch / Write、両Master fader表示、live / full / selected Track WAV、保存 / 再読込を接続する。
- [ ] Batch 7高度Automation残差: Master pan / later Master、insert / send / tempo automation、MIDI CC / LFO、Trim / Relative / Cross-Over / Fill、parameter group Suspend、複数loop passをtarget / modeごとの独立gateで設計・検証する。
- [x] Batch 6c-2 bounded increment: 明示loop-range UI、2〜128 fixed-pass cycle、正latency tail込み0.5〜60秒、各周exact Asset、自動take folder / first-full comp、manual / cancel / unmount / failure全破棄、1 Undoを実装する。
- [x] Batch 6c-3 bounded Auto Punch: runtime-only independent locator / pre / post-roll、exact frame＋latency、target-only gate、capture＋natural post-roll proof、empty / spanning / exact-folder非破壊adoption、asset-first domain replay、strict CAS、1 Undo、failure atomicityを実装する。
- [ ] Batch 6c residual / release gate: bounded cycle / Auto PunchをmacOS / Windows / Linuxの実入力で検証し、Quick Punch、automatic input monitoring、cycle併用、長時間disk streaming、arbitrary overlaps、input hot switch、multi-input、MIDI comp、named comps / flattenをそれぞれ独立gateで設計・検証する。
- [x] Selected Track WAV bounded increment: instrument / drum / Audioの単一選択を、downstream Bus・send・effects・automation込みでsolo bounceする。persisted mute/soloはbounce viewだけで無視し、full-mix PCM、Project、history、revisionを変更しない。
- [x] Stage 2 export: 一括ステムZIP、Bus/Masterの任意同梱、WAVプリセット、部分ループのチェックリスト警告を実装した。
- [x] Phase 6A でステム ZIP の範囲指定を追加した。
- [ ] Stem residual: MP3/M4A、個別stem加算によるmix再構成保証は未実装。

### リリース判定

- [ ] 各機能に「実装済/部分/未実装」の表示と実際の導線の不一致がない。
- [ ] Combined仕様書とPortable Bundle docs contract、TypeScript strict、unit、component、Playwright、Rust、release preflight、desktop build がすべて成功する。
- [ ] 対応OSの実機で入力device、長時間再生/録音、休止復帰、保存復旧、WAV書き出しを確認する。
- [ ] 著作権のある sample asset や無許諾 ML model を同梱しない。
- [ ] P2 の VST/AU、Atmos、AAF、Score を、未検証のまま「プロ対応済」と表示しない。未実装・未検証の P2 は、機能ごとの完了ゲートを通過するまで同じ判定を適用する。
