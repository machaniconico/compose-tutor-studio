import { afterEach, describe, expect, it, vi } from 'vitest';
import { inspectSourceAudioFile } from '../src/audio/sourceAudio';
import { encodePcmToM4a, isM4aExportSupported, muxAacToM4a } from '../src/audio/m4aEncoder';

const sampleRate = 48_000;
const chunks = [Uint8Array.of(1, 2), Uint8Array.of(3, 4, 5), Uint8Array.of(6)];
const input = { sampleRate, channelCount: 2, totalPcmFrames: 1501, primingFrames: 1024, chunks };

function boxes(data: Uint8Array, start = 0, end = data.length) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const children: Record<string, { start: number; body: number; end: number }> = {};
  for (let offset = start; offset < end;) {
    const size = view.getUint32(offset);
    if (size < 8 || offset + size > end) throw new Error('Invalid box boundary');
    const type = new TextDecoder().decode(data.subarray(offset + 4, offset + 8));
    children[type] = { start: offset, body: offset + 8, end: offset + size };
    offset += size;
  }
  return children;
}

function inspect(data: Uint8Array) {
  const top = boxes(data);
  const inside = ({ body, end }: { body: number; end: number }, skip = 0) => boxes(data, body + skip, end);
  const moov = inside(top.moov!);
  const trak = inside(moov.trak!);
  const mdia = inside(trak.mdia!);
  const minf = inside(mdia.minf!);
  const stbl = inside(minf.stbl!);
  const sample = inside(stbl.stsd!, 8).mp4a!;
  const esds = inside(sample, 28).esds!;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const words = ({ body }: { body: number }, start: number, count: number) =>
    Array.from({ length: count }, (_, i) => view.getUint32(body + (start + i) * 4));
  return { top, inside, moov, trak, mdia, minf, stbl, sample, esds, words };
}

function readAsc(data: Uint8Array) {
  const { esds } = inspect(data);
  let at = esds.body + 4;
  function descriptor(tag: number) {
    expect(data[at++]).toBe(tag);
    let size = 0;
    let byte: number;
    do {
      byte = data[at++]!;
      size = size * 128 + (byte & 0x7f);
    } while (byte & 0x80);
    return size;
  }
  descriptor(0x03);
  at += 3;
  descriptor(0x04);
  expect(data[at]).toBe(0x40);
  at += 13;
  const length = descriptor(0x05);
  return data.slice(at, at + length);
}

describe('muxAacToM4a', () => {
  it('writes deterministic M4A, a sample-accurate edit, and consistent media tables', () => {
    const data = muxAacToM4a(input);
    const { top, inside, moov, trak, mdia, minf, stbl, sample, words } = inspect(data);
    expect(data).toEqual(muxAacToM4a(input));
    expect(Object.keys(top)).toEqual(['ftyp', 'moov', 'mdat']);
    const text = (start: number, end: number) => new TextDecoder().decode(data.subarray(start, end));
    expect(text(top.ftyp!.body, top.ftyp!.end)).toBe('M4A \0\0\0\0M4A mp42isom');
    expect(words(moov.mvhd!, 3, 2)).toEqual([sampleRate, 1501]);
    expect(words(trak.tkhd!, 5, 2)).toEqual([1501, 0]);
    expect(words(inside(trak.edts!).elst!, 0, 5)).toEqual([0, 1, 1501, 1024, 0x10000]);
    expect(words(mdia.mdhd!, 3, 2)).toEqual([sampleRate, 3072]);
    expect(text(mdia.hdlr!.body + 8, mdia.hdlr!.body + 12)).toBe('soun');
    expect(minf.smhd).toBeDefined();
    const dref = inside(minf.dinf!).dref!;
    expect(words(dref, 0, 2)).toEqual([0, 1]);
    expect(words(inside(dref, 8)['url ']!, 0, 1)).toEqual([1]);
    expect(words(sample, 4, 3)).toEqual([0x00020010, 0, sampleRate * 0x10000]);
    expect(words(stbl.stts!, 1, 3)).toEqual([1, 3, 1024]);
    expect(words(stbl.stsc!, 1, 4)).toEqual([1, 1, 3, 1]);
    expect(words(stbl.stsz!, 1, 5)).toEqual([0, 3, 2, 3, 1]);
    expect(words(stbl.stco!, 1, 2)).toEqual([1, top.mdat!.body]);
    expect([...data.subarray(top.mdat!.body, top.mdat!.end)]).toEqual([1, 2, 3, 4, 5, 6]);
    expect(inspectSourceAudioFile('mix.m4a', data, data.length))
      .toMatchObject({ format: 'm4a', sampleRate, channelCount: 2 });
  });

  it('makes standard AAC-LC configs or preserves the supplied descriptor bytes', () => {
    expect(readAsc(muxAacToM4a(input))).toEqual(Uint8Array.of(0x11, 0x90));
    expect(readAsc(muxAacToM4a({ ...input, sampleRate: 44_100, channelCount: 1 })))
      .toEqual(Uint8Array.of(0x12, 0x08));
    const description = Uint8Array.from({ length: 130 }, (_, i) => i);
    expect(readAsc(muxAacToM4a({ ...input, decoderConfigDescription: description }))).toEqual(description);
  });

  it('rejects an edit which extends past the AAC samples', () => {
    expect(() => muxAacToM4a({ ...input, totalPcmFrames: 2049 })).toThrow(RangeError);
  });
});

