import {useId,useState} from 'react';
import {automationTargetsForTrack,automationTargetKey,type ModulationTarget,type Project} from '@cts/project-model';
import {automationTargetLabel} from './automationLanePresentation';

export const busyMessage='録音やほかの編集が終わると操作できます。';
export function layerTargets(project:Project,id:string){
 return automationTargetsForTrack(project,id).filter((t):t is ModulationTarget=>t.type!=='tempo');
}
export function TargetPicker({project,targets,target,onChange}:{project:Project;targets:ModulationTarget[];target:ModulationTarget;onChange:(key:string)=>void}){
 return <label>対象<select value={automationTargetKey(target)} onChange={e=>onChange(e.currentTarget.value)}>
 {targets.map(t=><option key={automationTargetKey(t)} value={automationTargetKey(t)}>{automationTargetLabel(project,t)}</option>)}
 </select></label>;
}
type Result={ok:true;playbackStopped:boolean;changed:boolean}|{ok:false;message:string};
export function useFeedback(){
 const id=useId();
 const [message,set]=useState('');
 const report=(r:Result,success:string)=>{
 set(!r.ok?r.message:!r.changed?'変更はありません。':success+(r.playbackStopped?' 再生を停止しました。':''));
 return r.ok;
 };
 return {report,id,notice:message?<p id={id} role="status">{message}</p>:null};
}
