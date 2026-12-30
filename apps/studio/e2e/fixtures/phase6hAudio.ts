/// <reference types="vite/client" />
import {renderProjectToWav,renderSelectedTrackToWav} from '../../src/audio/wav';
import {decodeProject} from '@cts/project-model';
async function measure(input:unknown){
 const decoded=decodeProject(input);
 if(!decoded.ok)throw Error(JSON.stringify(decoded.error));
 const project=decoded.project;
 const pcm=new Uint8Array(await (await fetch('/tone.wav')).arrayBuffer());
 const options={audioAssetResolver:{resolve:async()=>pcm},sampleRate:48000 as const,bitDepth:16 as const};
 async function render(range=false,selected=false){
 const lease=await (selected?renderSelectedTrackToWav(project,'track-audio',options):renderProjectToWav(project,{...options,
 ...(range?{range:{startBeat:.5,endBeat:1.75,startTick:240,endTick:840}}:{})}));
 try{return new Int16Array(await lease.blob.arrayBuffer(),44);}finally{lease.release();}
 }
 const whole=await render(),range=await render(true),selected=await render(false,true);
 function rms(data:Int16Array,offset:number){
 let sum=0;
 for(let i=offset;i<offset+8000;i++)sum+=data[i]!**2;
 return Math.sqrt(sum/8000);
 }
 let diff=0;
 for(let i=1000;i<54000;i++)diff=Math.max(diff,Math.abs(range[i]!-whole[i+24000]!));
 return {diff,ratios:[whole,selected].map(data=>rms(data,16000)/rms(data,64000))};
}
Object.assign(window,{measure});