function installEncoder() {
  const inputs: AudioDataInit[] = [];
  const dataClose = vi.fn();
  const configure = vi.fn();
  const encode = vi.fn();
  const flush = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const close = vi.fn();
  const supported = vi.fn<(config: AudioEncoderConfig) => Promise<AudioEncoderSupport>>()
    .mockResolvedValue({ supported: true });
  let callbacks: AudioEncoderInit;
  vi.stubGlobal('AudioData', class {
    constructor(init: AudioDataInit) { inputs.push(init); }
    close = dataClose;
  });
  vi.stubGlobal('AudioEncoder', class {
    static isConfigSupported = supported;
    constructor(init: AudioEncoderInit) { callbacks = init; }
    state = 'configured';
    encodeQueueSize = 0;
    configure = configure;
    encode = encode;
    flush = flush;
    close = close;
  });
  return {
    inputs, dataClose, configure, encode, flush, close, supported,
    error: (error: DOMException) => callbacks.error(error),
    packet: (timestamp: number, config?: EncodedAudioChunkMetadata) => {
      callbacks.output({
        timestamp,
        byteLength: 1,
        copyTo: (target: Uint8Array) => { target[0] = 42; },
      } as EncodedAudioChunk, config);
    },
  };
}

afterEach(() => vi.unstubAllGlobals());

describe('WebCodecs M4A export', () => {
  it('checks runtime support for AAC-LC stereo at the requested rate and handles failures', async () => {
    const { supported } = installEncoder();
    expect(await isM4aExportSupported(48_000)).toBe(true);
    expect(supported).toHaveBeenCalledWith({
      codec: 'mp4a.40.2', sampleRate: 48_000, numberOfChannels: 2, bitrate: 192_000,
    });
    supported.mockRejectedValueOnce(new Error('no codec')).mockResolvedValueOnce({ supported: false });
    expect(await isM4aExportSupported()).toBe(false);
    expect(await isM4aExportSupported()).toBe(false);
    vi.stubGlobal('AudioData', undefined);
    expect(await isM4aExportSupported()).toBe(false);
    expect(supported).toHaveBeenCalledTimes(3);
  });

  it('encodes bounded planar blocks, closes them, and muxes encoder metadata and delay', async () => {
    const fake = installEncoder();
    fake.flush.mockImplementation(async () => {
      const metadata = new Uint8Array([0, 0x11, 0x90, 0x56, 0]);
      fake.packet(-21333, {
        decoderConfig: { codec: 'mp4a.40.2', sampleRate, numberOfChannels: 2, description: metadata.subarray(1, 4) },
      });
      metadata.fill(0);
      for (let i = 0; i < 5; i += 1) fake.packet(i * 21333);
    });
    const left = new Float32Array(4097).fill(0.25);
    const right = new Float32Array(4097).fill(-0.5);
    const blob = await encodePcmToM4a(left, right, sampleRate, { bitrate: 128_000 });
    expect(fake.configure).toHaveBeenCalledWith(expect.objectContaining({ bitrate: 128_000 }));
    expect(fake.inputs.map((block) => [block.format, block.timestamp, block.numberOfFrames])).toEqual([
      ['f32-planar', 0, 4096], ['f32-planar', 85333, 1024],
    ]);
    const pcm = fake.inputs[1]!.data as Float32Array;
    expect([pcm[0], pcm[1], pcm[1024], pcm[1025]]).toEqual([0.25, 0, -0.5, 0]);
    expect(fake.dataClose).toHaveBeenCalledTimes(2);
    expect(fake.flush).toHaveBeenCalledBefore(fake.close);
    expect(fake.close).toHaveBeenCalledTimes(1);
    expect(blob.type).toBe('audio/mp4');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    expect(readAsc(bytes)).toEqual(Uint8Array.of(0x11, 0x90, 0x56));
    const { inside, trak, words } = inspect(bytes);
    expect(words(inside(trak.edts!).elst!, 1, 4)).toEqual([1, 4097, 1024, 0x10000]);
  });

  it('closes both objects when encode throws', async () => {
    const fake = installEncoder();
    const error = new Error('encode failed');
    fake.encode.mockImplementation(() => { throw error; });
    await expect(encodePcmToM4a(new Float32Array(1), new Float32Array(1), sampleRate)).rejects.toBe(error);
    expect(fake.dataClose).toHaveBeenCalledOnce();
    expect(fake.close).toHaveBeenCalledOnce();
    expect(fake.flush).not.toHaveBeenCalled();
  });

  it.each(['callback', 'flush'] as const)('closes after an asynchronous %s error', async (mode) => {
    const fake = installEncoder();
    const error = new DOMException('encoder failed', 'EncodingError');
    fake.flush.mockImplementation(async () => {
      if (mode === 'flush') throw error;
      fake.error(error);
    });
    await expect(encodePcmToM4a(new Float32Array(1), new Float32Array(1), sampleRate)).rejects.toBe(error);
    expect(fake.dataClose).toHaveBeenCalledOnce();
    expect(fake.close).toHaveBeenCalledOnce();
  });

  it('closes on abort even while flush is pending', async () => {
    const fake = installEncoder();
    fake.flush.mockImplementation(() => new Promise(() => {}));
    const controller = new AbortController();
    const pcm = new Float32Array(1);
    const pending = encodePcmToM4a(pcm, pcm, sampleRate, { signal: controller.signal });
    expect(fake.flush).toHaveBeenCalledOnce();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(fake.dataClose).toHaveBeenCalledOnce();
    expect(fake.close).toHaveBeenCalledOnce();
    await expect(encodePcmToM4a(pcm, pcm, sampleRate, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(fake.configure).toHaveBeenCalledOnce();
  });
});
