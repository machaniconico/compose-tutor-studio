const AAC_CODEC = 'mp4a.40.2';
const DEFAULT_BITRATE = 192_000;
const DEFAULT_SAMPLE_RATE = 44_100;
const AAC_FRAME_LENGTH = 1024;
const INPUT_BLOCK_FRAMES = AAC_FRAME_LENGTH * 4;
const MAX_QUEUED_BLOCKS = 4;
const UINT32_MAX = 0xffff_ffff;
const AAC_SAMPLE_RATES = [
  96_000, 88_200, 64_000, 48_000, 44_100, 32_000, 24_000,
  22_050, 16_000, 12_000, 11_025, 8_000, 7_350,
];

/** Byte arrays held alongside the offline PCM during encoding and muxing. */
export function estimateM4aEncodingBytes(pcmFrames: number): number {
  // AAC-LC allows up to 6144 bits per channel per access unit. Leave room
  // for encoder delay, a size-table entry per packet, and the Blob snapshot.
  const packets = Math.ceil(pcmFrames / AAC_FRAME_LENGTH) + 3;
  const compressedBytes = packets * (1536 + 4) * 3 + 4096;
  const queuedPcmBytes = (MAX_QUEUED_BLOCKS + 2) * INPUT_BLOCK_FRAMES * 2 * Float32Array.BYTES_PER_ELEMENT;
  return compressedBytes + queuedPcmBytes;
}

function encoderConfig(sampleRate: number, bitrate: number): AudioEncoderConfig {
  return { codec: AAC_CODEC, sampleRate, numberOfChannels: 2, bitrate };
}

export async function isM4aExportSupported(sampleRate = DEFAULT_SAMPLE_RATE): Promise<boolean> {
  if (typeof AudioEncoder !== 'function' || typeof AudioData !== 'function') return false;
  try {
    const support = await AudioEncoder.isConfigSupported(encoderConfig(sampleRate, DEFAULT_BITRATE));
    return support.supported === true;
  } catch {
    return false;
  }
}

type AacMuxInput = Readonly<{
  sampleRate: number;
  channelCount: number;
  totalPcmFrames: number;
  chunks: readonly Uint8Array[];
  decoderConfigDescription?: Uint8Array;
  primingFrames?: number;
}>;

