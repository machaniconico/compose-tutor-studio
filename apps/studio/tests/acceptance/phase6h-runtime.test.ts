import {afterEach,expect,it,vi} from 'vitest';
import {addRegionAutomationLane,type ModulationTarget,type Project} from '@cts/project-model';
import {baseV15,track,INST,MASTER,AUDIO,point,region,lfo,midiCc,route,sendTarget,insert,type Wire} from '../../../../packages/project-model/tests/acceptance/r3-3-fixtures';
import {createAutomationResolver,randomUnit,writeBudget,masterControls,insertLanes} from '../../src/audio/automation';
import {createProjectMusicalTime} from '../../src/audio/musicalTime';
import {computeTrackFreezeKey} from '../../src/audio/trackFreeze';
import {midiCcState} from '../../src/audio/midiCcState';
import {resolveRoutingSendLevels} from '../../src/audio/graph';
import {getReservedHeavyAudioResourceBytes} from '../../src/audio/audioResourceReservation';
import {getAudioEngine} from '../../src/audio/engine';
import {initAudioBridge} from '../../src/audio/playback';
import {renderProjectToWav,renderSelectedTrackToWav} from '../../src/audio/wav';
import {hasPlaybackTopologyChanged,useStore} from '../../src/state/store';
import {setModulationRouteEnabled} from '../../src/state/v15EditorActions';
import {installRecordingContext,liveContext,wavBytes} from './phase6h-context';

const volume={type:'track-volume',trackId:INST} as const;
const filter={...volume,type:'track-filter-cutoff'} as const;
const synced=(waveform:string,phase=0)=>({type:'lfo',tempoSyncDivision:'1/4',phase,waveform,enabled:true,bipolar:true,depth:.5});
function project():Wire{
 const p=baseV15();
 track(p,AUDIO).clips=[];
 p.audioAssets=[];p.automationLanes=[];
  const {tracks,chordTrack,sections,createdAt,updatedAt,...fields}=p;
  return {...fields,schemaVersion:16,midiTakeFolders:[],expressionMaps:[],
    liveLoopGrid:{scenes:[],cells:[],defaultLaunchQuantize:'bar'},tracks,chordTrack,sections,createdAt,updatedAt};
}
function resolver(p:Project){return createAutomationResolver(p);}
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllGlobals();midiCcState.clear();});

