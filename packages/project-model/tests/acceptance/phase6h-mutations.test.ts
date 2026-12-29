import { expect,it } from 'vitest';
import * as m from '../../src';
import { baseV15,meaningfulV15,richV14,track,INST,AUDIO,DRUM,route as fixtureRoute,lfo,midiCc,region,point,versions,resolvedStoredProject,totalItemsProject,midiClip,note,type Wire } from './r3-3-fixtures';
function currentProject({ tracks, chordTrack, sections, createdAt, updatedAt, ...fields }: Wire): Wire {
  return { ...fields, schemaVersion: 16, midiTakeFolders: [], expressionMaps: [], liveLoopGrid: { scenes: [], cells: [], defaultLaunchQuantize: 'bar' },
    tracks, chordTrack, sections, createdAt, updatedAt };
}

const route=(id:string,source:Wire=lfo()):Wire=>fixtureRoute(id,source);
function ok<T>(r:m.V15Result<T>){
  if(!r.ok) throw Error(JSON.stringify(r.error));
  expect(m.encodeProjectJson(r.project).ok).toBe(true);
  return r;
}
function freeze(p:Wire) {
  if(p && typeof p === 'object') { Object.values(p).forEach(freeze); Object.freeze(p); }
  return p;
}
const error=(code:string)=>({ok:false,error:{code}});
it.each([INST,DRUM,AUDIO])('D1 restores working IDs and content for %s',id=>{
 const p=freeze(currentProject(meaningfulV15(richV14())));
 const a=ok(m.createTrackVersion(p,id,' A '));
 expect(track(a.project,id).clips).toBe(track(p,id).clips);
 const b=ok(m.createTrackVersion(a.project,id,'A'));
 const edited=structuredClone(b.project);
 const work=track(edited,id).clips;
 work[0].startBeat=1;
 if(id===DRUM)work[0].drumEvents[0].probability=.5;
 const back=ok(m.switchTrackVersion(edited,id,a.versionId));
 const saved=track(back.project,id).clips;
 expect(saved[0].id).not.toBe(work[0].id);
 if(id===INST) expect(saved[1].aliasOf).toBe(saved[0].id);
 const restored=ok(m.switchTrackVersion(back.project,id,b.versionId));
 expect(track(restored.project,id).clips).toEqual(work);
 expect(track(restored.project,id).clips[0]).not.toBe(work[0]);
 if(id===DRUM){
 const hits=(c:Wire)=>Array.from({length:16},(_,i)=>m.resolveDrumOccurrence(m.createDrumScheduleEvent(id,c.id,c,c.drumEvents[0],1,16,4),i));
 expect(hits(track(restored.project,id).clips[0])).toEqual(hits(work[0]));
 }
 expect(m.decodeProject(restored.project)).toMatchObject({ok:true,project:restored.project});
});
it('D2 limits, atomic allocation and deletion order',()=>{
 let p=freeze(currentProject(baseV15()));
 for(const name of [' ','\ud800','x'.repeat(4097)]) expect(m.createTrackVersion(p,INST,name)).toMatchObject(error('invalid-name'));
 let i=0;
 expect(m.createTrackVersion(p,INST,'a',{idFactory:()=>{if(i++)throw Error();return 'a'}})).toMatchObject(error('id-factory-failed'));
 for(let j=0;j<16;j++) p=ok(m.createTrackVersion(p,INST,'x'.repeat(4096))).project;
 expect(m.createTrackVersion(p,INST,'x')).toMatchObject(error('version-limit'));
 const vs=p.trackVersions[0].versions;
 expect(m.addModulationRoute(p,route('x'),{idFactory:()=>vs[0].clips[0].id})).toMatchObject(error('duplicate-id'));
 p=ok(m.removeTrackVersion(p,INST,vs[0].id)).project;
 const last=ok(m.removeTrackVersion(p,INST,vs[15].id));
 expect(last.activeVersionId).toBe(vs[14].id);
 p=ok(m.switchTrackVersion(last.project,INST,vs[2].id)).project;
 expect(ok(m.removeTrackVersion(p,INST,vs[2].id)).activeVersionId).toBe(vs[3].id);
 p=currentProject(baseV15());
 for(let j=0;j<127;j++){
 const id='eligible'+j;
 p.tracks.push({...track(p,'track-inst-b'),id});
 p.audioRouting.outputs.push({sourceTrackId:id,destination:{type:'master'}});
 p.trackVersions.push(versions(id,'v'+j));
 }
 p=ok(m.createTrackVersion(p,INST,'a')).project;
 expect(m.createTrackVersion(p,AUDIO,'b')).toMatchObject(error('version-set-limit'));
 const removed=ok(m.removeTrackVersion(p,INST,p.trackVersions[127].activeVersionId));
 expect(removed.activeVersionId).toBeNull();
 expect(removed.project.tracks).toBe(p.tracks);
});
it('D2 independent budgets',()=>{
 const full=currentProject(totalItemsProject());
 full.modulationRoutes=[];
 expect(m.addModulationRoute(ok(m.addModulationRoute(full,route('r'))).project,route('s'))).toMatchObject(error('project-limit'));
 const p=currentProject(resolvedStoredProject());
 const clips=p.trackVersions[0].versions[0].clips;
 clips.pop();
 track(p,INST).clips=[{...midiClip('new'),notes:Array.from({length:100},(_,i)=>note('n'+i))}];
 const exact=ok(m.createTrackVersion(p,INST,'a'));
 expect(m.preflightScheduleEventBudget(exact.project,{projection:'resolved-stored',limit:200000})).toMatchObject({eventCount:200000});
 clips[0].notes.length=199;
 track(p,INST).clips[0].notes=Array.from({length:600},(_,i)=>note('n'+i));
 expect(m.createTrackVersion(p,INST,'b')).toMatchObject(error('schedule-budget'));
});
it('D3 local beat boundaries, conflicts and cleanup',()=>{
 const p=currentProject(baseV15());
 track(p,INST).clips=[midiClip('c')];
 delete track(p,INST).clips[0].notes;
 const lane=ok(m.addRegionAutomationLane(p,'c',{type:'track-pan',trackId:INST}));
 const id=lane.laneId;
 expect(track(lane.project,INST).clips[0].notes).toEqual([]);
 const add=(p:m.Project,b:number,v=0)=>m.addRegionAutomationPoint(p,'c',id,{beat:b,value:v,interpolation:'linear'});
 const end=ok(add(lane.project,4));
 const start=ok(add(end.project,0));
 for(const b of [-.001,4.001,NaN])expect(add(start.project,b)).toMatchObject(error('invalid-beat'));
 expect(add(start.project,1,1.01)).toMatchObject(error('invalid-value'));
 expect(add(start.project,4)).toMatchObject(error('point-beat-conflict'));
 const updated=ok(m.updateRegionAutomationPoint(start.project,'c',id,start.pointId!,{beat:2,curve:1}));
 const one=ok(m.removeRegionAutomationPoint(updated.project,'c',id,start.pointId!));
 const zero=ok(m.removeRegionAutomationPoint(one.project,'c',id,end.pointId!));
 expect(track(zero.project,INST).clips[0].automationLanes[0].points).toEqual([]);
 expect(track(ok(m.removeRegionAutomationLane(zero.project,'c',id)).project,INST).clips[0]).not.toHaveProperty('automationLanes');
 const dense=structuredClone(zero.project);
 track(dense,INST).clips[0].automationLanes[0].points=Array.from({length:1024},(_,i)=>point('p'+i,i/1024));
 expect(add(dense,3)).toMatchObject(error('point-limit'));
 expect(m.addRegionAutomationLane(currentProject(meaningfulV15(richV14())),'legacy-alias',region('r').target as Wire)).toMatchObject(error('ineligible-clip'));
 expect(m.addRegionAutomationLane(p,'c',{type:'track-insert-param',trackId:INST,effectId:'fx-3',param:'lowGain'})).toMatchObject(error('invalid-target'));
});
it('D4 validates disabled sources and replaces union branches in place',()=>{
 const p=currentProject(baseV15());
 p.modulationRoutes=Array.from({length:255},(_,i)=>route('r'+i));
 const {project,routeId}=ok(m.addModulationRoute(p,route('last',{...lfo(),rateHz:.01})));
 expect(m.addModulationRoute(project,route('x'))).toMatchObject(error('route-limit'));
 const change=(source:Wire)=>m.updateModulationRoute(project,routeId,{source});
 for(const bad of [{...lfo(),tempoSyncDivision:'1/4'}, ...[{ccNumber:128},{channel:16},{ccNumber:1.2},{min:.6,max:.5}].map(x=>({...midiCc(),...x}))])
 expect(change({...bad,enabled:false})).toMatchObject(error('invalid-source'));
 const hz=ok(change({...lfo(),rateHz:20}));
 const {rateHz,...rest}=lfo();
 const sync=ok(m.updateModulationRoute(hz.project,routeId,{source:{...rest,tempoSyncDivision:'1/4'} as Wire}));
 const cc={...midiCc(),ccNumber:127,channel:15};
 const last=ok(m.updateModulationRoute(sync.project,routeId,{source:cc as Wire}));
 expect(last.project.modulationRoutes[255]).toMatchObject({id:routeId});
 expect(last.project.modulationRoutes[255]!.source).toEqual(cc);
});

