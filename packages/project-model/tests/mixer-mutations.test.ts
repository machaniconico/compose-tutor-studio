import { expect, it } from 'vitest';
import {
  addTrack, addVcaGroup, assignTrackToVca, createDefaultProject, createVcaGroup, decodeProjectJson,
  encodeProjectJson, reconcileMixerReferences, removeTrack, removeVcaGroup, setSidechainRoute,
  setTrackFreezeRecord, updateVcaGroup, type Project,
} from '../src';

const base = take(addTrack(createDefaultProject(), "instrument"));
const [a, b, c] = base.tracks.filter(t => t.type === 'instrument' || t.type === 'drum').map(t => t.id) as [string,string,string];
const master = base.tracks.find(t => t.type === 'master')!.id;
const route = { id: 'route', sourceTrackId: a, enabled: false, amount: 1, attackSeconds: .002, releaseSeconds: .6 };
const digest = 'a'.repeat(64);
function take(r: { ok: true; project: Project } | { ok: false }) {
  if (!r.ok) throw Error(JSON.stringify(r));
  return r.project;
}

it('moves membership atomically and cleans references on removal and conversion', () => {
  const x = createVcaGroup('X'), y = createVcaGroup('Y');
  let p = take(addVcaGroup(take(addVcaGroup(base,x)),y));
  for (const id of [master,'missing']) {
    expect(assignTrackToVca(p,id,x.id).ok).toBe(false);
    expect(setSidechainRoute(p,id,route).ok).toBe(false);
    expect(setTrackFreezeRecord(p,id,digest).ok).toBe(false);
  }
  p = take(assignTrackToVca(take(assignTrackToVca(p,a,x.id)),a,y.id));
  expect(p.vcaGroups.map(g => g.memberTrackIds)).toEqual([[],[a]]);
  expect(take(assignTrackToVca(p,a,y.id))).toBe(p);
  expect(take(removeVcaGroup(p,y.id)).vcaGroups).toEqual([x]);
  p = take(setTrackFreezeRecord(take(setSidechainRoute(p,b,route)),a,digest));
  expect(take(setTrackFreezeRecord(p,a,digest))).toBe(p);
  const encoded = encodeProjectJson(p);
  if (!encoded.ok) throw Error('encode');
  expect(decodeProjectJson(encoded.json)).toMatchObject({ok:true,project:p});
  for (const cleaned of [take(removeTrack(p,a)), reconcileMixerReferences({...p,tracks:p.tracks.map(t=>t.id===a?{...t,type:'master'}:t)})]) {
    expect(cleaned).toMatchObject({sidechains:[],trackFreezes:[],vcaGroups:[x,y]});
  }
});

it('checks global ids, finite values and cycles through disabled edges', () => {
  const g = createVcaGroup('G');
  const p = take(addVcaGroup(base,g));
  expect(addVcaGroup(p,{...g,id:a}).ok).toBe(false);
  expect(setSidechainRoute(p,b,{...route,id:g.id}).ok).toBe(false);
  for (const gain of [NaN,Infinity,-1,2.01]) expect(updateVcaGroup(p,g.id,{gain}).ok).toBe(false);
  for (const patch of [{amount:NaN},{amount:1.1},{attackSeconds:.001},{attackSeconds:.051},{releaseSeconds:.029},{releaseSeconds:Infinity}])
    expect(setSidechainRoute(p,b,{...route,...patch}).ok).toBe(false);
  for (const key of [digest.toUpperCase(),'x'.repeat(64),'']) expect(setTrackFreezeRecord(p,a,key).ok).toBe(false);
  expect(setSidechainRoute(p,a,route).ok).toBe(false);
  const chain = take(setSidechainRoute(take(setSidechainRoute(p,b,route)),c,{...route,id:'second',sourceTrackId:b}));
  expect(setSidechainRoute(chain,a,{...route,id:'third',sourceTrackId:c})).toEqual({ok:false,code:'sidechain-cycle'});
  expect(take(setSidechainRoute(chain,b,route))).toBe(chain);
  expect(take(setSidechainRoute(chain,c,route)).sidechains[1]?.id).toBe('second');
});

it('accepts replacement at capacity but refuses additional entries', () => {
  let p = {...base, tracks: Array.from({length:130},(_,i)=>({...base.tracks.find(t=>t.id===a)!,id:String(i)}))};
  for (let i=0;i<128;i++) {
    if (i<32) p=take(addVcaGroup(p,createVcaGroup(String(i))));
    p=take(setSidechainRoute(p,String(i),{...route,id:'s'+i,sourceTrackId:'129'}));
    p=take(setTrackFreezeRecord(p,String(i),digest));
  }
  expect(addVcaGroup(p,createVcaGroup('33')).ok).toBe(false);
  for (const id of ['0','128']) {
    expect(setSidechainRoute(p,id,{...route,sourceTrackId:'129',amount:0}).ok).toBe(id==='0');
    expect(setTrackFreezeRecord(p,id,'b'.repeat(64)).ok).toBe(id==='0');
  }
});
