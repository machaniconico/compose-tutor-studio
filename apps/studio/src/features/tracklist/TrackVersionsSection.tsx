import {useRef,useState} from 'react';
import type {Track} from '@cts/project-model';
import {useStore} from '../../state/store';
import * as actions from '../../state/v15EditorActions';
import {busyMessage,useFeedback} from '../automation/LayerControls';
import {Dialog} from '../common/Dialog';

export function TrackVersionsSection({track}:{track:Track}){
 const sets=useStore(s=>s.project.trackVersions);
 const busy=useStore(actions.v15Busy);
 const set=sets.find(s=>s.trackId===track.id);
 const versions=set?.versions??[];
 const [selected,select]=useState('');
 const [confirm,ask]=useState<string>();
 const [invalid,mark]=useState('');
 const add=useRef<HTMLButtonElement>(null);
 const picker=useRef<HTMLSelectElement>(null);
 const {report,notice,id}=useFeedback();
 const version=versions.find(v=>v.id===selected)??versions.find(v=>v.id===set?.activeVersionId);
 const active=version?.id===set?.activeVersionId;
 const index=versions.findIndex(v=>v===version);
 const dest=versions[index+1]??versions[index-1];
 let n=1;
 while(versions.some(v=>v.name==='バージョン '+n)) n++;
 const full=versions.length>=16||(!set&&sets.length>=128);
 return <section className="layer-controls" aria-label="トラックバージョン">
 <strong>トラックバージョン　{versions.length} / 16</strong>
 {!version&&<p>今のクリップを版として保存できます</p>}
 <fieldset disabled={busy}>
 <form key={n} onSubmit={e=>{
 e.preventDefault();
 const result=actions.createTrackVersion(track.id,String(new FormData(e.currentTarget).get('name')));
 mark(result.ok?'':'add');
 if(result.ok)select(result.versionId);
 report(result,'新しい版を保存しました。');
 }}>
 <label>新しい版の名前<input name="name" defaultValue={'バージョン '+n} aria-invalid={invalid==='add'} aria-describedby={invalid==='add'?id:undefined} disabled={full}/></label>
 <button ref={add} disabled={full}>新しい版を保存</button>
 </form>
 {full&&<p>{set?'16版まで保存できます。不要な版を削除してください。':'保存できるのは128トラックまでです。'}</p>}
 {version&&<>
 <label>保存した版<select ref={picker} value={version.id} onChange={e=>select(e.currentTarget.value)}>
 {versions.map((v,i)=><option key={v.id} value={v.id}>{i+1}. {v.name}{set?.activeVersionId===v.id?'（編集中）':''}</option>)}
 </select></label>
 <button type="button" disabled={active} onClick={()=>report(actions.switchTrackVersion(track.id,version.id),'版を切り替えました。')}>版を切り替える</button>
 <form key={JSON.stringify([version.id,version.name])} onSubmit={e=>{
 e.preventDefault();
 const r=actions.renameTrackVersion(track.id,version.id,String(new FormData(e.currentTarget).get('name')));
 mark(r.ok?'':'rename'); report(r,'名前を変更しました。');
 }}>
 <label>版名<input name="name" defaultValue={version.name} aria-invalid={invalid==='rename'} aria-describedby={invalid==='rename'?id:undefined}/></label>
 <button>名前を変更</button>
 </form>
 <button type="button" onClick={()=>ask(version.id)}>版を削除</button>
 </>}
 </fieldset>
 {busy&&<p>{busyMessage}</p>}
 {notice}
 {version&&confirm===version.id&&<Dialog title="版を削除" onClose={()=>ask(undefined)}>
 <p>「{version.name}」を削除します。{!dest?'今のクリップは残ります。':active?'「'+dest.name+'」に切り替わり、今の版の未保存の編集は消えます。':'編集中の版は変わりません。'}</p>
 <div className="track-management__actions">
 <button type="button" data-modal-initial-focus onClick={()=>ask(undefined)}>キャンセル</button>
 <button type="button" disabled={busy} onClick={()=>{
 const result=actions.removeTrackVersion(track.id,version.id);
 ask(undefined);
 if(report(result,'版を削除しました。')){select(dest?.id??'');requestAnimationFrame(()=>(picker.current??add.current)?.focus());}
 }}>版を削除</button></div>
 </Dialog>}
 </section>
}
