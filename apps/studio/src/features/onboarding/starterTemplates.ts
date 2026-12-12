// スタート画面の「テンプレートから作る」用の定義と、純粋な Project 生成関数。
//
// コード名は度数から展開せず明示する。theory-engine の realizeDegrees はマイナー
// キーでもメジャーの音程で度数を解くため、VI / III / VII が半音ずれる。

import {
  createEmptyProject,
  type MusicalKey,
  type Project,
  type ScaleName,
} from '@cts/project-model';
import { generateBassLine } from '@cts/theory-engine';
import {
  buildChordEvent,
  chordTrackInputs,
  generatedToNoteEvents,
} from '../../state/editorActions';

export type StarterTemplateId =
  | 'bgm-8bar'
  | 'lofi-loop'
  | 'game-jingle'
  | 'rock-sketch'
  | 'blank';

export type StarterTemplateSpec = Readonly<{
  id: StarterTemplateId;
  title: string;
  subtitle: string;
  key: MusicalKey;
  scale: ScaleName;
  bpm: number;
  lengthBars: number;
  /** 画面表示用の度数。白紙は空。 */
  degrees: readonly string[];
  /** degrees に対応するコード名。1小節に1つ、曲の長さまで繰り返す。 */
  symbols: readonly string[];
}>;

export const STARTER_TEMPLATES: readonly StarterTemplateSpec[] = [
  {
    id: 'bgm-8bar',
    title: '8小節BGM',
    subtitle: '明るい王道の進行',
    key: 'C',
    scale: 'major',
    bpm: 108,
    lengthBars: 8,
    degrees: ['I', 'V', 'vi', 'IV'],
    symbols: ['C', 'G', 'Am', 'F'],
  },
  {
    id: 'lofi-loop',
    title: 'Lo-fi Loop',
    subtitle: '落ち着いた4小節ループ',
    key: 'A',
    scale: 'naturalMinor',
    bpm: 82,
    lengthBars: 4,
    degrees: ['i7', 'iv7', 'VII7', 'IIImaj7'],
    symbols: ['Am7', 'Dm7', 'G7', 'Cmaj7'],
  },
  {
    id: 'game-jingle',
    title: 'Game Jingle',
    subtitle: 'すっきり終わる短いジングル',
    key: 'G',
    scale: 'major',
    bpm: 132,
    lengthBars: 4,
    degrees: ['I', 'IV', 'V', 'I'],
    symbols: ['G', 'C', 'D', 'G'],
  },
  {
    id: 'rock-sketch',
    title: 'Rock Sketch',
    subtitle: '疾走感のある短調の進行',
    key: 'E',
    scale: 'naturalMinor',
    bpm: 124,
    lengthBars: 8,
    degrees: ['i', 'VI', 'III', 'VII'],
    symbols: ['Em', 'C', 'G', 'D'],
  },
  {
    id: 'blank',
    title: '白紙から作る',
    subtitle: 'コードもノートも空の状態',
    key: 'C',
    scale: 'major',
    bpm: 120,
    lengthBars: 8,
    degrees: [],
    symbols: [],
  },
];

export function getStarterTemplate(id: StarterTemplateId): StarterTemplateSpec {
  const spec = STARTER_TEMPLATES.find((template) => template.id === id);
  if (!spec) throw new Error(`不明なテンプレートです: ${id}`);
  return spec;
}

/** テンプレートから、すぐ再生できる新しい Project を作る。保存や切替はしない。 */
export function buildStarterProject(spec: StarterTemplateSpec): Project {
  const project = createEmptyProject({
    title: spec.id === 'blank' ? '新しい曲' : spec.title,
    bpm: spec.bpm,
    key: spec.key,
    scale: spec.scale,
    lengthBars: spec.lengthBars,
  });
  const beatsPerBar = project.timeSignature[0];
  project.chordTrack = Array.from({ length: spec.symbols.length > 0 ? spec.lengthBars : 0 }, (_, bar) =>
    buildChordEvent(
      project,
      spec.symbols[bar % spec.symbols.length]!,
      bar * beatsPerBar,
      beatsPerBar,
    ),
  );

  const bassClip = project.tracks.find((track) => track.role === 'learning.bass')?.clips[0];
  if (bassClip && project.chordTrack.length > 0) {
    bassClip.notes = generatedToNoteEvents(
      generateBassLine(chordTrackInputs(project), {
        mode: 'rootOnly',
        key: project.key,
        scale: project.scale,
        beatsPerBar,
      }),
    );
  }
  return project;
}
