import {useState,useRef,type PointerEvent} from 'react';
import {automationTargetKey,type Track,type Clip,type RegionAutomationLane,type AutomationPoint} from '@cts/project-model';
import {automationBaseValue} from '../../audio/automation';
import {useStore} from '../../state/store';
import * as actions from '../../state/v15EditorActions';
import {busyMessage,layerTargets,TargetPicker,useFeedback} from './LayerControls';
import {automationBeatFromClientX,automationValueFromClientY,automationValueToDisplay,automationDisplayValueToModel,automationTargetPresentation,automationCurveSegmentsToSvgPaths,buildAutomationCurveSegments,automationValueToY,formatAutomationValue} from './automationLanePresentation';

export function RegionAutomationEditor(){
 const project=useStore(s=>s.project);
 const activation=useStore(s=>s.saveState.activationId);
 const selected=useStore(s=>s.editor.selectedClipId);
 const track=project.tracks.find(t=>t.clips.some(c=>c.id===selected));
 const clip=track?.clips.find(c=>c.id===selected);
 if(!clip||!track)return <p>タイムラインでクリップを選んでください</p>;
 if(clip.aliasOf!==undefined)return <p>リンク元のクリップを選ぶか、リンクを解除すると編集できます</p>;
 if(clip.type==='automation')return <p>音符、ドラム、音声のクリップを選んでください。</p>;
 return <ClipEditor key={JSON.stringify([activation,clip.id])} {...{track,clip}}/>;
}