it('rejects malformed updates without dispatching an add or removal',()=>{
 const p=currentProject(baseV15());
 const cc=route('cc',midiCc());
 p.modulationRoutes=[cc];
 freeze(p);
 for(const patch of [null,undefined,0,false,'',[]])
   expect(m.updateModulationRoute(p,'cc',patch as Wire)).toMatchObject(error('invalid-source'));
 for(const id of [undefined,null,1,'missing'])
   expect(m.updateModulationRoute(p,id as Wire,cc)).toMatchObject(error('route-not-found'));
 expect(p.modulationRoutes).toEqual([cc]);
});

it('validates damaged projects before looking up routes, clips or versions',()=>{
 for(const modulationRoutes of [{},null,[null]]){
   const p={...currentProject(baseV15()),modulationRoutes};
   expect(m.setModulationRouteEnabled(p,'cc',true)).toMatchObject(error('invalid-project'));
   expect(m.updateModulationRoute(p,'cc',{})).toMatchObject(error('invalid-project'));
   expect(m.removeModulationRoute(p,'cc')).toMatchObject(error('invalid-project'));
   expect(m.addModulationRoute(p,route('x'))).toMatchObject(error('invalid-project'));
   expect(m.createTrackVersion(p,INST,'A')).toMatchObject(error('invalid-project'));
   expect(m.addRegionAutomationLane(p,'clip-a',route('x').target)).toMatchObject(error('invalid-project'));
 }
});