it('A1 latest applicable region wins until the end, including terminal ramps',()=>{
 const p=project(),t=track(p,INST);
 t.volume=.8;
 p.automationLanes=[region('track',volume,[point('base',0,1,'hold')])];
 const c=t.clips[0];
 Object.assign(c,{startBeat:2,lengthBeats:4,loop:true,automationLanes:[region('main',volume,[point('a',1,.4),point('b',4,1)])]});
 const values=(p:Project)=>[1.99,2,3,4.5,6].map(b=>resolver(p).valueAt(volume,b));
 expect(values(p)).toEqual([1,1,.4,.7,1]);
 const overlap={...c,startBeat:4,id:'ov',automationLanes:[region('other',volume,[point('x',0,.2)])]};
 t.clips=[overlap,c,{...overlap,id:'second',automationLanes:[region('second',volume,[point('z',0,.3)])]}];
 expect(values(p)[3]).toBe(.3);
 t.clips[2].automationLanes[0].bypassed=true;
 expect(values(p)[3]).toBe(.2);
 t.clips=[c,{...overlap,aliasOf:c.id}];
 expect(values(p)[3]).toBe(.7);
 for(const read of [{globalEnabled:false,disabledTrackIds:[]},{globalEnabled:true,disabledTrackIds:[INST]}]){
 p.automationReadState=read;
 expect(values(p)).toEqual(Array(5).fill(.8));
 }
});
it('A2 CC zero, latest channel, removal and one final clamp',()=>{
 const p=project();
 const cc:Wire={...midiCc(),min:.25,max:.75,depth:.5,ccNumber:7};
 p.modulationRoutes=[route('cc',cc)];
 const value=()=>resolver(p).valueAt(volume,0,midiCcState.snapshot());
 expect(value()).toBe(1);
 midiCcState.receive('a',1,7,0);
 expect(value()).toBe(1.25);
 midiCcState.receive('b',2,7,127);
 expect(value()).toBe(1.75);
 cc.channel=1;
 expect(value()).toBe(1.25);
 cc.channel='any';
 midiCcState.clear('b');
 expect(value()).toBe(1.25);
 midiCcState.clear('a');
 expect(value()).toBe(1);
 track(p,INST).clips[0].automationLanes=[region('l',volume,[point('x',0,1.8)])];
 p.modulationRoutes.push(route('pos',synced('square')));
 expect(value()).toBe(2);
 p.modulationRoutes.push(route('neg',synced('square',.5)));
 expect(value()).toBeCloseTo(1.8);
});
it('A3 phases, deterministic cycles, tempo ramps, loops and window cuts',()=>{
 expect(randomUnit('route-random',0)).toBe(.7939977585338056);
 expect(randomUnit('route-random',1)).toBe(.21955340821295977);
 const p=project();
 for(const [wave,samples] of Object.entries({sine:[0,1,0,-1],triangle:[-1,0,1,0],square:[1,1,-1,-1],saw:[-1,-.5,0,.5],randomHold:Array(4).fill(randomUnit('route-random',0)*2-1)})){
 p.modulationRoutes=[route('route-random',synced(wave))];
 const r=resolver(p);
 samples.forEach((v,i)=>expect(r.valueAt(volume,i/4)).toBeCloseTo(1+v/2,9));
 }
 p.modulationRoutes=[route('fast',{...synced('sine'),tempoSyncDivision:'1/64'})];
 expect(resolver(p).valueAt(volume,1/64)).toBeCloseTo(1.5);
 p.tempoMap=[{id:'one',beat:0,bpm:120,curve:'linear'},{id:'two',beat:6,bpm:60}];
 p.modulationRoutes=[route('hz',{...lfo(),rateHz:1.2}),route('other',synced('triangle'))];
 const r=resolver(p);
 const time=createProjectMusicalTime(p).tempo.beatToSeconds;
 expect(r.valueAt(volume,2)).toBeCloseTo(.5+.5*Math.sin(2*Math.PI*time(2)*1.2));
 const commands=(startBeat:number,endBeat:number)=>r.commandsInWindow(volume,{startBeat,endBeat,loop:{startBeat:2,endBeat:6},includeEnd:false});
 const all=commands(0,11);
 for(const beat of [6,10])expect(all.find(c=>c.beat===beat)?.value).toBeCloseTo(r.valueAt(volume,2));
 const split=3.317;
 const a=all.filter(c=>c.beat<split).pop()!,b=all.find(c=>c.beat>split)!;
 const v=a.value+(b.value-a.value)*(time(split)-time(a.beat))/(time(b.beat)-time(a.beat));
 expect(commands(split,4)[0]!.value).toBeCloseTo(v,8);
 expect(commands(0,split).at(-1)!.value).toBeCloseTo(v,8);
});
it('A4 plans zero-gain sends, rack and master writers without track lanes',()=>{
 const p=project();
 const t=track(p,INST);
 const send=p.audioRouting.sends[0];
 send.gain=0;
 t.effects=[{type:'reverb',enabled:true,id:'verb',params:{}},{type:'delay',enabled:true,id:'d',params:{tempoSync:1}}];
 p.modulationRoutes=[sendTarget,insert(INST,'verb','decay'),insert(INST,'d','delayTime'),{type:'master-pan',trackId:MASTER}].map((target,i)=>route('r'+i,lfo(),target));
 expect(resolveRoutingSendLevels(p).get(send.id)?.canOpen).toBe(true);
 expect(masterControls(p).pan).toBe(true);
 expect(insertLanes(p,t).get('verb')?.has('decay')).toBe(true);
 expect(insertLanes(p,t).has('d')).toBe(false);
 const off=structuredClone(p);
 off.audioRouting.sends[0].enabled=false;
 track(off,INST).effects[0].enabled=false;
 expect(resolveRoutingSendLevels(off).get(send.id)?.canOpen).toBe(false);
 expect(insertLanes(off,track(off,INST)).size).toBe(0);
});
it('A4 live, full and selected renders share fixed CC, with live cancellation',async()=>{
 const initial=useStore.getState();
 const p=project();p.id=initial.project.id;
 track(p,INST).pan=-.5;
 const pan={type:'track-pan',trackId:INST};
 p.modulationRoutes=[route('cc',{...midiCc(),depth:.25},pan),route('filter',synced('sine'),filter)];
 const log:string[]=[];
 const ctx=liveContext(log);
 const dispose=initAudioBridge();
 useStore.setState({project:p});
 try{
 midiCcState.receive('a',0,1,127);
 useStore.getState().play();
 await vi.waitFor(()=>expect(useStore.getState().transport.phase).toBe('playing'));
 const state=useStore.getState();
 const writes=(a:string[])=>a.filter(e=>e.includes('pan')&&e.includes('setValueAtTime'));
 expect(writes(log).length).toBeGreaterThan(0);
 const snapshot=midiCcState.snapshot();
 log.length=0;
 midiCcState.receive('a',0,1,0);
 await Promise.resolve();
 expect(log.some(e=>e.includes('cancelAndHoldAtTime'))).toBe(true);
 expect(writes(log).some(e=>e.includes('[-0.5,'))).toBe(true);
 expect(useStore.getState().transport.playbackRequestId).toBe(state.transport.playbackRequestId);
 expect(useStore.getState().saveState.revision).toBe(state.saveState.revision);
 expect(ctx.state).toBe('running');
 for(const selected of [false,true]){
 const render=async(fixed:boolean)=>{
 const events:string[]=[];
 installRecordingContext(events);
 const options={respectMixRouting:true,midiCcSnapshot:fixed?snapshot:undefined};
 await wavBytes(selected?renderSelectedTrackToWav(p,INST,options):renderProjectToWav(p,options));
 expect(events.some(e=>e.includes('detune')&&e.includes('linearRampToValueAtTime'))).toBe(true);
 return writes(events);
 };
 const fixed=await render(true),plain=await render(false);
 const node=plain.find(e=>e.includes('[-0.5,0]'))!.split('.setValue')[0]!;
 expect(fixed.filter(e=>e.startsWith(node+'.'))).toEqual([node+'.setValueAtTime([-0.5,0])',node+'.setValueAtTime([0,0])']);
 expect(plain.filter(e=>e.startsWith(node+'.'))).toEqual([node+'.setValueAtTime([-0.5,0])']);
 }
 expect(setModulationRouteEnabled('cc',false)).toMatchObject({ok:true,playbackStopped:true});
 expect(useStore.getState().transport.phase).toBe('stopped');
 }finally{useStore.getState().stop();dispose();useStore.setState(initial);}
});
it('A6 filters inactive metadata and separates baked and dynamic cutoff',()=>{
 const p=project();
 const key=computeTrackFreezeKey(p,INST);
 function withRoute(target:ModulationTarget,source:Wire){return {...p,modulationRoutes:[route('r',source,target)]};}
 for(const s of [{...lfo(),enabled:false},{...lfo(),depth:0}])expect(hasPlaybackTopologyChanged(p,withRoute(volume,s))).toBe(false);
 expect(hasPlaybackTopologyChanged(p,withRoute(volume,lfo()))).toBe(true);
 expect(computeTrackFreezeKey(withRoute(volume,lfo()),INST)).toBe(key);
 expect(computeTrackFreezeKey(withRoute(filter,lfo()),INST)).not.toBe(key);
 expect(computeTrackFreezeKey(withRoute(filter,midiCc()),INST)).toBeNull();
});
it('A7 write budget rejects partial WAV and releases reservations',async()=>{
 const spend=writeBudget(2);spend(2);expect(()=>spend()).toThrow();
 const p=project();
 p.modulationRoutes=[route('a',synced('triangle'),filter),route('b',lfo(),filter)];
 installRecordingContext([]);
 const before=getReservedHeavyAudioResourceBytes();
 await expect(renderProjectToWav(p,{automationWriteLimit:1})).rejects.toThrow();
 expect(getReservedHeavyAudioResourceBytes()).toBe(before);
});

