import { automationLoopPosition, automationValueRange, type ModulationRoute, type ModulationTarget, type LfoSource } from '@cts/project-model';
import { createProjectMusicalTime } from './musicalTime';

import { ccValue, type MidiCcSnapshot } from './midiCcState';

import { effectiveMasterTrackId, automationParameterGroup, type AutomationParameterGroup } from '@cts/project-model';
import type { InsertLanes } from './effects';
import { normalizeEffectConfig } from './effects';
import { clampVolume, scheduleAudioParam } from './mixState';
import { automationTargetKey, isPlaybackTarget, evaluateAutomationCurve, MAX_AUTOMATION_POINTS_PER_LANE } from '@cts/project-model';
import type {
  AutomationLane,
  AutomationPoint,
  AutomationReadState,
  AutomationTarget,
  Project,
  Track,
} from '@cts/project-model';
import { beatToTime, timeToBeat, type LoopRegion, type TempoSource } from './scheduler';

export type AutomationCommand = Readonly<{
  beat: number;
  value: number;
  interpolation: 'hold' | 'linear';
}>;

/** One shared precedence resolver for live and offline rendering. */
export function isAutomationReadEnabled(
  readState: AutomationReadState,
  lane: AutomationLane,
  suspended?: readonly AutomationParameterGroup[] | ReadonlySet<AutomationParameterGroup>,
): boolean {
  const group = automationParameterGroup(lane.target);
  if (suspended && group && ('has' in suspended ? suspended.has(group) : suspended.includes(group))) return false;
  return (isPlaybackTarget(lane.target) || isV14ReadTarget(lane.target))
    && readState.globalEnabled
    && !readState.disabledTrackIds.includes(lane.target.trackId)
    && !lane.bypassed;
}

function lastPointAtOrBefore(
  points: readonly AutomationPoint[],
  beat: number,
): number {
  let low = 0;
  let high = points.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if ((points[middle]?.beat ?? Number.POSITIVE_INFINITY) <= beat) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low - 1;
}

/** Evaluate a lane; before its first point the persisted Track scalar is used. */
export function automationValueAt(
  lane: AutomationLane,
  baseValue: number,
  beat: number,
  curveSteps?: number,
): number {
  const previousIndex = lastPointAtOrBefore(lane.points, beat);
  const previous = lane.points[previousIndex];
  if (!previous) return baseValue;
  const next = lane.points[previousIndex + 1];
  if (
    previous.interpolation !== 'linear' ||
    !next ||
    !(next.beat > previous.beat)
  ) {
    return previous.value;
  }
  const progress = Math.min(
    1,
    Math.max(0, (beat - previous.beat) / (next.beat - previous.beat)),
  );
  if (!isCurvedSegment(previous)) {
    return evaluateAutomationCurve(previous.value, next.value, progress);
  }
  const steps = curveSteps ?? automationCurveSteps(lane.points);
  if (steps === 1) return evaluateAutomationCurve(previous.value, next.value, progress);
  // Point editing evaluates the original shape. Scheduling supplies its
  // subdivision count so arbitrary window edges lie on the same WAV polyline.
  if (curveSteps === undefined) {
    return evaluateAutomationCurve(previous.value, next.value, progress, previous.curve);
  }
  const position = progress * steps;
  const step = Math.min(steps - 1, Math.floor(position));
  const from = evaluateAutomationCurve(previous.value, next.value, step / steps, previous.curve);
  const to = evaluateAutomationCurve(previous.value, next.value, (step + 1) / steps, previous.curve);
  return evaluateAutomationCurve(from, to, position - step);
}

function isCurvedSegment(point: AutomationPoint): boolean {
  return point.interpolation === 'linear' && Math.abs(point.curve ?? 0) >= 1e-6;
}

const curvedSegmentCounts = new WeakMap<readonly AutomationPoint[], number>();

