import { realizeChordTrack } from './chord-realization';
import { createDrumScheduleEvent, resolveDrumOccurrence } from './drum-schedule';
import {
  cutSwingOverlaps,
  finalizeGrooveTrackDrums,
  resolveArticulationGate,
  isGrooveResolvedMode,
  resolveGrooveDrumEvent,
  resolveGrooveNoteSpan,
} from './groove-schedule';
import { collectProjectEntityIds } from './ids';
import {
  MAX_CLIPS_PER_TRACK,
  MIN_EVENT_DURATION_BEATS as MIN,
  MAX_PERSISTED_EFFECTIVE_SCHEDULE_EVENTS,
} from './limits';
import { compHasNotes, hasExactCompControls } from './midi-comp-projection';
import { resolveSustainedNotes } from './midi-control';
import { buildNoteMidiExpression, compileExpression, type NoteMidiExpression } from './note-midi-expression';
import {
  copyLoopControls,
  indexLiveLoopCell,
  liveLoopBeatDuration,
  liveLoopCycleAt,
  liveLoopCycles,
  projectLiveLoopAudioPrefix,
  projectLiveLoopCycle,
  type LiveLoopCycle,
  type LiveLoopSpan,
} from './live-loop-projection';
import {
  preflightScheduleEventBudget,
  RUNTIME_SCHEDULE_EVENT_BUDGET,
  WAV_SCHEDULE_EVENT_BUDGET,
} from './schedule-budget';
import { beatToBarPosition, beatToSecondsAt, compileMusicalTime, type MusicalTimeIndex } from './time';
import { beatTick, PPQ } from './ticks';
import type { AudioClip, Clip, NoteEvent, Project, Track } from './types';
import { edit, reject, type IdOptions } from './v15-mutation';

export type LiveLoopTake = Readonly<{
  project: Project;
  activationId: string;
  finalized: true;
  spans: readonly LiveLoopSpan[];
}>;

function blank(t: Track, c: Clip, length: number) {
  return (
    c.startBeat === 0 &&
    c.lengthBeats === length &&
    !c.loop &&
    !c.aliasOf &&
    !t.clips.some((x) => x.aliasOf === c.id) &&
    !c.automationLanes?.length &&
    !c.controlPoints?.length &&
    !c.drumGroove &&
    ((c.type === 'midi' && !c.notes?.length) ||
      (c.type === 'drum' && !c.drumEvents?.length && (c.stepsPerBar ?? 16) === 16))
  );
}
function unsupported(message = '短すぎる音や揺れで位置が変わります。間隔を広げて録り直してください。'): never {
  reject('unrepresentable-performance', message);
}
function budget(): never {
  reject('schedule-budget', '音が多すぎます。セルの数や繰り返しを減らしてください。');
}
function checkDuration(length: number) {
  if (!(length >= MIN)) unsupported();
}

function samePitchBendUntilCut(
  live: NoteMidiExpression | undefined,
  clip: NoteMidiExpression | undefined,
  time: MusicalTimeIndex,
  onset: number,
  cutBeat: number,
) {
  const tolerance = 1e-6;
  if (Math.abs((live?.pitchBendCents ?? 0) - (clip?.pitchBendCents ?? 0)) > tolerance) return false;
  if (!live?.pitchBendCurve && !clip?.pitchBendCurve) return true;

  const onsetSec = beatToSecondsAt(time, onset);
  const cutSec = beatToSecondsAt(time, cutBeat) - onsetSec;
  function pointsInSeconds(expression: NoteMidiExpression | undefined) {
    const points = [{ seconds: 0, cents: expression?.pitchBendCents ?? 0 }];
    for (const { offsetBeats, cents } of expression?.pitchBendCurve ?? []) {
      const seconds = beatToSecondsAt(time, onset + offsetBeats) - onsetSec;
      if (seconds <= 0) continue;
      const last = points[points.length - 1]!;
      if (seconds === last.seconds) last.cents = cents;
      else points.push({ seconds, cents });
    }
    return points;
  }

  function centsAt(points: ReturnType<typeof pointsInSeconds>, nextIndex: number, seconds: number) {
    const previous = points[nextIndex - 1]!;
    const next = points[nextIndex];
    if (!next || seconds === previous.seconds) return previous.cents;
    const fraction = (seconds - previous.seconds) / (next.seconds - previous.seconds);
    return previous.cents + fraction * (next.cents - previous.cents);
  }

  const livePoints = pointsInSeconds(live);
  const clipPoints = pointsInSeconds(clip);
  let liveIndex = 1;
  let clipIndex = 1;
  // The difference is linear between breakpoints, so checking both curves' breakpoints and the cut covers the prefix.
  while (true) {
    const liveNext = livePoints[liveIndex]?.seconds ?? Infinity;
    const clipNext = clipPoints[clipIndex]?.seconds ?? Infinity;
    const seconds = Math.min(liveNext, clipNext, cutSec);
    if (seconds === liveNext) liveIndex++;
    if (seconds === clipNext) clipIndex++;
    if (Math.abs(centsAt(livePoints, liveIndex, seconds) - centsAt(clipPoints, clipIndex, seconds)) > tolerance)
      return false;
    if (seconds === cutSec) return true;
  }
}

