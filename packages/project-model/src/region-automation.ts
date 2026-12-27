import type { Project, ModulationTarget, AutomationTarget, AutomationPoint } from './types';
import type { AddAutomationPointInput, UpdateAutomationPointPatch } from './automation-mutations';
import { automationTargetKey, automationValueRange, isSupportedAutomationTarget } from './automation-targets';
import { MAX_REGION_LANES_PER_CLIP, MAX_REGION_POINTS_PER_LANE } from './limits';
import { edit, reject, type IdOptions } from './v15-mutation';

import type { RegionAutomationLane } from './types';
import { makeId } from './ids';

export const REGION_TRIM_MESSAGE = 'このクリップには音量などを変える設定があるため、左端を切り取れません。';
export const REGION_SPLIT_MESSAGE = '音量などを変える設定があるクリップは分割できません。別のクリップを選んでください。';

export function cloneRegionLanes(lanes: RegionAutomationLane[], trackId: string, ids?: ReadonlyMap<string, string>): RegionAutomationLane[] {
  return lanes.map(lane => {
    const target = { ...lane.target, trackId };
    if (target.type === 'track-send-level') target.sendId = ids?.get(target.sendId) ?? target.sendId;
    if (target.type === 'track-insert-param') target.effectId = ids?.get(target.effectId) ?? target.effectId;
    return {
      ...lane, id: makeId('region'), target,
      points: lane.points.map(point => ({ ...point, id: makeId('point') })),
    };
  });
}

type PointInput = Omit<AddAutomationPointInput,'target'>;
type Patch = Omit<UpdateAutomationPointPatch,'curve'> & { curve?: number | null };
type Action = { kind: 'add'; target: ModulationTarget } | { kind: 'remove' }
  | { kind: 'bypass'; bypassed: boolean } | { kind: 'insert'; input: PointInput }
  | { kind: 'update'; id: string; patch: Patch } | { kind: 'delete'; id: string };
type Details = { trackId: string; clipId: string; laneId: string; pointId?: string };

function change(p: Project, clipId: string, id: string | undefined, a: Action, ids?: IdOptions) {
  return edit<Details>(p, ids, next => {
    const track = p.tracks.find(t => t.clips.some(c => c.id === clipId)) ?? reject('clip-not-found','クリップを選び直してください。');
    const clip = track.clips.find(c => c.id === clipId)!;
    if (clip.aliasOf !== undefined || clip.type === 'automation') reject('ineligible-clip','リンク元を選んでください。');
    const lanes = [...(clip.automationLanes ?? [])];
    const laneId = id ?? next('region');
    const details: Details = { trackId: track.id, clipId, laneId };
    if (a.kind === 'add') {
      const t = a.target;
      if (!isSupportedAutomationTarget(p,t) || (t as AutomationTarget).type === 'tempo' || t.trackId !== track.id)
        reject('invalid-target','このトラックの対象を選んでください。');
      if (lanes.some(l => automationTargetKey(l.target) === automationTargetKey(t))) reject('duplicate-target','このレーンは追加済みです。');
      if (lanes.length >= MAX_REGION_LANES_PER_CLIP) reject('lane-limit','レーンは64本までです。');
      lanes.push({ id: laneId, target: {...t}, bypassed:false, points:[] });
    } else {
      const i = lanes.findIndex(l => l.id === laneId);
      const lane = lanes[i] ?? reject('lane-not-found','レーンを選び直してください。');
      if (a.kind === 'remove') lanes.splice(i,1);
      else if (a.kind === 'bypass') {
        if (typeof a.bypassed !== 'boolean') reject('invalid-bypassed','反映の設定を確認してください。');
        if (lane.bypassed === a.bypassed) return [p,details];
        lanes[i] = {...lane,bypassed:a.bypassed};
      } else {
        const points = [...lane.points];
        const old = a.kind === 'insert' ? undefined : points.find(pt => pt.id === a.id);
        if (!old && a.kind !== 'insert') reject('point-not-found','点を選び直してください。');
        if (old) points.splice(points.indexOf(old),1);
        details.pointId = old?.id ?? next('point');
        if (a.kind !== 'delete') {
          if (points.length >= MAX_REGION_POINTS_PER_LANE) reject('point-limit','点は1024個までです。');
          const data = a.kind === 'insert' ? a.input : { ...old!, ...a.patch };
          const { beat,value,interpolation,curve } = data;
          const [min,max] = automationValueRange(lane.target.type);
          if (!Number.isFinite(beat) || beat < 0 || beat > clip.lengthBeats) reject('invalid-beat','クリップ内の拍を指定してください。');
          if (points.some(pt => pt.beat === beat)) reject('point-beat-conflict','この拍にはすでに点があります。');
          if (!Number.isFinite(value) || value < min || value > max) reject('invalid-value','値を範囲内にしてください。');
          if (interpolation !== 'hold' && interpolation !== 'linear') reject('invalid-interpolation','点のつなぎ方を選んでください。');
          if ((curve === null && a.kind === 'insert') || (curve != null && (!Number.isFinite(curve) || Math.abs(curve)>1)))
            reject('invalid-curve','曲がり具合は−1〜1で指定してください。');
          const point: AutomationPoint = { id:details.pointId, beat,value,interpolation,...(curve == null ? {} : {curve}) };
          if (old && old.beat === beat && old.value === value && old.interpolation === interpolation && old.curve === point.curve) return [p,details];
          points.push(point);
          points.sort((x,y) => x.beat-y.beat);
        }
        lanes[i] = {...lane,points};
      }
    }
    const updated: typeof clip = {...clip,automationLanes:lanes};
    if (!lanes.length) delete updated.automationLanes;
    if (updated.type === 'midi') updated.notes ??= [];
    const clips = track.clips.map(c => c === clip ? updated : c);
    return [{...p,tracks:p.tracks.map(t => t === track ? {...t,clips} : t)}, details];
  });
}
export const addRegionAutomationLane = (p: Project,c: string,target: ModulationTarget,ids?: IdOptions) => change(p,c,undefined,{kind:'add',target},ids);
export const removeRegionAutomationLane = (p: Project,c: string,l: string) => change(p,c,l,{kind:'remove'});
export const setRegionAutomationLaneBypassed = (p: Project,c: string,l: string,bypassed: boolean) => change(p,c,l,{kind:'bypass',bypassed});
export const addRegionAutomationPoint = (p: Project,c: string,l: string,input: PointInput,ids?: IdOptions) => change(p,c,l,{kind:'insert',input},ids);
export const removeRegionAutomationPoint = (p: Project,c: string,l: string,id: string) => change(p,c,l,{kind:'delete',id});
export const updateRegionAutomationPoint = (p: Project,c: string,l: string,id: string,patch: Patch) => change(p,c,l,{kind:'update',id,patch});