// Anchor samples to the source interval, independent of lookahead windows.
// Reserve room for persisted points, tempo splits and both window endpoints.
export function automationCurveSteps(points: readonly AutomationPoint[], tempoCount = 0): number {
  let curvedSegmentCount = curvedSegmentCounts.get(points);
  if (curvedSegmentCount === undefined) {
    curvedSegmentCount = 0;
    for (let index = 0; index < points.length - 1; index += 1) {
      if (isCurvedSegment(points[index]!)) curvedSegmentCount += 1;
    }
    curvedSegmentCounts.set(points, curvedSegmentCount);
  }
  if (curvedSegmentCount === 0) return 1;
  const budget = MAX_AUTOMATION_POINTS_PER_LANE - points.length - tempoCount - 2;
  return Math.max(1, Math.min(16, 1 + Math.floor(budget / curvedSegmentCount)));
}

function commandsOnce(
  lane: AutomationLane,
  baseValue: number,
  startBeat: number,
  endBeat: number,
  includeEnd: boolean,
  tempoChangeBeats: readonly number[],
  steps: number,
  resetAtEnd = false,
  tempo?: TempoSource,
): AutomationCommand[] {
  if (!(endBeat > startBeat)) return [];
  const at = (beat: number) => automationValueAt(lane, baseValue, beat, steps);
  // Window cuts must land on the time-linear ramp between canonical commands.
  function edge(beat: number) {
    const index = lastPointAtOrBefore(lane.points, beat);
    const a = lane.points[index], b = lane.points[index + 1];
    if (!tempo || a?.interpolation !== 'linear' || !b || a.beat === beat) return at(beat);
    const width = (b.beat - a.beat) / (isCurvedSegment(a) ? steps : 1);
    let left = a.beat + Math.floor((beat - a.beat) / width) * width;
    let right = left + width;
    for (const knot of tempoChangeBeats) {
      if (knot > beat) { right = Math.min(right, knot); break; }
      left = Math.max(left, knot);
    }
    if (beat <= left || beat >= right) return at(beat);
    return evaluateAutomationCurve(at(left), at(right),
      beatToTime(beat, tempo, left, 0) / beatToTime(right, tempo, left, 0));
  }
  const commands: AutomationCommand[] = [{
    beat: startBeat,
    value: edge(startBeat),
    interpolation: 'hold',
  }];
  const commandBeats = new Set([startBeat]);

  const firstIndex = lastPointAtOrBefore(lane.points, startBeat) + 1;
  for (let index = firstIndex; index < lane.points.length; index += 1) {
    const point = lane.points[index]!;
    const previous = lane.points[index - 1];
    if (previous && isCurvedSegment(previous)) {
      for (let step = 1; step < steps; step += 1) {
        const beat = previous.beat + (point.beat - previous.beat) * (step / steps);
        if (beat >= endBeat || beat >= point.beat) break;
        if (beat <= startBeat || commandBeats.has(beat)) continue;
        commands.push({
          beat,
          value: evaluateAutomationCurve(previous.value, point.value, step / steps, previous.curve),
          interpolation: 'linear',
        });
        commandBeats.add(beat);
      }
    }
    if (point.beat > endBeat || (!includeEnd && point.beat === endBeat)) break;
    commands.push({
      beat: point.beat,
      value: point.value,
      interpolation: previous?.interpolation === 'linear' ? 'linear' : 'hold',
    });
    commandBeats.add(point.beat);
  }

  // AudioParam linear ramps are linear in seconds, while persisted automation
  // is linear in beats. Splitting every linear segment at a tempo change makes
  // those two curves equivalent inside each constant-tempo interval.
  for (const beat of tempoChangeBeats) {
    if (beat <= startBeat || beat > endBeat || commandBeats.has(beat)) continue;
    const previousIndex = lastPointAtOrBefore(lane.points, beat);
    const exactPoint = previousIndex >= 0 && lane.points[previousIndex]?.beat === beat;
    const intervalPoint = exactPoint
      ? lane.points[previousIndex - 1]
      : lane.points[previousIndex];
    if (intervalPoint?.interpolation !== 'linear') continue;
    commands.push({
      beat,
      value: at(beat),
      interpolation: 'linear',
    });
    commandBeats.add(beat);
  }

  const previousIndex = lastPointAtOrBefore(lane.points, endBeat);
  const exactEndPoint = previousIndex >= 0 && lane.points[previousIndex]?.beat === endBeat;
  const intervalPoint = exactEndPoint
    ? lane.points[previousIndex - 1]
    : lane.points[previousIndex];
  if (
    (!exactEndPoint || !includeEnd)
    && intervalPoint?.interpolation === 'linear'
    && !commandBeats.has(endBeat)
  ) {
    commands.push({
      beat: endBeat,
      value: edge(endBeat),
      interpolation: 'linear',
    });
  }
  commands.sort((left, right) => left.beat - right.beat);
  // Finish a shaped ramp just before the loop reset. Preserve the legacy
  // ramp/hold pair at the same beat for straight lanes.
  if (resetAtEnd && intervalPoint?.interpolation === 'linear' && (tempo || isCurvedSegment(intervalPoint)) && commands.length > 1) {
    const last = commands.length - 1;
    const priorBeat = commands[last - 1]!.beat;
    const beat = endBeat - Math.min(1e-7, (endBeat - priorBeat) / 2);
    if (beat > priorBeat && beat < endBeat) {
      commands[last] = { ...commands[last]!, beat };
    } else {
      commands.pop();
    }
  }
  return commands;
}

