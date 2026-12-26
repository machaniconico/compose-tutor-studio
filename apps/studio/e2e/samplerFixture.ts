// One second of stereo calibration tones, generated locally as PCM16.
export function samplerFixture() {
  const rate = 48000;
  const bytes = Buffer.alloc(44 + 4 * rate);
  bytes.write('RIFF');
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(2, 22);
  bytes.writeUInt32LE(rate, 24);
  bytes.writeUInt32LE(rate * 4, 28);
  bytes.writeUInt16LE(4, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(rate * 4, 40);
  for (let i = 0; i < rate; i++) {
    bytes.writeInt16LE(Math.round(9200 * Math.sin(2 * Math.PI * 331 * i / rate)), 44 + i * 4);
    bytes.writeInt16LE(Math.round(2300 * Math.sin(2 * Math.PI * 523 * i / rate)), 46 + i * 4);
  }
  return bytes;
}
