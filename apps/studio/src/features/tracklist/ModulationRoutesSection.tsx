import {useRef,useState} from 'react';
import {automationTargetKey,type Track,type ModulationRoute,type LfoSource,type ModulationSource} from '@cts/project-model';
import {useStore} from '../../state/store';
import * as actions from '../../state/v15EditorActions';
import {busyMessage,layerTargets,TargetPicker,useFeedback} from '../automation/LayerControls';
import {automationTargetLabel} from '../automation/automationLanePresentation';

const initial:LfoSource={type:'lfo',waveform:'sine',depth:.25,phase:0,rateHz:1,bipolar:false,enabled:true};
export function ModulationRoutesSection({track}:{track:Track}){
 const p=useStore(s=>s.project);
 const busy=useStore(actions.v15Busy);
 const [selected,select]=useState('');
 const [key,setKey]=useState('');
 const {report,notice}=useFeedback();
 const add=useRef<HTMLButtonElement>(null);
 const targets=layerTargets(p,track.id);
 const routes=p.modulationRoutes.filter(r=>r.target.trackId===track.id);
 const route=routes.find(r=>r.id===selected)??routes[0];
 const target=targets.find(t=>automationTargetKey(t)===key)??targets[0];
 if(!target)return null;
 const full=p.modulationRoutes.length>=256;
 return <details className="layer-controls">
 <summary>モジュレーション（LFO / MIDI CC）</summary>
 {!routes.length&&<p>音量や音色を周期的に動かせます。</p>}
 <fieldset disabled={busy}>
 <label>追加する対象<select value={automationTargetKey(target)} onChange={e=>setKey(e.currentTarget.value)}>
 {targets.map(t=><option key={automationTargetKey(t)} value={automationTargetKey(t)}>{automationTargetLabel(p,t)}</option>)}
 </select></label>
 <button ref={add} type="button" disabled={full} onClick={()=>{
 const r=actions.addModulationRoute({target,source:initial});
 if(r.ok)select(r.routeId);
 report(r,'変調を追加しました。');
 }}>変調を追加</button>
 {full&&<p>曲全体で256個までです。不要な変調を削除してください。</p>}
 {route&&<>
 <label>編集する変調<select value={route.id} onChange={e=>select(e.currentTarget.value)}>
 {routes.map((r,i)=><option key={r.id} value={r.id}>{i+1}. {automationTargetLabel(p,r.target)}（{r.source.type==='lfo'?'LFO':'MIDI CC'}）</option>)}
 </select></label>
 <label><input type="checkbox" checked={route.source.enabled} onChange={e=>report(actions.setModulationRouteEnabled(route.id,e.currentTarget.checked),'有効の設定を変更しました。')}/>有効</label>
 <RouteForm key={JSON.stringify(route)} route={route} report={report}/>
 <button type="button" onClick={()=>{
 if(report(actions.removeModulationRoute(route.id),'変調を削除しました。'))requestAnimationFrame(()=>add.current?.focus());
 }}>変調を削除</button>
 </>}
 </fieldset>
 {busy&&<p>{busyMessage}</p>}{notice}
 </details>
}

function RouteForm({route,report}:{route:ModulationRoute;report:ReturnType<typeof useFeedback>['report']}){
 const project=useStore(s=>s.project);
 const targets=layerTargets(project,route.target.trackId);
 const [key,choose]=useState(automationTargetKey(route.target));
 const target=targets.find(t=>automationTargetKey(t)===key)??route.target;
 const s=route.source;
 const [kind,setKind]=useState(s.type);
 const [sync,setSync]=useState(s.type==='lfo'&&!!s.tempoSyncDivision);
 const lfo=s.type==='lfo'?s:initial;
 const midi=s.type==='midi-cc'?s:undefined;
 const [invalid,mark]=useState(false);
 return <form onSubmit={e=>{
 e.preventDefault();
 const form=new FormData(e.currentTarget);
 const num=(key:string)=>Number(form.get(key));
 const common={depth:num('depth')/100,enabled:s.enabled};
 const source:ModulationSource=kind==='lfo'?{
 ...common,type:'lfo',phase:num('phase'),bipolar:form.has('bipolar'),waveform:form.get('wave') as LfoSource['waveform'],
 ...(sync?{tempoSyncDivision:form.get('division') as NonNullable<LfoSource['tempoSyncDivision']>}:{rateHz:num('hz')})
 }:{...common,type:'midi-cc',channel:form.get('channel')==='any'?'any':num('channel'),ccNumber:num('cc'),min:num('min')/100,max:num('max')/100};
 if(source.type==='midi-cc'&&source.min>source.max){mark(true);return;}
 mark(false); report(actions.updateModulationRoute(route.id,{target,source}),'変調を適用しました。');
 }}>
 <TargetPicker {...{project,targets,target}} onChange={choose}/>
 <label>動かし方<select value={kind} onChange={e=>setKind(e.currentTarget.value as typeof kind)}><option value="lfo">周期的に動かす（LFO）</option><option value="midi-cc">MIDI CC</option></select></label>
 {kind==='lfo'?<>
 <label>波形<select name="wave" defaultValue={lfo.waveform}>
 {Object.entries({sine:'正弦波',triangle:'三角波',saw:'のこぎり波',square:'矩形波',randomHold:'ランダム'}).map(([value,label])=><option key={value} value={value}>{label}</option>)}
 </select></label>
 <label><input type="checkbox" checked={sync} onChange={e=>setSync(e.currentTarget.checked)}/>曲のテンポに同期</label>
 {sync?<label>速さ<select name="division" defaultValue={lfo.tempoSyncDivision??'1/4'}>{[1,2,4,8,16,32,64].map(n=><option key={n}>1/{n}</option>)}</select></label>:
 <label>速さ（Hz）<input name="hz" type="number" required min=".01" max="20" step="any" defaultValue={lfo.rateHz??1}/></label>}
 <details><summary>詳細設定</summary>
 <label>位相（0〜1）<input required name="phase" type="number" min="0" max="1" step="any" defaultValue={lfo.phase}/></label>
 <label><input type="checkbox" name="bipolar" defaultChecked={lfo.bipolar}/>上下に動かす</label>
 </details>
 </>:<>
 <p>未接続の場合はトラック一覧の「MIDI キーボードを使う」から接続してください。</p>
 <label>CC 番号<input required type="number" name="cc" min="0" max="127" defaultValue={midi?.ccNumber??1}/></label>
 <label>チャンネル<select name="channel" defaultValue={midi?.channel??'any'}><option value="any">すべて</option>{Array.from({length:16},(_,i)=><option key={i} value={i}>{i+1}</option>)}</select></label>
 <label>最小（%）<input required aria-invalid={invalid} aria-describedby={invalid?'cc-range':undefined} type="number" name="min" min="0" max="100" step="any" defaultValue={(midi?.min??0)*100}/></label>
 <label>最大（%）<input required type="number" name="max" min="0" max="100" step="any" defaultValue={(midi?.max??1)*100}/></label>
 {invalid&&<p role="status" id="cc-range">最小は最大以下にしてください。</p>}
 </>}
 <label>深さ（%）<input name="depth" required type="number" min="0" max="100" step="any" defaultValue={s.depth*100}/></label>
 <button>適用</button>
 </form>
}
