import { describe, expect, it } from 'vitest';
import {
  addAutomationPoint,
  addChordEvent,
  addSection,
  addTempoMapEvent,
  createDefaultProject,
  createDrumClip,
  createMidiClip,
  deleteSection,
  duplicateClip,
  duplicateSection,
  encodeProjectJson,
  MAX_PERSISTED_EFFECTIVE_SCHEDULE_EVENTS,
  moveSection,
  preflightScheduleEventBudget,
  sectionBeatRange,
  validateProject,
  type Clip,
  type Clock,
  type Project,
  type SectionType,
} from '../src/index';

const fixedClock: Clock = () => new Date('2026-12-01T01:00:00.000Z');

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)] as T;
}

function int(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

const SECTION_TYPES: readonly SectionType[] = ['intro', 'verse', 'preChorus', 'chorus', 'bridge', 'outro'];
const TIME_SIGS: readonly [number, number][] = [
  [4, 4],
  [3, 4],
  [6, 8],
];

function generateRandomProject(seed: number): Project {
  const rng = mulberry32(seed);
  const lengthBars = pick(rng, [4, 6, 8, 12]);
  const timeSignature = pick(rng, TIME_SIGS);
  const bpm = int(rng, 70, 160);

  let p = createDefaultProject({
    title: `Fuzz ${seed}`,
    bpm,
    timeSignature,
    lengthBars,
  });
  p = {
    ...p,
    sections: [],
    chordTrack: [],
    tracks: p.tracks.map((t) => ({ ...t, clips: [] })),
  };

  // Add 1..4 sections (mostly disjoint, occasionally overlapping)
  const sectionCount = int(rng, 1, 4);
  let cursorBar = 0;
  for (let i = 0; i < sectionCount && cursorBar < lengthBars; i += 1) {
    const gap = rng() < 0.25 ? int(rng, 0, 1) : 0;
    const overlap = i > 0 && rng() < 0.1 ? -1 : 0;
    const startBar = Math.max(0, Math.min(lengthBars - 1, cursorBar + gap + overlap));
    const maxLen = Math.max(1, lengthBars - startBar);
    const len = int(rng, 1, Math.min(4, maxLen));
    p = addSection(
      p,
      {
        id: `sec-${seed}-${i}`,
        name: `Sec ${i}`,
        type: pick(rng, SECTION_TYPES),
        startBar,
        lengthBars: len,
      },
      fixedClock,
    );
    cursorBar = startBar + len;
  }

  const bpb = (timeSignature[0] * 4) / timeSignature[1];
  const totalBeats = lengthBars * bpb;

  // Optional mid-song tempo changes
  if (rng() < 0.5 && lengthBars >= 4) {
    const tempoBeat = int(rng, 1, lengthBars - 1) * bpb;
    const tRes = addTempoMapEvent(p, { beat: tempoBeat, bpm: int(rng, 65, 175) });
    if (tRes.ok) p = tRes.project;
  }

  // Random chords (aligned and boundary-crossing)
  const chordCount = int(rng, 0, 4);
  for (let i = 0; i < chordCount; i += 1) {
    const startBeat = int(rng, 0, Math.max(0, Math.floor(totalBeats) - 2));
    const maxDur = Math.max(1, totalBeats - startBeat);
    const durationBeats = int(rng, 1, Math.min(8, Math.floor(maxDur)));
    p = addChordEvent(
      p,
      {
        id: `ch-${seed}-${i}`,
        startBeat,
        durationBeats,
        symbol: pick(rng, ['C', 'F', 'G', 'Am']),
        root: 'C',
        quality: 'maj',
        notes: [0, 4, 7],
      },
      fixedClock,
    );
  }

  // Random MIDI clips on first instrument track
  const inst = p.tracks.find((t) => t.type === 'instrument')!;
  const midiClips: Clip[] = [];
  const clipCount = int(rng, 1, 3);
  for (let i = 0; i < clipCount; i += 1) {
    const startBar = int(rng, 0, lengthBars - 1);
    const startBeat = startBar * bpb;
    const maxBars = lengthBars - startBar;
    const clipLen = int(rng, 1, Math.min(4, maxBars)) * bpb;
    const noteCount = int(rng, 0, 3);
    const notes = [];
    for (let n = 0; n < noteCount; n += 1) {
      const ns = Math.min(clipLen - 0.5, int(rng, 0, Math.max(0, Math.floor(clipLen) - 1)));
      const nd = Math.min(clipLen - ns, pick(rng, [0.5, 1, 2]));
      if (nd >= 0.25) {
        notes.push({
          id: `n-${seed}-${i}-${n}`,
          pitch: int(rng, 48, 84),
          startBeat: ns,
          durationBeats: nd,
          velocity: int(rng, 40, 120),
        });
      }
    }
    midiClips.push({
      ...createMidiClip(inst.id, startBeat, clipLen),
      id: `mc-${seed}-${i}`,
      loop: rng() < 0.2,
      notes,
    });
  }

  // Random drum clip
  const drum = p.tracks.find((t) => t.type === 'drum')!;
  const drumClips: Clip[] = [];
  if (rng() < 0.7) {
    const startBar = int(rng, 0, lengthBars - 1);
    const clipBars = int(rng, 1, Math.min(4, lengthBars - startBar));
    drumClips.push({
      ...createDrumClip(drum.id, startBar * bpb, clipBars * bpb),
      id: `dc-${seed}-0`,
      drumEvents: [
        { id: `dh-${seed}-0`, lane: 'kick' as const, stepIndex: 0, velocity: 100 },
        { id: `dh-${seed}-1`, lane: 'snare' as const, stepIndex: 4, velocity: 95 },
      ],
    });
  }

  p = {
    ...p,
    tracks: p.tracks.map((t) => {
      if (t.id === inst.id) return { ...t, clips: midiClips };
      if (t.id === drum.id) return { ...t, clips: drumClips };
      return t;
    }),
  };

  // Optional linked clip
  if (rng() < 0.3 && midiClips.length > 0) {
    const src = midiClips[0]!;
    const destBeat = Math.min(totalBeats - src.lengthBeats, bpb);
    if (destBeat >= 0 && destBeat + src.lengthBeats <= totalBeats) {
      const dup = duplicateClip(p, src.id, { linked: true, startBeat: destBeat }, fixedClock);
      if (dup.ok) p = dup.project;
    }
  }

  // Optional automation lane with hold & linear points
  if (rng() < 0.5) {
    const ptCount = int(rng, 1, 4);
    const beats = [...new Set(Array.from({ length: ptCount }, () => int(rng, 0, Math.floor(totalBeats))))].sort(
      (a, b) => a - b,
    );
    for (const beat of beats) {
      const aRes = addAutomationPoint(p, {
        target: { type: 'track-volume', trackId: inst.id },
        beat,
        value: Math.round(rng() * 100) / 100,
        interpolation: pick(rng, ['hold', 'linear'] as const),
      });
      if (aRes.ok) p = aRes.project;
    }
  }

  return p;
}

function assertProjectInvariants(project: Project, label: string): void {
  const validation = validateProject(project);
  expect(validation.errors, `${label}: validateProject`).toEqual([]);
  expect(encodeProjectJson(project).ok, `${label}: encodeProjectJson`).toBe(true);
  expect(
    preflightScheduleEventBudget(project, {
      limit: MAX_PERSISTED_EFFECTIVE_SCHEDULE_EVENTS,
      projection: 'resolved-stored',
    }).ok,
    `${label}: schedule budget`,
  ).toBe(true);

  const clipIds = new Set(project.tracks.flatMap((t) => t.clips.map((c) => c.id)));
  for (const track of project.tracks) {
    for (const clip of track.clips) {
      if (clip.aliasOf !== undefined) {
        expect(clipIds.has(clip.aliasOf), `${label}: no dangling aliasOf`).toBe(true);
      }
    }
  }
}

describe('sections.ts deterministic property/fuzz suite', () => {
  it('maintains all project invariants across 250 randomized projects and all 3 operations', () => {
    let dupOk = 0;
    let moveOk = 0;
    let delOk = 0;

    for (let seed = 1; seed <= 250; seed += 1) {
      const p = generateRandomProject(seed);
      // Only test valid base projects
      if (validateProject(p).errors.length > 0) continue;
      const rng = mulberry32(seed + 10_000);
      const sec = pick(rng, p.sections);
      const range = sectionBeatRange(p, sec.id);
      expect(range).not.toBeNull();

      // 1. duplicateSection
      const dup = duplicateSection(p, sec.id, fixedClock);
      if (dup.ok) {
        dupOk += 1;
        assertProjectInvariants(dup.project, `seed=${seed} dup`);
        expect(dup.project.sections.length).toBe(p.sections.length + 1);
        expect(dup.project.lengthBars).toBeGreaterThan(p.lengthBars);
      } else {
        expect(dup.project).toBe(p);
        expect(dup.reason.length).toBeGreaterThan(0);
      }

      // 2. moveSection
      const dir = pick(rng, [-1, 1] as const);
      const moved = moveSection(p, sec.id, dir, fixedClock);
      if (moved.ok) {
        moveOk += 1;
        assertProjectInvariants(moved.project, `seed=${seed} move(${dir})`);
        expect(moved.project.lengthBars).toBe(p.lengthBars);
        expect(moved.project.lengthBeats).toBe(p.lengthBeats);
      } else {
        expect(moved.project).toBe(p);
        expect(moved.reason.length).toBeGreaterThan(0);
      }

      // 3. deleteSection
      const del = deleteSection(p, sec.id, fixedClock);
      if (del.ok) {
        delOk += 1;
        assertProjectInvariants(del.project, `seed=${seed} del`);
        expect(del.project.lengthBars).toBeGreaterThanOrEqual(1);
        expect(del.project.lengthBars).toBeLessThanOrEqual(p.lengthBars);
      } else {
        expect(del.project).toBe(p);
        expect(del.reason.length).toBeGreaterThan(0);
      }
    }

    // Ensure the fuzz suite actually exercised plenty of successful paths, not just refusals
    expect(dupOk).toBeGreaterThan(40);
    expect(moveOk).toBeGreaterThan(20);
    expect(delOk).toBeGreaterThan(40);
  });

  it('preserves invariants across multi-step operation chains and moveSection round-trips', () => {
    let roundTrips = 0;
    let chains = 0;

    for (let seed = 501; seed <= 600; seed += 1) {
      let p = generateRandomProject(seed);
      if (validateProject(p).errors.length > 0) continue;
      const rng = mulberry32(seed + 20_000);

      // Round-trip moveSection(+1) followed by moveSection(-1)
      if (p.sections.length >= 2) {
        const ordered = [...p.sections].sort(
          (a, b) => a.startBar - b.startBar || a.id.localeCompare(b.id),
        );
        const target = ordered[0]!;
        const fwd = moveSection(p, target.id, 1, fixedClock);
        if (fwd.ok) {
          const back = moveSection(fwd.project, target.id, -1, fixedClock);
          expect(back.ok, `seed=${seed} move round-trip back`).toBe(true);
          if (back.ok) {
            roundTrips += 1;
            assertProjectInvariants(back.project, `seed=${seed} round-trip`);
            expect(back.project.sections.find((s) => s.id === target.id)?.startBar).toBe(
              target.startBar,
            );
            expect(back.project.bpm).toBe(p.bpm);
          }
        }
      }

      // 3-step random chain
      let stepSucceeded = 0;
      for (let step = 0; step < 3 && p.sections.length > 0; step += 1) {
        const sec = pick(rng, p.sections);
        const op = pick(rng, ['dup', 'moveL', 'moveR', 'del'] as const);
        const res =
          op === 'dup'
            ? duplicateSection(p, sec.id, fixedClock)
            : op === 'moveL'
              ? moveSection(p, sec.id, -1, fixedClock)
              : op === 'moveR'
                ? moveSection(p, sec.id, 1, fixedClock)
                : deleteSection(p, sec.id, fixedClock);
        if (res.ok) {
          assertProjectInvariants(res.project, `seed=${seed} step=${step} op=${op}`);
          p = res.project;
          stepSucceeded += 1;
        }
      }
      if (stepSucceeded >= 2) chains += 1;
    }

    expect(roundTrips).toBeGreaterThan(15);
    expect(chains).toBeGreaterThan(30);
  });
});