/** Build sample-accurate commands for a lookahead window, repeating inside a loop. */
export function automationCommandsInWindow(
  lane: AutomationLane,
  baseValue: number,
  startBeat: number,
  endBeat: number,
  loop: LoopRegion | null = null,
  includeEnd = false,
  tempoChangeBeats: readonly number[] = [],
  sourceTempo?: TempoSource,
): AutomationCommand[] {
  if (lane.bypassed) return [];
  if (!(endBeat > startBeat)) return [];
  const steps = automationCurveSteps(lane.points, tempoChangeBeats.length);
  const tempo = isV14ReadTarget(lane.target) ? sourceTempo ?? 120 : undefined;
  if (!loop || !(loop.endBeat > loop.startBeat)) {
    return commandsOnce(
      lane,
      baseValue,
      startBeat,
      endBeat,
      includeEnd,
      tempoChangeBeats,
      steps, false, tempo,
    );
  }

  const commands: AutomationCommand[] = [];
  if (startBeat < loop.startBeat) {
    commands.push(...commandsOnce(
      lane,
      baseValue,
      startBeat,
      Math.min(endBeat, loop.startBeat),
      false,
      tempoChangeBeats,
      steps,
      !tempo && endBeat > loop.startBeat, tempo,
    ));
  }
  if (endBeat <= loop.startBeat) return commands;

  const loopLength = loop.endBeat - loop.startBeat;
  const firstCycle = Math.floor(
    (Math.max(startBeat, loop.startBeat) - loop.startBeat) / loopLength,
  );
  const endCycle = Math.ceil((endBeat - loop.startBeat) / loopLength);
  for (let cycle = firstCycle; cycle < endCycle; cycle += 1) {
    const offset = cycle * loopLength;
    const sourceStart = Math.max(loop.startBeat, startBeat - offset);
    const sourceEnd = Math.min(loop.endBeat, endBeat - offset);
    for (const command of commandsOnce(
      lane,
      baseValue,
      sourceStart,
      sourceEnd,
      false,
      tempoChangeBeats,
      steps,
      cycle + 1 < endCycle || (!!tempo && sourceEnd === loop.endBeat), tempo,
    )) {
      commands.push({ ...command, beat: command.beat + offset });
    }
  }
  return commands;
}

export function automationBaseValue(track: Track, target: AutomationTarget, routing?: Project['audioRouting']): number {
  switch (target.type) {
    case 'track-volume': return track.volume;
    case 'track-pan': return track.pan;
    case 'track-send-level': return clampVolume(routing?.sends.find(s => s.id === target.sendId)?.gain);
    case 'track-insert-param': {
      const effect = track.effects.find(e => e.id === target.effectId);
      return effect ? normalizeEffectConfig(effect).params[target.param] ?? 0 : 0;
    }
    default: return 0;
  }
}