// Resolve the whole live cycle before applying the stop, including swing overlaps and articulation.
function soundingNotes(
  p: Project,
  notes: readonly NoteEvent[],
  clip: Clip,
  ratios: ReadonlyMap<string, number>,
  { cut = Infinity, includeUnityGate = false } = {},
) {
  const start = clip.startBeat;
  const end = start + clip.lengthBeats;
  const sounding = new Map<string, { onset: number; gate: number; fullGate: number; note: NoteEvent }>();
  const resolved = isGrooveResolvedMode(p);
  const rows = notes.flatMap((note) => {
    const beat = start + note.startBeat;
    const ratio = ratios.get(note.articulationId ?? '') ?? 1;
    if (!resolved) {
      if ((includeUnityGate || ratio !== 1) && beat < cut) {
        const gate = resolveArticulationGate(note.durationBeats, ratio, note.durationBeats, end - beat);
        sounding.set(note.id, { onset: beat, gate: Math.min(gate, cut - beat), fullGate: gate, note });
      }
      return [];
    }
    const span = resolveGrooveNoteSpan(p, beat, note.durationBeats, end);
    return span ? [{ span, group: String(note.pitch), note, ratio }] : [];
  });
  const spans = cutSwingOverlaps(rows);
  rows.forEach(({ span, note, ratio }, i) => {
    const onset = span.onsetTick / PPQ;
    if (onset >= cut) return;
    const duration = (span.endTick - span.onsetTick) / PPQ;
    const afterSwing = (spans[i]!.endTick - span.onsetTick) / PPQ;
    const gate = resolveArticulationGate(afterSwing, ratio, duration, (beatTick(end) - span.onsetTick) / PPQ);
    sounding.set(note.id, { onset, gate: Math.min(gate, (cut * PPQ - span.onsetTick) / PPQ), fullGate: gate, note });
  });
  return sounding;
}

function trimDrums(p: Project, clips: Clip[], liveCycle: LiveLoopCycle, cut: number) {
  const resolved = isGrooveResolvedMode(p);
  const raw = clips.flatMap((c) =>
    c.drumEvents!.map((h) => createDrumScheduleEvent(c.trackId, c.id, c, h, c.startBeat, 16, 4)),
  );
  const events = resolved
    ? finalizeGrooveTrackDrums(
        p,
        raw.flatMap((e) => resolveGrooveDrumEvent(p, e) ?? []),
      )
    : raw;
  // Draw after lane deduplication, while the projected run ID, hit ID and
  // absolute authored beat still match the runtime scheduler.
  const kept = new Map<string, number>();
  for (const event of events) {
    const hit = resolveDrumOccurrence(event);
    if (!hit || hit.beat >= cut) continue;
    if (hit.beat < liveCycle.startBeat) unsupported(); // Runtime clamps these to launch.
    kept.set(hit.payload.eventId, hit.beat);
  }
  const byOnset = new Map<number, Clip>();
  for (const c of clips) {
    c.drumEvents = c.drumEvents!.filter((h) => kept.has(h.id)).map((h) => ({ ...h, probability: 1 }));
    if (!c.drumEvents.length) continue;
    if (cut < liveCycle.endBeat) c.lengthBeats = liveLoopBeatDuration(c.startBeat, cut);
    const prior = byOnset.get(c.startBeat);
    if (prior) prior.drumEvents!.push(...c.drumEvents);
    else byOnset.set(c.startBeat, c);
  }
  const result = [...byOnset.values()].sort((a, b) => a.startBeat - b.startBeat);
  result.forEach((c, i) => {
    const next = result[i + 1];
    if (next) c.lengthBeats = liveLoopBeatDuration(c.startBeat, next.startBeat);
    checkDuration(c.lengthBeats);
    for (const h of c.drumEvents!) {
      const replay = createDrumScheduleEvent(c.trackId, c.id, c, h, c.startBeat, 16, 4);
      if ((resolved ? resolveGrooveDrumEvent(p, replay)?.beat : replay.beat) !== kept.get(h.id)) unsupported();
    }
  });
  return result;
}

