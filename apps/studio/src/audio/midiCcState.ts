import type { MidiCcSource } from '@cts/project-model';

// Oldest first. Keeping input identity allows unplugging one device to reveal
// the most recent value from the other devices on the same channel.
export type MidiCcSnapshot = readonly Readonly<{channel:number;ccNumber:number;value7Bit:number}>[];
export function copyMidiCc(snapshot:MidiCcSnapshot=[]):MidiCcSnapshot {
  return snapshot.map(({channel,ccNumber,value7Bit})=>{
    if(![channel,ccNumber,value7Bit].every(n=>Number.isInteger(n)&&n>=0&&n<=127)||channel>15)
      throw new RangeError('MIDI CC のチャンネルと値を確認してください。');
    return {channel,ccNumber,value7Bit};
  });
}
export function ccValue(source:MidiCcSource,snapshot:MidiCcSnapshot) {
  for(let i=snapshot.length-1;i>=0;i--){
    const entry=snapshot[i]!;
    if(source.ccNumber===entry.ccNumber && (source.channel==='any'||source.channel===entry.channel)) return entry.value7Bit;
  }
}
const values=new Map<string,MidiCcSnapshot[number]&{inputId:string}>();
const listeners=new Set<(numbers:ReadonlySet<number>)=>void>();
let pending=new Set<number>();
function notify(number:number){
  if(!pending.size) queueMicrotask(()=>{
    const batch=pending;
    pending=new Set();
    for(const listener of listeners) listener(batch);
  });
  pending.add(number);
}
export const midiCcState={
 snapshot:():MidiCcSnapshot=>Array.from(values.values()),
 receive(inputId:string,channel:number,ccNumber:number,value7Bit:number){
  const key=JSON.stringify([inputId,channel,ccNumber]);
  values.delete(key);
  values.set(key,{inputId,channel,ccNumber,value7Bit});
  notify(ccNumber);
 },
 clear(inputId?:string){
  for(const [k,v] of values) if(inputId===undefined||v.inputId===inputId){
    values.delete(k);
    notify(v.ccNumber);
  }
 },
 subscribe(fn:(numbers:ReadonlySet<number>)=>void){
  listeners.add(fn);
  return ()=>{listeners.delete(fn)};
 }
};