function concat(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const result = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

function ascii(value: string): Uint8Array {
  return Uint8Array.from(value, (character) => character.charCodeAt(0));
}

function words(...values: number[]): Uint8Array {
  const data = new Uint8Array(values.length * 4);
  const view = new DataView(data.buffer);
  values.forEach((value, index) => view.setUint32(index * 4, value));
  return data;
}

function boxHeader(type: string, size: number): Uint8Array {
  return concat([words(size), ascii(type)]);
}

function box(type: string, ...parts: Uint8Array[]): Uint8Array {
  return concat([boxHeader(type, 8 + parts.reduce((size, part) => size + part.length, 0)), ...parts]);
}

function fullBox(type: string, flags: number, ...parts: Uint8Array[]): Uint8Array {
  return box(type, words(flags), ...parts);
}

function descriptor(tag: number, ...parts: Uint8Array[]): Uint8Array {
  let length = parts.reduce((size, part) => size + part.length, 0);
  if (length >= 2 ** 28) throw new RangeError('MPEG-4 descriptor is too large');
  const size = [length & 0x7f];
  while ((length >>>= 7) > 0) size.unshift((length & 0x7f) | 0x80);
  return concat([Uint8Array.of(tag, ...size), ...parts]);
}

function audioSpecificConfig(sampleRate: number, channelCount: number): Uint8Array {
  const rateIndex = AAC_SAMPLE_RATES.indexOf(sampleRate);
  const channelConfig = channelCount === 8 ? 7 : channelCount;
  if (rateIndex < 0 || channelCount === 7 || channelConfig > 7) {
    throw new RangeError('AAC requires an AudioSpecificConfig for this sample rate or channel layout');
  }
  const config = (2 << 11) | (rateIndex << 7) | (channelConfig << 3);
  return Uint8Array.of(config >> 8, config & 0xff);
}

const IDENTITY_MATRIX = words(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000);

/** Mux raw AAC-LC access units in decode order into one non-fragmented audio track. */
export function muxAacToM4a({
  sampleRate, channelCount, totalPcmFrames, chunks, decoderConfigDescription, primingFrames = 0,
}: AacMuxInput): Uint8Array<ArrayBuffer> {
  const mediaFrames = chunks.length * AAC_FRAME_LENGTH;
  if (!Number.isInteger(sampleRate) || sampleRate <= 0 || sampleRate > UINT32_MAX
    || !Number.isInteger(channelCount) || channelCount < 1 || channelCount > 8
    || !Number.isInteger(totalPcmFrames) || totalPcmFrames <= 0
    || !Number.isInteger(primingFrames) || primingFrames < 0 || primingFrames > 0x7fff_ffff
    || totalPcmFrames + primingFrames > mediaFrames || mediaFrames > UINT32_MAX) {
    throw new RangeError('Invalid AAC audio format or duration');
  }
  const asc = decoderConfigDescription ?? audioSpecificConfig(sampleRate, channelCount);
  if (asc.length < 2) throw new RangeError('Invalid AAC AudioSpecificConfig');

  const sizes = new Uint8Array(chunks.length * 4);
  const sizesView = new DataView(sizes.buffer);
  let mediaBytes = 0;
  let maxPacketBytes = 0;
  chunks.forEach((chunk, index) => {
    if (!chunk.length || chunk.length > 0xff_ffff) throw new RangeError('Invalid AAC packet size');
    sizesView.setUint32(index * 4, chunk.length);
    mediaBytes += chunk.length;
    maxPacketBytes = Math.max(maxPacketBytes, chunk.length);
  });

  const ftyp = box('ftyp', ascii('M4A '), words(0), ascii('M4A mp42isom'));
  // A PCM-frame timescale in both headers keeps the edit length sample-accurate.
  const mvhd = fullBox('mvhd', 0, words(0, 0, sampleRate, totalPcmFrames, 0x10000, 0x01000000, 0, 0),
    IDENTITY_MATRIX, new Uint8Array(24), words(2));
  const tkhd = fullBox('tkhd', 3, words(0, 0, 1, 0, totalPcmFrames, 0, 0, 0, 0x01000000),
    IDENTITY_MATRIX, words(0, 0));
  const edts = box('edts', fullBox('elst', 0, words(1, totalPcmFrames, primingFrames, 0x10000)));
  const mdhd = fullBox('mdhd', 0, words(0, 0, sampleRate, mediaFrames, 0x55c40000)); // und
  const hdlr = fullBox('hdlr', 0, words(0), ascii('soun'), new Uint8Array(12), ascii('SoundHandler\0'));
  const smhd = fullBox('smhd', 0, words(0));
  const dinf = box('dinf', fullBox('dref', 0, words(1), fullBox('url ', 1)));

  const decoderConfig = descriptor(0x04, Uint8Array.of(0x40, 0x15, maxPacketBytes >> 16, maxPacketBytes >> 8, maxPacketBytes),
    words(
      Math.min(UINT32_MAX, Math.ceil(maxPacketBytes * 8 * sampleRate / AAC_FRAME_LENGTH)),
      Math.min(UINT32_MAX, Math.round(mediaBytes * 8 * sampleRate / mediaFrames)),
    ),
    descriptor(0x05, asc));
  const esds = fullBox('esds', 0, descriptor(0x03, Uint8Array.of(0, 1, 0), decoderConfig,
    descriptor(0x06, Uint8Array.of(2))));
  const mp4a = box('mp4a', words(0, 1, 0, 0, (channelCount << 16) | 16, 0,
    sampleRate <= 0xffff ? sampleRate * 0x10000 : 0), esds);
  const stsd = fullBox('stsd', 0, words(1), mp4a);
  const stts = fullBox('stts', 0, words(1, chunks.length, AAC_FRAME_LENGTH));
  // All access units are consecutive in one chunk. Each keeps its own sample size.
  const stsc = fullBox('stsc', 0, words(1, 1, chunks.length, 1));
  const stsz = fullBox('stsz', 0, words(0, chunks.length), sizes);
  const chunkOffset = words(1, 0);
  const stco = fullBox('stco', 0, chunkOffset);
  const stbl = box('stbl', stsd, stts, stsc, stsz, stco);
  const mdia = box('mdia', mdhd, hdlr, box('minf', smhd, dinf, stbl));
  const moov = box('moov', mvhd, box('trak', tkhd, edts, mdia));

  const mediaOffset = ftyp.length + moov.length + 8;
  if (mediaOffset + mediaBytes > UINT32_MAX) throw new RangeError('M4A exceeds the 32-bit file size limit');
  // stco is the last descendant of moov, so its only offset is the final word.
  new DataView(moov.buffer, moov.byteOffset, moov.byteLength).setUint32(moov.length - 4, mediaOffset);
  const output = new Uint8Array(mediaOffset + mediaBytes);
  output.set(ftyp);
  output.set(moov, ftyp.length);
  output.set(boxHeader('mdat', mediaBytes + 8), mediaOffset - 8);
  let offset = mediaOffset;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.length;
  }
  return output;
}

