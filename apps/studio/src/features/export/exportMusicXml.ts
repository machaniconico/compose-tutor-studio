import {
  buildClipIndex,
  compileMusicalTime,
  MAX_PROJECT_TOTAL_ITEMS,
  resolveClipContent,
  resolveGrooveNoteSpan,
  visitMidiClipNoteOccurrences,
  type Project,
} from '@cts/project-model';

// 16 分音符解像度。拍子の分母は 2/4/8/16 に限られるので、どの小節長も整数になる。
const DIVISIONS_PER_QUARTER = 4;

const PITCH_SPELLING: readonly Readonly<{ step: string; alter: number }>[] = [
  { step: 'C', alter: 0 },
  { step: 'C', alter: 1 },
  { step: 'D', alter: 0 },
  { step: 'D', alter: 1 },
  { step: 'E', alter: 0 },
  { step: 'F', alter: 0 },
  { step: 'F', alter: 1 },
  { step: 'G', alter: 0 },
  { step: 'G', alter: 1 },
  { step: 'A', alter: 0 },
  { step: 'A', alter: 1 },
  { step: 'B', alter: 0 },
];

const KEY_FIFTHS: Readonly<Record<string, number>> = {
  C: 0, G: 1, D: 2, A: 3, E: 4, B: 5, 'F#': 6, Gb: -6,
  Db: -5, 'C#': 7, Ab: -4, Eb: -3, Bb: -2, F: -1,
};

// XML 1.0 で使えない文字: TAB/LF/CR 以外の C0 制御文字、U+FFFE/U+FFFF、孤立サロゲート。
// u フラグを付けずコード単位で照合し、正しいサロゲートペア(絵文字など)は残す。
// Safari 15.5 は否定後読みを解釈できないため、先に正しいペアをキャプチャで消費して保持し、
// 残った孤立サロゲートと禁止文字だけを除去する。
const XML_FORBIDDEN_OR_PAIR =
  /([\uD800-\uDBFF][\uDC00-\uDFFF])|[\u0000-\u0008\u000B\u000C\u000E-\u001F\uD800-\uDFFF\uFFFE\uFFFF]/g;