import {decayToSeconds} from '../../src/audio/effects';
import * as automation from '../../src/audio/automation';
import {stopRuntimePlaybackForProjectTopologyChange} from '../../src/audio/playback';
import {createTrackVersion,switchTrackVersion,updateRegionAutomationPoint} from '../../src/state/v15EditorActions';

it('A4 live and both WAV paths write the same first canonical knots on all shared writers',async()=>{
 const p=project(),initial=useStore.getState();
 p.id=initial.project.id;
 const t=track(p,INST);
 t.effects=[{id:'verb',type:'reverb',enabled:true,params:{wet:.4,decay:.3}}];
 p.audioRouting.sends[0].gain=0;
 const targets=[{type:'track-pan',trackId:INST},sendTarget,insert(INST,'verb','decay'),filter];
 const values=[.633,.367,.255,.123];
 t.clips[0].automationLanes=targets.map((target,i)=>region('r'+i,target,[point('start'+i,0,values[i]),point('end'+i,.1,values[i]!+.04)]));
 p.modulationRoutes=[route('master',{...synced('square'),depth:.413},{type:'master-pan',trackId:MASTER})];
 function check(log:string[]){
 expect(log).toContain('prepared');
 const writes=log.flatMap(line=>{
 const match=line.match(/\.(setValueAtTime|linearRampToValueAtTime)\((\[.*\])\)$/);
 if(!match)return [];
 const [value,time]=JSON.parse(match[2]!) as [number,number];
 return [{kind:match[1],value,time}];
 });
 const anchor=writes.find(x=>Math.abs(x.value-.413)<1e-7)!.time;
 for(const delta of [0,.04]){
 for(const value of [.633+delta,.367+delta,decayToSeconds(.255+delta),(.123+delta)*1200]){
 const hit=writes.find(x=>Math.abs(x.value-value)<1e-7);
 expect(hit,String(value)).toBeDefined();
 expect(hit!.kind).toBe(delta?'linearRampToValueAtTime':'setValueAtTime');
 expect(Math.abs(hit!.time-anchor-(delta?.05:0))).toBeLessThan(1/48000);
 }
 }
 }
 const live:string[]=[];liveContext(live);
 const dispose=initAudioBridge();
 useStore.setState({project:p});
 try{
 useStore.getState().play();
 await vi.waitFor(()=>expect(useStore.getState().transport.phase).toBe('playing'));
 check(live);
 for(const selected of [false,true]){
 const log:string[]=[];
 installRecordingContext(log);
 await wavBytes(selected?renderSelectedTrackToWav(p,INST,{respectMixRouting:true}):renderProjectToWav(p));
 check(log);
 }
 }finally{useStore.getState().stop();dispose();useStore.setState(initial);}
});