export async function encodePcmToM4a(
  left: Float32Array,
  right: Float32Array,
  sampleRate: number,
  { bitrate = DEFAULT_BITRATE, signal }: { bitrate?: number; signal?: AbortSignal } = {},
): Promise<Blob> {
  signal?.throwIfAborted();
  if (typeof AudioEncoder !== 'function' || typeof AudioData !== 'function') {
    throw new Error('AAC encoding is unavailable');
  }
  if (!left.length || right.length !== left.length) {
    throw new RangeError('M4A export requires equal, non-empty stereo PCM channels');
  }

  const chunks: Uint8Array[] = [];
  let description: Uint8Array | undefined;
  let firstTimestamp = 0;
  let resume: (() => void) | undefined;
  let rejectFailure!: (error: unknown) => void;
  let stopped = false;
  const failure = new Promise<never>((_, reject) => { rejectFailure = reject; });
  const fail = (error: unknown) => {
    stopped = true;
    rejectFailure(error);
    resume?.();
  };
  const onAbort = () => fail(signal?.reason);
  const encoder = new AudioEncoder({
    error: fail,
    output(chunk, metadata) {
      if (stopped) return;
      try {
        const config = metadata?.decoderConfig?.description;
        if (config && !description) {
          description = (ArrayBuffer.isView(config)
            ? new Uint8Array(config.buffer, config.byteOffset, config.byteLength)
            : new Uint8Array(config)).slice();
        }
        if (!chunks.length) firstTimestamp = chunk.timestamp;
        const packet = new Uint8Array(chunk.byteLength);
        chunk.copyTo(packet);
        chunks.push(packet);
      } catch (error) {
        fail(error);
      }
    },
  });

  async function feedAndFlush() {
    encoder.configure(encoderConfig(sampleRate, bitrate));
    for (let start = 0; start < left.length && !stopped; start += INPUT_BLOCK_FRAMES) {
      while (encoder.encodeQueueSize >= MAX_QUEUED_BLOCKS && !stopped) {
        await new Promise<void>((resolve) => { resume = resolve; });
        resume = undefined;
      }
      if (stopped) return;
      const end = Math.min(start + INPUT_BLOCK_FRAMES, left.length);
      // Pad the last input to a whole access unit. The edit list removes this padding.
      const frames = Math.ceil((end - start) / AAC_FRAME_LENGTH) * AAC_FRAME_LENGTH;
      const pcm = new Float32Array(frames * 2);
      pcm.set(left.subarray(start, end));
      pcm.set(right.subarray(start, end), frames);
      const input = new AudioData({
        format: 'f32-planar', sampleRate, numberOfChannels: 2, numberOfFrames: frames,
        timestamp: Math.round(start * 1_000_000 / sampleRate), data: pcm,
      });
      try {
        encoder.encode(input);
      } finally {
        input.close();
      }
    }
    if (!stopped) await encoder.flush();
  }

  try {
    encoder.ondequeue = () => resume?.();
    signal?.addEventListener('abort', onAbort, { once: true });
    await Promise.race([failure, feedAndFlush()]);
    signal?.throwIfAborted();
    // Some encoders report delay as a negative timestamp; zero supplies no delay information.
    const primingFrames = Math.max(0, Math.round(-firstTimestamp * sampleRate / 1_000_000));
    const bytes = muxAacToM4a({
      sampleRate, channelCount: 2, totalPcmFrames: left.length, chunks, primingFrames,
      ...(description ? { decoderConfigDescription: description } : {}),
    });
    return new Blob([bytes], { type: 'audio/mp4' });
  } finally {
    stopped = true;
    resume?.();
    signal?.removeEventListener('abort', onAbort);
    encoder.ondequeue = null;
    if (encoder.state !== 'closed') encoder.close();
  }
}
