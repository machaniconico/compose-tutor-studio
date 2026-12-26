import { describe, expect, it } from 'vitest';
import {
  createEmptyProject,
  createMidiClip,
  expandSectionChain,
  flattenSectionChainToProject,
  resolveActiveChainSlice,
  validateProject,
} from '@cts/project-model';
import { MidiLearnRegistry } from '../src/features/input/midiLearn';

describe('Phase 4A: Section Chain non-linear arrangement & MIDI Learn', () => {
  it('expands a Section Chain with repeats and flattens it into a valid linear Project', () => {
    const base = createEmptyProject({ clock: () => new Date('2026-01-01T00:00:00.000Z') });
    const track = base.tracks.find((t) => t.type === 'instrument')!;
    const clipA = createMidiClip(track.id, 0, 8);
    clipA.notes = [{ id: 'n-a', pitch: 60, startBeat: 0, durationBeats: 2, velocity: 100 }];
    const clipB = createMidiClip(track.id, 8, 8);
    clipB.notes = [{ id: 'n-b', pitch: 67, startBeat: 0, durationBeats: 2, velocity: 100 }];
    track.clips.push(clipA, clipB);

    const project = {
      ...base,
      lengthBars: 4,
      lengthBeats: 16,
      sections: [
        { id: 'sec-a', name: 'Aメロ', type: 'verse' as const, startBar: 0, lengthBars: 2 },
        { id: 'sec-b', name: 'サビ', type: 'chorus' as const, startBar: 2, lengthBars: 2 },
      ],
    };

    const chain = [
      { id: 'st-1', sectionId: 'sec-b', repeats: 1 },
      { id: 'st-2', sectionId: 'sec-a', repeats: 2 },
    ];
    const slices = expandSectionChain(project, chain);
    expect(slices).toHaveLength(3);
    expect(slices[0]!.targetStartBeat).toBe(0);
    expect(slices[1]!.targetStartBeat).toBe(8);
    expect(slices[2]!.targetStartBeat).toBe(16);
    expect(resolveActiveChainSlice(slices, -1)).toBeNull();
    expect(resolveActiveChainSlice([], 0)).toBeNull();
    expect(resolveActiveChainSlice(slices, 0)).toBe(slices[0]);
    expect(resolveActiveChainSlice(slices, 7.99)).toBe(slices[0]);
    expect(resolveActiveChainSlice(slices, 8)).toMatchObject({ stepId: 'st-2', repeatIndex: 0 });
    expect(resolveActiveChainSlice(slices, 16)).toMatchObject({ stepId: 'st-2', repeatIndex: 1 });
    expect(resolveActiveChainSlice(slices, 23.99)).toBe(slices[2]);
    expect(resolveActiveChainSlice(slices, 24)).toBeNull();
    expect(resolveActiveChainSlice(slices, 25)).toBeNull();

    const flattened = flattenSectionChainToProject(project, chain);
    expect(flattened).not.toBeNull();
    expect(flattened!.lengthBars).toBe(6);
    expect(flattened!.lengthBeats).toBe(24);
    expect(flattened!.sections.map((s) => s.name)).toEqual(['サビ', 'Aメロ', 'Aメロ (2)']);
    expect(validateProject(flattened!).valid).toBe(true);
  });

  it('arms, learns, dispatches, and unbinds hardware MIDI CC mappings', () => {
    const registry = new MidiLearnRegistry();
    const target = { kind: 'track-volume' as const, trackId: 'trk-1' };
    registry.arm(target);
    expect(registry.getArmedTarget()).toEqual(target);

    const learned = registry.handleIncomingCc(0, 74, 127);
    expect(learned.learned?.ccNumber).toBe(74);
    expect(learned.dispatch?.normalizedValue).toBeCloseTo(1, 4);
    expect(registry.getArmedTarget()).toBeNull();

    const moved = registry.handleIncomingCc(0, 74, 64);
    expect(moved.dispatch?.target).toEqual(target);
    expect(moved.dispatch?.normalizedValue).toBeCloseTo(64 / 127, 4);

    expect(registry.unbindTarget(target)).toBe(true);
    expect(registry.handleIncomingCc(0, 74, 32).dispatch).toBeUndefined();
  });
});
