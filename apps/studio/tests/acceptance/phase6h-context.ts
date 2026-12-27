import { createHash } from 'node:crypto';
import { vi } from 'vitest';
import type { Wire } from '../../../../packages/project-model/tests/acceptance/r3-3-fixtures';
import { parseCanonicalPcm16 } from '../../src/audio/canonicalPcm16';
import { getAudioEngine } from '../../src/audio/engine';
import type { renderProjectToWav } from '../../src/audio/wav';

const METHODS = new Set([
  'connect', 'disconnect', 'start', 'stop', 'setValueAtTime', 'linearRampToValueAtTime',
  'exponentialRampToValueAtTime', 'setTargetAtTime', 'setValueCurveAtTime', 'cancelScheduledValues',
  'cancelAndHoldAtTime', 'setPeriodicWave', 'addEventListener', 'removeEventListener',
]);

/**
 * A recording OfflineAudioContext: every node creation, connection and parameter write is logged,
 * so two renders produce the same audio only if their logs are identical.
 */
export function installRecordingContext(log: string[]): void {
  let nextId = 0;
  const started: AudioBuffer[] = [];
  const show = (value: unknown): string => JSON.stringify(value, (_key, item) => (
    typeof item === 'function' ? (item as Wire).nodeId ?? 'fn' : item
  ));
  const node = (kind: string): Wire => {
    const id = `${kind}#${nextId += 1}`;
    const store = new Map<string, unknown>();
    return new Proxy(function fakeNode() {} as Wire, {
      get(_target, key) {
        if (key === 'nodeId') return id;
        if (typeof key !== 'string' || key === 'then' || key === 'toJSON') return undefined;
        if (store.has(key)) return store.get(key);
        if (METHODS.has(key)) {
          return (...args: unknown[]) => {
            if (kind === 'BufferSource' && key === 'start' && store.has('buffer')) {
              started.push(store.get('buffer') as AudioBuffer);
            }
            log.push(`${id}.${key}(${show(args)})`);
            return args[0];
          };
        }
        if (key === 'value') return 0;
        const child = node(`${id}.${key}`);
        store.set(key, child);
        return child;
      },
      set(_target, key, value) {
        log.push(`${id}.${String(key)}=${show(value)}`);
        store.set(String(key), value);
        return true;
      },
    });
  };
  vi.stubGlobal('AudioWorkletNode', function () {
    const worklet = node('Worklet');
    worklet.parameters = new Map([['decaySeconds', node('decaySeconds')]]);
    return worklet;
  });
  vi.stubGlobal('OfflineAudioContext', function (channels: number, length: number, sampleRate: number) {
    const buffer = (count: number, frames: number, rate: number) => {
      log.push(`createBuffer:${count}:${frames}:${rate}`);
      const data = Array.from({ length: count }, () => new Float32Array(frames));
      return {
        length: frames,
        sampleRate: rate,
        numberOfChannels: count,
        duration: frames / rate,
        getChannelData: (index: number) => data[index]!,
        copyToChannel: (source: Float32Array, index: number) => data[index]!.set(source),
      };
    };
    const own: Record<string, unknown> = {
      sampleRate,
      length,
      currentTime: 0,
      audioWorklet: { addModule: async () => { log.push('prepared'); } },
      destination: node('destination'),
      createBuffer: buffer,
      decodeAudioData: async (raw: ArrayBuffer) => {
        log.push(`decodeAudioData:${createHash('sha256').update(new Uint8Array(raw)).digest('hex')}`);
        const pcm = parseCanonicalPcm16(new Uint8Array(raw));
        const decoded = buffer(pcm.channelCount, sampleRate, sampleRate);
        pcm.channels.forEach((data, c) => {
          const output = decoded.getChannelData(c);
          for (let i = 0; i < output.length; i++) output[i] = data[Math.floor(i * pcm.sampleRate / sampleRate)]!;
        });
        return decoded;
      },
      startRendering: async () => {
        const rendered = buffer(channels, length, sampleRate);
        // This graph spy passes through only started buffers. Chromium checks the actual DSP.
        for (const source of started) {
          for (let ch = 0; ch < Math.min(channels, source.numberOfChannels); ch++) {
            rendered.copyToChannel(source.getChannelData(ch).subarray(0, length), ch);
          }
        }
        return rendered;
      },
    };
    return new Proxy(own, {
      get(target, key) {
        if (typeof key !== 'string' || key === 'then') return undefined;
        if (key in target) return target[key];
        if (key.startsWith('create')) {
          return (...args: unknown[]) => {
            const created = node(key.slice('create'.length));
            log.push(`${created.nodeId}=new(${show(args)})`);
            return created;
          };
        }
        return undefined;
      },
    });
  });
}

export async function wavBytes(leasePromise: ReturnType<typeof renderProjectToWav>) {
  const lease = await leasePromise;
  try {
    return Buffer.from(await lease.blob.arrayBuffer());
  } finally {
    lease.release();
  }
}

export function liveContext(log: string[]): AudioContext {
  installRecordingContext(log);
  const context = new OfflineAudioContext(2, 48000, 48000) as unknown as AudioContext;
  Object.assign(context, { state: 'running' });
  const engine = getAudioEngine();
  vi.spyOn(engine, 'ensureContext').mockResolvedValue({ context, master: context.createGain(), contextGeneration: 1 });
  vi.spyOn(engine, 'audioContext', 'get').mockReturnValue(context);
  vi.spyOn(engine, 'contextGeneration', 'get').mockReturnValue(1);
  return context;
}