function ClipEditor({track,clip}:{track:Track;clip:Clip}){
 const project=useStore(s=>s.project);
 const busy=useStore(actions.v15Busy);
 const [key,choose]=useState('');
 const {report,notice}=useFeedback();
 const targets=layerTargets(project,track.id);
 const target=targets.find(t=>automationTargetKey(t)===key)??targets[0];
 const add=useRef<HTMLButtonElement>(null);
 if(!target)return <p>このクリップに設定できる対象がありません。</p>;
 const lane=clip.automationLanes?.find(l=>automationTargetKey(l.target)===automationTargetKey(target));
 const full=(clip.automationLanes?.length??0)>=64;
 const read=project.automationReadState;
 const asset=project.audioAssets.find(a=>a.id===clip.audioAssetId);
 const name=asset?.availability==='ready'?asset.originalName:track.name+' のクリップ '+(track.clips.indexOf(clip)+1);
 return <section className="automation-lane layer-controls">
 <h3>{name}（{clip.lengthBeats}拍）</h3>
 {(!read.globalEnabled||read.disabledTrackIds.includes(track.id))&&<p>変更を再生に反映するにはトラックの Read をオンにしてください。</p>}
 <fieldset disabled={busy}>
 <TargetPicker {...{project,targets,target}} onChange={choose}/>
 {!lane?<>
 <button type="button" ref={add} disabled={full} onClick={()=>report(actions.addRegionAutomationLane(clip.id,target),'レーンを追加しました。')}>レーンを追加</button>
 {full&&<p>レーンは64本までです。</p>}
 </>:<>
 <label><input type="checkbox" checked={!lane.bypassed} onChange={e=>report(actions.setRegionAutomationLaneBypassed(clip.id,lane.id,!e.currentTarget.checked),'反映の設定を変更しました。')}/>再生と書き出しに反映</label>
 <Points key={lane.id} {...{lane,clip,report}} base={automationBaseValue(track,target,project.audioRouting)}/>
 <button type="button" onClick={()=>{
 if(report(actions.removeRegionAutomationLane(clip.id,lane.id),'レーンを削除しました。')) requestAnimationFrame(()=>add.current?.focus());
 }}>レーンを削除</button>
 </>}
 </fieldset>
 {busy&&<p>{busyMessage}</p>}{notice}
 <div className="track-management__actions">
 <button type="button" disabled={busy||!useStore.getState().canUndo()} onClick={()=>useStore.getState().undo()}>元に戻す</button>
 <button type="button" disabled={busy||!useStore.getState().canRedo()} onClick={()=>useStore.getState().redo()}>やり直す</button>
 </div>
 </section>
}
function Points({lane,clip,base,report}:{lane:RegionAutomationLane;clip:Clip;base:number;report:ReturnType<typeof useFeedback>['report']}){
 const beat=useStore(s=>s.transport.positionBeat)-clip.startBeat;
 const [id,select]=useState('');
 const point=lane.points.find(p=>p.id===id);
 const [preview,show]=useState<AutomationPoint>();
 const [error,mark]=useState(false);
 const drag=useRef<AutomationPoint|undefined>(undefined);
 const create=useRef<HTMLButtonElement>(null);
 const kind=lane.target.type;
 const info=automationTargetPresentation(kind,false);
 const full=lane.points.length>=1024;
 const length=clip.lengthBeats;
 const points=preview?lane.points.map(p=>p.id===preview.id?preview:p):lane.points;
 const paths=automationCurveSegmentsToSvgPaths(buildAutomationCurveSegments(points,base,length),{targetType:kind,width:600,height:160,lengthBeats:length});
 function move(e:PointerEvent<HTMLButtonElement>){
 if(!drag.current)return;
 const rect=e.currentTarget.parentElement!.getBoundingClientRect();
 show({...drag.current,beat:automationBeatFromClientX(e.clientX,rect.left,rect.width,length),value:automationValueFromClientY(e.clientY,rect.top,rect.height,kind)});
 }
 function cancel(){drag.current=undefined;show(undefined);}
 function commit(input:Omit<AutomationPoint,'id'>,update=false){
 const r=update&&point?actions.updateRegionAutomationPoint(clip.id,lane.id,point.id,{...input,curve:input.curve??null}):actions.addRegionAutomationPoint(clip.id,lane.id,input);
 mark(!r.ok&&r.code==='point-beat-conflict');
 if(r.ok)select(r.pointId??'');
 report(r,update?'点を更新しました。':'点を追加しました。');
 }
 return <>
 {!points.length&&<p>拍と値を入力して点を追加してください。</p>}
 <div className="region-curve">
 <svg viewBox="0 0 600 160" preserveAspectRatio="none" aria-hidden="true">{paths.map(p=><path key={p.interpolation} d={p.d}/>)}</svg>
 {points.map(p=><button type="button" key={p.id} aria-pressed={p.id===id} aria-label={p.beat+'拍 '+formatAutomationValue(p.value,kind)}
 style={{left:100*p.beat/length+'%',top:automationValueToY(p.value,kind,160)/1.6+'%'}}
 onClick={()=>select(p.id)} onPointerDown={e=>{drag.current=p;e.currentTarget.setPointerCapture(e.pointerId);e.currentTarget.focus();select(p.id)}}
 onPointerMove={move} onPointerCancel={cancel} onKeyDown={e=>{if(e.key==='Escape')cancel()}}
 onPointerUp={()=>{if(preview&&drag.current)commit(preview,true);cancel()}}/>)}
 </div>
 <label>編集する点<select value={point?.id??''} onChange={e=>{mark(false);select(e.currentTarget.value)}}>
 <option value="">新しい点</option>
 {lane.points.map(p=><option key={p.id} value={p.id}>{p.beat}拍　{formatAutomationValue(p.value,kind)}</option>)}
 </select></label>
 <form key={JSON.stringify(point??null)} onSubmit={e=>{
 e.preventDefault();
 const data=new FormData(e.currentTarget);
 const curve=data.get('curve');
 commit({beat:Number(data.get('beat')),value:automationDisplayValueToModel(Number(data.get('value')),kind),interpolation:data.get('interpolation')==='hold'?'hold':'linear',...(curve===''?{}:{curve:Number(curve)})},!!point);
 }}>
 <label>クリップ先頭からの拍<input required type="number" min="0" max={length} step="any" name="beat" defaultValue={point?.beat??0} aria-invalid={error} aria-describedby={error?'beat-conflict':undefined}/></label>
 {error&&<p id="beat-conflict">別の拍を選んでください。</p>}
 <label>{info.displayLabel}<input required type="number" step="any" min={info.displayMin} max={info.displayMax} name="value" defaultValue={automationValueToDisplay(point?.value??base,kind)}/></label>
 <label>点のつなぎ方<select name="interpolation" defaultValue={point?.interpolation??'linear'}><option value="linear">なめらかに変える</option><option value="hold">次の点まで保つ</option></select></label>
 <label>曲がり具合（−1〜1）<input name="curve" type="number" step="any" min="-1" max="1" defaultValue={point?.curve??0}/></label>
 {point?<><button>適用</button>
 <button type="button" onClick={()=>{
 if(report(actions.removeRegionAutomationPoint(clip.id,lane.id,point.id),'点を削除しました。')){select('');requestAnimationFrame(()=>create.current?.focus());}
 }}>点を削除</button>
 <button type="button" disabled={full} onClick={()=>select('')}>新しい点を入力</button></>:<button ref={create} disabled={full}>点を追加</button>}
 </form>
 <button type="button" disabled={full||beat<0||beat>=length} onClick={()=>commit({beat,value:base,interpolation:'linear'})}>再生位置に点を追加</button>
 {full&&<p>点は1024個までです。</p>}
 </>
}
