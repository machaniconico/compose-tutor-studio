import { createEmptyProject, createMidiClip, createTrack } from '@cts/project-model';
import { renderProjectToWav, renderSelectedTrackToWav, type WavRenderLease } from '../../src/audio/wav';
import { analyzeStemReconstruction, planStemZip, stemTracks } from '../../src/features/export/exportStems';

async function decodePcm(lease: WavRenderLease, bitDepth: 16 | 24) {
  try {
    const wav = new DataView(await lease.blob.arrayBuffer());
    const sampleBytes = bitDepth / 8;
    if (wav.getUint16(20, true) !== 1 || wav.getUint16(22, true) !== 2
      || wav.getUint16(34, true) !== bitDepth || wav.getUint32(36) !== 0x64617461
      || wav.getUint32(40, true) !== wav.byteLength - 44) {
      throw new Error('Expected a stereo PCM WAV');
    }
    return Int32Array.from({ length: (wav.byteLength - 44) / sampleBytes }, (_, index) => {
      const offset = 44 + index * sampleBytes;
      return bitDepth === 16
        ? wav.getInt16(offset, true)
        : wav.getUint16(offset, true) + wav.getInt8(offset + 2) * 65_536;
    });
  } finally {
    lease.release();
  }
}

async function measureStemSum(bitDepth: 16 | 24, soloBus: boolean) {
  const project = createEmptyProject({ lengthBars: 1, bpm: 120 });
  const master = project.tracks.find((track) => track.type === 'master')!;
  master.volume = 0.35;
  const bus = createTrack('Bus', 'bus');
  bus.solo = soloBus;
  bus.volume = 0.65;
  const sources = [48, 55].map((pitch, i) => {
    const source = createTrack(`Source ${i + 1}`, 'instrument', { type: 'synth', preset: 'leadSine' });
    source.volume = 0.2;
    source.pan = i === 0 ? -0.4 : 0.4;
    const clip = createMidiClip(source.id, 0, 4);
    if (clip.type !== 'midi') throw new Error('Expected a MIDI clip');
    clip.notes = [{ id: `note-${i}`, pitch, startBeat: 0.75 + 0.25 * i, durationBeats: 1, velocity: 70 }];
    source.clips.push(clip);
    return source;
  });
  project.tracks = [...sources, bus, master];
  // Soloing the bus closes the parallel dry outputs while keeping both sends.
  project.audioRouting = {
    outputs: [...sources, bus].map((track) => ({ sourceTrackId: track.id, destination: { type: 'master' } })),
    sends: sources.map((track, index) => ({
      id: `send-${index}`, sourceTrackId: track.id, targetBusId: bus.id,
      enabled: true, gain: 0.6, position: 'post-fader',
    })),
  };

  const analysis = analyzeStemReconstruction(project);
  const format = { bitDepth, dither: false, sampleRate: 44100 } as const;
  const { frames } = planStemZip(project, format, { includeMaster: true });
  const options = { ...format, minFrames: frames, normalize: false, respectMixRouting: true };
  const mix = await decodePcm(await renderProjectToWav(project, options), bitDepth);
  const stems: Int32Array[] = [];
  for (const track of stemTracks(project)) {
    stems.push(await decodePcm(await renderSelectedTrackToWav(project, track.id, options), bitDepth));
  }

  const peaks = (pcm: Int32Array) => {
    const peak = [0, 0];
    for (let i = 0; i < pcm.length; i++) {
      const channel = i % 2;
      peak[channel] = Math.max(peak[channel]!, Math.abs(pcm[i]!));
    }
    return peak;
  };
  let maxError = 0;
  for (let i = 0; i < mix.length; i++) {
    const sum = stems.reduce((sample, pcm) => sample + pcm[i]!, 0);
    maxError = Math.max(maxError, Math.abs(sum - mix[i]!));
  }

  return {
    linearSumExpected: analysis.linearSumExpected,
    maxError,
    mixLength: mix.length,
    stemLengths: stems.map((pcm) => pcm.length),
    mixPeaks: peaks(mix),
    stemPeaks: stems.map(peaks),
  };
}

Object.assign(window, { measureStemSum });