/** At most one lane per target is accepted by schema validation. */
export function automationLaneForTrack(
  lanes: readonly AutomationLane[],
  trackId: string,
  type: AutomationTarget['type'],
): AutomationLane | null {
  return lanes.find((lane) => isPlaybackTarget(lane.target) && lane.target.trackId === trackId && lane.target.type === type)
    ?? null;
}

/** Only tracks with an audible cutoff change need to schedule filter detune. */
export function activeFilterCutoffLanes(
  project: Project,
): ReadonlyMap<string, AutomationLane> {
  return new Map(planningLanes(project)
    .filter((lane) =>
      lane.target.type === 'track-filter-cutoff'
      && isAutomationReadEnabled(project.automationReadState, lane)
      && lane.points.some((point) => point.value !== 0),
    )
    .map((lane) => [lane.target.trackId, lane]));
}

/** Schedule the stored octave curve over one synth voice, including its release. */
export function scheduleFilterCutoff(
  detune: AudioParam,
  lane: AutomationLane,
  startBeat: number,
  startTime: number,
  stopTime: number,
  tempo: TempoSource,
  lengthBeats: number,
  loop: LoopRegion | null,
  tempoChangeBeats: readonly number[],
  project?: Project, cc?: MidiCcSnapshot, spend?:AutomationBudget,
): void {
  const endBeat = Math.min(
    timeToBeat(stopTime, tempo, startBeat, startTime),
    loop ? Infinity : lengthBeats,
  );
  const commands = project && planningLanes(project) !== project.automationLanes
    ? automationResolver(project).stream(lane.target,{startBeat,endBeat,loop,includeEnd:!loop},cc)
    : automationCommandsInWindow(lane, 0, startBeat, endBeat, loop, loop === null, tempoChangeBeats);
  for (const command of commands) {
    spend?.();
    const time = beatToTime(command.beat, tempo, startBeat, startTime);
    const cents = command.value * 1200;
    scheduleAudioParam(detune, cents, time, command.interpolation);
  }
}

export type V14ReadTarget = Extract<AutomationTarget, { type: 'track-send-level' | 'track-insert-param' | 'master-pan' }>;
export function isV14ReadTarget(target: AutomationTarget): target is V14ReadTarget {
  return target.type === 'track-send-level' || target.type === 'track-insert-param' || target.type === 'master-pan';
}

export function automationLaneForTarget(lanes: readonly AutomationLane[], target: AutomationTarget) {
  const key = automationTargetKey(target);
  return lanes.find(l => automationTargetKey(l.target) === key) ?? null;
}

export type AutomationParamWriter<T = 'hold' | 'linear' | number> = (value: number, when: number, interpolation: T) => void;
export type AutomationScheduleWindow = {
  startBeat: number; endBeat: number; includeEnd: boolean; loop: LoopRegion | null;
  tempoChangeBeats: readonly number[]; sourceTempo: TempoSource; transportTempo: TempoSource;
  anchorBeat: number; anchorTime: number;
  cc?: MidiCcSnapshot; spend?:AutomationBudget;
};

export function scheduleAutomationWindow(lane: AutomationLane, baseValue: number, w: AutomationScheduleWindow, write: AutomationParamWriter<AutomationCommand['interpolation']>) {
  for (const c of automationCommandsInWindow(lane, baseValue, w.startBeat, w.endBeat, w.loop,
    w.includeEnd, w.tempoChangeBeats, w.sourceTempo)) {
    write(c.value, beatToTime(c.beat, w.transportTempo, w.anchorBeat, w.anchorTime), c.interpolation);
  }
}

export function activeRead(project: Project, lane: AutomationLane) {
  return lane.points.length > 0 && isAutomationReadEnabled(project.automationReadState, lane);
}

// One eligibility rule for preflight, graph construction and tail planning.
export function insertLanes(project: Project, track: Track): InsertLanes {
  const result: InsertLanes = new Map();
  for (const lane of planningLanes(project)) {
    const t = lane.target;
    if (t.type !== 'track-insert-param' || t.trackId !== track.id || !activeRead(project, lane)) continue;
    const fx = track.effects.find(e => e.id === t.effectId);
    if (!fx?.enabled || (t.param === 'delayTime' && normalizeEffectConfig(fx).params.tempoSync)) continue;
    const params = result.get(fx.id) ?? new Map();
    params.set(t.param, lane);
    result.set(fx.id, params);
  }
  return result;
}

