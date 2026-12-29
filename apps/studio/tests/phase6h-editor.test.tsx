// @vitest-environment jsdom
import {act,cleanup,fireEvent,render,screen,within} from '@testing-library/react';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {decodeProject,encodeProjectJson,type Project} from '@cts/project-model';
import {expectedV15,INST,track,route,alias,versions,type Wire} from '../../../packages/project-model/tests/acceptance/r3-3-fixtures';
import {useStore} from '../src/state/store';
import * as a from '../src/state/v15EditorActions';
import {AutomationLaneEditor} from '../src/features/automation/AutomationLaneEditor';
import {TrackInspector} from '../src/features/tracklist/TrackInspector';
import {MidiKeyboardControl} from '../src/features/tracklist/MidiKeyboardControl';
import {midiCcState} from '../src/audio/midiCcState';
import {readFileSync} from 'node:fs';
const baseV15=():Wire=>{
  const {tracks,chordTrack,sections,createdAt,updatedAt,...fields}=expectedV15(JSON.parse(readFileSync('../../packages/project-model/tests/fixtures/r3-2/base-v14.json','utf8')));
  return {...fields,schemaVersion:16,midiTakeFolders:[],expressionMaps:[],
    liveLoopGrid:{scenes:[],cells:[],defaultLaunchQuantize:'bar'},tracks,chordTrack,sections,createdAt,updatedAt};
};
const initial=useStore.getState();
const state=useStore.getState;
const target={type:'track-pan',trackId:INST} as const;
const source={type:'lfo',waveform:'sine',bipolar:true,enabled:true,phase:0,depth:.25,rateHz:1} as const;
function setup(p:Wire=baseV15()){
 p.id=initial.project.id;
 useStore.setState({project:p,past:[],future:[],editor:{...initial.editor,selectedTrackId:INST,selectedClipId:'clip-a'}});
}
beforeEach(()=>setup());
afterEach(()=>{cleanup();useStore.setState({...initial,saveState:{...state().saveState,activationId:initial.saveState.activationId}});vi.unstubAllGlobals();vi.restoreAllMocks();});
function once<T extends {ok:boolean}>(op:()=>T){
 const p=state().project;
 useStore.setState({past:[],future:[p]});
 const before=state().saveState.revision;
 const result=op();
 expect(result).toMatchObject({ok:true,changed:true});
 expect(state().past).toEqual([p]);
 expect(state().future).toEqual([]);
 expect(state().saveState.revision).toBe(before+1);
 const after=state().project;
 const encoded=encodeProjectJson(after);
 if(!encoded.ok)throw Error('not encodable');
 expect(decodeProject(JSON.parse(encoded.json))).toMatchObject({ok:true,project:after});
 state().undo();
 expect(state().project).toEqual({...p,updatedAt:expect.any(String)});
 state().redo();
 expect(state().project).toEqual({...after,updatedAt:expect.any(String)});
 if(!result.ok)throw Error('action rejected');
 return result as Extract<T,{ok:true}>;
}
it('S1 all 14 actions replace one revision and undo all related IDs',()=>{
 const version=once(()=>a.createTrackVersion(INST,'A')).versionId;
 once(()=>a.renameTrackVersion(INST,version,'B'));
 const second=once(()=>a.createTrackVersion(INST,'C')).versionId;
 const lane=once(()=>a.addRegionAutomationLane('clip-a',target)).laneId;
 const point=once(()=>a.addRegionAutomationPoint('clip-a',lane,{beat:0,value:.2,interpolation:'linear'})).pointId!;
 once(()=>a.updateRegionAutomationPoint('clip-a',lane,point,{beat:1,curve:.8}));
 once(()=>a.setRegionAutomationLaneBypassed('clip-a',lane,true));
 once(()=>a.removeRegionAutomationPoint('clip-a',lane,point));
 once(()=>a.removeRegionAutomationLane('clip-a',lane));
 const r=once(()=>a.addModulationRoute({target,source})).routeId;
 once(()=>a.updateModulationRoute(r,{source:{...source,depth:.7}}));
 once(()=>a.setModulationRouteEnabled(r,false));
 once(()=>a.removeModulationRoute(r));
 once(()=>a.switchTrackVersion(INST,version));
 expect(state().editor.selectedClipId).toBeNull();
 expect(state().editor.selectedTrackId).toBe(INST);
 once(()=>a.removeTrackVersion(INST,second));
});
it('S1 no-op, malformed input, stale activation, busy and rejected save preserve history',()=>{
 const result=a.createTrackVersion(INST,'A');
 if(!result.ok)throw Error(result.message);
 const before=state();
 expect(a.switchTrackVersion(INST,result.versionId)).toMatchObject({ok:true,changed:false});
 expect(a.createTrackVersion(INST,' ')).toMatchObject({ok:false,code:'invalid-name'});
 for(const flag of [{projectOperationBusy:true},{audioRecordingOperationId:1},{midiRecordingActive:true},{automationRecording:{...before.automationRecording,passActive:true}},{isProjectTransactionOpen:()=>true},{applyProjectChange:()=>false}]){
 useStore.setState({...before,...flag});
 expect(a.createTrackVersion(INST,'B')).toMatchObject({ok:false,code:'commit-rejected'});
 expect(state().past).toBe(before.past);expect(state().saveState.revision).toBe(before.saveState.revision);
 }
 useStore.setState(before);
 let n=0;
 expect(a.createTrackVersion(INST,'B',{idFactory:()=>{
 useStore.setState({saveState:{...before.saveState,activationId:'another'}});
 return 'new'+n++;
 }})).toMatchObject({ok:false,code:'commit-rejected'});
 expect(state().project).toBe(before.project);expect(state().past).toBe(before.past);expect(state().transport).toBe(before.transport);
});
const click=(name:string)=>fireEvent.click(screen.getByRole('button',{name}));
const change=(name:string,value:string)=>fireEvent.change(screen.getByLabelText(name),{target:{value}});
it('V-UI / M-UI save, switch, cancel, sync, CC, disable and remove',()=>{
 render(<TrackInspector/>);
 click('新しい版を保存');click('新しい版を保存');
 const first=state().project.trackVersions[0]!.versions[0]!;
 change('保存した版',first.id);click('版を切り替える');
 expect(state().past.length).toBe(3);
 click('版を削除');click('キャンセル');expect(state().past.length).toBe(3);
 fireEvent.click(screen.getByText('モジュレーション（LFO / MIDI CC）'));
 click('変調を追加');
 fireEvent.click(screen.getByLabelText('曲のテンポに同期'));fireEvent.click(within(document.querySelector<HTMLElement>('details.layer-controls')!).getByRole('button',{name:'適用'}));
 expect(state().project.modulationRoutes[0]?.source).toMatchObject({tempoSyncDivision:'1/4',depth:.25});
 change('動かし方','midi-cc');change('チャンネル','15');fireEvent.click(within(document.querySelector<HTMLElement>('details.layer-controls')!).getByRole('button',{name:'適用'}));
 expect(state().project.modulationRoutes[0]?.source).toMatchObject({type:'midi-cc',channel:15});
 fireEvent.click(screen.getByLabelText('有効'));click('変調を削除');
 expect(state().project.modulationRoutes).toHaveLength(0);expect(state().past.length).toBe(8);
});
it('R-UI point, cancel, undo, redo, selection and alias',()=>{
 render(<AutomationLaneEditor/>);
 change('編集する範囲','region');click('レーンを追加');click('点を追加');
 const dot=document.querySelector('.region-curve button') as HTMLButtonElement;
 dot.setPointerCapture=vi.fn();
 fireEvent.pointerDown(dot);fireEvent.pointerMove(dot);fireEvent.pointerCancel(dot);fireEvent.pointerUp(dot);
 expect(state().past.length).toBe(2);
 click('元に戻す');expect(document.querySelector('.region-curve button')).toBeNull();
 click('やり直す');expect(document.querySelector('.region-curve button')).toBeTruthy();
 act(()=>state().selectClip(null));
 expect(screen.getByText('タイムラインでクリップを選んでください')).toBeTruthy();
 const p=baseV15();const t=track(p,INST);t.clips.push(alias('link',t.clips[0]));
 act(()=>{setup(p);state().selectClip('link')});
 expect(screen.getByText(/リンク元のクリップ/)).toBeTruthy();
});
it('V-UI / M-UI caps and recording explain disabled controls',()=>{
 const p=baseV15();
 const set=versions(INST,'a');
 set.versions=Array.from({length:16},(_,i)=>({id:'v'+i,name:'v'+i,clips:[]}));
 set.activeVersionId='v0';p.trackVersions=[set];
 p.modulationRoutes=Array.from({length:256},(_,i)=>route('r'+i));
 setup(p);render(<TrackInspector/>);
 fireEvent.click(screen.getByText('モジュレーション（LFO / MIDI CC）'));
 for(const name of ['新しい版を保存','変調を追加'])expect(screen.getByRole<HTMLButtonElement>('button',{name}).disabled).toBe(true);
 act(()=>useStore.setState({midiRecordingActive:true}));
 expect(screen.getAllByText(/録音やほかの編集/).length).toBeGreaterThan(0);
});
it('M-UI distributes Web MIDI input without committing the project',async()=>{
 const input=Object.assign(new EventTarget(),{id:'a',name:'Keys',state:'connected'});
 const access=Object.assign(new EventTarget(),{inputs:new Map([['a',input]])});
 const request=vi.fn(async()=>access);
 vi.stubGlobal('navigator',Object.assign(Object.create(navigator),{requestMIDIAccess:request}));
 render(<MidiKeyboardControl/>);
 click('MIDI');await act(async()=>{click('MIDI キーボードを使う')});
 const before=state();
 input.dispatchEvent(Object.assign(new Event('midimessage'),{data:Uint8Array.from([0xb3,7,127])}));
 expect(midiCcState.snapshot()).toMatchObject([{channel:3,ccNumber:7,value7Bit:127}]);
 expect(state().project).toBe(before.project);
 act(()=>{access.inputs.clear();access.dispatchEvent(new Event('statechange'))});
 expect(midiCcState.snapshot()).toEqual([]);
});

it('clearing the region curve removes it on Apply and undo restores it',()=>{
 render(<AutomationLaneEditor/>);
 change('編集する範囲','region');
 click('レーンを追加');
 const curve='曲がり具合（−1〜1）';
 change(curve,'0.8');
 click('点を追加');
 const edited=()=>track(state().project,INST).clips[0].automationLanes[0].points[0];
 expect(edited().curve).toBe(.8);
 change(curve,'');
 click('適用');
 expect(edited()).not.toHaveProperty('curve');
 click('元に戻す');
 expect(edited().curve).toBe(.8);
});
