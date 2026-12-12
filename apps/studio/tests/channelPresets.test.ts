import { beforeEach, describe, expect, it } from 'vitest';
import { decodeProject, encodeProjectJson } from '@cts/project-model';
import {
  CHANNEL_PRESETS,
  buildChannelPresetEffects,
  findMatchingChannelPresetId,
  isChannelPresetId,
} from '../src/audio/channelPresets';
import { createDefaultProject } from '../src/state/defaultProject';
import { applyTrackChannelPreset, updateTrackEffectParam } from '../src/state/editorActions';
import { useStore } from '../src/state/store';
import { subscribeAppEvents } from '../src/state/appEvents';

describe('channelPresets', () => {
  beforeEach(() => {
    useStore.setState({
      project: { ...createDefaultProject(), id: useStore.getState().project.id },
      past: [],
      future: [],
      audioRecordingOperationId: null,
      projectOperationBusy: false,
    });
  });

  it('builds normalized effects for every preset and round-trips through project codec', () => {
    let seq = 0;
    for (const preset of CHANNEL_PRESETS) {
      expect(isChannelPresetId(preset.id)).toBe(true);
      expect(preset.label.length).toBeGreaterThan(0);
      expect(preset.description.length).toBeGreaterThan(0);

      const effects = buildChannelPresetEffects(preset.id, () => `fx_${++seq}`);
      expect(effects).toHaveLength(preset.effects.length);
      for (const fx of effects) {
        expect(fx.enabled).toBe(true);
        for (const value of Object.values(fx.params)) {
          expect(value).toBeGreaterThanOrEqual(0);
          expect(value).toBeLessThanOrEqual(1);
        }
      }
      expect(findMatchingChannelPresetId(effects)).toBe(preset.id);

      const track = useStore.getState().project.tracks.find((t) => t.type !== 'master')!;
      const result = applyTrackChannelPreset(track.id, preset.id);
      expect(result.ok).toBe(true);

      const encoded = encodeProjectJson(useStore.getState().project);
      expect(encoded.ok).toBe(true);
      if (encoded.ok) {
        const decoded = decodeProject(JSON.parse(encoded.json));
        expect(decoded.ok).toBe(true);
      }
    }
  });

  it('returns null from findMatchingChannelPresetId when a parameter is edited', () => {
    const track = useStore.getState().project.tracks.find((t) => t.type !== 'master')!;
    const applied = applyTrackChannelPreset(track.id, 'vocal-front');
    expect(applied.ok).toBe(true);

    const afterApply = useStore.getState().project.tracks.find((t) => t.id === track.id)!;
    expect(findMatchingChannelPresetId(afterApply.effects)).toBe('vocal-front');

    const eq = afterApply.effects.find((fx) => fx.type === 'eq')!;
    updateTrackEffectParam(track.id, eq.id, 'highGain', 0.99);

    const afterEdit = useStore.getState().project.tracks.find((t) => t.id === track.id)!;
    expect(findMatchingChannelPresetId(afterEdit.effects)).toBeNull();
  });

  it('applies in a single Undo step, rejects master tracks, and publishes effect.added', () => {
    const track = useStore.getState().project.tracks.find((t) => t.type !== 'master')!;
    const master = useStore.getState().project.tracks.find((t) => t.type === 'master')!;

    expect(applyTrackChannelPreset(master.id, 'warm-piano')).toEqual({ ok: false });

    const seenEffects: string[] = [];
    const unsubscribe = subscribeAppEvents((event) => {
      if (event.type === 'effect.added') {
        seenEffects.push(String(event.payload.effectType));
      }
    });

    try {
      const result = applyTrackChannelPreset(track.id, 'lofi-vintage');
      expect(result.ok).toBe(true);
      expect(seenEffects).toEqual(['filter', 'eq', 'reverb']);

      const updated = useStore.getState().project.tracks.find((t) => t.id === track.id)!;
      expect(updated.effects.map((fx) => fx.type)).toEqual(['filter', 'eq', 'reverb']);

      useStore.getState().undo();
      const reverted = useStore.getState().project.tracks.find((t) => t.id === track.id)!;
      expect(reverted.effects).toHaveLength(0);
    } finally {
      unsubscribe();
    }
  });
});