export function masterControls(project: Project) {
  const track = project.tracks.find(t => t.type === 'master');
  const lanes = track && insertLanes(project, track);
  const effects = track?.effects.filter(e => lanes?.has(e.id)) ?? [];
  const pan = planningLanes(project).some(l => l.target.type === 'master-pan' && l.target.trackId === track?.id
    && activeRead(project, l) && l.points.some(p => p.value !== 0));
  return { pan, effects, lanes };
}

export function hasInsertAutomation(project: Project, type: 'reverb' | 'compressor', scope?: ReadonlySet<string>) {
  return project.tracks.some(track => {
    if (track.type === 'master' ? track.id !== effectiveMasterTrackId(project) : scope && !scope.has(track.id)) return false;
    const lanes = insertLanes(project, track);
    return track.effects.some(e => e.type === type && (type === 'reverb' ? lanes.get(e.id)?.has('decay') : lanes.has(e.id)));
  });
}

type Region = { start:number; end:number; lane:AutomationLane };
type Layers = {target:ModulationTarget; base:number; track?:AutomationLane; regions:Region[]; routes:ModulationRoute[]};
type Context = {suspended?:Parameters<typeof isAutomationReadEnabled>[2]; midiCcSnapshot?:MidiCcSnapshot};
export function randomUnit(id:string, cycle:number) {
 let state=2166136261;
 for(let i=0;i<id.length;i++) state=Math.imul(state^id.charCodeAt(i),16777619);
 state=(state^Math.imul((cycle+1)>>>0,0x9e3779b1))||0x6d2b79f5;
 state^=state<<13;
 state^=state>>>17;
 state^=state<<5;
 return (state>>>0)/2**32;
}
function frequency(s:LfoSource){
 return s.rateHz ?? Number(s.tempoSyncDivision.split('/')[1])/4;
}
function wave(id:string,s:LfoSource,q:number,left:boolean){
 // Snap phase boundaries after inverse tempo mapping.
 const rounded=Math.round(q*2)/2;
 if(Math.abs(q-rounded)<1e-10) q=rounded;
 const cycle=left?Math.ceil(q)-1:Math.floor(q);
 const u=q-cycle;
 switch(s.waveform){
 case 'sine':return Math.sin(2*Math.PI*u);
 case 'triangle':return 1-4*Math.abs(u-.5);
 case 'saw':return 2*u-1;
 case 'square':return (left?u<=.5:u<.5)?1:-1;
 case 'randomHold':return 2*randomUnit(id,cycle)-1;
 }
}
function laneAt(lane:AutomationLane,beat:number,left:boolean){
 const index=lastPointAtOrBefore(lane.points,beat+1e-10);
 const point=lane.points[index];
 if(!point)return undefined;
 if(Math.abs(point.beat-beat)<1e-10){
   const prev=lane.points[index-1];
   if(left && prev?.interpolation!=='linear') return prev?.value;
   return point.value;
 }
 return automationValueAt(lane,0,beat);
}
function layerIndex(p:Project,context:Context){
 const layers=new Map<string,Layers>();
 if(!p.modulationRoutes?.length&&!p.tracks.some(t=>t.clips.some(c=>c.automationLanes?.length)))return layers;
 const tracks=new Map(p.tracks.map(t=>[t.id,t]));
 const lanes=new Map(p.automationLanes.map(l=>[automationTargetKey(l.target),l]));
 function entry(target:ModulationTarget) {
  const key=automationTargetKey(target);
  if(layers.has(key))return layers.get(key);
  const owner=tracks.get(target.trackId);
  if(!owner||!isAutomationReadEnabled(p.automationReadState,{id:'',target,points:[],bypassed:false},context.suspended))return;
  if(target.type==='track-send-level'&&!p.audioRouting.sends.some(s=>s.id===target.sendId&&s.enabled))return;
  if(target.type==='track-insert-param'){
    const fx=owner.effects.find(e=>e.id===target.effectId);
    if(!fx?.enabled||(target.param==='delayTime'&&normalizeEffectConfig(fx).params.tempoSync))return;
  }
  const lane=lanes.get(key);
  const value:Layers={target,base:automationBaseValue(owner,target,p.audioRouting),track:lane&&!lane.bypassed?lane:undefined,regions:[],routes:[]};
  layers.set(key,value);
  return value;
 }
 for(const t of p.tracks)for(const c of t.clips){
  if(c.aliasOf!==undefined)continue;
  for(const lane of c.automationLanes??[])if(!lane.bypassed&&lane.points.length&&lane.points[0]!.beat<c.lengthBeats)
   entry(lane.target)?.regions.push({start:c.startBeat,end:c.startBeat+c.lengthBeats,lane});
 }
 for(const r of p.modulationRoutes??[]) if(r.source.enabled&&r.source.depth>0) entry(r.target)?.routes.push(r);
 for(const l of layers.values())l.regions.sort((a,b)=>a.start-b.start);
 return layers;
}
export function layerSignature(p:Project,cutoffTrack?:string){
 const result=[];
 for(const [key,l] of layerIndex(p,{})){
   if(cutoffTrack!==undefined&&(l.target.type!=='track-filter-cutoff'||l.target.trackId!==cutoffTrack))continue;
   result.push([key,l.base,l.regions.map(r=>[r.start,r.end,r.lane.points.map(pt=>[pt.beat,pt.value,pt.interpolation,pt.interpolation==='linear'?pt.curve:null])]),
    l.routes.map(({id,source})=>[source.type==='lfo'&&source.waveform==='randomHold'?id:null,source])]);
 }
 return result.length?result:undefined;
}
export function dynamicCutoff(p:Project,trackId:string){
 return layerIndex(p,{}).get(automationTargetKey({type:'track-filter-cutoff',trackId}))?.routes.some(r=>r.source.type==='midi-cc')??false;
}
export class AutomationWriteLimitError extends Error {}
export function writeBudget(limit:number){
 if(!Number.isSafeInteger(limit)||limit<0)throw new RangeError('書き込み数の上限が正しくありません。');
 let remaining=limit;
 return (count=1)=>{
  remaining-=count;
  if(remaining<0)throw new AutomationWriteLimitError('音量や音色の変化が多すぎます。変調の速さや点の数を減らしてください。');
 };
}
export type AutomationBudget=ReturnType<typeof writeBudget>;
export function createAutomationResolver(project:Project,context:Context={}){
 const layers=layerIndex(project,context);
 const tempo=createProjectMusicalTime(project).tempo;
 const changes=project.tempoMap.slice(1).map(e=>e.beat);
 const tracks=new Map(project.tracks.map(t=>[t.id,t]));
 const lanes=layers.size?project.automationLanes.filter(l=>!layers.has(automationTargetKey(l.target))):project.automationLanes;
 // Planning only. Existing graph and tail code needs one upper bound per
 // active target. These lanes never enter Project or the curve evaluator.
 for(const [id,l] of layers){
  let max=l.base, min=l.base;
  for(const lane of [l.track,...l.regions.map(r=>r.lane)])for(const pt of lane?.points??[]){max=Math.max(max,pt.value);min=Math.min(min,pt.value);}
  const [lo,hi]=automationValueRange(l.target.type);
  for(const {source:s} of l.routes)max+=(hi-lo)*s.depth*(s.type==='midi-cc'?s.max:s.bipolar?.5:1);
  lanes.push({id,target:l.target,bypassed:false,points:[{id,beat:0,value:Math.min(max,hi) || min,interpolation:'hold'}]});
 }
 const targets=lanes.filter(l=>isAutomationReadEnabled(project.automationReadState,l,context.suspended)).map(l=>l.target);
 const defaultCC=context.midiCcSnapshot??[];
 function evaluate(l:Layers,beat:number,cc:MidiCcSnapshot,left=false){
  let v=(l.track&&laneAt(l.track,beat,left))??l.base;
  // Find the latest starting clip first, then fall back through overlaps.
  let low=0, high=l.regions.length;
  while(low<high){
   const mid=(low+high)>>>1;
   if(l.regions[mid]!.start<=beat) low=mid+1;
   else high=mid;
  }
  for(let i=low-1;i>=0;i--){
   const r=l.regions[i]!;
   if(left?beat<=r.start||beat>r.end:beat<r.start||beat>=r.end)continue;
   const value=laneAt(r.lane,beat-r.start,left);
   if(value!==undefined){v=value;break;}
  }
  const [min,max]=automationValueRange(l.target.type);
  for(const {id,source:s} of l.routes){
   const span=(max-min)*s.depth;
   if(s.type==='midi-cc'){
    const value=ccValue(s,cc);
    if(value!==undefined)v+=span*(s.min+(s.max-s.min)*value/127);
   }else{
    const q=s.phase+frequency(s)*(s.rateHz===undefined?beat:tempo.beatToSeconds(beat));
    v+=span*(wave(id,s,q,left)+(s.bipolar?0:1))/2;
   }
  }
  return Math.max(min,Math.min(max,v));
 }
 function valueAt(target:AutomationTarget,beat:number,cc=defaultCC){
  const l=layers.get(automationTargetKey(target));
  if(l)return evaluate(l,beat,cc);
  const owner=tracks.get(target.trackId);
  const base=owner?automationBaseValue(owner,target,project.audioRouting):0;
  const lane=automationLaneForTarget(lanes,target);
  return lane&&isAutomationReadEnabled(project.automationReadState,lane,context.suspended)?automationValueAt(lane,base,beat):base;
 }
 // Static knots are indexed once. Phase knots are generated lazily, one
 // successor per oscillator, even for a long offline render.
 const staticKnots=new Map<Layers,number[]>();
 function knots(l:Layers){
  const cached=staticKnots.get(l);
  if(cached)return cached;
  const set=new Set([0,project.lengthBeats,...changes]);
  function add(lane:AutomationLane,offset:number){
   const steps=automationCurveSteps(lane.points,changes.length);
   lane.points.forEach((pt,i)=>{
    set.add(offset+pt.beat);
    const next=lane.points[i+1];
    if(next&&isCurvedSegment(pt))for(let j=1;j<steps;j++)set.add(offset+pt.beat+(next.beat-pt.beat)*j/steps);
   });
  }
  if(l.track)add(l.track,0);
  for(const r of l.regions){set.add(r.start);set.add(r.end);add(r.lane,r.start);}
  const sorted=[...set].sort((a,b)=>a-b);
  staticKnots.set(l,sorted);
  return sorted;
 }
 function* segment(l:Layers,start:number,end:number,offset:number,cc:MidiCcSnapshot,includeEnd:boolean,reset:boolean):Generator<AutomationCommand>{
  const fixed=knots(l);
  let i=0, high=fixed.length;
  while(i<high){
   const mid=(i+high)>>>1;
   if(fixed[mid]!<=start+1e-10)i=mid+1;
   else high=mid;
  }
  let prev=fixed[i-1]??0;
  const oscillators=l.routes.flatMap(({source:s})=>{
   if(s.type!=='lfo')return [];
   const n=s.waveform==='square'?2:s.waveform==='randomHold'?1:16;
   const f=frequency(s);
   const hz=s.rateHz!==undefined;
   const at=(j:number)=>{
    const x=(j/n-s.phase)/f;
    return hz?tempo.secondsToBeat(x):x;
   };
   let j=Math.floor((s.phase+f*(hz?tempo.beatToSeconds(start):start))*n+1e-9);
   prev=Math.max(prev,at(j));
   return [{beat:at(++j),advance:()=>at(++j)}];
  });
  let first=true;
  while(prev<end){
   let next=fixed[i]??Infinity;
   for(const o of oscillators)next=Math.min(next,o.beat);
   if(!Number.isFinite(next))next=end;
   if(next<=prev+1e-11){
     if(fixed[i]!==undefined&&fixed[i]!<=prev+1e-11)i++;
     for(const o of oscillators)if(o.beat<=prev+1e-11)o.beat=o.advance();
     continue;
   }
   const a=evaluate(l,prev,cc), b=evaluate(l,next,cc,true);
   const edge=(x:number)=>x<=prev?a:x>=next?b:a+(b-a)*(tempo.beatToSeconds(x)-tempo.beatToSeconds(prev))/(tempo.beatToSeconds(next)-tempo.beatToSeconds(prev));
   if(first){yield {beat:start+offset,value:edge(start),interpolation:'hold'}; first=false;}
   const stop=Math.min(next,end);
   const right=evaluate(l,stop,cc);
   const jump=stop===next&&Math.abs(b-right)>1e-9;
   if(Math.abs(a-b)>1e-10){
    const close=jump||(reset&&stop===end)?stop-Math.min(1e-7,(stop-Math.max(prev,start))/2):stop;
    yield {beat:close+offset,value:edge(stop),interpolation:'linear'};
   }
   // Pin the end of a plateau so a subsequent ramp cannot begin early.
   if(!jump && next<end && Math.abs(a-b)<=1e-10)yield {beat:next+offset,value:b,interpolation:'hold'};
   if(jump&&(next<end||includeEnd))yield {beat:next+offset,value:right,interpolation:'hold'};
   if(next>=end)break;
   prev=next;
   if(fixed[i]!==undefined&&fixed[i]!<=next+1e-10)i++;
   for(const o of oscillators)if(o.beat<=next+1e-10)o.beat=o.advance();
  }
 }
 function* stream(target:AutomationTarget,w:Pick<AutomationScheduleWindow,'startBeat'|'endBeat'|'loop'|'includeEnd'>,cc=defaultCC):Generator<AutomationCommand>{
  if (!(w.endBeat > w.startBeat)) return;
  const l=layers.get(automationTargetKey(target));
  if(!l){
   const lane=automationLaneForTarget(lanes,target);
   if(lane&&isAutomationReadEnabled(project.automationReadState,lane,context.suspended))
    yield* automationCommandsInWindow(lane,automationBaseValue(tracks.get(target.trackId)!,target,project.audioRouting),w.startBeat,w.endBeat,w.loop,w.includeEnd,changes,tempo);
   return;
  }
  const loop=w.loop&&w.loop.endBeat>w.loop.startBeat?w.loop:null;
  if (!loop) {
   yield* segment(l,w.startBeat,w.endBeat,0,cc,w.includeEnd,false);
   return;
  }
  // Compute each boundary from the original locators. Rewrapping a rounded
  // boundary with % can land just before the end of the previous pass.
  const width=loop.endBeat-loop.startBeat;
  let {beat:start,passIndex}=automationLoopPosition(w.startBeat,loop);
  let cursor=w.startBeat;
  while(cursor<w.endBeat){
   const boundary=loop.endBeat+passIndex*width;
   const reset=boundary<=w.endBeat;
   const offset=cursor-start;
   const end=reset?loop.endBeat:w.endBeat-offset;
   yield* segment(l,start,end,offset,cc,!reset&&w.includeEnd,reset);
   if(!reset||boundary<=cursor)break;
   cursor=boundary;
   start=loop.startBeat;
   passIndex++;
  }
 }
 return {layers,lanes,targets,valueAt,stream,commandsInWindow:(...args:Parameters<typeof stream>)=>Array.from(stream(...args))};
}
const resolvers=new WeakMap<Project,ReturnType<typeof createAutomationResolver>>();
export function automationResolver(p:Project){
 let resolver=resolvers.get(p);
 if(!resolver){resolver=createAutomationResolver(p);resolvers.set(p,resolver);}
 return resolver;
}
const trackOnly=new WeakSet<Project>();
export function planningLanes(p:Project){
 if(trackOnly.has(p))return p.automationLanes;
 if(p.modulationRoutes?.length||p.tracks.some(t=>t.clips.some(c=>c.automationLanes?.length)))return automationResolver(p).lanes;
 trackOnly.add(p);
 return p.automationLanes;
}