export function planLiveLoopCommit(p: Project, activationId: string, take: LiveLoopTake, ids?: IdOptions) {
  return edit(p, ids, (next) => {
    if (take.project !== p || take.activationId !== activationId || take.finalized !== true)
      reject('stale-performance', '曲が変わりました。もう一度演奏を記録してください。');
    if (take.spans.length > MAX_PERSISTED_EFFECTIVE_SCHEDULE_EVENTS) budget();
    const time = compileMusicalTime(p);
    const resolved = isGrooveResolvedMode(p);
    const sampleRates = new Map(p.audioAssets.flatMap((asset) =>
      asset.availability === 'ready' ? [[asset.id, asset.sampleRate] as const] : [],
    ));
    const sources = new Map(p.liveLoopGrid.cells.map((c) => [c.id, indexLiveLoopCell(c)]));
    const additions = new Map<string, Clip[]>();
    const last = new Map<string, number>();
    const occupied = [...p.midiTakeFolders, ...p.audioTakeFolders];
    const used = collectProjectEntityIds(p);
    let expanded = 0,
      serial = 0,
      events = 0,
      items = 0,
      audible = false,
      hasEarlyMidiOnset = false;
    function temporary() {
      let id: string;
      do {
        id = 'grid-plan-' + serial++;
      } while (used.has(id));
      return id;
    }
    function conflict(track: Track, beat: number): never {
      reject(
        'placement-conflict',
        track.name + ' の' + (beatToBarPosition(time, beat).bar + 1) + '小節目を空けてください。',
      );
    }
    for (const span of [...take.spans].sort((a, b) => a.startBeat - b.startBeat)) {
      const { trackId, startBeat, endBeat } = span;
      const source = sources.get(span.cellId);
      const track = p.tracks.find((t) => t.id === trackId);
      if (
        !source ||
        !track ||
        source.cell.trackId !== trackId ||
        !Number.isFinite(startBeat) ||
        !Number.isFinite(endBeat) ||
        !(startBeat >= 0 && startBeat < endBeat && endBeat <= p.lengthBeats) ||
        (!source.cell.loop && endBeat > startBeat + source.cell.lengthBeats + 1e-9)
      )
        reject('invalid-performance', '曲の範囲とセルを確認してください。曲を延ばしてから録り直せます。');
      if (startBeat < (last.get(trackId) ?? 0)) conflict(track, startBeat);
      last.set(trackId, endBeat);
      checkDuration(liveLoopBeatDuration(startBeat, endBeat));
      const c = source.cell;
      if ('notes' in c ? !c.notes.length : 'drumEvents' in c ? !c.drumEvents.length : !c.sourceFrameCount) continue;
      // Bound work even if rounding drops every hit in every cycle.
      const count = 'notes' in c ? c.notes.length : 'drumEvents' in c ? c.drumEvents.length : 1;
      const cycles = Math.ceil((endBeat - startBeat) / c.lengthBeats);
      if (!('drumEvents' in c) && cycles > MAX_CLIPS_PER_TRACK + 1)
        reject('project-limit', 'トラックのクリップは1024個までです。');
      expanded += cycles * count;
      if (expanded > MAX_PERSISTED_EFFECTIVE_SCHEDULE_EVENTS) budget();
      const ratios = new Map(
        p.expressionMaps.find((x) => x.trackId === trackId)?.articulations.map((a) => [a.id, a.gateRatio ?? 1]),
      );
      const added = additions.get(trackId) ?? [];
      const firstClipIndex = added.length;
      for (const cycle of liveLoopCycles(c, startBeat, endBeat)) {
        checkDuration(cycle.lengthBeats);
        // The runtime knows the song end at launch, but not a later stop.
        const liveCycle = liveLoopCycleAt(c, startBeat, p.lengthBeats, cycle.index);
        const liveEnd = liveCycle.endBeat;
        const drums = 'drumEvents' in c;
        let clips = projectLiveLoopCycle(source, drums ? liveCycle : cycle, (input) => {
          const { clip, resolvedNotes } = input;
          if (
            !('notes' in c) ||
            c.notes.filter((n) => cycle.startBeat + n.startBeat < cycle.endBeat).length !== clip.notes?.length
          )
            unsupported();
          const replay = resolveSustainedNotes(clip.notes, clip.controlPoints, clip.lengthBeats);
          if (
            replay.some((n, i) => n.durationBeats !== resolvedNotes?.[i]?.durationBeats) ||
            !hasExactCompControls(input, cycle.startBeat, p, ratios)
          )
            unsupported();
          if (liveEnd === cycle.endBeat) return;
          const hasControlEvents = (c.controlEvents?.length ?? 0) > 0;
          if (hasControlEvents || resolved || replay.some((n) => (ratios.get(n.articulationId ?? '') ?? 1) !== 1)) {
            const [live] = projectLiveLoopCycle(source, liveCycle);
            if (!live?.notes) unsupported();
            const sustained = resolveSustainedNotes(live.notes, live.controlPoints, live.lengthBeats);
            const expected = soundingNotes(p, sustained, live, ratios, { cut: cycle.endBeat, includeUnityGate: hasControlEvents });
            const actual = soundingNotes(p, replay, clip, ratios, { includeUnityGate: hasControlEvents });
            const liveControls = compileExpression(live.controlPoints);
            const clipControls = compileExpression(clip.controlPoints);
            if (expected.size !== actual.size) unsupported();
            for (const [id, { onset, gate, fullGate, note }] of expected) {
              const other = actual.get(id);
              if (
                !other ||
                onset < cycle.startBeat ||
                other.onset !== onset ||
                Math.abs(other.gate - gate) > 1e-9
              )
                unsupported();
              if (liveControls || clipControls) {
                // Comp projection can drop a bend point beyond the sustained
                // note end that still shapes the live articulation gate.
                const start = note.startBeat;
                const liveOriginalEnd = note.durationBeats === live.lengthBeats - start
                  ? live.lengthBeats : start + note.durationBeats;
                const liveGateEnd = fullGate === note.durationBeats ? liveOriginalEnd : start + fullGate;
                // A later stop can truncate a ramp already scheduled inside the live gate.
                const liveExpression = buildNoteMidiExpression(
                  liveControls, start, fullGate, liveGateEnd, liveOriginalEnd,
                );
                const { startBeat, durationBeats } = other.note;
                const originalEnd = durationBeats === clip.lengthBeats - startBeat
                  ? clip.lengthBeats : startBeat + durationBeats;
                const clipExpression = buildNoteMidiExpression(
                  clipControls, startBeat, other.gate,
                  other.gate === durationBeats ? originalEnd : startBeat + other.gate, originalEnd,
                );
                if (
                  liveExpression?.expression !== clipExpression?.expression ||
                  liveExpression?.modulation !== clipExpression?.modulation ||
                  !samePitchBendUntilCut(liveExpression, clipExpression, time, onset, cycle.endBeat)
                )
                  unsupported('音の変化を保てません。録音を止める位置を変えてください。');
              }
            }
          }
        });
        if (drums) clips = trimDrums(p, clips, liveCycle, cycle.endBeat);
        if (added.length + clips.length > MAX_CLIPS_PER_TRACK)
          reject('project-limit', 'トラックのクリップは1024個までです。');
        for (let clip of clips) {
          // An unchanged final cycle can still round its Arrangement gate
          // beyond the beat where the live voice group is cut.
          if (resolved && clip.notes && liveEnd === cycle.endBeat && (!c.loop || cycle.endBeat === endBeat)) {
            const notes = resolveSustainedNotes(clip.notes, clip.controlPoints, clip.lengthBeats);
            for (const { onset, gate } of soundingNotes(p, notes, clip, ratios).values()) {
              if (onset + gate > cycle.endBeat + 1e-9) unsupported();
            }
          }
          if (clip.type === 'audio') {
            const sampleRate = sampleRates.get(clip.audioAssetId!);
            if (!sampleRate) unsupported();
            const seconds = beatToSecondsAt(time, cycle.endBeat) - beatToSecondsAt(time, cycle.startBeat);
            const prefix = projectLiveLoopAudioPrefix(clip as AudioClip, seconds, sampleRate);
            if (!prefix) unsupported('フェードの途中で録音が終わりました。フェードの前か後で録音を止めてください。');
            clip = prefix;
          }
          events += clip.notes?.length ?? clip.drumEvents?.length ?? 0;
          items += 1 + (clip.controlPoints?.length ?? 0);
          if (events > WAV_SCHEDULE_EVENT_BUDGET.limit || items + events > MAX_PERSISTED_EFFECTIVE_SCHEDULE_EVENTS)
            budget();
          for (const note of clip.notes ?? []) {
            checkDuration(note.durationBeats);
            const span = resolved
              ? resolveGrooveNoteSpan(p, clip.startBeat + note.startBeat, note.durationBeats, clip.startBeat + clip.lengthBeats)
              : null;
            // Full cycles bypass the prefix check, but live playback still clamps early onsets.
            if (span && span.onsetTick / PPQ < cycle.startBeat) hasEarlyMidiOnset = true;
            if (!resolved || span) audible = true;
          }
          if (clip.type === 'audio' || clip.drumEvents?.length) audible = true;
          const prev = added.at(-1);
          if (prev && prev.startBeat + prev.lengthBeats > clip.startBeat) {
            if (added.length > firstClipIndex) unsupported();
            conflict(track, clip.startBeat);
          }
          clip.id = temporary();
          added.push(clip);
        }
      }
      if (added.length) additions.set(trackId, added);
    }
    if (!audible) reject('empty-performance', '配置できる音がありません。素材を確認して演奏を記録してください。');
    const tracks = p.tracks.map((t) => {
      const added = additions.get(t.id);
      if (!added) return t;
      const kept = t.clips.filter((x) => !blank(t, x, p.lengthBeats));
      for (const x of [...kept, ...occupied.filter((f) => f.trackId === t.id)]) {
        for (const y of added) {
          if (y.startBeat >= x.startBeat + x.lengthBeats) break;
          if (x.startBeat < y.startBeat + y.lengthBeats) conflict(t, Math.max(x.startBeat, y.startBeat));
        }
      }
      if (kept.length + added.length > MAX_CLIPS_PER_TRACK)
        reject('project-limit', 'トラックのクリップは1024個までです。');
      // Authored clip order controls precedence for same-tick drum hits.
      const clips: Clip[] = [];
      let i = 0;
      for (const clip of kept) {
        while (i < added.length && added[i]!.startBeat < clip.startBeat) clips.push(added[i++]!);
        clips.push(clip);
      }
      clips.push(...added.slice(i));
      return { ...t, clips };
    });
    const accompaniment = realizeChordTrack(p, compHasNotes);
    if (accompaniment?.notes.length && additions.get(accompaniment.track.id)?.some((clip) => clip.notes?.length)) {
      reject(
        'placement-conflict',
        `${accompaniment.track.name} ではコードトラックの伴奏が鳴っています。別のトラックに配置してください。`,
      );
    }
    // Preserve placement-conflict feedback when a rounded note also overlaps occupied space.
    if (hasEarlyMidiOnset) unsupported();
    const candidate = { ...p, tracks };
    // Mirrors the live region index and the whole-song WAV plan ceiling.
    const audioCount =
      tracks.reduce((n, t) => n + (t.type === 'audio' ? t.clips.length : 0), 0) +
      p.audioTakeFolders.reduce((n, f) => n + f.compSegments.length, 0);
    if (audioCount > 10000) budget();
    for (const limit of [RUNTIME_SCHEDULE_EVENT_BUDGET, WAV_SCHEDULE_EVENT_BUDGET]) {
      if (!preflightScheduleEventBudget(candidate, { ...limit, includeMidiComp: true }).ok) budget();
    }
    if (
      !preflightScheduleEventBudget(candidate, {
        projection: 'resolved-stored',
        limit: MAX_PERSISTED_EFFECTIVE_SCHEDULE_EVENTS,
      }).ok
    )
      budget();
    const clipIds: string[] = [];
    for (const clips of additions.values())
      for (const clip of clips) {
        clip.id = next('clip');
        clipIds.push(clip.id);
        if (clip.notes) clip.notes = clip.notes.map((n) => ({ ...structuredClone(n), id: next('note') }));
        if (clip.controlPoints) clip.controlPoints = copyLoopControls(clip.controlPoints, next);
        if (clip.drumEvents) clip.drumEvents = clip.drumEvents.map((x) => ({ ...x, id: next('hit') }));
      }
    return [candidate, { clipIds }];
  });
}
