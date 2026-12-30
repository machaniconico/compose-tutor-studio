import type { NoteExpression } from '@cts/project-model';
import type { MidiMpeMessage } from './webMidi';

export type Zone = 'off' | 'lower' | 'upper';
type Channel = {
  device: string;
  values: NoteExpression;
  keys: Map<number, { id: string }>;
};

export class MidiMpeInput {
  private channels = new Map<string, Channel>();
  zone: Zone = 'off';

  private member(channel: number) {
    return this.zone === 'lower' ? channel > 0 : this.zone === 'upper' && channel < 15;
  }

  private get(device: string, channel: number) {
    const key = device + ':' + channel;
    let state = this.channels.get(key);
    if (!state) {
      state = { device, values: {}, keys: new Map() };
      this.channels.set(key, state);
    }
    return state;
  }

  press(device: string, channel: number, pitch: number, id: string) {
    const state = this.get(device, channel);
    if (state.keys.has(pitch)) return;
    const token = { id };
    state.keys.set(pitch, token);
    return {
      initial: this.member(channel) ? { ...state.values } : undefined,
      ended: () => {
        if (this.channels.get(device + ':' + channel) !== state || state.keys.get(pitch) !== token) return false;
        this.release(device, channel, pitch);
        return true;
      },
    };
  }

  release(device: string, channel: number, pitch: number) {
    const key = device + ':' + channel;
    const state = this.channels.get(key);
    if (!state) return;
    state.keys.delete(pitch);
    // Expression can arrive after the preview ends and before the physical Note Off.
    if (!state.keys.size) this.channels.delete(key);
  }

  receive(device: string, m: MidiMpeMessage, update: (id: string, patch: NoteExpression) => void) {
    if (!this.member(m.channel)) return;
    if (m.type === 'polyPressure') {
      const id = this.channels.get(device + ':' + m.channel)?.keys.get(m.pitch)?.id;
      if (id) update(id, { pressure: m.value });
      return;
    }
    const state = this.get(device, m.channel);
    state.values[m.type] = m.value;
    for (const { id } of state.keys.values()) update(id, { [m.type]: m.value });
  }

  clear(release: (id: string) => void, device?: string) {
    for (const [key, state] of this.channels) {
      if (device !== undefined && state.device !== device) continue;
      this.channels.delete(key);
      for (const { id } of state.keys.values()) release(id);
    }
  }
}
