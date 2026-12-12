import {
  buildClipIndex,
  resolveClipContent,
  type NoteEvent,
  type Project,
} from '@cts/project-model';

const DIVISIONS_PER_QUARTER = 4; // 16th-note resolution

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

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function durationToMusicXmlType(divisions: number): string {
  if (divisions >= 16) return 'whole';
  if (divisions >= 8) return 'half';
  if (divisions >= 4) return 'quarter';
  if (divisions >= 2) return 'eighth';
  return '16th';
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

/**
 * Export one instrument track (or the first MIDI track) of a Project as a
 * standard MusicXML 3.1 score-partwise document.
 */
export function exportProjectToMusicXml(
  project: Project,
  trackId?: string,
): string {
  const track = trackId
    ? project.tracks.find((t) => t.id === trackId && t.type === 'instrument')
    : project.tracks.find((t) => t.type === 'instrument');

  const clipIndex = buildClipIndex(project);
  const notes: Array<{ startBeat: number; durationBeats: number; pitch: number }> = [];
  if (track) {
    for (const rawClip of track.clips) {
      const clip = resolveClipContent(project, rawClip, clipIndex);
      if (!clip || clip.type !== 'midi' || !clip.notes) continue;
      for (const note of clip.notes as readonly NoteEvent[]) {
        notes.push({
          startBeat: clip.startBeat + note.startBeat,
          durationBeats: note.durationBeats,
          pitch: note.pitch,
        });
      }
    }
  }
  notes.sort((a, b) => a.startBeat - b.startBeat || a.pitch - b.pitch);

  const [beatsNum, beatsDen] = project.timeSignature;
  const beatsPerMeasure = beatsNum * (4 / beatsDen);
  const measureDivisions = Math.max(1, Math.round(beatsPerMeasure * DIVISIONS_PER_QUARTER));
  const measureCount = Math.max(1, Math.ceil(project.lengthBeats / beatsPerMeasure));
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

  for (let m = 0; m < measureCount; m += 1) {
    const mStart = m * beatsPerMeasure;
    const mEnd = mStart + beatsPerMeasure;
    lines.push(`    <measure number="${m + 1}">`);
    if (m === 0) {
      lines.push(
        '      <attributes>',
        `        <divisions>${DIVISIONS_PER_QUARTER}</divisions>`,
        `        <key><fifths>${fifths}</fifths></key>`,
        `        <time><beats>${beatsNum}</beats><beat-type>${beatsDen}</beat-type></time>`,
        '        <clef><sign>G</sign><line>2</line></clef>',
        '      </attributes>',
      );
    }

    const measureNotes = notes.filter((n) => n.startBeat >= mStart - 1e-6 && n.startBeat < mEnd - 1e-6);
    let cursorDiv = 0;
    let prevStartDiv = -1;

    for (const n of measureNotes) {
      const startDiv = Math.max(0, Math.min(measureDivisions - 1, Math.round((n.startBeat - mStart) * DIVISIONS_PER_QUARTER)));
      const durDiv = Math.max(1, Math.min(measureDivisions - startDiv, Math.round(n.durationBeats * DIVISIONS_PER_QUARTER)));
      const isChord = startDiv === prevStartDiv;

      if (!isChord && startDiv > cursorDiv) {
        const restDiv = startDiv - cursorDiv;
        lines.push(
          `      <note><rest/><duration>${restDiv}</duration><type>${durationToMusicXmlType(restDiv)}</type></note>`,
        );
      }

      const spelled = midiPitchToMusicXml(n.pitch);
      const alterTag = spelled.alter !== 0 ? `<alter>${spelled.alter}</alter>` : '';
      const chordTag = isChord ? '<chord/>' : '';
      lines.push(
        `      <note>${chordTag}<pitch><step>${spelled.step}</step>${alterTag}<octave>${spelled.octave}</octave></pitch><duration>${durDiv}</duration><type>${durationToMusicXmlType(durDiv)}</type></note>`,
      );

      if (!isChord) {
        prevStartDiv = startDiv;
        cursorDiv = Math.max(cursorDiv, startDiv + durDiv);
      }
    }

    if (cursorDiv < measureDivisions) {
      const rem = measureDivisions - cursorDiv;
      lines.push(
        `      <note><rest/><duration>${rem}</duration><type>${durationToMusicXmlType(rem)}</type></note>`,
      );
    }
    lines.push('    </measure>');
  }

  lines.push('  </part>', '</score-partwise>');
  return lines.join('\n');
}