it.each(['starting','playing'] as const)('A6 one invalidation for switching, region, undo, redo and drain in %s',phase=>{
 const initial=useStore.getState();
 const p=project();p.id=initial.project.id;
 track(p,INST).clips[0].automationLanes=[region('lane',volume,[point('p')])];
 useStore.setState({project:p,past:[],future:[]});
 const state=useStore.getState;
 let request=initial.transport.playbackRequestId;
 const start=()=>useStore.setState({transport:{...initial.transport,phase,playbackRequestId:request}});
 try{
 start();
 const a=createTrackVersion(INST,'A');
 if(!a.ok)throw Error(a.message);
 expect(createTrackVersion(INST,'B')).toMatchObject({playbackStopped:false});
 expect(state().transport.playbackRequestId).toBe(request);
 for(const op of [()=>updateRegionAutomationPoint('clip-a','lane','p',{value:.33}),()=>switchTrackVersion(INST,a.versionId),()=>state().undo(),()=>state().redo()]){
 start();
 const before=state().project;
 op();
 expect(state().transport).toMatchObject({phase:'stopped',playbackRequestId:++request});
 const stop=vi.fn();
 expect(stopRuntimePlaybackForProjectTopologyChange(before,state().project,stop)).toBe(true);
 expect(stop).toHaveBeenCalledTimes(1);
 }
 }finally{useStore.setState({...initial,saveState:state().saveState});}
});
it('A7 live overflow leaves no running session and the project remains editable',async()=>{
 const initial=useStore.getState();
 const p=project();p.id=initial.project.id;
 p.modulationRoutes=[route('a',synced('sine'),filter),route('b',synced('triangle'),filter)];
 const notes=track(p,INST).clips[0].notes;
 notes.push({...notes[0],id:'another',pitch:65});
 const budget=automation.writeBudget;
 vi.spyOn(automation,'writeBudget').mockImplementation(()=>budget(2));
 liveContext([]);
 const dispose=initAudioBridge();
 useStore.setState({project:p});
 try{
 useStore.getState().play();
 await vi.waitFor(()=>expect(useStore.getState().transport).toMatchObject({phase:'stopped',audioIssue:'audio-resource-limit'}));
 expect(useStore.getState().project).toBe(p);
 expect(createTrackVersion(INST,'after')).toMatchObject({ok:true});
 }finally{useStore.getState().stop();dispose();useStore.setState(initial);}
});