/** XML に埋め込むユーザー文字列から禁止文字を除き、特殊文字をエスケープする。 */
export function escapeXml(text: string): string {
  return text
    .replace(XML_FORBIDDEN_OR_PAIR, (_match: string, pair?: string) => pair ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export type NoteValuePiece = Readonly<{ durDiv: number; type: string; dots: 0 | 1 }>;

// 標準音価(付点 1 個まで)を divisions 単位で長い順に並べた表。
// DIVISIONS_PER_QUARTER=4 では 24,16,12,8,6,4,3,2,1 となり、1(16 分音符)があるので必ず割り切れる。
const NOTE_VALUES: readonly NoteValuePiece[] = (
  [['whole', 4], ['half', 2], ['quarter', 1], ['eighth', 0.5], ['16th', 0.25]] as const
)
  .flatMap(([type, quarters]): NoteValuePiece[] => {
    const base = quarters * DIVISIONS_PER_QUARTER;
    const dotted = base * 1.5;
    return [
      { durDiv: base, type, dots: 0 as const },
      ...(Number.isInteger(dotted) ? [{ durDiv: dotted, type, dots: 1 as const }] : []),
    ];
  })
  .filter((value) => Number.isInteger(value.durDiv) && value.durDiv >= 1)
  .sort((a, b) => b.durDiv - a.durDiv);

/**
 * 長さ(divisions 単位の正の整数)を標準音価の列へ貪欲に分割する。
 * 各片の durDiv は type と dots から計算した長さと必ず一致し、合計は元の長さになる。
 */
export function splitDurationIntoNoteValues(durDiv: number): NoteValuePiece[] {
  if (!Number.isInteger(durDiv) || durDiv <= 0) {
    throw new RangeError(`durDiv must be a positive integer (got ${durDiv})`);
  }
  const pieces: NoteValuePiece[] = [];
  let remaining = durDiv;
  while (remaining > 0) {
    const value = NOTE_VALUES.find((candidate) => candidate.durDiv <= remaining)!;
    pieces.push(value);
    remaining -= value.durDiv;
  }
  return pieces;
}

export type MeasureLayout = Readonly<{
  startDiv: number;
  lengthDiv: number;
  numerator: number;
  denominator: number;
}>;

/**
 * 拍子マップに従って小節の配列を作る。拍は常に四分音符基準(project-model の beatsPerBar と同じ)。
 * 曲末が小節の途中で終わる場合も最終小節は拍子どおりの長さにし、余りは休符で埋める。
 * 小節の途中に置かれた拍子変更(不正なプロジェクト)は次の小節線から適用する。
 */
export function buildMeasureLayout(
  project: Pick<Project, 'lengthBeats' | 'tempoMap' | 'timeSignatureMap'>,
): MeasureLayout[] {
  const segments = compileMusicalTime(project).timeSignatureSegments;
  const endDiv = Math.max(0, Math.round(project.lengthBeats * DIVISIONS_PER_QUARTER));
  const measures: MeasureLayout[] = [];
  let cursorDiv = 0;
  do {
    const cursorBeat = cursorDiv / DIVISIONS_PER_QUARTER;
    let segment = segments[0]!;
    for (const candidate of segments) {
      if (candidate.startBeat <= cursorBeat + 1e-9) segment = candidate;
    }
    const lengthDiv = Math.max(1, Math.round(segment.beatsPerBar * DIVISIONS_PER_QUARTER));
    measures.push({
      startDiv: cursorDiv,
      lengthDiv,
      numerator: segment.numerator,
      denominator: segment.denominator,
    });
    cursorDiv += lengthDiv;
  } while (cursorDiv < endDiv);
  return measures;
}

export function midiPitchToMusicXml(pitch: number): Readonly<{
  step: string;
  alter: number;
  octave: number;
}> {
  const clamped = Math.max(0, Math.min(127, Math.round(pitch)));
  const pc = clamped % 12;
  const octave = Math.floor(clamped / 12) - 1;
  const spelling = PITCH_SPELLING[pc]!;
  return { step: spelling.step, alter: spelling.alter, octave };
}

type Segment = Readonly<{
  note: number;
  pitch: number;
  startDiv: number;
  durDiv: number;
  tieStop: boolean;
  tieStart: boolean;
}>;

/**
 * Group the segments of one measure into voices of non-overlapping chords.
 * A tied continuation stays in the voice it started in when that voice is free.
 */
function assignVoices(segments: Segment[], voiceOfNote: Map<number, number>): Segment[][][] {
  const voices: Segment[][][] = [];
  const sorted = [...segments].sort(
    (a, b) => a.startDiv - b.startDiv
      || Number(b.tieStop) - Number(a.tieStop)
      || b.durDiv - a.durDiv
      || a.pitch - b.pitch,
  );
  for (const segment of sorted) {
    const joins = (chords: Segment[][]): boolean => {
      const last = chords.at(-1)?.[0];
      return last?.startDiv === segment.startDiv && last.durDiv === segment.durDiv;
    };
    const isFree = (chords: Segment[][]): boolean => {
      const last = chords.at(-1)?.[0];
      return !last || last.startDiv + last.durDiv <= segment.startDiv;
    };
    const preferred = segment.tieStop ? voiceOfNote.get(segment.note) : undefined;
    while (preferred !== undefined && voices.length <= preferred) voices.push([]);
    let index = preferred !== undefined && (joins(voices[preferred]!) || isFree(voices[preferred]!))
      ? preferred
      : voices.findIndex(joins);
    if (index < 0) index = voices.findIndex(isFree);
    if (index < 0) index = voices.push([]) - 1;
    const chords = voices[index]!;
    if (joins(chords)) chords.at(-1)!.push(segment);
    else chords.push([segment]);
    voiceOfNote.set(segment.note, index);
  }
  return voices;
}

function noteXml(segment: Segment, piece: NoteValuePiece, inChord: boolean, voice: number, lyric?: string): string {
  const spelled = midiPitchToMusicXml(segment.pitch);
  const alterTag = spelled.alter !== 0 ? `<alter>${spelled.alter}</alter>` : '';
  const chordTag = inChord ? '<chord/>' : '';
  const ties = [segment.tieStop ? 'stop' : null, segment.tieStart ? 'start' : null]
    .filter((type) => type !== null);
  const tieTags = ties.map((type) => `<tie type="${type}"/>`).join('');
  const notations = ties.length > 0
    ? `<notations>${ties.map((type) => `<tied type="${type}"/>`).join('')}</notations>`
    : '';
  const lyricTag = lyric && !segment.tieStop
    ? `<lyric number="1"><syllabic>single</syllabic><text>${escapeXml(lyric)}</text></lyric>`
    : '';
  const dotTags = '<dot/>'.repeat(piece.dots);
  return `      <note>${chordTag}<pitch><step>${spelled.step}</step>${alterTag}<octave>${spelled.octave}</octave></pitch><duration>${piece.durDiv}</duration>${tieTags}<voice>${voice}</voice><type>${piece.type}</type>${dotTags}${notations}${lyricTag}</note>`;
}

/**
 * Export one instrument track (or the first MIDI track) of a Project as a
 * standard MusicXML 3.1 score-partwise document.
 */
export function exportProjectToMusicXml(
  project: Project,
  trackId?: string,
  options?: { lyrics?: readonly string[] },
): string {
  const track = trackId
    ? project.tracks.find((t) => t.id === trackId && t.type === 'instrument')
    : project.tracks.find((t) => t.type === 'instrument');

  const clipIndex = buildClipIndex(project);
  const notes: Array<{ startBeat: number; durationBeats: number; pitch: number }> = [];
  const filterSwungNotes = Boolean(options?.lyrics?.length) && project.swing > 0;
  let remainingOccurrences = MAX_PROJECT_TOTAL_ITEMS;
  if (track) {
    for (const rawClip of track.clips) {
      const clip = resolveClipContent(project, rawClip, clipIndex);
      if (!clip || clip.type !== 'midi') continue;
      const clipEndBeat = clip.startBeat + clip.lengthBeats;
      remainingOccurrences -= visitMidiClipNoteOccurrences(clip, remainingOccurrences, ({
        note, localStartBeat, durationBeats,
      }) => {
        const startBeat = clip.startBeat + localStartBeat;
        // Use the same onset eligibility as vocal MIDI while keeping the written grid.
        if (filterSwungNotes && !resolveGrooveNoteSpan(project, startBeat, durationBeats, clipEndBeat)) return;
        notes.push({
          startBeat,
          durationBeats,
          pitch: note.pitch,
        });
      });
    }
  }
  notes.sort((a, b) => a.startBeat - b.startBeat || a.pitch - b.pitch);

  const layout = buildMeasureLayout(project);
  const measureCount = layout.length;
  const fifths = KEY_FIFTHS[project.key] ?? 0;

  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<score-partwise version="3.1">',
    `  <work><work-title>${escapeXml(project.title || 'Untitled')}</work-title></work>`,
    '  <part-list>',
    `    <score-part id="P1"><part-name>${escapeXml(track?.name ?? 'Part 1')}</part-name></score-part>`,
    '  </part-list>',
    '  <part id="P1">',
  ];

  // 小節線で音符を分割し、分割片はタイでつなぐ。
  const lastMeasure = layout[measureCount - 1]!;
  const totalDivisions = lastMeasure.startDiv + lastMeasure.lengthDiv;
  const measureIndexAt = (div: number): number => {
    let index = 0;
    layout.forEach((measure, i) => {
      if (measure.startDiv <= div) index = i;
    });
    return index;
  };
  const measures: Segment[][] = Array.from({ length: measureCount }, () => []);
  notes.forEach((n, note) => {
    if (n.startBeat < -1e-6 || n.startBeat * DIVISIONS_PER_QUARTER >= totalDivisions - 1e-6) return;
    const from = Math.max(0, Math.min(totalDivisions - 1, Math.round(n.startBeat * DIVISIONS_PER_QUARTER)));
    const to = Math.min(totalDivisions, from + Math.max(1, Math.round(n.durationBeats * DIVISIONS_PER_QUARTER)));
    for (let m = measureIndexAt(from); m < measureCount && layout[m]!.startDiv < to; m += 1) {
      const { startDiv: mStart, lengthDiv } = layout[m]!;
      const segStart = Math.max(from, mStart);
      const segEnd = Math.min(to, mStart + lengthDiv);
      measures[m]!.push({
        note,
        pitch: n.pitch,
        startDiv: segStart - mStart,
        durDiv: segEnd - segStart,
        tieStop: segStart > from,
        tieStart: segEnd < to,
      });
    }
  });

  // 休符は標準音価の列に分割するだけ(タイは付けない)。
  const restXml = (durDiv: number, voice: number): string[] =>
    splitDurationIntoNoteValues(durDiv).map((piece) =>
      `      <note><rest/><duration>${piece.durDiv}</duration><voice>${voice}</voice><type>${piece.type}</type>${'<dot/>'.repeat(piece.dots)}</note>`);
  // 和音の各音を同じ音価列に分割し、片同士をタイでつなぐ(中間片は stop と start の両方)。
  const chordXml = (chord: readonly Segment[], voice: number): string[] => {
    const pieces = splitDurationIntoNoteValues(chord[0]!.durDiv);
    return pieces.flatMap((piece, p) => chord.map((segment, i) => noteXml(
      {
        ...segment,
        tieStop: segment.tieStop || p > 0,
        tieStart: segment.tieStart || p < pieces.length - 1,
      },
      piece,
      i > 0,
      voice,
      lyricsByNote.get(segment.note),
    )));
  };
  const lyricsByNote = new Map<number, string>();
  let lyricIndex = 0;
  const voiceOfNote = new Map<number, number>();

  measures.forEach((segments, m) => {
    const measure = layout[m]!;
    const previous = layout[m - 1];
    const measureDivisions = measure.lengthDiv;
    const time = `<time><beats>${measure.numerator}</beats><beat-type>${measure.denominator}</beat-type></time>`;
    lines.push(`    <measure number="${m + 1}">`);
    // attributes 内の順序は divisions, key, time, clef(MusicXML の規則)。
    if (m === 0) {
      lines.push(
        '      <attributes>',
        `        <divisions>${DIVISIONS_PER_QUARTER}</divisions>`,
        `        <key><fifths>${fifths}</fifths></key>`,
        `        ${time}`,
        '        <clef><sign>G</sign><line>2</line></clef>',
        '      </attributes>',
      );
    } else if (
      previous
      && (previous.numerator !== measure.numerator || previous.denominator !== measure.denominator)
    ) {
      lines.push('      <attributes>', `        ${time}`, '      </attributes>');
    }

    const voices = assignVoices(segments, voiceOfNote);
    // Voices are written separately. Assign one syllable per onset before writing them.
    if (options?.lyrics?.length) {
      const attacks = segments.filter((segment) => !segment.tieStop)
        .sort((a, b) => a.startDiv - b.startDiv || a.note - b.note);
      let previousOnset = -1;
      for (const attack of attacks) {
        if (attack.startDiv === previousOnset) continue;
        previousOnset = attack.startDiv;
        const lyric = options.lyrics[lyricIndex++];
        if (lyric) lyricsByNote.set(attack.note, lyric);
      }
    }
    let written = 0;
    voices.forEach((chords, index) => {
      if (chords.length === 0) return;
      const voice = index + 1;
      // 次の重なる声部を書く前に小節頭へ戻る。
      if (written > 0) lines.push(`      <backup><duration>${measureDivisions}</duration></backup>`);
      written += 1;
      let cursorDiv = 0;
      for (const chord of chords) {
        const { startDiv, durDiv } = chord[0]!;
        if (startDiv > cursorDiv) lines.push(...restXml(startDiv - cursorDiv, voice));
        lines.push(...chordXml(chord, voice));
        cursorDiv = startDiv + durDiv;
      }
      if (cursorDiv < measureDivisions) lines.push(...restXml(measureDivisions - cursorDiv, voice));
    });
    if (written === 0) lines.push(...restXml(measureDivisions, 1));
    lines.push('    </measure>');
  });

  lines.push('  </part>', '</score-partwise>');
  return lines.join('\n');
}
