/// <reference types="vite/client" />
import { createDefaultProject } from '@cts/project-model';
import { renderProjectToWav } from '../../src/audio/wav';

async function measure() {
  const project = createDefaultProject({ lengthBars: 1 });
  const track = project.tracks.find(t => t.type === 'instrument')!;
  // Keep both renders below the master limiter, with harmonics locked to the fundamental.
  track.volume = 0.1;
  track.instrument = { type: 'synth', preset: 'p22:bell' };
  const clip = track.clips[0]!;
  async function render(enabled: boolean) {
    clip.notes = [{ id: 'tone', pitch: 57, velocity: 90, startBeat: 0, durationBeats: 2,
      ...(enabled && { expression: { pitchBendCents: 1200, pressure: 0 } }) }];
    const lease = await renderProjectToWav(project, { sampleRate: 48000, bitDepth: 16 });
    try { return new Int16Array(await lease.blob.arrayBuffer()); }
    finally { lease.release(); }
  }
  function stats(data: Int16Array) {
    let power = 0, crossings = 0;
    for (let i = 22 + 24000; i < 22 + 72000; i += 2) {
      power += data[i]! ** 2;
      if (data[i]! > 0 && data[i-2]! <= 0) crossings++;
    }
    return { rms: Math.sqrt(power / 24000), crossings };
  }
  const plain = await render(false), changed = await render(true), repeat = await render(true);
  return { plain: stats(plain), changed: stats(changed),
    identical: changed.length === repeat.length && changed.every((v,i) => repeat[i] === v) };
}
Object.assign(window, { measure });
