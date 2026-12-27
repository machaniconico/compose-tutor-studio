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
