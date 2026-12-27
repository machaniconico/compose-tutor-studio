import * as model from '@cts/project-model';
import { useStore, type StoreState } from './store';

export function v15Busy(s: StoreState) {
  return s.projectOperationBusy || s.audioRecordingOperationId !== null || s.midiRecordingActive ||
    s.automationRecording.passActive || !!s.automationRecording.ownership || s.isProjectTransactionOpen();
}
function action<A extends unknown[], T extends { trackId:string }>(build:(p:model.Project,...args:A)=>model.V15Result<T>) {
  return (...args:A) => {
    const s = useStore.getState();
    const rejected = {ok:false,code:'commit-rejected',message:'録音やほかの編集を終えてから、もう一度お試しください。'} as const;
    if (v15Busy(s)) return rejected;
    const result = build(s.project,...args);
    if (!result.ok) return {ok:false as const, ...result.error};
    const { project,...details } = result;
    const current = () => {
      const state = useStore.getState();
      return state.project === s.project && state.saveState.activationId === s.saveState.activationId && !v15Busy(state);
    };
    if (!current()) return rejected;
    if (result.changed && (!s.applyProjectChange(p => p === s.project && current() ? project : p)
      || useStore.getState().project === s.project)) return rejected;
    return {...details, playbackStopped: result.changed && s.transport.phase !== 'stopped' && useStore.getState().transport.phase === 'stopped'};
  };
}
export const createTrackVersion = action(model.createTrackVersion);
export const switchTrackVersion = action(model.switchTrackVersion);
export const renameTrackVersion = action(model.renameTrackVersion);
export const removeTrackVersion = action(model.removeTrackVersion);
export const addRegionAutomationLane = action(model.addRegionAutomationLane);
export const addRegionAutomationPoint = action(model.addRegionAutomationPoint);
export const updateRegionAutomationPoint = action(model.updateRegionAutomationPoint);
export const removeRegionAutomationPoint = action(model.removeRegionAutomationPoint);
export const setRegionAutomationLaneBypassed = action(model.setRegionAutomationLaneBypassed);
export const removeRegionAutomationLane = action(model.removeRegionAutomationLane);
export const addModulationRoute = action(model.addModulationRoute);
export const updateModulationRoute = action(model.updateModulationRoute);
export const setModulationRouteEnabled = action(model.setModulationRouteEnabled);
export const removeModulationRoute = action(model.removeModulationRoute);
