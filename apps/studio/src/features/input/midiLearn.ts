/**
 * Hardware MIDI Learn registry: binds any MIDI CC (channel + ccNumber)
 * to a mixer or synth parameter without persisting hardware IDs in Project JSON.
 */

export type MidiLearnTarget = Readonly<{
  kind: 'track-volume' | 'track-pan' | 'master-volume' | 'macro-brightness';
  trackId: string;
}>;

export type MidiLearnBinding = Readonly<{
  channel: number;
  ccNumber: number;
  target: MidiLearnTarget;
}>;

function ccKey(channel: number, ccNumber: number): string {
  return `${channel}:${ccNumber}`;
}

function targetKey(target: MidiLearnTarget): string {
  return `${target.kind}:${target.trackId}`;
}

export class MidiLearnRegistry {
  private armedTarget: MidiLearnTarget | null = null;
  private readonly bindings = new Map<string, MidiLearnBinding>();

  arm(target: MidiLearnTarget): void {
    this.armedTarget = target;
  }

  cancelArm(): void {
    this.armedTarget = null;
  }

  getArmedTarget(): MidiLearnTarget | null {
    return this.armedTarget;
  }

  listBindings(): MidiLearnBinding[] {
    return [...this.bindings.values()];
  }

  unbindTarget(target: MidiLearnTarget): boolean {
    const tKey = targetKey(target);
    let removed = false;
    for (const [key, binding] of this.bindings) {
      if (targetKey(binding.target) === tKey) {
        this.bindings.delete(key);
        removed = true;
      }
    }
    return removed;
  }

  clear(): void {
    this.armedTarget = null;
    this.bindings.clear();
  }

  /**
   * Process an incoming MIDI CC message (value 0..127).
   * If armed, captures the binding; otherwise resolves the mapped target and normalized 0..1 value.
   */
  handleIncomingCc(
    channel: number,
    ccNumber: number,
    value7Bit: number,
  ): Readonly<{ learned?: MidiLearnBinding; dispatch?: Readonly<{ target: MidiLearnTarget; normalizedValue: number }> }> {
    const clampedCc = Math.max(0, Math.min(127, Math.round(ccNumber)));
    const clampedCh = Math.max(0, Math.min(15, Math.round(channel)));
    const normalizedValue = Math.max(0, Math.min(1, value7Bit / 127));
    const key = ccKey(clampedCh, clampedCc);

    if (this.armedTarget) {
      const target = this.armedTarget;
      this.armedTarget = null;
      this.unbindTarget(target);
      const binding: MidiLearnBinding = { channel: clampedCh, ccNumber: clampedCc, target };
      this.bindings.set(key, binding);
      return { learned: binding, dispatch: { target, normalizedValue } };
    }

    const existing = this.bindings.get(key);
    if (!existing) return {};
    return { dispatch: { target: existing.target, normalizedValue } };
  }
}