it('restarts randomHold with a hold at the third fractional loop boundary',()=>{
 const p=project();
 p.modulationRoutes=[route('cc',{...synced('randomHold'),bipolar:false})];
 const r=resolver(p);
 const commands=r.commandsInWindow(volume,{startBeat:3.5,endBeat:3.8,loop:{startBeat:0,endBeat:1.2},includeEnd:false});
 expect(commands[0]!.value).toBeCloseTo(1.280993,6);
 const reset=commands.find(c=>Math.abs(c.beat-3.6)<1e-10);
 expect(reset).toMatchObject({interpolation:'hold',value:r.valueAt(volume,0)});
 expect(reset!.value).toBeCloseTo(1.705458,6);
 expect(r.commandsInWindow(volume,{startBeat:3.6,endBeat:3.6,loop:null,includeEnd:true})).toEqual([]);
});

it('keeps the terminal region release when CC disconnects in the final lookahead',async()=>{
 const initial=useStore.getState();
 const p=project();p.id=initial.project.id;
 const t=track(p,INST);
 t.volume=1;
 Object.assign(t.clips[0],{lengthBeats:16,automationLanes:[region('lane',volume,[point('level',0,.25,'hold')])]});
 p.modulationRoutes=[route('cc',midiCc())];
 const log:string[]=[];
 const ctx=liveContext(log);
 vi.spyOn(getAudioEngine(),'now').mockImplementation(()=>ctx.currentTime);
 const dispose=initAudioBridge();
 useStore.setState({project:p});
 try{
   midiCcState.receive('input',0,1,32);
   useStore.getState().play();
   await vi.waitFor(()=>expect(useStore.getState().transport.phase).toBe('playing'));
   Object.assign(ctx,{currentTime:7.95});
   log.length=0;
   midiCcState.clear('input');
   await Promise.resolve();
   const node=log.find(e=>e.endsWith('.setValueAtTime([0.25,7.95])'))?.split('.setValue')[0];
   expect(node).toBeDefined();
   expect(log).toContain(node+'.cancelAndHoldAtTime([7.95])');
   expect(log).toContain(node+'.setValueAtTime([1,8])');
   const wav:string[]=[];
   installRecordingContext(wav);
   await wavBytes(renderProjectToWav(p,{respectMixRouting:true}));
   const offline=wav.find(e=>e.endsWith('.setValueAtTime([0.25,0])'))?.split('.setValue')[0];
   expect(offline).toBeDefined();
   expect(wav).toContain(offline+'.setValueAtTime([1,8])');
 }finally{useStore.getState().stop();dispose();useStore.setState(initial);}
});

it('keeps the freeze key when an empty region lane fills in missing MIDI notes',()=>{
 const p=project();
 delete track(p,INST).clips[0].notes;
 const key=computeTrackFreezeKey(p,INST);
 expect(key).not.toBeNull();
 const result=addRegionAutomationLane(p,'clip-a',volume);
 if(!result.ok)throw Error(JSON.stringify(result.error));
 expect(computeTrackFreezeKey(result.project,INST)).toBe(key);
});
