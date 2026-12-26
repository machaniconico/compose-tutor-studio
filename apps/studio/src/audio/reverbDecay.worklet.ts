export { };
declare const sampleRate: number;
declare class AudioWorkletProcessor { port: MessagePort }
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void;

registerProcessor('cts-decay', class extends AudioWorkletProcessor {
  static parameterDescriptors = [{ name: 'decaySeconds', defaultValue: 1, minValue: 0.15, maxValue: 3, automationRate: 'a-rate' }];
  lines = [29.7, 37.1, 41.1, 43.7].map(ms => new Float32Array(Math.round(ms * sampleRate / 1000)));
  gains = [0, 0, 0, 0];
  decay = 0;
  frame = 0;
  running = true;
  constructor() {
    super();
    // Stay alive across silence and loop wraps, then release the rings on disposal.
    this.port.onmessage = () => { this.running = false; };
  }

  process(inputs: Float32Array[][], outputs: Float32Array[][], params: Record<string, Float32Array>) {
    const input = inputs[0]!, out = outputs[0]!, values = params.decaySeconds!;
    const lines = this.lines, gains = this.gains;
    for (let i = 0; i < out[0]!.length; i++) {
      const decay = values[i] ?? values[0]!;
      if (decay !== this.decay) {
        this.decay = decay;
        for (let k = 0; k < 4; k++) gains[k] = 10 ** (-3 * lines[k]!.length / sampleRate / decay);
      }
      const n = this.frame++;
      const a = lines[0]![n % lines[0]!.length]!, b = lines[1]![n % lines[1]!.length]!;
      const c = lines[2]![n % lines[2]!.length]!, d = lines[3]![n % lines[3]!.length]!;
      out[0]![i] = (a + c) / 2;
      out[1]![i] = (b + d) / 2;
      for (let k = 0; k < 4; k++) {
        const line = lines[k]!;
        const x = k & 1 ? a - b : a + b;
        const y = k & 1 ? c - d : c + d;
        line[n % line.length] = (input[k & 1]?.[i] ?? input[0]?.[i] ?? 0) / 4
          + gains[k]! * (k < 2 ? x + y : x - y) / 2;
      }
    }
    return this.running;
  }
});
